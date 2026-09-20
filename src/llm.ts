import { config } from "./config.js";
import type { ChartBrain, LlmOpinion, MarketInfo, MarketQuotes, SideName } from "./types.js";

const opinionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    bias: { type: "string", enum: ["Up", "Down", "Wait"] },
    quality: { type: "string", enum: ["weak", "medium", "strong"] },
    regime: { type: "string", minLength: 1, maxLength: 80 },
    reason: { type: "string", minLength: 1, maxLength: 400 },
    invalidation: { type: "string", maxLength: 220 },
  },
  required: ["bias", "quality", "regime", "reason", "invalidation"],
} as const;

function extractText(json: any): string {
  if (typeof json?.output_text === "string" && json.output_text.trim()) return json.output_text.trim();
  const output = Array.isArray(json?.output) ? json.output : [];
  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if ((part?.type === "output_text" || part?.type === "text") && typeof part?.text === "string" && part.text.trim()) {
        return part.text.trim();
      }
    }
  }
  return "";
}

function parseOpinion(text: string, latencyMs: number, market?: string): LlmOpinion {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const bias: SideName | "Wait" = obj.bias === "Up" || obj.bias === "Down" ? obj.bias : "Wait";
    const quality: "weak" | "medium" | "strong" = obj.quality === "strong" || obj.quality === "medium" ? obj.quality : "weak";
    return {
      generatedAt: new Date().toISOString(),
      market,
      bias,
      quality,
      regime: String(obj.regime ?? "unknown").slice(0, 80),
      reason: String(obj.reason ?? "").slice(0, 400),
      invalidation: String(obj.invalidation ?? "").slice(0, 220) || undefined,
      latencyMs,
    };
  } catch {
    return {
      generatedAt: new Date().toISOString(), market, bias: "Wait", quality: "weak",
      regime: "unparsed", reason: text.slice(0, 300) || "LLM returned no structured output", latencyMs,
      error: "unparsed_response",
    };
  }
}

function compactPrompt(market: MarketInfo, remaining: number, brain: ChartBrain, quotes: MarketQuotes): string {
  const c = brain.current15s;
  const p = brain.previous15s;
  return [
    "You are SAMMY's asynchronous ETH 5-minute chart analyst.",
    "You do not place or delay orders. The deterministic engine acts independently of you.",
    "Classify the current chart regime for a late-confirmation momentum style: prefer strong bodies, supportive rejection wicks, prior-candle continuation, and enough strike safety. Avoid thin indecision and obvious reversal risk.",
    `market=${market.slug}`,
    `remaining=${remaining.toFixed(1)}s`,
    `twapSide=${brain.side}`,
    `preferred=${brain.preferredSide ?? "none"}`,
    `scoreUp=${brain.scoreUp.toFixed(2)} scoreDown=${brain.scoreDown.toFixed(2)}`,
    `structure15s=${brain.structure15s} trend30s=${brain.trend30s} trend60s=${brain.trend60s}`,
    `strikeDistanceUsd=${brain.strikeDistanceUsd?.toFixed(3) ?? "n/a"}`,
    `expectedMoveUsd=${brain.expectedMoveUsd?.toFixed(3) ?? "n/a"}`,
    `safetyRatio=${brain.safetyRatio?.toFixed(2) ?? "n/a"}`,
    c ? `current15s=${c.label} dir=${c.direction} bodyRatio=${c.bodyRatio.toFixed(2)} upperWick=${c.upperWickRatio.toFixed(2)} lowerWick=${c.lowerWickRatio.toFixed(2)} closeLoc=${c.closeLocation.toFixed(2)}` : "current15s=n/a",
    p ? `previous15s=${p.label} dir=${p.direction} bodyRatio=${p.bodyRatio.toFixed(2)} upperWick=${p.upperWickRatio.toFixed(2)} lowerWick=${p.lowerWickRatio.toFixed(2)}` : "previous15s=n/a",
    `upBid=${quotes.Up.bid ?? "n/a"} upAsk=${quotes.Up.ask ?? "n/a"} downBid=${quotes.Down.bid ?? "n/a"} downAsk=${quotes.Down.ask ?? "n/a"}`,
    `reasons=${brain.reasons.slice(0, 6).join(" | ")}`,
    `warnings=${brain.warnings.slice(0, 6).join(" | ") || "none"}`,
    "Return the schema fields only. Put an empty string in invalidation when there is no clear invalidation level/condition.",
  ].join("\n");
}

export class AsyncLlmAnalyst {
  private latest?: LlmOpinion;
  private inFlight = false;
  private lastStartedMs = 0;

  get opinion(): LlmOpinion | undefined {
    if (!this.latest) return undefined;
    const age = Date.now() - Date.parse(this.latest.generatedAt);
    return { ...this.latest, stale: age > config.llmMaxAgeSeconds * 1000 };
  }

  maybeAnalyze(market: MarketInfo, remaining: number, brain: ChartBrain, quotes: MarketQuotes): void {
    if (!config.llmEnabled || !config.openAiApiKey || this.inFlight) return;
    if (Date.now() - this.lastStartedMs < config.llmIntervalSeconds * 1000) return;
    this.lastStartedMs = Date.now();
    this.inFlight = true;
    void this.run(market, remaining, brain, quotes).finally(() => { this.inFlight = false; });
  }

  private async run(market: MarketInfo, remaining: number, brain: ChartBrain, quotes: MarketQuotes): Promise<void> {
    const started = Date.now();
    try {
      const r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.openAiApiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: config.llmModel,
          reasoning: { effort: "none" },
          input: compactPrompt(market, remaining, brain, quotes),
          text: {
            format: {
              type: "json_schema",
              name: "sammy_chart_opinion",
              strict: true,
              schema: opinionSchema,
            },
          },
          max_output_tokens: 300,
        }),
        signal: AbortSignal.timeout(config.llmTimeoutMs),
      });
      const json = await r.json() as any;
      if (!r.ok) throw new Error(`OpenAI HTTP ${r.status}: ${json?.error?.message ?? "request failed"}`);
      this.latest = parseOpinion(extractText(json), Date.now() - started, market.slug);
    } catch (err) {
      this.latest = {
        generatedAt: new Date().toISOString(), market: market.slug, bias: "Wait", quality: "weak",
        regime: "llm_error", reason: err instanceof Error ? err.message : String(err), latencyMs: Date.now() - started,
        error: "request_error",
      };
    }
  }
}

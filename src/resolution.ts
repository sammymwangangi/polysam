import { config } from "./config.js";
import type { SideName } from "./types.js";
import { gammaFailed, gammaOk, gammaUsable, outcomeViaClob } from "./gammaFallback.js";

function parseMaybeJson<T>(value: unknown): T | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") {
    try { return JSON.parse(value) as T; } catch { return undefined; }
  }
  return value as T;
}

/** Official result: Gamma first; when Gamma is unreachable, the CLOB market's winning token (same strictness). */
export async function officialOutcome(slug: string, conditionId?: string): Promise<{ outcome?: SideName; closed: boolean; evidence: any }> {
  if (gammaUsable()) {
    try {
      const out = await gammaOutcome(slug, conditionId);
      gammaOk();
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/HTTP (403|404|429|5\d\d)|fetch failed|timeout|aborted/i.test(msg)) throw err;
      // A 404 for a market we traded means Gamma is degraded (it has 404'd every market at once), not that
      // the market never existed; the CLOB answers with the same strictness.
      if (!/HTTP 404/.test(msg)) gammaFailed(msg);
    }
  }
  if (!conditionId) throw new Error(`Gamma unreachable and no condition id for ${slug}`);
  return outcomeViaClob(slug, conditionId);
}

async function gammaOutcome(slug: string, conditionId?: string): Promise<{ outcome?: SideName; closed: boolean; evidence: any }> {
  const url = `${config.gammaBase}/events/slug/${encodeURIComponent(slug)}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Gamma ${slug}: HTTP ${r.status}`);
  const event = await r.json() as any;
  const markets = Array.isArray(event?.markets) ? event.markets : [];
  const market = conditionId
    ? markets.find((m: any) => String(m?.conditionId ?? m?.condition_id ?? "") === conditionId) ?? markets[0]
    : markets[0];
  if (!market) return { closed: false, evidence: { reason: "no market object" } };

  const outcomes = parseMaybeJson<string[]>(market.outcomes) ?? [];
  const pricesRaw = parseMaybeJson<Array<string | number>>(market.outcomePrices ?? market.outcome_prices) ?? [];
  const prices = pricesRaw.map(Number);
  const closed = Boolean(market.closed ?? event.closed);
  const winnerIx = prices.findIndex((p) => Number.isFinite(p) && p >= 0.999);
  const loserOk = prices.every((p, i) => i === winnerIx || !Number.isFinite(p) || p <= 0.001);
  const winner = winnerIx >= 0 ? outcomes[winnerIx] : undefined;
  const outcome = closed && loserOk && (winner === "Up" || winner === "Down") ? winner : undefined;
  return {
    outcome,
    closed,
    evidence: {
      eventClosed: Boolean(event.closed),
      marketClosed: Boolean(market.closed),
      conditionId: market.conditionId ?? market.condition_id,
      outcomes,
      outcomePrices: prices,
      closedTime: market.closedTime ?? market.closed_time,
    },
  };
}

import { config } from "./config.js";
import { alerts } from "./alerts.js";
import type { MarketInfo, SideName } from "./types.js";

/**
 * Backup path for when the Gamma API is unreachable (e.g. CloudFront answering HTTP 403 for this connection).
 * The market's condition id is read from Polymarket's public event page, and everything the bot relies on
 * (slug, token ids, tick size, result) comes from the CLOB API, which is checked against the exact slug.
 */
const health = { failing: false, retryGammaAt: 0, lastError: "" };

/** False while Gamma is known to be failing; it is retried every 10 minutes. */
export function gammaUsable(): boolean { return !health.failing || Date.now() >= health.retryGammaAt; }

export function gammaFailed(err: string): void {
  if (!health.failing) {
    console.warn(`[gamma] ${err}; switching to the polymarket.com + CLOB fallback`);
    alerts.send(`🌐 Polymarket Gamma API unreachable (${err}). Using the backup route (polymarket.com + CLOB) to find markets and results. Trading continues.`, { key: "gamma_down", minIntervalMs: 6 * 3600e3 });
  }
  health.failing = true;
  health.lastError = err;
  health.retryGammaAt = Date.now() + 10 * 60_000;
}

export function gammaOk(): void {
  if (health.failing) {
    console.log("[gamma] Gamma API reachable again");
    alerts.send("✅ Polymarket Gamma API is reachable again.", { key: "gamma_up", minIntervalMs: 60 * 60_000 });
  }
  health.failing = false;
}

async function clobMarket(conditionId: string): Promise<any | undefined> {
  const r = await fetch(`${config.clobRest}/markets/${conditionId}`, { signal: AbortSignal.timeout(5_000) });
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`CLOB market ${conditionId.slice(0, 10)}…: HTTP ${r.status}`);
  return r.json();
}

/** Condition ids that appear next to the slug on polymarket.com/event/<slug> (the page embeds its JSON). */
async function conditionIdsFromWeb(slug: string): Promise<string[]> {
  const r = await fetch(`https://polymarket.com/event/${encodeURIComponent(slug)}`, {
    signal: AbortSignal.timeout(8_000),
    headers: { "user-agent": "Mozilla/5.0 (sammy-trader)", accept: "text/html" },
  });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`polymarket.com event page: HTTP ${r.status}`);
  const html = (await r.text()).replace(/\\"/g, '"');
  const out = new Set<string>();
  for (let i = html.indexOf(`"slug":"${slug}"`); i >= 0; i = html.indexOf(`"slug":"${slug}"`, i + 1)) {
    for (const m of html.slice(Math.max(0, i - 6_000), i + 8_000).matchAll(/"conditionId":"(0x[0-9a-fA-F]{64})"/g)) out.add(m[1]);
  }
  return [...out];
}

/** The 5-minute market for `slug`, or undefined if Polymarket has no such market (yet). */
export async function discoverViaClob(slug: string): Promise<MarketInfo | undefined> {
  const startSec = Number(slug.match(/-(\d{10})$/)?.[1]);
  if (!startSec) return undefined;
  for (const cid of await conditionIdsFromWeb(slug)) {
    const m = await clobMarket(cid);
    if (m?.market_slug !== slug) continue;
    const tokens: any[] = Array.isArray(m.tokens) ? m.tokens : [];
    const up = tokens.find((t) => String(t.outcome).toLowerCase() === "up");
    const down = tokens.find((t) => String(t.outcome).toLowerCase() === "down");
    if (!up?.token_id || !down?.token_id) continue;
    return {
      slug, conditionId: m.condition_id, startSec, endSec: startSec + config.windowSeconds,
      upTokenId: String(up.token_id), downTokenId: String(down.token_id),
      tickSize: Number(m.minimum_tick_size ?? 0.01), negRisk: Boolean(m.neg_risk), question: m.question,
    };
  }
  return undefined;
}

/** Official result from the CLOB: the market must be closed, match the slug, and have exactly one winning token at ~$1. */
export async function outcomeViaClob(slug: string, conditionId: string): Promise<{ outcome?: SideName; closed: boolean; evidence: any }> {
  const m = await clobMarket(conditionId);
  if (!m) return { closed: false, evidence: { source: "CLOB", reason: "market not found" } };
  if (m.market_slug && m.market_slug !== slug) throw new Error(`CLOB market ${conditionId.slice(0, 10)}… is ${m.market_slug}, not ${slug}`);
  const tokens: any[] = Array.isArray(m.tokens) ? m.tokens : [];
  const winners = tokens.filter((t) => t.winner === true);
  const w = winners.length === 1 ? winners[0] : undefined;
  const losersOk = tokens.every((t) => t === w || Number(t.price) <= 0.001);
  const name = String(w?.outcome ?? "");
  const outcome = m.closed && w && Number(w.price) >= 0.999 && losersOk && (name === "Up" || name === "Down") ? name as SideName : undefined;
  return {
    outcome, closed: Boolean(m.closed),
    evidence: { source: "CLOB market tokens (Gamma unreachable)", marketClosed: Boolean(m.closed), conditionId, tokens: tokens.map((t) => ({ outcome: t.outcome, winner: t.winner, price: t.price })) },
  };
}

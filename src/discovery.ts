import { config } from "./config.js";
import type { MarketInfo } from "./types.js";
import { discoverViaClob, gammaFailed, gammaOk, gammaUsable } from "./gammaFallback.js";

function parseMaybeJson<T>(value: unknown): T | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") {
    try { return JSON.parse(value) as T; } catch { return undefined; }
  }
  return value as T;
}

function suffixTs(slug: string): number | undefined {
  const m = slug.match(/-(\d{10})$/);
  return m ? Number(m[1]) : undefined;
}

function marketFromEvent(event: any): MarketInfo | undefined {
  const markets = Array.isArray(event?.markets) ? event.markets : [];
  for (const m of markets) {
    const outcomes = parseMaybeJson<string[]>(m.outcomes) ?? [];
    const tokens = parseMaybeJson<string[]>(m.clobTokenIds ?? m.clob_token_ids) ?? [];
    const upIx = outcomes.findIndex((x) => x.toLowerCase() === "up");
    const downIx = outcomes.findIndex((x) => x.toLowerCase() === "down");
    if (upIx < 0 || downIx < 0 || !tokens[upIx] || !tokens[downIx]) continue;
    const slug = event.slug ?? m.slug;
    const startSec = suffixTs(slug);
    if (!startSec) continue;
    return {
      slug,
      conditionId: m.conditionId ?? m.condition_id,
      startSec,
      endSec: startSec + config.windowSeconds,
      upTokenId: tokens[upIx],
      downTokenId: tokens[downIx],
      tickSize: Number(m.orderPriceMinTickSize ?? m.order_price_min_tick_size ?? 0.01),
      negRisk: Boolean(m.negRisk ?? m.neg_risk ?? false),
      question: m.question ?? event.title,
    };
  }
  return undefined;
}

async function fetchEvent(slug: string): Promise<any | undefined> {
  const url = `${config.gammaBase}/events/slug/${encodeURIComponent(slug)}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (r.status === 404) return undefined;
  if (!r.ok) throw new Error(`Gamma event fetch failed: HTTP ${r.status}`);
  return r.json();
}

/** Gamma first; if Gamma is unreachable, the polymarket.com + CLOB backup (see gammaFallback.ts). */
/**
 * Gamma first; if Gamma is unreachable, the polymarket.com + CLOB backup (see gammaFallback.ts).
 * `mustExist` (the market that should be live now): a Gamma "not found" is cross-checked with the backup,
 * because a degraded Gamma has answered 404 for every market, old and new.
 */
async function findMarket(slug: string, mustExist = false): Promise<MarketInfo | undefined> {
  if (gammaUsable()) {
    try {
      const event = await fetchEvent(slug);
      if (event) { gammaOk(); return marketFromEvent(event); }
      if (!mustExist) return undefined;
      const backup = await discoverViaClob(slug);
      if (backup) gammaFailed("Gamma answers 404 for the live market");
      return backup;
    } catch (err) {
      gammaFailed(err instanceof Error ? err.message : String(err));
    }
  }
  return discoverViaClob(slug);
}

/** Slug prefix of an Up/Down market, e.g. "eth-updown-5m" or "btc-updown-15m". */
export function slugPrefix(asset: string, windowSeconds: number): string {
  return `${asset.toLowerCase()}-updown-${Math.round(windowSeconds / 60)}m`;
}

/** The configured market (ASSET + WINDOW_SECONDS, default ETH 5m). */
export const MARKET_PREFIX = slugPrefix(config.asset, config.windowSeconds);

/** The live market for `prefix` (default: the configured one). 5m markets only, unless WINDOW_SECONDS says 15m. */
export async function discoverMarket(nowSec = Math.floor(Date.now() / 1000), prefix = MARKET_PREFIX): Promise<MarketInfo> {
  const base = nowSec - (nowSec % config.windowSeconds);
  // Current first; next/previous make rollover tolerant.
  const candidates = [base, base + config.windowSeconds, base - config.windowSeconds];
  for (const ts of candidates) {
    const slug = `${prefix}-${ts}`;
    const market = await findMarket(slug, ts === base);
    if (market && market.startSec <= nowSec && nowSec < market.endSec) return market;
  }
  throw new Error(`Could not discover active ${prefix} market near ${base}.`);
}

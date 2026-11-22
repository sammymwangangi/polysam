import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { config } from "./config.js";

/**
 * WEBSITE: the landing page and SAMMY Terminal (`npm run site`). A separate process from the trading bot, so a
 * busy website can never slow an order.
 *
 * - Static pages from site/ ("/" landing, "/terminal").
 * - /data/results.json and /data/watch.json: the public snapshots the bot writes to data/site/.
 * - /api/markets: the current Polymarket Up/Down markets (SITE_COINS x SITE_WINDOWS) with their outcome tokens and
 *   price to beat. Fetched here once per market and cached, because Polymarket's price-to-beat endpoint is not
 *   readable from other websites and Gamma is blocked from some home connections. Live prices (Chainlink via
 *   Polymarket's price stream) and order books are read by each visitor's browser directly from Polymarket.
 *
 * Listens on SITE_HOST:SITE_PORT (127.0.0.1:8090 by default). Read-only: no keys, no orders, no wallet.
 */

const SITE_DIR = path.resolve("site");
const DATA_DIR = path.resolve("data", "site");
const UA = "sammy-terminal/1.0 (+https://t.me/eth5m_official)";
const REFRESH_MS = 3_000;

type Market = {
  coin: string; minutes: number; slug: string; title: string; url: string;
  startMs: number; endMs: number; upToken: string; downToken: string; liquidity: number;
  priceToBeat: number | null;
};
type Entry = { market?: Market; missing?: boolean; gammaTriedAt: number; ptbTriedAt: number };

const cache = new Map<string, Entry>();
let marketsJson = JSON.stringify({ now: Date.now(), markets: [] });
let lastWarnAt = 0;
const warn = (msg: string) => { if (Date.now() - lastWarnAt > 5 * 60_000) { lastWarnAt = Date.now(); console.warn(`[site] ${msg}`); } };

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
  return r.json();
}

const parseList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? (JSON.parse(v) as unknown[]).map(String) : []);

async function loadMarket(coin: string, minutes: number, startMs: number): Promise<Market | undefined> {
  const slug = `${coin}-updown-${minutes}m-${Math.floor(startMs / 1000)}`;
  const events = await getJson(`${config.gammaBase}/events?slug=${slug}`);
  const ev = Array.isArray(events) ? events[0] : undefined;
  const m = ev?.markets?.[0];
  if (!m) return undefined;
  const outcomes = parseList(m.outcomes), tokens = parseList(m.clobTokenIds);
  const up = outcomes.findIndex((o) => /^up$/i.test(o)), down = outcomes.findIndex((o) => /^down$/i.test(o));
  if (up < 0 || down < 0 || !tokens[up] || !tokens[down]) return undefined;
  const ptb = Number(ev.eventMetadata?.priceToBeat);
  return {
    coin, minutes, slug, title: String(ev.title ?? slug), url: `https://polymarket.com/event/${slug}`,
    startMs, endMs: startMs + minutes * 60_000, upToken: tokens[up], downToken: tokens[down],
    liquidity: Math.round(Number(ev.liquidity) || 0), priceToBeat: Number.isFinite(ptb) && ptb > 0 ? ptb : null,
  };
}

/** The price the market settles against (Chainlink 60 s average at the start), from Polymarket's own endpoint. */
async function loadPriceToBeat(m: Market): Promise<number | null> {
  const q = new URLSearchParams({
    symbol: m.coin.toUpperCase(), eventStartTime: new Date(m.startMs).toISOString().replace(".000Z", "Z"),
    variant: m.minutes === 5 ? "fiveminute" : "fifteen", endDate: new Date(m.endMs).toISOString().replace(".000Z", "Z"),
  });
  const j = await getJson(`https://polymarket.com/api/crypto/crypto-price?${q}`);
  const v = Number(j?.openPrice);
  return Number.isFinite(v) && v > 0 ? v : null;
}

let refreshing = false;
async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    const now = Date.now();
    const wanted: { key: string; coin: string; minutes: number; startMs: number }[] = [];
    for (const minutes of config.siteWindows) {
      const span = minutes * 60_000, start = Math.floor(now / span) * span;
      for (const coin of config.siteCoins) {
        for (const s of [start, start + span]) wanted.push({ key: `${coin}-${minutes}-${s}`, coin, minutes, startMs: s });
      }
    }
    await Promise.all(wanted.map(async (w) => {
      let e = cache.get(w.key);
      if (!e) { e = { gammaTriedAt: 0, ptbTriedAt: 0 }; cache.set(w.key, e); }
      if (!e.market && now - e.gammaTriedAt >= (e.missing ? 30_000 : 10_000)) {
        e.gammaTriedAt = now;
        try {
          e.market = await loadMarket(w.coin, w.minutes, w.startMs);
          e.missing = !e.market; // not listed (yet): try again in 30 s
        } catch (err) { warn(`market list: ${err instanceof Error ? err.message : String(err)}`); }
      }
      const m = e.market;
      if (m && m.priceToBeat == null && m.startMs <= now && now - e.ptbTriedAt >= 4_000) {
        e.ptbTriedAt = now;
        try { m.priceToBeat = await loadPriceToBeat(m); } catch (err) { warn(`price to beat: ${err instanceof Error ? err.message : String(err)}`); }
      }
    }));
    const keep = new Set(wanted.map((w) => w.key));
    for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
    const markets = wanted.map((w) => cache.get(w.key)?.market).filter((m): m is Market => Boolean(m));
    marketsJson = JSON.stringify({ now, markets });
  } finally {
    refreshing = false;
  }
}

// ---------- HTTP ----------

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".webp": "image/webp", ".jpg": "image/jpeg", ".txt": "text/plain; charset=utf-8",
};
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com", "img-src 'self' data:",
  "connect-src 'self' https://clob.polymarket.com wss://ws-live-data.polymarket.com",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join("; ");

function send(res: http.ServerResponse, status: number, body: string | Buffer, type: string, cache: string): void {
  res.writeHead(status, {
    "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin", "content-security-policy": CSP,
  });
  res.end(body);
}

function serveFile(res: http.ServerResponse, file: string, cache: string): void {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "Not found", "text/plain; charset=utf-8", "no-store");
    send(res, 200, buf, TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", cache);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain; charset=utf-8", "no-store");
  let pathname: string;
  try { pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname); } catch { return send(res, 400, "Bad request", "text/plain; charset=utf-8", "no-store"); }

  if (pathname === "/api/markets") return send(res, 200, marketsJson, TYPES[".json"], "no-store");
  if (pathname === "/data/results.json" || pathname === "/data/watch.json") return serveFile(res, path.join(DATA_DIR, path.basename(pathname)), "no-cache");
  if (pathname === "/healthz") return send(res, 200, "ok", "text/plain; charset=utf-8", "no-store");

  const page = pathname === "/" ? "/index.html" : pathname === "/terminal" ? "/terminal.html" : pathname;
  const file = path.resolve(SITE_DIR, `.${page}`);
  if (!file.startsWith(SITE_DIR + path.sep)) return send(res, 403, "Forbidden", "text/plain; charset=utf-8", "no-store");
  serveFile(res, file, page.endsWith(".html") ? "no-cache" : "public, max-age=300");
});

void refresh();
setInterval(() => void refresh(), REFRESH_MS);
server.listen(config.sitePort, config.siteHost, () => {
  console.log(`[site] SAMMY website on http://${config.siteHost}:${config.sitePort} · terminal: ${config.siteCoins.join(", ")} at ${config.siteWindows.join(" and ")} min`);
});

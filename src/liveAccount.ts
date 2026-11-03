import "./polymarketUserAgent.js";
import { createPublicClient, type Activity, type Position } from "@polymarket/client";
import { config } from "./config.js";
import { fetchGeoblock } from "./geoblock.js";
import type { RealAccountActivity, RealAccountPosition, RealAccountSnapshot } from "./types.js";

function n(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const x = Number(v);
    if (Number.isFinite(x)) return x;
  }
  return undefined;
}
function s(v: unknown): string | undefined { return typeof v === "string" ? v : undefined; }
function mask(addr: string): string { return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr; }

// Data API v2 via the official SDK: it validates the v2 envelope and throws on an
// unexpected shape, so a contract change fails the sync instead of reading as "no positions".
let dataClient: ReturnType<typeof createPublicClient> | undefined;
function client() { return (dataClient ??= createPublicClient()); }

function withTimeout<T>(p: Promise<T>, label: string, ms = 7000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function normalizePosition(p: Position): RealAccountPosition {
  return {
    proxyWallet: p.wallet, asset: p.assetId, conditionId: p.conditionId,
    size: n(p.currentSize), avgPrice: n(p.avgPrice), currentValue: n(p.currentValue),
    cashPnl: n(p.unrealizedPnl), percentPnl: n(p.percentPnl), title: p.title, slug: p.slug,
    outcome: p.outcome, endDate: p.endDate, redeemable: p.redeemable, raw: p,
  };
}
function normalizeActivity(a: Activity): RealAccountActivity {
  // Fields vary by activity type (TRADE carries side/price/outcome; REDEEM carries amount/title; ...).
  const o = a as unknown as Record<string, unknown>;
  const ts = n(o.timestamp);
  return {
    proxyWallet: s(o.wallet), timestamp: ts == null ? undefined : Math.floor(ts / 1000), conditionId: s(o.conditionId), type: s(o.type),
    size: n(o.shares), usdcSize: n(o.amount), price: n(o.price), asset: s(o.assetId), side: s(o.side),
    outcome: s(o.outcome), title: s(o.title), slug: s(o.slug), transactionHash: s(o.transactionHash), raw: a,
  };
}

function balanceOfCalldata(address: string): string {
  const clean = address.toLowerCase().replace(/^0x/, "");
  return `0x70a08231${clean.padStart(64, "0")}`;
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function readPusdBalanceFrom(rpcUrl: string, wallet: string): Promise<number> {
  const r = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "eth_call",
      params: [{ to: config.pusdContract, data: balanceOfCalldata(wallet) }, "latest"],
    }),
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) throw new Error(`Polygon RPC HTTP ${r.status}`);
  const body = await r.json() as { result?: string; error?: { message?: string } };
  if (body.error) throw new Error(`Polygon RPC: ${body.error.message ?? "eth_call failed"}`);
  if (!body.result || !/^0x[0-9a-fA-F]+$/.test(body.result)) throw new Error("Polygon RPC returned invalid pUSD balance");
  const raw = BigInt(body.result);
  return Number(raw) / 1_000_000;
}

// Public RPCs regularly shed load (429/5xx/529). Walk the primary + fallbacks,
// with a short backoff between full passes, before reporting a failure.
export async function readPusdBalance(wallet = config.polymarketWalletAddress): Promise<number> {
  if (!/^0x[a-fA-F0-9]{40}$/.test(wallet)) throw new Error("invalid wallet for pUSD balance query");
  const urls = [...new Set([config.polygonRpcUrl, ...config.polygonRpcFallbackUrls])];
  const errors: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    if (pass > 0) await sleep(1_000);
    for (const url of urls) {
      try {
        return await readPusdBalanceFrom(url, wallet);
      } catch (err) {
        errors.push(`${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  throw new Error(`Polygon RPC unavailable (${errors.slice(-urls.length).join("; ")})`);
}

export class LiveAccountMonitor {
  private latest: RealAccountSnapshot = {
    mode: config.realAccountMode as "off" | "readonly" | "shadow" | "live",
    configured: config.realAccountMode !== "off" && Boolean(config.polymarketWalletAddress),
    connected: false,
    wallet: config.polymarketWalletAddress || undefined,
    maskedWallet: config.polymarketWalletAddress ? mask(config.polymarketWalletAddress) : undefined,
    positions: [], recentActivity: [],
  };
  private lastSyncMs = 0;

  get snapshot(): RealAccountSnapshot {
    const out = structuredClone(this.latest);
    out.syncAgeMs = this.lastSyncMs ? Math.max(0, Date.now() - this.lastSyncMs) : undefined;
    return out;
  }

  async sync(): Promise<RealAccountSnapshot> {
    if (config.realAccountMode === "off") return this.snapshot;
    const wallet = config.polymarketWalletAddress;
    try {
      const c = client();
      // status OPEN (the v2 default) also includes settled-but-unredeemed winners, matching v1 /positions.
      const [positionsPage, value, activityPage, geo, cashBalanceUsd] = await Promise.all([
        withTimeout(c.listPositions({ user: wallet, pageSize: 100 }).firstPage(), "positions"),
        withTimeout(c.fetchPortfolioValue({ user: wallet }), "portfolio value"),
        withTimeout(c.listActivity({ user: wallet, pageSize: 30 }).firstPage(), "activity"),
        fetchGeoblock(),
        readPusdBalance(wallet),
      ]);
      const positions = positionsPage.items.map(normalizePosition);
      const activity = activityPage.items.map(normalizeActivity);
      const portfolioValueUsd = n(value.value);
      const totalEquityUsd = cashBalanceUsd + (portfolioValueUsd ?? 0);
      const syncedAt = new Date().toISOString();
      this.lastSyncMs = Date.now();
      this.latest = {
        mode: config.realAccountMode as "readonly" | "shadow" | "live",
        configured: true, connected: true, wallet, maskedWallet: mask(wallet), syncedAt, syncAgeMs: 0,
        cashBalanceUsd, portfolioValueUsd, totalEquityUsd, positions, recentActivity: activity,
        geoblock: geo,
      };
    } catch (err) {
      this.latest = {
        ...this.latest,
        connected: false,
        error: err instanceof Error ? err.message : String(err),
        syncedAt: new Date().toISOString(),
      };
      this.lastSyncMs = Date.now();
    }
    return this.snapshot;
  }
}

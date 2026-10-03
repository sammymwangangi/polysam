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

async function getJson(path: string, params: Record<string, string | number | boolean | undefined>): Promise<unknown> {
  const u = new URL(path, config.dataApiBase);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
  const r = await fetch(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error(`${u.pathname} HTTP ${r.status}`);
  return r.json();
}

function normalizePosition(x: unknown): RealAccountPosition {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  return {
    proxyWallet: s(o.proxyWallet), asset: s(o.asset), conditionId: s(o.conditionId),
    size: n(o.size) ?? n(o.positionSize), avgPrice: n(o.avgPrice), currentValue: n(o.currentValue),
    cashPnl: n(o.cashPnl), percentPnl: n(o.percentPnl), title: s(o.title), slug: s(o.slug),
    outcome: s(o.outcome), endDate: s(o.endDate), raw: x,
  };
}
function normalizeActivity(x: unknown): RealAccountActivity {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  return {
    proxyWallet: s(o.proxyWallet), timestamp: n(o.timestamp), conditionId: s(o.conditionId), type: s(o.type),
    size: n(o.size), usdcSize: n(o.usdcSize), price: n(o.price), asset: s(o.asset), side: s(o.side),
    outcome: s(o.outcome), title: s(o.title), slug: s(o.slug), transactionHash: s(o.transactionHash), raw: x,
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
      const [positionsRaw, valueRaw, activityRaw, geo, cashBalanceUsd] = await Promise.all([
        getJson("/positions", { user: wallet, limit: 100, offset: 0, sizeThreshold: 0.001 }),
        getJson("/value", { user: wallet }),
        getJson("/activity", { user: wallet, limit: 30, offset: 0 }),
        fetchGeoblock(),
        readPusdBalance(wallet),
      ]);
      const positions = Array.isArray(positionsRaw) ? positionsRaw.map(normalizePosition) : [];
      const activity = Array.isArray(activityRaw) ? activityRaw.map(normalizeActivity) : [];
      let portfolioValueUsd: number | undefined;
      if (Array.isArray(valueRaw)) {
        const row = valueRaw[0] as Record<string, unknown> | undefined;
        portfolioValueUsd = n(row?.value);
      } else if (valueRaw && typeof valueRaw === "object") {
        portfolioValueUsd = n((valueRaw as Record<string, unknown>).value);
      }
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

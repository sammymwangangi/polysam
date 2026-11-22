import { mm } from "./mmConfig.js";

/**
 * Binance trade prices for the quoted coins (aggTrade stream, ~0.1s behind the exchange from Zurich).
 * Used only as a danger detector: a sharp move means the Polymarket book is about to reprice, and resting
 * quotes would be picked off. It never trades on Binance.
 */
export class BinancePrices {
  private ticks = new Map<string, Array<{ t: number; p: number }>>();
  /** Last trade price of each second, kept ~30 minutes (start prices and volatility for fair-value mode). */
  private secs = new Map<string, Array<{ s: number; p: number }>>();
  private volCache = new Map<string, { at: number; v?: number }>();
  private ws?: WebSocket;
  private stopped = false;
  private retry = 0;
  lastMessageAt = 0;

  constructor(private coins: string[]) { for (const c of coins) { this.ticks.set(c, []); this.secs.set(c, []); } }

  start(): void {
    this.stopped = false;
    const streams = this.coins.map((c) => `${c}usdt@aggTrade`).join("/");
    const ws = new WebSocket(`${mm.binanceWs}?streams=${streams}`);
    this.ws = ws;
    ws.addEventListener("open", () => { this.retry = 0; });
    ws.addEventListener("message", (ev) => {
      let m: any; try { m = JSON.parse(String(ev.data)); } catch { return; }
      const d = m?.data; const coin = String(d?.s ?? "").toLowerCase().replace(/usdt$/, "");
      const arr = this.ticks.get(coin); const p = Number(d?.p); if (!arr || !(p > 0)) return;
      const now = Date.now(); this.lastMessageAt = now;
      arr.push({ t: now, p });
      const sa = this.secs.get(coin)!, sec = Math.floor(now / 1000), ls = sa.at(-1);
      if (ls && ls.s === sec) ls.p = p; else { sa.push({ s: sec, p }); if (sa.length > 1_900) sa.splice(0, sa.length - 1_800); }
      if (arr.length > 4000 || (arr.length > 50 && now - arr[0].t > 120_000)) arr.splice(0, arr.findIndex((x) => now - x.t <= 60_000));
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws || this.stopped) return;
      setTimeout(() => this.start(), Math.min(10_000, 500 * 2 ** this.retry++));
    });
    ws.addEventListener("error", () => { /* close follows */ });
  }

  stop(): void { this.stopped = true; try { this.ws?.close(); } catch { /* closing */ } }

  last(coin: string): { t: number; p: number } | undefined { return this.ticks.get(coin)?.at(-1); }

  /** Seconds since the last trade for `coin` (Infinity if none). */
  ageMs(coin: string): number { const l = this.last(coin); return l ? Date.now() - l.t : Infinity; }

  /** Last price seen before `sec` (unix seconds), or undefined if we were not watching then (5s tolerance). */
  priceBefore(coin: string, sec: number): number | undefined {
    const sa = this.secs.get(coin); if (!sa) return undefined;
    for (let i = sa.length - 1; i >= 0; i--) if (sa[i].s < sec) return sa[i].s >= sec - 5 ? sa[i].p : undefined;
    return undefined;
  }

  /** Mean of the 1s prices in [fromSec, toSec) and how many seconds had a price. */
  meanBetween(coin: string, fromSec: number, toSec: number): { mean: number; n: number } | undefined {
    const sa = this.secs.get(coin); if (!sa) return undefined;
    let s = 0, n = 0;
    for (let i = sa.length - 1; i >= 0 && sa[i].s >= fromSec; i--) if (sa[i].s < toSec) { s += sa[i].p; n++; }
    return n ? { mean: s / n, n } : undefined;
  }

  /** Volatility per sqrt(second) from 10-second log returns over MM_FV_VOL_WINDOW_SEC (cached 5s). */
  volPerSec(coin: string): number | undefined {
    const now = Date.now(), c = this.volCache.get(coin);
    if (c && now - c.at < 5_000) return c.v;
    const sa = this.secs.get(coin) ?? [];
    const end = Math.floor(now / 1000), start = Math.max(sa[0]?.s ?? end, end - mm.fvVolWindowSec);
    const pts: number[] = [];
    let j = 0;
    for (let t = start; t <= end && sa.length; t += 10) { while (j + 1 < sa.length && sa[j + 1].s <= t) j++; if (sa[j].s <= t) pts.push(sa[j].p); }
    let v: number | undefined;
    if (pts.length >= 19) {
      let ss = 0; for (let i = 1; i < pts.length; i++) ss += Math.log(pts[i] / pts[i - 1]) ** 2;
      v = Math.max(0.5e-4, Math.sqrt(ss / (pts.length - 1) / 10)); // floor 0.5 bp per sqrt(second)
    }
    this.volCache.set(coin, { at: now, v });
    return v;
  }

  /** Largest move (basis points, absolute) between any trade in the last `windowMs` and the latest trade. */
  moveBps(coin: string, windowMs: number): number {
    const arr = this.ticks.get(coin); const last = arr?.at(-1); if (!arr || !last) return 0;
    let worst = 0;
    for (let i = arr.length - 1; i >= 0 && last.t - arr[i].t <= windowMs; i--) worst = Math.max(worst, Math.abs(Math.log(last.p / arr[i].p)) * 1e4);
    return worst;
  }
}

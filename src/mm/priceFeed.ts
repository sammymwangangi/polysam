import { mm } from "./mmConfig.js";

/**
 * Binance trade prices for the quoted coins (aggTrade stream, ~0.1s behind the exchange from Zurich).
 * Used only as a danger detector: a sharp move means the Polymarket book is about to reprice, and resting
 * quotes would be picked off. It never trades on Binance.
 */
export class BinancePrices {
  private ticks = new Map<string, Array<{ t: number; p: number }>>();
  private ws?: WebSocket;
  private stopped = false;
  private retry = 0;
  lastMessageAt = 0;

  constructor(private coins: string[]) { for (const c of coins) this.ticks.set(c, []); }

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

  /** Largest move (basis points, absolute) between any trade in the last `windowMs` and the latest trade. */
  moveBps(coin: string, windowMs: number): number {
    const arr = this.ticks.get(coin); const last = arr?.at(-1); if (!arr || !last) return 0;
    let worst = 0;
    for (let i = arr.length - 1; i >= 0 && last.t - arr[i].t <= windowMs; i--) worst = Math.max(worst, Math.abs(Math.log(last.p / arr[i].p)) * 1e4);
    return worst;
  }
}

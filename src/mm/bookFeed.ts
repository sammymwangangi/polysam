import { config } from "../config.js";
import { mm } from "./mmConfig.js";

/** One taker trade as Polymarket reports it: on the token the taker traded, with the taker's side. */
export interface Trade { tsMs: number; assetId: string; side: "BUY" | "SELL"; price: number; size: number }

/** Price key in thousandths, so 0.01 and 0.001 ticks both work. */
export const pk = (price: number): number => Math.round(price * 1000);

interface TokenBook { bids: Map<number, number>; asks: Map<number, number>; bestBid?: number; bestAsk?: number; updatedAt: number }

/**
 * Full-depth order book and trade stream for ONE market's two tokens (market channel, read-only).
 * Up and Down share one book on Polymarket: an Up bid at p is also a Down ask at 1-p, and each trade is
 * reported once, on the token the taker traded.
 */
export class BookFeed {
  readonly books = new Map<string, TokenBook>();
  onTrade?: (t: Trade) => void;
  onChange?: () => void;
  onRawMessage?: (raw: string) => void;
  lagMs = 0;
  connected = false;
  lastMessageAt = 0;
  private ws?: WebSocket;
  private stopped = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private retry = 0;
  private tickSizes = new Map<string, number>();

  constructor(private assetIds: string[]) {
    for (const id of assetIds) this.books.set(id, { bids: new Map(), asks: new Map(), updatedAt: 0 });
  }

  start(): void { this.stopped = false; this.open(); }

  stop(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    try { this.ws?.close(); } catch { /* closing */ }
    this.connected = false;
  }

  best(assetId: string): { bid?: number; ask?: number } {
    const b = this.books.get(assetId);
    return { bid: b?.bestBid, ask: b?.bestAsk };
  }

  /** Shares resting at `price` on the bid side of `assetId`. */
  bidSizeAt(assetId: string, price: number): number {
    return this.books.get(assetId)?.bids.get(pk(price)) ?? 0;
  }

  tickSize(assetId: string): number | undefined { return this.tickSizes.get(assetId); }

  /** Ask levels of `assetId`, cheapest first (what a taker BUY walks through). */
  askLevels(assetId: string): Array<{ price: number; size: number }> {
    const asks = this.books.get(assetId)?.asks;
    if (!asks) return [];
    return [...asks.entries()].filter(([, s]) => s > 0).sort((a, b) => a[0] - b[0]).map(([k, size]) => ({ price: k / 1000, size }));
  }

  /** True while the stream is connected, current and has a two-sided book for every token. */
  healthy(): boolean {
    if (!this.connected || this.lagMs > mm.maxBookLagMs || Date.now() - this.lastMessageAt > 15_000) return false;
    for (const b of this.books.values()) if (b.bestBid == null || b.bestAsk == null) return false;
    return true;
  }

  private open(): void {
    if (this.stopped) return;
    const ws = new WebSocket(config.clobWs);
    this.ws = ws;
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.connected = true; this.retry = 0; this.lastMessageAt = Date.now();
      ws.send(JSON.stringify({ assets_ids: this.assetIds, type: "market" }));
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send("PING"); }, 10_000);
    });
    ws.addEventListener("message", (ev) => { if (this.ws === ws) this.onMessage(String(ev.data)); });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.connected = false;
      for (const b of this.books.values()) { b.bids.clear(); b.asks.clear(); b.bestBid = b.bestAsk = undefined; }
      if (this.stopped) return;
      const delay = Math.min(5_000, 500 * 2 ** this.retry++);
      setTimeout(() => this.open(), delay);
    });
    ws.addEventListener("error", () => { /* close follows */ });
  }

  private onMessage(raw: string): void {
    if (raw === "PONG") return;
    this.onRawMessage?.(raw);
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    this.lastMessageAt = Date.now();
    let changed = false;
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const type = String(m?.event_type ?? "");
      const ts = Number(m?.timestamp);
      if (type === "book") {
        if (Number.isFinite(ts)) this.noteLag(Date.now() - ts);
        const b = this.books.get(String(m.asset_id)); if (!b) continue;
        b.bids.clear(); b.asks.clear();
        for (const l of m.bids ?? []) { const s = Number(l.size); if (s > 0) b.bids.set(pk(Number(l.price)), s); }
        for (const l of m.asks ?? []) { const s = Number(l.size); if (s > 0) b.asks.set(pk(Number(l.price)), s); }
        b.bestBid = b.bids.size ? Math.max(...b.bids.keys()) / 1000 : undefined;
        b.bestAsk = b.asks.size ? Math.min(...b.asks.keys()) / 1000 : undefined;
        b.updatedAt = Date.now(); changed = true;
      } else if (type === "price_change") {
        if (Number.isFinite(ts)) this.noteLag(Date.now() - ts);
        for (const c of m.price_changes ?? []) {
          const b = this.books.get(String(c.asset_id)); if (!b) continue;
          const side = c.side === "BUY" ? b.bids : b.asks, s = Number(c.size), k = pk(Number(c.price));
          if (s > 0) side.set(k, s); else side.delete(k);
          const bb = Number(c.best_bid), ba = Number(c.best_ask);
          b.bestBid = bb > 0 ? bb : undefined; b.bestAsk = ba > 0 && ba < 1 ? ba : undefined;
          b.updatedAt = Date.now(); changed = true;
        }
      } else if (type === "tick_size_change") {
        const tick = Number(m.new_tick_size);
        if (this.books.has(String(m.asset_id)) && Number.isFinite(tick) && tick > 0 && tick < 1) this.tickSizes.set(String(m.asset_id), tick);
        changed = true;
      } else if (type === "last_trade_price") {
        if (!Number.isFinite(ts) || !["SELL", "BUY"].includes(m.side)) continue;
        const t: Trade = { tsMs: ts, assetId: String(m.asset_id), side: m.side, price: Number(m.price), size: Number(m.size) };
        if (this.books.has(t.assetId) && t.size > 0 && t.price > 0) this.onTrade?.(t);
      }
    }
    if (changed) this.onChange?.();
  }

  private noteLag(lag: number): void {
    this.lagMs = Math.max(0, lag);
    if (this.lagMs > mm.maxBookLagMs * 3 && this.ws) { try { this.ws.close(); } catch { /* reconnects */ } }
  }
}

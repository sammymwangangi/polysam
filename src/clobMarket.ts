import { config } from "./config.js";
import type { MarketInfo, MarketQuotes, Quote, QuotePoint, QuoteSource, SideName } from "./types.js";

function toNum(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function toTimestampMs(v: unknown): number {
  const n = toNum(v);
  if (n == null) return Date.now();
  return n < 1e11 ? n * 1000 : n;
}

export class ClobMarketFeed {
  private ws?: WebSocket;
  readonly quotes: MarketQuotes = { Up: {}, Down: {} };
  private quoteHistory: Record<SideName, QuotePoint[]> = { Up: [], Down: [] };
  private lastShockAt: Record<SideName, number> = { Up: 0, Down: 0 };
  private tokenSide = new Map<string, SideName>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private stopped = false;
  private connected = false;
  /** Called synchronously on every bid update so stops can react between engine loop ticks. */
  onQuote?: (side: SideName) => void;

  constructor(private market: MarketInfo) {
    this.tokenSide.set(market.upTokenId, "Up");
    this.tokenSide.set(market.downTokenId, "Down");
  }

  connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  close(): void {
    this.stopped = true;
    this.connected = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.invalidateQuotes();
    this.ws?.close();
  }

  get isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  quoteAgeMs(side: SideName): number {
    const received = this.quotes[side].receivedAtMs;
    return received == null ? Infinity : Math.max(0, Date.now() - received);
  }

  isQuoteFresh(side: SideName): boolean {
    const q = this.quotes[side];
    return this.isConnected && q.bid != null && q.ask != null && this.quoteAgeMs(side) <= config.maxWsQuoteAgeMs;
  }

  askChange(side: SideName, windowMs: number): number | undefined {
    const hist = this.quoteHistory[side];
    const latest = hist.at(-1);
    if (!latest?.ask) return undefined;
    const target = latest.tsMs - windowMs;
    let prior: QuotePoint | undefined;
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      if (hist[i].tsMs <= target && hist[i].ask != null) {
        prior = hist[i];
        break;
      }
    }
    if (!prior?.ask) return undefined;
    return latest.ask - prior.ask;
  }

  shockAgeMs(side: SideName): number {
    return this.lastShockAt[side] ? Math.max(0, Date.now() - this.lastShockAt[side]) : Infinity;
  }

  isShockActive(side: SideName): boolean {
    return this.shockAgeMs(side) <= config.quoteShockCooldownMs;
  }

  private openSocket(): void {
    if (this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    this.ws = new WebSocket(config.clobWs);

    this.ws.addEventListener("open", () => {
      this.connected = true;
      this.reconnectAttempt = 0;
      console.log("[clob] websocket connected");
      this.ws?.send(JSON.stringify({
        assets_ids: [this.market.upTokenId, this.market.downTokenId],
        type: "market",
        custom_feature_enabled: true,
      }));

      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("PING");
      }, 10_000);
    });

    this.ws.addEventListener("message", (ev) => this.onMessage(String(ev.data)));
    this.ws.addEventListener("error", () => console.error("[clob] websocket error"));
    this.ws.addEventListener("close", () => {
      this.connected = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.invalidateQuotes();
      console.warn("[clob] websocket closed; quotes invalidated");
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      config.clobReconnectMaxMs,
      config.clobReconnectBaseMs * (2 ** this.reconnectAttempt),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      console.log(`[clob] reconnecting after ${delay.toFixed(0)}ms`);
      this.openSocket();
    }, delay);
  }

  private invalidateQuotes(): void {
    for (const side of ["Up", "Down"] as const) {
      this.quotes[side].bid = undefined;
      this.quotes[side].ask = undefined;
      this.quotes[side].timestampMs = undefined;
      this.quotes[side].receivedAtMs = undefined;
      this.quotes[side].source = undefined;
    }
  }

  private update(assetId: string, q: Quote, source: QuoteSource): void {
    const side = this.tokenSide.get(assetId);
    if (!side) return;
    const now = Date.now();
    Object.assign(this.quotes[side], q, {
      receivedAtMs: now,
      source,
    });

    if (q.ask != null || q.bid != null) {
      const hist = this.quoteHistory[side];
      hist.push({ tsMs: now, bid: q.bid, ask: q.ask });
      const cutoff = now - 30_000;
      if (hist.length > 2_000) this.quoteHistory[side] = hist.filter((x) => x.tsMs >= cutoff);

      if (q.ask != null) {
        const change = this.askChange(side, config.adverseAskWindowMs);
        if (change != null && change <= -config.adverseAskDrop) this.lastShockAt[side] = now;
      }
    }

    if (q.bid != null && this.onQuote) {
      try { this.onQuote(side); } catch (err) { console.error("[clob] onQuote handler failed", err); }
    }
  }

  private onMessage(raw: string): void {
    if (raw === "PONG") return;
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }

    const messages = Array.isArray(msg) ? msg : [msg];
    for (const wrapper of messages) {
      const eventType = String(wrapper?.event_type ?? wrapper?.type ?? "");
      const p = wrapper?.payload ?? wrapper;
      const ts = toTimestampMs(p?.timestamp ?? wrapper?.timestamp);

      if (eventType === "book") {
        const assetId = String(p?.asset_id ?? p?.tokenId ?? p?.token_id ?? "");
        const bids = (p?.bids ?? []).map((x: any) => toNum(x.price)).filter((x: any) => x != null) as number[];
        const asks = (p?.asks ?? []).map((x: any) => toNum(x.price)).filter((x: any) => x != null) as number[];
        this.update(assetId, {
          bid: bids.length ? Math.max(...bids) : undefined,
          ask: asks.length ? Math.min(...asks) : undefined,
          timestampMs: ts,
        }, "book");
      } else if (eventType === "best_bid_ask") {
        const assetId = String(p?.asset_id ?? p?.tokenId ?? p?.token_id ?? "");
        this.update(assetId, {
          bid: toNum(p?.best_bid ?? p?.bestBid),
          ask: toNum(p?.best_ask ?? p?.bestAsk),
          timestampMs: ts,
        }, "best_bid_ask");
      } else if (eventType === "price_change") {
        const changes = p?.price_changes ?? p?.priceChanges ?? [];
        for (const change of changes) {
          const assetId = String(change?.asset_id ?? change?.tokenId ?? change?.token_id ?? "");
          this.update(assetId, {
            bid: toNum(change?.best_bid ?? change?.bestBid),
            ask: toNum(change?.best_ask ?? change?.bestAsk),
            timestampMs: ts,
          }, "price_change");
        }
      }
    }
  }
}

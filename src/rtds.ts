import { config } from "./config.js";
import type { PriceTick } from "./types.js";

type FeedEventSink = (kind: string, payload: Record<string, unknown>) => void;

function parseTsMs(p: any): number {
  const raw = Number(p?.timestamp_ms ?? p?.timestampMs ?? p?.timestamp ?? Date.now());
  if (!Number.isFinite(raw)) return Date.now();
  return raw < 1e12 ? raw * 1000 : raw;
}

function normalizeSymbol(v: unknown): string {
  return String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The configured coin, e.g. "eth": Chainlink/TWAP use "eth/usd", the Binance stream "ethusdt". */
const COIN = config.asset.toLowerCase();

function payloadItems(m: any): any[] {
  const root = m?.payload ?? m?.data ?? m;
  if (Array.isArray(root)) return root;
  if (Array.isArray(root?.data)) return root.data.map((x: any) => ({ ...root, ...x }));
  return [root];
}

/** Reference prices for the configured coin (ETH by default): TWAP, Chainlink and the raw Binance stream. */
export class ReferenceFeed {
  private ws?: WebSocket;
  private heartbeat?: ReturnType<typeof setInterval>;
  private watchdog?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private ticks: PriceTick[] = [];
  private lastTwapReceivedAt = 0;
  private lastRawReceivedAt = 0;
  private connectedAt = 0;
  private stopped = false;
  private reconnectAttempt = 0;
  private watchdogTripCount = 0;
  private reconnectCount = 0;

  constructor(private onEvent?: FeedEventSink) {}

  connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  close(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.invalidateFreshness();
    this.ws?.close();
  }

  get latest(): PriceTick | undefined {
    return this.latestTwap ?? this.ticks.at(-1);
  }

  get latestTwap(): PriceTick | undefined {
    return this.latestBySource("twap60");
  }

  get latestRawSpot(): PriceTick | undefined {
    return this.latestBySource("raw_spot");
  }

  get latestChainlinkSpot(): PriceTick | undefined {
    return this.latestBySource("chainlink_spot");
  }

  get hasFreshTwap(): boolean {
    return this.twapAgeMs <= config.maxTwapAgeMs;
  }

  get hasFreshRawSpot(): boolean {
    return this.rawSpotAgeMs <= config.maxRawSpotAgeMs;
  }

  get twapAgeMs(): number {
    return this.lastTwapReceivedAt ? Math.max(0, Date.now() - this.lastTwapReceivedAt) : Infinity;
  }

  get rawSpotAgeMs(): number {
    return this.lastRawReceivedAt ? Math.max(0, Date.now() - this.lastRawReceivedAt) : Infinity;
  }

  get diagnostics() {
    return {
      twapAgeMs: this.twapAgeMs,
      rawSpotAgeMs: this.rawSpotAgeMs,
      reconnectCount: this.reconnectCount,
      watchdogTripCount: this.watchdogTripCount,
      socketOpen: this.ws?.readyState === WebSocket.OPEN,
    };
  }

  history(ms: number, source: PriceTick["source"] = "twap60"): PriceTick[] {
    const since = Date.now() - ms;
    return this.ticks.filter((x) => x.tsMs >= since && x.source === source);
  }

  nearestTwap(targetMs: number, toleranceMs: number): PriceTick | undefined {
    return this.nearest("twap60", targetMs, toleranceMs);
  }

  nearestRawSpot(targetMs: number, toleranceMs: number): PriceTick | undefined {
    return this.nearest("raw_spot", targetMs, toleranceMs);
  }

  private latestBySource(source: PriceTick["source"]): PriceTick | undefined {
    for (let i = this.ticks.length - 1; i >= 0; i -= 1) {
      if (this.ticks[i].source === source) return this.ticks[i];
    }
    return undefined;
  }

  private nearest(source: PriceTick["source"], targetMs: number, toleranceMs: number): PriceTick | undefined {
    let best: PriceTick | undefined;
    let bestDistance = Infinity;
    for (const tick of this.ticks) {
      if (tick.source !== source) continue;
      const distance = Math.abs(tick.tsMs - targetMs);
      if (distance <= toleranceMs && distance < bestDistance) {
        best = tick;
        bestDistance = distance;
      }
    }
    return best;
  }

  private openSocket(): void {
    if (this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    this.ws = new WebSocket(config.rtdsWs);
    this.ws.addEventListener("open", () => {
      this.connectedAt = Date.now();
      this.reconnectAttempt = 0;
      this.reconnectCount += 1;
      console.log(`[rtds] websocket connected; TWAP + Chainlink + raw ${COIN.toUpperCase()} subscribed`);
      this.onEvent?.("rtds_connected", { reconnectCount: this.reconnectCount });

      this.ws?.send(JSON.stringify({
        action: "subscribe",
        subscriptions: [
          { topic: "crypto_prices_twap_sixty", type: "update", filters: JSON.stringify({ symbol: `${COIN}/usd` }) },
          { topic: "crypto_prices_chainlink", type: "*", filters: JSON.stringify({ symbol: `${COIN}/usd` }) },
          // Polymarket RTDS crypto_prices is the fast exchange/Binance stream.
          { topic: "crypto_prices", type: "update" },
        ],
      }));

      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("PING");
      }, 5_000);

      if (this.watchdog) clearInterval(this.watchdog);
      this.watchdog = setInterval(() => this.runWatchdog(), config.rtdsWatchdogIntervalMs);
    });

    this.ws.addEventListener("message", (ev) => this.onMessage(String(ev.data)));
    this.ws.addEventListener("error", () => console.error("[rtds] websocket error"));
    this.ws.addEventListener("close", () => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.watchdog) clearInterval(this.watchdog);
      this.invalidateFreshness();
      console.warn("[rtds] websocket closed; reference/raw freshness invalidated");
      this.onEvent?.("rtds_closed", {});
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      config.rtdsReconnectMaxMs,
      config.rtdsReconnectBaseMs * (2 ** this.reconnectAttempt),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped) return;
      console.log(`[rtds] reconnecting after ${delay.toFixed(0)}ms`);
      this.openSocket();
    }, delay);
  }

  private invalidateFreshness(): void {
    this.lastTwapReceivedAt = 0;
    this.lastRawReceivedAt = 0;
  }

  private runWatchdog(): void {
    if (this.stopped || this.ws?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - this.connectedAt < config.rtdsStartupGraceMs) return;

    const twapStale = !this.lastTwapReceivedAt || now - this.lastTwapReceivedAt > config.maxTwapAgeMs;
    const rawStale = config.requireRawSpot && (!this.lastRawReceivedAt || now - this.lastRawReceivedAt > config.maxRawSpotAgeMs);
    if (!twapStale && !rawStale) return;

    const reason = `${twapStale ? `TWAP stale ${this.twapAgeMs.toFixed(0)}ms` : "TWAP fresh"}; ` +
      `${rawStale ? `raw spot stale ${this.rawSpotAgeMs.toFixed(0)}ms` : "raw spot fresh"}`;
    this.watchdogTripCount += 1;
    console.warn(`[rtds] watchdog forcing reconnect: ${reason}`);
    this.onEvent?.("rtds_watchdog", { reason, watchdogTripCount: this.watchdogTripCount });
    this.invalidateFreshness();
    try { this.ws.close(); } catch { this.scheduleReconnect(); }
  }

  private onMessage(raw: string): void {
    if (raw === "PONG") return;
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }

    const messages = Array.isArray(msg) ? msg : [msg];
    for (const m of messages) {
      const topic = String(m?.topic ?? m?.payload?.topic ?? "");
      for (const p of payloadItems(m)) {
        const symbolNorm = normalizeSymbol(p?.symbol ?? m?.symbol);
        const isRawTopic = topic === "crypto_prices" || topic.includes("crypto_prices") && !topic.includes("chainlink") && !topic.includes("twap");
        const isCoin = isRawTopic
          ? [`${COIN}usdt`, `${COIN}usd`].includes(symbolNorm)
          : [`${COIN}usd`, `${COIN}usdt`, ""].includes(symbolNorm);
        if (!isCoin) continue;

        const value = Number(p?.value ?? p?.price);
        if (!Number.isFinite(value) || value <= 0) continue;

        let source: PriceTick["source"];
        if (topic.includes("twap_sixty")) source = "twap60";
        else if (topic.includes("chainlink")) source = "chainlink_spot";
        else if (topic === "crypto_prices" || topic.includes("crypto_prices")) source = "raw_spot";
        else continue;

        const tick = { tsMs: parseTsMs(p), value, source } satisfies PriceTick;
        this.ticks.push(tick);
        const received = Date.now();
        if (source === "twap60") this.lastTwapReceivedAt = received;
        if (source === "raw_spot") this.lastRawReceivedAt = received;
      }
    }

    const cutoff = Date.now() - 15 * 60_000;
    if (this.ticks.length > 25_000) this.ticks = this.ticks.filter((x) => x.tsMs >= cutoff);
  }
}

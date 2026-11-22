import type { MarketInfo } from "../types.js";
import { mm } from "./mmConfig.js";
import { BookFeed, pk, type Trade } from "./bookFeed.js";
import type { BinancePrices } from "./priceFeed.js";
import { finalTwapVarianceFactor, SETTLEMENT_TWAP_LAG_MS, SETTLEMENT_TWAP_WINDOW_MS } from "../settlementProjection.js";
import { allocateInventory, buyCost, inventoryRisk, MM_VERSION } from "./mmAccounting.js";

export type Side = "Up" | "Down";
const other = (s: Side): Side => (s === "Up" ? "Down" : "Up");

/** A simulated resting BUY order. It is NOT in Polymarket's book; fills are inferred from real trades. */
export interface SimOrder {
  id: number; side: Side; price: number; size: number; filled: number;
  /** Shares already resting at this price when the order went live (we join the back of the queue). */
  queueAhead: number;
  liveAt: number; active: boolean; cancelAt?: number;
}

export interface Fill {
  tsMs: number; side: Side; price: number; shares: number;
  /** "queue": our turn came at our price; "through": the price traded through our bid (the adverse kind);
   *  "hedge": we bought the missing side at the ask to close a leftover (MM_HEDGE_ENABLED). */
  kind: "queue" | "through" | "hedge";
  remainingSec: number; rebateUsd: number;
  /** Taker fee paid (hedges only). */
  feeUsd?: number;
  /** Fair-value mode: our Binance model's chance for this side when the fill happened. */
  fair?: number;
  /** That token's mid 5s / 30s after the fill minus the fill price: negative = the market moved against us. */
  markout5?: number; markout30?: number;
}

export interface MarketResult {
  settledAtMs?: number;
  version?: string;
  tradingPnlUsd?: number;
  estimatedRebateUsd?: number;
  settings?: unknown;
  slug: string; coin: string; conditionId: string; startSec: number; outcome?: Side;
  up: { shares: number; cost: number }; down: { shares: number; cost: number };
  pairs: number; pairedProfitUsd: number; unpairedSide?: Side; unpairedShares: number; unpairedPnlUsd: number;
  rebateUsd: number; totalUsd: number; fills: Fill[]; pulls: number; quotedSec: number; rejects?: number;
  /** Leftover valued at its mid 15s before the end: what it was worth, before the coin-flip of the result. */
  leftoverMarkUsd?: number;
  /** Shares bought at the ask to close leftovers, and the taker fees paid for them (already in the costs). */
  hedgeShares?: number; hedgeFeeUsd?: number;
  /** Fair-value mode, every 10s: [seconds left, model chance of Up, Up mid on the book] (is the model better than the book?). */
  fv?: Array<[number, number, number | null]>;
}

let nextId = 1;
const floorTick = (p: number, tick: number) => Math.floor(p / tick + 1e-9) * tick;
const normPdf = (x: number) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
/** Standard normal CDF (Abramowitz-Stegun 26.2.17, error < 1e-7). */
function normCdf(x: number): number {
  const k = 1 / (1 + 0.2316419 * Math.abs(x));
  const t = k * (0.319381530 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))));
  const c = 1 - normPdf(x) * t;
  return x >= 0 ? c : 1 - c;
}
export interface FairModel { up: number; edge: number; strike: number; price: number; sigma: number; T: number }

/**
 * Paper market maker for one 5-minute market: rests small bids on BOTH Up and Down at the best bid, so a filled
 * pair (one Up + one Down) costs at most $1 - MM_MIN_PAIR_EDGE and pays $1 whatever happens, plus the maker
 * rebate. The risk is the unpaired leftover, which is held to the official result.
 */
export class MarketMaker {
  readonly feed: BookFeed;
  readonly token: Record<Side, string>;
  readonly inv = { Up: { shares: 0, cost: 0 }, Down: { shares: 0, cost: 0 } };
  readonly fills: Fill[] = [];
  orders: SimOrder[] = [];
  rebateUsd = 0;
  pulls = 0;
  quotedMs = 0;
  pulledUntil = 0;
  rejects = 0;
  hedgeShares = 0;
  hedgeFeeUsd = 0;
  /** When the current leftover reached the hedge size, and when a decided hedge lands (after the latency). */
  private imbalanceSince?: number;
  private hedgeAt?: number;
  /** Last mids seen while more than 15s remained (to value the leftover without the result's luck). */
  private lateMid: Record<Side, number | undefined> = { Up: undefined, Down: undefined };
  private bidHistory: Record<Side, Array<{ t: number; bid: number }>> = { Up: [], Down: [] };
  note = "starting";
  /** Fair-value mode: Binance price just before the window opened (the "price to beat"), and the 10s log. */
  private strike?: number;
  private fvLog: Array<[number, number, number | null]> = [];
  private lastFvLogAt = 0;
  private lastQuoteAt: Record<Side, number> = { Up: 0, Down: 0 };
  private lastStepAt = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  ended = false;
  onInventoryChange?: () => void;
  onEvent?: (event: unknown) => void;
  private minOrderSize = 5;
  private marketFeeRate = mm.feeRate;
  private parametersVerified = false;

  constructor(readonly market: MarketInfo, readonly coin: string, private prices: BinancePrices, private canOpen: (reserveUsd?: number, riskIncreaseUsd?: number) => boolean, startFeed = true) {
    this.token = { Up: market.upTokenId, Down: market.downTokenId };
    this.feed = new BookFeed([market.upTokenId, market.downTokenId]);
    this.feed.onTrade = (t) => this.onTrade(t);
    this.feed.onChange = () => { if (Date.now() - this.lastStepAt >= 100) this.step(); };
    if (startFeed) this.feed.start();
  }

  setParameters(minOrderSize: number, feeRate: number): void {
    if (!(minOrderSize > 0 && Number.isFinite(minOrderSize)) || !(feeRate >= 0 && feeRate <= 1)) throw new Error("Invalid market parameters");
    this.minOrderSize = minOrderSize; this.marketFeeRate = feeRate; this.parametersVerified = true;
  }

  /** Meet both share and notional interpretations of the API minimum, conservatively. */
  private minimumShares(price: number): number { return Math.max(this.minOrderSize, this.minOrderSize / price); }

  worstCasePnl(extra?: { side: Side; price: number; size: number }): number {
    const orders = extra ? [...this.orders, { ...extra, filled: 0 }] : this.orders;
    return inventoryRisk(this.inv.Up, this.inv.Down, orders).worstCasePnlUsd;
  }

  get unpaired(): number { return this.inv.Up.shares - this.inv.Down.shares; }

  mid(side: Side): number | undefined {
    const b = this.feed.best(this.token[side]);
    return b.bid != null && b.ask != null ? (b.bid + b.ask) / 2 : undefined;
  }

  /** Called every 250ms and on book changes: activate/cancel pending orders, then re-quote. */
  step(): void {
    if (this.ended) return;
    const now = Date.now();
    if (this.lastStepAt) {
      const dt = Math.min(1_000, now - this.lastStepAt);
      if (this.orders.some((o) => o.active && !o.cancelAt)) this.quotedMs += dt;
    }
    this.lastStepAt = now;
    for (const side of ["Up", "Down"] as const) {
      const bid = this.feed.best(this.token[side]).bid, h = this.bidHistory[side];
      if (bid != null) { h.push({ t: now, bid }); while (h.length && now - h[0].t > mm.fallingWindowMs) h.shift(); }
      if (this.market.endSec - now / 1000 > 15) this.lateMid[side] = this.mid(side) ?? this.lateMid[side];
    }
    if (mm.fairValue && now - this.lastFvLogAt >= 10_000) {
      const m = this.model(now);
      if ("up" in m) { this.lastFvLogAt = now; const mid = this.mid("Up"); this.fvLog.push([Math.round(m.T), Number(m.up.toFixed(4)), mid == null ? null : Number(mid.toFixed(4))]); }
    }
    // Orders take effect (and cancels complete) only after the simulated latency.
    for (const o of this.orders) {
      if (!o.active && o.liveAt <= now && !(o.cancelAt != null && o.cancelAt <= now)) {
        const b = this.feed.best(this.token[o.side]);
        // Post-only: an order that would cross the spread on arrival is rejected (the price moved while it travelled).
        if (b.ask != null && pk(o.price) >= pk(b.ask)) { o.cancelAt = now; this.rejects++; continue; }
        o.active = true;
        o.queueAhead = pk(o.price) > pk(b.bid ?? 0) ? 0 : this.feed.bidSizeAt(this.token[o.side], o.price);
      }
    }
    this.orders = this.orders.filter((o) => !(o.cancelAt != null && o.cancelAt <= now) && o.filled < o.size - 1e-9);
    this.maybeHedge(now);

    const want = this.desired(now);
    for (const side of ["Up", "Down"] as const) {
      const cur = this.orders.filter((o) => o.side === side && o.cancelAt == null);
      const w = want[side];
      const same = w && cur.length === 1 && pk(cur[0].price) === pk(w.price) && Math.abs(cur[0].size - cur[0].filled - w.size) < 1e-9;
      if (same) continue;
      // Pulling quotes is never rate-limited; in fair-value mode neither is lowering a bid the model no longer supports.
      const urgent = !w || cur.some(o => o.size - o.filled > w.size + 1e-9) || (mm.fairValue && cur.some((o) => pk(o.price) > pk(w.price)));
      if (!urgent && now - this.lastQuoteAt[side] < mm.requoteMinMs) continue;
      for (const o of cur) o.cancelAt = now + mm.latencyMs;
      // Never overlap a replacement with an order whose cancellation is still in flight.
      if (w && !this.orders.some(o => o.side === side)) {
        const projected = this.worstCasePnl({ side, ...w });
        const riskIncrease = Math.max(0, this.worstCasePnl() - projected);
        if (!mm.unlimitedPaper && -projected > mm.maxMarketLossUsd + 1e-9) { this.note = "market loss budget prevents quote"; continue; }
        if (!this.canOpen(w.size * w.price, riskIncrease)) { this.note = "portfolio cash or loss budget prevents quote"; continue; }
        this.orders.push({ id: nextId++, side, price: w.price, size: w.size, filled: 0, queueAhead: 0, liveAt: now + mm.latencyMs, active: false });
        this.lastQuoteAt[side] = now;
        this.onEvent?.({ type: "quote", tsMs: now, side, ...w });
      }
    }
  }

  private desired(now: number): Record<Side, { price: number; size: number } | undefined> {
    const none = { Up: undefined, Down: undefined };
    const remaining = this.market.endSec - now / 1000;
    const elapsed = now / 1000 - this.market.startSec;
    if (!this.parametersVerified) { this.note = "waiting for verified market constraints and fees"; return none; }
    if (this.hedgeAt != null) { this.note = "waiting for hedge/cancel acknowledgement"; return none; }
    if (!this.feed.healthy()) { this.note = "order book not ready"; return none; }
    if (this.prices.ageMs(this.coin) > mm.maxPriceAgeMs) { this.note = "Binance feed stale"; return none; }
    const move = this.prices.moveBps(this.coin, mm.pullWindowMs);
    if (move >= mm.pullBps) {
      if (now >= this.pulledUntil) this.pulls++;
      this.pulledUntil = now + mm.pullCooldownMs;
    }
    if (now < this.pulledUntil) { this.note = `pulled: ${this.coin.toUpperCase()} moved ${move.toFixed(1)} bps`; return none; }

    const tick = Math.max(this.market.tickSize || 0.01, this.feed.tickSize(this.token.Up) ?? 0, this.feed.tickSize(this.token.Down) ?? 0);
    let fvm: FairModel | undefined;
    if (mm.fairValue) {
      const m = this.model(now);
      if (!("up" in m)) { this.note = m.why; return none; }
      fvm = m;
    }
    const upMid = this.mid("Up")!;
    const upBook = this.feed.best(this.token.Up);
    const spread = (upBook.ask ?? 1) - (upBook.bid ?? 0);
    const unpaired = this.unpaired;
    const out: Record<Side, { price: number; size: number } | undefined> = { Up: undefined, Down: undefined };
    const notes: string[] = [];

    for (const side of ["Up", "Down"] as const) {
      const b = this.feed.best(this.token[side]);
      if (b.bid == null || b.ask == null) continue;
      let p: number;
      if (fvm) p = floorTick((side === "Up" ? fvm.up : 1 - fvm.up) - fvm.edge, tick); // our own price, not the book's
      else {
        p = b.bid - mm.quoteOffsetTicks * tick;
        if (mm.quoteOffsetTicks === 0 && mm.improveWideSpread && b.ask - b.bid >= 2 * tick - 1e-9) p = b.bid + tick;
      }
      p = Math.min(p, b.ask - tick); // post-only: never cross the spread
      const reducing = (side === "Down" && unpaired > 1e-9) || (side === "Up" && unpaired < -1e-9);
      if (reducing) {
        // Every unmatched lot must clear the pair edge; old cheap pairs cannot subsidise it.
        const lots = allocateInventory(this.fills).lots[other(side)];
        const maxCost = Math.max(...lots.map(l => l.unitCost));
        if (!Number.isFinite(maxCost)) continue;
        p = Math.min(p, floorTick(1 - maxCost - mm.minPairEdge, tick));
        if (remaining <= mm.pairStopBeforeEndSec || p < tick) continue;
        const size = Math.min(mm.quoteShares, Math.abs(unpaired));
        if (size + 1e-9 < this.minimumShares(p)) { notes.push("leftover below order minimum; no overbuy"); continue; }
        out[side] = { price: Number(p.toFixed(3)), size };
      } else {
        if (Math.abs(unpaired) > 1e-9) { notes.push("unpaired inventory: no additional exposure"); continue; }
        if (!this.canOpen()) { notes.push("daily paper loss limit or paper wallet limit reached"); continue; }
        if (elapsed < mm.startAfterSec || remaining <= mm.stopBeforeEndSec) continue;
        if (upMid < mm.minPrice || upMid > mm.maxPrice) { notes.push(`Up mid ${(upMid * 100).toFixed(0)}c outside ${mm.minPrice * 100}-${mm.maxPrice * 100}c`); continue; }
        if (spread > mm.maxSpread + 1e-9) { notes.push(`spread ${(spread * 100).toFixed(0)}c too wide`); continue; }
        // Count orders still out (a cancelling order can fill until the cancel lands) against the caps.
        const outstanding = this.orders.filter(o => o.side === side && o.cancelAt != null).reduce((t, o) => t + o.size - o.filled, 0);
        const growing = (side === "Up" ? unpaired : -unpaired) + outstanding;
        if (!mm.unlimitedPaper && (growing + mm.quoteShares > mm.maxUnpairedShares + 1e-9 || this.inv[side].shares + outstanding + mm.quoteShares > mm.maxSharesPerSide + 1e-9)) continue;
        if (this.falling(side, tick)) { notes.push(`${side} falling: not bidding it`); continue; }
        if (mm.entryHedgeGuard) {
          const hedge = buyCost(this.feed.askLevels(this.token[other(side)]), mm.quoteShares, this.marketFeeRate);
          if (!hedge) { notes.push("insufficient executable hedge depth"); continue; }
          p = Math.min(p, floorTick(1 - hedge.allIn / mm.quoteShares - mm.minPairEdge, tick));
        }
        if (p < tick) continue;
        if (mm.quoteShares + 1e-9 < this.minimumShares(p)) { notes.push("quote below verified order minimum"); continue; }
        out[side] = { price: Number(p.toFixed(3)), size: mm.quoteShares };
      }
    }
    // Two opening bids together must leave the pair edge: Up + Down <= 1 - min edge.
    if (!fvm && out.Up && out.Down && out.Up.price + out.Down.price > 1 - mm.minPairEdge + 1e-9) {
      const flat = Math.abs(unpaired) < 1e-9;
      const lower: Side = flat ? (out.Up.price >= out.Down.price ? "Up" : "Down") : (unpaired > 0 ? "Up" : "Down");
      const q = out[lower]!; q.price = Number(floorTick(1 - mm.minPairEdge - out[other(lower)]!.price, tick).toFixed(3));
      if (q.price < tick) out[lower] = undefined;
    }
    const modelNote = fvm ? `model Up ${(fvm.up * 100).toFixed(1)}c, margin ${(fvm.edge * 100).toFixed(1)}c (start ${fvm.strike}, ${((fvm.price / fvm.strike - 1) * 1e4).toFixed(1)} bps) | ` : "";
    this.note = modelNote + (out.Up || out.Down ? `quoting ${out.Up ? `Up ${(out.Up.price * 100).toFixed(0)}c` : ""}${out.Up && out.Down ? " / " : ""}${out.Down ? `Down ${(out.Down.price * 100).toFixed(0)}c` : ""}` : (notes[0] ?? (remaining <= mm.stopBeforeEndSec ? `last ${mm.stopBeforeEndSec}s: no new positions` : "waiting")));
    return out;
  }

  /**
   * Fair-value mode. The 5m markets settle on the 60s average price at the end vs the 60s average at the open
   * (see settlementProjection.ts), so: strike = mean of Binance 1s prices in the 60s before the open (2s lag);
   * the settling average = the part of the final 60s already seen + the live price for the seconds still to come,
   * with the random-walk spread of those seconds. Chance of Up = P(settling average > strike).
   * margin = MM_FV_EDGE + MM_FV_RISK_MULT x (how much that chance moves on a typical MM_FV_RISK_SEC-second move).
   */
  model(now: number): FairModel | { why: string } {
    const lag = SETTLEMENT_TWAP_LAG_MS / 1000, win = SETTLEMENT_TWAP_WINDOW_MS / 1000;
    if (this.strike == null && now >= this.market.startSec * 1000 + 1_000) {
      const a = this.prices.meanBetween(this.coin, this.market.startSec - lag - win, this.market.startSec - lag);
      if (a && a.n >= 45) this.strike = a.mean;
      else if (now > this.market.startSec * 1000 + 5_000) this.strike = NaN; // not watching before the open: skip this window
    }
    if (this.strike == null || Number.isNaN(this.strike)) return { why: "model: no Binance prices for this window's opening minute (started mid-window); waiting for the next one" };
    const last = this.prices.last(this.coin); if (!last) return { why: "model: no Binance price" };
    const sigma = this.prices.volPerSec(this.coin); if (sigma == null) return { why: "model: measuring volatility (needs 3 minutes of Binance data)" };
    const T = Math.max(1, this.market.endSec - now / 1000);
    const winEnd = this.market.endSec - lag, winStart = winEnd - win, nowSec = now / 1000;
    const seen = Math.min(win, Math.max(0, nowSec - winStart));
    const known = seen >= 1 ? this.prices.meanBetween(this.coin, Math.floor(winStart), Math.floor(nowSec)) : undefined;
    const projected = known ? (known.mean * seen + last.p * (win - seen)) / win : last.p;
    const std = sigma * Math.sqrt(Math.max(0.25, finalTwapVarianceFactor(Math.max(0, winEnd - nowSec))));
    const z = Math.log(projected / this.strike) / std;
    const up = Math.min(0.97, Math.max(0.03, normCdf(z)));
    // A move of sigma*sqrt(h) in the live price shifts the settling average by the share of the window still to come.
    const edge = mm.fvEdge + mm.fvRiskMult * normPdf(z) * (sigma * Math.sqrt(mm.fvRiskSec) * ((win - seen) / win)) / std;
    return { up, edge, strike: Number(this.strike.toFixed(4)), price: last.p, sigma, T };
  }

  /**
   * MM_HEDGE_ENABLED: close the leftover by BUYING the missing side at the ask (a taker order: it walks the real
   * ask levels, pays the taker fee and earns no rebate). Due once the leftover has stood at MM_HEDGE_AT_SHARES+
   * for MM_HEDGE_AFTER_MS, or at once for 5+ shares in the last MM_HEDGE_BEFORE_END_SEC.
   */
  private maybeHedge(now: number): void {
    if (!mm.hedgeEnabled) return;
    const remaining = this.market.endSec - now / 1000;
    const endgame = remaining <= mm.hedgeBeforeEndSec;
    const ex = Math.abs(this.unpaired);
    if (ex < (endgame ? 5 : mm.hedgeAtShares) - 1e-9 || remaining <= 2) { this.imbalanceSince = undefined; this.hedgeAt = undefined; return; }
    this.imbalanceSince ??= now;
    if (this.hedgeAt == null) {
      if ((endgame || now - this.imbalanceSince >= mm.hedgeAfterMs) && this.feed.healthy()) this.hedgeAt = now + mm.latencyMs; // the order travels too
      return;
    }
    if (now < this.hedgeAt) return;
    this.hedgeAt = undefined;
    if (!this.feed.healthy()) return;
    const side: Side = this.unpaired > 0 ? "Down" : "Up";
    // Cancel and acknowledge ALL bids first; otherwise a late fill can undo the hedge.
    if (this.orders.length) {
      for (const o of this.orders) o.cancelAt ??= now + mm.latencyMs;
      this.hedgeAt = now + mm.latencyMs; return;
    }
    const hedge = buyCost(this.feed.askLevels(this.token[side]).filter(l => l.price <= mm.hedgeMaxAsk), ex, this.marketFeeRate);
    if (!hedge || ex + 1e-9 < this.minimumShares(hedge.cost / ex)) { this.note = "hedge skipped: insufficient depth or below minimum"; return; }
    const lots = allocateInventory(this.fills).lots[other(side)];
    const unmatchedCost = lots.reduce((s, l) => s + l.shares * l.unitCost, 0);
    if (unmatchedCost + hedge.allIn > ex * (1 - mm.minPairEdge) + 1e-9) {
      this.note = "hedge rejected: would lock in a loss or miss required edge";
      this.imbalanceSince = now; return;
    }
    let need = ex, shares = 0, cost = 0, fee = 0;
    for (const l of this.feed.askLevels(this.token[side])) {
      if (need <= 1e-9 || l.price > mm.hedgeMaxAsk + 1e-9) break;
      const q = Math.min(need, l.size);
      shares += q; cost += q * l.price; fee += this.marketFeeRate * l.price * (1 - l.price) * q; need -= q;
    }
    if (shares < 1e-9) { this.note = `hedge skipped: ${side} ask above ${(mm.hedgeMaxAsk * 100).toFixed(0)}c`; this.imbalanceSince = now; return; }
    // The pairing bid is no longer needed.
    for (const o of this.orders) if (o.side === side && o.cancelAt == null) o.cancelAt = now + mm.latencyMs;
    const inv = this.inv[side]; inv.shares += shares; inv.cost += cost + fee;
    this.hedgeShares += shares; this.hedgeFeeUsd += fee;
    this.fills.push({ tsMs: now, side, price: cost / shares, shares, kind: "hedge", remainingSec: Math.round(remaining), rebateUsd: 0, feeUsd: fee });
    this.imbalanceSince = undefined;
    this.onEvent?.({ type: "hedge", tsMs: now, side, shares, cost, fee });
    this.onInventoryChange?.();
  }

  /** This side's best bid dropped MM_FALLING_TICKS or more within the window: buying it now is catching a knife. */
  private falling(side: Side, tick: number): boolean {
    const h = this.bidHistory[side]; if (h.length < 2) return false;
    const peak = Math.max(...h.map((x) => x.bid));
    return peak - h[h.length - 1].bid >= mm.fallingTicks * tick - 1e-9;
  }

  /**
   * A taker SELL of token X at price x consumes X bids at >= x; a taker BUY of the other token at y consumes X
   * bids at >= 1 - y (one shared book). Price-time priority: a print below our price fills us completely; a print
   * at our price fills us only after the queue that was ahead of us.
   */
  private onTrade(t: Trade): void {
    if (this.ended) return;
    if (!Number.isFinite(t.size) || !(t.size > 0) || !Number.isFinite(t.price) || !(t.price > 0 && t.price < 1)) return;
    // Only direct token SELL evidence. Do not infer/double-count complementary BUY prints.
    if (t.side !== "SELL" || !this.feed.healthy() || (t.assetId !== this.token.Up && t.assetId !== this.token.Down)) return;
    const tradedSide: Side = t.assetId === this.token.Up ? "Up" : "Down";
    const hitSide: Side = t.side === "SELL" ? tradedSide : other(tradedSide);
    const x = pk(t.side === "SELL" ? t.price : 1 - t.price);
    const now = Date.now();
    if (Math.abs(now - t.tsMs) > mm.maxBookLagMs || now >= this.market.endSec * 1000) return;
    let available = t.size;
    for (const o of [...this.orders].sort((a, b) => b.price - a.price || a.id - b.id)) {
      if (o.side !== hitSide || !o.active || (o.cancelAt != null && o.cancelAt <= now)) continue;
      const rem = o.size - o.filled; if (rem <= 1e-9) continue;
      const op = pk(o.price);
      if (x <= op) {
        // One finite print budget shared by all our orders, including pending cancellations.
        const ahead = Math.min(available, o.queueAhead);
        o.queueAhead -= ahead; available -= ahead;
        const f = Math.min(rem, available);
        if (f > 1e-9) { this.fill(o, f, x < op ? "through" : "queue"); available -= f; }
      }
      if (available <= 1e-9) break;
    }
  }

  private fill(o: SimOrder, shares: number, kind: Fill["kind"]): void {
    o.filled += shares;
    const inv = this.inv[o.side]; inv.shares += shares; inv.cost += shares * o.price;
    const rebateUsd = mm.rebateRate * this.marketFeeRate * o.price * (1 - o.price) * shares;
    this.rebateUsd += rebateUsd;
    const f: Fill = { tsMs: Date.now(), side: o.side, price: o.price, shares, kind, remainingSec: Math.round(this.market.endSec - Date.now() / 1000), rebateUsd };
    if (mm.fairValue) { const m = this.model(Date.now()); if ("up" in m) f.fair = Number((o.side === "Up" ? m.up : 1 - m.up).toFixed(4)); }
    this.fills.push(f);
    this.onEvent?.({ type: "fill", ...f });
    this.onInventoryChange?.();
    for (const [ms, key] of [[5_000, "markout5"], [30_000, "markout30"]] as const) {
      this.timers.push(setTimeout(() => { const m = this.mid(o.side); if (!this.ended && m != null) f[key] = Number((m - o.price).toFixed(4)); }, ms));
    }
    this.lastQuoteAt[o.side] = 0; // re-quote straight away
  }

  /** Market over: cancel everything and stop listening. Inventory is kept for settlement. */
  end(): void {
    this.ended = true;
    this.orders = [];
    this.feed.stop();
    for (const t of this.timers) clearTimeout(t);
    this.note = "ended: awaiting official result";
  }

  /** P/L once the official result is known (or with no fills, nothing at stake). */
  result(outcome?: Side): MarketResult {
    const up = { ...this.inv.Up }, down = { ...this.inv.Down };
    const left: Side | undefined = up.shares - down.shares > 1e-9 ? "Up" : down.shares - up.shares > 1e-9 ? "Down" : undefined;
    const lm = left ? this.lateMid[left] : undefined;
    const leftoverCost = left ? allocateInventory(this.fills).lots[left].reduce((s, l) => s + l.shares * l.unitCost, 0) : 0;
    const leftoverMarkUsd = left && lm != null ? Number((Math.abs(up.shares - down.shares) * lm - leftoverCost).toFixed(4)) : 0;
    return settle({ version: MM_VERSION, settings: { ...mm, verifiedMinimum: this.minOrderSize, verifiedFeeRate: this.marketFeeRate }, slug: this.market.slug, coin: this.coin, conditionId: this.market.conditionId, startSec: this.market.startSec, up, down, rebateUsd: this.rebateUsd, fills: this.fills, pulls: this.pulls, quotedSec: Math.round(this.quotedMs / 1000), rejects: this.rejects, leftoverMarkUsd, hedgeShares: Number(this.hedgeShares.toFixed(4)), hedgeFeeUsd: Number(this.hedgeFeeUsd.toFixed(4)), ...(mm.fairValue ? { fv: this.fvLog } : {}) }, outcome);
  }
}

/** Split P/L into the locked-in pair profit and the unpaired leftover held to the result. */
export function settle(x: Omit<MarketResult, "outcome" | "pairs" | "pairedProfitUsd" | "unpairedSide" | "unpairedShares" | "unpairedPnlUsd" | "totalUsd">, outcome?: Side): MarketResult {
  const { up, down } = x;
  const allocation = x.version === MM_VERSION ? allocateInventory(x.fills) : undefined;
  const pairs = Math.min(up.shares, down.shares);
  const avgU = up.shares ? up.cost / up.shares : 0, avgD = down.shares ? down.cost / down.shares : 0;
  const pairedProfitUsd = allocation?.pairedProfitUsd ?? (pairs > 0 ? pairs * (1 - avgU - avgD) : 0);
  const unpairedSide: Side | undefined = up.shares - down.shares > 1e-9 ? "Up" : down.shares - up.shares > 1e-9 ? "Down" : undefined;
  const unpairedShares = Math.abs(up.shares - down.shares);
  const remainingLots = unpairedSide ? allocation?.lots[unpairedSide] : undefined;
  const avgX = remainingLots && unpairedShares > 0 ? remainingLots.reduce((s, l) => s + l.unitCost * l.shares, 0) / unpairedShares : unpairedSide === "Up" ? avgU : avgD;
  const unpairedPnlUsd = unpairedSide && outcome ? unpairedShares * ((outcome === unpairedSide ? 1 : 0) - avgX) : 0;
  const r = (v: number) => Number(v.toFixed(4));
  return {
    ...x, outcome, pairs: r(pairs), pairedProfitUsd: r(pairedProfitUsd), unpairedSide, unpairedShares: r(unpairedShares), unpairedPnlUsd: r(unpairedPnlUsd),
    rebateUsd: r(x.rebateUsd), estimatedRebateUsd: r(x.rebateUsd), tradingPnlUsd: r(pairedProfitUsd + unpairedPnlUsd),
    // V3 never credits estimated rebates as earned cash.
    totalUsd: r(pairedProfitUsd + unpairedPnlUsd + (x.version === MM_VERSION ? 0 : x.rebateUsd)),
  };
}

import type { MarketInfo } from "../types.js";
import { mm } from "./mmConfig.js";
import { BookFeed, pk, type Trade } from "./bookFeed.js";
import type { BinancePrices } from "./priceFeed.js";

export type Side = "Up" | "Down";
const other = (s: Side): Side => (s === "Up" ? "Down" : "Up");

/** A simulated resting BUY order. It is NOT in Polymarket's book; fills are inferred from real trades. */
interface SimOrder {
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
  /** That token's mid 5s / 30s after the fill minus the fill price: negative = the market moved against us. */
  markout5?: number; markout30?: number;
}

export interface MarketResult {
  slug: string; coin: string; conditionId: string; startSec: number; outcome?: Side;
  up: { shares: number; cost: number }; down: { shares: number; cost: number };
  pairs: number; pairedProfitUsd: number; unpairedSide?: Side; unpairedShares: number; unpairedPnlUsd: number;
  rebateUsd: number; totalUsd: number; fills: Fill[]; pulls: number; quotedSec: number; rejects?: number;
  /** Leftover valued at its mid 15s before the end: what it was worth, before the coin-flip of the result. */
  leftoverMarkUsd?: number;
  /** Shares bought at the ask to close leftovers, and the taker fees paid for them (already in the costs). */
  hedgeShares?: number; hedgeFeeUsd?: number;
}

let nextId = 1;
const floorTick = (p: number, tick: number) => Math.floor(p / tick + 1e-9) * tick;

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
  private lastQuoteAt: Record<Side, number> = { Up: 0, Down: 0 };
  private lastStepAt = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  ended = false;

  constructor(readonly market: MarketInfo, readonly coin: string, private prices: BinancePrices, private canOpen: () => boolean) {
    this.token = { Up: market.upTokenId, Down: market.downTokenId };
    this.feed = new BookFeed([market.upTokenId, market.downTokenId]);
    this.feed.onTrade = (t) => this.onTrade(t);
    this.feed.onChange = () => { if (Date.now() - this.lastStepAt >= 100) this.step(); };
    this.feed.start();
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
    // Orders take effect (and cancels complete) only after the simulated latency.
    for (const o of this.orders) {
      if (!o.active && o.liveAt <= now) {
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
      const same = w && cur.length === 1 && pk(cur[0].price) === pk(w.price);
      if (same) continue;
      const urgent = !w; // pulling quotes is never rate-limited
      if (!urgent && now - this.lastQuoteAt[side] < mm.requoteMinMs) continue;
      for (const o of cur) o.cancelAt = now + mm.latencyMs;
      if (w) {
        this.orders.push({ id: nextId++, side, price: w.price, size: w.size, filled: 0, queueAhead: 0, liveAt: now + mm.latencyMs, active: false });
        this.lastQuoteAt[side] = now;
      }
    }
  }

  private desired(now: number): Record<Side, { price: number; size: number } | undefined> {
    const none = { Up: undefined, Down: undefined };
    const remaining = this.market.endSec - now / 1000;
    const elapsed = now / 1000 - this.market.startSec;
    if (!this.feed.healthy()) { this.note = "order book not ready"; return none; }
    if (now - this.prices.lastMessageAt > mm.maxPriceAgeMs) { this.note = "Binance feed stale"; return none; }
    const move = this.prices.moveBps(this.coin, mm.pullWindowMs);
    if (move >= mm.pullBps) {
      if (now >= this.pulledUntil) this.pulls++;
      this.pulledUntil = now + mm.pullCooldownMs;
    }
    if (now < this.pulledUntil) { this.note = `pulled: ${this.coin.toUpperCase()} moved ${move.toFixed(1)} bps`; return none; }

    const tick = this.market.tickSize || 0.01;
    const upMid = this.mid("Up")!;
    const upBook = this.feed.best(this.token.Up);
    const spread = (upBook.ask ?? 1) - (upBook.bid ?? 0);
    const unpaired = this.unpaired;
    const out: Record<Side, { price: number; size: number } | undefined> = { Up: undefined, Down: undefined };
    const notes: string[] = [];

    for (const side of ["Up", "Down"] as const) {
      const b = this.feed.best(this.token[side]);
      if (b.bid == null || b.ask == null) continue;
      let p = b.bid - mm.quoteOffsetTicks * tick;
      if (mm.quoteOffsetTicks === 0 && mm.improveWideSpread && b.ask - b.bid >= 2 * tick - 1e-9) p = b.bid + tick;
      p = Math.min(p, b.ask - tick); // post-only: never cross the spread
      const reducing = (side === "Down" && unpaired > 1e-9) || (side === "Up" && unpaired < -1e-9);
      if (reducing) {
        // Complete pairs: pay at most 1 - (average cost of the other side) - min edge.
        const o = this.inv[other(side)];
        const cap = floorTick(1 - o.cost / o.shares - mm.minPairEdge, tick);
        p = Math.min(p, cap);
        if (remaining <= mm.pairStopBeforeEndSec || p < tick) continue;
        out[side] = { price: Number(p.toFixed(3)), size: Math.max(5, Math.min(mm.quoteShares, Math.abs(unpaired))) };
      } else {
        if (!this.canOpen()) { notes.push("daily paper loss limit or paper wallet limit reached"); continue; }
        if (elapsed < mm.startAfterSec || remaining <= mm.stopBeforeEndSec) continue;
        if (upMid < mm.minPrice || upMid > mm.maxPrice) { notes.push(`Up mid ${(upMid * 100).toFixed(0)}c outside ${mm.minPrice * 100}-${mm.maxPrice * 100}c`); continue; }
        if (spread > mm.maxSpread + 1e-9) { notes.push(`spread ${(spread * 100).toFixed(0)}c too wide`); continue; }
        // Count orders still out (a cancelling order can fill until the cancel lands) against the caps.
        const outstanding = this.orders.filter((o) => o.side === side).reduce((t, o) => t + (o.size - o.filled), 0);
        const growing = (side === "Up" ? unpaired : -unpaired) + outstanding;
        if (growing + mm.quoteShares > mm.maxUnpairedShares + 1e-9 || this.inv[side].shares + outstanding + mm.quoteShares > mm.maxSharesPerSide + 1e-9) continue;
        if (this.falling(side, tick)) { notes.push(`${side} falling: not bidding it`); continue; }
        if (p < tick) continue;
        out[side] = { price: Number(p.toFixed(3)), size: mm.quoteShares };
      }
    }
    // Two opening bids together must leave the pair edge: Up + Down <= 1 - min edge.
    if (out.Up && out.Down && out.Up.price + out.Down.price > 1 - mm.minPairEdge + 1e-9) {
      const flat = Math.abs(unpaired) < 1e-9;
      const lower: Side = flat ? (out.Up.price >= out.Down.price ? "Up" : "Down") : (unpaired > 0 ? "Up" : "Down");
      const q = out[lower]!; q.price = Number(floorTick(1 - mm.minPairEdge - out[other(lower)]!.price, tick).toFixed(3));
      if (q.price < tick) out[lower] = undefined;
    }
    this.note = out.Up || out.Down ? `quoting ${out.Up ? `Up ${(out.Up.price * 100).toFixed(0)}c` : ""}${out.Up && out.Down ? " / " : ""}${out.Down ? `Down ${(out.Down.price * 100).toFixed(0)}c` : ""}` : (notes[0] ?? (remaining <= mm.stopBeforeEndSec ? `last ${mm.stopBeforeEndSec}s: no new positions` : "waiting"));
    return out;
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
    let need = ex, shares = 0, cost = 0, fee = 0;
    for (const l of this.feed.askLevels(this.token[side])) {
      if (need <= 1e-9 || l.price > mm.hedgeMaxAsk + 1e-9) break;
      const q = Math.min(need, l.size);
      shares += q; cost += q * l.price; fee += mm.feeRate * l.price * (1 - l.price) * q; need -= q;
    }
    if (shares < 1e-9) { this.note = `hedge skipped: ${side} ask above ${(mm.hedgeMaxAsk * 100).toFixed(0)}c`; this.imbalanceSince = now; return; }
    // The pairing bid is no longer needed.
    for (const o of this.orders) if (o.side === side && o.cancelAt == null) o.cancelAt = now + mm.latencyMs;
    const inv = this.inv[side]; inv.shares += shares; inv.cost += cost + fee;
    this.hedgeShares += shares; this.hedgeFeeUsd += fee;
    this.fills.push({ tsMs: now, side, price: Number((cost / shares).toFixed(4)), shares: Number(shares.toFixed(4)), kind: "hedge", remainingSec: Math.round(remaining), rebateUsd: 0, feeUsd: Number(fee.toFixed(4)) });
    this.imbalanceSince = undefined;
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
    const tradedSide: Side = t.assetId === this.token.Up ? "Up" : "Down";
    const hitSide: Side = t.side === "SELL" ? tradedSide : other(tradedSide);
    const x = pk(t.side === "SELL" ? t.price : 1 - t.price);
    const now = Date.now();
    for (const o of this.orders) {
      if (o.side !== hitSide || !o.active || (o.cancelAt != null && o.cancelAt <= now)) continue;
      const rem = o.size - o.filled; if (rem <= 1e-9) continue;
      const op = pk(o.price);
      if (x < op) this.fill(o, rem, "through");
      else if (x === op) {
        const f = Math.min(rem, Math.max(0, t.size - o.queueAhead));
        o.queueAhead = Math.max(0, o.queueAhead - t.size);
        if (f > 1e-9) this.fill(o, f, "queue");
      }
    }
  }

  private fill(o: SimOrder, shares: number, kind: Fill["kind"]): void {
    o.filled += shares;
    const inv = this.inv[o.side]; inv.shares += shares; inv.cost += shares * o.price;
    const rebateUsd = mm.rebateRate * mm.feeRate * o.price * (1 - o.price) * shares;
    this.rebateUsd += rebateUsd;
    const f: Fill = { tsMs: Date.now(), side: o.side, price: o.price, shares: Number(shares.toFixed(4)), kind, remainingSec: Math.round(this.market.endSec - Date.now() / 1000), rebateUsd };
    this.fills.push(f);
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
    const lm = left ? this.lateMid[left] : undefined, lx = left ? this.inv[left] : undefined;
    const leftoverMarkUsd = left && lm != null && lx ? Number((Math.abs(up.shares - down.shares) * (lm - lx.cost / lx.shares)).toFixed(4)) : 0;
    return settle({ slug: this.market.slug, coin: this.coin, conditionId: this.market.conditionId, startSec: this.market.startSec, up, down, rebateUsd: this.rebateUsd, fills: this.fills, pulls: this.pulls, quotedSec: Math.round(this.quotedMs / 1000), rejects: this.rejects, leftoverMarkUsd, hedgeShares: Number(this.hedgeShares.toFixed(4)), hedgeFeeUsd: Number(this.hedgeFeeUsd.toFixed(4)) }, outcome);
  }
}

/** Split P/L into the locked-in pair profit and the unpaired leftover held to the result. */
export function settle(x: Omit<MarketResult, "outcome" | "pairs" | "pairedProfitUsd" | "unpairedSide" | "unpairedShares" | "unpairedPnlUsd" | "totalUsd">, outcome?: Side): MarketResult {
  const { up, down } = x;
  const pairs = Math.min(up.shares, down.shares);
  const avgU = up.shares ? up.cost / up.shares : 0, avgD = down.shares ? down.cost / down.shares : 0;
  const pairedProfitUsd = pairs > 0 ? pairs * (1 - avgU - avgD) : 0;
  const unpairedSide: Side | undefined = up.shares - down.shares > 1e-9 ? "Up" : down.shares - up.shares > 1e-9 ? "Down" : undefined;
  const unpairedShares = Math.abs(up.shares - down.shares);
  const avgX = unpairedSide === "Up" ? avgU : avgD;
  const unpairedPnlUsd = unpairedSide && outcome ? unpairedShares * ((outcome === unpairedSide ? 1 : 0) - avgX) : 0;
  const r = (v: number) => Number(v.toFixed(4));
  return {
    ...x, outcome, pairs: r(pairs), pairedProfitUsd: r(pairedProfitUsd), unpairedSide, unpairedShares: r(unpairedShares), unpairedPnlUsd: r(unpairedPnlUsd),
    rebateUsd: r(x.rebateUsd), totalUsd: r(pairedProfitUsd + unpairedPnlUsd + x.rebateUsd),
  };
}

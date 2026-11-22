import type { Fill, Side } from "./marketMaker.js";

export const MM_VERSION = "mm-v3-volume-capped";
/** Binary payout bound for arbitrary partial fills of resting BUY orders.
 * If Up wins, Down bids can lose their cost; Up bids can only improve payout minus cost.
 * The opposite holds if Down wins. Cash commitments remain a separate liquidity constraint.
 */
export function inventoryRisk(up: { shares: number; cost: number }, down: { shares: number; cost: number },
  orders: Array<{ side: Side; price: number; size: number; filled: number }>) {
  const cost = up.cost + down.cost;
  let upBidCost = 0, downBidCost = 0;
  for (const o of orders) {
    const spend = Math.max(0, o.size - o.filled) * o.price;
    if (o.side === "Up") upBidCost += spend; else downBidCost += spend;
  }
  return { worstCasePnlUsd: Math.min(up.shares - cost - downBidCost, down.shares - cost - upBidCost),
    committedCashUsd: cost + upBidCost + downBidCost };
}
export interface Lot { shares: number; unitCost: number }
/** FIFO allocation: earlier completed pairs cannot subsidise a new expensive leftover. */
export function allocateInventory(fills: Fill[]) {
  const lots: Record<Side, Lot[]> = { Up: [], Down: [] };
  let pairedProfitUsd = 0, pairs = 0;
  for (const f of fills) {
    if (!(f.shares > 0)) continue;
    let remaining = f.shares;
    const unitCost = f.price + (f.feeUsd ?? 0) / f.shares;
    const other = f.side === "Up" ? "Down" : "Up";
    while (remaining > 1e-9 && lots[other].length) {
      const lot = lots[other][0], q = Math.min(remaining, lot.shares);
      pairs += q; pairedProfitUsd += q * (1 - unitCost - lot.unitCost);
      remaining -= q; lot.shares -= q;
      if (lot.shares <= 1e-9) lots[other].shift();
    }
    if (remaining > 1e-9) lots[f.side].push({ shares: remaining, unitCost });
  }
  return { lots, pairs, pairedProfitUsd };
}

/** Full executable depth only; no invented fills when the visible book is too small. */
export function buyCost(levels: Array<{ price: number; size: number }>, shares: number, feeRate: number) {
  let remaining = shares, cost = 0, fee = 0;
  for (const l of [...levels].sort((a, b) => a.price - b.price)) {
    if (!(l.price > 0 && l.price < 1 && l.size > 0)) continue;
    const q = Math.min(remaining, l.size);
    cost += q * l.price; fee += q * feeRate * l.price * (1 - l.price); remaining -= q;
    if (remaining <= 1e-9) return { cost, fee, allIn: cost + fee };
  }
  return undefined;
}

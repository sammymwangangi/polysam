import process from "node:process";
import fs from "node:fs";

// The market-making lab is PAPER ONLY: it never loads a wallet key and never sends an order.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v)) throw new Error(`Invalid number for ${name}: ${raw}`);
  return v;
}
function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  const value = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`Invalid boolean for ${name}`);
}

export const mm = {
  /** Coins whose 5-minute Up/Down markets are quoted, e.g. "eth,btc". */
  assets: (process.env.MM_ASSETS ?? "eth,btc").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  port: num("MM_PORT", 8488),
  /** Name shown on the status page and in reports, to tell side-by-side variants apart. */
  label: (process.env.MM_LABEL ?? "baseline").trim() || "baseline",
  /** Paper experiment only: no loss, bankroll, inventory, time or sample-count cutoffs. */
  unlimitedPaper: bool("MM_UNLIMITED_PAPER", false),
  // V3 rules apply to every new run; legacy ledgers remain readable but cannot be appended to.
  entryHedgeGuard: bool("MM_ENTRY_HEDGE_GUARD", true),
  maxMarketLossUsd: num("MM_MAX_MARKET_LOSS_USD", 12),
  maxRunLossUsd: num("MM_MAX_RUN_LOSS_USD", 50),
  maxEvaluationMarkets: num("MM_MAX_EVALUATION_MARKETS", 400),
  recordEvents: bool("MM_RECORD_EVENTS", true),

  /** Shares per resting bid (Polymarket's minimum order is 5 shares). */
  quoteShares: num("MM_QUOTE_SHARES", 20),
  /** Most unpaired shares (Up minus Down) held in one market before only the pairing side is quoted. */
  maxUnpairedShares: num("MM_MAX_UNPAIRED_SHARES", 60),
  /** Most shares bought on one side of one market. */
  maxSharesPerSide: num("MM_MAX_SHARES_PER_SIDE", 200),
  /** New exposure only while the Up price is inside this band (completing a pair is allowed outside it). */
  minPrice: num("MM_MIN_PRICE", 0.15),
  maxPrice: num("MM_MAX_PRICE", 0.85),
  /** Quote from this long after the market opens until this long before it ends. */
  startAfterSec: num("MM_START_AFTER_SEC", 15),
  stopBeforeEndSec: num("MM_STOP_BEFORE_END_SEC", 60),
  /** Bids that complete a pair stay on until this long before the end. */
  pairStopBeforeEndSec: num("MM_PAIR_STOP_BEFORE_END_SEC", 8),
  /** An Up + Down pair must cost at most 1 - this, so every completed pair locks in a profit. */
  minPairEdge: num("MM_MIN_PAIR_EDGE", 0.01),
  /** 0 = join the best bid; 1 = one tick behind it (fewer fills, less adverse). */
  quoteOffsetTicks: Math.max(0, Math.round(num("MM_QUOTE_OFFSET_TICKS", 0))),
  /** When the spread is 2 ticks or wider, bid one tick better than the best bid (front of the queue). */
  improveWideSpread: bool("MM_IMPROVE_WIDE_SPREAD", true),
  /** Do not open new exposure when the book is wider than this. */
  maxSpread: num("MM_MAX_SPREAD", 0.04),

  /** Do not bid a side whose best bid fell this many ticks within MM_FALLING_WINDOW_MS (no falling knives). */
  fallingTicks: num("MM_FALLING_TICKS", 2),
  fallingWindowMs: num("MM_FALLING_WINDOW_MS", 2_000),
  /** Pull every quote when the coin moved this many basis points on Binance within MM_PULL_WINDOW_MS. */
  pullBps: num("MM_PULL_BPS", 3),
  pullWindowMs: num("MM_PULL_WINDOW_MS", 2_000),
  pullCooldownMs: num("MM_PULL_COOLDOWN_MS", 3_000),

  /** Simulated time for a new/cancelled order to take effect (old quotes can still be filled meanwhile). */
  latencyMs: num("MM_LATENCY_MS", 300),
  /** Minimum time between two re-quotes of the same side (cancels for danger are not limited). */
  requoteMinMs: num("MM_REQUOTE_MIN_MS", 500),
  /** Stop quoting for the rest of the EAT day after this paper loss. */
  dailyLossLimitUsd: num("MM_DAILY_LOSS_LIMIT_USD", 150),
  /** Paper wallet: starting balance; new positions stop when settled P/L plus money tied up would exceed it. */
  paperBankrollUsd: num("MM_PAPER_BANKROLL_USD", 10_000),

  /**
   * Close the leftover instead of holding it: once Up and Down differ by MM_HEDGE_AT_SHARES and the pairing bid
   * has not evened them out within MM_HEDGE_AFTER_MS, BUY the missing side at the ask (taker: pays the fee, no
   * rebate). In the last MM_HEDGE_BEFORE_END_SEC any leftover of 5+ shares is closed. Off by default.
   */
  hedgeEnabled: bool("MM_HEDGE_ENABLED", false),
  hedgeAtShares: num("MM_HEDGE_AT_SHARES", 20),
  hedgeAfterMs: num("MM_HEDGE_AFTER_MS", 10_000),
  hedgeBeforeEndSec: num("MM_HEDGE_BEFORE_END_SEC", 30),
  /** Never pay more than this for the missing side (above it the leftover is nearly worthless anyway). */
  hedgeMaxAsk: num("MM_HEDGE_MAX_ASK", 0.95),

  /**
   * Fair-value mode: instead of copying the order book, bid each side at our own estimate of its chance to win,
   * from Binance (price now vs price at the window start, recent volatility, time left), minus a margin.
   * margin = MM_FV_EDGE + MM_FV_RISK_MULT x (how far the estimate can move in MM_FV_RISK_SEC seconds), so it widens
   * near the start price late in the window, where a stale bid is picked off fastest. Off by default.
   */
  fairValue: bool("MM_FAIR_VALUE", false),
  fvEdge: num("MM_FV_EDGE", 0.03),
  fvRiskMult: num("MM_FV_RISK_MULT", 1),
  fvRiskSec: num("MM_FV_RISK_SEC", 1),
  /** Volatility from 10-second Binance returns over this many seconds (needs at least 3 minutes of data). */
  fvVolWindowSec: num("MM_FV_VOL_WINDOW_SEC", 900),

  /** Fee schedule of 5m crypto markets (Polymarket docs + market data): taker fee = shares x rate x p x (1-p). */
  feeRate: num("MM_FEE_RATE", 0.07),
  /** Share of taker fees paid back to makers (crypto: 20%), pro rata to maker fee-equivalent volume. */
  rebateRate: num("MM_REBATE_RATE", 0.2),

  /** Stream lag beyond which the book is not trusted (no quoting, reconnect). */
  maxBookLagMs: num("MM_MAX_BOOK_LAG_MS", 3_000),
  /** Binance trade stream (fast danger detector). Without it, nothing is quoted. */
  binanceWs: process.env.MM_BINANCE_WS ?? "wss://stream.binance.com:9443/stream",
  maxPriceAgeMs: num("MM_MAX_PRICE_AGE_MS", 5_000),
};

if (!mm.assets.length || mm.assets.some((a) => !["eth", "btc", "sol", "xrp"].includes(a))) throw new Error("MM_ASSETS must list eth, btc, sol and/or xrp");
if (mm.quoteShares < 5) throw new Error("MM_QUOTE_SHARES must be at least 5 (Polymarket minimum order size)");
if (mm.minPrice <= 0 || mm.maxPrice >= 1 || mm.minPrice >= mm.maxPrice) throw new Error("MM_MIN_PRICE/MM_MAX_PRICE invalid");
if (mm.minPairEdge < 0 || mm.minPairEdge > 0.2) throw new Error("MM_MIN_PAIR_EDGE must be between 0 and 0.2");
if (mm.paperBankrollUsd <= 0) throw new Error("MM_PAPER_BANKROLL_USD must be positive");
if (mm.hedgeAtShares < 5) throw new Error("MM_HEDGE_AT_SHARES must be at least 5");
if (mm.hedgeMaxAsk <= 0 || mm.hedgeMaxAsk >= 1) throw new Error("MM_HEDGE_MAX_ASK must be between 0 and 1");
if (mm.dailyLossLimitUsd <= 0 || mm.maxRunLossUsd <= 0 || mm.maxMarketLossUsd <= 0) throw new Error("MM loss budgets must be positive");
if (!Number.isInteger(mm.maxEvaluationMarkets) || mm.maxEvaluationMarkets < 1) throw new Error("MM_MAX_EVALUATION_MARKETS must be a positive integer");

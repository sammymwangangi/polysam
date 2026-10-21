import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { dateKey, ensureSessionMetadata, updateExcursions } from "./sessionAnalytics.js";
import type { PaperPosition, SideName } from "./types.js";

interface PersistedState {
  cashUsd: number;
  peakEquityUsd: number;
  maxDrawdownUsd: number;
  positions: PaperPosition[];
}

export interface PaperPortfolioOptions {
  /** State file name inside data/. */
  fileName?: string;
  stakeUsd?: number;
  bankrollUsd?: number;
  maxDailyLossUsd?: number;
  /** Positions kept in the state file; older ones are dropped. */
  maxSavedPositions?: number;
}

/** The 15s candle history is ~90% of each saved position and is already in the journal; keep the summary only. */
function slimForDisk(p: PaperPosition): PaperPosition {
  if (!p.chartBrain?.candles15s?.length) return p;
  return { ...p, chartBrain: { ...p.chartBrain, candles15s: [] } };
}

export class PaperPortfolio {
  private file: string;
  private stakeUsd: number;
  private readonly bankrollUsd: number;
  private readonly maxDailyLossUsd: number;
  private readonly maxSavedPositions: number;
  cashUsd: number;
  peakEquityUsd: number;
  maxDrawdownUsd = 0;
  positions: PaperPosition[] = [];

  constructor(options: PaperPortfolioOptions = {}) {
    this.file = path.join("data", options.fileName ?? "runtime-state.json");
    this.stakeUsd = options.stakeUsd ?? config.stakeUsd;
    this.bankrollUsd = options.bankrollUsd ?? config.bankrollUsd;
    this.maxDailyLossUsd = options.maxDailyLossUsd ?? config.maxDailyLossUsd;
    // Keep every trade: reports read this file, and a 250 cap silently dropped the oldest ones.
    this.maxSavedPositions = options.maxSavedPositions ?? 20_000;
    this.cashUsd = this.bankrollUsd;
    this.peakEquityUsd = this.bankrollUsd;
    fs.mkdirSync("data", { recursive: true });
    this.load();
  }

  /** Runtime stake change from the dashboard settings panel; applies to the next entry. */
  setStakeUsd(stakeUsd: number): void {
    this.stakeUsd = stakeUsd;
  }

  reset(): void {
    this.cashUsd = this.bankrollUsd;
    this.peakEquityUsd = this.bankrollUsd;
    this.maxDrawdownUsd = 0;
    this.positions = [];
    this.save();
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    try {
      const p = JSON.parse(fs.readFileSync(this.file, "utf8")) as PersistedState;
      if (Number.isFinite(p.cashUsd)) this.cashUsd = p.cashUsd;
      if (Number.isFinite(p.peakEquityUsd)) this.peakEquityUsd = p.peakEquityUsd;
      if (Number.isFinite(p.maxDrawdownUsd)) this.maxDrawdownUsd = p.maxDrawdownUsd;
      if (Array.isArray(p.positions)) {
        this.positions = p.positions;
        let changed = false;
        for (const position of this.positions) changed = ensureSessionMetadata(position) || changed;
        if (changed) this.save();
      }
    } catch {
      // keep clean defaults if a previous state file is corrupt
    }
  }

  save(): void {
    fs.writeFileSync(this.file, JSON.stringify({
      cashUsd: this.cashUsd,
      peakEquityUsd: this.peakEquityUsd,
      maxDrawdownUsd: this.maxDrawdownUsd,
      positions: this.positions.slice(-this.maxSavedPositions).map(slimForDisk),
    }, null, 2));
  }

  get openPosition(): PaperPosition | undefined {
    return this.positions.find((p) => p.status === "OPEN");
  }

  /** Why a new paper entry is blocked, or undefined when entry is allowed. */
  entryBlockReason(): string | undefined {
    if (this.openPosition) return "a paper position is already open";
    if (this.cashUsd + 1e-9 < this.stakeUsd) return `paper cash $${this.cashUsd.toFixed(2)} is below the $${this.stakeUsd.toFixed(2)} stake`;
    const daily = this.dailyRealizedPnlUsd;
    if (daily <= -this.maxDailyLossUsd) return `paper daily loss limit hit ($${daily.toFixed(2)} today, limit -$${this.maxDailyLossUsd.toFixed(2)})`;
    return undefined;
  }

  canEnter(): boolean {
    return this.entryBlockReason() === undefined;
  }

  enter(position: PaperPosition): void {
    if (!this.canEnter()) throw new Error("paper portfolio entry blocked");
    ensureSessionMetadata(position);
    position.maeUsd = Number.isFinite(position.maeUsd) ? position.maeUsd : 0;
    position.mfeUsd = Number.isFinite(position.mfeUsd) ? position.mfeUsd : 0;
    this.cashUsd -= position.stakeUsd;
    this.positions.push(position);
    this.save();
  }

  setLiveSkipReason(positionId: string, reason: string): void {
    const p = this.positions.find((x) => x.id === positionId);
    if (!p) return;
    p.liveSkipReason = reason;
    this.save();
  }

  markToMarket(bid?: number): void {
    const p = this.openPosition;
    if (!p || bid == null) return;
    p.currentBid = bid;
    p.currentValueUsd = p.shares * bid;
    p.unrealizedPnlUsd = p.currentValueUsd - p.stakeUsd;
    const excursionChanged = updateExcursions(p, p.unrealizedPnlUsd);
    this.updateDrawdown();
    if (excursionChanged) this.save();
  }

  exit(positionId: string, proceedsUsd: number, exitPrice: number, reason: string): PaperPosition | undefined {
    const p = this.positions.find((x) => x.id === positionId && x.status === "OPEN");
    if (!p) return undefined;
    p.status = "CLOSED";
    p.closedAt = new Date().toISOString();
    p.exitPrice = exitPrice;
    p.exitProceedsUsd = proceedsUsd;
    p.exitReason = reason;
    p.realizedPnlUsd = proceedsUsd - p.stakeUsd;
    updateExcursions(p, p.realizedPnlUsd);
    p.currentValueUsd = proceedsUsd;
    p.unrealizedPnlUsd = 0;
    p.exitEvaluation = "AWAITING_OFFICIAL_OUTCOME";
    this.cashUsd += proceedsUsd;
    this.updateDrawdown();
    this.save();
    return p;
  }

  pendingAtExpiry(positionId: string): PaperPosition | undefined {
    const p = this.positions.find((x) => x.id === positionId && x.status === "OPEN");
    if (!p) return undefined;
    p.status = "PENDING_RESOLUTION";
    p.currentValueUsd = undefined;
    p.unrealizedPnlUsd = undefined;
    this.save();
    return p;
  }

  settle(positionId: string, outcome: SideName): PaperPosition | undefined {
    const p = this.positions.find((x) => x.id === positionId && x.status === "PENDING_RESOLUTION");
    if (!p) return undefined;
    const payout = p.side === outcome ? p.shares : 0;
    this.cashUsd += payout;
    p.status = "CLOSED";
    p.closedAt = new Date().toISOString();
    p.exitReason = "official_resolution";
    p.exitProceedsUsd = payout;
    p.exitPrice = p.side === outcome ? 1 : 0;
    p.realizedPnlUsd = payout - p.stakeUsd;
    updateExcursions(p, p.realizedPnlUsd);
    p.officialOutcome = outcome;
    p.officialResolvedAt = new Date().toISOString();
    p.holdPayoutUsd = payout;
    p.holdPnlUsd = p.realizedPnlUsd;
    p.exitVsHoldUsd = 0;
    p.exitEvaluation = "HELD_TO_RESOLUTION";
    this.updateDrawdown();
    this.save();
    return p;
  }

  applyOfficialOutcome(market: string, outcome: SideName): PaperPosition[] {
    const affected: PaperPosition[] = [];
    for (const p of this.positions.filter((x) => x.market === market)) {
      if (p.status === "PENDING_RESOLUTION") {
        const settled = this.settle(p.id, outcome);
        if (settled) affected.push(settled);
        continue;
      }
      if (p.officialOutcome === outcome && p.exitEvaluation !== "AWAITING_OFFICIAL_OUTCOME") continue;
      p.officialOutcome = outcome;
      p.officialResolvedAt = new Date().toISOString();

      if (p.status === "CLOSED" && p.exitReason !== "official_resolution" && p.realizedPnlUsd != null) {
        const holdPayout = p.side === outcome ? p.shares : 0;
        const holdPnl = holdPayout - p.stakeUsd;
        const delta = p.realizedPnlUsd - holdPnl;
        p.holdPayoutUsd = holdPayout;
        p.holdPnlUsd = holdPnl;
        p.exitVsHoldUsd = delta;

        if (p.side !== outcome) {
          p.exitEvaluation = "SAVED_LOSS";
        } else if (p.realizedPnlUsd + 1e-9 < holdPnl) {
          p.exitEvaluation = "PREMATURE_EXIT";
        } else if (p.realizedPnlUsd > holdPnl + 1e-9) {
          p.exitEvaluation = "EXIT_BEAT_HOLD";
        } else {
          p.exitEvaluation = "EXIT_MATCHED_HOLD";
        }
      }
      affected.push(p);
    }
    this.save();
    return affected;
  }

  attachOfficialOutcome(market: string, outcome: SideName): void {
    this.applyOfficialOutcome(market, outcome);
  }

  get realizedPnlUsd(): number {
    return this.positions.reduce((s, p) => s + (p.realizedPnlUsd ?? 0), 0);
  }

  /** Realized P&L of positions closed today, using the same day boundary as the live pilot. */
  get dailyRealizedPnlUsd(): number {
    const today = dateKey(new Date(), config.liveDailyTimezone);
    return this.positions
      .filter((p) => p.status === "CLOSED" && Number.isFinite(p.realizedPnlUsd) && dateKey(p.closedAt ?? p.openedAt, config.liveDailyTimezone) === today)
      .reduce((s, p) => s + (p.realizedPnlUsd ?? 0), 0);
  }

  get openValueUsd(): number {
    return this.positions.reduce((s, p) => {
      if (p.status === "OPEN") return s + (p.currentValueUsd ?? p.stakeUsd);
      return s;
    }, 0);
  }

  get pendingSettlementUsd(): number {
    return this.positions.reduce((s, p) => p.status === "PENDING_RESOLUTION" ? s + p.stakeUsd : s, 0);
  }

  get equityUsd(): number { return this.cashUsd + this.openValueUsd + this.pendingSettlementUsd; }

  get stats() {
    const closed = this.positions.filter((p) => p.status === "CLOSED" && p.realizedPnlUsd != null);
    const wins = closed.filter((p) => (p.realizedPnlUsd ?? 0) > 1e-9).length;
    const losses = closed.filter((p) => (p.realizedPnlUsd ?? 0) < -1e-9).length;
    return { trades: closed.length, wins, losses };
  }

  recent(limit = 30): PaperPosition[] {
    return this.positions.slice(-limit).reverse();
  }

  unresolvedPositions(): PaperPosition[] {
    return this.positions.filter((p) =>
      p.status === "PENDING_RESOLUTION" ||
      (p.status === "CLOSED" && p.exitReason !== "official_resolution" && !p.officialOutcome)
    );
  }

  private updateDrawdown(): void {
    const eq = this.equityUsd;
    this.peakEquityUsd = Math.max(this.peakEquityUsd, eq);
    this.maxDrawdownUsd = Math.max(this.maxDrawdownUsd, this.peakEquityUsd - eq);
  }
}

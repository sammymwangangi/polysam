import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { ensureSessionMetadata, updateExcursions } from "./sessionAnalytics.js";
import type { PaperPosition, SideName } from "./types.js";

interface PersistedState {
  cashUsd: number;
  peakEquityUsd: number;
  maxDrawdownUsd: number;
  positions: PaperPosition[];
}

export class PaperPortfolio {
  private file = path.join("data", "runtime-state.json");
  cashUsd = config.bankrollUsd;
  peakEquityUsd = config.bankrollUsd;
  maxDrawdownUsd = 0;
  positions: PaperPosition[] = [];

  constructor() {
    fs.mkdirSync("data", { recursive: true });
    this.load();
  }

  reset(): void {
    this.cashUsd = config.bankrollUsd;
    this.peakEquityUsd = config.bankrollUsd;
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
      positions: this.positions.slice(-250),
    }, null, 2));
  }

  get openPosition(): PaperPosition | undefined {
    return this.positions.find((p) => p.status === "OPEN");
  }

  canEnter(): boolean {
    return !this.openPosition && this.cashUsd + 1e-9 >= config.stakeUsd && this.realizedPnlUsd > -config.maxDailyLossUsd;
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

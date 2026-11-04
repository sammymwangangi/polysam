import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { liveWindowStatus } from "./liveWindows.js";
import { dateKey, ensureSessionMetadata, updateExcursions } from "./sessionAnalytics.js";
import type { LivePilotPosition, LivePilotState, SideName } from "./types.js";

type Persisted = {
  version: 1;
  killSwitch: boolean;
  positions: LivePilotPosition[];
};

const DATA_DIR = path.resolve("data");
const STATE_FILE = path.join(DATA_DIR, "live-pilot-state.json");

function roundMoney(v: number): number { return Math.round(v * 1e6) / 1e6; }

export class LivePilotLedger {
  private positions: LivePilotPosition[] = [];
  private armed = false;
  private killSwitch = false;
  private sdkConnected = false;
  private sdkWallet?: string;
  private lastOrderError?: string;
  private lastOrderAt?: string;
  private lastRiskCheck?: import("./types.js").LiveRiskCheck;

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.load();
    // Deliberately fail safe after every process restart.
    this.armed = false;
  }

  private load(): void {
    if (!fs.existsSync(STATE_FILE)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as Persisted;
      this.killSwitch = Boolean(raw?.killSwitch);
      if (raw?.version === 1 && Array.isArray(raw.positions)) {
        this.positions = raw.positions;
        let changed = false;
        for (const position of this.positions) changed = ensureSessionMetadata(position) || changed;
        if (changed) this.persist();
      }
    } catch (err) {
      throw new Error(`Could not load ${STATE_FILE}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private persist(): void {
    const tmp = `${STATE_FILE}.tmp`;
    const body: Persisted = { version: 1, killSwitch: this.killSwitch, positions: this.positions };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  }

  get openPosition(): LivePilotPosition | undefined {
    return this.positions.find((p) => p.status === "OPEN");
  }

  /** Every live position, oldest first (copy; for reports). */
  history(): LivePilotPosition[] { return structuredClone(this.positions); }

  unresolvedPositions(): LivePilotPosition[] {
    return this.positions.filter((p) => p.status !== "CLOSED");
  }

  allPositions(): LivePilotPosition[] {
    return structuredClone(this.positions);
  }

  /** Outcome tokens SAMMY itself has bought, so the account guard does not treat them as outside exposure. */
  tokenIds(): Set<string> {
    return new Set(this.positions.map((p) => p.tokenId));
  }

  get state(): LivePilotState {
    const closed = this.positions.filter((p) => p.status === "CLOSED" && Number.isFinite(p.realizedPnlUsd));
    const realized = closed.reduce((sum, p) => sum + (p.realizedPnlUsd ?? 0), 0);
    const today = dateKey(new Date(), config.liveDailyTimezone);
    const daily = closed
      .filter((p) => p.closedAt && dateKey(p.closedAt, config.liveDailyTimezone) === today)
      .reduce((sum, p) => sum + (p.realizedPnlUsd ?? 0), 0);
    return {
      enabled: config.realAccountMode === "live" && config.liveTradingEnabled,
      armed: this.armed,
      killSwitch: this.killSwitch,
      stakeUsd: liveWindowStatus(Date.now(), config.liveWindowsEat, config.liveSkipDaysEat).stakeUsd ?? config.liveStakeUsd,
      maxDailyLossUsd: config.liveMaxDailyLossUsd,
      maxOpenPositions: config.liveMaxOpenPositions,
      maxPilotTrades: config.livePilotMaxTrades,
      startedPilotTrades: this.positions.length,
      completedPilotTrades: closed.length,
      realizedPnlUsd: roundMoney(realized),
      dailyRealizedPnlUsd: roundMoney(daily),
      dailyLossRemainingUsd: Math.max(0, roundMoney(config.liveMaxDailyLossUsd + Math.min(0, daily))),
      openPosition: this.openPosition ? structuredClone(this.openPosition) : undefined,
      recentPositions: structuredClone(this.positions.slice(-20).reverse()),
      lastOrderError: this.lastOrderError,
      lastOrderAt: this.lastOrderAt,
      sdkConnected: this.sdkConnected,
      sdkWallet: this.sdkWallet,
      lastRiskCheck: this.lastRiskCheck ? structuredClone(this.lastRiskCheck) : undefined,
      window: liveWindowStatus(Date.now(), config.liveWindowsEat, config.liveSkipDaysEat),
      sides: config.liveSides,
      note: this.killSwitch
        ? "LIVE KILL SWITCH ACTIVE. New live entries are blocked; risk-reducing exits remain allowed."
        : this.armed
          ? "LIVE PILOT ARMED. Real orders may be submitted when SAMMY and the live risk firewall both pass."
          : "LIVE PILOT DISARMED. No new real order can be submitted until the operator arms it.",
    };
  }

  setSdk(connected: boolean, wallet?: string): void {
    this.sdkConnected = connected;
    this.sdkWallet = wallet;
  }

  setRiskCheck(check: import("./types.js").LiveRiskCheck): void { this.lastRiskCheck = check; }
  setOrderError(message?: string): void { this.lastOrderError = message; if (message) this.lastOrderAt = new Date().toISOString(); }
  markOrderActivity(): void { this.lastOrderAt = new Date().toISOString(); this.lastOrderError = undefined; }

  arm(): void {
    if (this.killSwitch) throw new Error("Kill switch is active. Reset it explicitly before arming.");
    this.armed = true;
  }
  disarm(): void { this.armed = false; }
  kill(): void { this.killSwitch = true; this.armed = false; this.persist(); }
  resetKill(): void { this.killSwitch = false; this.armed = false; this.persist(); }

  enter(position: LivePilotPosition): void {
    if (this.openPosition) throw new Error("A live pilot position is already open");
    ensureSessionMetadata(position);
    position.maeUsd = Number.isFinite(position.maeUsd) ? position.maeUsd : 0;
    position.mfeUsd = Number.isFinite(position.mfeUsd) ? position.mfeUsd : 0;
    this.positions.push(structuredClone(position));
    this.markOrderActivity();
    this.persist();
  }

  updateMark(bid?: number): void {
    const p = this.openPosition;
    if (!p) return;
    p.currentBid = bid;
    const shares = p.actualShares ?? p.estimatedShares;
    p.currentValueUsd = bid == null ? undefined : shares * bid;
    const spend = p.actualSpendUsd ?? p.requestedStakeUsd;
    if (p.currentValueUsd != null) updateExcursions(p, p.currentValueUsd - spend);
    this.persist();
  }

  markPending(id: string): void {
    const p = this.positions.find((x) => x.id === id);
    if (!p || p.status !== "OPEN") return;
    p.status = "PENDING_RESOLUTION";
    this.persist();
  }

  exit(id: string, details: { reason: string; orderId?: string; orderStatus?: string; price?: number; estimatedProceedsUsd?: number; actualProceedsUsd?: number }): LivePilotPosition {
    const p = this.positions.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown live position ${id}`);
    if (p.status !== "OPEN") return structuredClone(p);
    const spend = p.actualSpendUsd ?? p.requestedStakeUsd;
    const proceeds = details.actualProceedsUsd ?? details.estimatedProceedsUsd ?? 0;
    p.status = "CLOSED";
    p.closedAt = new Date().toISOString();
    p.exitReason = details.reason;
    p.exitOrderId = details.orderId;
    p.orderStatus = details.orderStatus ?? p.orderStatus;
    p.exitPriceEstimate = details.price;
    p.exitProceedsEstimateUsd = details.estimatedProceedsUsd;
    p.actualExitProceedsUsd = details.actualProceedsUsd;
    p.realizedPnlUsd = roundMoney(proceeds - spend);
    updateExcursions(p, p.realizedPnlUsd);
    this.markOrderActivity();
    this.persist();
    return structuredClone(p);
  }

  applyOfficialOutcome(market: string, outcome: SideName): LivePilotPosition[] {
    const affected: LivePilotPosition[] = [];
    for (const p of this.positions) {
      if (p.market !== market) continue;
      p.officialOutcome = outcome;
      if (p.status === "PENDING_RESOLUTION") {
        const spend = p.actualSpendUsd ?? p.requestedStakeUsd;
        const shares = p.actualShares ?? p.estimatedShares;
        const payout = outcome === p.side ? shares : 0;
        p.status = "CLOSED";
        p.closedAt = new Date().toISOString();
        p.exitReason = "official_resolution";
        p.actualExitProceedsUsd = payout;
        p.exitProceedsEstimateUsd = payout;
        p.realizedPnlUsd = roundMoney(payout - spend);
        updateExcursions(p, p.realizedPnlUsd);
      }
      affected.push(structuredClone(p));
    }
    if (affected.length) this.persist();
    return affected;
  }
}

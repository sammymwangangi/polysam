import { config } from "./config.js";
import type { DashboardSnapshot, DecisionLogRow, LivePilotState, LiveShadowIntent, RealAccountSnapshot } from "./types.js";

/** Values shown in the dashboard Strategy panel; rebuilt when settings change at runtime. */
export function strategySummary(): Record<string, string | number | boolean> {
  return {
    style: "SAMMY late-confirmation momentum",
    entryBand: `${Math.round(config.entryMinPrice*100)}-${Math.round(config.entryMaxPrice*100)}c`,
    researchEffectiveFloor: config.researchMinEffectiveEntryPrice > 0 ? `${(config.researchMinEffectiveEntryPrice*100).toFixed(1)}c (paper only)` : "off",
    settlementModel: config.settlementResearchModel ? "sammy-settlement-v1, edge >=1c (paper only)" : "off",
    entryWindow: `normal T-${config.maxSecondsRemaining} to T-${config.minSecondsRemaining}`,
    earlyLock: config.earlyLockEnabled ? `T-${config.earlyLockMaxSecondsRemaining}..T-${config.maxSecondsRemaining + 1} · strict` : "off",
    earlyLockSafety: `${config.earlyLockMinStrikeSafety.toFixed(2)}x`,
    paperStakeUsd: config.stakeUsd,
    liveStakeUsd: config.liveStakeUsd,
    exits: config.holdToSettlement ? "HOLD to settlement" : "stops + chart exit",
    ...(config.holdToSettlement ? {} : {
      stopValueRatio: config.stopPositionValueRatio,
      emergencyStopValueRatio: config.emergencyStopValueRatio,
      exitGraceSeconds: config.exitGraceSeconds,
      structureExitScore: config.structureExitScore,
    }),
    liveWindows: config.liveWindowsEat.length ? config.liveWindowsEat.map((w) => w.label).join(", ") : "any time",
    liveSkipDays: config.liveSkipDaysEat.length ? config.liveSkipDaysEat.map((d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d]).join(", ") : "none",
    liveSides: config.liveSides === "Both" ? "both" : `${config.liveSides} only`,
    minScore: config.minSammyScore,
    llmEnabled: config.llmEnabled,
  };
}

export class RuntimeStore {
  private state: DashboardSnapshot;
  private listeners = new Set<(snapshot: DashboardSnapshot) => void>();
  private logListeners = new Set<(row: DecisionLogRow) => void>();
  private nowMs: () => number = () => Date.now();

  constructor() {
    this.state = {
      version: 9,
      mode: "paper",
      running: true,
      paused: false,
      paperPaused: config.paperPaused,
      now: new Date().toISOString(),
      timeSync: { source: "polymarket_clob", synced: false, healthy: false },
      feedHealth: { clobConnected: false, twapFresh: false, rawFresh: false },
      paper: {
        startingBankrollUsd: config.bankrollUsd,
        cashUsd: config.bankrollUsd,
        openValueUsd: 0,
        pendingSettlementUsd: 0,
        equityUsd: config.bankrollUsd,
        realizedPnlUsd: 0,
        dailyRealizedPnlUsd: 0,
        wins: 0, losses: 0, trades: 0,
        maxDrawdownUsd: 0,
        dailyLossRemainingUsd: config.maxDailyLossUsd,
      },
      recentTrades: [], decisionLog: [], rawSeries: [], twapSeries: [], candles15s: [],
      strategy: strategySummary(),
      counters: {},
      realAccount: {
        mode: config.realAccountMode as "off" | "readonly" | "shadow" | "live",
        configured: config.realAccountMode !== "off" && Boolean(config.polymarketWalletAddress),
        connected: false,
        wallet: config.polymarketWalletAddress || undefined,
        maskedWallet: config.polymarketWalletAddress ? `${config.polymarketWalletAddress.slice(0, 6)}…${config.polymarketWalletAddress.slice(-4)}` : undefined,
        positions: [], recentActivity: [],
      },
      liveShadowIntents: [],
      liveReadiness: {
        requiredTrades: config.liveMinCompletedTrades, completedTrades: 0, tradesReady: false,
        positivePnlRequired: config.liveRequirePositivePnl, realizedPnlUsd: 0, pnlReady: !config.liveRequirePositivePnl,
        accountConnected: false, geoblockClear: false, readyForTinyLivePilot: false,
        note: config.liveRequireReadinessGate ? "Paper readiness gate is enforced for live arming." : "Readiness is informational; the operator explicitly chose a small live pilot before the paper threshold.",
      },
      livePilot: {
        enabled: config.realAccountMode === "live" && config.liveTradingEnabled,
        armed: false,
        killSwitch: false,
        stakeUsd: config.liveStakeUsd,
        maxDailyLossUsd: config.liveMaxDailyLossUsd,
        maxOpenPositions: config.liveMaxOpenPositions,
        maxPilotTrades: config.livePilotMaxTrades,
        startedPilotTrades: 0,
        completedPilotTrades: 0,
        realizedPnlUsd: 0,
        dailyRealizedPnlUsd: 0,
        dailyLossRemainingUsd: config.liveMaxDailyLossUsd,
        recentPositions: [],
        sdkConnected: false,
        note: "LIVE PILOT DISARMED. No new real order can be submitted until the operator arms it.",
      },
      sessionPerformance: {
        timeZone: "Africa/Nairobi",
        paper: [],
        live: [],
      },
    };
  }

  snapshot(): DashboardSnapshot { return structuredClone(this.state); }
  setNowProvider(fn: () => number): void {
    this.nowMs = fn;
    this.state.now = new Date(this.nowMs()).toISOString();
    this.publish();
  }
  subscribe(fn: (snapshot: DashboardSnapshot) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private publish(): void { const snapshot = this.snapshot(); for (const fn of this.listeners) fn(snapshot); }
  patch(partial: Partial<DashboardSnapshot>): void { this.state = { ...this.state, ...partial, now: new Date(this.nowMs()).toISOString() }; this.publish(); }
  setPaused(paused: boolean): void { this.patch({ paused }); }
  setPaperPaused(paperPaused: boolean): void { this.patch({ paperPaused }); }
  setRealAccount(account: RealAccountSnapshot): void { this.state.realAccount = account; this.publish(); }
  setLivePilot(livePilot: LivePilotState): void { this.state.livePilot = structuredClone(livePilot); this.publish(); }
  addLiveShadowIntent(intent: LiveShadowIntent): void { this.state.liveShadowIntents.unshift(intent); this.state.liveShadowIntents = this.state.liveShadowIntents.slice(0, 50); this.publish(); }
  log(row: Omit<DecisionLogRow, "ts">): void {
    const full = { ts: new Date(this.nowMs()).toISOString(), ...row };
    this.state.decisionLog.unshift(full); this.state.decisionLog = this.state.decisionLog.slice(0, 160); this.publish();
    for (const fn of this.logListeners) { try { fn(full); } catch (err) { console.error("[store] log listener failed", err); } }
  }
  /** Called for every decision-log row (used by phone alerts). */
  onLog(fn: (row: DecisionLogRow) => void): void { this.logListeners.add(fn); }
  count(key: string): void { this.state.counters[key] = (this.state.counters[key] ?? 0) + 1; }
}

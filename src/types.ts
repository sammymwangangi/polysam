export type SideName = "Up" | "Down";
/** Which side LIVE may buy (LIVE_SIDES). Paper always trades both. */
export type LiveSides = "Both" | SideName;
export type SessionBucket = "04:00-07:00" | "07:00-10:00" | "10:00-13:00" | "13:00-16:00" | "16:00-19:00" | "19:00-22:00" | "22:00-04:00";
export type TwapSide = SideName | "Flat";
export type QuoteSource = "book" | "best_bid_ask" | "price_change";

export interface MarketInfo {
  slug: string;
  conditionId: string;
  startSec: number;
  endSec: number;
  upTokenId: string;
  downTokenId: string;
  tickSize: number;
  negRisk: boolean;
  question?: string;
}

export interface Quote {
  bid?: number;
  ask?: number;
  timestampMs?: number;
  receivedAtMs?: number;
  source?: QuoteSource;
}
export interface QuotePoint { tsMs: number; bid?: number; ask?: number; }
export interface MarketQuotes { Up: Quote; Down: Quote; }

export interface PriceTick {
  tsMs: number;
  value: number;
  source: "twap60" | "chainlink_spot" | "raw_spot";
}

export interface Candle {
  startMs: number;
  endMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  ticks: number;
  direction: SideName | "Flat";
  body: number;
  range: number;
  bodyRatio: number;
  upperWick: number;
  lowerWick: number;
  upperWickRatio: number;
  lowerWickRatio: number;
  closeLocation: number;
  label: string;
}

export interface ChartBrain {
  side: SideName | "Flat";
  scoreUp: number;
  scoreDown: number;
  preferredSide?: SideName;
  preferredScore: number;
  reasons: string[];
  warnings: string[];
  structure15s: string;
  trend30s: SideName | "Flat";
  trend60s: SideName | "Flat";
  safetyRatio?: number;
  expectedMoveUsd?: number;
  strikeDistanceUsd?: number;
  recentVolBps?: number;
  current15s?: Candle;
  previous15s?: Candle;
  candles15s: Candle[];
}

export interface LlmOpinion {
  generatedAt: string;
  market?: string;
  bias: SideName | "Wait";
  quality: "weak" | "medium" | "strong";
  regime: string;
  reason: string;
  invalidation?: string;
  latencyMs: number;
  stale?: boolean;
  error?: string;
}

export interface SammyDecision {
  action: "PAPER_BUY_UP" | "PAPER_BUY_DOWN" | "WAIT" | "SKIP";
  side?: SideName;
  score?: number;
  ask?: number;
  reason: string;
  gate: string;
  confirmations?: number;
  safetyRatio?: number;
}

export interface BookLevel { price: number; size: number; }
export type ExecutionRejectCategory =
  | "snapshot_failure"
  | "asset_mismatch"
  | "condition_mismatch"
  | "stale_book"
  | "empty_book"
  | "invalid_fee"
  | "rest_price_mismatch"
  | "ws_rest_divergence"
  | "entry_price"
  | "depth"
  | "minimum_size"
  | "invalid_net_shares";

export interface ExecutionSimulation {
  executable: boolean;
  reason?: string;
  rejectCategory?: ExecutionRejectCategory;
  tokenId: string;
  requestedCashUsd: number;
  principalUsd: number;
  fillRatio: number;
  grossShares: number;
  netShares: number;
  feeUsdEquivalent: number;
  averageFillPrice: number;
  effectivePricePerNetShare: number;
  topAsk: number;
  restAskPrice?: number;
  wsAsk?: number;
  wsRestDivergence?: number;
  restBookPriceDivergence?: number;
  highestAskUsed: number;
  levelsUsed: number;
  minOrderSizeShares: number;
  bookAgeMs: number;
  tickSize: number;
  feeRate: number;
  feeExponent?: number;
  feeTakerOnly?: boolean;
  snapshotTimestampMs: number;
  bookAssetId?: string;
  bookConditionId?: string;
  /** Ask liquidity in the same REST book (capacity research: how many copy-traders a market could fill). */
  depth?: AskDepth;
}

/** USD of asks for sale at or below each price: the top ask, +1c, +2c, +3c, the entry cap, and 99c. */
export interface AskDepth {
  topAsk: number;
  usdAtTop: number;
  usdPlus1c: number;
  usdPlus2c: number;
  usdPlus3c: number;
  usdToCap: number;
  usdTo99c: number;
  cap: number;
  levels: number;
}

export interface SellSimulation {
  executable: boolean;
  reason?: string;
  rejectCategory?: ExecutionRejectCategory;
  tokenId: string;
  requestedShares: number;
  sharesSold: number;
  fillRatio: number;
  grossProceedsUsd: number;
  feeUsdEquivalent: number;
  netProceedsUsd: number;
  averageFillPrice: number;
  topBid: number;
  restBidPrice?: number;
  wsBid?: number;
  wsRestDivergence?: number;
  restBookPriceDivergence?: number;
  lowestBidUsed: number;
  levelsUsed: number;
  bookAgeMs: number;
  tickSize: number;
  feeRate: number;
  snapshotTimestampMs: number;
}

/** Log-only volatility guard: how far ETH TWAP moved in the 60 minutes before an entry. */
export interface VolGuardTag {
  move60mUsd?: number;
  move60mPct?: number;
  /** Threshold in force at entry (VOL_GUARD_MAX_MOVE_60M_PCT). */
  maxPct: number;
  /** True when the guard would have skipped this entry. Undefined when there was not enough history. */
  wouldSkip?: boolean;
}

export interface PaperPosition {
  settlementEntry?: import("./settlementEntryModel.js").SettlementEntryAssessment;
  id: string;
  market: string;
  conditionId: string;
  side: SideName;
  openedAt: string;
  entryTimestampEat?: string;
  entryDateEat?: string;
  entryHourEat?: number;
  sessionBucket?: SessionBucket;
  remainingAtEntry: number;
  stakeUsd: number;
  shares: number;
  entryAveragePrice: number;
  entryEffectivePrice: number;
  entryFeeUsd: number;
  entryScore: number;
  entryMode?: "normal_late" | "early_lock" | "late_favourite" | "mid_favourite";
  safetyRatio?: number;
  volGuard?: VolGuardTag;
  /** Set when the entry happened inside a news blackout (live was blocked; paper trades on to measure it). */
  newsBlackout?: string;
  /** Market-watch level at entry (GREEN / AMBER / RED), so warnings can be checked against results later. */
  watchLevel?: import("./marketWatch.js").WatchLevel;
  chartBrain: ChartBrain;
  llmOpinion?: LlmOpinion;
  status: "OPEN" | "PENDING_RESOLUTION" | "CLOSED";
  currentBid?: number;
  currentValueUsd?: number;
  unrealizedPnlUsd?: number;
  maeUsd?: number;
  mfeUsd?: number;
  exitReason?: string;
  closedAt?: string;
  exitPrice?: number;
  exitProceedsUsd?: number;
  realizedPnlUsd?: number;
  officialOutcome?: SideName;
  officialResolvedAt?: string;
  holdPayoutUsd?: number;
  holdPnlUsd?: number;
  exitVsHoldUsd?: number;
  exitEvaluation?: "AWAITING_OFFICIAL_OUTCOME" | "SAVED_LOSS" | "PREMATURE_EXIT" | "EXIT_BEAT_HOLD" | "EXIT_MATCHED_HOLD" | "HELD_TO_RESOLUTION";
  /** Why the live pilot did not mirror this paper entry (live mode only). */
  liveSkipReason?: string;
}

export interface SessionPerformanceRow {
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  pnlUsd: number;
  averagePnlUsd: number;
  averageWinUsd: number;
  averageLossUsd: number;
  maxDrawdownUsd: number;
  averageMaeUsd?: number;
  averageMfeUsd?: number;
}

export interface DecisionLogRow {
  ts: string;
  market?: string;
  remaining?: number;
  side?: SideName;
  ask?: number;
  action: string;
  reason: string;
  gate?: string;
}


export interface RealAccountPosition {
  proxyWallet?: string;
  asset?: string;
  conditionId?: string;
  size?: number;
  avgPrice?: number;
  currentValue?: number;
  cashPnl?: number;
  percentPnl?: number;
  title?: string;
  slug?: string;
  outcome?: string;
  /** Data API v2 returns a calendar date (YYYY-MM-DD), not a timestamp. */
  endDate?: string;
  /** Market settled and this position can be redeemed; no longer at risk. */
  redeemable?: boolean;
  raw?: unknown;
}

export interface RealAccountActivity {
  proxyWallet?: string;
  timestamp?: number;
  conditionId?: string;
  type?: string;
  size?: number;
  usdcSize?: number;
  price?: number;
  asset?: string;
  side?: string;
  outcome?: string;
  title?: string;
  slug?: string;
  transactionHash?: string;
  raw?: unknown;
}

export interface RealAccountSnapshot {
  mode: "off" | "readonly" | "shadow" | "live";
  configured: boolean;
  connected: boolean;
  wallet?: string;
  maskedWallet?: string;
  syncedAt?: string;
  syncAgeMs?: number;
  cashBalanceUsd?: number;
  portfolioValueUsd?: number;
  totalEquityUsd?: number;
  positions: RealAccountPosition[];
  recentActivity: RealAccountActivity[];
  error?: string;
  geoblock?: { blocked: boolean; country?: string; region?: string; checkedAt?: string };
}

export interface LiveShadowIntent {
  id: string;
  createdAt: string;
  market: string;
  conditionId: string;
  side: SideName;
  action: "WOULD_BUY" | "WOULD_SELL";
  tokenId: string;
  requestedUsd?: number;
  requestedShares?: number;
  expectedPrice?: number;
  expectedEffectivePrice?: number;
  expectedProceedsUsd?: number;
  remainingSeconds?: number;
  reason: string;
  status: "SHADOW_ONLY";
}


export type LivePositionStatus = "OPEN" | "PENDING_RESOLUTION" | "CLOSED";

export interface LivePilotPosition {
  id: string;
  market: string;
  conditionId: string;
  marketEndSec: number;
  tokenId: string;
  side: SideName;
  openedAt: string;
  entryTimestampEat?: string;
  entryDateEat?: string;
  entryHourEat?: number;
  sessionBucket?: SessionBucket;
  remainingAtEntry: number;
  requestedStakeUsd: number;
  estimatedShares: number;
  actualShares?: number;
  actualSpendUsd?: number;
  entryPriceEstimate: number;
  entryScore?: number;
  entryMode?: "normal_late" | "early_lock";
  safetyRatio?: number;
  volGuard?: VolGuardTag;
  watchLevel?: import("./marketWatch.js").WatchLevel;
  orderId?: string;
  orderStatus?: string;
  status: LivePositionStatus;
  currentBid?: number;
  currentValueUsd?: number;
  maeUsd?: number;
  mfeUsd?: number;
  exitReason?: string;
  closedAt?: string;
  exitOrderId?: string;
  exitPriceEstimate?: number;
  exitProceedsEstimateUsd?: number;
  actualExitProceedsUsd?: number;
  realizedPnlUsd?: number;
  officialOutcome?: SideName;
}

export interface LivePilotState {
  enabled: boolean;
  armed: boolean;
  /** LIVE_WINDOWS_EAT schedule: whether new live entries are allowed right now. */
  window?: import("./liveWindows.js").LiveWindowStatus;
  /** LIVE_SIDES: which side live may buy right now. */
  sides?: LiveSides;
  killSwitch: boolean;
  stakeUsd: number;
  maxDailyLossUsd: number;
  maxOpenPositions: number;
  maxPilotTrades: number;
  startedPilotTrades: number;
  completedPilotTrades: number;
  realizedPnlUsd: number;
  dailyRealizedPnlUsd: number;
  dailyLossRemainingUsd: number;
  openPosition?: LivePilotPosition;
  recentPositions: LivePilotPosition[];
  lastOrderError?: string;
  lastOrderAt?: string;
  sdkConnected: boolean;
  sdkWallet?: string;
  lastRiskCheck?: LiveRiskCheck;
  note: string;
}

export interface LiveRiskCheck {
  ok: boolean;
  reasons: string[];
  checkedAt: string;
}

export interface LiveReadiness {
  requiredTrades: number;
  completedTrades: number;
  tradesReady: boolean;
  positivePnlRequired: boolean;
  realizedPnlUsd: number;
  pnlReady: boolean;
  accountConnected: boolean;
  geoblockClear: boolean;
  readyForTinyLivePilot: boolean;
  note: string;
}

export interface TimeSyncHealth {
  source: "polymarket_clob";
  synced: boolean;
  healthy: boolean;
  serverNowMs?: number;
  offsetMs?: number;
  rttMs?: number;
  syncAgeMs?: number;
  lastSyncAt?: string;
  sampleCount?: number;
  error?: string;
}

export interface DashboardSnapshot {
  settlementEntry?: import("./settlementEntryModel.js").SettlementEntryAssessment;
  version: 9;
  mode: "paper";
  running: boolean;
  paused: boolean;
  /** New paper entries stopped (live unaffected). */
  paperPaused: boolean;
  now: string;
  market?: MarketInfo;
  remainingSeconds?: number;
  openTwap?: number;
  currentTwap?: number;
  currentRaw?: number;
  rawOpen?: number;
  quotes?: MarketQuotes;
  chartBrain?: ChartBrain;
  llmOpinion?: LlmOpinion;
  decision?: SammyDecision;
  timeSync: TimeSyncHealth;
  feedHealth: {
    clobConnected: boolean;
    /** How far the order-book websocket trails Polymarket's clock; large values mean delayed prices. */
    clobLagMs?: number;
    twapFresh: boolean;
    rawFresh: boolean;
    twapAgeMs?: number;
    rawAgeMs?: number;
    watchdogTrips?: number;
  };
  paper: {
    startingBankrollUsd: number;
    cashUsd: number;
    openValueUsd: number;
    pendingSettlementUsd: number;
    equityUsd: number;
    realizedPnlUsd: number;
    /** Realized P/L of paper positions closed today (LIVE_DAILY_TIMEZONE day, like live Today P/L). */
    dailyRealizedPnlUsd: number;
    wins: number;
    losses: number;
    trades: number;
    maxDrawdownUsd: number;
    dailyLossRemainingUsd: number;
  };
  openPosition?: PaperPosition;
  recentTrades: PaperPosition[];
  decisionLog: DecisionLogRow[];
  rawSeries: Array<{ tsMs: number; value: number }>;
  twapSeries: Array<{ tsMs: number; value: number }>;
  candles15s: Candle[];
  strategy: Record<string, string | number | boolean>;
  counters: Record<string, number>;
  realAccount: RealAccountSnapshot;
  liveShadowIntents: LiveShadowIntent[];
  liveReadiness: LiveReadiness;
  livePilot: LivePilotState;
  news?: import("./newsCalendar.js").NewsStatus;
  marketWatch?: import("./marketWatch.js").MarketWatchStatus;
  alertsEnabled?: boolean;
  sessionPerformance: {
    timeZone: string;
    paper: SessionPerformanceRow[];
    live: SessionPerformanceRow[];
  };
}

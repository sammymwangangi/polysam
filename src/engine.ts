import { checkGeoblock } from "./geoblock.js";
import { LiveAccountMonitor } from "./liveAccount.js";
import { discoverMarket } from "./discovery.js";
import { ClobMarketFeed } from "./clobMarket.js";
import { ReferenceFeed } from "./rtds.js";
import { Journal, cleanUpJournals } from "./journal.js";
import { NewsCalendar } from "./newsCalendar.js";
import { MarketWatch } from "./marketWatch.js";
import { PublicChannel } from "./publicChannel.js";
import { alerts } from "./alerts.js";
import { startTelegramCommands } from "./telegramCommands.js";
import { config } from "./config.js";
import { buildChartBrain, decideSammy, exitStructureScore } from "./sammyStrategy.js";
import { simulateTakerBuy, simulateTakerSell } from "./execution.js";
import { AsyncLlmAnalyst } from "./llm.js";
import { PaperPortfolio } from "./paperPortfolio.js";
import { RuntimeStore } from "./runtimeStore.js";
import { officialOutcome } from "./resolution.js";
import { LivePilotLedger } from "./livePilot.js";
import { LiveTrader, type LiveOrderResult } from "./liveTrader.js";
import { SESSION_ANALYTICS_TIME_ZONE, sessionMetadata, sessionPerformance } from "./sessionAnalytics.js";
import { PolymarketClock } from "./marketClock.js";
import { projectSettlement } from "./settlementProjection.js";
import fs from "node:fs";
import { assessSettlementEntry, validateSettlementCalibration, type SettlementCalibration, type SettlementEntryAssessment } from "./settlementEntryModel.js";
import { researchEntryGate } from "./researchEntryGate.js";
import { liveWindowStatus } from "./liveWindows.js";
import { applyLiveSides, applySettings, currentSettings, sidesLabel } from "./settings.js";
import { strategySummary } from "./runtimeStore.js";
import type { ChartBrain, LivePilotPosition, LiveRiskCheck, LiveShadowIntent, LiveSides, MarketInfo, PaperPosition, PriceTick, SammyDecision, SideName, VolGuardTag } from "./types.js";

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function cents(v?: number) { return v == null ? "--" : `${(v * 100).toFixed(1)}c`; }
function usd(v: number) { return `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`; }
/** "22:00" EAT start time of a 5-minute market from its slug. */
function marketEat(slug: string) { const s = Number(slug.split("-").pop()); return Number.isFinite(s) ? new Date(s * 1000 + 3 * 3600e3).toISOString().slice(11, 16) : slug; }
const eatNow = () => new Date(Date.now() + 3 * 3600e3).toISOString();
function positionId(market: string, side: SideName): string { return `${market}:${side}:${Date.now()}`; }
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms))]);
}
function quoteAgeMs(receivedAtMs?: number): number { return receivedAtMs == null ? Infinity : Math.max(0, Date.now() - receivedAtMs); }
/** Reason to skip a live entry when `nowMs` falls inside LIVE_PAUSE_HOURS_EAT, else undefined. */
function livePauseReason(nowMs: number): string | undefined {
  const w = config.livePauseHoursEat;
  if (!w) return undefined;
  const hour = sessionMetadata(new Date(nowMs).toISOString()).entryHourEat;
  const inside = w.startHour < w.endHour ? hour >= w.startHour && hour < w.endHour : hour >= w.startHour || hour < w.endHour;
  const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
  return inside ? `live paused ${hh(w.startHour)}-${hh(w.endHour)} EAT (LIVE_PAUSE_HOURS_EAT)` : undefined;
}

function activeExternalPositions(account: import("./types.js").RealAccountSnapshot, now = Date.now(), ownTokenIds: ReadonlySet<string> = new Set()): number {
  return (account.positions ?? []).filter((p) => {
    // SAMMY's own tokens are tracked by the pilot ledger; a held winner awaiting resolution must not block the next market.
    if (p.asset && ownTokenIds.has(p.asset)) return false;
    if ((p.size ?? 0) <= 0.0001 || (p.currentValue ?? 0) <= 0.01) return false;
    if (p.redeemable) return false;
    if (!p.endDate) return true;
    // A bare calendar date means "ends some time that day": treat it as end of day UTC.
    const end = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(p.endDate) ? `${p.endDate}T23:59:59.999Z` : p.endDate);
    return !Number.isFinite(end) || end > now;
  }).length;
}

// Stops that fire on a single observation; safe to evaluate on every websocket quote.
const INSTANT_STOP_GATES = new Set(["dollar_stop", "emergency_stop"]);
const FAST_STOP_RETRY_MS = 250;
// Operator FLATTEN keeps retrying a sell that did not fill for this long (or until just before the market ends).
const FLATTEN_RETRY_WINDOW_MS = 5_000;
const FLATTEN_RETRY_MS = 200;

/** Lowest acceptable stop-sell price: the triggering bid minus LIVE_STOP_MAX_SLIPPAGE_CENTS. */
function stopSellFloor(triggerBid: number): number {
  return Math.max(0.01, triggerBid - config.liveStopMaxSlippageCents / 100);
}

function exitSignal(
  side: SideName,
  openedAt: string,
  stakeUsd: number,
  stopLossUsd: number,
  value: number | undefined,
  brain: ChartBrain | undefined,
  nowMs = Date.now(),
): { reason?: string; gate?: string; requiredTicks: number } {
  // HOLD_TO_SETTLEMENT: no automatic exit of any kind (stops, chart/TWAP exits, fast stops). Paper and live both
  // ride every position to the official result; only the operator FLATTEN button can still close one early.
  if (config.holdToSettlement) return { requiredTicks: 0 };
  const heldSeconds = Math.max(0, (nowMs - Date.parse(openedAt)) / 1000);
  const inGrace = heldSeconds < config.exitGraceSeconds;
  const emergencyStop = value != null && value <= stakeUsd * config.emergencyStopValueRatio;
  const softStop = value != null && value <= stakeUsd * config.stopPositionValueRatio;
  const dollarStop = stopLossUsd > 0 && value != null && value <= stakeUsd - stopLossUsd;
  const structure = exitStructureScore(side, brain);
  const structureBroken = structure <= config.structureExitScore;
  const twapFlipped = brain?.side !== undefined && brain.side !== "Flat" && brain.side !== side;
  const twapExit = twapFlipped && structure <= config.twapExitMaxStructureScore;

  if (emergencyStop) {
    return { reason: `EMERGENCY stop: position value $${value?.toFixed(2)} <= $${(stakeUsd * config.emergencyStopValueRatio).toFixed(2)}`, gate: "emergency_stop", requiredTicks: 1 };
  }
  if (dollarStop) {
    return { reason: `$${stopLossUsd.toFixed(2)} stop: position value $${value?.toFixed(2)} <= $${(stakeUsd - stopLossUsd).toFixed(2)}`, gate: "dollar_stop", requiredTicks: 1 };
  }
  if (!inGrace && softStop) {
    return { reason: `position value $${value?.toFixed(2)} <= soft stop $${(stakeUsd * config.stopPositionValueRatio).toFixed(2)}`, gate: "hard_stop", requiredTicks: config.hardStopConfirmTicks };
  }
  if (!inGrace && structureBroken) {
    return { reason: `chart structure strongly invalidated (${structure.toFixed(2)})`, gate: "structure_exit", requiredTicks: config.structureExitConfirmTicks };
  }
  if (!inGrace && twapExit) {
    return { reason: `TWAP crossed to ${brain?.side} with adverse structure ${structure.toFixed(2)}`, gate: "twap_exit", requiredTicks: config.twapExitConfirmTicks };
  }
  return { requiredTicks: 0 };
}

/** Lets the market loop sleep until its next tick but wake early on a relevant quote. A wake that arrives
 * while the loop is busy is remembered, so the next wait returns at once. */
class Waker {
  private resolve?: () => void;
  private pending = false;
  wake(): void {
    if (this.resolve) { const r = this.resolve; this.resolve = undefined; r(); } else this.pending = true;
  }
  wait(ms: number): Promise<void> {
    if (this.pending || ms <= 0) { this.pending = false; return Promise.resolve(); }
    return new Promise((done) => {
      const t = setTimeout(() => { this.resolve = undefined; done(); }, ms);
      this.resolve = () => { clearTimeout(t); done(); };
    });
  }
}

export class SammyEngine {
  private settlementModel: SettlementCalibration | undefined = (() => {
    if (!config.settlementResearchModel) return undefined;
    const model: unknown = JSON.parse(fs.readFileSync(config.settlementResearchModel, "utf8"));
    validateSettlementCalibration(model);
    return model;
  })();
  private journal = new Journal();
  private portfolio = new PaperPortfolio();
  /** ETH TWAP samples for the log-only volatility guard; the reference feed itself keeps only ~15 minutes. */
  private twapSamples: PriceTick[] = [];
  private llm = new AsyncLlmAnalyst();
  private liveAccount = new LiveAccountMonitor();
  private livePilot = new LivePilotLedger();
  // Public results channel: reads the live ledger on its own timer; never touches orders.
  private publicChannel = new PublicChannel(() => this.livePilot.allPositions(), config.polymarketWalletAddress || undefined, () => (config.marketWatchEnabled ? this.watch.snapshot : undefined));
  private liveTrader = config.realAccountMode === "live" ? new LiveTrader() : undefined;
  private news = new NewsCalendar();
  private clock = new PolymarketClock();
  private ref = new ReferenceFeed((kind, payload) => {
    this.journal.write(kind, { version: 9, ...payload });
    if (kind === "rtds_watchdog") this.store.count("rtds_watchdog");
  });
  // Warns the owner about dangerous markets/news (dashboard + Telegram). Never trades or blocks by itself.
  private watch = new MarketWatch({
    news: this.news,
    nowMs: () => this.clock.nowMs(),
    paper: () => this.portfolio.positions,
    live: () => this.livePilot.history(),
    liveState: () => this.watchLiveState(),
    publish: (marketWatch) => this.store.patch({ marketWatch }),
    journal: (kind, payload) => this.journal.write(kind, payload),
    log: (reason) => this.store.log({ action: "MARKET_WATCH", reason, gate: "watch" }),
  });
  private stopped = false;
  private currentMarket?: MarketInfo;
  private currentBook?: ClobMarketFeed;
  // One exit attempt at a time per ledger: the loop and the per-quote stop check can both fire.
  private liveExitInFlight = false;
  private paperExitInFlight = false;
  // Account share count refreshed in the background so a fast stop exit needs no network pre-check.
  private liveSharesCache?: { positionId: string; shares: number; atMs: number };
  private liveSharesRefreshing = false;
  // Minimum gap between per-quote stop attempts, so a failing exit is not retried on every websocket message.
  private fastStopRetryAt = { live: 0, paper: 0 };
  // Markets where a paper or live position was already exited; no re-entry there (see noReentryAfterExit).
  private exitedMarkets = new Set<string>();
  /** Markets whose signal was already handled while paper was paused (live tried once; no paper position to block a repeat). */
  private paperPausedMarkets = new Set<string>();
  // Background copies of the slow live pre-checks (see livePrewarmLoop). Times are when the request was sent.
  private liveWarm = { openOrders: undefined as number | undefined, shares: undefined as Map<string, number> | undefined, fetchedAt: 0, attemptAt: 0, inFlight: false };
  // Paper exits per market: an open live position on the same side follows them so LIVE mirrors PAPER.
  private paperExits = new Map<string, { side: SideName; reason: string; gate: string }>();

  constructor(public store: RuntimeStore) {
    this.store.setNowProvider(() => this.clock.nowMs());
    this.store.setLivePilot(this.livePilot.state);
  }

  async start(): Promise<void> {
    console.log("Polymarket SAMMY Trader v0.9.1 — PAPER TWIN + ARMED REAL-MONEY PILOT");
    console.log(`Dashboard: http://${config.dashboardHost}:${config.dashboardPort}`);
    console.log(`Paper stake $${config.stakeUsd.toFixed(2)} | LIVE stake $${config.liveStakeUsd.toFixed(2)} | entry band ${(config.entryMinPrice * 100).toFixed(0)}-${(config.entryMaxPrice * 100).toFixed(0)}c`);
    console.log(`Real account mode: ${config.realAccountMode}${config.polymarketWalletAddress ? ` | ${config.polymarketWalletAddress.slice(0, 6)}…${config.polymarketWalletAddress.slice(-4)}` : ""}`);
    console.log(`Builder code: ${config.polymarketBuilderCode ? `ON (${config.polymarketBuilderCode.slice(0, 6)}…${config.polymarketBuilderCode.slice(-4)}), live orders are attributed to your builder profile` : "off (set POLYMARKET_BUILDER_CODE to attribute live orders)"}`);
    console.log(config.holdToSettlement
      ? "Exits: HOLD TO SETTLEMENT (paper + live). No stops or chart exits; FLATTEN is manual only."
      : `Exits: stops + chart exit (paper stop $${config.paperStopLossUsd}, live stop $${config.liveStopLossUsd})`);
    console.log(`Live entry windows (EAT): ${config.liveWindowsEat.length ? config.liveWindowsEat.map((w) => w.label).join(", ") : "any time"}${config.liveSkipDaysEat.length ? ` | no live trading on ${config.liveSkipDaysEat.map((d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d]).join(", ")}` : ""}`);
    console.log(`Live sides: ${sidesLabel(config.liveSides)}${config.liveSides === "Both" ? "" : " (paper still trades both)"}`);
    console.log(`Volatility guard (LOG ONLY): tags entries when ETH moved > ${config.volGuardMaxMove60mPct}% in the previous 60 minutes`);
    console.log("LIVE always starts DISARMED. The LLM is asynchronous and never blocks emergency exits.\n");

    const timeHealth = await this.clock.sync();
    this.store.patch({ timeSync: timeHealth });
    console.log(`[time] Polymarket CLOB synced | offset ${timeHealth.offsetMs?.toFixed(0) ?? "?"}ms | RTT ${timeHealth.rttMs?.toFixed(0) ?? "?"}ms`);
    if (!timeHealth.healthy) {
      throw new Error(`Polymarket clock synchronization is unhealthy (RTT ${timeHealth.rttMs?.toFixed(0) ?? "n/a"}ms)`);
    }

    await checkGeoblock();

    if (config.realAccountMode === "live") {
      if (!this.liveTrader) throw new Error("Live trader was not initialized");
      await this.liveTrader.connect();
      this.livePilot.setSdk(true, this.liveTrader.maskedWallet);
      // A Polygon RPC hiccup must not kill startup: retry the read-only approvals check a few times.
      let approvals: Awaited<ReturnType<LiveTrader["approvalState"]>> | undefined;
      for (let attempt = 1; !approvals; attempt++) {
        try { approvals = await this.liveTrader.approvalState(); } catch (err) {
          if (attempt >= 4) throw err;
          console.warn(`[live] approvals check failed (${err instanceof Error ? err.message : String(err)}); retrying ${attempt + 1}/4…`);
          await sleep(3_000 * attempt);
        }
      }
      if (!approvals.isFullyApproved) {
        throw new Error(`Trading approvals are incomplete (ERC20 ${approvals.missingErc20}, ERC1155 ${approvals.missingErc1155}). Run npm run live:setup before starting LIVE mode.`);
      }
      const openOrders = await this.liveTrader.openOrderCount();
      if (openOrders > 0) throw new Error(`Live startup blocked: ${openOrders} existing open order(s) found. Cancel/review them before starting SAMMY.`);
      let account = await this.liveAccount.sync();
      for (let attempt = 2; !account.connected && attempt <= 4; attempt++) {
        console.warn(`[live] account sync failed (${account.error ?? "unknown"}); retrying ${attempt}/4…`);
        await sleep(3_000 * (attempt - 1));
        account = await this.liveAccount.sync();
      }
      this.store.setRealAccount(account);
      if (!account.connected) throw new Error(`Live startup account sync failed: ${account.error ?? "unknown"}`);
      if (account.geoblock?.blocked !== false) throw new Error("Live startup geoblock status is not clear");
      this.store.log({ action: "LIVE_READY", reason: `SDK connected to ${this.liveTrader.maskedWallet}; pilot starts DISARMED`, gate: "live_startup" });
    }

    this.ref.connect();
    this.publishPortfolio();
    this.news.start();
    this.watch.start();
    this.store.onLog((row) => this.alertFromLog(row));
    void this.alertWatchLoop();
    if (config.realAccountMode === "live" && config.livePrewarm) void this.livePrewarmLoop();
    void this.logCleanupLoop();
    if (alerts.enabled) console.log(`[alerts] Telegram alerts on as "${alerts.name}"`);
    startTelegramCommands((cmd, arg) => this.telegramCommand(cmd, arg));
    this.publicChannel.start();
    alerts.send(config.realAccountMode === "live"
      ? `▶️ Started. LIVE is DISARMED: send /arm (or press ARM LIVE on the dashboard). Windows ${config.liveWindowsEat.map((w) => w.label).join(", ") || "any time"}.`
      : "▶️ Started (paper only).");
    void this.timeSyncLoop();
    void this.resolutionLoop();
    void this.realAccountLoop();

    while (!this.stopped) {
      try {
        const market = await discoverMarket(Math.floor(this.clock.nowSec()));
        await this.runMarket(market);
        await sleep(400);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[loop]", msg);
        this.store.log({ action: "ERROR", reason: msg, gate: "engine_loop" });
        await sleep(2500);
      }
    }
  }

  async armLive(): Promise<{ ok: boolean; message: string }> {
    try {
      if (config.realAccountMode !== "live" || !config.liveTradingEnabled || !this.liveTrader) throw new Error("LIVE mode is not enabled in .env");
      if (!this.clock.status.healthy) throw new Error("Polymarket clock sync is unhealthy; live arming is blocked");
      const state = this.livePilot.state;
      if (state.killSwitch) throw new Error("Kill switch is active; reset it first");
      if (state.startedPilotTrades >= config.livePilotMaxTrades) throw new Error(`Pilot trade cap reached (${config.livePilotMaxTrades})`);
      if (state.dailyRealizedPnlUsd <= -config.liveMaxDailyLossUsd) throw new Error("Daily live loss cap has been reached");
      if (state.openPosition) throw new Error("A SAMMY live position is already open");
      if (!this.liveTrader.connected) await this.liveTrader.connect();
      const [account, approvals, openOrders] = await Promise.all([
        this.liveAccount.sync(), this.liveTrader.approvalState(), this.liveTrader.openOrderCount(),
      ]);
      this.store.setRealAccount(account);
      if (!account.connected) throw new Error(account.error ?? "real account sync failed");
      if (account.geoblock?.blocked !== false) throw new Error("Geoblock is blocked or unknown");
      if (!approvals.isFullyApproved) throw new Error("Trading approvals are incomplete; run npm run live:setup");
      if (openOrders > 0) throw new Error(`${openOrders} existing real open order(s) found`);
      const externalActive = activeExternalPositions(account, this.clock.nowMs(), this.livePilot.tokenIds());
      if (externalActive > 0) throw new Error(`${externalActive} active real position(s) already exist outside the SAMMY pilot`);
      if ((account.cashBalanceUsd ?? 0) + 1e-9 < this.minLiveStake() + config.liveMinCashBufferUsd) {
        throw new Error(`Real cash $${(account.cashBalanceUsd ?? 0).toFixed(2)} is below stake+buffer $${(this.minLiveStake() + config.liveMinCashBufferUsd).toFixed(2)}`);
      }
      if (config.liveRequireReadinessGate && !this.store.snapshot().liveReadiness.readyForTinyLivePilot) {
        throw new Error("Paper readiness gate has not passed");
      }
      this.livePilot.arm();
      this.publishPortfolio();
      this.store.log({ action: "LIVE_ARM", reason: `operator armed LIVE pilot at $${config.liveStakeUsd.toFixed(2)} per trade${config.liveWindowsEat.some((w) => w.stakeUsd != null) ? ` (${config.liveWindowsEat.filter((w) => w.stakeUsd != null).map((w) => w.label).join(", ")})` : ""}`, gate: "operator" });
      return { ok: true, message: "LIVE pilot armed" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.livePilot.disarm();
      this.publishPortfolio();
      return { ok: false, message };
    }
  }

  getSettings() {
    return currentSettings(this.livePilot.state.startedPilotTrades);
  }

  /** Dashboard settings panel: validate, apply to the running bot, persist to .env, and record the change. */
  updateSettings(input: unknown): { ok: boolean; message: string; changes: string[] } {
    const result = applySettings(input);
    if (result.ok && result.changes.length) {
      this.portfolio.setStakeUsd(config.stakeUsd);
      this.store.patch({ strategy: strategySummary() });
      this.journal.write("settings_change", { version: 9, changes: result.changes });
      this.store.log({ action: "SETTINGS", reason: result.changes.join("; "), gate: "operator" });
      console.log(`[settings] ${result.changes.join(" | ")}`);
      this.publishPortfolio();
    }
    return result;
  }

  /** Dashboard LIVE SIDE toggle: Both / Up / Down. Applied now, saved to .env, recorded in the journal. */
  updateLiveSides(input: unknown): { ok: boolean; message: string; changes: string[] } {
    const result = applyLiveSides(input);
    if (result.ok && result.changes.length) {
      this.store.patch({ strategy: strategySummary() });
      this.journal.write("settings_change", { version: 9, changes: result.changes });
      this.store.log({ action: "SETTINGS", reason: result.changes.join("; "), gate: "operator" });
      console.log(`[settings] ${result.changes.join(" | ")}`);
      this.publishPortfolio();
    }
    return result;
  }

  /** Dashboard "REFRESH NEWS" and Telegram /brief: a fresh AI news brief (Telegram gets it when it lands). */
  refreshWatchBrief(fromTelegram = false): { ok: boolean; message: string } {
    return this.watch.refreshBrief(fromTelegram ? () => alerts.send(this.watch.report("status")) : undefined);
  }

  /** One line about live for market-watch messages: "Live: ARMED · Down only · window 20:30-21:00 OPEN". */
  private watchLiveState(): { armed: boolean; sides: LiveSides; line: string } {
    const lp = this.livePilot.state;
    if (config.realAccountMode !== "live") return { armed: false, sides: config.liveSides, line: "Live: off (paper only)" };
    const win = liveWindowStatus(this.clock.nowMs(), config.liveWindowsEat, config.liveSkipDaysEat);
    const winText = !win.configured ? "any time" : win.open ? `window ${win.current} OPEN`
      : win.skippedDay ? `off today (${win.skippedDay}), next ${win.next}` : `next window ${win.next} (in ${win.minutesToNext} min)`;
    return {
      armed: lp.armed && !lp.killSwitch, sides: config.liveSides,
      line: `Live: ${lp.killSwitch ? "KILLED" : lp.armed ? "ARMED" : "DISARMED"} · ${config.liveSides === "Both" ? "both sides" : `${config.liveSides} only`} · ${winText}`,
    };
  }

  disarmLive(): { ok: boolean; message: string } {
    this.livePilot.disarm();
    this.publishPortfolio();
    this.store.log({ action: "LIVE_DISARM", reason: "operator disarmed new real entries; live exits remain active", gate: "operator" });
    return { ok: true, message: "LIVE pilot disarmed" };
  }

  killLive(): { ok: boolean; message: string } {
    this.livePilot.kill();
    this.publishPortfolio();
    this.store.log({ action: "LIVE_KILL", reason: "operator activated persistent live kill switch; new entries blocked", gate: "operator" });
    return { ok: true, message: "LIVE kill switch active. Existing position remains managed by exit rules; use FLATTEN for an immediate exit attempt." };
  }

  resetLiveKill(): { ok: boolean; message: string } {
    this.livePilot.resetKill();
    this.publishPortfolio();
    this.store.log({ action: "LIVE_KILL_RESET", reason: "operator reset kill switch; live remains DISARMED", gate: "operator" });
    return { ok: true, message: "Kill switch reset; live remains disarmed" };
  }

  async flattenLive(): Promise<{ ok: boolean; message: string }> {
    const p = this.livePilot.openPosition;
    if (!p) return { ok: true, message: "No SAMMY live position is open" };
    if (!this.currentMarket || !this.currentBook || this.currentMarket.slug !== p.market) {
      return { ok: false, message: "Immediate flatten is only available while the position's market is the active market. Use Polymarket manually if exposure must be closed now." };
    }
    if (this.liveExitInFlight) return { ok: false, message: "A sell is already in progress" };
    const bid = this.currentBook.quotes[p.side].bid;
    const result = await this.executeLiveExit(this.currentMarket, p, bid, "operator emergency flatten", "operator_flatten");
    return result
      ? { ok: true, message: "Flatten sold the live position" }
      : { ok: false, message: `Flatten did not sell: ${this.livePilot.state.lastOrderError ?? "unknown"}. Press FLATTEN again or sell on Polymarket.` };
  }

  stop(): void {
    this.stopped = true;
    this.ref.close();
    this.livePilot.disarm();
    this.publicChannel.stop();
    void this.liveTrader?.close();
    this.store.patch({ running: false });
  }

  private publishPortfolio(): void {
    const stats = this.portfolio.stats;
    const account = this.liveAccount.snapshot;
    const tradesReady = stats.trades >= config.liveMinCompletedTrades;
    const pnlReady = !config.liveRequirePositivePnl || this.portfolio.realizedPnlUsd > 0;
    const accountConnected = config.realAccountMode !== "off" && account.connected;
    const geoblockClear = account.geoblock?.blocked === false;
    const ready = tradesReady && pnlReady && accountConnected && geoblockClear;
    const paperToday = this.portfolio.dailyRealizedPnlUsd;
    this.store.patch({
      openPosition: this.portfolio.openPosition,
      recentTrades: this.portfolio.recent(),
      paper: {
        startingBankrollUsd: config.bankrollUsd,
        cashUsd: this.portfolio.cashUsd,
        openValueUsd: this.portfolio.openValueUsd,
        pendingSettlementUsd: this.portfolio.pendingSettlementUsd,
        equityUsd: this.portfolio.equityUsd,
        realizedPnlUsd: this.portfolio.realizedPnlUsd,
        dailyRealizedPnlUsd: paperToday,
        wins: stats.wins, losses: stats.losses, trades: stats.trades,
        maxDrawdownUsd: this.portfolio.maxDrawdownUsd,
        dailyLossRemainingUsd: Math.max(0, config.maxDailyLossUsd + Math.min(0, paperToday)),
      },
      realAccount: account,
      liveReadiness: {
        requiredTrades: config.liveMinCompletedTrades, completedTrades: stats.trades, tradesReady,
        positivePnlRequired: config.liveRequirePositivePnl, realizedPnlUsd: this.portfolio.realizedPnlUsd, pnlReady,
        accountConnected, geoblockClear, readyForTinyLivePilot: ready,
        note: config.liveRequireReadinessGate
          ? (ready ? "Paper readiness gate passed." : "Paper readiness gate is enforced; live arming remains blocked.")
          : (ready ? "Paper readiness checkpoint passed." : "Operator override active for the deliberately small real-money pilot; operational safeguards remain enforced."),
      },
      livePilot: this.livePilot.state,
      sessionPerformance: {
        timeZone: SESSION_ANALYTICS_TIME_ZONE,
        paper: sessionPerformance(this.portfolio.positions),
        live: sessionPerformance(this.livePilot.allPositions()),
      },
    });
  }

  private async runMarket(market: MarketInfo): Promise<void> {
    console.log(`\n[market] ${market.slug}`);
    const book = new ClobMarketFeed(market, () => this.clock.nowMs());
    book.onLagReconnect = (lagMs) => {
      this.store.count("clob_lag_reconnect");
      this.journal.write("clob_lag_reconnect", { version: 9, market: market.slug, lagMs });
      this.store.log({ market: market.slug, action: "FEED_LAG", reason: `order-book feed was ${(lagMs / 1000).toFixed(1)}s behind Polymarket; reconnected for current prices`, gate: "feed_lag" });
    };
    this.currentMarket = market;
    this.currentBook = book;
    if (config.fastStopCheck) book.onQuote = (side) => this.checkInstantStops(market, book, side);
    book.connect();
    let openTick: PriceTick | undefined;
    let rawOpenTick: PriceTick | undefined;
    let referenceInvalid = false;
    let candidateAction: SammyDecision["action"] | undefined;
    let candidateCount = 0;
    let exitCount = 0;
    let exitCandidateKey = "";
    let liveExitCount = 0;
    let liveExitCandidateKey = "";
    let lastDecisionKey = "";
    let entryBlockWarned = false;
    let candidateSince = 0;
    let candidateConfirmMs = 0;
    let lastFullTickAt = 0;
    const waker = new Waker();
    const entryWindowStart = config.earlyLockEnabled ? config.earlyLockMaxSecondsRemaining : config.maxSecondsRemaining;
    if (config.eventDrivenEntry) {
      // Only quotes that could start or complete an entry wake the loop; prices parked at 99c stay quiet.
      book.onPrice = (side) => {
        const rem = market.endSec - this.clock.nowSec();
        if (rem > entryWindowStart || rem < config.minSecondsRemaining || this.portfolio.openPosition?.market === market.slug) return;
        const ask = book.quotes[side].ask;
        if (candidateSince || (ask != null && ask >= config.entryMinPrice - 0.02 && ask <= config.entryMaxPrice + 0.01)) waker.wake();
      };
    }

    this.journal.write("market_start", { version: 9, ...market });
    if (this.settlementModel) this.store.patch({ settlementEntry: undefined });
    this.store.patch({ market, remainingSeconds: market.endSec - this.clock.nowSec(), timeSync: this.clock.status });

    while (!this.stopped) {
      const loopStart = Date.now();
      // Housekeeping (LLM, exits, dashboard, journal, counters) keeps its 1s rhythm; event-driven passes in
      // between only re-evaluate the entry decision.
      const fullTick = loopStart - lastFullTickAt >= 950;
      if (fullTick) lastFullTickAt = loopStart;
      const nowMs = this.clock.nowMs();
      const nowSec = nowMs / 1000;
      const remaining = Math.max(0, market.endSec - nowSec);
      const latestTwap = this.ref.latestTwap;
      const latestRaw = this.ref.latestRawSpot;
      this.recordTwapSample(latestTwap);

      if (!openTick && !referenceInvalid) {
        openTick = this.ref.nearestTwap(market.startSec * 1000, config.referenceToleranceMs);
        if (openTick) {
          this.journal.write("reference_open", { version: 9, market: market.slug, tick: openTick, boundaryOffsetMs: openTick.tsMs - market.startSec * 1000 });
          console.log(`[reference] TWAP open ${openTick.value.toFixed(2)}`);
        } else if (nowSec > market.startSec + config.referenceAcquireDeadlineSeconds) {
          referenceInvalid = true;
          this.store.count("reference_invalid");
          this.journal.write("reference_invalid", { version: 9, market: market.slug });
        }
      }
      if (!rawOpenTick) {
        rawOpenTick = this.ref.nearestRawSpot(market.startSec * 1000, config.rawOpenToleranceMs);
        if (rawOpenTick) this.journal.write("raw_open", { version: 9, market: market.slug, tick: rawOpenTick, boundaryOffsetMs: rawOpenTick.tsMs - market.startSec * 1000 });
      }

      const rawHist = this.ref.history(15 * 60_000, "raw_spot");
      const twapHist = this.ref.history(15 * 60_000, "twap60");
      let brain = openTick ? buildChartBrain(rawHist, latestTwap?.value, openTick.value, remaining, this.llm.opinion) : undefined;
      // The LLM opinion only feeds decisions while an entry is possible or a position is open, and it is
      // ignored once older than LLM_MAX_AGE_SECONDS, so calls outside that window are paid for but never used.
      const entryWindowOpensAt = config.earlyLockEnabled ? config.earlyLockMaxSecondsRemaining : config.maxSecondsRemaining;
      const llmUseful = (remaining <= entryWindowOpensAt + config.llmMaxAgeSeconds && remaining >= config.minSecondsRemaining)
        || this.portfolio.openPosition?.market === market.slug
        || this.livePilot.openPosition?.market === market.slug;
      if (brain) {
        if (llmUseful && fullTick) this.llm.maybeAnalyze(market, remaining, brain, book.quotes);
        brain = buildChartBrain(rawHist, latestTwap?.value, openTick?.value, remaining, this.llm.opinion);
      }

      const timeHealthy = this.clock.status.healthy;
      const feedsReady = Boolean(timeHealthy && !referenceInvalid && openTick && rawOpenTick && this.ref.hasFreshTwap && this.ref.hasFreshRawSpot && book.isConnected && !book.isLagging);
      let decision = decideSammy(brain, book.quotes, remaining, feedsReady);
      if (this.store.snapshot().paused) decision = { action: "WAIT", reason: "operator paused new entries", gate: "paused" };
      else if (config.noReentryAfterExit && decision.action.startsWith("PAPER_BUY") && this.exitedMarkets.has(market.slug)) {
        decision = { ...decision, action: "WAIT", reason: `${decision.side} setup ignored: already exited a position in this market`, gate: "reentry_lock" };
      } else if (config.paperPaused && decision.action.startsWith("PAPER_BUY") && this.paperPausedMarkets.has(market.slug)) {
        decision = { ...decision, action: "WAIT", reason: `${decision.side} setup already handled in this market (paper paused)`, gate: "paper_paused" };
      }

      // Real position management is independent from paper state and remains active even when PAUSED/DISARMED/KILLED.
      const liveOpen = this.livePilot.openPosition;
      if (fullTick && liveOpen && liveOpen.market === market.slug) {
        this.refreshLiveSharesCache(liveOpen);
        const liveBid = book.quotes[liveOpen.side].bid;
        this.livePilot.updateMark(liveBid);
        const marked = this.livePilot.openPosition;
        const ownSig = exitSignal(liveOpen.side, liveOpen.openedAt, liveOpen.requestedStakeUsd, this.liveStopFor(liveOpen.requestedStakeUsd), marked?.currentValueUsd, brain, nowMs);
        // Paper already exited this side: follow it (retried every tick until the live sell matches).
        const mirror = this.paperExits.get(market.slug);
        const sig = !config.holdToSettlement && !ownSig.reason && mirror?.side === liveOpen.side
          ? { reason: `mirror paper exit: ${mirror.reason}`, gate: mirror.gate, requiredTicks: 1 }
          : ownSig;
        if (sig.reason && sig.gate && remaining >= config.minExitSecondsRemaining) {
          if (liveExitCandidateKey === sig.gate) liveExitCount += 1;
          else { liveExitCandidateKey = sig.gate; liveExitCount = 1; }
          if (liveExitCount >= sig.requiredTicks) {
            await this.executeLiveExit(market, liveOpen, liveBid, sig.reason, sig.gate);
            liveExitCount = 0; liveExitCandidateKey = "";
          }
        } else { liveExitCount = 0; liveExitCandidateKey = ""; }
      }

      const openPosition = this.portfolio.openPosition;
      if (openPosition && openPosition.market === market.slug) {
        if (!fullTick) { /* exits keep their 1s confirmation rhythm */ } else {
        const bid = book.quotes[openPosition.side].bid;
        this.portfolio.markToMarket(bid);
        const sig = exitSignal(openPosition.side, openPosition.openedAt, openPosition.stakeUsd, config.paperStopLossUsd, this.portfolio.openPosition?.currentValueUsd, brain, nowMs);
        if (sig.reason && sig.gate && remaining >= config.minExitSecondsRemaining) {
          if (exitCandidateKey === sig.gate) exitCount += 1;
          else { exitCandidateKey = sig.gate; exitCount = 1; }
          if (exitCount >= sig.requiredTicks) {
            await this.executePaperExit(market, openPosition, bid, sig.reason, sig.gate, remaining);
            exitCount = 0; exitCandidateKey = "";
          }
        } else { exitCount = 0; exitCandidateKey = ""; }
        }
      } else if (!openPosition && decision.action.startsWith("PAPER_BUY") && this.portfolio.canEnter()) {
        const requiredConfirmTicks = decision.gate === "early_lock_candidate" ? config.earlyLockConfirmTicks : config.confirmTicks;
        if (candidateAction === decision.action) candidateCount += 1;
        else { candidateAction = decision.action; candidateCount = 1; candidateSince = Date.now(); candidateConfirmMs = (requiredConfirmTicks - 1) * 1000; }
        // Event-driven: the setup must hold for the same (ticks - 1) seconds as before, counted from first sight.
        const heldMs = Date.now() - candidateSince;
        const confirmed = config.eventDrivenEntry ? heldMs >= candidateConfirmMs - 50 : candidateCount >= requiredConfirmTicks;
        if (!confirmed) {
          const label = decision.gate === "early_lock_candidate" ? "EARLY LOCK" : "late";
          const progress = config.eventDrivenEntry ? `${(heldMs / 1000).toFixed(1)}s/${(candidateConfirmMs / 1000).toFixed(1)}s` : `${candidateCount}/${requiredConfirmTicks}`;
          decision = { ...decision, action: "WAIT", confirmations: candidateCount, reason: `confirming ${label} ${decision.side} setup ${progress}`, gate: decision.gate === "early_lock_candidate" ? "early_lock_confirmation" : "confirmation" };
        } else {
          const side = decision.side!;
          const signalAt = Date.now();
          // Live runs its own full preflight at its own stake, in parallel with the paper check. Waiting for paper
          // first cost ~0.5s, and a paper depth reject at the larger paper stake used to stop live from trying at all.
          const liveAttemptAt = new Date().toISOString();
          const livePositionBefore = this.livePilot.openPosition?.id;
          const liveTask = config.realAccountMode === "live"
            ? this.tryLiveBuy(market, side, remaining, decision, book, signalAt).catch((err) => console.error("[live] entry attempt failed", err))
            : undefined;
          if (config.paperPaused) {
            // PAUSE PAPER: live still acts on the confirmed signal; no paper position is opened.
            this.paperPausedMarkets.add(market.slug);
            if (liveTask) await liveTask;
            const liveNow = this.livePilot.openPosition;
            const liveEntered = Boolean(liveNow && liveNow.market === market.slug && liveNow.id !== livePositionBefore);
            this.store.log({ market: market.slug, remaining, side, ask: decision.ask, action: liveEntered ? "LIVE_ONLY_ENTRY" : "PAPER_PAUSED", reason: `paper paused by operator; ${liveEntered ? `live entered at $${liveNow?.requestedStakeUsd ?? config.liveStakeUsd}` : liveTask ? "live entry not placed" : "live not enabled"}`, gate: "paper_paused" });
            if (liveEntered) this.publishPortfolio();
          } else {
          const exec = await simulateTakerBuy(market, side, config.stakeUsd, decision.ask);
          let settlementEntry: SettlementEntryAssessment | undefined;
          if (exec.executable) {
            const gate = researchEntryGate(exec.effectivePricePerNetShare, config.researchMinEffectiveEntryPrice);
            if (!gate.allowed) { exec.executable = false; exec.reason = gate.reason; exec.rejectCategory = "entry_price"; }
          }
          if (exec.executable) {
            if (this.settlementModel) {
              // Recompute after the REST request. Never substitute Binance spot or reuse a pre-request forecast.
              const assessmentAt = this.clock.nowMs();
              const twap = this.ref.latestTwap;
              const projection = openTick ? projectSettlement({
                chainlinkTicks: this.ref.history(5 * 60_000, "chainlink_spot").filter(t => t.tsMs <= assessmentAt),
                strike: openTick.value, endMs: market.endSec * 1000, nowMs: assessmentAt, latestTwap: twap,
              }) : undefined;
              settlementEntry = assessmentAt < Date.parse(this.settlementModel.trainedBefore)
                ? { allowed: false, reason: "calibration contains outcomes not yet available at decision time" }
                : assessSettlementEntry({ side, effectivePrice: exec.effectivePricePerNetShare,
                  projection, latestTwap: twap, nowMs: assessmentAt, endMs: market.endSec * 1000, model: this.settlementModel });
              this.store.patch({ settlementEntry });
              this.journal.write("settlement_entry_assessment", { market: market.slug, side, atMs: assessmentAt,
                assessment: settlementEntry, projection, latestTwap: twap, execution: exec,
                modelVersion: this.settlementModel.version, calibrationInput: this.settlementModel.inputSha256 });
              if (!settlementEntry.allowed) {
                exec.executable = false; exec.reason = settlementEntry.reason; exec.rejectCategory = "entry_price";
              }
            }
          }
          if (exec.executable) {
            const position: PaperPosition = {
              id: positionId(market.slug, side), market: market.slug, conditionId: market.conditionId,
              side, openedAt: new Date(this.clock.nowMs()).toISOString(), remainingAtEntry: remaining,
              stakeUsd: exec.principalUsd, shares: exec.netShares,
              entryAveragePrice: exec.averageFillPrice, entryEffectivePrice: exec.effectivePricePerNetShare,
              entryFeeUsd: exec.feeUsdEquivalent, entryScore: decision.score ?? 0, safetyRatio: brain?.safetyRatio,
              entryMode: decision.gate === "early_lock_candidate" ? "early_lock" : "normal_late",
              chartBrain: structuredClone(brain!), llmOpinion: this.llm.opinion, status: "OPEN", currentBid: book.quotes[side].bid,
              volGuard: this.volGuardTag(),
              newsBlackout: this.news.check(this.clock.nowMs()).reason,
              watchLevel: this.watch.level,
              ...(settlementEntry ? { settlementEntry } : {}),
            };
            this.portfolio.enter(position);
            this.journal.write("paper_entry", { version: 9, ...position, execution: exec });
            this.logVolGuard(market.slug, remaining, side, "paper", position.volGuard!);
            if (config.realAccountMode === "shadow") {
              this.recordLiveShadowIntent({
                id: `shadow-buy-${position.id}`, createdAt: new Date().toISOString(), market: market.slug, conditionId: market.conditionId,
                side, action: "WOULD_BUY", tokenId: side === "Up" ? market.upTokenId : market.downTokenId,
                requestedUsd: config.stakeUsd, expectedPrice: exec.averageFillPrice, expectedEffectivePrice: exec.effectivePricePerNetShare,
                remainingSeconds: remaining, reason: `${decision.reason}; score ${(decision.score ?? 0).toFixed(2)}`, status: "SHADOW_ONLY",
              });
            }
            this.store.log({ market: market.slug, remaining, side, ask: exec.averageFillPrice, action: `BUY_${side.toUpperCase()}`, reason: `${decision.reason}; score ${(decision.score ?? 0).toFixed(2)}; safety ${brain?.safetyRatio?.toFixed(2) ?? "n/a"}x`, gate: "paper_entry" });
            console.log(`>>> PAPER BUY ${side} | avg ${cents(exec.averageFillPrice)} | effective ${cents(exec.effectivePricePerNetShare)} | ${exec.netShares.toFixed(3)} shares <<<`);
            if (liveTask) {
              await liveTask;
              const lp = this.livePilot.state;
              if (lp.openPosition?.market !== market.slug) {
                const orderError = lp.lastOrderError && lp.lastOrderAt && lp.lastOrderAt >= liveAttemptAt ? lp.lastOrderError : undefined;
                const riskBlock = lp.lastRiskCheck && !lp.lastRiskCheck.ok && lp.lastRiskCheck.checkedAt >= liveAttemptAt ? lp.lastRiskCheck.reasons.join("; ") : undefined;
                this.portfolio.setLiveSkipReason(position.id, orderError ?? riskBlock ?? "live entry not placed");
              }
            }
            this.publishPortfolio();
          } else {
            this.store.count(`entry_reject_${exec.rejectCategory ?? "unknown"}`);
            this.store.log({ market: market.slug, remaining, side, ask: decision.ask, action: "ENTRY_REJECT", reason: exec.reason ?? "execution validation rejected", gate: exec.rejectCategory });
            if (liveTask) await liveTask;
            const liveNow = this.livePilot.openPosition;
            const liveEntered = Boolean(liveNow && liveNow.market === market.slug && liveNow.id !== livePositionBefore);
            this.journal.write("paper_entry_reject", { version: 9, market: market.slug, side, ask: decision.ask, remaining, score: decision.score, category: exec.rejectCategory, reason: exec.reason, liveEntered });
            if (liveEntered) {
              this.store.count("live_only_entry");
              this.store.log({ market: market.slug, remaining, side, action: "LIVE_ONLY_ENTRY", reason: `paper rejected at $${config.stakeUsd} (${exec.reason ?? exec.rejectCategory}); live entered at its own $${liveNow?.requestedStakeUsd ?? config.liveStakeUsd} stake`, gate: "live_order" });
              this.publishPortfolio();
            }
          }
          }
          candidateAction = undefined;
          candidateCount = 0;
          candidateSince = 0;
        }
      } else {
        // Surface blocked setups instead of dropping them silently (live entries ride on paper entries).
        const blockedReason = !openPosition && decision.action.startsWith("PAPER_BUY") ? this.portfolio.entryBlockReason() : undefined;
        if (blockedReason) {
          if (!entryBlockWarned) console.warn(`[paper] ${decision.side} setup blocked: ${blockedReason}`);
          entryBlockWarned = true;
          decision = { ...decision, action: "WAIT", reason: `${decision.side} setup blocked: ${blockedReason}`, gate: "paper_risk" };
        }
        // Event-driven passes between the 1s checks ignore a brief dip, as the old 2-tick rule never saw it;
        // a 1s check (or the confirmation moment itself) that misses the setup still resets it.
        const confirmDue = candidateSince > 0 && Date.now() >= candidateSince + candidateConfirmMs - 50;
        if (config.eventDrivenEntry && !fullTick && !confirmDue && candidateCount > 0 && decision.gate !== "paused") {
          this.store.count("confirmation_dip_ignored");
        } else {
          if (decision.action !== candidateAction && candidateCount > 0) this.store.count("confirmation_reset");
          candidateAction = undefined;
          candidateCount = 0;
          candidateSince = 0;
        }
      }

      const decisionKey = `${decision.action}:${decision.gate}:${decision.side ?? ""}:${Math.round(remaining)}`;
      if (decisionKey !== lastDecisionKey && (decision.action !== "WAIT" || ["confirmation", "price_band", "indecision", "strike_safety", "chart_score", "twap_side", "paper_risk", "reentry_lock"].includes(decision.gate))) {
        this.store.log({ market: market.slug, remaining, side: decision.side, ask: decision.ask, action: decision.action, reason: decision.reason, gate: decision.gate });
        lastDecisionKey = decisionKey;
      }
      if (decision.gate && fullTick) this.store.count(decision.gate);

      if (fullTick) {
      this.publishPortfolio();
      const diag = this.ref.diagnostics;
      this.store.patch({
        market, remainingSeconds: remaining, openTwap: openTick?.value, currentTwap: latestTwap?.value,
        currentRaw: latestRaw?.value, rawOpen: rawOpenTick?.value, quotes: structuredClone(book.quotes),
        chartBrain: brain, llmOpinion: this.llm.opinion, decision,
        timeSync: this.clock.status,
        feedHealth: {
          clobConnected: book.isConnected, clobLagMs: book.streamLagMs, twapFresh: this.ref.hasFreshTwap, rawFresh: this.ref.hasFreshRawSpot,
          twapAgeMs: diag.twapAgeMs, rawAgeMs: diag.rawSpotAgeMs, watchdogTrips: diag.watchdogTripCount,
        },
        openPosition: this.portfolio.openPosition, recentTrades: this.portfolio.recent(),
        // Chart: this market only (start to now), so the price to beat line matches the prices drawn.
        rawSeries: rawHist.filter((x) => x.tsMs >= market.startSec * 1000).slice(-420).map((x) => ({ tsMs: x.tsMs, value: x.value })),
        twapSeries: twapHist.filter((x) => x.tsMs >= market.startSec * 1000).slice(-420).map((x) => ({ tsMs: x.tsMs, value: x.value })),
        candles15s: brain?.candles15s ?? [], livePilot: this.livePilot.state,
      });

      // Observation only: logged so it can be validated against outcomes before any gate uses it.
      const settlement = openTick ? projectSettlement({
        chainlinkTicks: this.ref.history(5 * 60_000, "chainlink_spot"),
        strike: openTick.value, endMs: market.endSec * 1000, nowMs, latestTwap,
      }) : undefined;
      this.journal.write("sammy_tick", {
        version: 9, market: market.slug, remaining, openTick, rawOpenTick, latestTwap, latestRaw, settlement,
        quotes: book.quotes, brain, llmOpinion: this.llm.opinion, decision,
        openPosition: this.portfolio.openPosition, livePosition: this.livePilot.openPosition,
      });
      }

      if (nowSec >= market.endSec + 2) {
        const p = this.portfolio.openPosition;
        if (p && p.market === market.slug) {
          this.portfolio.pendingAtExpiry(p.id);
          this.journal.write("paper_pending_resolution", { version: 9, market: market.slug, positionId: p.id, side: p.side });
        }
        const lp = this.livePilot.openPosition;
        if (lp && lp.market === market.slug) {
          this.livePilot.markPending(lp.id);
          this.journal.write("live_pending_resolution", { version: 9, market: market.slug, positionId: lp.id, side: lp.side });
        }
        const endTick = this.ref.nearestTwap(market.endSec * 1000, config.referenceToleranceMs);
        const proxyOutcome: SideName | undefined = openTick && endTick ? (endTick.value >= openTick.value ? "Up" : "Down") : undefined;
        this.journal.write("market_summary", { version: 9, market: market.slug, conditionId: market.conditionId, validReference: Boolean(openTick && endTick && !referenceInvalid), openTick, endTick, proxyOutcome, note: "Official outcome is reconciled asynchronously." });
        this.publishPortfolio();
        book.close();
        if (this.currentBook === book) this.currentBook = undefined;
        this.exitedMarkets.delete(market.slug);
        this.paperExits.delete(market.slug);
        return;
      }

      if (config.eventDrivenEntry) {
        const gap = 200 - (Date.now() - loopStart); // at most ~5 passes per second
        if (gap > 0) await sleep(gap);
        const untilFull = 1000 - (Date.now() - lastFullTickAt);
        const untilConfirm = candidateSince ? candidateSince + candidateConfirmMs - Date.now() : Infinity;
        await waker.wait(Math.min(untilFull, untilConfirm));
      } else {
        await sleep(Math.max(50, 1000 - (Date.now() - loopStart)));
      }
    }
  }

  private recordTwapSample(tick: PriceTick | undefined): void {
    if (!tick || tick.tsMs <= (this.twapSamples.at(-1)?.tsMs ?? 0)) return;
    this.twapSamples.push(tick);
    const cutoff = tick.tsMs - 65 * 60_000;
    const keepFrom = this.twapSamples.findIndex((x) => x.tsMs >= cutoff);
    if (keepFrom > 0) this.twapSamples.splice(0, keepFrom);
  }

  /** LOG ONLY: ETH TWAP move over the previous 60 minutes and whether VOL_GUARD_MAX_MOVE_60M_PCT would skip. */
  private volGuardTag(): VolGuardTag {
    const maxPct = config.volGuardMaxMove60mPct;
    const s = this.twapSamples, last = s.at(-1);
    if (!last) return { maxPct };
    const from = last.tsMs - 60 * 60_000;
    const i = s.findIndex((x) => x.tsMs >= from);
    // Needs history reaching the window start and no gap over 2 minutes (e.g. right after a restart).
    if (i < 0 || s[i].tsMs - from > 120_000) return { maxPct };
    for (let k = i + 1; k < s.length; k++) if (s[k].tsMs - s[k - 1].tsMs > 120_000) return { maxPct };
    const move60mUsd = Math.abs(last.value - s[i].value);
    const move60mPct = (move60mUsd / last.value) * 100;
    return { move60mUsd, move60mPct, maxPct, wouldSkip: move60mPct > maxPct };
  }

  private logVolGuard(slug: string, remaining: number, side: SideName, ledger: string, tag: VolGuardTag): void {
    if (!tag.wouldSkip) return;
    this.store.count(`vol_guard_would_skip_${ledger}`);
    this.store.log({ market: slug, remaining, side, action: "VOL_GUARD", reason: `log only: ETH moved ${tag.move60mPct!.toFixed(2)}% ($${tag.move60mUsd!.toFixed(2)}) in 60m > ${tag.maxPct}%; the guard would have skipped this ${ledger} entry`, gate: "vol_guard" });
  }

  /** Live stake for an entry now: the open window's own stake ("@5") or LIVE_STAKE_USD. */
  private liveStakeAt(nowMs: number): number {
    return liveWindowStatus(nowMs, config.liveWindowsEat, config.liveSkipDaysEat).stakeUsd ?? config.liveStakeUsd;
  }

  /** Smallest stake any live window can use (arming and "cash too low" need only this much). */
  private minLiveStake(): number {
    return Math.min(config.liveStakeUsd, ...config.liveWindowsEat.map((w) => w.stakeUsd ?? config.liveStakeUsd));
  }

  /** The live dollar stop scales with the position's own stake (a $5 window trade gets 60% of $5, not of $25). */
  private liveStopFor(stakeUsd: number): number {
    return config.liveStopLossUsd > 0 ? config.liveStopLossUsd * Math.min(1, stakeUsd / config.liveStakeUsd) : 0;
  }

  private async tryLiveBuy(market: MarketInfo, side: SideName, remaining: number, decision: SammyDecision, book: ClobMarketFeed, signalAt = Date.now()): Promise<void> {
    if (!this.liveTrader) return;
    // The open window's own stake ("23:00-07:00@5"), else LIVE_STAKE_USD; fixed for this whole attempt.
    const stakeUsd = this.liveStakeAt(this.clock.nowMs());
    const state = this.livePilot.state;
    const reasons: string[] = [];
    if (config.liveSides !== "Both" && side !== config.liveSides) reasons.push(`live is ${config.liveSides}-only; ${side} stays paper (LIVE SIDE)`);
    if (!state.armed) reasons.push("live pilot is DISARMED");
    if (state.killSwitch) reasons.push("kill switch active");
    if (state.startedPilotTrades >= config.livePilotMaxTrades) reasons.push(`pilot cap ${config.livePilotMaxTrades} reached`);
    if (state.dailyRealizedPnlUsd <= -config.liveMaxDailyLossUsd) reasons.push("daily live loss cap reached");
    if (state.openPosition) reasons.push("SAMMY already has a live open position");
    if (!this.clock.status.healthy) reasons.push("Polymarket clock sync unhealthy");
    const pause = livePauseReason(this.clock.nowMs());
    if (pause) reasons.push(pause);
    const news = this.news.check(this.clock.nowMs());
    if (news.blocked) reasons.push(news.reason!);
    const window = liveWindowStatus(this.clock.nowMs(), config.liveWindowsEat, config.liveSkipDaysEat);
    if (!window.open) reasons.push(window.skippedDay
      ? `live off on ${window.skippedDay} (LIVE_SKIP_DAYS_EAT; next ${window.next} EAT)`
      : `outside live windows (next ${window.next} EAT, in ${window.minutesToNext} min)`);
    if (!this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot || !book.isConnected) reasons.push("live feeds not fresh/connected");
    if (book.isLagging) reasons.push(`order-book feed ${((book.streamLagMs ?? 0) / 1000).toFixed(1)}s behind Polymarket`);
    if (quoteAgeMs(book.quotes[side].receivedAtMs) > config.maxWsQuoteAgeMs) reasons.push(`WS quote stale (${quoteAgeMs(book.quotes[side].receivedAtMs).toFixed(0)}ms)`);
    if (config.liveRequireReadinessGate && !this.store.snapshot().liveReadiness.readyForTinyLivePilot) reasons.push("paper readiness gate not passed");

    if (reasons.length) {
      this.setLiveRisk(false, reasons);
      this.store.count("live_risk_block");
      return;
    }

    const tokenId = side === "Up" ? market.upTokenId : market.downTokenId;
    // Live may pay a little above the paper band when the ask ticks up between signal and order.
    const liveMaxPrice = Math.min(0.99, config.entryMaxPrice + config.liveMaxPriceToleranceCents / 100);
    const liveBand = { min: config.entryMinPrice, max: liveMaxPrice };
    // An ask that dropped since the signal means the price is collapsing under us, not a discount.
    const maxEntryDrop = config.liveMaxEntryDropCents / 100;
    const entryDropReason = (ask: number | undefined, source: string): string | undefined => {
      if (decision.ask == null || ask == null || decision.ask - ask <= maxEntryDrop + 1e-9) return undefined;
      return `${source} ask fell ${((decision.ask - ask) * 100).toFixed(1)}c since the signal (${cents(decision.ask)} -> ${cents(ask)}); price moving against ${side}`;
    };
    try {
      const accountCached = (this.liveAccount.snapshot.syncAgeMs ?? Infinity) < Math.max(2_000, config.realAccountPollSeconds * 1000);
      const accountPromise = accountCached ? Promise.resolve(this.liveAccount.snapshot) : this.liveAccount.sync();
      const warm = this.liveWarm;
      const warmOk = config.livePrewarm && warm.fetchedAt > this.liveTrader.lastOrderSentAt && Date.now() - warm.fetchedAt <= config.livePrewarmMaxAgeMs;
      const ordersCached = warmOk && warm.openOrders != null;
      const sharesCached = warmOk && warm.shares != null;
      const preflightStartedAt = Date.now();
      const [account, exec, sdkPrice, openOrders, existingShares] = await withTimeout(Promise.all([
        accountPromise,
        simulateTakerBuy(market, side, stakeUsd, undefined, liveBand),
        this.liveTrader.estimateBuyPrice(tokenId, stakeUsd),
        ordersCached ? Promise.resolve(warm.openOrders!) : this.liveTrader.openOrderCount(),
        sharesCached ? Promise.resolve(warm.shares!.get(tokenId) ?? 0) : this.liveTrader.positionShares(tokenId),
      ]), config.executionTimeoutMs, "live preflight");
      const preflightMs = Date.now() - preflightStartedAt;
      const preflightCached = { account: accountCached, orders: ordersCached, shares: sharesCached };
      this.store.setRealAccount(account);
      if (!account.connected) reasons.push(`account sync failed: ${account.error ?? "unknown"}`);
      if (account.geoblock?.blocked !== false) reasons.push("geoblock is blocked or unknown");
      if ((account.cashBalanceUsd ?? 0) + 1e-9 < stakeUsd + config.liveMinCashBufferUsd) reasons.push(`cash $${(account.cashBalanceUsd ?? 0).toFixed(2)} < stake+buffer $${(stakeUsd + config.liveMinCashBufferUsd).toFixed(2)}`);
      if (openOrders > 0) reasons.push(`${openOrders} real open order(s) already exist`);
      const externalActive = activeExternalPositions(account, this.clock.nowMs(), this.livePilot.tokenIds());
      if (externalActive > 0) reasons.push(`${externalActive} active real position(s) already exist outside the SAMMY pilot`);
      if (existingShares > 0.0001) reasons.push(`account already holds ${existingShares.toFixed(4)} shares of target token`);
      if (!exec.executable) reasons.push(`live depth validation: ${exec.reason ?? "rejected"}`);
      const slippage = config.liveMaxSlippageCents / 100;
      if (exec.executable && Math.abs(sdkPrice - exec.highestAskUsed) > slippage + 1e-9) reasons.push(`SDK/REST worst-fill disagreement ${(Math.abs(sdkPrice - exec.highestAskUsed) * 100).toFixed(1)}c > ${config.liveMaxSlippageCents.toFixed(1)}c`);
      if (sdkPrice > liveMaxPrice + 1e-9) reasons.push(`SDK FOK estimate ${(sdkPrice * 100).toFixed(1)}c > live max ${(liveMaxPrice * 100).toFixed(0)}c`);
      const preflightDrop = entryDropReason(exec.executable ? exec.topAsk : undefined, "REST");
      if (preflightDrop) reasons.push(preflightDrop);

      if (reasons.length || !exec.executable) {
        this.setLiveRisk(false, reasons.length ? reasons : ["live execution preflight rejected"]);
        this.store.log({ market: market.slug, remaining, side, action: "LIVE_BLOCK", reason: reasons.join("; "), gate: "live_firewall" });
        return;
      }

      const remainingNow = market.endSec - this.clock.nowSec();
      if (remainingNow < config.minSecondsRemaining) {
        this.setLiveRisk(false, [`live preflight finished too late: ${remainingNow.toFixed(1)}s remaining`]);
        return;
      }
      if (!this.clock.status.healthy) {
        this.setLiveRisk(false, ["Polymarket clock sync became unhealthy during live preflight"]);
        return;
      }
      if (quoteAgeMs(book.quotes[side].receivedAtMs) > config.maxWsQuoteAgeMs || book.isLagging || !this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot) {
        this.setLiveRisk(false, ["market data became stale during live preflight"]);
        return;
      }
      const wsDrop = entryDropReason(book.quotes[side].ask, "WS");
      if (wsDrop) {
        this.setLiveRisk(false, [wsDrop]);
        this.store.count("live_entry_drop_block");
        this.store.log({ market: market.slug, remaining, side, action: "LIVE_BLOCK", reason: wsDrop, gate: "live_entry_drop" });
        return;
      }
      const maxPrice = Math.min(liveMaxPrice, Math.max(exec.highestAskUsed, sdkPrice) + slippage);
      this.setLiveRisk(true, [`fresh depth OK`, `cash OK`, `geo clear`, `no open order/position`, `maxPrice ${(maxPrice * 100).toFixed(1)}c`]);

      let liveExec = exec;
      const orderSentAt = Date.now();
      let result = await this.liveTrader.placeBuy(tokenId, stakeUsd, maxPrice);
      const orderMs = Date.now() - orderSentAt;
      const retryStartedAt = Date.now();
      let retryAttempts = 0;

      while (
        !result.ok &&
        result.code === "fok_not_filled" &&
        retryAttempts < config.liveFokRetryCount
      ) {
        const elapsed = Date.now() - retryStartedAt;
        if (elapsed + config.liveFokRetryDelayMs > config.liveFokRetryMaxTotalMs) break;

        await sleep(config.liveFokRetryDelayMs);
        retryAttempts += 1;

        const retryState = this.livePilot.state;
        const retryRemaining = market.endSec - this.clock.nowSec();
        const retryReasons: string[] = [];

        if (!retryState.armed) retryReasons.push("live pilot became DISARMED");
        if (!this.clock.status.healthy) retryReasons.push("Polymarket clock sync became unhealthy");
        if (retryState.killSwitch) retryReasons.push("kill switch became active");
        if (retryState.openPosition) retryReasons.push("a SAMMY live position appeared");
        if (retryRemaining < config.minSecondsRemaining) retryReasons.push(`only ${retryRemaining.toFixed(1)}s remain`);
        if (!this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot || !book.isConnected || book.isLagging) retryReasons.push("live feeds became stale/disconnected");

        if (retryReasons.length) {
          this.setLiveRisk(false, retryReasons);
          this.store.log({ market: market.slug, remaining: retryRemaining, side, action: "LIVE_FOK_RETRY_ABORT", reason: retryReasons.join("; "), gate: "live_order" });
          return;
        }

        const [retryExec, retrySdkPrice, retryOpenOrders, retryExistingShares] = await withTimeout(Promise.all([
          simulateTakerBuy(market, side, stakeUsd, undefined, liveBand),
          this.liveTrader.estimateBuyPrice(tokenId, stakeUsd),
          this.liveTrader.openOrderCount(),
          this.liveTrader.positionShares(tokenId),
        ]), config.executionTimeoutMs, `live FOK retry ${retryAttempts}`);

        liveExec = retryExec;

        if (retryOpenOrders > 0) retryReasons.push(`${retryOpenOrders} real open order(s) appeared`);
        if (retryExistingShares > 0.0001) retryReasons.push(`account already holds ${retryExistingShares.toFixed(4)} shares of target token`);
        if (!retryExec.executable) retryReasons.push(`fresh depth rejected: ${retryExec.reason ?? "not executable"}`);

        if (
          retryExec.executable &&
          Math.abs(retrySdkPrice - retryExec.highestAskUsed) > slippage + 1e-9
        ) {
          retryReasons.push(`SDK/REST worst-fill disagreement ${(Math.abs(retrySdkPrice - retryExec.highestAskUsed) * 100).toFixed(1)}c > ${config.liveMaxSlippageCents.toFixed(1)}c`);
        }
        if (retrySdkPrice > liveMaxPrice + 1e-9) {
          retryReasons.push(`SDK FOK estimate ${(retrySdkPrice * 100).toFixed(1)}c > live max ${(liveMaxPrice * 100).toFixed(0)}c`);
        }
        const retryDrop = entryDropReason(book.quotes[side].ask, "WS") ?? entryDropReason(retryExec.executable ? retryExec.topAsk : undefined, "REST");
        if (retryDrop) retryReasons.push(retryDrop);

        if (retryReasons.length || !retryExec.executable) {
          this.setLiveRisk(false, retryReasons.length ? retryReasons : ["live FOK retry preflight rejected"]);
          this.store.log({ market: market.slug, remaining: retryRemaining, side, action: "LIVE_FOK_RETRY_ABORT", reason: retryReasons.join("; "), gate: "live_order" });
          return;
        }

        if (Date.now() - retryStartedAt > config.liveFokRetryMaxTotalMs) break;

        const retryMaxPrice = Math.min(
          liveMaxPrice,
          Math.max(retryExec.highestAskUsed, retrySdkPrice) + slippage,
        );

        this.setLiveRisk(true, [
          `FOK retry ${retryAttempts}/${config.liveFokRetryCount}`,
          "fresh depth OK",
          `retry maxPrice ${(retryMaxPrice * 100).toFixed(1)}c`,
        ]);
        this.store.count("live_fok_retry");
        this.store.log({
          market: market.slug,
          remaining: retryRemaining,
          side,
          ask: retryMaxPrice,
          action: "LIVE_FOK_RETRY",
          reason: `explicit FOK not-filled; refreshed book and retrying ${retryAttempts}/${config.liveFokRetryCount}`,
          gate: "live_order",
        });
        console.log(`[live] FOK retry ${retryAttempts}/${config.liveFokRetryCount} ${side} @ max ${(retryMaxPrice * 100).toFixed(1)}c`);

        result = await this.liveTrader.placeBuy(tokenId, stakeUsd, retryMaxPrice);
      }

      if (!result.ok) {
        const msg = result.code === "fok_not_filled"
          ? `FOK not filled after initial attempt + ${retryAttempts} retr${retryAttempts === 1 ? "y" : "ies"}`
          : result.message ?? result.code ?? "live buy rejected";
        this.livePilot.setOrderError(msg);
        if (result.ambiguous) this.livePilot.kill();
        this.publishPortfolio();
        this.store.log({ market: market.slug, remaining, side, action: "LIVE_BUY_REJECT", reason: msg, gate: result.ambiguous ? "live_ambiguous" : "live_order" });
        return;
      }

      let actualShares = result.takingAmount ?? 0;
      if (actualShares <= 0) actualShares = await this.liveTrader.positionShares(tokenId);
      // BUY response.makingAmount is the collateral committed by fills, while market/builder
      // fees may be accounted separately by the venue. For pilot risk/P&L we conservatively
      // debit the operator's configured all-in live budget. The REAL ACCOUNT cash panel is
      // the authoritative account-level balance after the venue settles accounting.
      const clobMakingAmountUsd = result.makingAmount ?? 0;
      const actualSpend = stakeUsd;
      if (!(actualShares > 0)) {
        this.livePilot.kill();
        this.livePilot.setOrderError("Matched live BUY returned no measurable shares; kill switch activated for manual inspection");
        this.publishPortfolio();
        return;
      }
      const entryPrice = actualSpend / actualShares;
      this.livePilot.enter({
        id: `live:${market.slug}:${side}:${Date.now()}`,
        market: market.slug, conditionId: market.conditionId, marketEndSec: market.endSec, tokenId, side,
        openedAt: new Date(this.clock.nowMs()).toISOString(), remainingAtEntry: remaining, requestedStakeUsd: stakeUsd,
        estimatedShares: liveExec.netShares, actualShares, actualSpendUsd: actualSpend,
        entryPriceEstimate: entryPrice,
        entryScore: decision.score ?? 0,
        entryMode: decision.gate === "early_lock_candidate" ? "early_lock" : "normal_late",
        safetyRatio: this.store.snapshot().chartBrain?.safetyRatio, volGuard: this.volGuardTag(), watchLevel: this.watch.level,
        orderId: result.orderId, orderStatus: result.status, status: "OPEN",
        currentBid: book.quotes[side].bid,
      });
      this.journal.write("live_entry", { version: 9, market: market.slug, conditionId: market.conditionId, side, remaining, tokenId, requestedStakeUsd: stakeUsd, actualSpendUsd: actualSpend, clobMakingAmountUsd, actualShares, entryPrice, orderId: result.orderId, orderStatus: result.status, risk: this.livePilot.state.lastRiskCheck, volGuard: this.volGuardTag(), signalToOrderMs: orderSentAt - signalAt, orderMs, preflightMs, preflightCached });
      this.logVolGuard(market.slug, remaining, side, "live", this.volGuardTag());
      this.store.log({ market: market.slug, remaining, side, ask: entryPrice, action: `LIVE_BUY_${side.toUpperCase()}`, reason: `REAL FOK matched $${actualSpend.toFixed(2)} -> ${actualShares.toFixed(4)} shares @ ${cents(entryPrice)}; ${decision.reason}`, gate: "live_order" });
      console.log(`>>> REAL BUY ${side} | $${actualSpend.toFixed(2)} | ${actualShares.toFixed(4)} shares | ${cents(entryPrice)} | order ${result.orderId} <<<`);
      if (config.alertLiveEntries) alerts.send(`🟢 LIVE BUY ${side} $${actualSpend.toFixed(2)} @ ${cents(entryPrice)} · market ${marketEat(market.slug)} EAT · ${remaining.toFixed(0)}s left`);
      // The book can still collapse in the ~0.5s between the last check and the match; flag it for review.
      const fillDrop = entryDropReason(entryPrice, "fill");
      if (fillDrop) {
        this.store.count("live_fill_drop");
        this.store.log({ market: market.slug, remaining, side, ask: entryPrice, action: "LIVE_FILL_WARN", reason: fillDrop, gate: "live_entry_drop" });
        console.warn(`[live] fill came in well below the signal: ${fillDrop}`);
      }
      this.publishPortfolio();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.livePilot.setOrderError(msg);
      this.setLiveRisk(false, [msg]);
      this.publishPortfolio();
      this.store.log({ market: market.slug, remaining, side, action: "LIVE_ERROR", reason: msg, gate: "live_order" });
    }
  }

  private checkInstantStops(market: MarketInfo, book: ClobMarketFeed, side: SideName): void {
    const bid = book.quotes[side].bid;
    if (bid == null) return;
    const remaining = market.endSec - this.clock.nowSec();
    if (remaining < config.minExitSecondsRemaining) return;
    const nowMs = this.clock.nowMs();

    const live = this.livePilot.openPosition;
    if (live && live.market === market.slug && live.side === side && !this.liveExitInFlight && Date.now() >= this.fastStopRetryAt.live) {
      const value = (live.actualShares ?? live.estimatedShares) * bid;
      const sig = exitSignal(live.side, live.openedAt, live.requestedStakeUsd, this.liveStopFor(live.requestedStakeUsd), value, undefined, nowMs);
      if (sig.reason && sig.gate && INSTANT_STOP_GATES.has(sig.gate)) {
        this.fastStopRetryAt.live = Date.now() + FAST_STOP_RETRY_MS;
        this.store.count("fast_stop_live");
        void this.executeLiveExit(market, live, bid, `${sig.reason} [quote]`, sig.gate);
      }
    }

    const paper = this.portfolio.openPosition;
    if (paper && paper.market === market.slug && paper.side === side && !this.paperExitInFlight && Date.now() >= this.fastStopRetryAt.paper) {
      const sig = exitSignal(paper.side, paper.openedAt, paper.stakeUsd, config.paperStopLossUsd, paper.shares * bid, undefined, nowMs);
      if (sig.reason && sig.gate && INSTANT_STOP_GATES.has(sig.gate)) {
        this.fastStopRetryAt.paper = Date.now() + FAST_STOP_RETRY_MS;
        this.store.count("fast_stop_paper");
        void this.executePaperExit(market, paper, bid, `${sig.reason} [quote]`, sig.gate, remaining)
          .catch((err) => console.error("[paper] fast stop exit failed", err));
      }
    }
  }

  private refreshLiveSharesCache(position: LivePilotPosition): void {
    if (!config.liveFastStopExit || !this.liveTrader || this.liveSharesRefreshing) return;
    const cache = this.liveSharesCache;
    if (cache && cache.positionId === position.id && Date.now() - cache.atMs < 5_000) return;
    this.liveSharesRefreshing = true;
    void this.liveTrader.positionShares(position.tokenId)
      .then((shares) => { if (shares > 0) this.liveSharesCache = { positionId: position.id, shares, atMs: Date.now() }; })
      .catch(() => undefined)
      .finally(() => { this.liveSharesRefreshing = false; });
  }

  private async executePaperExit(market: MarketInfo, position: PaperPosition, bid: number | undefined, reason: string, gate: string, remaining: number): Promise<boolean> {
    if (this.paperExitInFlight || this.portfolio.openPosition?.id !== position.id) return false;
    this.paperExitInFlight = true;
    try {
      // Instant stops mirror the live stop path: price the exit off the REST book without the price-agreement checks.
      const sell = await simulateTakerSell(market, position.side, position.shares, bid, { skipPriceAgreement: INSTANT_STOP_GATES.has(gate) });
      if (!sell.executable) {
        this.store.count("exit_execution_reject");
        this.store.log({ market: market.slug, remaining, side: position.side, action: "EXIT_REJECT", reason: sell.reason ?? "exit execution rejected", gate: sell.rejectCategory });
        return false;
      }
      // Mirror the live stop confirmation: the stop must still hold at the REST top bid, and the floor is anchored there.
      if (INSTANT_STOP_GATES.has(gate) && bid != null) {
        const sig = exitSignal(position.side, position.openedAt, position.stakeUsd, config.paperStopLossUsd, position.shares * sell.topBid, undefined, this.clock.nowMs());
        if (!sig.gate || !INSTANT_STOP_GATES.has(sig.gate)) {
          this.store.count("paper_stop_unconfirmed");
          this.store.log({ market: market.slug, remaining, side: position.side, action: "STOP_UNCONFIRMED", reason: `paper stop ignored: quote bid ${cents(bid)} but REST top bid ${cents(sell.topBid)}`, gate: "stop_confirm" });
          return false;
        }
        bid = sell.topBid;
      }
      // Mirror the live stop floor so the paper twin does not record fills the live sell would refuse.
      if (INSTANT_STOP_GATES.has(gate) && bid != null && sell.lowestBidUsed < stopSellFloor(bid) - 1e-9) {
        this.store.count("paper_stop_floor_wait");
        this.store.log({ market: market.slug, remaining, side: position.side, action: "EXIT_WAIT", reason: `stop sell would reach ${cents(sell.lowestBidUsed)}, below floor ${cents(stopSellFloor(bid))} (trigger bid ${cents(bid)}); retrying on next quote`, gate: "stop_floor" });
        return false;
      }
      const closed = this.portfolio.exit(position.id, sell.netProceedsUsd, sell.averageFillPrice, reason);
      if (!closed) return false;
      this.exitedMarkets.add(market.slug);
      this.paperExits.set(market.slug, { side: closed.side, reason, gate });
      const live = this.livePilot.openPosition;
      if (live && live.market === market.slug && live.side === closed.side && !this.liveExitInFlight) {
        this.store.count("live_mirror_exit");
        void this.executeLiveExit(market, live, this.currentBook?.quotes[live.side].bid ?? bid, `mirror paper exit: ${reason}`, gate)
          .catch((err) => console.error("[live] mirror exit failed", err));
      }
      this.journal.write("paper_exit", { version: 9, market: market.slug, positionId: closed.id, side: closed.side, reason, sell, triggerBid: bid, realizedPnlUsd: closed.realizedPnlUsd });
      if (config.realAccountMode === "shadow") {
        this.recordLiveShadowIntent({
          id: `shadow-sell-${closed.id}`, createdAt: new Date().toISOString(), market: market.slug, conditionId: market.conditionId,
          side: closed.side, action: "WOULD_SELL", tokenId: closed.side === "Up" ? market.upTokenId : market.downTokenId,
          requestedShares: position.shares, expectedPrice: sell.averageFillPrice, expectedProceedsUsd: sell.netProceedsUsd,
          remainingSeconds: remaining, reason, status: "SHADOW_ONLY",
        });
      }
      this.store.log({ market: market.slug, remaining, side: closed.side, ask: closed.exitPrice, action: "EXIT", reason: `${reason}; realized ${closed.realizedPnlUsd! >= 0 ? "+" : ""}$${closed.realizedPnlUsd!.toFixed(2)}`, gate });
      console.log(`>>> PAPER EXIT ${closed.side} @ ${cents(sell.averageFillPrice)} | P/L $${closed.realizedPnlUsd?.toFixed(2)} | ${reason} <<<`);
      this.publishPortfolio();
      return true;
    } finally {
      this.paperExitInFlight = false;
    }
  }

  /**
   * A single websocket quote can show a near-empty bid (e.g. 2c while the book is at 90c).
   * Before an instant stop sells, re-price the position at the REST book's top bid and only proceed
   * if the stop still holds there. Returns that REST bid, or undefined when the stop is not confirmed.
   */
  private async confirmInstantStop(market: MarketInfo, side: SideName, shares: number, stakeUsd: number, stopLossUsd: number, openedAt: string, wsBid: number, label: "live" | "paper"): Promise<number | undefined> {
    const book = await simulateTakerSell(market, side, shares, wsBid, { skipPriceAgreement: true }).catch(() => undefined);
    // A rejected simulation reports topBid 0, which would wrongly "confirm" the stop.
    const restBid = book?.executable && book.topBid > 0 ? book.topBid : undefined;
    const sig = restBid != null ? exitSignal(side, openedAt, stakeUsd, stopLossUsd, shares * restBid, undefined, this.clock.nowMs()) : undefined;
    if (restBid != null && sig?.gate && INSTANT_STOP_GATES.has(sig.gate)) return restBid;
    this.store.count(`${label}_stop_unconfirmed`);
    this.store.log({ market: market.slug, side, action: "STOP_UNCONFIRMED", reason: `${label} stop ignored: quote bid ${cents(wsBid)} but REST top bid ${restBid != null ? cents(restBid) : "unavailable"}`, gate: "stop_confirm" });
    return undefined;
  }

  private async executeLiveExit(market: MarketInfo, position: LivePilotPosition, wsBid: number | undefined, reason: string, gate: string): Promise<boolean> {
    if (!this.liveTrader || this.liveExitInFlight) return false;
    // A stale caller (loop tick vs per-quote stop) must never sell a position that is already closed.
    if (this.livePilot.openPosition?.id !== position.id) return false;
    this.liveExitInFlight = true;
    try {
      if (gate === "operator_flatten") return await this.flattenNowExit(market, position, wsBid, reason, gate);
      if (INSTANT_STOP_GATES.has(gate) && wsBid != null) {
        const restBid = await this.confirmInstantStop(market, position.side, position.actualShares ?? position.estimatedShares, position.requestedStakeUsd, this.liveStopFor(position.requestedStakeUsd), position.openedAt, wsBid, "live");
        if (restBid == null) return false;
        wsBid = restBid; // the sell floor below is now anchored to the real book, not the glitched quote
      }
      if (config.liveFastStopExit && INSTANT_STOP_GATES.has(gate) && wsBid != null) {
        const settled = await this.fastLiveStopExit(market, position, wsBid, reason, gate);
        if (settled !== undefined) return settled;
      }
      return await this.carefulLiveExit(market, position, wsBid, reason, gate);
    } finally {
      this.liveExitInFlight = false;
    }
  }

  /**
   * Operator FLATTEN: get out now. Wallet shares and the order book are read at the same time, there is no
   * feed price-agreement check (it rejects sells mid-crash), and a sell that does not fill is retried on a
   * fresh book every 200ms for up to 5s. The floor is the book level needed for the full size minus
   * LIVE_STOP_MAX_SLIPPAGE_CENTS, re-read on every try, so it follows a falling price.
   */
  private async flattenNowExit(market: MarketInfo, position: LivePilotPosition, wsBid: number | undefined, reason: string, gate: string): Promise<boolean> {
    const trader = this.liveTrader!;
    const startedAt = Date.now();
    const deadline = startedAt + Math.min(FLATTEN_RETRY_WINDOW_MS, market.endSec * 1000 - this.clock.nowMs() - 500);
    const stored = position.actualShares ?? position.estimatedShares;
    const [accountShares, firstSell] = await Promise.all([
      trader.positionShares(position.tokenId).catch(() => 0),
      simulateTakerSell(market, position.side, stored, wsBid, { skipPriceAgreement: true }).catch(() => undefined),
    ]);
    // Round down to 0.01 share: asking to sell even a fraction more than the wallet holds rejects the FOK.
    const shares = Math.floor((accountShares > 0 ? Math.min(stored, accountShares) : stored) * 100) / 100;
    if (!(shares > 0)) {
      this.livePilot.setOrderError("flatten: no live shares to sell");
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_ERROR", reason: "flatten: no live shares to sell", gate });
      this.publishPortfolio();
      return false;
    }
    let sell = firstSell;
    let attempts = 0;
    let lastReason = "";
    for (;;) {
      if (sell?.executable) {
        attempts += 1;
        const minPrice = Math.max(0.01, sell.lowestBidUsed - config.liveStopMaxSlippageCents / 100);
        let result: LiveOrderResult;
        try {
          result = await trader.placeSell(position.tokenId, shares, minPrice);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.livePilot.setOrderError(msg);
          this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_ERROR", reason: `flatten sell: ${msg}`, gate });
          this.publishPortfolio();
          return false;
        }
        if (result.ok) {
          this.recordLiveExit(market, position, shares, result, sell.netProceedsUsd, reason, gate, { flatten: true, attempts, minPrice, latencyMs: Date.now() - startedAt });
          return true;
        }
        if (result.ambiguous) {
          this.livePilot.setOrderError(result.message ?? "ambiguous flatten sell");
          this.livePilot.kill();
          this.publishPortfolio();
          this.store.log({ market: market.slug, side: position.side, action: "LIVE_SELL_REJECT", reason: result.message ?? "ambiguous flatten sell", gate: "live_ambiguous" });
          return false;
        }
        lastReason = `${result.message ?? result.code ?? "not filled"} (min ${cents(minPrice)})`;
      } else {
        lastReason = sell?.reason ?? "order book unavailable";
      }
      if (Date.now() + FLATTEN_RETRY_MS > deadline) break;
      await sleep(FLATTEN_RETRY_MS);
      sell = await simulateTakerSell(market, position.side, shares, undefined, { skipPriceAgreement: true }).catch(() => undefined);
    }
    const msg = `flatten not filled after ${attempts} tries in ${((Date.now() - startedAt) / 1000).toFixed(1)}s: ${lastReason}`;
    this.livePilot.setOrderError(msg);
    this.store.log({ market: market.slug, side: position.side, action: "LIVE_SELL_REJECT", reason: msg, gate });
    this.publishPortfolio();
    return false;
  }

  /** Stop-loss sell with no REST pre-checks. Returns undefined when the careful path should take over. */
  private async fastLiveStopExit(market: MarketInfo, position: LivePilotPosition, wsBid: number, reason: string, gate: string): Promise<boolean | undefined> {
    const startedAt = Date.now();
    const stored = position.actualShares ?? position.estimatedShares;
    const cached = this.liveSharesCache?.positionId === position.id ? this.liveSharesCache.shares : 0;
    // Round down to 0.01 share: asking to sell even a fraction more than the wallet holds rejects the FOK.
    const shares = Math.floor((cached > 0 ? Math.min(stored, cached) : stored) * 100) / 100;
    if (!(shares > 0)) return undefined;
    const minPrice = stopSellFloor(wsBid);
    let result: LiveOrderResult;
    try {
      result = await this.liveTrader!.placeSell(position.tokenId, shares, minPrice);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.livePilot.setOrderError(msg);
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_ERROR", reason: `fast stop sell: ${msg}`, gate });
      this.publishPortfolio();
      return false;
    }
    if (!result.ok) {
      if (result.ambiguous) {
        this.livePilot.setOrderError(result.message ?? "ambiguous fast stop sell");
        this.livePilot.kill();
        this.publishPortfolio();
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_SELL_REJECT", reason: result.message ?? "ambiguous fast stop sell", gate: "live_ambiguous" });
        return false;
      }
      this.store.count("live_fast_stop_miss");
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_FAST_STOP_MISS", reason: `${result.message ?? result.code ?? "not filled"} (min ${cents(minPrice)}); falling back to careful exit`, gate });
      return undefined;
    }
    this.recordLiveExit(market, position, shares, result, shares * wsBid, reason, gate, { fast: true, triggerBid: wsBid, minPrice, latencyMs: Date.now() - startedAt });
    return true;
  }

  private recordLiveExit(market: MarketInfo, position: LivePilotPosition, shares: number, result: LiveOrderResult, estimatedProceedsUsd: number, reason: string, gate: string, extra: Record<string, unknown> = {}): void {
    const proceeds = (result.takingAmount ?? 0) > 0 ? result.takingAmount! : estimatedProceedsUsd;
    const avg = proceeds / shares;
    const closed = this.livePilot.exit(position.id, { reason, orderId: result.orderId, orderStatus: result.status, price: avg, estimatedProceedsUsd, actualProceedsUsd: proceeds });
    this.exitedMarkets.add(market.slug);
    this.journal.write("live_exit", { version: 9, market: market.slug, conditionId: market.conditionId, side: position.side, shares, proceeds, averagePrice: avg, reason, orderId: result.orderId, orderStatus: result.status, realizedPnlUsd: closed.realizedPnlUsd, ...extra });
    this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT", reason: `${reason}; REAL P/L ${closed.realizedPnlUsd! >= 0 ? "+" : ""}$${closed.realizedPnlUsd!.toFixed(2)}`, gate });
    console.log(`>>> REAL EXIT ${position.side} | ${shares.toFixed(4)} shares | proceeds $${proceeds.toFixed(2)} | P/L $${closed.realizedPnlUsd?.toFixed(2)} <<<`);
    this.publishPortfolio();
  }

  private async carefulLiveExit(market: MarketInfo, position: LivePilotPosition, wsBid: number | undefined, reason: string, gate: string): Promise<boolean> {
    if (!this.liveTrader) return false;
    try {
      const storedShares = position.actualShares ?? position.estimatedShares;
      const accountShares = await this.liveTrader.positionShares(position.tokenId).catch(() => 0);
      const shares = accountShares > 0 ? Math.min(storedShares, accountShares) : storedShares;
      if (!(shares > 0)) throw new Error("No live shares available to exit");
      const isStop = INSTANT_STOP_GATES.has(gate);
      const sell = await simulateTakerSell(market, position.side, shares, wsBid, { skipPriceAgreement: isStop });
      if (!sell.executable) {
        this.store.count("live_exit_preflight_reject");
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_WAIT", reason: sell.reason ?? "sell depth rejected", gate: sell.rejectCategory });
        return false;
      }
      const slippageCents = isStop ? config.liveStopMaxSlippageCents : config.liveMaxSlippageCents;
      // Stops never sweep a thin book far below the quote that triggered them; the next quote retries instead.
      const stopFloor = isStop && wsBid != null ? stopSellFloor(wsBid) : undefined;
      if (stopFloor != null && sell.lowestBidUsed < stopFloor - 1e-9) {
        this.store.count("live_stop_floor_wait");
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_WAIT", reason: `stop sell would reach ${cents(sell.lowestBidUsed)}, below floor ${cents(stopFloor)} (trigger bid ${cents(wsBid!)}); retrying on next quote`, gate: "stop_floor" });
        return false;
      }
      const minPrice = Math.max(0.01, sell.lowestBidUsed - slippageCents / 100, stopFloor ?? 0);
      const result = await this.liveTrader.placeSell(position.tokenId, shares, minPrice);
      if (!result.ok) {
        const msg = result.message ?? result.code ?? "live sell rejected";
        this.livePilot.setOrderError(msg);
        if (result.ambiguous) this.livePilot.kill();
        this.publishPortfolio();
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_SELL_REJECT", reason: msg, gate: result.ambiguous ? "live_ambiguous" : gate });
        return false;
      }
      this.recordLiveExit(market, position, shares, result, sell.netProceedsUsd, reason, gate);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.livePilot.setOrderError(msg);
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_ERROR", reason: msg, gate });
      this.publishPortfolio();
      return false;
    }
  }

  /**
   * While LIVE is armed, inside a live window, with no live position and the current market at (or 15s before)
   * its entry window, refreshes open orders and positions every LIVE_PREWARM_INTERVAL_MS and keeps the account
   * snapshot under ~10s old. A signal then only waits for the order-book checks. Failures are ignored: the
   * signal path fetches anything missing or stale itself.
   */
  private async livePrewarmLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(250);
      const trader = this.liveTrader, m = this.currentMarket, w = this.liveWarm;
      if (!trader?.connected || !m || w.inFlight || Date.now() - w.attemptAt < config.livePrewarmIntervalMs) continue;
      const lp = this.livePilot.state;
      if (!lp.armed || lp.killSwitch || lp.openPosition) continue;
      const now = this.clock.nowMs(), remaining = m.endSec - now / 1000;
      const opensAt = config.earlyLockEnabled ? config.earlyLockMaxSecondsRemaining : config.maxSecondsRemaining;
      if (remaining > opensAt + 15 || remaining < config.minSecondsRemaining) continue;
      if (!liveWindowStatus(now, config.liveWindowsEat, config.liveSkipDaysEat).open || this.news.check(now).blocked) continue;
      w.inFlight = true;
      const sentAt = Date.now();
      w.attemptAt = sentAt;
      try {
        const accountOld = (this.liveAccount.snapshot.syncAgeMs ?? Infinity) > 10_000;
        const [orders, shares] = await withTimeout(Promise.all([
          trader.openOrderCount(),
          trader.positionSharesAll(),
          accountOld ? this.liveAccount.sync().then((a) => this.store.setRealAccount(a)) : undefined,
        ]), config.executionTimeoutMs, "live prewarm");
        if (sentAt > trader.lastOrderSentAt) { w.openOrders = orders; w.shares = shares; w.fetchedAt = sentAt; }
        this.store.count("live_prewarm");
      } catch {
        this.store.count("live_prewarm_error");
        w.fetchedAt = 0; // never use an older copy after a failed refresh; the signal path fetches fresh
      } finally {
        w.inFlight = false;
      }
    }
  }

  /** Telegram phone commands (see telegramCommands.ts; /arm and /flatten arrive here only after /confirm). */
  async telegramCommand(cmd: string, arg: string): Promise<string> {
    const now = this.clock.nowMs();
    const day = (ms: number) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);
    const hhmm = (ms: number) => new Date(ms + 3 * 3600e3).toISOString().slice(11, 16);
    const today = day(now), weekAgo = now - 7 * 86400e3;
    const daytime = (ms: number) => { const h = new Date(ms + 3 * 3600e3).getUTCHours(); return h >= 7 && h < 23; };
    const sum = (rows: { pnl: number; won: boolean }[]) => {
      const pnl = rows.reduce((t, r) => t + r.pnl, 0), w = rows.filter((r) => r.won).length;
      return rows.length ? `${w}W/${rows.length - w}L ${usd(pnl)}` : "no trades";
    };
    const live = this.livePilot.history().filter((p) => p.status === "CLOSED")
      .map((p) => ({ t: Date.parse(p.openedAt), pnl: p.realizedPnlUsd ?? 0, won: (p.realizedPnlUsd ?? 0) >= 0, p }));
    const paper = this.portfolio.positions.filter((p) => p.status === "CLOSED" && daytime(Date.parse(p.openedAt)))
      .map((p) => ({ t: Date.parse(p.openedAt), pnl: p.realizedPnlUsd ?? 0, won: (p.realizedPnlUsd ?? 0) >= 0, p }));
    const lp = this.livePilot.state;
    const snap = this.store.snapshot();
    const win = liveWindowStatus(now, config.liveWindowsEat, config.liveSkipDaysEat);
    const winText = !win.configured ? "any time" : win.open ? `OPEN ${win.current}` : win.skippedDay ? `off today (${win.skippedDay}), next ${win.next}` : `closed, next ${win.next} (in ${win.minutesToNext} min)`;

    switch (cmd) {
      case "/start": case "/help":
        return [
          "Commands:",
          "/status – live state, window, today's P/L, cash, feeds",
          "/watch – market watch: GREEN/AMBER/RED, reasons, news, next events",
          "/brief – refresh the AI news brief now",
          "/side down | up | both – which side live may buy",
          "/pnl – live and paper P/L: today, 7 days, all time",
          "/today – today's trades and losses",
          "/trades – last 10 live trades",
          "/channel – public results channel: season so far, posts waiting",
          "/arm – arm LIVE (asks for a code)",
          "/disarm – stop new live entries",
          "/kill – kill switch (blocks live until reset)",
          "/resetkill – clear the kill switch (stays disarmed)",
          "/flatten – sell the open live position now (asks for a code)",
          "/pause, /resume – stop/restart all new entries (paper + live)",
        ].join("\n");
      case "/status": {
        const open = lp.openPosition;
        const feedsOk = this.ref.hasFreshTwap && this.ref.hasFreshRawSpot && Boolean(this.currentBook?.isConnected) && !this.currentBook?.isLagging;
        const news = this.news.check(now);
        return [
          `${lp.killSwitch ? "🛑 LIVE KILLED" : lp.armed ? "🟢 LIVE ARMED" : "⚪ LIVE DISARMED"} · stake $${(win.stakeUsd ?? config.liveStakeUsd).toFixed(2)}${config.liveSides === "Both" ? "" : ` · ${config.liveSides} only`}${snap.paused ? " · ⏸ PAUSED" : ""}`,
          `Window: ${winText}`,
          `Live today: ${sum(live.filter((r) => day(r.t) === today))} · loss room $${lp.dailyLossRemainingUsd.toFixed(2)}`,
          `Cash: ${snap.realAccount?.cashBalanceUsd != null ? `$${snap.realAccount.cashBalanceUsd.toFixed(2)}` : "n/a"}${open ? ` · open: ${open.side} @ ${cents(open.entryPriceEstimate)} (market ${marketEat(open.market)})` : ""}`,
          `Paper today (07-23): ${sum(paper.filter((r) => day(r.t) === today))}`,
          `Feeds: ${feedsOk ? "ok" : "NOT healthy"} · clock ${this.clock.status.healthy ? "ok" : "NOT synced"}${news.blocked ? ` · 📰 ${news.reason}` : ""}`,
          ...(config.marketWatchEnabled ? [`Market: ${this.watch.level}${this.watch.snapshot.reasons[0] ? ` · ${this.watch.snapshot.reasons[0].text}` : ""} (/watch)`] : []),
        ].join("\n");
      }
      case "/watch":
        return config.marketWatchEnabled ? this.watch.report("status") : "Market watch is off (MARKET_WATCH_ENABLED=false).";
      case "/brief": {
        const r = this.refreshWatchBrief(true);
        return `${r.ok ? "📰" : "⚠️"} ${r.message}`;
      }
      case "/side": {
        if (!arg.trim()) return `Live side now: ${config.liveSides === "Both" ? "both sides" : `${config.liveSides} only`}. Send /side down, /side up or /side both.`;
        const r = this.updateLiveSides({ sides: arg.trim() });
        return `${r.ok ? "✅" : "❌"} ${r.message}`;
      }
      case "/seen":
        return "👍 Noted. Send /watch any time for the latest picture.";
      case "/pnl":
        return [
          "LIVE",
          `  today: ${sum(live.filter((r) => day(r.t) === today))}`,
          `  7 days: ${sum(live.filter((r) => r.t >= weekAgo))}`,
          `  all time: ${sum(live)}`,
          "PAPER (07:00-23:00)",
          `  today: ${sum(paper.filter((r) => day(r.t) === today))}`,
          `  7 days: ${sum(paper.filter((r) => r.t >= weekAgo))}`,
          `  all time: ${sum(paper)}`,
        ].join("\n");
      case "/today": {
        const lt = live.filter((r) => day(r.t) === today), pt = paper.filter((r) => day(r.t) === today);
        const lines = [`Today, live: ${sum(lt)}`];
        for (const r of lt) lines.push(`  ${hhmm(r.t)} ${r.p.side} ${r.won ? "won" : "LOST"} ${usd(r.pnl)}`);
        lines.push(`Today, paper (07-23): ${sum(pt)}`);
        for (const r of pt.filter((x) => !x.won)) lines.push(`  loss ${hhmm(r.t)} ${r.p.side} ${usd(r.pnl)}`);
        return lines.join("\n");
      }
      case "/trades": {
        const last = live.slice(-10).reverse();
        return last.length ? ["Last live trades:", ...last.map((r) => `  ${day(r.t).slice(5)} ${hhmm(r.t)} ${r.p.side} @ ${cents(r.p.entryPriceEstimate)} ${r.won ? "won" : "LOST"} ${usd(r.pnl)}`)].join("\n") : "No live trades yet.";
      }
      case "/channel":
        return this.publicChannel.status();
      case "/arm": {
        const r = await this.armLive();
        if (r.ok) this.store.log({ action: "LIVE_ARM", reason: "armed from Telegram", gate: "operator" });
        return r.ok ? `🟢 LIVE ARMED. Window: ${winText}` : `❌ Not armed: ${r.message}`;
      }
      case "/disarm": return `⚪ ${this.disarmLive().message}`;
      case "/kill": return `🛑 ${this.killLive().message}`;
      case "/resetkill": return `✅ ${this.resetLiveKill().message}`;
      case "/flatten": { const r = await this.flattenLive(); return `${r.ok ? "✅" : "❌"} ${r.message}`; }
      case "/pause":
        this.store.setPaused(true); this.store.log({ action: "PAUSE", reason: "paused from Telegram", gate: "operator" });
        return "⏸ New entries paused (paper and live). Open positions are unaffected. /resume to continue.";
      case "/resume":
        this.store.setPaused(false); this.store.log({ action: "RESUME", reason: "resumed from Telegram", gate: "operator" });
        return "▶️ New entries resumed.";
      default:
        return `Unknown command ${cmd}. Send /help.`;
    }
  }

  /** Phone alerts for problems that show up in the decision log. Routine skips and FOK misses stay quiet. */
  private alertFromLog(row: { action: string; reason: string; market?: string }): void {
    const key = (k: string) => `${k}:${row.reason.slice(0, 60)}`;
    switch (row.action) {
      case "ERROR": case "FATAL": alerts.send(`⚠️ Engine error: ${row.reason}`, { key: key("err") }); break;
      case "LIVE_ERROR": alerts.send(`⚠️ Live order error: ${row.reason}`, { key: key("live_err") }); break;
      case "LIVE_BUY_REJECT": if (!/FOK not filled/.test(row.reason)) alerts.send(`⚠️ Live buy rejected: ${row.reason}`, { key: key("buy_rej") }); break;
      case "LIVE_EXIT_ERROR": case "LIVE_SELL_REJECT": alerts.send(`⚠️ Live sell problem: ${row.reason}`, { key: key("sell") }); break;
      case "REDEEM_WAIT": alerts.send(`💰 Auto-redeem failed (${row.market ? marketEat(row.market) + " EAT" : "market"}): redeem it manually on Polymarket. ${row.reason}`, { key: `redeem:${row.market}`, minIntervalMs: 6 * 3600e3 }); break;
      case "LIVE_FILL_WARN": alerts.send(`⚠️ ${row.reason}`, { key: key("fill") }); break;
    }
  }

  /** Every 5s: publishes news status and alerts on state changes (kill switch, caps, dead keys, feeds, disarmed in a window). */
  private async alertWatchLoop(): Promise<void> {
    const live = config.realAccountMode === "live";
    const st = { kill: this.livePilot.state.killSwitch, cap: false, pilot: false, acctBadSince: 0, acctAlerted: false,
      feedBadSince: 0, feedAlerted: false, clockBadSince: 0, clockAlerted: false, blackout: "", disarmedSince: 0, disarmedKey: "", summaryDay: "" };
    if (live && st.kill) alerts.send("🛑 Started with the LIVE kill switch ON: reset it on the dashboard before arming.");
    while (!this.stopped) {
      try {
        const now = this.clock.nowMs();
        const lp = this.livePilot.state;
        this.store.patch({ news: this.news.status(now), alertsEnabled: alerts.enabled });
        const window = liveWindowStatus(now, config.liveWindowsEat, config.liveSkipDaysEat);

        // News blackout: always journaled; a phone alert only when it is actually blocking a live window.
        const news = this.news.check(now);
        const bKey = news.blackout ? `${news.blackout.title}|${news.blackout.atMs}` : "";
        if (bKey && bKey !== st.blackout) {
          this.journal.write("news_blackout", { version: 9, ...news.blackout, reason: news.reason });
          this.store.log({ action: "NEWS_BLACKOUT", reason: news.reason!, gate: "news" });
          if (live && window.open) alerts.send(`📰 ${news.reason}. Live entries paused; paper keeps trading.`);
        }
        st.blackout = bKey;
        if (this.news.isStale(now)) {
          const err = this.news.status(now).lastFetchError;
          alerts.send(`📰 Economic calendar not updated for over a day${err ? ` (${err})` : ""}; news blackouts may be missing.`, { key: "calendar", minIntervalMs: 12 * 3600e3 });
        }

        if (live) {
          if (lp.killSwitch && !st.kill) alerts.send(`🛑 LIVE KILL SWITCH ON${lp.lastOrderError ? `: ${lp.lastOrderError}` : ""}. Live entries blocked until you reset it.`);
          st.kill = lp.killSwitch;
          const cap = lp.dailyRealizedPnlUsd <= -config.liveMaxDailyLossUsd;
          if (cap && !st.cap) alerts.send(`⛔ Daily live loss cap reached: ${usd(lp.dailyRealizedPnlUsd)} (cap -$${config.liveMaxDailyLossUsd}). No more live entries today.`);
          st.cap = cap;
          const pilot = lp.startedPilotTrades >= config.livePilotMaxTrades;
          if (pilot && !st.pilot) alerts.send(`⛔ Pilot trade cap reached (${config.livePilotMaxTrades}). Raise it in SETTINGS to keep trading live.`);
          st.pilot = pilot;

          const acct = this.store.snapshot().realAccount;
          if (acct && !acct.connected) {
            st.acctBadSince ||= now;
            if (!st.acctAlerted && now - st.acctBadSince > 60_000) { alerts.send(`🔌 Polymarket account sync failing: ${acct.error ?? "unknown"}. Live can't trade until it recovers.`); st.acctAlerted = true; }
          } else {
            if (st.acctAlerted) alerts.send("✅ Polymarket account sync is back.");
            st.acctBadSince = 0; st.acctAlerted = false;
          }
          const needStake = window.open ? this.liveStakeAt(now) : this.minLiveStake();
          if (acct?.connected && acct.cashBalanceUsd != null && acct.cashBalanceUsd + 1e-9 < needStake + config.liveMinCashBufferUsd) {
            alerts.send(`💸 Real cash $${acct.cashBalanceUsd.toFixed(2)} is below the $${needStake.toFixed(2)} live stake: live can't buy.`, { key: "cash", minIntervalMs: 6 * 3600e3 });
          }

          // Live window open but nobody pressed ARM (typical after a restart).
          if (config.alertDisarmedInWindowMin > 0 && window.open && window.current && !lp.armed && !lp.killSwitch) {
            st.disarmedSince ||= now;
            const k = `${eatNow().slice(0, 10)}|${window.current}`;
            if (k !== st.disarmedKey && now - st.disarmedSince >= config.alertDisarmedInWindowMin * 60_000) {
              alerts.send(`⚠️ Live window ${window.current} is open but LIVE is DISARMED. Send /arm if you want it trading.`);
              st.disarmedKey = k;
            }
          } else st.disarmedSince = 0;
        }

        const feedBad = !this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot || Boolean(this.currentBook && (!this.currentBook.isConnected || this.currentBook.isLagging));
        if (feedBad) {
          st.feedBadSince ||= now;
          if (!st.feedAlerted && now - st.feedBadSince > 90_000) {
            alerts.send(`📡 Price feeds unhealthy for 90s+ (TWAP ${this.ref.hasFreshTwap ? "ok" : "stale"}, spot ${this.ref.hasFreshRawSpot ? "ok" : "stale"}, order book ${!this.currentBook ? "n/a" : this.currentBook.isLagging ? "lagging" : this.currentBook.isConnected ? "ok" : "down"}). No entries meanwhile.`);
            st.feedAlerted = true;
          }
        } else { if (st.feedAlerted) alerts.send("✅ Price feeds are healthy again."); st.feedBadSince = 0; st.feedAlerted = false; }
        if (!this.clock.status.healthy) {
          st.clockBadSince ||= now;
          if (!st.clockAlerted && now - st.clockBadSince > 90_000) { alerts.send("🕒 Polymarket clock sync unhealthy for 90s+; trading is blocked until it recovers."); st.clockAlerted = true; }
        } else { if (st.clockAlerted) alerts.send("✅ Clock sync recovered."); st.clockBadSince = 0; st.clockAlerted = false; }

        const op = this.llm.opinion;
        if (config.llmEnabled && !config.openAiApiKey) alerts.send("🔑 LLM_ENABLED=true but OPENAI_API_KEY is empty; the bot trades without the LLM.", { key: "llm_nokey", minIntervalMs: 24 * 3600e3 });
        else if (config.llmEnabled && op?.error === "request_error") {
          if (/HTTP 40[13]|api key/i.test(op.reason)) alerts.send(`🔑 OpenAI API key rejected (${op.reason.slice(0, 120)}). The bot trades on without the LLM; put a new OPENAI_API_KEY in .env and restart.`, { key: "llm_key", minIntervalMs: 6 * 3600e3 });
          else if (/HTTP 429|quota|billing/i.test(op.reason)) alerts.send(`💳 OpenAI quota/billing problem: ${op.reason.slice(0, 120)}`, { key: "llm_quota", minIntervalMs: 6 * 3600e3 });
        }

        // Daily summary.
        const [sh, sm] = config.alertDailySummaryEat.split(":").map(Number);
        const eat = eatNow(), day = eat.slice(0, 10);
        if (config.alertDailySummaryEat && Number.isFinite(sh) && st.summaryDay !== day && Number(eat.slice(11, 13)) * 60 + Number(eat.slice(14, 16)) >= sh * 60 + (sm || 0)) {
          st.summaryDay = day;
          const isToday = (iso?: string) => Boolean(iso) && new Date(Date.parse(iso!) + 3 * 3600e3).toISOString().slice(0, 10) === day;
          const liveToday = lp.recentPositions.filter((p) => p.status === "CLOSED" && isToday(p.closedAt));
          const paperToday = this.portfolio.positions.filter((p) => p.status === "CLOSED" && isToday(p.closedAt));
          const line = (rows: { realizedPnlUsd?: number }[]) => `${rows.filter((p) => (p.realizedPnlUsd ?? 0) >= 0).length}W/${rows.filter((p) => (p.realizedPnlUsd ?? 0) < 0).length}L ${usd(rows.reduce((t, p) => t + (p.realizedPnlUsd ?? 0), 0))}`;
          const cash = this.store.snapshot().realAccount?.cashBalanceUsd;
          alerts.send(`📊 Today: ${live ? `live ${line(liveToday)}${cash != null ? `, cash $${cash.toFixed(2)}` : ""} · ` : ""}paper ${line(paperToday)}${this.news.status(now).next ? ` · next blackout ${NewsCalendar.label(this.news.status(now).next!)}` : ""}`);
        }
      } catch (err) {
        console.warn("[alerts] watcher error", err instanceof Error ? err.message : String(err));
      }
      await sleep(5_000);
    }
  }

  /** Compresses old journal days a few minutes after start and every 6 hours; pauses while live could trade. */
  private async logCleanupLoop(): Promise<void> {
    await sleep(3 * 60_000);
    while (!this.stopped) {
      let again = 6 * 3600e3;
      try {
        const liveBusy = () => {
          const lp = this.livePilot.state;
          return Boolean(lp.openPosition) || (lp.armed && liveWindowStatus(this.clock.nowMs(), config.liveWindowsEat, config.liveSkipDaysEat).open);
        };
        const r = await cleanUpJournals({ activeFile: this.journal.currentFile, compressAfterDays: config.logCompressAfterDays, deleteAfterDays: config.logDeleteAfterDays, canRun: () => !this.stopped && !liveBusy() });
        if (r.compressed || r.deleted) {
          const msg = `compressed ${r.compressed} day(s)${r.deleted ? `, deleted ${r.deleted} old day(s)` : ""}, freed ${(r.savedBytes / 1e9).toFixed(1)} GB`;
          console.log(`[logs] ${msg}`);
          this.journal.write("log_cleanup", { version: 9, ...r });
          this.store.log({ action: "LOG_CLEANUP", reason: msg, gate: "housekeeping" });
        }
        if (r.stoppedEarly) again = 10 * 60_000;
      } catch (err) {
        console.warn("[logs] clean-up failed", err instanceof Error ? err.message : String(err));
      }
      await sleep(again);
    }
  }

  private setLiveRisk(ok: boolean, reasons: string[]): void {
    const check: LiveRiskCheck = { ok, reasons, checkedAt: new Date().toISOString() };
    this.livePilot.setRiskCheck(check);
    this.store.setLivePilot(this.livePilot.state);
  }

  private recordLiveShadowIntent(intent: LiveShadowIntent): void {
    this.store.addLiveShadowIntent(intent);
    this.journal.write("live_shadow_intent", { version: 9, ...intent });
    this.store.log({ market: intent.market, remaining: intent.remainingSeconds, side: intent.side, ask: intent.expectedPrice, action: intent.action, reason: `${intent.reason}; SHADOW ONLY — no real order sent`, gate: "live_shadow" });
  }

  private async timeSyncLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(config.timeSyncIntervalMs);
      if (this.stopped) return;
      try {
        const health = await this.clock.sync();
        this.store.patch({ timeSync: health });
        if (!health.healthy) {
          this.store.count("time_sync_unhealthy");
          this.store.log({ action: "TIME_SYNC_WARN", reason: `CLOB clock RTT ${health.rttMs?.toFixed(0) ?? "n/a"}ms exceeds safety limit`, gate: "time_sync" });
        }
      } catch (err) {
        const health = this.clock.status;
        this.store.patch({ timeSync: health });
        this.store.count("time_sync_error");
        this.store.log({ action: "TIME_SYNC_WARN", reason: err instanceof Error ? err.message : String(err), gate: "time_sync" });
      }
    }
  }

  private async realAccountLoop(): Promise<void> {
    if (config.realAccountMode === "off") return;
    while (!this.stopped) {
      const account = await this.liveAccount.sync();
      this.store.setRealAccount(account);
      if (!account.connected) this.store.count("real_account_sync_error");
      this.publishPortfolio();
      await sleep(Math.max(5_000, config.realAccountPollSeconds * 1000));
    }
  }

  private async resolutionLoop(): Promise<void> {
    const nextAttemptAt = new Map<string, number>();
    while (!this.stopped) {
      try {
        // Recover an OPEN live position after a process restart if its market already expired.
        const liveOpen = this.livePilot.openPosition;
        if (liveOpen && this.clock.nowSec() > liveOpen.marketEndSec + 2) this.livePilot.markPending(liveOpen.id);
        // Same for paper: a position left OPEN by a restart would otherwise block every new entry (paper and live).
        const paperOpen = this.portfolio.openPosition;
        const paperEndSec = paperOpen ? Number(paperOpen.market.split("-").pop()) + config.windowSeconds : NaN;
        if (paperOpen && Number.isFinite(paperEndSec) && this.clock.nowSec() > paperEndSec + 2) {
          this.portfolio.pendingAtExpiry(paperOpen.id);
          this.journal.write("paper_pending_resolution", { version: 9, market: paperOpen.market, positionId: paperOpen.id, side: paperOpen.side, recovered: true });
          this.store.log({ market: paperOpen.market, side: paperOpen.side, action: "RECOVERED", reason: "paper position left open by a restart; its market has ended, awaiting the official result", gate: "restart_recovery" });
        }

        const paperUnresolved = this.portfolio.unresolvedPositions();
        const liveUnresolved = this.livePilot.unresolvedPositions();
        const markets = new Map<string, { conditionId: string }>();
        for (const p of [...paperUnresolved, ...liveUnresolved]) if (!markets.has(p.market)) markets.set(p.market, { conditionId: p.conditionId });

        for (const [marketSlug, sample] of markets) {
          if (this.stopped) break;
          const now = Date.now();
          if ((nextAttemptAt.get(marketSlug) ?? 0) > now) continue;
          nextAttemptAt.set(marketSlug, now + 5_000);
          try {
            const result = await officialOutcome(marketSlug, sample.conditionId);
            if (!result.outcome) continue;

            const paperAffected = this.portfolio.applyOfficialOutcome(marketSlug, result.outcome);
            const liveAffected = this.livePilot.applyOfficialOutcome(marketSlug, result.outcome);
            this.journal.write("official_resolution", { version: 9, market: marketSlug, conditionId: sample.conditionId, officialOutcome: result.outcome, source: result.evidence?.source ?? "Gamma closed market outcomePrices", evidence: result.evidence, paperAffected: paperAffected.length, liveAffected: liveAffected.length });

            for (const p of paperAffected) {
              if (config.alertPaperLosses && p.exitReason === "official_resolution" && (p.realizedPnlUsd ?? 0) < 0) {
                alerts.send(`📄 Paper loss ${usd(p.realizedPnlUsd!)} · ${p.side} @ ${cents(p.entryAveragePrice)} · market ${marketEat(marketSlug)} EAT`);
              }
              if (p.exitReason === "official_resolution") this.store.log({ market: marketSlug, side: p.side, action: "RESOLVED", reason: `paper official ${result.outcome}; P/L ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)}`, gate: "official_resolution" });
              else if (p.exitEvaluation === "SAVED_LOSS") this.store.log({ market: marketSlug, side: p.side, action: "EXIT_VERDICT", reason: `SAVED LOSS: exited ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)} vs hold ${p.holdPnlUsd! >= 0 ? "+" : ""}$${p.holdPnlUsd!.toFixed(2)}`, gate: "saved_loss" });
              else if (p.exitEvaluation === "PREMATURE_EXIT") this.store.log({ market: marketSlug, side: p.side, action: "EXIT_VERDICT", reason: `PREMATURE EXIT: exited ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)} vs hold ${p.holdPnlUsd! >= 0 ? "+" : ""}$${p.holdPnlUsd!.toFixed(2)}`, gate: "premature_exit" });
            }

            for (const p of liveAffected) {
              const pnl = p.realizedPnlUsd ?? 0;
              const today = this.livePilot.state.dailyRealizedPnlUsd;
              if (pnl < 0) alerts.send(`❌ LIVE LOSS ${usd(pnl)} · ${p.side} @ ${cents(p.entryPriceEstimate)} · market ${marketEat(marketSlug)} EAT, result ${result.outcome} · today ${usd(today)} (cap -$${config.liveMaxDailyLossUsd})`);
              else if (config.alertLiveWins) alerts.send(`✅ LIVE WIN ${usd(pnl)} · ${p.side} @ ${cents(p.entryPriceEstimate)} · market ${marketEat(marketSlug)} EAT · today ${usd(today)}`);
              this.store.log({ market: marketSlug, side: p.side, action: "LIVE_RESOLVED", reason: `official ${result.outcome}; live pilot P/L ${p.realizedPnlUsd != null ? `${p.realizedPnlUsd >= 0 ? "+" : ""}$${p.realizedPnlUsd.toFixed(2)}` : "n/a"}`, gate: "live_resolution" });
              if (config.liveAutoRedeem && p.exitReason === "official_resolution" && p.side === result.outcome && this.liveTrader?.connected) {
                try {
                  const txHash = await this.liveTrader.redeem(p.conditionId);
                  this.journal.write("live_redeem", { version: 9, market: marketSlug, conditionId: p.conditionId, txHash });
                  this.store.log({ market: marketSlug, side: p.side, action: "LIVE_REDEEM", reason: `winning position redeemed${txHash ? `; tx ${txHash.slice(0, 10)}…` : ""}`, gate: "live_redeem" });
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  this.store.log({ market: marketSlug, side: p.side, action: "REDEEM_WAIT", reason: `auto-redeem failed; funds may need manual redeem: ${msg}`, gate: "live_redeem" });
                }
              }
            }

            nextAttemptAt.delete(marketSlug);
            this.publishPortfolio();
          } catch (err) {
            this.store.count("resolution_retry_error");
            const msg = err instanceof Error ? err.message : String(err);
            this.store.log({ market: marketSlug, action: "RESOLUTION_WAIT", reason: msg, gate: "resolution_retry" });
            nextAttemptAt.set(marketSlug, Date.now() + 10_000);
          }
        }
      } catch (err) {
        this.store.count("resolution_worker_error");
        console.warn("[resolution worker]", err instanceof Error ? err.message : String(err));
      }
      await sleep(2_000);
    }
  }
}

import { checkGeoblock } from "./geoblock.js";
import { LiveAccountMonitor } from "./liveAccount.js";
import { discoverEth5m } from "./discovery.js";
import { ClobMarketFeed } from "./clobMarket.js";
import { EthReferenceFeed } from "./rtds.js";
import { Journal } from "./journal.js";
import { config } from "./config.js";
import { buildChartBrain, decideSammy, exitStructureScore } from "./sammyStrategy.js";
import { simulateTakerBuy, simulateTakerSell } from "./execution.js";
import { AsyncLlmAnalyst } from "./llm.js";
import { PaperPortfolio } from "./paperPortfolio.js";
import { RuntimeStore } from "./runtimeStore.js";
import { officialOutcome } from "./resolution.js";
import { LivePilotLedger } from "./livePilot.js";
import { LiveTrader } from "./liveTrader.js";
import { SESSION_ANALYTICS_TIME_ZONE, sessionPerformance } from "./sessionAnalytics.js";
import { PolymarketClock } from "./marketClock.js";
import type { ChartBrain, LivePilotPosition, LiveRiskCheck, LiveShadowIntent, MarketInfo, PaperPosition, PriceTick, SammyDecision, SideName } from "./types.js";

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }
function cents(v?: number) { return v == null ? "--" : `${(v * 100).toFixed(1)}c`; }
function positionId(market: string, side: SideName): string { return `${market}:${side}:${Date.now()}`; }
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms))]);
}
function quoteAgeMs(receivedAtMs?: number): number { return receivedAtMs == null ? Infinity : Math.max(0, Date.now() - receivedAtMs); }

function activeExternalPositions(account: import("./types.js").RealAccountSnapshot, now = Date.now()): number {
  return (account.positions ?? []).filter((p) => {
    if ((p.size ?? 0) <= 0.0001 || (p.currentValue ?? 0) <= 0.01) return false;
    if (!p.endDate) return true;
    const end = Date.parse(p.endDate);
    return !Number.isFinite(end) || end > now;
  }).length;
}

function exitSignal(
  side: SideName,
  openedAt: string,
  stakeUsd: number,
  value: number | undefined,
  brain: ChartBrain | undefined,
  nowMs = Date.now(),
): { reason?: string; gate?: string; requiredTicks: number } {
  const heldSeconds = Math.max(0, (nowMs - Date.parse(openedAt)) / 1000);
  const inGrace = heldSeconds < config.exitGraceSeconds;
  const emergencyStop = value != null && value <= stakeUsd * config.emergencyStopValueRatio;
  const softStop = value != null && value <= stakeUsd * config.stopPositionValueRatio;
  const structure = exitStructureScore(side, brain);
  const structureBroken = structure <= config.structureExitScore;
  const twapFlipped = brain?.side !== undefined && brain.side !== "Flat" && brain.side !== side;
  const twapExit = twapFlipped && structure <= config.twapExitMaxStructureScore;

  if (emergencyStop) {
    return { reason: `EMERGENCY stop: position value $${value?.toFixed(2)} <= $${(stakeUsd * config.emergencyStopValueRatio).toFixed(2)}`, gate: "emergency_stop", requiredTicks: 1 };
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

export class SammyEngine {
  private journal = new Journal();
  private portfolio = new PaperPortfolio();
  private llm = new AsyncLlmAnalyst();
  private liveAccount = new LiveAccountMonitor();
  private livePilot = new LivePilotLedger();
  private liveTrader = config.realAccountMode === "live" ? new LiveTrader() : undefined;
  private clock = new PolymarketClock();
  private ref = new EthReferenceFeed((kind, payload) => {
    this.journal.write(kind, { version: 9, ...payload });
    if (kind === "rtds_watchdog") this.store.count("rtds_watchdog");
  });
  private stopped = false;
  private currentMarket?: MarketInfo;
  private currentBook?: ClobMarketFeed;

  constructor(public store: RuntimeStore) {
    this.store.setNowProvider(() => this.clock.nowMs());
    this.store.setLivePilot(this.livePilot.state);
  }

  async start(): Promise<void> {
    console.log("Polymarket SAMMY Trader v0.9.1 — PAPER TWIN + ARMED REAL-MONEY PILOT");
    console.log(`Dashboard: http://${config.dashboardHost}:${config.dashboardPort}`);
    console.log(`Paper stake $${config.stakeUsd.toFixed(2)} | LIVE stake $${config.liveStakeUsd.toFixed(2)} | entry band ${(config.entryMinPrice * 100).toFixed(0)}-${(config.entryMaxPrice * 100).toFixed(0)}c`);
    console.log(`Real account mode: ${config.realAccountMode}${config.polymarketWalletAddress ? ` | ${config.polymarketWalletAddress.slice(0, 6)}…${config.polymarketWalletAddress.slice(-4)}` : ""}`);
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
      const approvals = await this.liveTrader.approvalState();
      if (!approvals.isFullyApproved) {
        throw new Error(`Trading approvals are incomplete (ERC20 ${approvals.missingErc20}, ERC1155 ${approvals.missingErc1155}). Run npm run live:setup before starting LIVE mode.`);
      }
      const openOrders = await this.liveTrader.openOrderCount();
      if (openOrders > 0) throw new Error(`Live startup blocked: ${openOrders} existing open order(s) found. Cancel/review them before starting SAMMY.`);
      const account = await this.liveAccount.sync();
      this.store.setRealAccount(account);
      if (!account.connected) throw new Error(`Live startup account sync failed: ${account.error ?? "unknown"}`);
      if (account.geoblock?.blocked !== false) throw new Error("Live startup geoblock status is not clear");
      this.store.log({ action: "LIVE_READY", reason: `SDK connected to ${this.liveTrader.maskedWallet}; pilot starts DISARMED`, gate: "live_startup" });
    }

    this.ref.connect();
    this.publishPortfolio();
    void this.timeSyncLoop();
    void this.resolutionLoop();
    void this.realAccountLoop();

    while (!this.stopped) {
      try {
        const market = await discoverEth5m(Math.floor(this.clock.nowSec()));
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
      const externalActive = activeExternalPositions(account, this.clock.nowMs());
      if (externalActive > 0) throw new Error(`${externalActive} active real position(s) already exist outside the SAMMY pilot`);
      if ((account.cashBalanceUsd ?? 0) + 1e-9 < config.liveStakeUsd + config.liveMinCashBufferUsd) {
        throw new Error(`Real cash $${(account.cashBalanceUsd ?? 0).toFixed(2)} is below stake+buffer $${(config.liveStakeUsd + config.liveMinCashBufferUsd).toFixed(2)}`);
      }
      if (config.liveRequireReadinessGate && !this.store.snapshot().liveReadiness.readyForTinyLivePilot) {
        throw new Error("Paper readiness gate has not passed");
      }
      this.livePilot.arm();
      this.publishPortfolio();
      this.store.log({ action: "LIVE_ARM", reason: `operator armed LIVE pilot at $${config.liveStakeUsd.toFixed(2)} per trade`, gate: "operator" });
      return { ok: true, message: "LIVE pilot armed" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.livePilot.disarm();
      this.publishPortfolio();
      return { ok: false, message };
    }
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
    const bid = this.currentBook.quotes[p.side].bid;
    const result = await this.executeLiveExit(this.currentMarket, p, bid, "operator emergency flatten", "operator_flatten");
    return result ? { ok: true, message: "Flatten order matched" } : { ok: false, message: "Flatten did not match; SAMMY will not pretend the position is closed" };
  }

  stop(): void {
    this.stopped = true;
    this.ref.close();
    this.livePilot.disarm();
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
        wins: stats.wins, losses: stats.losses, trades: stats.trades,
        maxDrawdownUsd: this.portfolio.maxDrawdownUsd,
        dailyLossRemainingUsd: Math.max(0, config.maxDailyLossUsd + Math.min(0, this.portfolio.realizedPnlUsd)),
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
    const book = new ClobMarketFeed(market);
    this.currentMarket = market;
    this.currentBook = book;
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

    this.journal.write("market_start", { version: 9, ...market });
    this.store.patch({ market, remainingSeconds: market.endSec - this.clock.nowSec(), timeSync: this.clock.status });

    while (!this.stopped) {
      const loopStart = Date.now();
      const nowMs = this.clock.nowMs();
      const nowSec = nowMs / 1000;
      const remaining = Math.max(0, market.endSec - nowSec);
      const latestTwap = this.ref.latestTwap;
      const latestRaw = this.ref.latestRawSpot;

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
      if (brain) {
        this.llm.maybeAnalyze(market, remaining, brain, book.quotes);
        brain = buildChartBrain(rawHist, latestTwap?.value, openTick?.value, remaining, this.llm.opinion);
      }

      const timeHealthy = this.clock.status.healthy;
      const feedsReady = Boolean(timeHealthy && !referenceInvalid && openTick && rawOpenTick && this.ref.hasFreshTwap && this.ref.hasFreshRawSpot && book.isConnected);
      let decision = decideSammy(brain, book.quotes, remaining, feedsReady);
      if (this.store.snapshot().paused) decision = { action: "WAIT", reason: "operator paused new entries", gate: "paused" };

      // Real position management is independent from paper state and remains active even when PAUSED/DISARMED/KILLED.
      const liveOpen = this.livePilot.openPosition;
      if (liveOpen && liveOpen.market === market.slug) {
        const liveBid = book.quotes[liveOpen.side].bid;
        this.livePilot.updateMark(liveBid);
        const marked = this.livePilot.openPosition;
        const sig = exitSignal(liveOpen.side, liveOpen.openedAt, liveOpen.requestedStakeUsd, marked?.currentValueUsd, brain, nowMs);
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
        const bid = book.quotes[openPosition.side].bid;
        this.portfolio.markToMarket(bid);
        const sig = exitSignal(openPosition.side, openPosition.openedAt, openPosition.stakeUsd, this.portfolio.openPosition?.currentValueUsd, brain, nowMs);
        if (sig.reason && sig.gate && remaining >= config.minExitSecondsRemaining) {
          if (exitCandidateKey === sig.gate) exitCount += 1;
          else { exitCandidateKey = sig.gate; exitCount = 1; }
          if (exitCount >= sig.requiredTicks) {
            const sell = await simulateTakerSell(market, openPosition.side, openPosition.shares, bid);
            if (sell.executable) {
              const closed = this.portfolio.exit(openPosition.id, sell.netProceedsUsd, sell.averageFillPrice, sig.reason);
              if (closed) {
                this.journal.write("paper_exit", { version: 9, market: market.slug, positionId: closed.id, side: closed.side, reason: sig.reason, sell, realizedPnlUsd: closed.realizedPnlUsd });
                if (config.realAccountMode === "shadow") {
                  this.recordLiveShadowIntent({
                    id: `shadow-sell-${closed.id}`, createdAt: new Date().toISOString(), market: market.slug, conditionId: market.conditionId,
                    side: closed.side, action: "WOULD_SELL", tokenId: closed.side === "Up" ? market.upTokenId : market.downTokenId,
                    requestedShares: openPosition.shares, expectedPrice: sell.averageFillPrice, expectedProceedsUsd: sell.netProceedsUsd,
                    remainingSeconds: remaining, reason: sig.reason, status: "SHADOW_ONLY",
                  });
                }
                this.store.log({ market: market.slug, remaining, side: closed.side, ask: closed.exitPrice, action: "EXIT", reason: `${sig.reason}; realized ${closed.realizedPnlUsd! >= 0 ? "+" : ""}$${closed.realizedPnlUsd!.toFixed(2)}`, gate: sig.gate });
                console.log(`>>> PAPER EXIT ${closed.side} @ ${cents(sell.averageFillPrice)} | P/L $${closed.realizedPnlUsd?.toFixed(2)} | ${sig.reason} <<<`);
                this.publishPortfolio();
              }
            } else {
              this.store.count("exit_execution_reject");
              this.store.log({ market: market.slug, remaining, side: openPosition.side, action: "EXIT_REJECT", reason: sell.reason ?? "exit execution rejected", gate: sell.rejectCategory });
            }
            exitCount = 0; exitCandidateKey = "";
          }
        } else { exitCount = 0; exitCandidateKey = ""; }
      } else if (!openPosition && decision.action.startsWith("PAPER_BUY") && this.portfolio.canEnter()) {
        if (candidateAction === decision.action) candidateCount += 1;
        else { candidateAction = decision.action; candidateCount = 1; }
        const requiredConfirmTicks = decision.gate === "early_lock_candidate" ? config.earlyLockConfirmTicks : config.confirmTicks;
        if (candidateCount < requiredConfirmTicks) {
          const label = decision.gate === "early_lock_candidate" ? "EARLY LOCK" : "late";
          decision = { ...decision, action: "WAIT", confirmations: candidateCount, reason: `confirming ${label} ${decision.side} setup ${candidateCount}/${requiredConfirmTicks}`, gate: decision.gate === "early_lock_candidate" ? "early_lock_confirmation" : "confirmation" };
        } else {
          const side = decision.side!;
          const exec = await simulateTakerBuy(market, side, config.stakeUsd, decision.ask);
          if (exec.executable) {
            const position: PaperPosition = {
              id: positionId(market.slug, side), market: market.slug, conditionId: market.conditionId,
              side, openedAt: new Date(this.clock.nowMs()).toISOString(), remainingAtEntry: remaining,
              stakeUsd: exec.principalUsd, shares: exec.netShares,
              entryAveragePrice: exec.averageFillPrice, entryEffectivePrice: exec.effectivePricePerNetShare,
              entryFeeUsd: exec.feeUsdEquivalent, entryScore: decision.score ?? 0, safetyRatio: brain?.safetyRatio,
              entryMode: decision.gate === "early_lock_candidate" ? "early_lock" : "normal_late",
              chartBrain: structuredClone(brain!), llmOpinion: this.llm.opinion, status: "OPEN", currentBid: book.quotes[side].bid,
            };
            this.portfolio.enter(position);
            this.journal.write("paper_entry", { version: 9, ...position, execution: exec });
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
            if (config.realAccountMode === "live") {
              await this.tryLiveBuy(market, side, remaining, decision, book);
            }
            this.publishPortfolio();
          } else {
            this.store.count(`entry_reject_${exec.rejectCategory ?? "unknown"}`);
            this.store.log({ market: market.slug, remaining, side, ask: decision.ask, action: "ENTRY_REJECT", reason: exec.reason ?? "execution validation rejected", gate: exec.rejectCategory });
          }
          candidateAction = undefined;
          candidateCount = 0;
        }
      } else {
        if (decision.action !== candidateAction && candidateCount > 0) this.store.count("confirmation_reset");
        candidateAction = undefined;
        candidateCount = 0;
      }

      const decisionKey = `${decision.action}:${decision.gate}:${decision.side ?? ""}:${Math.round(remaining)}`;
      if (decisionKey !== lastDecisionKey && (decision.action !== "WAIT" || ["confirmation", "price_band", "indecision", "strike_safety", "chart_score", "twap_side"].includes(decision.gate))) {
        this.store.log({ market: market.slug, remaining, side: decision.side, ask: decision.ask, action: decision.action, reason: decision.reason, gate: decision.gate });
        lastDecisionKey = decisionKey;
      }
      if (decision.gate) this.store.count(decision.gate);

      this.publishPortfolio();
      const diag = this.ref.diagnostics;
      this.store.patch({
        market, remainingSeconds: remaining, openTwap: openTick?.value, currentTwap: latestTwap?.value,
        currentRaw: latestRaw?.value, rawOpen: rawOpenTick?.value, quotes: structuredClone(book.quotes),
        chartBrain: brain, llmOpinion: this.llm.opinion, decision,
        timeSync: this.clock.status,
        feedHealth: {
          clobConnected: book.isConnected, twapFresh: this.ref.hasFreshTwap, rawFresh: this.ref.hasFreshRawSpot,
          twapAgeMs: diag.twapAgeMs, rawAgeMs: diag.rawSpotAgeMs, watchdogTrips: diag.watchdogTripCount,
        },
        openPosition: this.portfolio.openPosition, recentTrades: this.portfolio.recent(),
        rawSeries: rawHist.slice(-360).map((x) => ({ tsMs: x.tsMs, value: x.value })),
        twapSeries: twapHist.slice(-360).map((x) => ({ tsMs: x.tsMs, value: x.value })),
        candles15s: brain?.candles15s ?? [], livePilot: this.livePilot.state,
      });

      this.journal.write("sammy_tick", {
        version: 9, market: market.slug, remaining, openTick, rawOpenTick, latestTwap, latestRaw,
        quotes: book.quotes, brain, llmOpinion: this.llm.opinion, decision,
        openPosition: this.portfolio.openPosition, livePosition: this.livePilot.openPosition,
      });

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
        return;
      }

      await sleep(Math.max(50, 1000 - (Date.now() - loopStart)));
    }
  }

  private async tryLiveBuy(market: MarketInfo, side: SideName, remaining: number, decision: SammyDecision, book: ClobMarketFeed): Promise<void> {
    if (!this.liveTrader) return;
    const state = this.livePilot.state;
    const reasons: string[] = [];
    if (!state.armed) reasons.push("live pilot is DISARMED");
    if (state.killSwitch) reasons.push("kill switch active");
    if (state.startedPilotTrades >= config.livePilotMaxTrades) reasons.push(`pilot cap ${config.livePilotMaxTrades} reached`);
    if (state.dailyRealizedPnlUsd <= -config.liveMaxDailyLossUsd) reasons.push("daily live loss cap reached");
    if (state.openPosition) reasons.push("SAMMY already has a live open position");
    if (!this.clock.status.healthy) reasons.push("Polymarket clock sync unhealthy");
    if (!this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot || !book.isConnected) reasons.push("live feeds not fresh/connected");
    if (quoteAgeMs(book.quotes[side].receivedAtMs) > config.maxWsQuoteAgeMs) reasons.push(`WS quote stale (${quoteAgeMs(book.quotes[side].receivedAtMs).toFixed(0)}ms)`);
    if (config.liveRequireReadinessGate && !this.store.snapshot().liveReadiness.readyForTinyLivePilot) reasons.push("paper readiness gate not passed");

    if (reasons.length) {
      this.setLiveRisk(false, reasons);
      this.store.count("live_risk_block");
      return;
    }

    const tokenId = side === "Up" ? market.upTokenId : market.downTokenId;
    try {
      const accountPromise = (this.liveAccount.snapshot.syncAgeMs ?? Infinity) < Math.max(2_000, config.realAccountPollSeconds * 1000)
        ? Promise.resolve(this.liveAccount.snapshot)
        : this.liveAccount.sync();
      const [account, exec, sdkPrice, openOrders, existingShares] = await withTimeout(Promise.all([
        accountPromise,
        simulateTakerBuy(market, side, config.liveStakeUsd),
        this.liveTrader.estimateBuyPrice(tokenId, config.liveStakeUsd),
        this.liveTrader.openOrderCount(),
        this.liveTrader.positionShares(tokenId),
      ]), config.executionTimeoutMs, "live preflight");
      this.store.setRealAccount(account);
      if (!account.connected) reasons.push(`account sync failed: ${account.error ?? "unknown"}`);
      if (account.geoblock?.blocked !== false) reasons.push("geoblock is blocked or unknown");
      if ((account.cashBalanceUsd ?? 0) + 1e-9 < config.liveStakeUsd + config.liveMinCashBufferUsd) reasons.push(`cash $${(account.cashBalanceUsd ?? 0).toFixed(2)} < stake+buffer $${(config.liveStakeUsd + config.liveMinCashBufferUsd).toFixed(2)}`);
      if (openOrders > 0) reasons.push(`${openOrders} real open order(s) already exist`);
      const externalActive = activeExternalPositions(account, this.clock.nowMs());
      if (externalActive > 0) reasons.push(`${externalActive} active real position(s) already exist outside the SAMMY pilot`);
      if (existingShares > 0.0001) reasons.push(`account already holds ${existingShares.toFixed(4)} shares of target token`);
      if (!exec.executable) reasons.push(`live depth validation: ${exec.reason ?? "rejected"}`);
      const slippage = config.liveMaxSlippageCents / 100;
      if (exec.executable && Math.abs(sdkPrice - exec.highestAskUsed) > slippage + 1e-9) reasons.push(`SDK/REST worst-fill disagreement ${(Math.abs(sdkPrice - exec.highestAskUsed) * 100).toFixed(1)}c > ${config.liveMaxSlippageCents.toFixed(1)}c`);
      if (sdkPrice > config.entryMaxPrice + 1e-9) reasons.push(`SDK FOK estimate ${(sdkPrice * 100).toFixed(1)}c > SAMMY max ${(config.entryMaxPrice * 100).toFixed(0)}c`);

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
      if (quoteAgeMs(book.quotes[side].receivedAtMs) > config.maxWsQuoteAgeMs || !this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot) {
        this.setLiveRisk(false, ["market data became stale during live preflight"]);
        return;
      }
      const maxPrice = Math.min(config.entryMaxPrice, Math.max(exec.highestAskUsed, sdkPrice) + slippage);
      this.setLiveRisk(true, [`fresh depth OK`, `cash OK`, `geo clear`, `no open order/position`, `maxPrice ${(maxPrice * 100).toFixed(1)}c`]);

      let liveExec = exec;
      let result = await this.liveTrader.placeBuy(tokenId, config.liveStakeUsd, maxPrice);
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
        if (!this.ref.hasFreshTwap || !this.ref.hasFreshRawSpot || !book.isConnected) retryReasons.push("live feeds became stale/disconnected");

        if (retryReasons.length) {
          this.setLiveRisk(false, retryReasons);
          this.store.log({ market: market.slug, remaining: retryRemaining, side, action: "LIVE_FOK_RETRY_ABORT", reason: retryReasons.join("; "), gate: "live_order" });
          return;
        }

        const [retryExec, retrySdkPrice, retryOpenOrders, retryExistingShares] = await withTimeout(Promise.all([
          simulateTakerBuy(market, side, config.liveStakeUsd),
          this.liveTrader.estimateBuyPrice(tokenId, config.liveStakeUsd),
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
        if (retrySdkPrice > config.entryMaxPrice + 1e-9) {
          retryReasons.push(`SDK FOK estimate ${(retrySdkPrice * 100).toFixed(1)}c > SAMMY max ${(config.entryMaxPrice * 100).toFixed(0)}c`);
        }

        if (retryReasons.length || !retryExec.executable) {
          this.setLiveRisk(false, retryReasons.length ? retryReasons : ["live FOK retry preflight rejected"]);
          this.store.log({ market: market.slug, remaining: retryRemaining, side, action: "LIVE_FOK_RETRY_ABORT", reason: retryReasons.join("; "), gate: "live_order" });
          return;
        }

        if (Date.now() - retryStartedAt > config.liveFokRetryMaxTotalMs) break;

        const retryMaxPrice = Math.min(
          config.entryMaxPrice,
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

        result = await this.liveTrader.placeBuy(tokenId, config.liveStakeUsd, retryMaxPrice);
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
      const actualSpend = config.liveStakeUsd;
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
        openedAt: new Date(this.clock.nowMs()).toISOString(), remainingAtEntry: remaining, requestedStakeUsd: config.liveStakeUsd,
        estimatedShares: liveExec.netShares, actualShares, actualSpendUsd: actualSpend,
        entryPriceEstimate: entryPrice,
        entryScore: decision.score ?? 0,
        entryMode: decision.gate === "early_lock_candidate" ? "early_lock" : "normal_late",
        safetyRatio: this.store.snapshot().chartBrain?.safetyRatio,
        orderId: result.orderId, orderStatus: result.status, status: "OPEN",
        currentBid: book.quotes[side].bid,
      });
      this.journal.write("live_entry", { version: 9, market: market.slug, conditionId: market.conditionId, side, remaining, tokenId, requestedStakeUsd: config.liveStakeUsd, actualSpendUsd: actualSpend, clobMakingAmountUsd, actualShares, entryPrice, orderId: result.orderId, orderStatus: result.status, risk: this.livePilot.state.lastRiskCheck });
      this.store.log({ market: market.slug, remaining, side, ask: entryPrice, action: `LIVE_BUY_${side.toUpperCase()}`, reason: `REAL FOK matched $${actualSpend.toFixed(2)} -> ${actualShares.toFixed(4)} shares @ ${cents(entryPrice)}; ${decision.reason}`, gate: "live_order" });
      console.log(`>>> REAL BUY ${side} | $${actualSpend.toFixed(2)} | ${actualShares.toFixed(4)} shares | ${cents(entryPrice)} | order ${result.orderId} <<<`);
      this.publishPortfolio();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.livePilot.setOrderError(msg);
      this.setLiveRisk(false, [msg]);
      this.publishPortfolio();
      this.store.log({ market: market.slug, remaining, side, action: "LIVE_ERROR", reason: msg, gate: "live_order" });
    }
  }

  private async executeLiveExit(market: MarketInfo, position: LivePilotPosition, wsBid: number | undefined, reason: string, gate: string): Promise<boolean> {
    if (!this.liveTrader) return false;
    try {
      const storedShares = position.actualShares ?? position.estimatedShares;
      const accountShares = await this.liveTrader.positionShares(position.tokenId).catch(() => 0);
      const shares = accountShares > 0 ? Math.min(storedShares, accountShares) : storedShares;
      if (!(shares > 0)) throw new Error("No live shares available to exit");
      const sell = await simulateTakerSell(market, position.side, shares, wsBid);
      if (!sell.executable) {
        this.store.count("live_exit_preflight_reject");
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_WAIT", reason: sell.reason ?? "sell depth rejected", gate: sell.rejectCategory });
        return false;
      }
      const minPrice = Math.max(0.01, sell.lowestBidUsed - config.liveMaxSlippageCents / 100);
      const result = await this.liveTrader.placeSell(position.tokenId, shares, minPrice);
      if (!result.ok) {
        const msg = result.message ?? result.code ?? "live sell rejected";
        this.livePilot.setOrderError(msg);
        if (result.ambiguous) this.livePilot.kill();
        this.publishPortfolio();
        this.store.log({ market: market.slug, side: position.side, action: "LIVE_SELL_REJECT", reason: msg, gate: result.ambiguous ? "live_ambiguous" : gate });
        return false;
      }
      const proceeds = (result.takingAmount ?? 0) > 0 ? (result.takingAmount ?? sell.netProceedsUsd) : sell.netProceedsUsd;
      const avg = shares > 0 ? proceeds / shares : sell.averageFillPrice;
      const closed = this.livePilot.exit(position.id, { reason, orderId: result.orderId, orderStatus: result.status, price: avg, estimatedProceedsUsd: sell.netProceedsUsd, actualProceedsUsd: proceeds });
      this.journal.write("live_exit", { version: 9, market: market.slug, conditionId: market.conditionId, side: position.side, shares, proceeds, averagePrice: avg, reason, orderId: result.orderId, orderStatus: result.status, realizedPnlUsd: closed.realizedPnlUsd });
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT", reason: `${reason}; REAL P/L ${closed.realizedPnlUsd! >= 0 ? "+" : ""}$${closed.realizedPnlUsd!.toFixed(2)}`, gate });
      console.log(`>>> REAL EXIT ${position.side} | ${shares.toFixed(4)} shares | proceeds $${proceeds.toFixed(2)} | P/L $${closed.realizedPnlUsd?.toFixed(2)} <<<`);
      this.publishPortfolio();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.livePilot.setOrderError(msg);
      this.store.log({ market: market.slug, side: position.side, action: "LIVE_EXIT_ERROR", reason: msg, gate });
      this.publishPortfolio();
      return false;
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

        const paperUnresolved = this.portfolio.unresolvedPositions();
        const liveUnresolved = this.livePilot.unresolvedPositions();
        const markets = new Map<string, { conditionId: string }>();
        for (const p of paperUnresolved) if (!markets.has(p.market)) markets.set(p.market, { conditionId: p.conditionId });
        for (const p of liveUnresolved) if (!markets.has(p.market)) markets.set(p.market, { conditionId: p.conditionId });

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
            this.journal.write("official_resolution", { version: 9, market: marketSlug, conditionId: sample.conditionId, officialOutcome: result.outcome, source: "Gamma closed market outcomePrices", evidence: result.evidence, paperAffected: paperAffected.length, liveAffected: liveAffected.length });

            for (const p of paperAffected) {
              if (p.exitReason === "official_resolution") this.store.log({ market: marketSlug, side: p.side, action: "RESOLVED", reason: `paper official ${result.outcome}; P/L ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)}`, gate: "official_resolution" });
              else if (p.exitEvaluation === "SAVED_LOSS") this.store.log({ market: marketSlug, side: p.side, action: "EXIT_VERDICT", reason: `SAVED LOSS: exited ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)} vs hold ${p.holdPnlUsd! >= 0 ? "+" : ""}$${p.holdPnlUsd!.toFixed(2)}`, gate: "saved_loss" });
              else if (p.exitEvaluation === "PREMATURE_EXIT") this.store.log({ market: marketSlug, side: p.side, action: "EXIT_VERDICT", reason: `PREMATURE EXIT: exited ${p.realizedPnlUsd! >= 0 ? "+" : ""}$${p.realizedPnlUsd!.toFixed(2)} vs hold ${p.holdPnlUsd! >= 0 ? "+" : ""}$${p.holdPnlUsd!.toFixed(2)}`, gate: "premature_exit" });
            }

            for (const p of liveAffected) {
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

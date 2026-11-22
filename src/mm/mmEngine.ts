import fs from "node:fs";
import path from "node:path";
import { discoverMarket, slugPrefix } from "../discovery.js";
import { officialOutcome } from "../resolution.js";
import { mm } from "./mmConfig.js";
import { BinancePrices } from "./priceFeed.js";
import { MarketMaker, settle, type MarketResult, type Side } from "./marketMaker.js";
import { MM_VERSION } from "./mmAccounting.js";
import { config } from "../config.js";

const DATA = "data";
const LEDGER = path.join(DATA, "mm-markets.ndjson");
const STATE = path.join(DATA, "mm-state.json");
type Pending = Omit<MarketResult, "outcome" | "pairs" | "pairedProfitUsd" | "unpairedSide" | "unpairedShares" | "unpairedPnlUsd" | "totalUsd"> & { endSec: number };
type FillSource = Pick<MarketResult, "slug" | "fills">;

export const eatDate = (ms: number) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);

/** Paper market-making lab: one simulated maker per coin on the live 5-minute market, settled on the official result. */
export class MmEngine {
  readonly prices = new BinancePrices(mm.assets);
  readonly makers = new Map<string, MarketMaker>();
  pending: Pending[] = [];
  results: MarketResult[] = [];
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  haltReason?: string;
  haltSnapshot?: { atMs: number; reason: string; worstCasePnlUsd: number; dailyWorstCasePnlUsd: number; committedCashUsd: number };
  private runStartedAt = Date.now();

  constructor() {
    fs.mkdirSync(DATA, { recursive: true });
    if (fs.existsSync(LEDGER)) for (const l of fs.readFileSync(LEDGER, "utf8").split("\n")) if (l.trim()) this.results.push(JSON.parse(l));
    if (fs.existsSync(STATE)) {
      const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
      if (Number.isFinite(state.evaluationStartedAtMs)) this.runStartedAt = state.evaluationStartedAtMs;
      if (typeof state.haltReason === "string") this.haltReason = state.haltReason;
      this.haltSnapshot = state.haltSnapshot;
      const known = new Set(this.results.map(r => r.slug));
      // A crash after appending settlement must never settle that slug twice.
      this.pending = [...(state.pending ?? []), ...(state.active ?? [])].filter((p: Pending) => !known.has(p.slug));
      this.pending = [...new Map(this.pending.map(p => [p.slug, p])).values()];
    }
  }

  start(): void {
    if (mm.unlimitedPaper && config.realAccountMode !== "off") throw new Error("Unlimited paper mode requires REAL_ACCOUNT_MODE=off");
    if (!mm.entryHedgeGuard) throw new Error("V3 evaluation requires the entry hedge-cost guard");
    if ([...this.results, ...this.pending].some(r => r.version !== MM_VERSION)) throw new Error("Legacy MM data: use a fresh v3 lab folder; history must not be mixed with corrected results.");
    if (mm.fairValue) throw new Error("Fair-value quoting disabled: Binance proxy has not been calibrated against Chainlink settlement. Use the guarded v3 candidate.");
    this.checkLimits();
    this.prices.start();
    for (const coin of mm.assets) void this.runCoin(coin);
    this.timer = setInterval(() => {
      if (this.stopped) return;
      this.checkLimits();
      for (const m of this.makers.values()) {
        if (this.haltReason) { m.end(); this.queueForSettlement(m); } else m.step();
      }
      this.save();
    }, 250);
    void this.settleLoop();
    console.log(`[mm] paper market making on ${mm.assets.map((a) => a.toUpperCase()).join(", ")} 5m: ${mm.quoteShares} shares per bid, pair edge >= ${mm.minPairEdge * 100}c, latency ${mm.latencyMs}ms`);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const m of this.makers.values()) { m.end(); this.queueForSettlement(m); }
    this.prices.stop(); this.save();
  }

  private queueForSettlement(m: MarketMaker): void {
    if (!this.pending.some(p => p.slug === m.market.slug) && !this.results.some(r => r.slug === m.market.slug)) {
      this.pending.push({ ...m.result(), endSec: m.market.endSec });
    }
  }

  /** Locked pairs retain their $1 payout; every unmatched share is valued at zero. */
  worstCasePnl(): number {
    let total = this.results.reduce((s, r) => s + r.totalUsd, 0);
    for (const p of this.pending) total += Math.min(p.up.shares, p.down.shares) - p.up.cost - p.down.cost;
    for (const m of this.makers.values()) if (!m.ended) total += m.worstCasePnl();
    return total;
  }

  private checkLimits(): void {
    if (this.haltReason) return; // Preserve the first trigger and its evidence.
    if (fs.existsSync("STOP_MM")) this.haltReason = "operator stop file";
    if (mm.unlimitedPaper) {
      if (this.haltReason) this.haltSnapshot = { atMs: Date.now(), reason: this.haltReason,
        worstCasePnlUsd: this.worstCasePnl(), dailyWorstCasePnlUsd: this.todayPnl(), committedCashUsd: this.inUseUsd() };
      return;
    }
    if (this.todayPnl() <= -mm.dailyLossLimitUsd) this.haltReason = "daily loss budget reached including inventory";
    if (this.worstCasePnl() <= -mm.maxRunLossUsd) this.haltReason = "evaluation loss budget reached (including outstanding orders and inventory)";
    if (Date.now() - this.runStartedAt >= 48 * 3600e3) this.haltReason = "48-hour evaluation expired";
    if (this.results.filter(r => r.fills.length).length >= mm.maxEvaluationMarkets) this.haltReason = "filled-market evaluation limit reached";
    const traded = this.results.filter(r => r.fills.length);
    if (traded.length >= 30 && traded.reduce((s, r) => s + r.totalUsd, 0) <= 0) this.haltReason = "rejected: nonpositive trading P&L after 30 filled markets";
    if (this.haltReason && !this.haltSnapshot) {
      // Do not fabricate original trigger values when reading an older persisted halt.
      this.haltSnapshot = { atMs: Date.now(), reason: this.haltReason,
        worstCasePnlUsd: this.worstCasePnl(), dailyWorstCasePnlUsd: this.todayPnl(), committedCashUsd: this.inUseUsd() };
    }
  }

  /** Today's paper P/L (EAT), including markets still waiting for their result at the worst case for the leftover. */
  todayPnl(): number {
    const d = eatDate(Date.now());
    let pnl = this.results.filter((r) => eatDate(r.startSec * 1000) === d).reduce((t, r) => t + r.totalUsd, 0);
    for (const p of this.pending) if (eatDate(p.startSec * 1000) === d) pnl += Math.min(p.up.shares, p.down.shares) - p.up.cost - p.down.cost;
    for (const m of this.makers.values()) if (!m.ended && eatDate(m.market.startSec * 1000) === d) pnl += m.worstCasePnl();
    return pnl;
  }

  /** Paper wallet: the starting balance plus every settled market's P/L. */
  balanceUsd(): number { return mm.paperBankrollUsd + this.results.reduce((t, r) => t + r.totalUsd, 0); }

  /** Money tied up now: shares bought in live markets and in markets still waiting for their result. */
  inUseUsd(): number {
    let t = 0;
    for (const m of this.makers.values()) if (!m.ended) t += m.inv.Up.cost + m.inv.Down.cost + m.orders.reduce((s, o) => s + (o.size - o.filled) * o.price, 0);
    for (const p of this.pending) t += p.up.cost + p.down.cost;
    return t;
  }

  canOpen = (reserveUsd = 0, riskIncreaseUsd = reserveUsd): boolean => !this.stopped && !this.haltReason
    && (mm.unlimitedPaper || (this.todayPnl() - riskIncreaseUsd > -mm.dailyLossLimitUsd
    && this.balanceUsd() - this.inUseUsd() >= reserveUsd
    && this.worstCasePnl() - riskIncreaseUsd > -mm.maxRunLossUsd));

  private async runCoin(coin: string): Promise<void> {
    const prefix = slugPrefix(coin, 300);
    while (!this.stopped) {
      let maker: MarketMaker | undefined;
      try {
        if (this.haltReason) { await sleep(1_000); continue; }
        const market = await discoverMarket(Math.floor(Date.now() / 1000), prefix);
        if (this.stopped) return;
        if (this.haltReason) { await sleep(1_000); continue; }
        if (this.pending.some((p) => p.slug === market.slug) || this.results.some((r) => r.slug === market.slug)) {
          await sleep(Math.max(1_000, market.endSec * 1000 - Date.now() + 500)); continue; // already done (restart)
        }
        // Fees and minimums come from the market itself; do not silently assume a category default.
        const response = await fetch(`${config.gammaBase}/events/slug/${market.slug}`, { signal: AbortSignal.timeout(5_000) });
        if (!response.ok) throw new Error(`Market constraints unavailable: HTTP ${response.status}`);
        const event: any = await response.json();
        const details = event.markets?.find((m: any) => m.conditionId === market.conditionId);
        const schedule = details?.feeSchedule;
        if (!(Number(details?.orderMinSize) > 0) || typeof details?.feesEnabled !== "boolean"
          || (details.feesEnabled && (!schedule || schedule.exponent !== 1 || schedule.takerOnly !== true || !Number.isFinite(Number(schedule.rate))))) {
          throw new Error("Unverified/unsupported market minimum or fee schedule; no quoting");
        }
        if (this.stopped) return;
        maker = new MarketMaker(market, coin, this.prices, this.canOpen);
        maker.setParameters(Number(details.orderMinSize), details.feesEnabled ? Number(schedule.rate) : 0);
        const eventFile = path.join(DATA, `mm-events-${market.slug}.ndjson`);
        const record = (e: unknown) => { if (mm.recordEvents) fs.appendFileSync(eventFile, JSON.stringify({ receivedAtMs: Date.now(), version: MM_VERSION, event: e }) + "\n"); };
        maker.feed.onRawMessage = raw => record({ type: "market_stream", raw });
        maker.onEvent = e => record({ action: e, binance: this.prices.last(coin) });
        maker.onInventoryChange = () => this.save();
        record({ type: "start", market, settings: mm, marketParameters: details.feeSchedule, minimum: details.orderMinSize });
        this.makers.set(coin, maker);
        this.save();
        await sleep(Math.max(0, market.endSec * 1000 - Date.now()));
        maker.end();
        this.queueForSettlement(maker);
        this.save();
      } catch (err) {
        console.error(`[mm] ${coin}: ${err instanceof Error ? err.message : String(err)}`);
        maker?.end();
        if (maker) { this.queueForSettlement(maker); this.save(); }
        await sleep(3_000);
      }
    }
  }

  /** Every 15s: settle ended markets once Polymarket has published the official result. */
  private async settleLoop(): Promise<void> {
    while (!this.stopped) {
      for (const p of [...this.pending]) {
        if (Date.now() / 1000 < p.endSec + 20) continue;
        const atStake = p.up.shares > 0 || p.down.shares > 0;
        let outcome: Side | undefined;
        if (atStake) {
          try { outcome = (await officialOutcome(p.slug, p.conditionId)).outcome; } catch (err) { console.error(`[mm] result ${p.slug}: ${err instanceof Error ? err.message : String(err)}`); }
          if (!outcome) continue;
        }
        const { endSec, ...rest } = p;
        const r = settle(rest, outcome);
        r.settledAtMs = Date.now();
        this.results.push(r);
        fs.appendFileSync(LEDGER, JSON.stringify(r) + "\n");
        this.pending = this.pending.filter((x) => x.slug !== p.slug);
        this.save();
        if (atStake) console.log(`[mm] ${r.slug} ${r.outcome}: ${r.fills.length} fills, pairs ${r.pairs.toFixed(0)}, total ${r.totalUsd >= 0 ? "+" : ""}${r.totalUsd.toFixed(2)}`);
      }
      await sleep(15_000);
    }
  }

  private save(): void {
    const pendingSlugs = new Set(this.pending.map(p => p.slug));
    const active = [...this.makers.values()].filter(m => !m.ended && !pendingSlugs.has(m.market.slug)).map(m => ({ ...m.result(), endSec: m.market.endSec }));
    fs.writeFileSync(STATE + ".tmp", JSON.stringify({ version: MM_VERSION, unlimitedPaper: mm.unlimitedPaper, evaluationStartedAtMs: this.runStartedAt, pending: this.pending, active, haltReason: this.haltReason, haltSnapshot: this.haltSnapshot }));
    fs.renameSync(STATE + ".tmp", STATE);
  }

  /** Totals for a set of settled markets. */
  static totals(rs: MarketResult[]) {
    const fills = rs.flatMap((r) => r.fills);
    const markout = (key: "markout5" | "markout30") => {
      const xs = fills.filter(f => f.kind !== "hedge" && Number.isFinite(f[key]));
      const shares = xs.reduce((s, f) => s + f.shares, 0);
      return shares > 0 ? xs.reduce((s, f) => s + f[key]! * f.shares, 0) / shares * 100 : undefined;
    };
    return {
      markets: rs.length,
      marketsFilled: rs.filter((r) => r.fills.length).length,
      fills: fills.length,
      sharesBought: Number(fills.reduce((t, f) => t + f.shares, 0).toFixed(1)),
      throughFills: fills.filter((f) => f.kind === "through").length,
      hedges: fills.filter((f) => f.kind === "hedge").length,
      hedgeShares: Number(rs.reduce((t, r) => t + (r.hedgeShares ?? 0), 0).toFixed(1)),
      hedgeFeeUsd: Number(rs.reduce((t, r) => t + (r.hedgeFeeUsd ?? 0), 0).toFixed(2)),
      pairs: Number(rs.reduce((t, r) => t + r.pairs, 0).toFixed(1)),
      pairedProfitUsd: Number(rs.reduce((t, r) => t + r.pairedProfitUsd, 0).toFixed(2)),
      unpairedPnlUsd: Number(rs.reduce((t, r) => t + r.unpairedPnlUsd, 0).toFixed(2)),
      /** The leftover at market value 15s before the end: total with this instead of the result = skill without the coin-flip. */
      leftoverMarkUsd: Number(rs.reduce((t, r) => t + (r.leftoverMarkUsd ?? 0), 0).toFixed(2)),
      totalAtMarkUsd: Number(rs.reduce((t, r) => t + r.pairedProfitUsd + (r.version === MM_VERSION ? 0 : r.rebateUsd) + (r.leftoverMarkUsd ?? 0), 0).toFixed(2)),
      rebateUsd: Number(rs.reduce((t, r) => t + r.rebateUsd, 0).toFixed(2)),
      totalUsd: Number(rs.reduce((t, r) => t + r.totalUsd, 0).toFixed(2)),
      tradingPnlUsd: Number(rs.reduce((t, r) => t + (r.tradingPnlUsd ?? r.totalUsd - r.rebateUsd), 0).toFixed(2)),
      worstMarketUsd: rs.length ? Number(Math.min(...rs.map((r) => r.totalUsd)).toFixed(2)) : 0,
      bestMarketUsd: rs.length ? Number(Math.max(...rs.map((r) => r.totalUsd)).toFixed(2)) : 0,
      avgMarkout5c: markout("markout5"),
      avgMarkout30c: markout("markout30"),
    };
  }

  snapshot() {
    const today = eatDate(Date.now());
    const live = [...this.makers.entries()].filter(([, m]) => !m.ended || this.pending.some(p => p.slug === m.market.slug)).map(([coin, m]) => {
      const up = m.feed.best(m.token.Up);
      return {
        coin, slug: m.market.slug, remainingSec: Math.max(0, Math.round(m.market.endSec - Date.now() / 1000)), ended: m.ended, note: m.note,
        book: { upBid: up.bid, upAsk: up.ask, lagMs: Math.round(m.feed.lagMs), healthy: m.feed.healthy() },
        binance: { last: this.prices.last(coin)?.p, move2sBps: Number(this.prices.moveBps(coin, 2_000).toFixed(2)) },
        orders: m.orders.map((o) => ({ side: o.side, price: o.price, size: o.size, filled: Number(o.filled.toFixed(2)), queueAhead: Math.round(o.queueAhead), state: o.cancelAt ? "cancelling" : o.active ? "live" : "placing" })),
        inventory: { Up: { shares: Number(m.inv.Up.shares.toFixed(2)), avg: m.inv.Up.shares ? Number((m.inv.Up.cost / m.inv.Up.shares).toFixed(3)) : null }, Down: { shares: Number(m.inv.Down.shares.toFixed(2)), avg: m.inv.Down.shares ? Number((m.inv.Down.cost / m.inv.Down.shares).toFixed(3)) : null } },
        fills: m.fills.length, rebateUsd: Number(m.rebateUsd.toFixed(3)), pulls: m.pulls, hedgeShares: Number(m.hedgeShares.toFixed(1)),
      };
    });
    const todays = this.results.filter((r) => eatDate(r.startSec * 1000) === today);
    // Select one authoritative fill list per market. A maker remains in memory after settlement.
    const fillsByMarket = new Map<string, FillSource>();
    for (const r of this.results) fillsByMarket.set(r.slug, { slug: r.slug, fills: r.fills });
    for (const p of this.pending) if (!fillsByMarket.has(p.slug)) fillsByMarket.set(p.slug, { slug: p.slug, fills: p.fills });
    for (const m of this.makers.values()) if (!fillsByMarket.has(m.market.slug)) fillsByMarket.set(m.market.slug, { slug: m.market.slug, fills: m.fills });
    return {
      now: new Date().toISOString(), paperOnly: true, version: MM_VERSION, haltReason: this.haltReason, haltSnapshot: this.haltSnapshot,
      risk: { unlimitedPaper: mm.unlimitedPaper, worstCasePnlUsd: this.worstCasePnl(), dailyLossBudget: mm.unlimitedPaper ? null : mm.dailyLossLimitUsd, runLossBudget: mm.unlimitedPaper ? null : mm.maxRunLossUsd, maxFilledMarkets: mm.unlimitedPaper ? null : mm.maxEvaluationMarkets },
      wallet: { startUsd: mm.paperBankrollUsd, balanceUsd: Number(this.balanceUsd().toFixed(2)), inUseUsd: Number(this.inUseUsd().toFixed(2)) },
      config: { label: mm.label, fairValue: mm.fairValue ? { edge: mm.fvEdge, riskMult: mm.fvRiskMult, riskSec: mm.fvRiskSec } : null, quoteOffsetTicks: mm.quoteOffsetTicks, hedge: mm.hedgeEnabled ? { atShares: mm.hedgeAtShares, afterMs: mm.hedgeAfterMs, beforeEndSec: mm.hedgeBeforeEndSec } : null, assets: mm.assets, quoteShares: mm.quoteShares, minPairEdge: mm.minPairEdge, maxUnpairedShares: mm.maxUnpairedShares, latencyMs: mm.latencyMs, pullBps: mm.pullBps, band: [mm.minPrice, mm.maxPrice], stopBeforeEndSec: mm.stopBeforeEndSec, dailyLossLimitUsd: mm.dailyLossLimitUsd },
      live,
      pending: this.pending.map((p) => ({ slug: p.slug, fills: p.fills.length, up: p.up, down: p.down })),
      today: { date: today, ...MmEngine.totals(todays), byCoin: Object.fromEntries(mm.assets.map((c) => [c, MmEngine.totals(todays.filter((r) => r.coin === c))])) },
      allTime: MmEngine.totals(this.results),
      recentMarkets: this.results.slice(-25).reverse().map(({ fills, ...r }) => ({ ...r, fills: fills.length })),
      recentFills: [...fillsByMarket.values()].flatMap(r => r.fills.map(f => ({ ...f, slug: r.slug }))).sort((a, b) => b.tsMs - a.tsMs).slice(0, 30),
    };
  }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

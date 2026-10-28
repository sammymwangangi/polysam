import fs from "node:fs";
import path from "node:path";
import { discoverMarket, slugPrefix } from "../discovery.js";
import { officialOutcome } from "../resolution.js";
import { mm } from "./mmConfig.js";
import { BinancePrices } from "./priceFeed.js";
import { MarketMaker, settle, type MarketResult, type Side } from "./marketMaker.js";

const DATA = "data";
const LEDGER = path.join(DATA, "mm-markets.ndjson");
const STATE = path.join(DATA, "mm-state.json");
type Pending = Omit<MarketResult, "outcome" | "pairs" | "pairedProfitUsd" | "unpairedSide" | "unpairedShares" | "unpairedPnlUsd" | "totalUsd"> & { endSec: number };

export const eatDate = (ms: number) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);

/** Paper market-making lab: one simulated maker per coin on the live 5-minute market, settled on the official result. */
export class MmEngine {
  readonly prices = new BinancePrices(mm.assets);
  readonly makers = new Map<string, MarketMaker>();
  pending: Pending[] = [];
  results: MarketResult[] = [];
  private stopped = false;

  constructor() {
    fs.mkdirSync(DATA, { recursive: true });
    if (fs.existsSync(LEDGER)) for (const l of fs.readFileSync(LEDGER, "utf8").split("\n")) if (l.trim()) this.results.push(JSON.parse(l));
    if (fs.existsSync(STATE)) this.pending = JSON.parse(fs.readFileSync(STATE, "utf8")).pending ?? [];
  }

  start(): void {
    this.prices.start();
    for (const coin of mm.assets) void this.runCoin(coin);
    setInterval(() => { for (const m of this.makers.values()) m.step(); }, 250);
    void this.settleLoop();
    console.log(`[mm] paper market making on ${mm.assets.map((a) => a.toUpperCase()).join(", ")} 5m: ${mm.quoteShares} shares per bid, pair edge >= ${mm.minPairEdge * 100}c, latency ${mm.latencyMs}ms`);
  }

  stop(): void { this.stopped = true; for (const m of this.makers.values()) m.end(); this.prices.stop(); this.save(); }

  /** Today's paper P/L (EAT), including markets still waiting for their result at the worst case for the leftover. */
  todayPnl(): number {
    const d = eatDate(Date.now());
    return this.results.filter((r) => eatDate(r.startSec * 1000) === d).reduce((t, r) => t + r.totalUsd, 0);
  }

  /** Paper wallet: the starting balance plus every settled market's P/L. */
  balanceUsd(): number { return mm.paperBankrollUsd + this.results.reduce((t, r) => t + r.totalUsd, 0); }

  /** Money tied up now: shares bought in live markets and in markets still waiting for their result. */
  inUseUsd(): number {
    let t = 0;
    for (const m of this.makers.values()) if (!m.ended) t += m.inv.Up.cost + m.inv.Down.cost;
    for (const p of this.pending) t += p.up.cost + p.down.cost;
    return t;
  }

  canOpen = (): boolean => this.todayPnl() > -mm.dailyLossLimitUsd && this.balanceUsd() - this.inUseUsd() >= mm.quoteShares;

  private async runCoin(coin: string): Promise<void> {
    const prefix = slugPrefix(coin, 300);
    while (!this.stopped) {
      let maker: MarketMaker | undefined;
      try {
        const market = await discoverMarket(Math.floor(Date.now() / 1000), prefix);
        if (this.pending.some((p) => p.slug === market.slug) || this.results.some((r) => r.slug === market.slug)) {
          await sleep(Math.max(1_000, market.endSec * 1000 - Date.now() + 500)); continue; // already done (restart)
        }
        maker = new MarketMaker(market, coin, this.prices, this.canOpen);
        this.makers.set(coin, maker);
        await sleep(Math.max(0, market.endSec * 1000 - Date.now()));
        maker.end();
        this.pending.push({ ...maker.result(), endSec: market.endSec });
        this.save();
      } catch (err) {
        console.error(`[mm] ${coin}: ${err instanceof Error ? err.message : String(err)}`);
        maker?.end();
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
    fs.writeFileSync(STATE + ".tmp", JSON.stringify({ pending: this.pending }));
    fs.renameSync(STATE + ".tmp", STATE);
  }

  /** Totals for a set of settled markets. */
  static totals(rs: MarketResult[]) {
    const fills = rs.flatMap((r) => r.fills);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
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
      totalAtMarkUsd: Number(rs.reduce((t, r) => t + r.pairedProfitUsd + r.rebateUsd + (r.leftoverMarkUsd ?? 0), 0).toFixed(2)),
      rebateUsd: Number(rs.reduce((t, r) => t + r.rebateUsd, 0).toFixed(2)),
      totalUsd: Number(rs.reduce((t, r) => t + r.totalUsd, 0).toFixed(2)),
      worstMarketUsd: rs.length ? Number(Math.min(...rs.map((r) => r.totalUsd)).toFixed(2)) : 0,
      bestMarketUsd: rs.length ? Number(Math.max(...rs.map((r) => r.totalUsd)).toFixed(2)) : 0,
      avgMarkout5c: avg(fills.filter((f) => f.markout5 != null).map((f) => f.markout5! * 100)),
      avgMarkout30c: avg(fills.filter((f) => f.markout30 != null).map((f) => f.markout30! * 100)),
    };
  }

  snapshot() {
    const today = eatDate(Date.now());
    const live = [...this.makers.entries()].map(([coin, m]) => {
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
    return {
      now: new Date().toISOString(), paperOnly: true,
      wallet: { startUsd: mm.paperBankrollUsd, balanceUsd: Number(this.balanceUsd().toFixed(2)), inUseUsd: Number(this.inUseUsd().toFixed(2)) },
      config: { label: mm.label, quoteOffsetTicks: mm.quoteOffsetTicks, hedge: mm.hedgeEnabled ? { atShares: mm.hedgeAtShares, afterMs: mm.hedgeAfterMs, beforeEndSec: mm.hedgeBeforeEndSec } : null, assets: mm.assets, quoteShares: mm.quoteShares, minPairEdge: mm.minPairEdge, maxUnpairedShares: mm.maxUnpairedShares, latencyMs: mm.latencyMs, pullBps: mm.pullBps, band: [mm.minPrice, mm.maxPrice], stopBeforeEndSec: mm.stopBeforeEndSec, dailyLossLimitUsd: mm.dailyLossLimitUsd },
      live,
      pending: this.pending.map((p) => ({ slug: p.slug, fills: p.fills.length, up: p.up, down: p.down })),
      today: { date: today, ...MmEngine.totals(todays), byCoin: Object.fromEntries(mm.assets.map((c) => [c, MmEngine.totals(todays.filter((r) => r.coin === c))])) },
      allTime: MmEngine.totals(this.results),
      recentMarkets: this.results.slice(-25).reverse().map(({ fills, ...r }) => ({ ...r, fills: fills.length })),
      recentFills: this.results.slice(-10).flatMap((r) => r.fills.map((f) => ({ ...f, slug: r.slug }))).concat([...this.makers.values()].flatMap((m) => m.fills.map((f) => ({ ...f, slug: m.market.slug })))).sort((a, b) => b.tsMs - a.tsMs).slice(0, 30),
    };
  }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

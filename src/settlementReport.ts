import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { SettlementProjection } from "./settlementProjection.js";

/**
 * Step 2 of the settlement-projection work: does the Chainlink projection identify trades that
 * cost more than they earn? Measured in dollars, on markets recorded with `settlement` ticks.
 *
 *   npm run report:settlement
 */

const DATA_DIR = "data";
const LEDGERS = [
  { name: "SAMMY paper", file: "runtime-state.json" },
  { name: "Late-fav paper", file: "late-fav-state.json" },
  { name: "Live pilot", file: "live-pilot-state.json" },
] as const;
// Fee rate implied by recorded paper fills (fee = shares * rate * p * (1 - p)); used only for hypothetical buys.
const FEE_RATE_ESTIMATE = 0.07;
const HYPOTHETICAL_STAKE_USD = 10;
const HYPOTHETICAL_MIN_EDGE = 0.05;
const ENTRY_WINDOW = { maxRemaining: 90, minRemaining: 30 };
const MATCH_TOLERANCE_MS = 3_000;
// Below this, results are mostly luck: rare full-stake losses may not have happened yet.
const MIN_TRADES_FOR_VERDICT = 50;
// Live measurement matched to $0.0001; anything near a cent means the window/lag assumption broke.
const MAX_RECON_MEAN_ERR_USD = 0.01;

type Side = "Up" | "Down";
interface Tick {
  tsMs: number;
  remaining: number;
  probUp?: number;
  upAsk?: number; dnAsk?: number; upBid?: number; dnBid?: number;
}
interface MarketData { ticks: Tick[]; reconErrors: number[] }
interface Trade {
  ledger: string; market: string; side: Side; openedAt: string;
  cost: number; stakeUsd: number; pnl: number; won: boolean;
}

function money(v: number): string { return `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`; }
function pct(v: number): string { return `${v < 0 ? "" : "+"}${(v * 100).toFixed(1)}%`; }
function n(v: unknown): number | undefined { return typeof v === "number" && Number.isFinite(v) ? v : undefined; }

function stats(rows: { pnl: number; stakeUsd: number; won: boolean }[]) {
  const count = rows.length;
  const r = rows.map((x) => x.pnl / x.stakeUsd);
  const mean = count ? r.reduce((a, b) => a + b, 0) / count : 0;
  const sd = count > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (count - 1)) : 0;
  const se = count > 1 ? sd / Math.sqrt(count) : 0;
  return { count, wins: rows.filter((x) => x.won).length, pnl: rows.reduce((a, x) => a + x.pnl, 0), mean, lo: mean - 2 * se, hi: mean + 2 * se };
}
function line(label: string, rows: { pnl: number; stakeUsd: number; won: boolean }[]): string {
  const s = stats(rows);
  if (!s.count) return `  ${label.padEnd(34)} trades   0`;
  return `  ${label.padEnd(34)} trades ${String(s.count).padStart(3)}  won ${((s.wins / s.count) * 100).toFixed(0).padStart(3)}%  P/L ${money(s.pnl).padStart(8)}  per $ ${pct(s.mean).padStart(6)}  (±2se ${pct(s.lo)}..${pct(s.hi)})`;
}

async function scanShadowLogs(): Promise<{ markets: Map<string, MarketData>; files: number }> {
  const files = fs.readdirSync(DATA_DIR).filter((f) => /^shadow-.*\.ndjson$/.test(f)).sort();
  const markets = new Map<string, MarketData>();
  for (const f of files) {
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(DATA_DIR, f)), crlfDelay: Infinity });
    for await (const raw of rl) {
      // Cheap prefilter: only ticks recorded with a projection.
      if (!raw.includes('"settlement":{')) continue;
      let j: any;
      try { j = JSON.parse(raw); } catch { continue; }
      if (j.kind !== "sammy_tick") continue;
      const p = j.payload;
      const s = p.settlement as SettlementProjection | undefined;
      if (!p?.market || !s) continue;
      const m = markets.get(p.market) ?? { ticks: [], reconErrors: [] };
      markets.set(p.market, m);
      m.ticks.push({
        tsMs: Date.parse(j.ts), remaining: p.remaining, probUp: n(s.probUp),
        upAsk: n(p.quotes?.Up?.ask), dnAsk: n(p.quotes?.Down?.ask), upBid: n(p.quotes?.Up?.bid), dnBid: n(p.quotes?.Down?.bid),
      });
      const twap = n(p.latestTwap?.value);
      if (twap != null && s.reconstructedTwap60 != null && (s.reconstructedTwapSamples ?? 0) >= 58) m.reconErrors.push(Math.abs(s.reconstructedTwap60 - twap));
    }
  }
  return { markets, files: files.length };
}

function loadTrades(): { trades: Trade[]; outcomes: Map<string, Side> } {
  const trades: Trade[] = [];
  const outcomes = new Map<string, Side>();
  for (const { name, file } of LEDGERS) {
    const fp = path.join(DATA_DIR, file);
    if (!fs.existsSync(fp)) continue;
    const positions: any[] = JSON.parse(fs.readFileSync(fp, "utf8")).positions ?? [];
    for (const p of positions) {
      if (p.officialOutcome === "Up" || p.officialOutcome === "Down") outcomes.set(p.market, p.officialOutcome);
      const pnl = n(p.realizedPnlUsd);
      if (p.status !== "CLOSED" || pnl == null) continue;
      const stakeUsd = n(p.stakeUsd) ?? n(p.actualSpendUsd) ?? n(p.requestedStakeUsd) ?? 0;
      // All-in cost per share (fees included where the ledger records them).
      const cost = n(p.entryEffectivePrice)
        ?? (n(p.actualSpendUsd) && n(p.actualShares) ? p.actualSpendUsd / p.actualShares : undefined)
        ?? n(p.entryAveragePrice) ?? n(p.entryPriceEstimate);
      if (!stakeUsd || cost == null) continue;
      trades.push({ ledger: name, market: p.market, side: p.side, openedAt: p.openedAt, cost, stakeUsd, pnl, won: pnl > 0 });
    }
  }
  return { trades, outcomes };
}

function outcomeFromTicks(ticks: Tick[]): Side | undefined {
  const last = ticks.filter((t) => t.remaining < 3).at(-1);
  if (!last) return undefined;
  if ((last.upBid ?? 0) >= 0.9 || (last.dnAsk ?? 1) <= 0.1) return "Up";
  if ((last.dnBid ?? 0) >= 0.9 || (last.upAsk ?? 1) <= 0.1) return "Down";
  return undefined;
}

function nearest(ticks: Tick[], tsMs: number): Tick | undefined {
  let best: Tick | undefined;
  for (const t of ticks) if (t.probUp != null && Math.abs(t.tsMs - tsMs) <= MATCH_TOLERANCE_MS && (!best || Math.abs(t.tsMs - tsMs) < Math.abs(best.tsMs - tsMs))) best = t;
  return best;
}

async function main(): Promise<void> {
  const { markets, files } = await scanShadowLogs();
  const { trades, outcomes } = loadTrades();
  for (const [slug, m] of markets) if (!outcomes.has(slug)) { const o = outcomeFromTicks(m.ticks); if (o) outcomes.set(slug, o); }

  console.log("\nSETTLEMENT PROJECTION report (Chainlink-projected settling TWAP)");
  console.log("=================================================================");
  console.log(`Shadow logs scanned: ${files}   markets with projection: ${markets.size}   with known outcome: ${[...markets.keys()].filter((k) => outcomes.has(k)).length}`);
  if (!markets.size) {
    console.log("\nNo projection data yet. It is recorded from the restart that includes settlementProjection.ts; leave the bot running.");
    return;
  }

  // 1. Is the model of the TWAP still right? Nothing below is trustworthy if not.
  const errs = [...markets.values()].flatMap((m) => m.reconErrors).sort((a, b) => a - b);
  const reconMeanErr = errs.length ? errs.reduce((a, b) => a + b, 0) / errs.length : undefined;
  const modelOk = reconMeanErr != null && reconMeanErr < MAX_RECON_MEAN_ERR_USD;
  if (reconMeanErr != null) {
    console.log(`\n1. TWAP model check: reconstructed vs Polymarket TWAP  mean abs err $${reconMeanErr.toFixed(4)}  p95 $${errs[Math.floor(errs.length * 0.95)].toFixed(4)}  (n=${errs.length})`);
  }
  console.log(`   ${modelOk ? "OK: the settling price is being modelled correctly." : "WARNING: model does not match Polymarket's TWAP; re-measure SETTLEMENT_TWAP_LAG_MS before trusting the rest."}`);

  // 2. Who predicts the winner better at fixed times: the model or the market price?
  console.log("\n2. Model vs market, predicting Up (Brier score: lower is better)");
  for (const target of [60, 45, 30]) {
    let bm = 0, bk = 0, count = 0;
    for (const [slug, m] of markets) {
      const y = outcomes.get(slug); if (!y) continue;
      const t = m.ticks.find((x) => Math.abs(x.remaining - target) <= 1 && x.probUp != null && x.upBid != null && x.upAsk != null);
      if (!t) continue;
      const yUp = y === "Up" ? 1 : 0;
      bm += (t.probUp! - yUp) ** 2; bk += ((t.upBid! + t.upAsk!) / 2 - yUp) ** 2; count++;
    }
    if (count) console.log(`   T-${target}s  model ${(bm / count).toFixed(4)}  market ${(bk / count).toFixed(4)}  (${count} markets)  ${bm < bk ? "model better" : "market better"}`);
  }

  // 3. The question that matters: of the trades actually taken, do the ones the model disagrees with lose money?
  console.log("\n3. Actual trades split by the model's view at entry (edge = model win chance - all-in cost)");
  const matched = trades.map((t) => {
    const m = markets.get(t.market);
    const tick = m && nearest(m.ticks, Date.parse(t.openedAt));
    if (!tick) return undefined;
    const prob = t.side === "Up" ? tick.probUp! : 1 - tick.probUp!;
    return { ...t, edge: prob - t.cost };
  }).filter((x): x is Trade & { edge: number } => x != null);
  if (!matched.length) console.log("   No trades yet on markets with projection data.");
  for (const ledger of [...new Set(matched.map((t) => t.ledger)), "ALL"]) {
    const xs = matched.filter((t) => ledger === "ALL" || t.ledger === ledger);
    if (!xs.length) continue;
    console.log(`   ${ledger}`);
    console.log(line("all trades", xs));
    for (const cut of [-0.05, 0, 0.05]) {
      const skipped = xs.filter((t) => t.edge < cut);
      console.log(line(`model would skip (edge < ${(cut * 100).toFixed(0)}c)`, skipped));
    }
  }

  // 4. Trades the bot did not take: model win chance beats the ask by HYPOTHETICAL_MIN_EDGE in the entry window.
  console.log(`\n4. Hypothetical model buys: first tick T-${ENTRY_WINDOW.maxRemaining}..${ENTRY_WINDOW.minRemaining}s where model chance - ask >= ${(HYPOTHETICAL_MIN_EDGE * 100).toFixed(0)}c, $${HYPOTHETICAL_STAKE_USD} held to settlement (est. fees)`);
  const hypo: { pnl: number; stakeUsd: number; won: boolean; ask: number }[] = [];
  for (const [slug, m] of markets) {
    const y = outcomes.get(slug); if (!y) continue;
    for (const t of m.ticks) {
      if (t.probUp == null || t.remaining > ENTRY_WINDOW.maxRemaining || t.remaining < ENTRY_WINDOW.minRemaining) continue;
      const pick = ([["Up", t.probUp, t.upAsk], ["Down", 1 - t.probUp, t.dnAsk]] as const)
        .find(([, prob, ask]) => ask != null && ask >= 0.5 && ask <= 0.97 && prob - ask >= HYPOTHETICAL_MIN_EDGE);
      if (!pick) continue;
      const [side, , ask] = pick;
      const grossShares = HYPOTHETICAL_STAKE_USD / ask!;
      const shares = grossShares - (grossShares * FEE_RATE_ESTIMATE * ask! * (1 - ask!)) / ask!;
      const won = side === y;
      hypo.push({ pnl: (won ? shares : 0) - HYPOTHETICAL_STAKE_USD, stakeUsd: HYPOTHETICAL_STAKE_USD, won, ask: ask! });
      break;
    }
  }
  console.log(line("all", hypo));
  for (const [label, lo, hi] of [["ask 50-80c", 0.5, 0.8], ["ask 80-90c", 0.8, 0.9], ["ask 90-97c", 0.9, 0.971]] as const) {
    console.log(line(label, hypo.filter((h) => h.ask >= lo && h.ask < hi)));
  }

  console.log("\nVerdict");
  const all = matched;
  const skipped = all.filter((t) => t.edge < 0);
  if (!modelOk) {
    console.log("  No verdict: the TWAP model check failed, so the projection cannot be trusted (see section 1).");
  } else if (all.length < MIN_TRADES_FOR_VERDICT) {
    console.log(`  Too early: ${all.length}/${MIN_TRADES_FOR_VERDICT} matched trades. Keep the bot running; the numbers above are mostly luck at this size.`);
  } else {
    const s = stats(skipped);
    console.log(`  Trades the model disagrees with (edge < 0c): ${s.count}, total ${money(s.pnl)}.`);
    console.log(s.pnl < 0
      ? "  They cost more than they earn: gating paper/late-fav entries on the projection should add profit. Try it on paper first."
      : "  They made money overall: the projection is not adding value as an entry filter yet. Do not gate on it.");
  }
}

void main();

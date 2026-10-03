import { config } from "./config.js";
import { LATE_FAV_STATE_FILE, PaperPortfolio } from "./paperPortfolio.js";
import { dateKey } from "./sessionAnalytics.js";
import type { PaperPosition } from "./types.js";

// Replay of this exact rule on Sept 18-30 recorded data, for comparison only.
const BACKTEST = { trades: 272, winRate: 0.912, evPerDollar: 0.007, lo: -0.031, hi: 0.046 };
// Trades needed before the result means much (see the earlier power estimate).
const MIN_TRADES_FOR_VERDICT = 300;
// Below this, the 95% range is misleading: rare full-stake losses may simply not have happened yet.
const MIN_TRADES_FOR_RANGE = 30;

function range(x: { n: number; lo: number; hi: number }): string {
  return x.n >= MIN_TRADES_FOR_RANGE ? `95% range ${pct(x.lo)} .. ${pct(x.hi)}` : `95% range n/a (<${MIN_TRADES_FOR_RANGE} trades)`;
}

function money(v: number): string { return `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`; }
function pct(v: number): string { return `${v < 0 ? "" : "+"}${(v * 100).toFixed(2)}%`; }

function stats(trades: PaperPosition[]) {
  const n = trades.length;
  const r = trades.map((p) => p.realizedPnlUsd! / p.stakeUsd);
  const mean = n ? r.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const se = n > 1 ? sd / Math.sqrt(n) : 0;
  const wins = trades.filter((p) => p.realizedPnlUsd! > 0).length;
  const pnl = trades.reduce((a, p) => a + p.realizedPnlUsd!, 0);
  return { n, wins, pnl, mean, lo: mean - 2 * se, hi: mean + 2 * se };
}

function main(): void {
  const ledger = new PaperPortfolio({ fileName: LATE_FAV_STATE_FILE, stakeUsd: config.lateFavStakeUsd, bankrollUsd: 1_000, maxSavedPositions: Number.MAX_SAFE_INTEGER });
  const all = ledger.positions;
  const closed = all.filter((p) => p.status === "CLOSED" && Number.isFinite(p.realizedPnlUsd))
    .sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  const pending = all.filter((p) => p.status !== "CLOSED");
  const s = stats(closed);

  console.log("\nLATE FAVOURITE paper experiment");
  console.log("===============================");
  console.log(`Rule: buy the ${(config.lateFavMinPrice * 100).toFixed(0)}-${(config.lateFavMaxPrice * 100).toFixed(0)}c side at T-${config.lateFavMaxSecondsRemaining}..${config.lateFavMinSecondsRemaining}s when TWAP and raw spot are both on its side; hold to settlement. Paper only.`);
  console.log(`Settled trades:        ${s.n}   (open/awaiting result: ${pending.length})`);
  if (!s.n) { console.log("\nNo settled trades yet. Leave `npm run dev` running."); return; }

  const avgEntry = closed.reduce((a, p) => a + p.entryEffectivePrice, 0) / s.n;
  console.log(`Won:                   ${s.wins}/${s.n} (${((s.wins / s.n) * 100).toFixed(1)}%)   break-even needs ~${(avgEntry * 100).toFixed(1)}% (avg cost incl. fee ${(avgEntry * 100).toFixed(1)}c)`);
  console.log(`Total P/L:             ${money(s.pnl)} on $${closed.reduce((a, p) => a + p.stakeUsd, 0).toFixed(2)} staked`);
  console.log(`Avg per $ staked:      ${pct(s.mean)}   ${range(s)}`);
  console.log(`Backtest expectation:  ${pct(BACKTEST.evPerDollar)} (${pct(BACKTEST.lo)} .. ${pct(BACKTEST.hi)}), ${(BACKTEST.winRate * 100).toFixed(0)}% won, n=${BACKTEST.trades}`);

  let equity = 0, peak = 0, maxDd = 0, streak = 0, worstStreak = 0;
  for (const p of closed) {
    equity += p.realizedPnlUsd!;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    streak = p.realizedPnlUsd! < 0 ? streak + 1 : 0;
    worstStreak = Math.max(worstStreak, streak);
  }
  console.log(`Max drawdown:          -$${maxDd.toFixed(2)}   worst losing streak: ${worstStreak}`);

  console.log("\nBy day (EAT)");
  const days = new Map<string, PaperPosition[]>();
  for (const p of closed) {
    const d = dateKey(p.openedAt, config.liveDailyTimezone);
    days.set(d, [...(days.get(d) ?? []), p]);
  }
  for (const [d, xs] of days) {
    const x = stats(xs);
    console.log(`  ${d}  trades ${String(x.n).padStart(3)}  won ${String(x.wins).padStart(3)}  P/L ${money(x.pnl).padStart(8)}  per $ ${pct(x.mean)}`);
  }

  console.log("\nBy entry price");
  for (const [label, lo, hi] of [["85-88c", 0, 0.88], ["88-91c", 0.88, 0.91], ["91-95c", 0.91, 1]] as const) {
    const xs = closed.filter((p) => p.entryAveragePrice >= lo && p.entryAveragePrice < hi);
    if (!xs.length) continue;
    const x = stats(xs);
    console.log(`  ${label}  trades ${String(x.n).padStart(3)}  won ${((x.wins / x.n) * 100).toFixed(1).padStart(5)}%  per $ ${pct(x.mean)}`);
  }

  // Recorded data hinted that later entries do better (T-60..30: +6.8% on only 24 trades). Tracked here on fresh data
  // instead of changing the rule, so the hint is tested rather than fitted.
  console.log("\nBy entry time");
  for (const [label, lo, hi] of [["T-90..61s", 60, Infinity], ["T-60..30s", -Infinity, 60]] as const) {
    const xs = closed.filter((p) => p.remainingAtEntry > lo && p.remainingAtEntry <= hi);
    if (!xs.length) continue;
    const x = stats(xs);
    console.log(`  ${label}  trades ${String(x.n).padStart(3)}  won ${((x.wins / x.n) * 100).toFixed(1).padStart(5)}%  per $ ${pct(x.mean)}  (${range(x)})`);
  }

  console.log("\nVerdict");
  if (s.n < MIN_TRADES_FOR_VERDICT) console.log(`  Too early: ${s.n}/${MIN_TRADES_FOR_VERDICT} trades. Results this small are mostly luck either way.`);
  else if (s.lo > 0) console.log("  The whole 95% range is above zero: evidence of an edge on fresh data. Consider $1-2 live trades next.");
  else if (s.hi < 0) console.log("  The whole 95% range is below zero: no edge. Drop this strategy.");
  else console.log("  Inconclusive: the range still includes zero. Keep collecting, or drop it if the average stays near zero.");
}

main();

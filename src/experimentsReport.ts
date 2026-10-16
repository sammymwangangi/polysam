import { config } from "./config.js";
import { PaperPortfolio } from "./paperPortfolio.js";
import type { PaperPosition } from "./types.js";

// Forward test of two ideas from the Oct 3-9 backtests, on trades tagged since the volatility guard was added:
//  1. trading only 09:00-11:59 EAT vs all day
//  2. skipping entries when ETH moved > VOL_GUARD_MAX_MOVE_60M_PCT in the previous 60 minutes (log only)
const WINDOW_START_EAT = 9;
const WINDOW_END_EAT = 12;

type Row = { n: number; wins: number; pnl: number; staked: number };

function cell(trades: PaperPosition[], pnlOf: (p: PaperPosition) => number): string {
  const r = trades.reduce<Row>((a, p) => ({ n: a.n + 1, wins: a.wins + (pnlOf(p) > 0 ? 1 : 0), pnl: a.pnl + pnlOf(p), staked: a.staked + p.stakeUsd }), { n: 0, wins: 0, pnl: 0, staked: 0 });
  if (!r.n) return "-".padStart(24);
  // Average of each trade's own return, so ledgers whose stake changed ($10 -> $100) are not dominated by the larger stakes.
  const per100 = (trades.reduce((a, p) => a + pnlOf(p) / p.stakeUsd, 0) / r.n) * 100;
  return `${r.n} | ${((r.wins / r.n) * 100).toFixed(0)}% | ${per100 >= 0 ? "+" : ""}${per100.toFixed(1)}`.padStart(24);
}

function table(title: string, positions: PaperPosition[], pnlOf: (p: PaperPosition) => number): void {
  const tagged = positions.filter((p) => p.volGuard && p.status === "CLOSED" && Number.isFinite(pnlOf(p)));
  console.log(`\n${title}: ${tagged.length} settled trades since tagging began`);
  if (!tagged.length) { console.log("  no tagged trades yet; leave `npm run dev` running."); return; }
  const inWindow = (p: PaperPosition) => p.entryHourEat != null && p.entryHourEat >= WINDOW_START_EAT && p.entryHourEat < WINDOW_END_EAT;
  const hours: [string, (p: PaperPosition) => boolean][] = [
    ["all day", () => true],
    [`${String(WINDOW_START_EAT).padStart(2, "0")}-${WINDOW_END_EAT} EAT`, inWindow],
    [`outside ${String(WINDOW_START_EAT).padStart(2, "0")}-${WINDOW_END_EAT}`, (p) => !inWindow(p)],
  ];
  const guards: [string, (p: PaperPosition) => boolean][] = [
    ["all trades", () => true],
    ["guard OK (would trade)", (p) => p.volGuard!.wouldSkip === false],
    ["guard would SKIP", (p) => p.volGuard!.wouldSkip === true],
    ["no 60m history", (p) => p.volGuard!.wouldSkip === undefined],
  ];
  console.log("  each cell: trades | win rate | P/L per $100 staked");
  console.log("  " + "".padEnd(16) + guards.map(([g]) => g.padStart(24)).join(""));
  for (const [h, hf] of hours) console.log("  " + h.padEnd(16) + guards.map(([, gf]) => cell(tagged.filter((p) => hf(p) && gf(p)), pnlOf)).join(""));
}

function main(): void {
  const all = { maxSavedPositions: Number.MAX_SAFE_INTEGER, maxDailyLossUsd: Infinity };
  const sammy = new PaperPortfolio(all).positions;

  console.log("\nEXPERIMENTS: trading window x volatility guard (paper only)");
  console.log("==========================================================");
  console.log(`Volatility guard (log only): would skip when ETH TWAP moved > ${config.volGuardMaxMove60mPct}% in the previous 60 minutes`);
  console.log("Backtest hints (Oct 3-9): 09-12 EAT and skipping >0.36% hourly moves looked better, on small samples. Judge after ~100+ trades per cell.");

  table("SAMMY paper, as traded (with its exits)", sammy, (p) => p.realizedPnlUsd!);
  table("SAMMY paper, if held to settlement", sammy, (p) => p.holdPnlUsd ?? p.realizedPnlUsd!);
}

main();

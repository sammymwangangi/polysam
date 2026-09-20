import fs from "node:fs";
import path from "node:path";
import { PaperPortfolio } from "./paperPortfolio.js";
import { LivePilotLedger } from "./livePilot.js";
import {
  SESSION_ANALYTICS_TIME_ZONE,
  hourlyPerformance,
  sessionPerformance,
  type PerformanceTrade,
} from "./sessionAnalytics.js";
import type { SessionPerformanceRow } from "./types.js";

type Row = { ts: string; kind: string; payload: any };

function rows(): Row[] {
  if (!fs.existsSync("data")) return [];
  return fs.readdirSync("data")
    .filter((name) => /^shadow-.*\.ndjson$/.test(name))
    .sort()
    .flatMap((name) =>
      fs.readFileSync(path.join("data", name), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap((line) => {
          try { return [JSON.parse(line) as Row]; } catch { return []; }
        }),
    );
}

function money(value: number): string {
  const sign = value < 0 ? "-$" : "$";
  return `${sign}${Math.abs(value).toFixed(2)}`;
}

function bucket(price: number): string {
  return price < 0.90 ? "85-89c" : price < 0.93 ? "90-92c" : "93-95c";
}

function pad(value: string | number, width: number, right = false): string {
  const text = String(value);
  return right ? text.padStart(width) : text.padEnd(width);
}

function printPerformance(title: string, data: SessionPerformanceRow[]): void {
  console.log(`\n${title}`);
  console.log("-".repeat(title.length));
  console.log([
    pad("SESSION", 13),
    pad("TRADES", 6, true),
    pad("W/L", 8, true),
    pad("WIN%", 7, true),
    pad("P/L", 10, true),
    pad("AVG", 9, true),
    pad("AVG W", 9, true),
    pad("AVG L", 9, true),
    pad("DD", 9, true),
    pad("MAE", 9, true),
    pad("MFE", 9, true),
  ].join("  "));
  for (const row of data) {
    console.log([
      pad(row.label, 13),
      pad(row.trades, 6, true),
      pad(`${row.wins}/${row.losses}`, 8, true),
      pad(row.trades ? `${(row.winRate * 100).toFixed(1)}%` : "-", 7, true),
      pad(money(row.pnlUsd), 10, true),
      pad(money(row.averagePnlUsd), 9, true),
      pad(row.wins ? money(row.averageWinUsd) : "-", 9, true),
      pad(row.losses ? money(row.averageLossUsd) : "-", 9, true),
      pad(money(row.maxDrawdownUsd), 9, true),
      pad(row.averageMaeUsd == null ? "-" : money(row.averageMaeUsd), 9, true),
      pad(row.averageMfeUsd == null ? "-" : money(row.averageMfeUsd), 9, true),
    ].join("  "));
  }
}

function main(): void {
  const all = rows();
  const portfolio = new PaperPortfolio();
  const live = new LivePilotLedger();
  const positions = portfolio.positions;
  const done = positions.filter((p) => p.status === "CLOSED" && Number.isFinite(p.realizedPnlUsd));
  const wins = done.filter((p) => (p.realizedPnlUsd ?? 0) > 0);
  const losses = done.filter((p) => (p.realizedPnlUsd ?? 0) < 0);
  const pnl = done.reduce((sum, p) => sum + (p.realizedPnlUsd ?? 0), 0);
  const pending = positions.filter((p) => p.status === "PENDING_RESOLUTION");
  const open = positions.filter((p) => p.status === "OPEN");
  const saved = done.filter((p) => p.exitEvaluation === "SAVED_LOSS");
  const premature = done.filter((p) => p.exitEvaluation === "PREMATURE_EXIT");
  const savedUsd = saved.reduce((sum, p) => sum + Math.max(0, p.exitVsHoldUsd ?? 0), 0);
  const givenUpUsd = premature.reduce((sum, p) => sum + Math.max(0, -(p.exitVsHoldUsd ?? 0)), 0);
  const shadowIntents = all.filter((r) => r.kind === "live_shadow_intent" && Number(r.payload?.version) >= 8);
  const decisions = all.filter((r) => r.kind === "sammy_tick" && Number(r.payload?.version) >= 7);
  const gates = new Map<string, number>();
  for (const row of decisions) {
    const gate = String(row.payload?.decision?.gate ?? "");
    if (gate) gates.set(gate, (gates.get(gate) ?? 0) + 1);
  }

  const ls = live.state;
  const livePositions = live.allPositions();
  const paperAnalytics = positions as PerformanceTrade[];
  const liveAnalytics = livePositions as PerformanceTrade[];

  console.log("\nPolymarket SAMMY Trader Report — v0.9.1");
  console.log("======================================");
  console.log(`Session analytics timezone:      ${SESSION_ANALYTICS_TIME_ZONE}`);
  console.log(`Paper positions recorded:       ${positions.length}`);
  console.log(`Open paper positions:           ${open.length}`);
  console.log(`Pending paper settlement:       ${pending.length}`);
  console.log(`Completed paper trades:         ${done.length}`);
  console.log(`Paper wins / losses:            ${wins.length} / ${losses.length}`);
  console.log(`Paper win rate:                 ${done.length ? ((wins.length / done.length) * 100).toFixed(1) + "%" : "n/a"}`);
  console.log(`Realized paper P/L:             ${money(pnl)}`);
  console.log(`Current paper equity:           ${money(portfolio.equityUsd)}`);
  console.log(`Paper max drawdown:             ${money(portfolio.maxDrawdownUsd)}`);
  console.log(`Early exits that saved losses:  ${saved.length} | saved vs hold ${money(savedUsd)}`);
  console.log(`Premature early exits:          ${premature.length} | given up vs hold ${money(givenUpUsd)}`);
  console.log(`Live-shadow intents:            ${shadowIntents.length}`);

  console.log("\nREAL LIVE PILOT");
  console.log("---------------");
  console.log(`Enabled:                        ${ls.enabled}`);
  console.log(`Armed now:                      ${ls.armed} (always false after restart/report)`);
  console.log(`Kill switch:                    ${ls.killSwitch}`);
  console.log(`Pilot trades started:           ${ls.startedPilotTrades} / ${ls.maxPilotTrades}`);
  console.log(`Pilot trades completed:         ${ls.completedPilotTrades}`);
  console.log(`Open live position:             ${ls.openPosition ? `${ls.openPosition.side} ${ls.openPosition.market}` : "none"}`);
  console.log(`Realized live pilot P/L:        ${money(ls.realizedPnlUsd)}`);
  console.log(`Today live P/L:                 ${money(ls.dailyRealizedPnlUsd)}`);
  console.log(`Daily live loss room:           ${money(ls.dailyLossRemainingUsd)}`);

  printPerformance("PAPER PERFORMANCE BY EAT SESSION", sessionPerformance(paperAnalytics));
  printPerformance("REAL PERFORMANCE BY EAT SESSION", sessionPerformance(liveAnalytics));
  printPerformance("PAPER PERFORMANCE BY EAT HOUR", hourlyPerformance(paperAnalytics));
  printPerformance("REAL PERFORMANCE BY EAT HOUR", hourlyPerformance(liveAnalytics));

  console.log("\nPaper entry price buckets");
  console.log("-------------------------");
  for (const name of ["85-89c", "90-92c", "93-95c"]) {
    const xs = done.filter((trade) => bucket(Number(trade.entryAveragePrice)) === name);
    const w = xs.filter((trade) => (trade.realizedPnlUsd ?? 0) > 0).length;
    console.log(`${name.padEnd(8)} trades=${String(xs.length).padEnd(3)} W/L=${w}/${xs.length - w} pnl=${money(xs.reduce((sum, trade) => sum + (trade.realizedPnlUsd ?? 0), 0))}`);
  }

  console.log("\nLive trade audit");
  console.log("----------------");
  for (const trade of livePositions.slice().reverse()) {
    console.log(
      `${trade.market} | ${trade.side} | ${trade.status} | EAT ${trade.entryTimestampEat ?? "n/a"} | session ${trade.sessionBucket ?? "n/a"} | mode ${trade.entryMode ?? "n/a"} | score ${trade.entryScore?.toFixed(2) ?? "n/a"} | safety ${trade.safetyRatio?.toFixed(2) ?? "n/a"}x | stake ${money(trade.actualSpendUsd ?? trade.requestedStakeUsd)} | entry ${(trade.entryPriceEstimate * 100).toFixed(1)}c | MAE ${trade.maeUsd == null ? "n/a" : money(trade.maeUsd)} | MFE ${trade.mfeUsd == null ? "n/a" : money(trade.mfeUsd)} | ${trade.exitReason ?? "--"} | official ${trade.officialOutcome ?? "n/a"} | P/L ${trade.realizedPnlUsd == null ? "n/a" : money(trade.realizedPnlUsd)}`,
    );
  }
  if (!livePositions.length) console.log("No real pilot trades recorded yet.");

  console.log("\nTop paper gate counts (tick counts)");
  console.log("-----------------------------------");
  for (const [gate, count] of [...gates.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`${gate.padEnd(24)} ${count}`);
  }
}

main();

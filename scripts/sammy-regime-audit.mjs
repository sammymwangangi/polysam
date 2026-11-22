// Read-only performance audit. Never loads .env, imports a trading client, or changes a running engine.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const input = process.argv[2] ?? 'data/gcp-paper-state-2026-11-14.json';
const bytes = fs.readFileSync(path.resolve(root, input));
const state = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
const eatDate = time => new Date(Date.parse(time) + 10800000);
const day = time => eatDate(time).toISOString().slice(0, 10);
const finiteMean = values => {
  const xs = values.filter(Number.isFinite);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
};
const rows = state.positions.filter(p => p.status === 'CLOSED' && Number.isFinite(p.realizedPnlUsd) && p.stakeUsd > 0)
  .map(p => ({ ...p, day: day(p.openedAt), weekday: eatDate(p.openedAt).getUTCDay(), hour: eatDate(p.openedAt).getUTCHours(),
    unit: p.realizedPnlUsd / p.stakeUsd,
    outcomeKnown: ['Up', 'Down'].includes(p.officialOutcome),
    settlementWon: p.officialOutcome === p.side,
    paid: p.stakeUsd / p.shares,
  })).sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));

function stats(xs) {
  let equity = 0, peak = 0, drawdown = 0;
  for (const p of xs) { equity += p.unit; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity); }
  const wins = xs.filter(p => p.realizedPnlUsd > 0), losses = xs.filter(p => p.realizedPnlUsd < 0);
  const meanWin = finiteMean(wins.map(p => p.unit)), meanLoss = finiteMean(losses.map(p => -p.unit));
  return { trades: xs.length, wins: wins.length, losses: losses.length,
    winRate: xs.length ? wins.length / xs.length : null,
    actualPnlUsd: xs.reduce((a, p) => a + p.realizedPnlUsd, 0),
    flatStakeUnitProfit: equity, meanUnitReturn: xs.length ? equity / xs.length : null,
    flatStakeUnitDrawdown: drawdown, meanWinningUnitReturn: meanWin,
    meanLosingUnitCost: meanLoss,
    breakEvenRateAtObservedPayoffs: meanWin > 0 && meanLoss > 0 ? meanLoss / (meanLoss + meanWin) : null,
    meanPaid: finiteMean(xs.map(p => p.paid)), meanSafety: finiteMean(xs.map(p => p.safetyRatio)),
    meanHourlyMovePct: finiteMean(xs.map(p => p.volGuard?.move60mPct)),
  };
}
function grouped(xs, key) {
  const buckets = new Map();
  for (const p of xs) { const k = key(p); const a = buckets.get(k) ?? []; a.push(p); buckets.set(k, a); }
  return Object.fromEntries([...buckets].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([k, a]) => [k, stats(a)]));
}
const periods = {
  'Nov 3-11': rows.filter(p => p.day >= '2026-11-03' && p.day <= '2026-11-11'),
  'Nov 12-13': rows.filter(p => p.day >= '2026-11-12' && p.day <= '2026-11-13'),
};
const current = periods['Nov 12-13'];
// Reference schedule read from the main dashboard on 14 November. This is a retrospective mapping,
// not a claim that these were the settings for every historical entry or that live orders would fill.
const referenceWindows = [[665, 690], [740, 770], [805, 840], [1260, 1290], [1325, 1350], [1350, 1380]];
const insideReferenceWindows = p => {
  const t = eatDate(p.openedAt), minute = t.getUTCHours() * 60 + t.getUTCMinutes();
  return referenceWindows.some(([start, end]) => minute >= start && minute < end);
};
// A paper sentinel could keep observing while a live bot sits out. Use only results already closed at entry.
// This checks the tempting "recent profits mean trade now" idea without using the entry's future outcome.
const closureOrder = rows.filter(p => Number.isFinite(Date.parse(p.closedAt)))
  .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt));
const observed = [];
let cursor = 0;
for (const p of rows) {
  while (cursor < closureOrder.length && Date.parse(closureOrder[cursor].closedAt) < Date.parse(p.openedAt)) {
    observed.push(closureOrder[cursor++]);
  }
  for (const size of [20, 50]) {
    p[`recent${size}Known`] = observed.length >= size;
    p[`recent${size}Positive`] = observed.length >= size && observed.slice(-size).reduce((a, x) => a + x.unit, 0) > 0;
  }
}
const trailingProfitChecks = Object.fromEntries([20, 50].map(size => [String(size), {
  method: `Accept recorded entries only when the previous ${size} officially closed paper results have positive fixed-stake profit. Paper sentinel continues observing all entries. Not a live fill or bankroll replay.`,
  allEligibleBaseline: stats(rows.filter(p => p[`recent${size}Known`])),
  allAccepted: stats(rows.filter(p => p[`recent${size}Positive`])),
  periods: Object.fromEntries(Object.entries(periods).map(([name, ps]) => [name, {
    eligibleBaseline: stats(ps.filter(p => p[`recent${size}Known`])),
    accepted: stats(ps.filter(p => p[`recent${size}Positive`])),
  }])),
}]));
const report = {
  generatedAt: new Date().toISOString(), input, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  method: {
    grouping: 'Africa/Nairobi entry date, not settlement date. Closed positions only.',
    returns: 'Actual P&L and actual P&L divided by the recorded stake, including recorded execution fees. Unit sums are fixed-$1 historical returns, not a bankrolled replay.',
    scope: 'Recorded SAMMY entries only. Missed setups, live fills, and the entire market cannot be inferred.',
    colour: 'Watch level recorded at entry. Missing tags stay unknown. Colours on disabled market-watch experiments are not observations of market risk.',
    caveats: 'Descriptive retrospective comparisons. Historical configuration/stake changes and correlated outcomes prevent causal or prospective-profit claims.',
  },
  coverage: { allRecords: state.positions.length, closedRecords: rows.length,
    missingOfficialOutcome: rows.filter(p => !p.outcomeKnown).length, first: rows[0]?.openedAt, last: rows.at(-1)?.openedAt },
  recentDaily: grouped(rows.filter(p => p.day >= '2026-11-01'), p => p.day),
  allFridays: grouped(rows.filter(p => p.weekday === 5), p => p.day),
  periods: Object.fromEntries(Object.entries(periods).map(([key, ps]) => [key, {
    all: stats(ps), byWatch: grouped(ps, p => p.watchLevel ?? 'unknown'), bySide: grouped(ps, p => p.side),
    byVolatility: grouped(ps, p => !Number.isFinite(p.volGuard?.move60mPct) ? 'unknown' : p.volGuard.move60mPct <= .36 ? '<=0.36%' : '>0.36%'),
  }])),
  recentByHour: grouped(current, p => String(p.hour).padStart(2, '0')),
  recentByDayAndWatch: grouped(current, p => `${p.day} ${p.watchLevel ?? 'unknown'}`),
  referenceWindowMapping: {
    method: 'Retrospective mapping to current 14 November live windows, start inclusive/end exclusive, EAT. Entries and fill sizes are paper observations.',
    windows: ['11:05-11:30', '12:20-12:50', '13:25-14:00', '21:00-21:30', '22:05-22:30', '22:30-23:00'],
    groups: grouped(current, p => `${p.day} ${insideReferenceWindows(p) ? 'inside' : 'outside'}`),
  },
  trailingProfitChecks,
  lastCompleted: Object.fromEntries([20, 50, 100].map(n => [String(n), stats(closureOrder.slice(-n))])),
  recentLosses: current.filter(p => p.realizedPnlUsd < 0).map(p => ({ openedAt: p.openedAt, entryEat: p.entryTimestampEat,
    market: p.market, side: p.side, pnlUsd: p.realizedPnlUsd, unit: p.unit, paid: p.paid,
    watch: p.watchLevel, safety: p.safetyRatio, score: p.entryScore, volPct: p.volGuard?.move60mPct })),
  fridayBeforePpi: stats(rows.filter(p => p.day === '2026-11-13' && Date.parse(p.openedAt) < Date.parse('2026-11-13T13:30:00Z'))),
  fridayAfterPpi: stats(rows.filter(p => p.day === '2026-11-13' && Date.parse(p.openedAt) >= Date.parse('2026-11-13T13:30:00Z'))),
};
const outDir = path.join(root, 'data/sammy-regime-audit');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ coverage: report.coverage, recentDaily: report.recentDaily, allFridays: report.allFridays,
  periods: report.periods, recentLosses: report.recentLosses,
  fridayBeforePpi: report.fridayBeforePpi, fridayAfterPpi: report.fridayAfterPpi }, null, 2));

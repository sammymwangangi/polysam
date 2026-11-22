// Prespecified screening report. Passing paper screening never arms live trading.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataArg = process.argv.find(a => a.startsWith('--data-dir='))?.slice(11);
const dir = dataArg ? path.resolve(dataArg) : path.join(root, 'lab/run/mm3/data');
const ledger = path.join(dir, 'mm-markets.ndjson');
const rows = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(l => l.trim()).map(JSON.parse) : [];
if (rows.some(r => r.version !== 'mm-v3-volume-capped')) throw new Error('Mixed simulator versions; report rejected.');
const stateFile = path.join(dir, 'mm-state.json');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const sum = (rs, key) => rs.reduce((s, r) => s + (Number(r[key]) || 0), 0);
const fills = rows.flatMap(r => r.fills);
const passiveShares = fills.filter(f => f.kind !== 'hedge').reduce((s, f) => s + f.shares, 0);
const coverage = key => passiveShares ? fills.filter(f => f.kind !== 'hedge' && Number.isFinite(f[key])).reduce((s,f)=>s+f.shares,0)/passiveShares : 0;
const mark = key => {
  const fs = fills.filter(f => f.kind !== 'hedge' && Number.isFinite(f[key]));
  const shares = fs.reduce((s, f) => s + f.shares, 0);
  return shares ? fs.reduce((s, f) => s + f[key] * f.shares, 0) / shares * 100 : null;
};
const windows = new Map();
for (const r of rows.filter(r => r.fills.length)) windows.set(r.startSec, (windows.get(r.startSec) ?? 0) + r.totalUsd);
const profits = [...windows.values()];
// Deterministic resampling of whole windows keeps same-window BTC/ETH observations together.
// Serial dependence across windows remains a limitation; this is a screen, not a live-trading certificate.
let seed = 20261111;
const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
let lower95 = null;
if (profits.length >= 100) {
  const means = [];
  for (let i = 0; i < 2000; i++) { let total = 0; for (let j = 0; j < profits.length; j++) total += profits[Math.floor(random() * profits.length)]; means.push(total / profits.length); }
  means.sort((a, b) => a - b); lower95 = means[Math.floor(means.length * .025)];
}
let equity = 0, peak = 0, drawdown = 0;
for (const r of [...rows].sort((a, b) => (a.settledAtMs ?? a.startSec*1000) - (b.settledAtMs ?? b.startSec*1000))) {
  equity += r.totalUsd; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak-equity);
}
const net = sum(rows, 'totalUsd'), mark5 = mark('markout5'), mark30 = mark('markout30');
const days = new Set(rows.filter(r => r.fills.length).map(r => new Date(r.startSec*1000+10800000).toISOString().slice(0,10))).size;
const unresolved = [...(state.pending ?? []), ...(state.active ?? [])];
const ageHours = state.evaluationStartedAtMs ? (Date.now()-state.evaluationStartedAtMs)/3600000 : 0;
let verdict = 'UNPROVEN';
if (profits.length >= 30 && net <= 0) verdict = 'REJECT_NEGATIVE_NET';
if (!state.unlimitedPaper && ageHours >= 48 && profits.length < 30) verdict = 'REJECT_INSUFFICIENT_EXECUTABLE_ACTIVITY';
if (profits.length >= 100 && days >= 2 && lower95 > 0 && mark5 >= 0 && mark30 >= 0 && coverage('markout5') >= .8 && coverage('markout30') >= .8 && !unresolved.length) verdict = 'PAPER_SCREEN_PASSED_LIVE_EDGE_UNPROVEN';
if (state.haltReason) verdict = /loss budget|risk/i.test(state.haltReason) ? 'HALTED_RISK_REVIEW_REQUIRED' : 'HALTED';
const report = { version: 'mm-v3-volume-capped', verdict, liveTradingAuthorized: false,
  unlimitedPaper: state.unlimitedPaper === true,
  markets: rows.length, filledWindows: profits.length, eatDaysWithFills: days, evaluationAgeHours: ageHours,
  netTradingPnlUsd: net, estimatedRebatesNotCreditedUsd: sum(rows, 'rebateUsd'),
  volumeUsd: fills.reduce((s, f) => s + f.shares*f.price, 0), takerFeesUsd: fills.reduce((s,f) => s+(f.feeUsd??0),0),
  settledDrawdownUsd: drawdown, shareWeightedMarkout5c: mark5, shareWeightedMarkout30c: mark30,
  markout5ShareCoverage: coverage('markout5'), markout30ShareCoverage: coverage('markout30'),
  windowBootstrapLower95MeanUsd: lower95, unresolvedMarkets: unresolved.length, haltReason: state.haltReason ?? null,
  haltSnapshot: state.haltSnapshot ?? null,
  byCoin: Object.fromEntries([...new Set(rows.map(r=>r.coin))].map(c=>[c,{netTradingPnlUsd:sum(rows.filter(r=>r.coin===c),'totalUsd'),markets:rows.filter(r=>r.coin===c&&r.fills.length).length}])),
  limitations: ['Public prints do not identify our queue position or prove real fills.', 'Hedge liquidity can change after quoting.', 'Window bootstrap does not remove serial dependence.', 'VPS cost, live execution and actual rebate receipts require separate verification.'] };
console.log(JSON.stringify(report, null, 2));

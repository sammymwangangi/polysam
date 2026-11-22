// Paper-ledger comparison only. Does not import the application config or send requests/orders.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function read(name) {
  const file = path.join(root, 'lab/run', name, 'data/runtime-state.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { cashUsd: 150, positions: [] };
}
const control = read('sammySettlementControl'), candidate = read('sammySettlement');
function stats(state) {
  const closed = state.positions.filter(p => p.status === 'CLOSED');
  const incomplete = state.positions.filter(p => p.status !== 'CLOSED');
  return { balanceUsd: state.cashUsd, closedTrades: closed.length, wins: closed.filter(p => p.realizedPnlUsd > 0).length,
    losses: closed.filter(p => p.realizedPnlUsd < 0).length, tradingPnlUsd: closed.reduce((a,p)=>a+p.realizedPnlUsd,0),
    openOrPending: incomplete.length, committedStakeUsd: incomplete.reduce((a,p)=>a+p.stakeUsd,0),
    recordedMaxDrawdownUsd: state.maxDrawdownUsd ?? 0 };
}
const cs = stats(control), ss = stats(candidate);
const candidateMarkets = new Set(candidate.positions.map(p => p.market));
const notTraded = control.positions.filter(p => p.status === 'CLOSED' && !candidateMarkets.has(p.market));
console.log(JSON.stringify({ paperOnly: true, generatedAt: new Date().toISOString(),
  control: cs, settlementEntry: ss, candidateMinusControlPnlUsd: ss.tradingPnlUsd - cs.tradingPnlUsd,
  controlMarketsAbsentFromCandidate: { wins: notTraded.filter(p=>p.realizedPnlUsd>0).length,
    losses: notTraded.filter(p=>p.realizedPnlUsd<0).length, netPnlUsd: notTraded.reduce((a,p)=>a+p.realizedPnlUsd,0) },
  interpretation: cs.openOrPending || ss.openOrPending ? 'Open or pending positions make realized-only comparison incomplete.' : 'Compare equal $5 stakes, total net return, lost and missed winning markets, and drawdown together. Market overlap does not guarantee identical entry times or prices.',
}, null, 2));

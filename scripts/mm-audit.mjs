// Read-only audit of saved MM experiments, including archived model versions.
// Run: node scripts/mm-audit.mjs [--since=2026-11-11T18:54:42Z]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sinceArg = process.argv.find(a => a.startsWith('--since='))?.slice(8);
const sinceMs = sinceArg ? Date.parse(sinceArg) : -Infinity;
if (Number.isNaN(sinceMs)) throw new Error('Invalid --since timestamp; use an ISO date with timezone.');
const sum = (rs, key) => rs.reduce((s, r) => s + (Number(r[key]) || 0), 0);
const eatDay = r => new Date(r.startSec * 1000 + 10800000).toISOString().slice(0, 10);
function stats(rows) {
  let equity = 0, peak = 0, drawdown = 0;
  for (const r of [...rows].sort((a, b) => a.startSec - b.startSec)) {
    equity += r.totalUsd; peak = Math.max(peak, equity); drawdown = Math.max(drawdown, peak - equity);
  }
  const fills = rows.flatMap(r => r.fills ?? []);
  const mark = key => { const xs = fills.filter(f => f[key] != null); return xs.length ? xs.reduce((s, f) => s + f[key] * 100, 0) / xs.length : null; };
  return { markets: rows.length, filled: rows.filter(r => r.fills?.length).length,
    pnl: sum(rows, 'totalUsd'), pairs: sum(rows, 'pairedProfitUsd'), leftover: sum(rows, 'unpairedPnlUsd'),
    rebates: sum(rows, 'rebateUsd'), withoutRebates: rows.reduce((s, r) => s + (r.tradingPnlUsd ?? r.totalUsd - r.rebateUsd), 0),
    maxDrawdownByMarketStart: drawdown, worst: Math.min(0, ...rows.map(r => r.totalUsd)), fills: fills.length,
    mark5c: mark('markout5'), mark30c: mark('markout30'), cost: rows.reduce((s, r) => s + r.up.cost + r.down.cost, 0) };
}
for (const name of ['mm', 'mm2', 'fv3', 'fv6', 'mm3']) {
  const dir = path.join(root, 'lab/run', name, 'data');
  if (!fs.existsSync(dir)) continue;
  for (const file of fs.readdirSync(dir).filter(f => f.startsWith('mm-markets') && f.endsWith('.ndjson'))) {
    const rows = fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(l => l.trim()).map(JSON.parse)
      .filter(r => r.startSec * 1000 >= sinceMs);
    const times = rows.map(r => r.startSec);
    const groups = key => Object.fromEntries([...new Set(rows.map(key))].sort().map(v => [v, stats(rows.filter(r => key(r) === v))]));
    console.log(JSON.stringify({ name, file, first: times.length ? new Date(Math.min(...times) * 1000).toISOString() : null,
      last: times.length ? new Date(Math.max(...times) * 1000).toISOString() : null,
      duplicates: rows.length - new Set(rows.map(r => r.slug)).size, all: stats(rows), coins: groups(r => r.coin), days: groups(eatDay) }));
  }
}

"""Independent reconciliation of the exported replay, caches and frozen settings."""
import csv
import datetime as dt
import hashlib
import json
from pathlib import Path
import MetaTrader5 as mt5
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-tokyo-fix'
r=json.loads((OUT/'report.json').read_text());frozen=json.loads((OUT/'frozen-plan.json').read_text())
assert hashlib.sha256((ROOT/'scripts/forex-tokyo-plan.json').read_bytes()).hexdigest()==frozen['sha256']
with (OUT/'trades.csv').open(newline='') as f:rows=list(csv.DictReader(f))
checks=[]
for name,summary in r['results'].items():
    trades=[x for x in rows if x['scenario']==name and x['status']=='trade']
    assert len(trades)==summary['trades']
    assert abs(sum(float(x['pnlUsd']) for x in trades)-summary['netUsd'])<1e-7
    assert len({x['date'] for x in trades})==len(trades)
    for trade in trades:
        entry=float(trade['entry']);exit_price=float(trade['exit']);lots=float(trade['lots'])
        gross_jpy=(entry-exit_price)*lots*100000
        cache=OUT/'ticks'/('USDJPY-'+trade['date']+'.npz')
        with np.load(cache,allow_pickle=False) as z:t=z['ticks']
        close_ticks=t[t['time_msc']==int(trade['exitRawMs'])]
        # Equal-time quotes are permitted. Find the snapshot consistent with the fill.
        cost=next(c for c in r['plan']['costScenarios'] if c['name']==name)
        slip=cost['adverseSlippagePipsPerFill']*.01
        chosen=close_ticks[np.isclose(close_ticks['ask']+slip,exit_price,rtol=0,atol=1e-9)]
        assert len(chosen), 'Exit price has no matching historical ask'
        possible=[gross_jpy/float(x['ask'] if gross_jpy>=0 else x['bid'])-float(trade['commissionUsd']) for x in chosen]
        assert min(abs(p-float(trade['pnlUsd'])) for p in possible)<1e-7
        assert abs((int(trade['exitRawMs'])-int(trade['entryRawMs']))/1000-float(trade['durationSeconds']))<1e-7
    checks.append(dict(scenario=name,reconciledTrades=len(trades),netUsd=summary['netUsd']))
for item in r['sessionManifest']:
    if item['sha256']:
        path=OUT/'ticks'/('USDJPY-'+item['date']+'.npz')
        assert hashlib.sha256(path.read_bytes()).hexdigest()==item['sha256']
safety=None
if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=60000):raise RuntimeError(str(mt5.last_error()))
try:
    term=mt5.terminal_info();positions=mt5.positions_get();orders=mt5.orders_get()
    safety=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),connected=term.connected,algoTradingEnabled=term.trade_allowed,openPositions=None if positions is None else len(positions),pendingOrders=None if orders is None else len(orders))
finally:mt5.shutdown()
source=json.loads((OUT/'source-review.json').read_text())
for item in source['files']:
    path=OUT/'source'/item['path'];item['archivedUtf8Sha256']=hashlib.sha256(path.read_bytes()).hexdigest()
(OUT/'source-review.json').write_text(json.dumps(source,indent=2),encoding='utf-8')
audit=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='passed',frozenPlanSha256=frozen['sha256'],scenarios=checks,nonemptySessionCaches=sum(x['count']>0 for x in r['sessionManifest']),totalQuoteRecords=sum(x['count'] for x in r['sessionManifest']),terminalSafety=safety,ordersPlaced=False,limitations='Reconciliation validates implementation arithmetic and cached-record consistency, not historical quote provenance, actual fills or profitability outside the simulated sample.')
(OUT/'audit.json').write_text(json.dumps(audit,indent=2))
r['terminalSafety']=safety
(OUT/'report.json').write_text(json.dumps(r,indent=2),encoding='utf-8')
print(json.dumps(audit))

"""Independent reconciliation of deep-study CSV fills and immutable data snapshots."""
import csv
import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import numpy as np
import MetaTrader5 as mt5

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/forex-tokyo-deep'


def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    spec=importlib.util.spec_from_file_location('deep',ROOT/'scripts/forex-tokyo-deep.py');deep=importlib.util.module_from_spec(spec);spec.loader.exec_module(deep)
    r=json.loads((OUT/'report.json').read_text());plan=json.loads((ROOT/'scripts/forex-tokyo-plan.json').read_text());frozen=json.loads((OUT/'frozen-plan.json').read_text())
    assert digest(ROOT/'scripts/forex-tokyo-deep-plan.json')==frozen['sha256']
    assert digest(ROOT/'scripts/forex-tokyo-plan.json')==frozen['plan']['baselinePlanSha256']
    with (OUT/'trades.csv').open(newline='') as f:rows=list(csv.DictReader(f))
    grouped={};totals={};counts={}
    for row in rows:
        if row['status']!='trade':continue
        grouped.setdefault(row['date'],[]).append(row)
        key=row['analysis'];totals[key]=totals.get(key,0)+float(row['pnlUsd']);counts[key]=counts.get(key,0)+1
    checked=0;reconstructed=[]
    for day,records in sorted(grouped.items()):
        ticks=deep.load_ticks(day);ts=ticks['time_msc']
        for row in records:
            name=row['analysis'];costname='severe' if name.endswith('severe') else 'stress' if name.endswith('stress') else 'higher_fee'
            cost=next(x for x in r['deepPlan']['costScenarios'] if x['name']==costname)
            entry_ms=int(row['entryRawMs']);exit_ms=int(row['exitRawMs']);ei=int(np.searchsorted(ts,entry_ms,side='right'))-1;xi=int(np.searchsorted(ts,exit_ms,side='right'))-1
            assert int(ts[ei])==int(row['entryQuoteRawMs']) and int(ts[xi])==int(row['exitQuoteRawMs'])
            assert int(row['entryQuoteRawMs'])<=entry_ms and int(row['exitQuoteRawMs'])<=exit_ms
            assert entry_ms-ts[ei]<=5000 and exit_ms-ts[xi]<=5000
            slip=cost['adverseSlippagePipsPerFill']*.01
            expected_entry=float(ticks['bid'][ei]-slip)
            expected_exit=float((max(float(row['stop']),ticks['ask'][xi]) if row['reason']=='stop' else ticks['ask'][xi])+slip)
            assert abs(expected_entry-float(row['entry']))<1e-8
            assert abs(expected_exit-float(row['exit']))<1e-8
            gross_jpy=(expected_entry-expected_exit)*3000
            conversion=float(ticks['ask'][xi] if gross_jpy>=0 else ticks['bid'][xi])
            fee=.03*cost['commissionRoundTripUsdPerLot']
            assert abs(gross_jpy/conversion-fee-float(row['pnlUsd']))<1e-7
            assert abs((exit_ms-entry_ms)/1000-float(row['durationSeconds']))<1e-7
            if name=='combined_higher_fee':
                # Reconstruct an independent marked path for the principal full-history result.
                marks=[]
                for quote in ticks[ei:xi+1]:
                    mark_jpy=(expected_entry-float(quote['ask'])-slip)*3000
                    marks.append(mark_jpy/float(quote['ask'] if mark_jpy>=0 else quote['bid'])-fee)
                marks.append(float(row['pnlUsd']));reconstructed.append((day,marks,float(row['pnlUsd'])))
            checked+=1
    summary=[]
    for name,count in counts.items():
        s=r['results'][name]
        assert s['trades']==count and abs(s['netUsd']-totals[name])<1e-7
        assert abs(sum(v.get('netUsd',v.get('pnlUsd',0)) for v in s['yearly'].values())-s['netUsd'])<1e-7
        summary.append(dict(analysis=name,trades=count,netUsd=totals[name]))
    equity=plan['startingEquityUsd'];peak=equity;drawdown=0
    for day,marks,pnl in sorted(reconstructed):
        for mark in marks:
            value=equity+mark;peak=max(peak,value);drawdown=max(drawdown,peak-value)
        equity+=pnl
    if reconstructed:assert abs(drawdown-r['results']['combined_higher_fee']['maxTickEquityDrawdownUsd'])<1e-7
    caches=[];quote_count=0
    for name in ('older','original','control'):
        path=OUT/(name+'-manifest.json')
        if not path.exists():continue
        manifest=json.loads(path.read_text())
        for session in manifest['sessions']:
            if session['sha256']:
                path=ROOT/session['file'];assert digest(path)==session['sha256'];quote_count+=session['count'];caches.append(str(path.relative_to(ROOT)))
    clock=json.loads((OUT/'clock-audit.json').read_text())
    for row in clock['rows']:
        expected=2 if row['sunday'][5:7]=='01' or row['sunday'] in ('2025-11-02','2026-11-01') else 3
        assert row['inferredWholeHourOffset']==expected
        assert abs(row['residualSeconds'])<600
    if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=60000):raise RuntimeError(str(mt5.last_error()))
    try:
        term=mt5.terminal_info();positions=mt5.positions_get();orders=mt5.orders_get()
        safety=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),connected=term.connected,algoTradingEnabled=term.trade_allowed,openPositions=None if positions is None else len(positions),pendingOrders=None if orders is None else len(orders))
    finally:mt5.shutdown()
    files=['forex-tokyo-deep-plan.json','forex-tokyo-deep-data.py','forex-tokyo-execution.py','forex-tokyo-deep.py','forex-tokyo-clock-audit.py','forex-tokyo-deep-audit.py']
    audit=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='passed',financialRowsReconciled=checked,uniqueHashedSessionFiles=len(set(caches)),quoteRecordsInRequestedSessions=quote_count,weekendClockChecks=len(clock['rows']),independentlyRebuiltCombinedTickDrawdownUsd=drawdown,scenarios=summary,terminalSafety=safety,sourceSha256={x:digest(ROOT/'scripts'/x) for x in files},reportSha256=digest(OUT/'report.json'),tradesCsvSha256=digest(OUT/'trades.csv'),ordersPlaced=False,sammyModified=False,limits='Arithmetic, causality and data-integrity reconciliation does not independently establish archived quote provenance, real fills, historical commission or future profitability.')
    (OUT/'audit.json').write_text(json.dumps(audit,indent=2))
    print(json.dumps({k:v for k,v in audit.items() if k not in ('scenarios','sourceSha256')}))


if __name__=='__main__':main()

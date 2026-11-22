"""Readonly MT5 tick export for the predeclared Tokyo-fix robustness audit."""
import argparse
import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import time
import numpy as np
import MetaTrader5 as mt5

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-tokyo-deep'
spec=importlib.util.spec_from_file_location('tokyo',ROOT/'scripts/forex-tokyo-replay.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


def main():
    p=argparse.ArgumentParser();p.add_argument('mode',choices=['probe','original','older','control']);p.add_argument('--from-date',help='Availability-based older archive lower bound, not a performance filter');a=p.parse_args()
    OUT.mkdir(parents=True,exist_ok=True);cache=OUT/'ticks';cache.mkdir(exist_ok=True)
    raw=(ROOT/'scripts/forex-tokyo-deep-plan.json').read_bytes();plan=json.loads(raw)
    frozen=OUT/'frozen-plan.json';sha=hashlib.sha256(raw).hexdigest()
    if frozen.exists() and json.loads(frozen.read_text())['sha256']!=sha:raise RuntimeError('Deep plan changed after freezing')
    if not frozen.exists():frozen.write_text(json.dumps(dict(frozenAt=dt.datetime.now(m.UTC).isoformat(),sha256=sha,plan=plan),indent=2))
    assert hashlib.sha256((ROOT/plan['baselinePlan']).read_bytes()).hexdigest()==plan['baselinePlanSha256']
    base=json.loads((ROOT/plan['baselinePlan']).read_text());holidays,meta=m.holidays_get(base['holidaysUrl'])
    if a.mode=='probe':dates=[dt.date.fromisoformat(x) for x in plan['probeDates']]
    else:
        period=plan['extendedHistory'] if a.mode=='older' else plan['originalHistory']
        d=dt.date.fromisoformat(period['start']);end=dt.date.fromisoformat(period['endInclusive']);dates=[]
        if a.from_date:
            if a.mode!='older':raise RuntimeError('Availability bound only applies to older history')
            d=max(d,dt.date.fromisoformat(a.from_date))
        while d<=end:
            if (a.mode=='control' and m.business_day(d,holidays) and not m.admitted(d,holidays)) or (a.mode!='control' and m.admitted(d,holidays)):dates.append(d)
            d+=dt.timedelta(days=1)
    print(json.dumps(dict(mode=a.mode,dates=len(dates),planSha256=sha)),flush=True)
    if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=60000):raise RuntimeError(str(mt5.last_error()))
    rows=[];manifest_path=OUT/(a.mode+'-manifest.json')
    previous={}
    if manifest_path.exists():previous={x['date']:x for x in json.loads(manifest_path.read_text())['sessions']}
    try:
        account=mt5.account_info();terminal=mt5.terminal_info();info=mt5.symbol_info('USDJPY')
        if account is None or not terminal.connected or 'FundedNext' not in account.company or account.currency!='USD':raise RuntimeError('Expected connected FundedNext USD account')
        if info is None or info.currency_profit!='JPY' or info.trade_contract_size!=100000:raise RuntimeError('Unexpected USDJPY contract')
        tick=mt5.symbol_info_tick('USDJPY');now=time.time()
        clock=dict(checkedAt=dt.datetime.now(m.UTC).isoformat(),tickMinusHostSeconds=None if tick is None else tick.time-now,expectedOffsetSeconds=int(dt.datetime.now(m.UTC).astimezone(m.NY).utcoffset().total_seconds())+7*3600)
        for i,day in enumerate(dates,1):
            center,offset=m.raw_start(day)
            # Original dates need enough history for +/-1h and +/-5m tests.
            extended=a.mode=='original'
            begin=center-dt.timedelta(minutes=70 if extended else 1)
            end=center+dt.timedelta(minutes=100 if extended else 45)
            label='wide' if extended else 'core';path=cache/f'USDJPY-{day}-{label}.npz'
            old=previous.get(str(day));t=None;err=None
            if path.exists():
                with np.load(path,allow_pickle=False) as z:t=z['ticks']
            elif old is not None and old['count']==0 and old.get('error') is None:
                rows.append(old);continue
            else:
                t=mt5.copy_ticks_range('USDJPY',begin,end,mt5.COPY_TICKS_INFO)
                if t is None:err=str(mt5.last_error())
                elif len(t):np.savez_compressed(path,ticks=t)
            row=dict(date=str(day),clockOffsetHours=offset,count=0 if t is None else len(t),firstRawMs=None if t is None or not len(t) else int(t['time_msc'][0]),lastRawMs=None if t is None or not len(t) else int(t['time_msc'][-1]),rawFrom=begin.isoformat(),rawTo=end.isoformat(),file=str(path.relative_to(ROOT)).replace('\\','/'),sha256=hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None,error=err)
            rows.append(row)
            if i%25==0 or a.mode=='probe' or i==len(dates):
                result=dict(generatedAt=dt.datetime.now(m.UTC).isoformat(),mode=a.mode,holidaySource=meta,clock=clock,sessions=rows,ordersPlaced=False)
                manifest_path.write_text(json.dumps(result,indent=2))
                print(json.dumps(dict(done=i,total=len(dates),date=str(day),ticks=row['count'],error=err)),flush=True)
        positions=mt5.positions_get();orders=mt5.orders_get();terminal=mt5.terminal_info()
        safety=dict(checkedAt=dt.datetime.now(m.UTC).isoformat(),algoTradingEnabled=terminal.trade_allowed,openPositions=None if positions is None else len(positions),pendingOrders=None if orders is None else len(orders))
        result=dict(generatedAt=dt.datetime.now(m.UTC).isoformat(),mode=a.mode,holidaySource=meta,clock=clock,sessions=rows,safety=safety,availabilityBasedFromDate=a.from_date,availabilityReason='2010/2015 probes failed; 2018/2019/2020/2022 probes returned ticks. Bound chosen by data availability before older-period results, not performance.' if a.from_date else None,ordersPlaced=False)
        manifest_path.write_text(json.dumps(result,indent=2))
        print(json.dumps(dict(mode=a.mode,sessions=len(rows),nonempty=sum(x['count']>0 for x in rows),ticks=sum(x['count'] for x in rows),safety=safety)),flush=True)
    finally:mt5.shutdown()


if __name__=='__main__':main()

"""One frozen failed-breakout reversal hypothesis, offline and exploratory."""
import datetime as dt
import hashlib
import html
import importlib.util
import json
from pathlib import Path
import sys
import numpy as np
import pandas as pd

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-failed-breakout'
spec=importlib.util.spec_from_file_location('range_execution',ROOT/'scripts/forex-range-reversion.py')
rr=importlib.util.module_from_spec(spec);spec.loader.exec_module(rr)


def get_plan():
    original=json.loads((ROOT/'scripts/forex-range-plan.json').read_text())
    execution=original['execution']
    execution.update(maximumHoldMinutes=120,forceFlatUtcMinute=720,entry='Next M1 open after completed M5 reversal, between 06:00 and 10:00 UTC; flat at 12:00 UTC',newsFilter='None; includes economic-release days')
    return dict(version='failed-breakout-reversal-v1',executionEnabled=False,symbols=['EURUSD','GBPUSD','AUDUSD','NZDUSD'],period=['2025-07-01','2026-11-14'],evidence='Exploratory: these dates and symbols were previously viewed under other strategies. No untouched holdout or verified future edge claimed.',signal=dict(rangeStartUtcMinute=0,rangeEndUtcMinute=360,entryStartUtcMinute=360,entryEndUtcMinute=600,minimumRangePips=15,maximumRangePips=100,minimumSweepPips=1,stopBufferPips=1,minimumStopPips=5,maximumStopPips=30,minimumNetRewardToRisk=1,rule='Establish 00:00-06:00 UTC high/low from complete active M5 candles. A completed 06:00-10:00 M5 candle sweeps at least 1 pip beyond a boundary, then closes strictly inside the established range with candle body pointing inward. Reject bars sweeping both boundaries. Enter next M1 open; stop 1 pip beyond sweep extreme; target opposite range boundary, frozen. No grid, averaging down or Martingale.'),execution=execution,accountReplay=original['accountReplay'],decision=dict(minimumPortfolioTrades=100,minimumProfitFactor=1.1,maximumIntradayDrawdownUsd=250,requirements='Portfolio net positive in base and stress; both calendar years positive; no challenge breach; 95% four-week block-bootstrap lower bound >0. Passing only permits fresh validation.'),limitations=original['limitations']+['Four USD pairs are correlated; portfolio permits only one position total and two entries per UTC day','Parameter choices are hypotheses. No optimization on this exploratory period. Future research needs fresh reserved data.'],sources=[execution['costSource'],'https://www.dukascopy.com/swiss/english/marketwatch/historical/'])


def make_signals(df,plan):
    b=rr.fx.aggregate(df,5)
    active=(df.bid_volume+df.ask_volume).resample('5min',label='right',closed='left').sum()>0
    b['active']=active.reindex(b.index,fill_value=False)
    minute=b.index.hour*60+b.index.minute
    initial=b[(minute>0)&(minute<=360)].copy()
    initial['date']=initial.index.date
    ranges=initial.groupby('date').agg(upper=('high','max'),lower=('low','min'),count=('close','count'),active=('active','sum'))
    ranges=ranges[(ranges['count']==72)&(ranges['active']==72)]
    width=(ranges.upper-ranges.lower)/.0001
    ranges=ranges[(width>=plan['signal']['minimumRangePips'])&(width<=plan['signal']['maximumRangePips'])]
    keys=pd.Series(b.index.date,index=b.index)
    upper=keys.map(ranges.upper);lower=keys.map(ranges.lower)
    cfg=plan['signal'];sweep=cfg['minimumSweepPips']*.0001
    inside=(b.close>lower)&(b.close<upper)
    long=(b.low<=lower-sweep)&(b.high<upper+sweep)&inside&(b.close>b.open)
    short=(b.high>=upper+sweep)&(b.low>lower-sweep)&inside&(b.close<b.open)
    allowed=(minute>cfg['entryStartUtcMinute'])&(minute<cfg['entryEndUtcMinute'])
    side=np.where(allowed&long,1,np.where(allowed&short,-1,0))
    stop=np.where(side==1,b.low-cfg['stopBufferPips']*.0001,b.high+cfg['stopBufferPips']*.0001)
    target=np.where(side==1,upper,lower)
    result=pd.DataFrame(dict(side=side,stop=stop,target=target,rangeHigh=upper,rangeLow=lower),index=b.index)
    return result[(result.side!=0)&b.active&result.stop.notna()&result.target.notna()]


def main():
    OUT.mkdir(parents=True,exist_ok=True)
    plan=get_plan();raw=json.dumps(plan,sort_keys=True).encode();sha=hashlib.sha256(raw).hexdigest()
    frozen=OUT/'frozen-plan.json'
    if frozen.exists():assert json.loads(frozen.read_text())['sha256']==sha,'Frozen plan changed'
    else:frozen.write_text(json.dumps(dict(frozenAt=dt.datetime.now(dt.timezone.utc).isoformat(),sha256=sha,plan=plan),indent=2))
    if '--freeze' in sys.argv:print('Frozen '+sha);return
    data={};frames={};events={};quality=[]
    for s in plan['symbols']:
        p=ROOT/'data'/('forex-research' if s in ['EURUSD','GBPUSD'] else 'forex-range-reversion')/'cache'/f'{s}-m1.pkl'
        data[s]=pd.read_pickle(p);frames[s],excluded=rr.day_sessions(data[s],360,720);events[s]=make_signals(data[s],plan)
        quality.append(dict(symbol=s,rows=len(data[s]),sha256=hashlib.sha256(p.read_bytes()).hexdigest(),excludedSessions=excluded))
    runs=[]
    for name,syms in [(s,[s]) for s in plan['symbols']]+[('portfolio',plan['symbols'])]:
        for cn,cost in plan['execution']['costs'].items():
            run=rr.simulate({s:frames[s] for s in syms},{s:events[s] for s in syms},plan,cost,*plan['period'])
            run.update(name=name,cost=cn);runs.append(run)
            m=run['metrics'];print(json.dumps(dict(name=name,cost=cn,trades=m['trades'],net=round(m['netUsd'],2),pf=m['profitFactor'])),flush=True)
    audited=0
    for r in runs:
        prev=None;entries={}
        for t in r['trades']:
            side=1 if t['side']=='long' else -1
            expected=side*(t['exit']-t['entry'])*t['lots']*100000-t['commissionUsd']
            assert abs(expected-t['pnlUsd'])<1e-7
            op=pd.Timestamp(t['entryTime']);cl=pd.Timestamp(t['exitTime'])
            assert op.date()==cl.date() and 360<op.hour*60+op.minute<600 and cl.hour*60+cl.minute<=720
            assert prev is None or op>prev
            prev=cl;entries[op.date()]=entries.get(op.date(),0)+1;assert entries[op.date()]<=2
            cost=plan['execution']['costs'][r['cost']]
            risk=(abs(t['entry']-t['stop'])*100000+cost['slippagePips']*10+cost['roundTripCommissionPerLotUsd'])*t['lots']
            assert risk<=15+1e-7
            raw=data[t['symbol']].loc[op]
            bid,ask,spread=rr.execution_quote(raw[['bid_open','bid_high','bid_low','bid_close','ask_open','ask_high','ask_low','ask_close']].to_numpy(),t['symbol'],cost)
            price=ask[0]+cost['slippagePips']*.0001 if side==1 else bid[0]-cost['slippagePips']*.0001
            assert abs(price-t['entry'])<1e-10
            audited+=1
        assert abs(sum(t['pnlUsd'] for t in r['trades'])-sum(d['pnlUsd'] for d in r['daily']))<1e-6
    checks=[]
    for r in runs:
        if r['name']!='portfolio':continue
        m=r['metrics'];g=plan['decision']
        values={'sample':m['trades']>=g['minimumPortfolioTrades'],'net positive':m['netUsd']>0,'profit factor':m['profitFactor'] is not None and m['profitFactor']>=g['minimumProfitFactor'],'drawdown':m['maxIntradayEquityDrawdownUsd']<=g['maximumIntradayDrawdownUsd'],'no breach':m['firstRuleBreach'] is None,'weekly confidence':m['bootstrapMeanWeeklyPnl95PctUsd'][0] is not None and m['bootstrapMeanWeeklyPnl95PctUsd'][0]>0}
        for y in ['2025','2026']:values['positive '+y]=m['calendarYearNetUsd'].get(y,0)>0
        checks.extend(dict(cost=r['cost'],check=k,passed=bool(v)) for k,v in values.items())
    decision='eligible_for_fresh_validation_only' if all(c['passed'] for c in checks) else 'fails_screen_no_deployment'
    report=dict(decision=decision,checks=checks,planSha256=sha,implementationSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),executionDependencySha256=hashlib.sha256((ROOT/'scripts/forex-range-reversion.py').read_bytes()).hexdigest(),quality=quality,runs=runs,audit=dict(passed=True,fills=audited),executionEnabled=False)
    (OUT/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False))
    pd.DataFrame([dict(run=r['name'],cost=r['cost'],**r['metrics']) for r in runs]).to_csv(OUT/'comparison.csv',index=False)
    pd.DataFrame([dict(run=r['name'],cost=r['cost'],**t) for r in runs for t in r['trades']]).to_csv(OUT/'trades.csv',index=False)
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig,ax=plt.subplots(figsize=(11,4.5))
    for r in runs:
        if r['name']=='portfolio':
            d=pd.DataFrame(r['daily']);ax.plot(pd.to_datetime(d.date),d.pnlUsd.cumsum(),label=r['cost'])
    ax.axhline(0,color='black',linewidth=.6);ax.axhline(-541.81,color='red',linestyle=':',label='challenge floor');ax.legend();ax.grid(alpha=.25);ax.set_ylabel('Simulated cumulative net P&L, USD');ax.set_title('Exploratory failed-breakout reversals | one portfolio position | after costs');fig.tight_layout();fig.savefig(OUT/'equity.png',dpi=160);plt.close(fig)
    rows=''
    for r in runs:
        m=r['metrics'];pf='n/a' if m['profitFactor'] is None else f"{m['profitFactor']:.2f}"
        rows+=f"<tr><td>{r['name']}</td><td>{r['cost']}</td><td>{m['trades']}</td><td>${m['netUsd']:+.2f}</td><td>{pf}</td><td>${m['maxIntradayEquityDrawdownUsd']:.2f}</td></tr>"
    page=f'''<!doctype html><html><head><meta charset="utf-8"><title>Failed breakout research</title><style>body{{font:16px system-ui;max-width:1100px;margin:30px auto;padding:15px}}td,th{{padding:8px;border-bottom:1px solid #ddd}}pre{{white-space:pre-wrap;background:#f4f6f8;padding:12px}}img{{width:100%}}</style></head><body><h1>Failed-breakout reversal experiment</h1><p><strong>{decision}</strong>. Historical simulation, July 2025 through 13 November 2026. Previously viewed data: exploratory evidence only. No orders or account connection.</p><img src="equity.png"><table><tr><th>Run</th><th>Costs</th><th>Trades</th><th>Net</th><th>PF</th><th>Intraday drawdown</th></tr>{rows}</table><p>Each individual-pair run is separate. The portfolio allows one position total and two daily entries. Research continues after hypothetical breaches; an actual challenge would end at its first breach. Daily curve is realized end-of-session cash; intraday marked drawdown is reported separately.</p><h2>Decision checks</h2><pre>{html.escape(json.dumps(checks,indent=2))}</pre><h2>Frozen plan</h2><pre>{html.escape(json.dumps(plan,indent=2))}</pre><h2>Execution audit</h2><p>{audited} simulated fills reconciled to cash, reference quotes, risk and position limits.</p><p>Files: <a href="report.json">complete results and rejection counts</a>, <a href="comparison.csv">comparison</a>, <a href="trades.csv">fills</a>, <a href="frozen-plan.json">frozen plan</a>.</p></body></html>'''
    (OUT/'report.html').write_text(page,encoding='utf-8')
    print(json.dumps(dict(decision=decision,audited=audited)),flush=True)


if __name__=='__main__':main()

"""Offline H4/daily trend experiment; no broker or order API."""
import datetime as dt
import hashlib
import html
import importlib.util
import json
import math
from pathlib import Path
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/forex-h4-trend'
PLAN = ROOT / 'scripts/forex-trend-plan.json'
spec = importlib.util.spec_from_file_location('execution_helpers', ROOT / 'scripts/forex-backtest.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)


def bars(df, rule):
    agg = {s+'_'+f: a for s in ['bid','ask'] for f,a in [('open','first'),('high','max'),('low','min'),('close','last')]}
    b = df.resample(rule,label='right',closed='left').agg(agg)
    volume = (df.bid_volume + df.ask_volume).resample(rule,label='right',closed='left').sum()
    count = df.bid_open.resample(rule,label='right',closed='left').count()
    # Require a full H4 candle; daily Friday bars include valid flat post-close minutes.
    minimum = 240 if rule == '4h' else 1440
    b = b[(volume > 0) & (count == minimum)].copy()
    for f in ['open','high','low','close']:
        b[f] = (b['bid_'+f]+b['ask_'+f])/2
    prev = b.close.shift(1)
    b['atr'] = pd.concat([b.high-b.low,(b.high-prev).abs(),(b.low-prev).abs()],axis=1).max(axis=1).rolling(14,min_periods=14).mean()
    return b


def signals(df, plan):
    cfg = plan['rules']
    h = bars(df,'4h')
    d = bars(df,'1D')
    d['ema'] = d.close.ewm(span=cfg['dailyEmaBars'],adjust=False,min_periods=cfg['dailyEmaBars']).mean()
    daily = d[['close','ema']].reindex(h.index,method='ffill')
    upper = h.high.shift(1).rolling(cfg['h4BreakoutBars']).max()
    lower = h.low.shift(1).rolling(cfg['h4BreakoutBars']).min()
    long = (h.close>upper)&(h.close.shift(1)<=upper.shift(1))&(daily.close>daily.ema)
    short = (h.close<lower)&(h.close.shift(1)>=lower.shift(1))&(daily.close<daily.ema)
    allowed = np.isin(h.index.hour,cfg['entryHoursUtc']) & ((h.index.day_of_week<4)|((h.index.day_of_week==4)&(h.index.hour<=cfg['fridayLastEntryHourUtc'])))
    side = np.where(long&allowed,1,np.where(short&allowed,-1,0))
    strength = pd.Series(np.where(side==1,(h.close-upper)/h.atr,(lower-h.close)/h.atr),index=h.index)
    events = pd.DataFrame(dict(side=side,atr=h.atr,strength=strength,close=h.close,exitLow=h.low.shift(1).rolling(cfg['h4ExitBars']).min(),exitHigh=h.high.shift(1).rolling(cfg['h4ExitBars']).max()),index=h.index)
    return events


def swap_multiplier(previous_server_date):
    return 3 if previous_server_date.weekday()==2 else 1


def tighten_stop(side, old, close, atr, multiple=3):
    proposed = close-side*multiple*atr
    return max(old,proposed) if side==1 else min(old,proposed)


def run(data, events, plan, cost):
    syms=sorted(data)
    common=data[syms[0]].index
    for s in syms[1:]: common=common.intersection(data[s].index)
    common=common[(common>=pd.Timestamp(plan['period'][0],tz='UTC'))&(common<pd.Timestamp(plan['period'][1],tz='UTC'))]
    if len(common)==0: raise ValueError('No common data')
    arrays={}
    for s in syms:
        a=data[s].loc[common,['bid_open','bid_high','bid_low','bid_close','ask_open','ask_high','ask_low','ask_close']].to_numpy(copy=True)
        spread=a[:,4]-a[:,0]
        width=np.maximum(spread*cost['spreadMultiplier'],cost['spreadPips'][s]*.0001)
        a[:,:4]-=((width-spread)/2)[:,None]
        a[:,4:]+=((width-spread)/2)[:,None]
        arrays[s]=a
    timestamps=common.as_unit('ns').asi8
    server_days=common.tz_convert('Europe/Athens').date
    eventmap={s:{t.value:r.to_dict() for t,r in events[s].iterrows()} for s in syms}
    possible=set().union(*(set(v) for v in eventmap.values()))
    cfg=plan['rules']; risk=plan['portfolio']; acct=risk['account']
    balance=peak=acct['initialEquityUsd']; dd=0.; pos=None
    trades=[]; daily=[]; current_day=None; day_open=balance; day_low=balance; entries=0
    first_breach=first_target=None; slip=cost['slippagePips']*.0001;last_mark=balance
    def close_trade(fill,reason,stamp):
        nonlocal balance,pos,first_target
        balance+=pos['side']*(fill-pos['entry'])*pos['lots']*100000-pos['fee']/2
        pnl=balance-pos['before']
        trades.append(dict(symbol=pos['symbol'],entryTime=str(pd.Timestamp(pos['opened'],tz='UTC')),exitTime=str(pd.Timestamp(stamp,tz='UTC')),side='long' if pos['side']==1 else 'short',entry=pos['entry'],exit=fill,lots=pos['lots'],initialStop=pos['initialStop'],finalStop=pos['stop'],commissionUsd=pos['fee'],swapUsd=pos['swap'],pnlUsd=pnl,reason=reason,heldMinutes=(int(stamp)-pos['opened'])/60e9,ambiguousStopAndTarget=False))
        if first_target is None and balance>=acct['targetEquityUsd']: first_target=str(pd.Timestamp(stamp,tz='UTC'))
        pos=None
    for i,stamp in enumerate(timestamps):
        day=server_days[i]
        if day!=current_day:
            if current_day is not None:
                daily.append(dict(date=str(current_day),pnlUsd=balance-day_open,endingEquityUsd=balance,markedEquityUsd=last_mark,worstEquityUsd=day_low,dailyLossFromOpeningEquityUsd=max(0,day_open-day_low),entries=entries,marginSkips=0))
            old_day=current_day; current_day=day; day_open=balance; day_low=balance; entries=0
            if pos is not None:
                debit=pos['lots']*cost['debitPerLotRolloverUsd']*swap_multiplier(old_day)
                balance-=debit; pos['swap']+=debit
        was_open=pos is not None
        if pos is not None:
            a=arrays[pos['symbol']][i]; side=pos['side']; qo,qh,ql,qc=a[:4] if side==1 else a[4:]
            e=eventmap[pos['symbol']].get(stamp)
            reason=None; fill=None
            if side*(qo-pos['stop'])<=0:
                fill=qo-side*slip; reason='stop_gap'
            elif common[i].weekday()==4 and common[i].hour>=cfg['fridayFlatHourUtc']:
                fill=qo-side*slip; reason='weekend_close'
            elif e is not None and ((side==1 and e['close']<e['exitLow']) or (side==-1 and e['close']>e['exitHigh'])):
                fill=qo-side*slip; reason='channel_exit'
            else:
                if e is not None and math.isfinite(e['atr']): pos['stop']=tighten_stop(side,pos['stop'],e['close'],e['atr'],cfg['trailingStopAtr'])
                fill,reason,_=fx.exit_fill(side,pos['entry'],pos['stop'],math.inf if side==1 else -math.inf,qo,qh,ql,slip)
            adverse=(ql if side==1 else qh)-side*slip
            favorable=qh if side==1 else ql
            if fill is not None:
                if reason in ['stop','stop_gap']: adverse=fill
                else: adverse=favorable=fill
                if reason=='stop_gap': favorable=fill
            low=balance+side*(adverse-pos['entry'])*pos['lots']*100000-pos['fee']/2
            high=balance+side*(favorable-pos['entry'])*pos['lots']*100000-pos['fee']/2
            peak=max(peak,high);dd=max(dd,peak-low);day_low=min(day_low,low)
            if first_breach is None and (low<=acct['floorUsd'] or day_open-low>=acct['dailyLossUsd']): first_breach=str(pd.Timestamp(stamp,tz='UTC'))
            if fill is not None: close_trade(fill,reason,stamp)
        if not was_open and stamp in possible and entries<risk['maximumEntriesPerServerDay'] and balance-day_open>-risk['internalDailyLossStopUsd']:
            candidates=[]
            for s in syms:
                e=eventmap[s].get(stamp)
                if e is None or not e['side'] or not math.isfinite(e['atr']): continue
                distance=cfg['initialStopAtr']*e['atr']
                if not cfg['minimumStopPips']*.0001<=distance<=cfg['maximumStopPips']*.0001:continue
                side=int(e['side']);a=arrays[s][i];entry=a[4]+slip if side==1 else a[0]-slip
                lots=fx.risk_lots(distance,slip,cost['commissionRoundTripPerLotUsd'],risk['riskUsd'])
                if lots<.01 or lots*100000*entry/risk['leverage']>risk['maximumMarginFraction']*balance:continue
                stop=entry-side*distance
                candidates.append(dict(symbol=s,side=side,entry=entry,stop=stop,initialStop=stop,lots=lots,fee=lots*cost['commissionRoundTripPerLotUsd'],swap=0.,before=balance,opened=int(stamp),strength=e['strength']))
            if candidates:
                candidates.sort(key=lambda p:(-p['strength'],p['symbol']));pos=candidates[0];balance-=pos['fee']/2;entries+=1
                # Execute protection on entry minute too; no free entry-bar excursion.
                a=arrays[pos['symbol']][i];side=pos['side'];qo,qh,ql,qc=a[:4] if side==1 else a[4:]
                fill,reason,_=fx.exit_fill(side,pos['entry'],pos['stop'],math.inf if side==1 else -math.inf,qo,qh,ql,slip)
                adverse=fill if fill is not None else (ql if side==1 else qh)-side*slip
                high=balance+side*((qh if side==1 else ql)-pos['entry'])*pos['lots']*100000-pos['fee']/2
                low=balance+side*(adverse-pos['entry'])*pos['lots']*100000-pos['fee']/2
                peak=max(peak,high);dd=max(dd,peak-low);day_low=min(day_low,low)
                if first_breach is None and (low<=acct['floorUsd'] or day_open-low>=acct['dailyLossUsd']):first_breach=str(pd.Timestamp(stamp,tz='UTC'))
                if fill is not None:close_trade(fill,reason,stamp)
        peak=max(peak,balance)
        last_mark=balance
        if pos is not None:
            a=arrays[pos['symbol']][i]
            closing_quote=a[3] if pos['side']==1 else a[7]
            last_mark+=pos['side']*(closing_quote-pos['entry'])*pos['lots']*100000-pos['fee']/2
    if pos is not None:raise AssertionError('Dataset ended with open risk')
    daily.append(dict(date=str(current_day),pnlUsd=balance-day_open,endingEquityUsd=balance,markedEquityUsd=last_mark,worstEquityUsd=day_low,dailyLossFromOpeningEquityUsd=max(0,day_open-day_low),entries=entries,marginSkips=0))
    m=fx.metrics(trades,daily,dict(maxIntradayEquityDrawdownUsd=dd,firstRuleBreach=first_breach,firstTargetAtClosedEquity=first_target,targetBeforeBreach=bool(first_target and (not first_breach or first_target<first_breach))))
    m['swapDebitsUsd']=sum(t['swapUsd'] for t in trades)
    m['commissionUsd']=sum(t['commissionUsd'] for t in trades)
    return dict(metrics=m,daily=daily,trades=trades)


def main():
    OUT.mkdir(exist_ok=True,parents=True)
    raw=PLAN.read_bytes();sha=hashlib.sha256(raw).hexdigest();plan=json.loads(raw)
    freeze=OUT/'frozen-plan.json'
    if freeze.exists():assert json.loads(freeze.read_text())['sha256']==sha,'Frozen plan changed'
    else:freeze.write_text(json.dumps(dict(frozenAt=dt.datetime.now(dt.timezone.utc).isoformat(),sha256=sha,plan=plan),indent=2))
    data={};events={};quality=[]
    for s in plan['symbols']:
        path=ROOT/'data'/('forex-research' if s in ['EURUSD','GBPUSD'] else 'forex-range-reversion')/'cache'/f'{s}-m1.pkl'
        data[s]=pd.read_pickle(path);events[s]=signals(data[s],plan)
        quality.append(dict(symbol=s,rows=len(data[s]),first=str(data[s].index[0]),last=str(data[s].index[-1]),sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
    results=[]
    for name,syms in [(s,[s]) for s in plan['symbols']]+[('portfolio',plan['symbols'])]:
        for cost_name,cost in plan['costs'].items():
            result=run({s:data[s] for s in syms},{s:events[s] for s in syms},plan,cost)
            result.update(name=name,cost=cost_name);results.append(result)
            print(json.dumps(dict(name=name,cost=cost_name,**result['metrics'])),flush=True)
    audited=0
    for r in results:
        prev=None
        for t in r['trades']:
            side=1 if t['side']=='long' else -1
            cash=side*(t['exit']-t['entry'])*t['lots']*100000-t['commissionUsd']-t['swapUsd']
            assert abs(cash-t['pnlUsd'])<1e-6
            op=pd.Timestamp(t['entryTime']);cl=pd.Timestamp(t['exitTime'])
            c=plan['costs'][r['cost']]
            expected_risk=(abs(t['entry']-t['initialStop'])*100000+c['slippagePips']*10+c['commissionRoundTripPerLotUsd'])*t['lots']
            assert expected_risk<=15+1e-7
            quote=data[t['symbol']].loc[op]
            spread=max((quote.ask_open-quote.bid_open)*c['spreadMultiplier'],c['spreadPips'][t['symbol']]*.0001)
            widening=(spread-(quote.ask_open-quote.bid_open))/2
            expected_entry=quote.ask_open+widening+c['slippagePips']*.0001 if side==1 else quote.bid_open-widening-c['slippagePips']*.0001
            assert abs(expected_entry-t['entry'])<1e-10
            assert prev is None or op>prev
            assert op.weekday()<5 and cl.weekday()<5
            assert (cl.normalize()-op.normalize()).days<5
            prev=cl;audited+=1
        assert abs(sum(t['pnlUsd'] for t in r['trades'])-sum(d['pnlUsd'] for d in r['daily']))<1e-6
    checks=[]
    for r in results:
        if r['name']!='portfolio':continue
        m=r['metrics'];g=plan['decision']
        checks.extend([dict(cost=r['cost'],check='sample',passed=m['trades']>=g['minimumPortfolioTrades']),dict(cost=r['cost'],check='net positive',passed=m['netUsd']>0),dict(cost=r['cost'],check='profit factor',passed=m['profitFactor'] is not None and m['profitFactor']>=g['minimumProfitFactor']),dict(cost=r['cost'],check='drawdown <=250',passed=m['maxIntradayEquityDrawdownUsd']<=g['maximumIntradayDrawdownUsd']),dict(cost=r['cost'],check='no breach',passed=m['firstRuleBreach'] is None),dict(cost=r['cost'],check='weekly confidence',passed=m['bootstrapMeanWeeklyPnl95PctUsd'][0] is not None and m['bootstrapMeanWeeklyPnl95PctUsd'][0]>0)])
        for y in ['2025','2026']:checks.append(dict(cost=r['cost'],check='positive '+y,passed=m['calendarYearNetUsd'].get(y,0)>0))
    for check in checks:check['passed']=bool(check['passed'])
    decision='eligible_for_fresh_validation_only' if all(c['passed'] for c in checks) else 'fails_screen_no_deployment'
    pd.DataFrame([dict(run=r['name'],cost=r['cost'],**t) for r in results for t in r['trades']]).to_csv(OUT/'trades.csv',index=False)
    pd.DataFrame([dict(run=r['name'],cost=r['cost'],**r['metrics']) for r in results]).to_csv(OUT/'comparison.csv',index=False)
    report=dict(decision=decision,checks=checks,planSha256=sha,implementationSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),quality=quality,results=results,audit=dict(passed=True,fills=audited),executionEnabled=False)
    (OUT/'report.json').write_text(json.dumps(report,indent=2,allow_nan=False))
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig,ax=plt.subplots(figsize=(11,4.5))
    for r in results:
        if r['name']=='portfolio':
            d=pd.DataFrame(r['daily']);ax.plot(pd.to_datetime(d.date),d.markedEquityUsd-plan['portfolio']['account']['initialEquityUsd'],label=r['cost'])
    ax.axhline(-541.81,color='red',linestyle=':',label='challenge floor');ax.axhline(0,color='black',linewidth=.6)
    ax.set_title('Exploratory H4/daily trend portfolio | one position | net of financing and costs')
    ax.set_ylabel('Simulated cumulative net P&L, USD');ax.legend();ax.grid(alpha=.25);fig.tight_layout();fig.savefig(OUT/'equity.png',dpi=160);plt.close(fig)
    rows=''
    for r in results:
        m=r['metrics'];pf='n/a' if m['profitFactor'] is None else f"{m['profitFactor']:.2f}"
        rows+=f"<tr><td>{r['name']}</td><td>{r['cost']}</td><td>{m['trades']}</td><td>${m['netUsd']:+.2f}</td><td>{pf}</td><td>${m['maxIntradayEquityDrawdownUsd']:.2f}</td><td>${m['swapDebitsUsd']:.2f}</td></tr>"
    page=f'''<!doctype html><html><head><meta charset="utf-8"><title>H4/daily trend research</title><style>body{{font:16px system-ui;max-width:1100px;margin:30px auto;padding:15px}}td,th{{padding:8px;border-bottom:1px solid #ddd}}pre{{white-space:pre-wrap;background:#f4f6f8;padding:12px}}img{{width:100%}}</style></head><body><h1>H4/daily trend experiment</h1><p><strong>Decision: {decision}</strong>. Historical simulation, no account connection. Exploratory data already seen in earlier studies; no claim of untouched confirmation. Each individual row is separate; only the portfolio enforces one position across all four pairs.</p><img src="equity.png"><table><tr><th>Run</th><th>Costs</th><th>Trades</th><th>Net</th><th>PF</th><th>Intraday drawdown</th><th>Swap debits</th></tr>{rows}</table><p>Curves continue after hypothetical breach. An actual challenge would have ended at its first loss breach. Assumed swaps are scenarios, not measured FundedNext charges. Daily dates are broker server dates.</p><h2>Checks</h2><pre>{html.escape(json.dumps(checks,indent=2))}</pre><h2>Frozen rules, costs and limitations</h2><pre>{html.escape(json.dumps(plan,indent=2))}</pre><h2>Quote provenance</h2><pre>{html.escape(json.dumps(quality,indent=2))}</pre><p>Files: <a href="comparison.csv">comparison</a>, <a href="trades.csv">fills</a>, <a href="report.json">complete results and audit</a>, <a href="frozen-plan.json">frozen plan</a>.</p></body></html>'''
    (OUT/'report.html').write_text(page,encoding='utf-8')
    print(json.dumps(dict(decision=decision,audited=audited)),flush=True)


if __name__=='__main__':main()

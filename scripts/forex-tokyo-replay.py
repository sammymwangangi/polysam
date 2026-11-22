"""Frozen Tokyo-fix rule replay on read-only FundedNext quote history.

No trade submission or terminal settings APIs. The upstream EA is never loaded.
"""
import argparse
import calendar
import csv
import datetime as dt
import hashlib
import html
import io
import json
from pathlib import Path
import time
import urllib.request
from zoneinfo import ZoneInfo
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-tokyo-fix'
PLAN=ROOT/'scripts/forex-tokyo-plan.json'
UTC=dt.timezone.utc
NY=ZoneInfo('America/New_York')


def business_day(day, holidays):
    return day.weekday()<5 and day not in holidays and not (day.month==1 and day.day<=3) and not (day.month==12 and day.day==31)


def rolled(day, holidays):
    while not business_day(day,holidays):day-=dt.timedelta(days=1)
    return day


def admitted(day, holidays):
    if not business_day(day,holidays):return False
    last=dt.date(day.year,day.month,calendar.monthrange(day.year,day.month)[1])
    return day==rolled(last,holidays) or any(day==rolled(dt.date(day.year,day.month,n),holidays) for n in (5,10,15,20,25))


def raw_start(day):
    utc=dt.datetime.combine(day,dt.time(0,55),UTC)
    offset=int(utc.astimezone(NY).utcoffset().total_seconds()/3600)+7
    return utc+dt.timedelta(hours=offset),offset


def holidays_get(url):
    path=OUT/'japanese-public-holidays.csv'
    if not path.exists():
        req=urllib.request.Request(url,headers={'User-Agent':'ForexResearch/1.0'})
        with urllib.request.urlopen(req,timeout=25) as r:raw=r.read()
        path.write_bytes(raw)
    raw=path.read_bytes()
    rows=list(csv.reader(io.StringIO(raw.decode('cp932'))))
    days={dt.datetime.strptime(r[0],'%Y/%m/%d').date() for r in rows[1:] if r and r[0]}
    return days,dict(url=url,sha256=hashlib.sha256(raw).hexdigest(),rows=len(days))


def replay(ticks,start_ms,plan,cost):
    """Return one trade, a market skip, or a data exclusion. Does not read MT5."""
    if ticks is None or not len(ticks):return dict(status='missing_ticks')
    ts=ticks['time_msc']; bid=ticks['bid']; ask=ticks['ask']
    if np.any(np.diff(ts)<0):return dict(status='invalid_tick_order')
    if np.any((bid<=0)|(ask<bid)|~np.isfinite(bid)|~np.isfinite(ask)):
        return dict(status='invalid_quotes')
    window_end=start_ms+plan['entryWindowMinutes']*60000
    # Missing opening coverage cannot be counted as a legitimate spread skip.
    first=int(np.searchsorted(ts,start_ms))
    if first==len(ts) or ts[first]-start_ms>plan['maxFillWaitSeconds']*1000:
        return dict(status='missing_opening_coverage')
    eligible=np.flatnonzero((ts>=start_ms)&(ts<window_end)&((ask-bid)<=plan['maxSignalSpreadPips']*plan['pipSize']+1e-9))
    if not len(eligible):
        last=int(np.searchsorted(ts,window_end))
        if last==len(ts) or np.max(np.diff(ts[first:last+1]),initial=0)>plan['maxAllowedQuoteGapSeconds']*1000:
            return dict(status='missing_entry_window')
        return dict(status='spread_skip')
    signal=int(eligible[0]); lag=cost['latencyMilliseconds']
    entry_i=int(np.searchsorted(ts,ts[signal]+lag))
    if entry_i==len(ts) or ts[entry_i]-(ts[signal]+lag)>plan['maxFillWaitSeconds']*1000:
        return dict(status='missing_entry_fill')
    slip=cost['adverseSlippagePipsPerFill']*plan['pipSize']
    entry=float(bid[entry_i]-slip)
    # Upstream sends a stop relative to its pre-send bid snapshot.
    stop=float(bid[signal]+plan['stopPips']*plan['pipSize'])
    due=int(ts[signal]//1000)*1000+plan['holdMinutesFromSignal']*60000
    clock_i=int(np.searchsorted(ts,due))
    if clock_i==len(ts):return dict(status='missing_clock_exit')
    hits=np.flatnonzero(ask[entry_i:clock_i+1]>=stop)
    trigger_i=entry_i+int(hits[0]) if len(hits) else clock_i
    reason='stop' if len(hits) else 'clock'
    trigger_ms=int(ts[trigger_i]) if reason=='stop' else due
    exit_i=int(np.searchsorted(ts,trigger_ms+lag))
    if exit_i==len(ts) or ts[exit_i]-(trigger_ms+lag)>plan['maxFillWaitSeconds']*1000:
        return dict(status='missing_exit_fill')
    if np.max(np.diff(ts[first:exit_i+1]),initial=0)>plan['maxAllowedQuoteGapSeconds']*1000:
        return dict(status='quote_gap')
    exit_price=float(ask[exit_i]+slip)
    units=plan['lots']*plan['contractUnitsPerLot']
    gross_jpy=(entry-exit_price)*units
    conversion=float(ask[exit_i] if gross_jpy>=0 else bid[exit_i])
    commission=plan['lots']*cost['commissionRoundTripUsdPerLot']
    gross=gross_jpy/conversion
    pnl=gross-commission
    marks_jpy=(entry-ask[entry_i:exit_i+1]-slip)*units
    conversion_marks=np.where(marks_jpy>=0,ask[entry_i:exit_i+1],bid[entry_i:exit_i+1])
    marks=marks_jpy/conversion_marks-commission
    return dict(status='trade',entryRawMs=int(ts[entry_i]),exitRawMs=int(ts[exit_i]),entry=entry,exit=exit_price,stop=stop,reason=reason,lots=plan['lots'],commissionUsd=commission,grossUsd=gross,pnlUsd=pnl,pips=(entry-exit_price)/plan['pipSize'],signalSpreadPips=float((ask[signal]-bid[signal])/plan['pipSize']),minimumPositionEquityPnlUsd=float(min(marks.min(),pnl)),maximumPositionEquityPnlUsd=float(max(marks.max(),0)),durationSeconds=float((ts[exit_i]-ts[entry_i])/1000),markPath=marks.tolist())


def summarize(rows,plan):
    trades=[r for r in rows if r['status']=='trade']
    equity=plan['startingEquityUsd']; peak=equity; maxdd=0; floor=False; daily=False; target=False
    points=[]
    for r in trades:
        marks=np.asarray(r['markPath'],float)
        # Follow every tick in order, including intratrade highs and lows.
        path=np.r_[equity,equity+marks,equity+r['pnlUsd']]
        peaks=np.maximum.accumulate(np.r_[peak,path])[1:]
        maxdd=max(maxdd,float(np.max(peaks-path)))
        peak=max(peak,float(path.max()))
        floor|=bool(path.min()<=plan['staticEquityFloorUsd'])
        daily|=bool(marks.min()<=-plan['dailyLossLimitUsd'])
        equity+=r['pnlUsd'];target|=equity>=plan['phaseOneTargetUsd']
        points.append(dict(date=r['date'],equityUsd=equity))
    wins=[r['pnlUsd'] for r in trades if r['pnlUsd']>0];losses=[r['pnlUsd'] for r in trades if r['pnlUsd']<0]
    yearly={}
    for r in trades:
        y=r['date'][:4];yearly.setdefault(y,dict(trades=0,pnlUsd=0));yearly[y]['trades']+=1;yearly[y]['pnlUsd']+=r['pnlUsd']
    status={}
    for r in rows:status[r['status']]=status.get(r['status'],0)+1
    return dict(trades=len(trades),wins=len(wins),losses=len(losses),netUsd=equity-plan['startingEquityUsd'],profitFactor=sum(wins)/-sum(losses) if losses else None,maxTickEquityDrawdownUsd=maxdd,worstTradeUsd=min((r['pnlUsd'] for r in trades),default=None),bestTradeUsd=max((r['pnlUsd'] for r in trades),default=None),commissionUsd=sum(r['commissionUsd'] for r in trades),meanPips=float(np.mean([r['pips'] for r in trades])) if trades else None,winRate=len(wins)/len(trades) if trades else None,staticFloorBreached=floor,dailyLossBreached=daily,phaseOneTargetReachedAtClose=target,profitableTradesClosedWithin30Seconds=sum(r['pnlUsd']>0 and r.get('durationSeconds',31)<30 for r in trades),yearly=yearly,statusCounts=status,equity=points)


def report_write(report):
    (OUT/'report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    headers=['Scenario','Trades','Wins / losses','Net USD','Profit factor','Tick equity drawdown USD']
    body=''
    for name,s in report['results'].items():
        pf=f"{s['profitFactor']:.2f}" if s['profitFactor'] is not None else 'n/a'
        values=[name,s['trades'],f"{s['wins']} / {s['losses']}",f"{s['netUsd']:+.2f}",pf,f"{s['maxTickEquityDrawdownUsd']:.2f}"]
        body+='<tr>'+''.join('<td>'+html.escape(str(v))+'</td>' for v in values)+'</tr>'
    limits=''.join('<li>'+html.escape(v)+'</li>' for v in report['limitations'])
    common='; '.join(f"{name}: {s['trades']} trades, ${s['netUsd']:+.2f}" for name,s in report['commonDateResults'].items())
    years=''.join('<tr><td>'+name+'</td><td>'+year+'</td><td>'+str(s['trades'])+'</td><td>'+f"{s['pnlUsd']:+.2f}"+'</td></tr>' for name,summary in report['results'].items() for year,s in summary['yearly'].items())
    page='<!doctype html><meta charset="utf-8"><title>Tokyo fix source review and broker tick replay</title><style>body{font:17px system-ui;max-width:1100px;margin:40px auto;padding:20px;background:#101820;color:#e6edf3}td,th{padding:13px;text-align:left;border-bottom:1px solid #455}a{color:#80caff}p,li{line-height:1.6}</style><h1>Tokyo fix: a named, reproducible candidate</h1><p>Independent Python rule replay. Historical simulation; no orders placed. SAMMY unchanged.</p><p><b>'+html.escape(report['verdict'])+'</b></p><table><tr>'+''.join('<th>'+h+'</th>' for h in headers)+'</tr>'+body+'</table><p>Dates '+report['plan']['start']+' to '+report['plan']['endInclusive']+'; USDJPY, fixed 0.03 lot. Actual MT5 bid/ask ticks; assumed commissions/slippage. No leverage of risk after losses.</p><h2>Rule</h2><p>Sell at 00:55 UTC (03:55 EAT), only on Japanese gotobi and month-end business dates. Wait at most 10 minutes for spread ≤1.5 pips; protective stop 20 pips; time exit 25 minutes from signal. No indicator optimization.</p><h2>Limits and source defects</h2><ul>'+limits+'</ul><p><a href="source-review.json">Source audit</a> · <a href="report.json">Results and yearly breakdown</a> · <a href="trades.csv">Every simulated trade and exclusion</a> · <a href="frozen-plan.json">Frozen plan</a></p>'
    page+='<h2>Compare the same dates</h2><p>'+html.escape(common)+'</p><p>Only dates with a completed simulated trade in every scenario are included above. This is a comparison aid; excluded days are still unresolved.</p><h2>Yearly net results</h2><table><tr><th>Scenario</th><th>Year</th><th>Trades</th><th>Net USD</th></tr>'+years+'</table><p><img style="max-width:100%" src="equity.png" alt="Historical simulated balance paths; drawdown statistics use every recorded quote while positioned"></p>'
    (OUT/'report.html').write_text(page,encoding='utf-8')


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--cached-only',action='store_true');args=parser.parse_args()
    OUT.mkdir(parents=True,exist_ok=True);cache=OUT/'ticks';cache.mkdir(exist_ok=True)
    raw=PLAN.read_bytes();plan=json.loads(raw);sha=hashlib.sha256(raw).hexdigest()
    frozen=OUT/'frozen-plan.json'
    if frozen.exists() and json.loads(frozen.read_text())['sha256']!=sha:raise RuntimeError('Frozen plan changed')
    if not frozen.exists():frozen.write_text(json.dumps(dict(frozenAt=dt.datetime.now(UTC).isoformat(),sha256=sha,plan=plan),indent=2))
    holidays,holiday_meta=holidays_get(plan['holidaysUrl'])
    dates=[];d=dt.date.fromisoformat(plan['start']);end=dt.date.fromisoformat(plan['endInclusive'])
    if max(holidays).year<end.year:raise RuntimeError('Holiday calendar does not cover requested period')
    while d<=end:
        if admitted(d,holidays):dates.append(d)
        d+=dt.timedelta(days=1)
    print(json.dumps(dict(admittedDates=len(dates),planSha256=sha)),flush=True)
    import MetaTrader5 as mt5
    connected=False;manifest=[];all_rows={c['name']:[] for c in plan['costScenarios']}
    try:
        if not args.cached_only:
            if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=60000):raise RuntimeError(str(mt5.last_error()))
            connected=True;a=mt5.account_info();term=mt5.terminal_info();info=mt5.symbol_info(plan['symbol'])
            if a is None or not term.connected or 'FundedNext' not in a.company or a.currency!='USD':raise RuntimeError('Expected FundedNext USD account')
            if info is None or info.trade_contract_size!=plan['contractUnitsPerLot'] or info.currency_profit!='JPY':raise RuntimeError('Unexpected contract')
        for n,day in enumerate(dates,1):
            start,offset=raw_start(day);stop=start+dt.timedelta(minutes=45);path=cache/f'USDJPY-{day.isoformat()}.npz'
            ticks=None;error=None
            if path.exists():
                with np.load(path,allow_pickle=False) as stored:ticks=stored['ticks']
            elif not args.cached_only:
                ticks=mt5.copy_ticks_range(plan['symbol'],start-dt.timedelta(seconds=5),stop,mt5.COPY_TICKS_INFO)
                if ticks is None:error=str(mt5.last_error())
                elif len(ticks):np.savez_compressed(path,ticks=ticks)
            manifest.append(dict(date=day.isoformat(),clockOffsetHours=offset,rawStart=start.isoformat(),count=0 if ticks is None else len(ticks),sha256=hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None,error=error))
            for cost in plan['costScenarios']:
                row=replay(ticks,int(start.timestamp()*1000),plan,cost);row['date']=day.isoformat();all_rows[cost['name']].append(row)
            if n%10==0 or n==len(dates):print(json.dumps(dict(done=n,total=len(dates),lastDate=day.isoformat(),ticks=manifest[-1]['count'])),flush=True)
        safety=None
        if connected:
            term=mt5.terminal_info();positions=mt5.positions_get();orders=mt5.orders_get()
            safety=dict(algoTradingEnabled=term.trade_allowed,openPositions=None if positions is None else len(positions),pendingOrders=None if orders is None else len(orders))
    finally:
        if connected:mt5.shutdown()
    summaries={name:summarize(rows,plan) for name,rows in all_rows.items()}
    common_dates=set.intersection(*({r['date'] for r in rows if r['status']=='trade'} for rows in all_rows.values()))
    common_results={name:summarize([r for r in rows if r['date'] in common_dates],plan) for name,rows in all_rows.items()}
    limits=[
      'This tests the documented economic rule, not exact execution of the original MQL5 binary. Source and published preset version identifiers differ.',
      'Published favorable backtests were mostly generated ticks (7% real ticks in one window, 0% in the older window). Only five publisher-reported live trades; not independently audited.',
      'Original EA loses its scheduled exit on restart. Daily risk accounting omits entry-side commissions and uses realized loss in one guard. Daily trade counters reset on restart. Not safe to attach as supplied.',
      'Default upstream telemetry is enabled. No upstream executable or tracking helper is run or installed here.',
      plan['brokerClock'],plan['commissionEvidence'],
      'Historical quote data do not establish executable fills, queue priority, broker liquidity, latency or requote rates. Simulated stops may exceed 20 pips when prices gap. No exact FundedNext EA compliance certification.',
      'Selection used published historical outcomes. These dates are an independent broker-data replay, not an untouched holdout. No parameter tuning was performed.',
      'Fixed 0.03 lot matches the published preset size; it is not a promise of growth or a passing time. No other strategies or positions share the simulated account.',
      'Eight sessions excluded in lower/higher-fee scenarios; nine in stress. Two have no quotes (Christmas dates); other exclusions exceed the frozen 5-second fill-wait limit. A delay exclusion is not proof quotes are missing. Stress excludes one additional session, so use the same-date comparison too. No excluded day is treated as zero profit.',
      '2026 results were weaker than 2024/2025 at the same fixed lot. The worst higher-fee trade lost $8.81 on 2024-08-05 despite a 20-pip stop; gaps/latency can exceed a nominal stop. Do not scale risk to force a challenge target.',
      'Tick API records are supplied by the broker. Their historical provenance and whether every record originated as a contemporaneous quote were not independently audited.',
      'USDJPY P/L conversion uses historical bid/ask estimates without an extra conversion fee. Intraday only: no swap rollover is crossed.'
    ]
    complete=all(set(s['statusCounts'])<= {'trade','spread_skip'} for s in summaries.values())
    positive=all(s['trades']>=100 and s['netUsd']>0 and not s['staticFloorBreached'] and not s['dailyLossBreached'] for s in summaries.values())
    verdict=('Positive historical replay in all declared scenarios. Research candidate only: unresolved session exclusions, historical clock mapping, USDJPY commission and forward evidence prevent deployment.' if positive else 'Do not deploy. The candidate failed the declared profitability/sample gate; do not tune parameters to rescue this result.')
    report=dict(generatedAt=dt.datetime.now(UTC).isoformat(),ordersPlaced=False,sammyModified=False,plan=plan,holidaySource=holiday_meta,admittedDates=len(dates),sessionManifest=manifest,results=summaries,commonDateResults=common_results,allSessionsAccountedFor=complete,terminalSafety=safety,verdict=verdict,limitations=limits)
    report_write(report)
    flat=[]
    for name,rows in all_rows.items():
        for r in rows:flat.append(dict(scenario=name,**{k:v for k,v in r.items() if k!='markPath'}))
    columns=list(dict.fromkeys(k for r in flat for k in r))
    with (OUT/'trades.csv').open('w',newline='',encoding='utf-8') as f:
        writer=csv.DictWriter(f,fieldnames=columns);writer.writeheader();writer.writerows(flat)
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig,ax=plt.subplots(figsize=(11,5))
    for name,s in summaries.items():
        ax.plot([dt.date.fromisoformat(x['date']) for x in s['equity']],[x['equityUsd']-plan['startingEquityUsd'] for x in s['equity']],label=name)
    ax.axhline(0,color='gray',linewidth=.8);ax.set_ylabel('Cumulative net USD, fixed 0.03 lot');ax.set_title('USDJPY Tokyo-fix rule — historical broker-quote replay')
    ax.legend();ax.grid(alpha=.2);fig.autofmt_xdate();fig.tight_layout();fig.savefig(OUT/'equity.png',dpi=150);plt.close(fig)
    print(json.dumps(dict(verdict=verdict,results={k:{x:v for x,v in s.items() if x!='equity'} for k,s in summaries.items()},terminalSafety=safety)),flush=True)


if __name__=='__main__':main()

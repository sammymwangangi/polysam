"""No-order robustness analysis of a fixed named Tokyo-fix trading rule."""
import argparse
import csv
import datetime as dt
import hashlib
import html
import importlib.util
import json
from pathlib import Path
import numpy as np

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/forex-tokyo-deep';BASE=ROOT/'data/forex-tokyo-fix'


def module(name,path):
    spec=importlib.util.spec_from_file_location(name,path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m


old=module('original',ROOT/'scripts/forex-tokyo-replay.py')
execution=module('execution',ROOT/'scripts/forex-tokyo-execution.py')


def statistics(rows,plan,replications=10000):
    trades=[r for r in rows if r['status']=='trade'];s=old.summarize(rows,plan)
    groups={};months={}
    for r in trades:
        groups.setdefault(r['date'][:4],[]).append(r);months.setdefault(r['date'][:7],[]).append(r)
    s['yearly']={year:dict(trades=len(g),netUsd=sum(r['pnlUsd'] for r in g),profitFactor=sum(max(0,r['pnlUsd']) for r in g)/max(1e-12,-sum(min(0,r['pnlUsd']) for r in g)),meanPips=float(np.mean([r['pips'] for r in g]))) for year,g in groups.items()}
    s['monthly']={mon:dict(trades=len(g),netUsd=sum(r['pnlUsd'] for r in g)) for mon,g in months.items()}
    s['excludedSessions']=[{k:v for k,v in r.items() if k!='markPath'} for r in rows if r['status'] not in ('trade','spread_skip','entry_stale_rejection','entry_stop_invalid_rejection')]
    s['flaggedQuoteGapTrades']=sum(r.get('quoteGapFlag',False) for r in trades)
    s['delayedClockExits']=sum(r.get('exitDelayedForFreshQuote',False) for r in trades)
    s['maxClockExitDelaySeconds']=max((r.get('clockExitDelaySeconds',0) for r in trades),default=0)
    s['maxStopOvershootPips']=max((r.get('stopOvershootPips',0) for r in trades),default=0)
    s['meanTradeUsd']=s['netUsd']/len(trades) if trades else None
    streak=maximum=0;peak=0;cash=0;peak_date=dt.date.fromisoformat(trades[0]['date']) if trades else None;underwater=0
    for r in trades:
        streak=streak+1 if r['pnlUsd']<0 else 0;maximum=max(maximum,streak)
        cash+=r['pnlUsd'];day=dt.date.fromisoformat(r['date'])
        if peak_date is not None:underwater=max(underwater,(day-peak_date).days)
        if cash>=peak:peak=cash;peak_date=day
    s['maxConsecutiveLosses']=maximum;s['maximumDaysSinceBalancePeak']=underwater
    pnls=sorted([r['pnlUsd'] for r in trades],reverse=True)
    s['outlierSensitivity']=dict(withoutBestTrade=s['netUsd']-sum(pnls[:1]),withoutBest5Trades=s['netUsd']-sum(pnls[:5]),withoutBestMonth=s['netUsd']-max((x['netUsd'] for x in s['monthly'].values()),default=0),withoutBestYear=s['netUsd']-max((x['netUsd'] for x in s['yearly'].values()),default=0))
    if months:
        vals=np.array([sum(r['pnlUsd'] for r in g) for g in months.values()]);counts=np.array([len(g) for g in months.values()])
        rng=np.random.default_rng(20261116);ix=rng.integers(0,len(vals),size=(replications,len(vals)))
        averages=vals[ix].sum(axis=1)/counts[ix].sum(axis=1)
        s['monthBlockBootstrap']=dict(replications=replications,months=len(vals),meanTradeUsd95Interval=np.quantile(averages,[.025,.975]).tolist(),fractionResampledMeansNonpositive=float(np.mean(averages<=0)),meaning='Conditional historical resampling, not a probability of future profit; not adjusted for strategy selection or excluded sessions.')
    return s


def load_ticks(day,wide=False):
    choices=[OUT/'ticks'/f'USDJPY-{day}-wide.npz'] if wide else [OUT/'ticks'/f'USDJPY-{day}-core.npz',OUT/'ticks'/f'USDJPY-{day}-wide.npz',BASE/'ticks'/f'USDJPY-{day}.npz']
    for path in choices:
        if path.exists():
            with np.load(path,allow_pickle=False) as z:return z['ticks']
    return None


def rows_for(manifest,plan,cost,shift=0,wide=False):
    rows=[]
    for entry in manifest:
        day=entry['date'];ticks=load_ticks(day,wide);start,_=old.raw_start(dt.date.fromisoformat(day))
        row=execution.replay(ticks,int(start.timestamp()*1000)+shift*60000,plan,cost)
        row['date']=day;rows.append(row)
    return rows


def table(headers,rows):
    return '<table><tr>'+''.join('<th>'+html.escape(str(x))+'</th>' for x in headers)+'</tr>'+''.join('<tr>'+''.join('<td>'+html.escape(str(x))+'</td>' for x in row)+'</tr>' for row in rows)+'</table>'


def matched_comparison(treatment,control):
    def buckets(rows):
        b={}
        for r in rows:
            if r['status']=='trade':b.setdefault((r['date'][:7],dt.date.fromisoformat(r['date']).weekday()),[]).append(r)
        return b
    a=buckets(treatment);b=buckets(control);pairs=[]
    for key,g in a.items():
        if key not in b:continue
        pairs.append(dict(month=key[0],weekday=key[1],treatmentTrades=len(g),controlTrades=len(b[key]),treatmentMeanPips=float(np.mean([r['pips'] for r in g])),controlMeanPips=float(np.mean([r['pips'] for r in b[key]]))))
    n=sum(x['treatmentTrades'] for x in pairs)
    return dict(strata=len(pairs),matchedTreatmentTrades=n,treatmentWeightedMeanPips=sum(x['treatmentTrades']*x['treatmentMeanPips'] for x in pairs)/n if n else None,controlWeightedMeanPips=sum(x['treatmentTrades']*x['controlMeanPips'] for x in pairs)/n if n else None,weighting='Treatment trade counts in matched calendar-month x weekday cells; conditions on executed/available sessions, not a causal proof.',cells=pairs)


def midpoint_diagnostic(manifest):
    groups={}
    for session in manifest:
        day=session['date'];ticks=load_ticks(day)
        if ticks is None or not len(ticks):continue
        start=int(old.raw_start(dt.date.fromisoformat(day))[0].timestamp()*1000)
        ts=ticks['time_msc'];i=int(np.searchsorted(ts,start,side='right'))-1;j=int(np.searchsorted(ts,start+1500000,side='right'))-1
        if i<0 or j<0 or start-ts[i]>5000 or start+1500000-ts[j]>5000:continue
        mid=((ticks['bid'][i]+ticks['ask'][i])-(ticks['bid'][j]+ticks['ask'][j]))/.02
        spread=((ticks['ask'][i]-ticks['bid'][i])+(ticks['ask'][j]-ticks['bid'][j]))/.02
        groups.setdefault(day[:4],[]).append((float(mid),float(spread)))
    return dict(note='Diagnostic added after older-period losses. Midpoint-to-midpoint, exact 25-minute horizon, all admitted days with recent quotes at both endpoints; no stop or spread entry gate, fees or execution simulation. Not an investable return or a new candidate. Endpoint freshness selects a smaller sample.',yearly={y:dict(sessions=len(v),meanShortMidpointPips=float(np.mean(v,axis=0)[0]),meanRoundTripQuotedSpreadDragPips=float(np.mean(v,axis=0)[1])) for y,v in groups.items()})


def main():
    p=argparse.ArgumentParser();p.add_argument('--quick',action='store_true');a=p.parse_args()
    OUT.mkdir(exist_ok=True,parents=True);plan=json.loads((ROOT/'scripts/forex-tokyo-plan.json').read_text());deep=json.loads((ROOT/'scripts/forex-tokyo-deep-plan.json').read_text())
    assert hashlib.sha256((ROOT/'scripts/forex-tokyo-plan.json').read_bytes()).hexdigest()==deep['baselinePlanSha256']
    original=json.loads((BASE/'report.json').read_text())['sessionManifest']
    results={};all_rows={}
    for cost in deep['costScenarios']:
        key='original_'+cost['name'];rows=rows_for(original,plan,cost);all_rows[key]=rows;results[key]=statistics(rows,plan)
    results['legacy_next_quote_higher_fee']=json.loads((BASE/'report.json').read_text())['results']['higher_fee']
    extended=[];older_path=OUT/'older-manifest.json'
    if older_path.exists():
        extended=json.loads(older_path.read_text())['sessions']
        for cost in deep['costScenarios']:
            rows=rows_for(extended,plan,cost);all_rows['older_'+cost['name']]=rows;results['older_'+cost['name']]=statistics(rows,plan)
            combined=sorted(rows+all_rows['original_'+cost['name']],key=lambda x:x['date']);all_rows['combined_'+cost['name']]=combined;results['combined_'+cost['name']]=statistics(combined,plan)
    timing=[]
    if not a.quick and (OUT/'original-manifest.json').exists():
        wide=json.loads((OUT/'original-manifest.json').read_text())['sessions']
        for shift in sorted(set(deep['entryTimeShiftsMinutes']+deep['clockErrorShiftsMinutes'])):
            rows=rows_for(wide,plan,deep['costScenarios'][0],shift=shift,wide=True);key='timing_'+str(shift);all_rows[key]=rows;s=statistics(rows,plan);results[key]=s;timing.append(dict(shiftMinutes=shift,**{k:s[k] for k in ['trades','netUsd','profitFactor','excludedSessions']}))
    control_path=OUT/'control-manifest.json';matched=None
    if not a.quick and control_path.exists():
        control=json.loads(control_path.read_text())['sessions'];rows=rows_for(control,plan,deep['costScenarios'][0]);all_rows['nonpayment_control']=rows;results['nonpayment_control']=statistics(rows,plan);matched=matched_comparison(all_rows['original_higher_fee'],rows)
    common_cost_dates=set.intersection(*({r['date'] for r in all_rows['original_'+c['name']] if r['status']=='trade'} for c in deep['costScenarios']))
    common_cost={c['name']:statistics([r for r in all_rows['original_'+c['name']] if r['date'] in common_cost_dates],plan) for c in deep['costScenarios']}
    near_names=['timing_'+str(x) for x in deep['entryTimeShiftsMinutes']]
    common_timing={}
    if all(name in all_rows for name in near_names):
        common_dates=set.intersection(*({r['date'] for r in all_rows[name] if r['status']=='trade'} for name in near_names))
        common_timing={name:statistics([r for r in all_rows[name] if r['date'] in common_dates],plan) for name in near_names}
    primary=results['original_higher_fee'];stress=results['original_stress'];severe=results['original_severe']
    extensions_ok=bool(extended) and all(results['older_'+c['name']]['netUsd']>0 for c in deep['costScenarios'])
    verdict='Further paper research only. Historical result remains conditional; no live execution is authorized or enabled.'
    if primary['netUsd']<=0 or stress['netUsd']<=0 or (extended and not extensions_ok):verdict='Do not advance to live trading. Execution or older-period checks failed; retain all results and do not tune the rule to rescue them.'
    limits=['The first replay is preserved. The causal-snapshot model is a separate execution sensitivity, not proof of actual fills. It uses a recent known quote instead of a future tick, waits for fresh exit quotes and includes broker-stop overshoots.',
      'Calendar, direction, entry time, 25-minute exit, 20-pip stop and 0.03 lot are fixed. Timing shifts are diagnostics; no best variant is selected.',
      'All history was potentially included in the publisher research. This is not an untouched holdout. Month-block bootstrap is conditional on historical observations and is not selection-adjusted.',
      'Unknown/no-quote sessions and unresolved open positions remain explicit exclusions. Quote-gap trades with known recorded exits are retained and flagged. Costs, actual slippage and independent historical quote provenance remain unverified.',
      '2010 and 2015 archive probes failed; 2018-2023 extension was selected for availability before inspecting returns. This is not the full originally requested 2010-2023 period.',
      'Winter/summer weekend-open checks for 2018-2026 and US/EU DST mismatch weeks support NY+7 timestamp mapping. This is a session-calendar consistency check, not an independent cross-broker price match.',
      'An independent Dukascopy tick-feed probe returned HTTP 429. No cross-venue replication was completed. Older provider history should not be described as executed FundedNext trades or proof of actual historical liquidity.',
      'Daily-loss and static-floor checks assume this system alone, USD account, fixed lot and current stated challenge limits. No forecast of challenge completion or payout.',
      'No orders, settings changes or upstream EA execution. SAMMY untouched. Original EA restart and risk-accounting defects are not repaired by this analysis.']
    clock_path=OUT/'clock-audit.json';clock=json.loads(clock_path.read_text()) if clock_path.exists() else None
    scaling={}
    selected=all_rows.get('combined_higher_fee',all_rows['original_higher_fee'])
    for lots in (.03,.06,.10):
        factor=lots/plan['lots'];scaled=[]
        for row in selected:
            z=dict(row)
            if z['status']=='trade':
                for key in ('pnlUsd','grossUsd','commissionUsd'):z[key]*=factor
                z['markPath']=[v*factor for v in z['markPath']]
            scaled.append(z)
        s=old.summarize(scaled,plan);scaling[str(lots)]={k:s[k] for k in ('trades','netUsd','maxTickEquityDrawdownUsd','staticFloorBreached','dailyLossBreached','phaseOneTargetReachedAtClose')}
    diagnostic=midpoint_diagnostic(extended+original)
    r=dict(generatedAt=dt.datetime.now(old.UTC).isoformat(),deepPlan=deep,verdict=verdict,results=results,commonCostDateResults=common_cost,commonTimingDateResults=common_timing,timingSensitivity=timing,matchedControl=matched,clockAudit=clock,midpointDiagnostic=diagnostic,olderSessionsRequested=len(extended),nominalLotScaling=scaling,scalingCaveat='Linear diagnostic only, not a sizing recommendation. Historical paths are not stopped when a challenge floor is crossed; a real challenge could already have terminated.',limitations=limits,ordersPlaced=False,sammyModified=False)
    (OUT/'report.json').write_text(json.dumps(r,indent=2),encoding='utf-8')
    flat=[]
    for name,rows in all_rows.items():
        for row in rows:flat.append(dict(analysis=name,**{k:v for k,v in row.items() if k!='markPath'}))
    cols=list(dict.fromkeys(k for row in flat for k in row))
    with (OUT/'trades.csv').open('w',newline='',encoding='utf-8') as f:w=csv.DictWriter(f,fieldnames=cols);w.writeheader();w.writerows(flat)
    overview=table(['Test','Trades','Net USD','PF','Tick drawdown USD','Unresolved sessions'],[(name,s['trades'],f"{s['netUsd']:+.2f}",f"{s['profitFactor']:.2f}" if s['profitFactor'] is not None else 'n/a',f"{s['maxTickEquityDrawdownUsd']:.2f}",len(s.get('excludedSessions',[]))) for name,s in results.items()])
    years=table(['Test','Year','Trades','Net USD'],[(name,year,y['trades'],f"{y.get('netUsd',y.get('pnlUsd',0)):+.2f}") for name,s in results.items() if name.startswith(('original_','older_')) for year,y in s['yearly'].items()])
    robustness=table(['Test','Remove best trade','Remove best 5','Remove best month','Remove best year','95% interval: USD/trade'],[(name,*(f"{v:+.2f}" for v in s['outlierSensitivity'].values()),str([round(v,3) for v in s.get('monthBlockBootstrap',{}).get('meanTradeUsd95Interval',[])])) for name,s in results.items() if name.startswith(('original_','combined_'))])
    comparison='' if matched is None else '<h2>Non-payment-date control</h2><p>'+html.escape(json.dumps({k:v for k,v in matched.items() if k!='cells'}))+'</p>'
    common_html='<h2>Same-date execution comparison</h2>'+table(['Scenario','Common trades','Net USD','PF'],[(name,s['trades'],f"{s['netUsd']:+.2f}",f"{s['profitFactor']:.2f}" if s['profitFactor'] is not None else 'n/a') for name,s in common_cost.items()])
    common_html+='<h2>Nearby timing: same completed dates</h2>'+table(['Entry shift','Common trades','Net USD'],[(name,s['trades'],f"{s['netUsd']:+.2f}") for name,s in common_timing.items()])
    common_html+='<h2>Nominal lot scaling: full historical path</h2><p>'+html.escape(r['scalingCaveat'])+'</p>'+table(['Lot','Net USD','Tick drawdown USD','Static floor crossed'],[(name,f"{s['netUsd']:+.2f}",f"{s['maxTickEquityDrawdownUsd']:.2f}",s['staticFloorBreached']) for name,s in scaling.items()])
    common_html+='<h2>Price movement versus spread: diagnostic</h2><p>'+html.escape(diagnostic['note'])+'</p>'+table(['Year','Sessions','Mean short midpoint pips','Quoted spread drag pips'],[(year,y['sessions'],f"{y['meanShortMidpointPips']:.2f}",f"{y['meanRoundTripQuotedSpreadDragPips']:.2f}") for year,y in diagnostic['yearly'].items()])
    page='<!doctype html><meta charset="utf-8"><title>Tokyo-fix deeper testing</title><style>body{font:16px system-ui;background:#101820;color:#e5edf5;max-width:1300px;margin:30px auto;padding:20px}td,th{padding:9px;text-align:left;border-bottom:1px solid #456}a{color:#86caff}p,li{line-height:1.6}table{font-size:14px}img{max-width:100%}</style><h1>Tokyo fix: execution and robustness audit</h1><p><b>'+html.escape(verdict)+'</b></p><p>Historical simulation, fixed 0.03 lot. USDJPY commission assumptions: $10 per lot round trip in all new scenarios. Base slippage 0.1 pip/fill +250ms; stress 0.5 pip +1s; severe 1 pip +2s.</p>'+overview+'<h2>Yearly results</h2>'+years+'<h2>Profit concentration and uncertainty</h2>'+robustness+comparison+'<h2>Known limitations</h2><ul>'+''.join('<li>'+html.escape(x)+'</li>' for x in limits)+'</ul><p><a href="report.json">Detailed results</a> | <a href="trades.csv">Trades, skips and exclusions</a> | <a href="frozen-plan.json">Frozen robustness plan</a> | <a href="../forex-tokyo-fix/report.html">Preserved first replay</a></p><img src="equity.png" alt="Historical simulated net profit under the causal execution model">'
    page+=common_html
    (OUT/'report.html').write_text(page,encoding='utf-8')
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig,ax=plt.subplots(figsize=(12,5))
    for name,s in results.items():
        if name.startswith('combined_') or (not extended and name.startswith('original_')):
            ax.plot([dt.date.fromisoformat(x['date']) for x in s['equity']],[x['equityUsd']-plan['startingEquityUsd'] for x in s['equity']],label=name)
    ax.axhline(0,color='gray',linewidth=.7);ax.grid(alpha=.2);ax.legend();ax.set_ylabel('Net USD, fixed 0.03 lot');ax.set_title('USDJPY Tokyo fix: causal execution, fixed source rule');fig.autofmt_xdate();fig.tight_layout();fig.savefig(OUT/'equity.png',dpi=150);plt.close(fig)
    print(json.dumps(dict(verdict=verdict,results={k:{field:s.get(field) for field in ['trades','netUsd','profitFactor','maxTickEquityDrawdownUsd']} for k,s in results.items()},nominalLotScaling=scaling)),flush=True)


if __name__=='__main__':main()

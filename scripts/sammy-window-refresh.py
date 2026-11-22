"""Retrospective settings timeline and window/slot audit. Never changes production."""
import csv
import datetime as dt
import hashlib
import html
import json
import math
from pathlib import Path
import re

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/sammy-window-refresh';EAT=dt.timezone(dt.timedelta(hours=3));UTC=dt.timezone.utc
START=dt.datetime(2026,11,1,tzinfo=EAT);SPLIT=dt.datetime(2026,11,9,tzinfo=EAT)


def time(s):return dt.datetime.fromisoformat(s.replace('Z','+00:00'))
def clock(n):return f'{n//60:02}:{n%60:02}'
def label(a,b):return clock(a)+'-'+clock(b)
def range_of(text):
    plain=text.split('@')[0];a,b=plain.split('-');return int(a[:2])*60+int(a[3:]),int(b[:2])*60+int(b[3:])
def labels(text):return [] if text.strip()=='any time' else [x.strip() for x in text.split(',') if x.strip()]


def stats(rows):
    wins=[p for p in rows if p['pnl']>0];losses=[p for p in rows if p['pnl']<0]
    units=[p['unit'] for p in rows if p['unit'] is not None];holds=[p['holdUnit'] for p in rows if p['holdUnit'] is not None]
    wh=[p['holdUnit'] for p in rows if p['holdUnit'] is not None and p['holdUnit']>0]
    n=len(rows);p=len(wins)/n if n else 0;z=1.95996398454
    lower=(p+z*z/(2*n)-z*math.sqrt(p*(1-p)/n+z*z/(4*n*n)))/(1+z*z/n) if n else None
    eq=peak=dd=0
    for r in sorted(rows,key=lambda r:r['opened']):
        eq+=r['unit'] or 0;peak=max(peak,eq);dd=max(dd,peak-eq)
    return dict(n=n,wins=len(wins),losses=len(losses),days=len({r['day'] for r in rows}),actualUsd=sum(r['pnl'] for r in rows),fixedStakeUnits=sum(units),holdUnits=sum(holds),knownHoldOutcomes=len(holds),holdLosses=sum(x<0 for x in holds),winRate=len(wins)/n if n else None,wilson95Lower=lower,fullLossBreakEven=1/(1+sum(wh)/len(wh)) if wh else None,drawdownUnits=dd,first=min((r['opened'].isoformat() for r in rows),default=None),last=max((r['opened'].isoformat() for r in rows),default=None),earlyN=sum(r['opened']<SPLIT for r in rows),lateN=sum(r['opened']>=SPLIT for r in rows),earlyUnits=sum(r['unit'] or 0 for r in rows if r['opened']<SPLIT),lateUnits=sum(r['unit'] or 0 for r in rows if r['opened']>=SPLIT),dayUnits={day:sum(r['unit'] or 0 for r in rows if r['day']==day) for day in sorted({r['day'] for r in rows})})


def normalize(source,kind):
    rows=[]
    for p in source:
        if p.get('status')!='CLOSED' or not isinstance(p.get('realizedPnlUsd'),(float,int)):continue
        opened=time(p['openedAt']).astimezone(EAT)
        cost=p.get('actualSpendUsd') if kind=='live' else p.get('stakeUsd')
        shares=p.get('actualShares') if kind=='live' else p.get('shares')
        cost=cost or p.get('requestedStakeUsd');hold=None
        if p.get('officialOutcome') in ('Up','Down') and cost and shares:hold=((shares if p['side']==p['officialOutcome'] else 0)-cost)/cost
        rows.append(dict(kind=kind,id=p.get('id'),market=p['market'],side=p['side'],opened=opened,day=opened.date().isoformat(),minute=opened.hour*60+opened.minute,pnl=p['realizedPnlUsd'],cost=cost,unit=p['realizedPnlUsd']/cost if cost and cost>0 else None,holdUnit=hold,exit=p.get('exitReason'),official=p.get('officialOutcome')))
    return sorted(rows,key=lambda x:x['opened'])


def history(source):
    events=[]
    for record in source.get('settingsHistory',[]):
        for change in record['changes']:
            events.append(dict(ts=record['ts'],eat=time(record['ts']).astimezone(EAT).isoformat(),change=change,source=record['source']))
    for line in source['startupHistory']:
        stamp=line.split(' ')[0]
        if 'Live entry windows (EAT): ' in line:
            text=line.split('Live entry windows (EAT): ',1)[1].split(' | ')[0]
            events.append(dict(ts=time(stamp).astimezone(UTC).isoformat(),eat=stamp,change='STARTUP windows: '+text,source='systemd journal'))
        elif '[settings] ' in line:
            for change in line.split('[settings] ',1)[1].split(' | '):
                duplicate=any(e['change']==change and abs((time(e['ts'])-time(stamp)).total_seconds())<3 for e in events)
                if not duplicate:events.append(dict(ts=time(stamp).astimezone(UTC).isoformat(),eat=stamp,change=change,source='systemd journal'))
    return sorted(events,key=lambda e:time(e['ts']))


def setting_dates(events,current):
    states=[]
    for e in events:
        if e['change'].startswith('Live windows: '):
            before,after=e['change'][len('Live windows: '):].split(' -> ',1)
            # An old value proves presence just before the change, not when it was originally set.
            states.append((time(e['ts'])-dt.timedelta(microseconds=1),labels(before)))
            states.append((time(e['ts']),labels(after)))
        elif e['change'].startswith('STARTUP windows: '):states.append((time(e['ts']),labels(e['change'][len('STARTUP windows: '):])))
    states.sort(key=lambda s:s[0])
    dates={}
    for window in current:
        present=False;first=None;latest=None
        for stamp,group in states:
            contains=window in group
            if contains and not present:latest=stamp;first=first or stamp
            present=contains
        dates[window]=dict(firstObservedExactSetting=first.isoformat() if first else None,currentExactRunSince=latest.isoformat() if latest else None,note='Exact named range, not continuous entry permission; a wider or any-time setting can also include its times. A value observed in the before-side of a change only establishes presence by that timestamp. Neither first-ever activation nor complete performance since original activation is established.')
    return dates


def subset(rows,a,b,since=START):return [r for r in rows if r['opened']>=since and a<=r['minute']<b]


def metrics(rows,a,b,since=START):return {kind:stats(subset(rs,a,b,since)) for kind,rs in rows.items()}


def losses(rows,a,b,since=START):
    return [dict(ledger=kind,entryEat=r['opened'].isoformat(),slot=label(r['minute']//5*5,r['minute']//5*5+5),market=r['market'],side=r['side'],actualUsd=r['pnl'],units=r['unit'],holdUnits=r['holdUnit'],exit=r['exit'],officialOutcome=r['official']) for kind,rs in rows.items() for r in subset(rs,a,b,since) if r['pnl']<0 or (r['holdUnit'] is not None and r['holdUnit']<0)]


def screen(group,history_group,policy):
    p=group['paper'];l=group['live'];reasons=[]
    if p['n']<policy['minimumPaperTradesSinceNov1']:reasons.append('too few paper trades')
    if p['days']<policy['minimumDistinctPaperDays']:reasons.append('too few independent paper days')
    if min(p['earlyN'],p['lateN'])<policy['minimumPaperTradesEachHalf']:reasons.append('thin early/later support')
    if p['losses']+l['losses']+p['holdLosses']+l['holdLosses']>0:reasons.append('recorded actual or settlement loss since Nov 1')
    if any(s['losses']+s['holdLosses']>0 for s in history_group.values()):reasons.append('loss since first observed named configuration')
    if p['knownHoldOutcomes']!=p['n']:reasons.append('unknown settlement outcome')
    return dict(passesDescriptiveScreen=not reasons,reasons=reasons,unadjustedBoundClearsBreakEven=bool(p['wilson95Lower'] and p['fullLossBreakEven'] and p['wilson95Lower']>p['fullLossBreakEven']),statisticallyEstablished=False,note='Retrospective screen across many ranges with correlated observations; the unadjusted bound is descriptive. A pass is a paper candidate, never a no-loss guarantee or live-performance certification.')


def main():
    latest_path=OUT/'initial-export.json';source=json.loads(latest_path.read_text(encoding='utf-8-sig'))
    full_path=OUT/'full-export.json'
    if full_path.exists():
        history_source=json.loads(full_path.read_text(encoding='utf-8-sig'));source['settingsHistory']=history_source['settingsHistory']
        if 'error' in source['currentSettings'] and 'error' not in history_source['currentSettings']:
            source['currentSettings']=history_source['currentSettings'];source['currentSettingsAsOf']=history_source['exportedAt'];source['currentSettingsNote']='Latest settings GET timed out; complete body from the earlier successful read is retained for review only. Re-read before manual application.'
    plan_path=ROOT/'scripts/sammy-window-refresh-plan.json';plan=json.loads(plan_path.read_text())
    rows={kind:normalize(info['records'],kind) for kind,info in source['ledgers'].items()}
    current=labels(source['currentStatus']['strategy']['liveWindows']);events=history(source);dates=setting_dates(events,current)
    windows=[];flat_slots=[];all_candidates=[];proposal=[]
    for window in current:
        a,b=range_of(window);first=dates[window]['firstObservedExactSetting'];since=time(first) if first else START
        result=dict(window=window,settingEvidence=dates[window],sinceNov1=metrics(rows,a,b),sinceFirstObservedSetting=metrics(rows,a,b,since),sinceCurrentExactRun=metrics(rows,a,b,time(dates[window]['currentExactRunSince']) if dates[window]['currentExactRunSince'] else START),slots=[],lossesSinceNov1=losses(rows,a,b),olderLossesAfterFirstObservedSetting=[x for x in losses(rows,a,b,since) if time(x['entryEat'])<START],ranges=[])
        for start in range(a,b,5):
            m=metrics(rows,start,start+5);h=metrics(rows,start,start+5,since);record=dict(window=window,slot=label(start,start+5),sinceNov1=m,sinceFirstObservedSetting=h,zeroObservedLoss=sum(x['n'] for x in m.values())>0 and not any(s['losses']+s['holdLosses']>0 for s in m.values()),lossesSinceNov1=losses(rows,start,start+5))
            result['slots'].append(record);flat_slots.append(record)
        for start in range(a,b,5):
            for end in range(start+5,b+1,5):
                m=metrics(rows,start,end);h=metrics(rows,start,end,since);s=screen(m,h,plan['paperCandidateScreen']);candidate=dict(parent=window,range=label(start,end),widthMinutes=end-start,sinceNov1=m,sinceFirstObservedSetting=h,screen=s)
                result['ranges'].append(candidate)
                if s['passesDescriptiveScreen']:all_candidates.append(candidate)
        valid=[c for c in result['ranges'] if c['screen']['passesDescriptiveScreen']]
        valid.sort(key=lambda c:(c['widthMinutes'],c['sinceNov1']['paper']['days'],c['sinceNov1']['paper']['n']),reverse=True)
        chosen=valid[0] if valid else None
        if chosen:
            proposal.append(chosen['range']);result['recommendation']=dict(action='retain in paper candidate' if chosen['range']==window else 'narrow in paper candidate',range=chosen['range'],statisticallyEstablished=chosen['screen']['statisticallyEstablished'],reason='Widest range passing the descriptive no-loss/sample screen; retrospective and requires independent forward evidence.')
        else:result['recommendation']=dict(action='remove from refreshed candidate',range=None,statisticallyEstablished=False,reason='No contiguous subrange passes the declared descriptive screen. Zero-loss tiny samples, if any, remain listed rather than promoted.')
        windows.append(result)
    # Historical windows removed since November 1 remain in the audit for context.
    historical=set(current)
    for e in events:
        if time(e['ts'])>=START and e['change'].startswith('Live windows: '):
            for part in e['change'][len('Live windows: '):].split(' -> '):historical.update(labels(part))
    retired=[dict(window=w,sinceNov1=metrics(rows,*range_of(w))) for w in sorted(historical-set(current))]
    report=dict(generatedAt=dt.datetime.now(UTC).isoformat(),snapshotAt=source['exportedAt'],method=plan,inputSha256={latest_path.name:hashlib.sha256(latest_path.read_bytes()).hexdigest(),full_path.name:hashlib.sha256(full_path.read_bytes()).hexdigest() if full_path.exists() else None},currentSettings=source['currentSettings'],currentSettingsAsOf=source.get('currentSettingsAsOf',source['exportedAt']),currentSettingsNote=source.get('currentSettingsNote'),currentStatus=source['currentStatus'],timeline=events,currentWindows=windows,retiredOrWiderHistoricalWindows=retired,screenedRangeCount=sum(len(w['ranges']) for w in windows),paperCandidateRanges=proposal,paperCandidates=all_candidates,liveSettingsChanged=False,ordersPlaced=False)
    OUT.mkdir(exist_ok=True,parents=True);(OUT/'report.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
    with (OUT/'slots.csv').open('w',newline='',encoding='utf-8') as f:
        w=csv.writer(f);w.writerow(['window','slot','zero_observed_loss','paper_n','paper_w','paper_l','paper_usd','paper_units','paper_hold_units','live_n','live_w','live_l','live_usd','live_units'])
        for s in flat_slots:
            p=s['sinceNov1']['paper'];l=s['sinceNov1']['live'];w.writerow([s['window'],s['slot'],s['zeroObservedLoss'],p['n'],p['wins'],p['losses'],p['actualUsd'],p['fixedStakeUnits'],p['holdUnits'],l['n'],l['wins'],l['losses'],l['actualUsd'],l['fixedStakeUnits']])
    with (OUT/'losses.csv').open('w',newline='',encoding='utf-8') as f:
        records=[dict(window=w['window'],**r) for w in windows for r in w['lossesSinceNov1']];columns=list(records[0]) if records else ['window'];writer=csv.DictWriter(f,fieldnames=columns);writer.writeheader();writer.writerows(records)
    (OUT/'proposal.json').write_text(json.dumps(dict(status='PAPER CANDIDATE ONLY — live configuration unchanged',windowsEat=proposal,liveDeploymentQualified=False,permittedScopeForUserReview='liveWindows only; retain all stake, exit, side and arming controls',emptyScheduleWarning=plan['emptySchedule'],checkpoint='Independent forward evidence required; retrospective no-loss screen is not validation.'),indent=2),encoding='utf-8')
    print(json.dumps(dict(snapshotAt=report['snapshotAt'],windows=[dict(window=w['window'],paper=w['sinceNov1']['paper'],live=w['sinceNov1']['live'],recommendation=w['recommendation']) for w in windows],paperCandidate=proposal,screenedRanges=report['screenedRangeCount'])))


if __name__=='__main__':main()

"""Read-only ledger summary. Reference-window mapping is retrospective, not causal."""
import datetime as dt
import json
import os
import sys

root=sys.argv[1] if len(sys.argv)>1 else '/home/limitlesssoftwares/sammy/data'
windows=[(665,690),(740,770),(805,840),(1260,1290),(1325,1350),(1350,1380)]
eat=dt.timezone(dt.timedelta(hours=3))


def timestamp(p):return dt.datetime.fromisoformat(p['openedAt'].replace('Z','+00:00'))


def stats(rows):
    winners=[x for x in rows if x['realizedPnlUsd']>0];losers=[x for x in rows if x['realizedPnlUsd']<0]
    unit=lambda p:p['realizedPnlUsd']/(p.get('actualSpendUsd') or p.get('stakeUsd') or p.get('requestedStakeUsd'))
    valid=[p for p in rows if (p.get('actualSpendUsd') or p.get('stakeUsd') or p.get('requestedStakeUsd') or 0)>0]
    w=[unit(p) for p in valid if p['realizedPnlUsd']>0];l=[-unit(p) for p in valid if p['realizedPnlUsd']<0]
    mw=sum(w)/len(w) if w else None;ml=sum(l)/len(l) if l else None
    return dict(trades=len(rows),wins=len(winners),losses=len(losers),netUsd=sum(x['realizedPnlUsd'] for x in rows),averageWinUsd=sum(x['realizedPnlUsd'] for x in winners)/len(winners) if winners else None,averageLossUsd=sum(x['realizedPnlUsd'] for x in losers)/len(losers) if losers else None,first=rows[0]['openedAt'] if rows else None,last=rows[-1]['openedAt'] if rows else None,fixedStakeUnitSum=sum(unit(p) for p in valid),meanWinningUnitReturn=mw,meanLosingUnitCost=ml,breakEvenWinRate=ml/(ml+mw) if mw and ml else None)


def inside(p):
    t=timestamp(p).astimezone(eat);minute=t.hour*60+t.minute
    return any(a<=minute<b for a,b in windows)


result=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),mappingCaveat='Current reference windows mapped retrospectively. Historical configuration changes, selection, exits and stake changes prevent causal claims.',referenceWindowsEat=['11:05-11:30','12:20-12:50','13:25-14:00','21:00-21:30','22:05-22:30','22:30-23:00'])
for key,name in [('live','live-pilot-state.json'),('paper','runtime-state.json')]:
    path=os.path.join(root,name)
    with open(path,encoding='utf-8-sig') as f:state=json.load(f)
    rows=sorted([p for p in state['positions'] if p.get('status')=='CLOSED' and isinstance(p.get('realizedPnlUsd'),(int,float))],key=timestamp)
    recent=[p for p in rows if timestamp(p)>=dt.datetime(2026,11,1,tzinfo=dt.timezone.utc)]
    result[key]=dict(all=stats(rows),sinceNov1=stats(recent),insideCurrentReference=stats([p for p in recent if inside(p)]),outsideCurrentReference=stats([p for p in recent if not inside(p)]),exits={reason:stats([p for p in recent if p.get('exitReason')==reason]) for reason in sorted(set(p.get('exitReason','unknown') for p in recent))})
print(json.dumps(result))

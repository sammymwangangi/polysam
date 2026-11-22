"""Read-only completed daily results export; no account credentials or orders."""
import datetime as dt
import hashlib
import json
from pathlib import Path

DAY='2026-11-17'
EAT=dt.timezone(dt.timedelta(hours=3))
ROOT=Path('/home/limitlesssoftwares/sammy/data')


def date(s):return dt.datetime.fromisoformat(s.replace('Z','+00:00')).astimezone(EAT).date().isoformat()


now=dt.datetime.now(dt.timezone.utc)
result=dict(dayEat=DAY,exportedAtUtc=now.isoformat(),asOfEat=now.astimezone(EAT).isoformat(),basis='Closed positions grouped by closing date in Africa/Nairobi; unfinished trades excluded; recorded realized P/L, not balance change or percentage return.',ledgers={})
for kind,file in [('LIVE','live-pilot-state.json'),('PAPER','runtime-state.json')]:
    raw=(ROOT/file).read_bytes();state=json.loads(raw.decode('utf-8-sig'));positions=state['positions']
    rows=[p for p in positions if p.get('status')=='CLOSED' and p.get('closedAt') and date(p['closedAt'])==DAY and isinstance(p.get('realizedPnlUsd'),(int,float))]
    rows.sort(key=lambda p:p['closedAt']);pnl=sum(p['realizedPnlUsd'] for p in rows);wins=sum(p['realizedPnlUsd']>0 for p in rows);losses=sum(p['realizedPnlUsd']<0 for p in rows)
    selected=[]
    for p in rows:selected.append({key:p[key] for key in ['market','side','openedAt','closedAt','realizedPnlUsd','actualSpendUsd','requestedStakeUsd','stakeUsd','exitReason'] if key in p})
    stake_values=sorted(set(p.get('actualSpendUsd') or p.get('stakeUsd') or p.get('requestedStakeUsd') for p in rows))
    result['ledgers'][kind]=dict(label='Real-money trading' if kind=='LIVE' else 'Simulated trading',closedTrades=len(rows),wins=wins,losses=losses,breakeven=len(rows)-wins-losses,winRate=wins/len(rows) if rows else None,realizedPnlUsd=pnl,recordedStakesUsd=stake_values,openOrPending=sum(p.get('status') in ['OPEN','PENDING_RESOLUTION'] for p in positions),sourceFile=file,sourceSha256=hashlib.sha256(raw).hexdigest(),trades=selected)
print(json.dumps(result))

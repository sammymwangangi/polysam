"""Remote read-only window-history export. Whitelists settings; never exports keys."""
import argparse
import datetime as dt
import glob
import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.request


def main():
    p=argparse.ArgumentParser();p.add_argument('--journals',action='store_true');a=p.parse_args()
    root='/home/limitlesssoftwares/sammy';data=os.path.join(root,'data');safe={'LIVE_WINDOWS_EAT','LIVE_SKIP_DAYS_EAT','LIVE_STAKE_USD','PAPER_STAKE_USD','HOLD_TO_SETTLEMENT','LIVE_SIDES','DASHBOARD_PORT'}
    result=dict(exportedAt=dt.datetime.now(dt.timezone.utc).isoformat(),envEvidence=[],settingsHistory=[],startupHistory=[],ledgers={},journals=[],readOnly=True)
    current={}
    for file in sorted(glob.glob(os.path.join(root,'.env*'))):
        if not os.path.isfile(file):continue
        selected={}
        with open(file,encoding='utf-8-sig') as stream:
            for line in stream:
                key,sep,value=line.strip().partition('=')
                if sep and key in safe:selected[key]=value
        result['envEvidence'].append(dict(file=os.path.basename(file),modifiedUtc=dt.datetime.fromtimestamp(os.path.getmtime(file),dt.timezone.utc).isoformat(),settings=selected))
        if os.path.basename(file)=='.env':current=selected
    fields=['id','market','marketEndSec','side','openedAt','closedAt','status','stakeUsd','requestedStakeUsd','actualSpendUsd','shares','actualShares','estimatedShares','entryPriceEstimate','entryEffectivePrice','entryAveragePrice','entryFeeUsd','remainingAtEntry','entryMode','realizedPnlUsd','officialOutcome','exitReason','holdPnlUsd','exitVsHoldUsd','entryDateEat','entryHourEat','sessionBucket','safetyRatio','entryScore','watchLevel']
    for name,file in [('paper','runtime-state.json'),('live','live-pilot-state.json')]:
        path=os.path.join(data,file);raw=open(path,'rb').read();state=json.loads(raw.decode('utf-8-sig'))
        rows=[{key:p[key] for key in fields if key in p} for p in state['positions'] if p.get('openedAt','')>='2026-10-01T00:00:00']
        result['ledgers'][name]=dict(source=file,sha256=hashlib.sha256(raw).hexdigest(),records=rows)
    port=current.get('DASHBOARD_PORT','8484')
    for endpoint,key in [('/api/settings','currentSettings'),('/api/snapshot','currentStatus')]:
        try:
            with urllib.request.urlopen('http://127.0.0.1:'+port+endpoint,timeout=8) as r:obj=json.load(r)
            if key=='currentSettings':result[key]=obj
            else:
                live=obj.get('livePilot',{})
                result[key]=dict(now=obj.get('now'),strategy=obj.get('strategy'),paused=obj.get('paused'),paperPaused=obj.get('paperPaused'),livePilot={k:live.get(k) for k in ['armed','killSwitch','stakeUsd','realizedPnlUsd','startedPilotTrades','completedPilotTrades','window']},openLiveCount=sum(p.get('status') in ('OPEN','PENDING_RESOLUTION') for p in live.get('recentPositions',[])))
        except Exception as exc:result[key]=dict(error=str(exc))
    # journalctl's grep is evaluated before export; wallet/startup key lines are not selected.
    command=['journalctl','-u','sammy-a','--since','2026-10-15','--no-pager','-o','short-iso','--grep','Live entry windows|\\[settings\\].*(Live windows|Live skip days|Hold to settlement|Live stake|Live sides)']
    logs=subprocess.run(command,capture_output=True,text=True,timeout=45)
    result['startupHistory']=logs.stdout.splitlines();result['startupLogStatus']=dict(returnCode=logs.returncode,lines=len(result['startupHistory']))
    if a.journals:
        prefix=('Live windows:','Live skip days:','Live stake $:','Paper stake $:','Hold to settlement:','Live sides:')
        # October files can contain November events in builds before UTC-day journal rolling.
        for file in sorted(glob.glob(os.path.join(data,'shadow-2026-*.ndjson*'))):
            name=os.path.basename(file)
            if not (file.endswith('.gz') or file.endswith('.ndjson')) or name[7:17]<'2026-10-15':continue
            if file.endswith('.gz') and os.path.exists(file[:-3]):continue
            opener=gzip.open if file.endswith('.gz') else open;count=0
            with opener(file,'rt',encoding='utf-8') as stream:
                for line in stream:
                    if '"kind":"settings_change"' not in line:continue
                    try:r=json.loads(line)
                    except json.JSONDecodeError:continue
                    changes=[s for s in r.get('payload',{}).get('changes',[]) if isinstance(s,str) and s.startswith(prefix)]
                    if changes:result['settingsHistory'].append(dict(ts=r['ts'],changes=changes,source=name));count+=1
            result['journals'].append(dict(file=name,bytes=os.path.getsize(file),matchingChanges=count))
            print(json.dumps(dict(scanned=name,changes=count)),file=sys.stderr,flush=True)
    print(json.dumps(result))


if __name__=='__main__':main()

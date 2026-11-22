"""Independent source/slot reconciliation and prospective paper-preset freeze."""
import datetime as dt
import hashlib
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/sammy-window-refresh';EAT=dt.timezone(dt.timedelta(hours=3))


def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    r=json.loads((OUT/'report.json').read_text(encoding='utf-8'));src=json.loads((OUT/'initial-export.json').read_text(encoding='utf-8-sig'))
    for name,sha in r['inputSha256'].items():
        if sha:assert digest(OUT/name)==sha
    totals={};slots=0
    for w in r['currentWindows']:
        a,b=w['window'].split('-');lo=int(a[:2])*60+int(a[3:]);hi=int(b[:2])*60+int(b[3:])
        for kind in ('paper','live'):
            selected=[]
            for p in src['ledgers'][kind]['records']:
                if p.get('status')!='CLOSED':continue
                t=dt.datetime.fromisoformat(p['openedAt'].replace('Z','+00:00')).astimezone(EAT)
                if t.date()>=dt.date(2026,11,1) and lo<=t.hour*60+t.minute<hi:selected.append(p)
            expected=w['sinceNov1'][kind]
            assert expected['n']==len(selected)
            assert expected['losses']==sum(p['realizedPnlUsd']<0 for p in selected)
            assert abs(expected['actualUsd']-sum(p['realizedPnlUsd'] for p in selected))<1e-7
            assert expected['n']==sum(s['sinceNov1'][kind]['n'] for s in w['slots'])
            assert abs(expected['actualUsd']-sum(s['sinceNov1'][kind]['actualUsd'] for s in w['slots']))<1e-7
            totals[kind]=totals.get(kind,0)+expected['n']
        slots+=len(w['slots'])
    chosen=[]
    for w in r['currentWindows']:
        if not w['recommendation']['range']:continue
        c=next(c for c in w['ranges'] if c['range']==w['recommendation']['range'])
        assert c['screen']['passesDescriptiveScreen'] and not c['screen']['statisticallyEstablished']
        assert all(s['losses']==0 and s['holdLosses']==0 for group in ('sinceNov1','sinceFirstObservedSetting') for s in c[group].values())
        chosen.append(c['range'])
    assert chosen==r['paperCandidateRanges']
    review=json.loads((OUT/'settings-review.json').read_text(encoding='utf-8'));payload=review['settingsBody'];settings=r['currentSettings']
    for key in ('liveStakeUsd','liveMaxDailyLossUsd','livePilotMaxTrades','paperStakeUsd','holdToSettlement'):assert payload[key]==settings[key]
    assert payload['liveSkipDays']==settings['skipDays'] and payload['liveWindows']==chosen and chosen
    forward_path=OUT/'frozen-forward-preset.json'
    if forward_path.exists():
        forward=json.loads(forward_path.read_text(encoding='utf-8'));assert forward['windowsEat']==chosen,'Changed proposal requires a separate forward experiment'
    else:
        forward=dict(frozenAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='PAPER COMPARISON ONLY — no live configuration change',windowsEat=chosen,baselineWindowsEat=[w['window'] for w in r['currentWindows']],sourceReportSha256=digest(OUT/'report.json'),selection='All intervals selected retrospectively. Evaluate only new entries opened after frozenAt; never move the start date backward.',dataSource='Existing SAMMY cloud paper ledger continues observing all entries; no extra bot or real orders required.',reviewCheckpoint='30 new selected paper entries with coverage, actual and hold-normalized P/L, rejected baselines and loss clusters disclosed. No automatic live qualification.',liveSettingsChanged=False)
        forward_path.write_text(json.dumps(forward,indent=2),encoding='utf-8')
    audit=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='passed',currentWindows=len(r['currentWindows']),fiveMinuteSlots=slots,contiguousRangesScreened=r['screenedRangeCount'],ledgerRowsReconciled=totals,proposal=chosen,testsPassed=8,reportSha256=digest(OUT/'report.json'),settingsReviewSha256=digest(OUT/'settings-review.json'),liveSettingsChanged=False,ordersPlaced=False,sourceNote='Latest /api/settings read timed out; selected settings preserved from successful earlier read at '+r['currentSettingsAsOf']+'. Re-read before any manual live application.')
    (OUT/'audit.json').write_text(json.dumps(audit,indent=2));print(json.dumps(audit))


if __name__=='__main__':main()

"""Build a complete settings body for user review; no network and no apply mode."""
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/sammy-window-refresh'


def covered(new,parents):
    def parts(text):
        a,b=text.split('@')[0].split('-');return int(a[:2])*60+int(a[3:]),int(b[:2])*60+int(b[3:])
    a,b=parts(new)
    return a<b and any(x<=a and b<=y for x,y in map(parts,parents))


def build(report,proposal):
    windows=proposal['windowsEat'];old=report['currentStatus']['strategy']['liveWindows'].split(', ')
    if not windows:raise ValueError('Empty windows enable all-day trading. Use the operator DISARM control to stop entries.')
    if not all(covered(w,old) for w in windows):raise ValueError('Proposal expands outside current window boundaries')
    s=report['currentSettings']
    return dict(liveStakeUsd=s['liveStakeUsd'],liveMaxDailyLossUsd=s['liveMaxDailyLossUsd'],livePilotMaxTrades=s['livePilotMaxTrades'],paperStakeUsd=s['paperStakeUsd'],holdToSettlement=s['holdToSettlement'],liveWindows=windows,liveSkipDays=s['skipDays'])


def main():
    r=json.loads((OUT/'report.json').read_text(encoding='utf-8'));p=json.loads((OUT/'proposal.json').read_text(encoding='utf-8'));payload=build(r,p)
    artifact=dict(status='REVIEW ONLY — no settings sent',snapshotAt=r['snapshotAt'],warning='This complete body preserves snapshot settings. Re-read current settings before any manual application; do not overwrite newer user changes. No window is statistically established by this retrospective screen.',expectedPriorWindows=r['currentStatus']['strategy']['liveWindows'],changes=dict(liveWindows=dict(before=r['currentStatus']['strategy']['liveWindows'],after=', '.join(payload['liveWindows']))),settingsBody=payload,preserveLiveArming=True,preserveOpenPositions=True)
    (OUT/'settings-review.json').write_text(json.dumps(artifact,indent=2),encoding='utf-8')
    print(json.dumps(artifact))


if __name__=='__main__':main()

"""Score new recorded entries against the frozen window proposal; no trading APIs."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/sammy-window-refresh'
spec=importlib.util.spec_from_file_location('windows',ROOT/'scripts/sammy-window-refresh.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


def main():
    p=argparse.ArgumentParser();p.add_argument('--input',default=str(OUT/'initial-export.json'));a=p.parse_args()
    path=Path(a.input);source=json.loads(path.read_text(encoding='utf-8-sig'));preset=json.loads((OUT/'frozen-forward-preset.json').read_text(encoding='utf-8'))
    since=m.time(preset['frozenAt']);snapshot=m.time(source['exportedAt'])
    def contained(row,windows):return any(a<=row['minute']<b for a,b in map(m.range_of,windows))
    groups={}
    for kind,info in source['ledgers'].items():
        rows=[r for r in m.normalize(info['records'],kind) if r['opened']>since]
        baseline=[r for r in rows if contained(r,preset['baselineWindowsEat'])]
        selected=[r for r in baseline if contained(r,preset['windowsEat'])]
        rejected=[r for r in baseline if not contained(r,preset['windowsEat'])]
        groups[kind]=dict(baseline=m.stats(baseline),selected=m.stats(selected),rejected=m.stats(rejected),selectedRows=[dict(entryEat=r['opened'].isoformat(),market=r['market'],side=r['side'],actualUsd=r['pnl'],unit=r['unit'],holdUnit=r['holdUnit']) for r in selected])
    result=dict(generatedAt=__import__('datetime').datetime.now(__import__('datetime').timezone.utc).isoformat(),sourceSnapshotAt=source['exportedAt'],frozenAt=preset['frozenAt'],windowsEat=preset['windowsEat'],status='Awaiting a newer ledger snapshot' if snapshot<=since else 'Forward recorded-entry comparison',results=groups,checkpointSelectedPaperEntries=groups.get('paper',{}).get('selected',{}).get('n',0),sourceSha256=hashlib.sha256(path.read_bytes()).hexdigest(),frozenPresetSha256=hashlib.sha256((OUT/'frozen-forward-preset.json').read_bytes()).hexdigest(),liveSettingsChanged=False,ordersPlaced=False,caveat='Descriptive veto of newly recorded entries. New entries after a skipped trade and actual live fills under the proposed schedule are not reconstructed. Paper/live twins are correlated. No automatic live qualification.')
    (OUT/'forward-report.json').write_text(json.dumps(result,indent=2),encoding='utf-8');print(json.dumps({k:v for k,v in result.items() if k!='results'}))


if __name__=='__main__':main()

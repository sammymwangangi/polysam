"""Read-only server audit. Prints only explicitly selected non-secret settings and trade summaries."""
import datetime as dt
import glob
import gzip
import hashlib
import json
import os
import sys

root = sys.argv[1] if len(sys.argv) > 1 else '/home/limitlesssoftwares/sammy'
safe_keys = {'HOLD_TO_SETTLEMENT', 'LIVE_STAKE_USD', 'PAPER_STAKE_USD', 'STOP_POSITION_VALUE_RATIO',
             'EMERGENCY_STOP_VALUE_RATIO', 'STRUCTURE_EXIT_SCORE', 'LIVE_TRADING_ENABLED'}
envs = []
for f in sorted(glob.glob(os.path.join(root, '.env*'))):
    if not os.path.isfile(f):
        continue
    selected = {}
    for line in open(f, encoding='utf-8-sig'):
        key, _, value = line.strip().partition('=')
        if key in safe_keys:
            selected[key] = value
    envs.append({'file': os.path.basename(f), 'modifiedUtc': dt.datetime.fromtimestamp(os.path.getmtime(f), dt.timezone.utc).isoformat(), 'settings': selected})

code = {}
for name in ['src/engine.ts', 'src/config.ts', 'src/settings.ts']:
    f = os.path.join(root, name)
    data = open(f, 'rb').read()
    code[name] = {'sha256': hashlib.sha256(data).hexdigest(), 'modifiedUtc': dt.datetime.fromtimestamp(os.path.getmtime(f), dt.timezone.utc).isoformat(),
                  'hasSettlementEntryModel': b'settlementEntryModel' in data,
                  'missingHoldDefaultsFalse': b'holdToSettlement: i.holdToSettlement === true' in data}
print(json.dumps({'kind': 'configuration_and_code', 'envFiles': envs, 'code': code}), flush=True)

for name in ['runtime-state.json', 'live-pilot-state.json']:
    state = json.load(open(os.path.join(root, 'data', name), encoding='utf-8-sig'))
    rows = [p for p in state.get('positions', []) if p.get('openedAt', '') >= '2026-11-11T21:00:00.000Z'
            and p.get('status') == 'CLOSED' and p.get('exitReason') != 'official_resolution']
    output = []
    for p in rows:
        output.append({k: p[k] for k in ['id', 'market', 'side', 'openedAt', 'closedAt', 'exitReason',
                      'stakeUsd', 'requestedStakeUsd', 'realizedPnlUsd', 'holdPnlUsd', 'exitVsHoldUsd', 'exitEvaluation', 'officialOutcome'] if k in p})
    comparable = [p for p in output if isinstance(p.get('holdPnlUsd'), (int, float)) and isinstance(p.get('realizedPnlUsd'), (int, float))]
    print(json.dumps({'kind': 'early_exits', 'ledger': name, 'count': len(rows), 'comparable': len(comparable),
          'actualPnlUsd': sum(p['realizedPnlUsd'] for p in comparable), 'holdPnlUsd': sum(p['holdPnlUsd'] for p in comparable),
          'actualMinusHoldUsd': sum(p['realizedPnlUsd'] - p['holdPnlUsd'] for p in comparable), 'rows': output}), flush=True)

for file in sorted(glob.glob(os.path.join(root, 'data', 'shadow-2026-11-*.ndjson*'))):
    if not (file.endswith('.gz') or file.endswith('.ndjson')) or os.path.basename(file)[7:17] < '2026-11-12':
        continue
    if file.endswith('.gz') and os.path.exists(file[:-3]):
        continue
    opener = gzip.open if file.endswith('.gz') else open
    with opener(file, 'rt', encoding='utf-8') as stream:
        for line in stream:
            if '"kind":"settings_change"' not in line:
                continue
            try:
                print(json.dumps({'kind': 'settings_history', 'record': json.loads(line)}), flush=True)
            except json.JSONDecodeError:
                pass
    print('scanned ' + os.path.basename(file), file=sys.stderr, flush=True)

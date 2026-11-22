"""Read-only compact export of historical entry-time projections. No credentials or trading imports."""
import bisect
import datetime as dt
import glob
import gzip
import hashlib
import json
import os
import sys

source = sys.argv[1] if len(sys.argv) > 1 else '/home/limitlesssoftwares/sammy/data'
destination = sys.argv[2] if len(sys.argv) > 2 else '/tmp/sammy-settlement-research.json'
ledger_path = os.path.join(source, 'runtime-state.json')
ledger_bytes = open(ledger_path, 'rb').read()
positions = json.loads(ledger_bytes.decode('utf-8-sig'))['positions']
positions = [p for p in positions if p.get('status') == 'CLOSED' and p.get('officialOutcome') in ('Up', 'Down')
             and p['openedAt'] >= '2026-11-01T00:00:00.000Z']
entries = sorted(positions, key=lambda p: p['openedAt'])
times = [p['openedAt'] for p in entries]
matches = {}
entries_by_id = {p['id']: p for p in entries}
previous = {}
files = []
for file in sorted(glob.glob(os.path.join(source, 'shadow-2026-11-*.ndjson*'))):
    if not (file.endswith('.ndjson') or file.endswith('.ndjson.gz')):
        continue
    if file.endswith('.gz') and os.path.exists(file[:-3]):
        continue
    files.append({'name': os.path.basename(file), 'bytes': os.path.getsize(file)})
    opener = gzip.open if file.endswith('.gz') else open
    with opener(file, 'rt', encoding='utf-8') as stream:
        for line in stream:
            if '"kind":"paper_entry"' in line:
                try:
                    entry_row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                entry = entries_by_id.get(entry_row['payload'].get('id'))
                if not entry:
                    continue
                prior = previous.get(entry['market'])
                if not prior:
                    continue
                age = (dt.datetime.fromisoformat(entry_row['ts'].replace('Z', '+00:00'))
                       - dt.datetime.fromisoformat(prior['ts'].replace('Z', '+00:00'))).total_seconds()
                end_ms = (int(entry['market'].rsplit('-', 1)[1]) + 300) * 1000
                prediction_ms = end_ms - prior['remaining'] * 1000
                entry_ms = dt.datetime.fromisoformat(entry['openedAt'].replace('Z', '+00:00')).timestamp() * 1000
                if 0 <= age <= 5 and prediction_ms <= entry_ms:
                    matches[entry['id']] = {**prior, 'entryJournalTs': entry_row['ts'], 'ageAtEntryMs': age * 1000}
                continue
            if '"kind":"sammy_tick"' not in line or '"settlement":{' not in line:
                continue
            # All journals use fixed-width ISO milliseconds. Locate the first entry not before this row.
            stamp = line[7:31].rstrip('"')
            index = min(bisect.bisect_left(times, stamp), len(entries)-1)
            if index < 0:
                continue
            entry = entries[index]
            t = dt.datetime.fromisoformat(stamp.replace('Z', '+00:00'))
            age = (dt.datetime.fromisoformat(entry['openedAt'].replace('Z', '+00:00')) - t).total_seconds()
            # This loose bound is only a parsing optimization. Selection uses entry journal order below.
            if abs(age) > 10:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            payload = row['payload']
            previous[payload.get('market')] = {'ts': row['ts'],
                'remaining': payload.get('remaining'), 'settlement': payload['settlement'],
                'latestTwap': payload.get('latestTwap'), 'openTick': payload.get('openTick')}
    print('scanned ' + os.path.basename(file), file=sys.stderr, flush=True)

keep = ['id', 'market', 'side', 'openedAt', 'closedAt', 'stakeUsd', 'shares', 'entryEffectivePrice',
        'entryAveragePrice', 'remainingAtEntry', 'realizedPnlUsd', 'officialOutcome', 'exitReason']
result = {'schema': 1, 'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
    'method': 'Latest projection encountered before the paper_entry event in journal order, maximum journal age 5s, prediction market time no later than entry market time; official ledger outcomes only.',
    'ledgerSha256': hashlib.sha256(ledger_bytes).hexdigest(), 'files': files,
    'rows': [{**{k: p[k] for k in keep if k in p}, 'projectionTick': matches.get(p['id'])} for p in entries]}
with open(destination, 'w', encoding='utf-8') as out:
    json.dump(result, out, separators=(',', ':'))
print(json.dumps({'output': destination, 'entries': len(entries), 'matched': len(matches)}))

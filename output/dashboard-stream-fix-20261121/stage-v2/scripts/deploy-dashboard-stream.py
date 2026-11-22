"""Narrow, guarded dashboard transport deployment; run on the existing VM."""
import datetime as dt
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.request

ROOT = Path('/home/limitlesssoftwares/sammy')
RUNTIME_FILES = ['src/dashboardStream.ts', 'public/dashboard-state.js', 'public/app.js', 'src/server.ts']


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot():
    with urllib.request.urlopen('http://127.0.0.1:8484/api/snapshot', timeout=8) as response:
        return json.load(response)


def main():
    stage = Path(sys.argv[1]).resolve()
    if stage.parent != ROOT or not stage.name.startswith('.dashboard-stream-stage-'):
        raise RuntimeError('Unexpected staging directory')
    manifest = json.loads((stage / 'manifest.json').read_text())
    if set(manifest['expectedBefore']) != set(RUNTIME_FILES):
        raise RuntimeError('Unexpected deployment scope')
    for name, checksum in manifest['files'].items():
        if sha(stage / name) != checksum:
            raise RuntimeError('Staged source checksum mismatch: ' + name)
    for name, checksum in manifest['expectedBefore'].items():
        actual = sha(ROOT / name) if (ROOT / name).exists() else None
        if actual != checksum:
            raise RuntimeError('Production source changed since inspection: ' + name)
    # This suite only constructs an isolated HTTP server and synthetic state.
    subprocess.run(['node', '--import', 'tsx', '--test', str(stage / 'tests/dashboard-stream.test.ts')],
                   cwd=ROOT, check=True, timeout=30)
    before = snapshot()
    if before.get('livePilot', {}).get('armed') or before.get('livePilot', {}).get('openPosition'):
        raise RuntimeError('Live trading is armed or a live position is open; no deployment performed')
    ledger = json.loads((ROOT / 'data/live-pilot-state.json').read_text())
    if any(p.get('status') != 'CLOSED' for p in ledger.get('positions', [])):
        raise RuntimeError('Unresolved live inventory; no deployment performed')
    if before.get('openPosition'):
        raise RuntimeError('Wait for the current paper position to close; no deployment performed')
    env_hash = sha(ROOT / '.env')
    settings = urllib.request.urlopen('http://127.0.0.1:8484/api/settings', timeout=8).read()
    backup = ROOT / 'data' / 'maintenance' / ('dashboard-stream-' + dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
    backup.mkdir(parents=True, exist_ok=False, mode=0o700)
    for name in RUNTIME_FILES:
        if (ROOT / name).exists():
            (backup / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, backup / name)
    before_live_trades = before['livePilot']['completedPilotTrades']
    changed = []
    try:
        for name in RUNTIME_FILES:
            shutil.copy2(stage / name, ROOT / name)
            changed.append(name)
        subprocess.run(['sudo', 'systemctl', 'restart', 'sammy-a'], check=True, timeout=35)
        after = None
        deadline = time.monotonic() + 50
        while time.monotonic() < deadline:
            try:
                current = snapshot()
                feeds = current.get('feedHealth', {})
                if current.get('running') and feeds.get('clobConnected') and feeds.get('twapFresh') and feeds.get('rawFresh'):
                    after = current
                    break
            except Exception:
                pass
            time.sleep(1)
        if after is None:
            raise RuntimeError('Fresh market feeds did not recover after restart')
        with urllib.request.urlopen('http://127.0.0.1:8484/api/settings', timeout=8) as response:
            after_settings = response.read()
        if sha(ROOT / '.env') != env_hash or json.loads(settings) != json.loads(after_settings):
            raise RuntimeError('Configuration changed during deployment; inspect saved baseline')
        if after['livePilot']['armed'] or after['livePilot']['completedPilotTrades'] != before_live_trades:
            raise RuntimeError('Live state changed during deployment; inspect saved baseline')
        if after['paper']['trades'] < before['paper']['trades']:
            raise RuntimeError('Paper history count decreased; inspect saved baseline')
        report = {'deployedAtUtc': dt.datetime.now(dt.timezone.utc).isoformat(), 'backup': str(backup),
                  'files': manifest['files'], 'settingsUnchanged': True, 'liveArmed': after['livePilot']['armed'],
                  'liveTradesPreserved': before_live_trades, 'paperTradesBefore': before['paper']['trades'],
                  'paperTradesAfter': after['paper']['trades'], 'feedHealth': after['feedHealth']}
        (backup / 'result.json').write_text(json.dumps(report, indent=2))
        print(json.dumps(report), flush=True)
    except Exception:
        if changed:
            try:
                current = snapshot()
            except Exception:
                current = {}
            if current.get('livePilot', {}).get('armed') or current.get('livePilot', {}).get('openPosition'):
                print('Rollback deferred: operator changed live state; service left running.', flush=True)
                raise
            for name in reversed(changed):
                if (backup / name).exists():
                    shutil.copy2(backup / name, ROOT / name)
                else:
                    (ROOT / name).unlink()
            subprocess.run(['sudo', 'systemctl', 'restart', 'sammy-a'], check=True, timeout=35)
        raise


if __name__ == '__main__':
    main()

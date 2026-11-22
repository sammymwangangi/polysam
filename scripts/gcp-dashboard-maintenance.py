"""Run this dashboard-only maintenance through the SDK's existing SSH identity."""
import argparse
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser()
parser.add_argument('action', choices=['deploy', 'measure', 'status'])
args = parser.parse_args()
plink = Path(os.environ['LOCALAPPDATA']) / 'Google/Cloud SDK/google-cloud-sdk/bin/sdk/plink.exe'
key = Path.home() / '.ssh/google_compute_engine.ppk'
# Host fingerprint observed through gcloud when this VM restarted on Nov 21.
command = [str(plink), '-batch', '-T', '-hostkey',
           'SHA256:hJHtzBdpmS0r2CUIepo/8sN3E9orfpQCOplzHLxf2gs',
           '-i', str(key), 'limitlesssoftwares@34.65.239.123']
if args.action == 'deploy':
    command += ['bash']
    source = (ROOT / 'scripts/launch-dashboard-stream-deploy.sh').read_bytes().replace(b'\r\n', b'\n')
elif args.action == 'measure':
    command += ['python3 - --seconds 30 --patches']
    source = (ROOT / 'scripts/measure-dashboard-stream.py').read_bytes()
else:
    command += ['python3 -']
    source = b"import json,urllib.request; s=json.load(urllib.request.urlopen('http://127.0.0.1:8484/api/snapshot',timeout=8)); print(json.dumps({'now':s.get('now'),'running':s.get('running'),'feedHealth':s.get('feedHealth'),'liveArmed':s.get('livePilot',{}).get('armed'),'paperTrades':s.get('paper',{}).get('trades')}))"
result = subprocess.run(command, input=source, cwd=ROOT, timeout=120)
raise SystemExit(result.returncode)

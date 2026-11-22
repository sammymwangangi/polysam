"""Build a narrow deployment preserving the production browser's unrelated edits."""
import hashlib
import json
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'output/dashboard-stream-fix-20261121'
stage = OUT / 'stage-v2'
runtime = ['src/server.ts', 'src/dashboardStream.ts', 'public/app.js', 'public/dashboard-state.js']
extra = ['tests/dashboard-stream.test.ts', 'scripts/deploy-dashboard-stream.py']
before_app = (OUT / 'production-app-before.js').read_bytes()
assert hashlib.sha256(before_app).hexdigest() == '790962a83ff1b7426c17b2460537812e88b8bba60eb5cf6bf25911228427e829'
old = "  const es=new EventSource('/api/events');es.onmessage=(ev)=>{try{update(JSON.parse(ev.data));}catch{}};es.onerror=()=>{$('apiStatus').textContent='UI STREAM DOWN';$('apiStatus').className='badge bad';};"
local = (ROOT / 'public/app.js').read_text(encoding='utf-8')
new = local[local.rindex("  import('/dashboard-state.js')"):local.rindex('\n}')]
production = before_app.decode('utf-8')
assert production.count(old) == 1
production = production.replace(old, new)
for name in runtime + extra:
    dest = stage / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    if name == 'public/app.js':
        dest.write_bytes(production.encode('utf-8'))
    else:
        dest.write_bytes((ROOT / name).read_bytes())
manifest = {'files': {name: hashlib.sha256((stage / name).read_bytes()).hexdigest() for name in runtime + extra},
            'expectedBefore': {
                'src/server.ts': '5e2b36f5ff088d7425ede867d8883b58f123694ec4267ee9c780cf889b48caed',
                'src/dashboardStream.ts': '7d326470197093c92139bde0e60a5194fdf1e762d529a04d4449db2711221445',
                'public/app.js': '790962a83ff1b7426c17b2460537812e88b8bba60eb5cf6bf25911228427e829',
                'public/dashboard-state.js': None,
            }}
(stage / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
archive = OUT / 'dashboard-stream-v2.tgz'
with tarfile.open(archive, 'w:gz') as tar:
    for name in runtime + extra + ['manifest.json']:
        tar.add(stage / name, arcname=name)
print(json.dumps({'archive': str(archive), 'preservedProductionBrowserEdits': True, 'files': list(manifest['files'])}))

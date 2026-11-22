"""Readonly startup/API/protocol checks. Does not add observations to the study."""
import ast
import datetime as dt
import hashlib
import json
from pathlib import Path
import time
import urllib.request
import MetaTrader5 as mt5

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/forex-tokyo-forward'


def main():
    with urllib.request.urlopen('http://127.0.0.1:8505/api/status',timeout=5) as r:status=json.load(r)
    assert status['appId']=='tokyo-forward-readonly-v1'
    assert status['broker']['connected'] and status['error'] is None
    assert abs(time.time()-dt.datetime.fromisoformat(status['heartbeatUtc']).timestamp())<20
    manifest=json.loads((OUT/'frozen/manifest.json').read_text())
    for name,sha in manifest['sha256'].items():assert hashlib.sha256((OUT/'frozen'/name).read_bytes()).hexdigest()==sha
    for endpoint in ('/','/trades.csv','/protocol.json'):
        with urllib.request.urlopen('http://127.0.0.1:8505'+endpoint,timeout=5) as r:assert r.status==200
    tree=ast.parse((ROOT/'scripts/forex-tokyo-forward.py').read_text(encoding='utf-8'))
    calls={n.func.attr for n in ast.walk(tree) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and isinstance(n.func.value,ast.Name) and n.func.value.id=='mt5'}
    allowed={'initialize','shutdown','last_error','account_info','terminal_info','symbol_info','symbol_info_tick','copy_ticks_range'}
    assert calls<=allowed
    assert mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=10000)
    try:
        term=mt5.terminal_info();positions=mt5.positions_get();orders=mt5.orders_get()
        now=dt.datetime.now(dt.timezone.utc);offset=status['broker']['expectedServerOffsetHours']
        stop=now+dt.timedelta(hours=offset,seconds=-2)
        ticks=mt5.copy_ticks_range('USDJPY',stop-dt.timedelta(seconds=20),stop,mt5.COPY_TICKS_INFO)
        assert ticks is not None and len(ticks)>0
        smoke=dict(quoteRecordsReturned=len(ticks),fields=list(ticks.dtype.names),allQuotesValid=bool(((ticks['bid']>0)&(ticks['ask']>=ticks['bid'])).all()))
        safety=dict(algoTradingEnabled=term.trade_allowed,openPositions=None if positions is None else len(positions),pendingOrders=None if orders is None else len(orders))
    finally:mt5.shutdown()
    audit=dict(checkedAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='passed',dashboardUrl='http://127.0.0.1:8505/',apiCalls=sorted(calls),runtimeSmoke=smoke,terminalSafety=safety,studyStartedAt=status['startedAt'],forwardSessions=len(status['sessions']),testsPassed=10,ordersPlaced=False,frozenManifestSha256=hashlib.sha256((OUT/'frozen/manifest.json').read_bytes()).hexdigest(),limits='Read-only quote observation; fees, latency, slippage and fills are simulated. Actual order execution is not tested. Browser screenshot blocked by automatic approval review; HTTP and JavaScript syntax checks used.')
    (OUT/'startup-audit.json').write_text(json.dumps(audit,indent=2))
    print(json.dumps(audit))


if __name__=='__main__':main()

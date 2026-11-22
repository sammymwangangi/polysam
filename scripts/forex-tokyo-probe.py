"""Read-only availability probe. No orders, settings, credentials or account IDs."""
import datetime as dt
import json
from pathlib import Path
import time
import MetaTrader5 as mt5

out=Path(__file__).resolve().parents[1]/'data/forex-tokyo-fix'
if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe'):
    raise RuntimeError(str(mt5.last_error()))
try:
    a=mt5.account_info(); term=mt5.terminal_info()
    if a is None or not term.connected or 'FundedNext' not in a.company or a.currency!='USD':
        raise RuntimeError('Expected connected FundedNext USD account.')
    s=mt5.symbol_info('USDJPY'); q=mt5.symbol_info_tick('USDJPY')
    if s is None or q is None:raise RuntimeError('USDJPY unavailable')
    fields=['digits','point','trade_contract_size','trade_tick_size','trade_tick_value','trade_tick_value_profit','trade_tick_value_loss','volume_min','volume_step','trade_stops_level','currency_profit']
    quote_minus_host=q.time-time.time()
    results=[]
    for date,hour in [('2024-01-05',2),('2025-01-10',2),('2026-01-05',2),('2026-09-10',3),('2026-11-13',2)]:
        start=dt.datetime.fromisoformat(date).replace(hour=hour,minute=55,tzinfo=dt.timezone.utc)
        ticks=mt5.copy_ticks_range('USDJPY',start,start+dt.timedelta(minutes=45),mt5.COPY_TICKS_INFO)
        row=dict(rawServerDate=date,startHour=hour,ticks=None if ticks is None else len(ticks),error=mt5.last_error())
        if ticks is not None and len(ticks):row.update(firstRaw=int(ticks['time'][0]),lastRaw=int(ticks['time'][-1]),firstBid=float(ticks['bid'][0]),firstAsk=float(ticks['ask'][0]))
        results.append(row);print(json.dumps(row),flush=True)
    report=dict(generatedAt=dt.datetime.now(dt.timezone.utc).isoformat(),ordersPlaced=False,algoTradingEnabled=term.trade_allowed,positions=len(mt5.positions_get() or ()),pendingOrders=len(mt5.orders_get() or ()),specification={f:getattr(s,f,None) for f in fields},currentTickMinusHostSeconds=quote_minus_host,history=results)
    out.mkdir(parents=True,exist_ok=True)
    (out/'broker-availability.json').write_text(json.dumps(report,indent=2))
finally:mt5.shutdown()

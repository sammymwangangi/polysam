"""Read-only MT5 preflight. No credentials, trade submission or parameter changes.

Requires an already logged-in desktop MT5 terminal and the MetaTrader5 package.
Outputs symbol specifications and observed historical commissions, not a strategy.
"""
import argparse
import datetime as dt
import importlib.util
import json
import statistics
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
SYMBOLS=['EURUSD','GBPUSD','AUDUSD','NZDUSD']


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--terminal',help='Optional full path to the already logged-in terminal64.exe')
    args=parser.parse_args()
    if importlib.util.find_spec('MetaTrader5') is None:
        print(json.dumps(dict(status='connector_not_installed',nextCommand=r'.venv-forex\Scripts\python.exe -m pip install MetaTrader5',ordersPlaced=False)))
        return 2
    import MetaTrader5 as mt5
    connected=mt5.initialize(path=args.terminal) if args.terminal else mt5.initialize()
    if not connected:
        print(json.dumps(dict(status='terminal_unavailable',error=mt5.last_error(),instruction='Open desktop MT5 and sign into FundedNext yourself. No credentials are accepted by this script.',ordersPlaced=False)))
        return 2
    try:
        account=mt5.account_info()
        terminal=mt5.terminal_info()
        if account is None or terminal is None or not terminal.connected:
            print(json.dumps(dict(status='no_connected_account',error=mt5.last_error(),ordersPlaced=False)))
            return 2
        now=dt.datetime.now(dt.timezone.utc)
        all_symbols=mt5.symbols_get()
        if all_symbols is None:
            raise RuntimeError('Cannot read symbols: '+str(mt5.last_error()))
        specs=[]
        names=[]
        fields=['digits','point','trade_contract_size','trade_tick_size','trade_tick_value','trade_tick_value_profit','trade_tick_value_loss','volume_min','volume_max','volume_step','trade_stops_level','trade_freeze_level','trade_mode','swap_mode','swap_long','swap_short','swap_rollover3days','currency_base','currency_profit','currency_margin']
        for base in SYMBOLS:
            matches=[s for s in all_symbols if s.name.upper().startswith(base)]
            if not matches:
                specs.append(dict(requestedSymbol=base,status='not_found'))
                continue
            # Retain all matches; do not guess among suffix-specific contracts.
            for s in matches:
                names.append(s.name)
                quote=mt5.symbol_info_tick(s.name)
                tick=None if quote is None else dict(timeEpoch=quote.time,bid=quote.bid,ask=quote.ask,spreadPrice=quote.ask-quote.bid)
                specs.append(dict(requestedSymbol=base,symbol=s.name,specifications={f:getattr(s,f,None) for f in fields},quoteSnapshot=tick))
        deals=mt5.history_deals_get(now-dt.timedelta(days=90),now)
        groups={}
        if deals is not None:
            for d in deals:
                if d.symbol not in names or d.volume<=0 or d.type not in [mt5.DEAL_TYPE_BUY,mt5.DEAL_TYPE_SELL]:continue
                key=(d.symbol,int(d.entry))
                groups.setdefault(key,[]).append(dict(volume=d.volume,commission=d.commission,fee=getattr(d,'fee',0)))
        observed=[]
        for (symbol,entry),rows in sorted(groups.items()):
            commissions=[-r['commission']/r['volume'] for r in rows]
            observed.append(dict(symbol=symbol,dealEntryEnum=entry,observedDeals=len(rows),commissionPerLotAccountCurrencyMedian=statistics.median(commissions),commissionPerLotAccountCurrencyMin=min(commissions),commissionPerLotAccountCurrencyMax=max(commissions),totalCommissionAccountCurrency=sum(r['commission'] for r in rows),totalAdditionalFeesAccountCurrency=sum(r['fee'] for r in rows)))
        report=dict(generatedAt=now.isoformat(),status='read_only_snapshot',ordersPlaced=False,accountIdentifiersIncluded=False,account=dict(currency=account.currency,balance=account.balance,equity=account.equity,leverage=account.leverage,tradeModeEnum=account.trade_mode,marginModeEnum=account.margin_mode),symbolSpecifications=specs,observedCommissions90Days=observed,dealHistoryStatus='available' if deals is not None else dict(error=mt5.last_error()),limitations=['Commission observations are per executed deal, not automatically round trip. Entry/exit enum and separate fee bookings must be reconciled.', 'No observed deals does not establish zero commission.', 'Spread is a quote snapshot, not typical spread or historical execution cost; inspect tick history before strategy validation.', 'Swap values retain broker mode and native units. Do not interpret them automatically as USD per night.', 'No login credentials or identifiers are exported. This is an account data snapshot, not a profitability claim.'])
        out=ROOT/'data/forex-broker-review'
        out.mkdir(parents=True,exist_ok=True)
        path=out/('snapshot-'+now.strftime('%Y%m%dT%H%M%SZ')+'.json')
        path.write_text(json.dumps(report,indent=2),encoding='utf-8')
        print(json.dumps(dict(status=report['status'],output=str(path),specifications=len(specs),commissionGroups=len(observed),ordersPlaced=False)))
        return 0
    finally:
        mt5.shutdown()


if __name__=='__main__':
    raise SystemExit(main())

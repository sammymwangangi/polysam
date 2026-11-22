"""Read-only FundedNext deal reconciliation and broker tick-cost sampling.

No trade submission, login, symbol selection or terminal-setting APIs are used.
Raw tick timestamps are preserved; any clock adjustment is an explicit inference.
"""
import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path
import time

import MetaTrader5 as mt5
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-broker-review'
SYMBOLS=['EURUSD','GBPUSD','AUDUSD','NZDUSD']


def commission_audit(deals):
    positions={}
    for d in deals:
        if d.symbol not in SYMBOLS or d.volume<=0 or d.type not in [mt5.DEAL_TYPE_BUY,mt5.DEAL_TYPE_SELL]:continue
        positions.setdefault((d.symbol,d.position_id),[]).append(d)
    matched=[];unmatched=0
    for (symbol,_),rows in positions.items():
        entering=[d for d in rows if d.entry==mt5.DEAL_ENTRY_IN]
        exiting=[d for d in rows if d.entry in [mt5.DEAL_ENTRY_OUT,mt5.DEAL_ENTRY_OUT_BY]]
        vi=sum(d.volume for d in entering);vo=sum(d.volume for d in exiting)
        if any(d.entry==mt5.DEAL_ENTRY_INOUT for d in rows) or not vi or abs(vi-vo)>1e-8:
            unmatched+=1;continue
        fees=sum(d.commission+getattr(d,'fee',0) for d in rows)
        matched.append(dict(symbol=symbol,entryVolume=vi,exitVolume=vo,entryDeals=len(entering),exitDeals=len(exiting),entryCommissionUsd=sum(d.commission for d in entering),exitCommissionUsd=sum(d.commission for d in exiting),additionalFeeUsd=sum(getattr(d,'fee',0) for d in rows),roundTripCommissionAndFeeUsdPerLot=-fees/vi,swapUsd=sum(d.swap for d in rows),grossProfitUsd=sum(d.profit for d in rows)))
    fee_types={mt5.DEAL_TYPE_CHARGE,mt5.DEAL_TYPE_COMMISSION,mt5.DEAL_TYPE_COMMISSION_DAILY,mt5.DEAL_TYPE_COMMISSION_MONTHLY,mt5.DEAL_TYPE_COMMISSION_AGENT_DAILY,mt5.DEAL_TYPE_COMMISSION_AGENT_MONTHLY}
    separate=[d for d in deals if d.type in fee_types]
    # A provider can book virtual starting capital as a positive CHARGE entry.
    # Preserve credits separately; they are not fee payments or trading profit.
    amounts=[d.profit+d.commission+getattr(d,'fee',0) for d in separate]
    nontrade={}
    for d in deals:
        if d.type not in [mt5.DEAL_TYPE_BUY,mt5.DEAL_TYPE_SELL]:
            nontrade.setdefault(int(d.type),[]).append(d.profit+d.commission+getattr(d,'fee',0))
    adjustments=[dict(dealTypeEnum=k,count=len(v),debitsUsd=sum(x for x in v if x<0),creditsUsd=sum(x for x in v if x>0)) for k,v in sorted(nontrade.items())]
    return dict(matchedClosedPositions=matched,unmatchedOrReversedPositions=unmatched,separateNegativeChargeDealCount=sum(x<0 for x in amounts),separateNegativeChargesUsd=sum(x for x in amounts if x<0),separatePositiveCreditCount=sum(x>0 for x in amounts),separatePositiveCreditsUsd=sum(x for x in amounts if x>0),nonTradingCashAdjustments=adjustments,scope='Only EURUSD has observed matching deals among these four pairs; do not infer other symbols have the same commission without evidence. Full historical rates may differ from current specifications.')


def describe(x):
    x=np.asarray(x,dtype=float)
    return dict(count=len(x),minimum=float(np.min(x)),p50=float(np.quantile(x,.5)),p90=float(np.quantile(x,.9)),p95=float(np.quantile(x,.95)),p99=float(np.quantile(x,.99)),maximum=float(np.max(x))) if len(x) else None


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--terminal',default=r'C:\Program Files\MetaTrader 5\terminal64.exe')
    parser.add_argument('--sessions',type=int,default=3)
    args=parser.parse_args()
    if not mt5.initialize(path=args.terminal):raise RuntimeError(str(mt5.last_error()))
    try:
        a=mt5.account_info();terminal=mt5.terminal_info()
        if not a or not terminal.connected or 'FundedNext' not in a.company or a.currency!='USD':
            raise RuntimeError('Expected a connected FundedNext USD account; no data exported.')
        now=dt.datetime.now(dt.timezone.utc)
        # Extend the history end to include server-encoded timestamps ahead of UTC.
        deals=mt5.history_deals_get(now-dt.timedelta(days=90),now+dt.timedelta(days=1))
        if deals is None:raise RuntimeError('Cannot read deal history: '+str(mt5.last_error()))
        audit=commission_audit(deals)
        OUT.mkdir(parents=True,exist_ok=True)
        (OUT/'commission-audit.json').write_text(json.dumps(dict(generatedAt=now.isoformat(),ordersPlaced=False,accountIdentifiersIncluded=False,**audit),indent=2))
        summary=[];specs=[]
        cache=OUT/'ticks';cache.mkdir(exist_ok=True)
        for symbol in SYMBOLS:
            info=mt5.symbol_info(symbol);tick=mt5.symbol_info_tick(symbol)
            if info is None or tick is None:
                summary.append(dict(symbol=symbol,status='unavailable',error=mt5.last_error()));continue
            offset=tick.time-time.time()
            inferred=round(offset/3600)*3600
            raw_end=dt.datetime.fromtimestamp(tick.time,dt.timezone.utc)
            raw_day=raw_end.replace(hour=0,minute=0,second=0,microsecond=0)
            days=[];cursor=raw_day-dt.timedelta(days=1)
            while len(days)<args.sessions:
                if cursor.weekday()<5:days.append(cursor)
                cursor-=dt.timedelta(days=1)
            pieces=[];session_meta=[]
            for start in sorted(days):
                stop=start+dt.timedelta(days=1)
                result=mt5.copy_ticks_range(symbol,start,stop,mt5.COPY_TICKS_INFO)
                if result is None:
                    session_meta.append(dict(rawDate=start.date().isoformat(),status='error',error=mt5.last_error()));continue
                # The API may include the right endpoint. Preserve half-open days.
                result=result[(result['time']>=start.timestamp())&(result['time']<stop.timestamp())]
                good=(result['bid']>0)&(result['ask']>=result['bid'])
                usable=result[good]
                path=cache/f'{symbol}-{start.date().isoformat()}.npz'
                np.savez_compressed(path,ticks=usable)
                session_meta.append(dict(rawDate=start.date().isoformat(),ticks=len(result),usable=len(usable),invalid=int((~good).sum()),firstRawTickEpoch=int(usable['time'][0]) if len(usable) else None,lastRawTickEpoch=int(usable['time'][-1]) if len(usable) else None,sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
                if len(usable):pieces.append(usable)
                print(json.dumps(dict(symbol=symbol,rawDate=start.date().isoformat(),usableTicks=len(usable))),flush=True)
            data=np.concatenate(pieces) if pieces else None
            clock=dict(rawTickEpoch=int(tick.time),hostUtc=dt.datetime.now(dt.timezone.utc).isoformat(),rawTickMinusHostSeconds=offset,inferredServerOffsetSeconds=inferred,confidence='Observed near whole-hour offset, not a verified historical UTC conversion. Check DST and session markers before time-dependent strategy testing. Raw timestamps preserved.')
            # Stats use raw broker hour labels until clock mapping is verified.
            hours=[]
            if data is not None:
                spread=(data['ask']-data['bid'])/.0001
                hour=(data['time']//3600)%24
                for h in range(24):
                    hours.append(dict(rawBrokerHour=h,spreadPips=describe(spread[hour==h])))
                # A time-weighted estimate caps gaps at 60s and excludes negative/duplicate dt.
                order=np.argsort(data['time_msc'],kind='stable');sorted_data=data[order]
                duration=np.clip(np.diff(sorted_data['time_msc'])/1000,0,60)
                weights=duration
                sp=(sorted_data['ask']-sorted_data['bid'])/.0001
                weighted=float(np.average(sp[:-1],weights=weights)) if weights.sum()>0 else None
                overall=describe(spread)
            else:weighted=None;overall=None
            value_per_point=info.trade_tick_value*info.point/info.trade_tick_size if info.trade_tick_size else None
            swap=None
            if info.swap_mode==mt5.SYMBOL_SWAP_MODE_POINTS and value_per_point is not None:
                swap=dict(mode='points',longUsdPerLotOrdinaryRollover=info.swap_long*value_per_point,shortUsdPerLotOrdinaryRollover=info.swap_short*value_per_point,tripleWeekdayEnum=info.swap_rollover3days,note='Current specification conversion, not historical realized swaps. USD-quoted contracts only; positive values are credits.')
            specs.append(dict(symbol=symbol,contractUnits=info.trade_contract_size,minimumLots=info.volume_min,lotStep=info.volume_step,point=info.point,pipValueUsdPerMinimumLot=value_per_point*10*info.volume_min if value_per_point else None,stopLevelPoints=info.trade_stops_level,freezeLevelPoints=info.trade_freeze_level,swap=swap))
            summary.append(dict(symbol=symbol,clock=clock,sessions=session_meta,tickWeightedSpreadPips=overall,timeWeightedMeanSpreadPipsCapped60s=weighted,byRawBrokerHour=hours))
        report=dict(generatedAt=dt.datetime.now(dt.timezone.utc).isoformat(),ordersPlaced=False,accountIdentifiersIncluded=False,terminalAlgoTradingEnabled=mt5.terminal_info().trade_allowed,positions=mt5.positions_total(),pendingOrders=mt5.orders_total(),commissionAudit=audit,currentSpecifications=specs,tickCostSamples=summary,limitations=['Three recent broker-labelled days are a cost sample, not a complete strategy-validation history.', 'Tick-weighted percentiles overweight busy quote periods. Capped-duration mean is supplied separately; neither measures realized slippage.', 'Broker tick epochs appear server-shifted despite API documentation describing UTC. Clock inference is not yet a historical timezone validation.', 'Current swaps are not historical swap rates. No strategy was replayed or promoted from these observations.'])
        (OUT/'cost-audit.json').write_text(json.dumps(report,indent=2,allow_nan=False))
        print(json.dumps(dict(status='complete',symbols=len(summary),matchedClosedPositions=len(audit['matchedClosedPositions']),ordersPlaced=False)),flush=True)
    finally:mt5.shutdown()


if __name__=='__main__':main()

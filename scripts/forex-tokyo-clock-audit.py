"""Readonly weekend-open timestamp check; no trading APIs or account identifiers."""
import datetime as dt
import json
from pathlib import Path
import time
from zoneinfo import ZoneInfo
import MetaTrader5 as mt5

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/forex-tokyo-deep';UTC=dt.timezone.utc;NY=ZoneInfo('America/New_York')


def main():
    if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=60000):raise RuntimeError(str(mt5.last_error()))
    try:
        a=mt5.account_info();term=mt5.terminal_info()
        if a is None or not term.connected or 'FundedNext' not in a.company:raise RuntimeError('Expected connected FundedNext account')
        dates=[]
        for year in range(2018,2027):
            for month in (1,6):
                day=dt.date(year,month,8)
                while day.weekday()!=6:day+=dt.timedelta(days=1)
                dates.append(day)
        dates.extend(dt.date.fromisoformat(x) for x in ['2025-03-09','2025-03-30','2025-10-26','2025-11-02','2026-03-08','2026-03-29','2026-10-25','2026-11-01'])
        rows=[]
        for day in sorted(set(dates)):
            start=dt.datetime.combine(day,dt.time(18),UTC)
            opening=dt.datetime.combine(day,dt.time(17),NY).astimezone(UTC)
            ticks=mt5.copy_ticks_from('USDJPY',start,1000,mt5.COPY_TICKS_INFO)
            row=dict(sunday=str(day),usualFxOpenUtc=opening.isoformat(),count=0 if ticks is None else len(ticks),error=None if ticks is not None else str(mt5.last_error()))
            if ticks is not None and len(ticks):
                first=int(ticks['time_msc'][0]);raw=dt.datetime.fromtimestamp(first/1000,UTC);difference=(raw-opening).total_seconds()
                row.update(firstRawTimestamp=raw.isoformat(),firstRawMinusUsualUtcOpenHours=difference/3600,inferredWholeHourOffset=round(difference/3600),residualSeconds=difference-round(difference/3600)*3600)
            rows.append(row);print(json.dumps(row),flush=True)
        q=mt5.symbol_info_tick('USDJPY');host=time.time();offset=int(dt.datetime.now(UTC).astimezone(NY).utcoffset().total_seconds())+7*3600
        result=dict(checkedAt=dt.datetime.now(UTC).isoformat(),rows=rows,currentTickMinusHostSeconds=None if q is None else q.time-host,expectedCurrentOffsetSeconds=offset,method='Compare first archived quote after Sunday 18:00 raw with usual Sunday 17:00 New York FX open. Provider can delay its opening, so integer offset inference is diagnostic, not independent price-feed proof. Very large residuals flagged.',ordersPlaced=False)
        (OUT/'clock-audit.json').write_text(json.dumps(result,indent=2))
    finally:mt5.shutdown()


if __name__=='__main__':main()

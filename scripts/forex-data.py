"""Download/cache public Dukascopy M1 BID and ASK data. Never connects to MT5."""
import concurrent.futures as cf
import datetime as dt
import hashlib
import json
import lzma
from pathlib import Path
import struct
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
PLAN = ROOT / 'scripts/forex-research-plan.json'
OUT = ROOT / 'data/forex-research'
RECORD = struct.Struct('>5if')  # seconds since UTC midnight, O,C,L,H, volume


def decode(raw, day):
    plain = lzma.decompress(raw)
    if len(plain) % RECORD.size:
        raise ValueError('Partial BI5 candle record')
    rows = list(RECORD.iter_unpack(plain))
    previous = -1
    for sec, op, cl, lo, hi, volume in rows:
        if sec % 60 or not 0 <= sec < 86400 or sec <= previous:
            raise ValueError(f'Invalid minute sequence: {day} {sec}')
        if min(op, cl, lo, hi) <= 0 or lo > min(op, cl) or hi < max(op, cl) or hi < lo:
            raise ValueError(f'Invalid OHLC: {day} {sec}')
        previous = sec
    return rows


def fetch(task):
    symbol, day, side, base = task
    relative = f'{symbol}/{day.year}/{day.month - 1:02d}/{day.day:02d}/{side}_candles_min_1.bi5'
    url = f'{base}/{relative}'
    path = OUT / 'cache' / relative
    if path.exists():
        raw = path.read_bytes()
        rows = decode(raw, day)
        return symbol, day, side, rows, dict(url=url, sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw), rows=len(rows), cached=True)
    last = None
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={'User-Agent': 'ForexResearch/1.0 public historical data'})
            with urllib.request.urlopen(request, timeout=20) as response:
                raw = response.read()
            if not raw:
                return symbol, day, side, [], dict(url=url, status='empty')
            rows = decode(raw, day)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
            return symbol, day, side, rows, dict(url=url, sha256=hashlib.sha256(raw).hexdigest(), bytes=len(raw), rows=len(rows), cached=False)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return symbol, day, side, [], dict(url=url, status='http404')
            last = str(exc)
        except Exception as exc:
            last = str(exc)
        time.sleep(0.5 * (attempt + 1))
    return symbol, day, side, [], dict(url=url, status='error', error=last)


def main(workers=10):
    import pandas as pd
    plan_bytes = PLAN.read_bytes()
    plan = json.loads(plan_bytes)
    OUT.mkdir(parents=True, exist_ok=True)
    # Write a dated commitment before retrieving full history.
    commitment = OUT / 'frozen-plan.json'
    sha = hashlib.sha256(plan_bytes).hexdigest()
    if commitment.exists() and json.loads(commitment.read_text())['planSha256'] != sha:
        raise RuntimeError('Plan changed after freezing. Use a new study directory/version.')
    if not commitment.exists():
        commitment.write_text(json.dumps(dict(frozenAt=dt.datetime.now(dt.timezone.utc).isoformat(), planSha256=sha, plan=plan), indent=2))
    start = dt.date.fromisoformat(plan['data']['start'])
    end = dt.date.fromisoformat(plan['data']['endInclusive'])
    days = [start + dt.timedelta(days=i) for i in range((end - start).days + 1) if (start + dt.timedelta(days=i)).weekday() < 5]
    tasks = [(symbol, day, side, plan['data']['baseUrl']) for symbol in plan['symbols'] for day in days for side in ['BID', 'ASK']]
    all_rows = {symbol: {'BID': [], 'ASK': []} for symbol in plan['symbols']}
    manifest = []
    errors = 0
    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch, task) for task in tasks}
        for n, future in enumerate(cf.as_completed(futures), 1):
            # Do not retain every Future's decoded rows alongside converted rows.
            futures.remove(future)
            symbol, day, side, rows, meta = future.result()
            manifest.append(meta)
            epoch = int(dt.datetime.combine(day, dt.time(), dt.timezone.utc).timestamp())
            all_rows[symbol][side].extend((epoch + sec, op / 1e5, hi / 1e5, lo / 1e5, cl / 1e5, volume) for sec, op, cl, lo, hi, volume in rows)
            errors += meta.get('status') == 'error'
            if n % 100 == 0 or n == len(tasks):
                print(json.dumps(dict(done=n, total=len(tasks), errors=errors)), flush=True)
    quality = []
    for symbol, sides in all_rows.items():
        dfs = []
        for side, rows in sides.items():
            df = pd.DataFrame(rows, columns=['epoch', 'open', 'high', 'low', 'close', 'volume'])
            if df.empty:
                raise RuntimeError(f'No data: {symbol} {side}')
            df.index = pd.to_datetime(df.pop('epoch'), unit='s', utc=True)
            if df.index.duplicated().any():
                raise RuntimeError('Duplicate timestamps')
            dfs.append(df.sort_index().add_prefix(side.lower() + '_'))
        joined = dfs[0].join(dfs[1], how='inner')
        if ((joined.ask_open < joined.bid_open) | (joined.ask_close < joined.bid_close)).any():
            raise RuntimeError('Crossed bid/ask at candle open or close')
        joined.to_pickle(OUT / 'cache' / f'{symbol}-m1.pkl')
        quality.append(dict(symbol=symbol, joinedMinutes=len(joined), bidOnlyMinutes=len(dfs[0].index.difference(dfs[1].index)), askOnlyMinutes=len(dfs[1].index.difference(dfs[0].index)), first=str(joined.index.min()), last=str(joined.index.max()), utcDates=int(joined.index.normalize().nunique())))
    result = dict(completedAt=dt.datetime.now(dt.timezone.utc).isoformat(), planSha256=sha, recordFormat='Big endian >5if: UTC day seconds, open, close, low, high, volume. Supported non-JPY USD-quoted FX prices /100000. OHLC ordering and minute timestamps validated.', quality=quality, files=sorted(manifest, key=lambda x: x['url']), downloadErrors=errors)
    (OUT / 'data-manifest.json').write_text(json.dumps(result, indent=2))
    print(json.dumps(dict(quality=quality, downloadErrors=errors)), flush=True)


if __name__ == '__main__':
    main()

"""Reproducible, offline first screen. No broker connector or order API."""
import datetime as dt
import hashlib
import html
import json
import math
from pathlib import Path
import subprocess
import sys

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/forex-research'
PIP = 0.0001
CONTRACT = 100000


def aggregate(df, minutes):
    rules = {f'{side}_{field}': rule for side in ['bid', 'ask'] for field, rule in [('open', 'first'), ('high', 'max'), ('low', 'min'), ('close', 'last')]}
    bars = df.resample(f'{minutes}min', label='right', closed='left').agg(rules)
    count = df.bid_open.resample(f'{minutes}min', label='right', closed='left').count()
    bars = bars[count == minutes].copy()
    for field in ['open', 'high', 'low', 'close']:
        bars[field] = (bars[f'bid_{field}'] + bars[f'ask_{field}']) / 2
    prev = bars.close.shift(1)
    bars['atr'] = pd.concat([bars.high - bars.low, (bars.high - prev).abs(), (bars.low - prev).abs()], axis=1).max(axis=1).rolling(14, min_periods=14).mean()
    return bars


def make_signals(df, strategy):
    bars = aggregate(df, 15 if strategy == 'trend_breakout' else 5)
    op, hi, lo, cl = [bars[f] for f in ['open', 'high', 'low', 'close']]
    local = bars.index.tz_convert('Europe/London')
    times = np.array(local.hour * 60 + local.minute)
    stop_level = pd.Series(np.nan, index=bars.index)
    distance = 1.5 * bars.atr
    if strategy == 'momentum_proxy':
        strong = (cl - op).abs() >= 0.60 * (hi - lo)
        long = strong & (cl > op) & (cl > cl.shift(1)) & (cl.shift(1) > cl.shift(2)) & (cl > cl.shift(3)) & (hi > hi.shift(1)) & (lo > lo.shift(1)) & (hi.shift(1) > hi.shift(2)) & (lo.shift(1) > lo.shift(2))
        short = strong & (cl < op) & (cl < cl.shift(1)) & (cl.shift(1) < cl.shift(2)) & (cl < cl.shift(3)) & (hi < hi.shift(1)) & (lo < lo.shift(1)) & (hi.shift(1) < hi.shift(2)) & (lo.shift(1) < lo.shift(2))
        allowed = (times >= 510) & (times < 720)
    elif strategy == 'london_orb':
        # Bar labels are END times: 08:05...08:30 are the six opening bars.
        initial = bars[(times > 480) & (times <= 510)].copy()
        initial['day'] = initial.index.tz_convert('Europe/London').date
        ranges = initial.groupby('day').agg(range_high=('high', 'max'), range_low=('low', 'min'), count=('close', 'count'))
        ranges = ranges[ranges['count'] == 6]
        day_keys = pd.Series(local.date, index=bars.index)
        rh = day_keys.map(ranges.range_high)
        rl = day_keys.map(ranges.range_low)
        long = (cl > rh + 0.5 * PIP) & (cl.shift(1) <= rh + 0.5 * PIP)
        short = (cl < rl - 0.5 * PIP) & (cl.shift(1) >= rl - 0.5 * PIP)
        stop_level = rl.where(long, rh.where(short))
        distance = (cl - stop_level).abs()
        allowed = (times >= 510) & (times < 660)
    else:
        upper = hi.shift(1).rolling(20, min_periods=20).max()
        lower = lo.shift(1).rolling(20, min_periods=20).min()
        ema = cl.ewm(span=50, adjust=False, min_periods=50).mean()
        long = (cl > upper) & (cl.shift(1) <= upper.shift(1)) & (cl > ema)
        short = (cl < lower) & (cl.shift(1) >= lower.shift(1)) & (cl < ema)
        allowed = (times >= 510) & (times < 840)
    side = np.where(long & allowed, 1, np.where(short & allowed, -1, 0))
    signals = pd.DataFrame({'side': side, 'distance': distance, 'stop_level': stop_level}, index=bars.index)
    signals = signals[(signals.side != 0) & (signals.distance >= 5 * PIP) & (signals.distance <= 40 * PIP)]
    return signals


def exit_fill(side, entry, stop, target, quote_open, quote_high, quote_low, slip):
    """Gap-aware, pessimistic within-bar ordering. Returns (fill, reason, ambiguous)."""
    if side == 1:
        if quote_open <= stop:
            return quote_open - slip, 'stop_gap', False
        if quote_open >= target:
            return target, 'target_gap_capped', False
        stopped, won = quote_low <= stop, quote_high >= target
        if stopped:
            return stop - slip, 'stop', bool(won)
        if won:
            return target, 'target', False
    else:
        if quote_open >= stop:
            return quote_open + slip, 'stop_gap', False
        if quote_open <= target:
            return target, 'target_gap_capped', False
        stopped, won = quote_high >= stop, quote_low <= target
        if stopped:
            return stop + slip, 'stop', bool(won)
        if won:
            return target, 'target', False
    return None, None, False


def risk_lots(distance, slip, commission, risk=15):
    return math.floor((risk / (distance * CONTRACT + slip * CONTRACT + commission) + 1e-10) * 100) / 100


def sessions(df):
    local = df.index.tz_convert('Europe/London')
    times = np.asarray(local.hour * 60 + local.minute)
    selected = df[(times >= 480) & (times <= 960)].copy()
    selected['london_minute'] = times[(times >= 480) & (times <= 960)]
    selected['london_day'] = selected.index.tz_convert('Europe/London').date
    valid, excluded = [], []
    for day, frame in selected.groupby('london_day', sort=True):
        # Exclude and disclose missing-feed sessions rather than fabricate prices.
        if len(frame) != 481 or not np.array_equal(frame.london_minute.to_numpy(), np.arange(480, 961)):
            excluded.append({'date': str(day), 'reason': 'incomplete 08:00-16:00 London session', 'minutes': len(frame)})
        elif float(frame.bid_volume.sum() + frame.ask_volume.sum()) <= 0:
            excluded.append({'date': str(day), 'reason': 'no positive quoted volume'})
        else:
            valid.append((day, frame))
    return valid, excluded


def simulate(day_frames, signals, strategy, costs, account):
    balance = account['initialEquityUsd']
    peak = balance
    max_dd = 0.0
    trades, daily = [], []
    slip = costs['adverseSlippagePipsPerFill'] * PIP
    commission = costs['commissionUsdPerLotRoundTrip']
    floor = account['staticLossFloorUsd']
    first_breach = None
    first_target = None
    sig = {t.value: (int(r.side), float(r.distance), float(r.stop_level)) for t, r in signals.iterrows()}
    for day, frame in day_frames:
        start_balance = balance
        day_low = balance
        day_peak = balance
        entries = 0
        pos = None
        margin_skips = 0
        # Only numpy data in the execution loop; UTC timestamps remain explicit.
        # Pandas 3 can store second/microsecond indexes; Timestamp.value is ns.
        ticks = frame.index.as_unit('ns').asi8
        values = frame[['bid_open', 'bid_high', 'bid_low', 'bid_close', 'ask_open', 'ask_high', 'ask_low', 'ask_close', 'london_minute']].to_numpy()
        for stamp, row in zip(ticks, values):
            bo, bh, bl, bc, ao, ah, al, ac, london_minute = row
            observed = ao - bo
            desired = max(observed * costs['observedSpreadMultiplier'], costs['minimumSpreadPips'] * PIP)
            widen = max(0, desired - observed) / 2
            bo, bh, bl, bc = bo - widen, bh - widen, bl - widen, bc - widen
            ao, ah, al, ac = ao + widen, ah + widen, al + widen, ac + widen
            # Entries use a signal whose bar has JUST CLOSED, before this M1 candle.
            if pos is None and london_minute < 960 and entries < 2 and balance - start_balance > -60 and stamp in sig:
                side, dist, stop_level = sig[stamp]
                entry = (ao + slip) if side == 1 else (bo - slip)
                stop = stop_level if math.isfinite(stop_level) else entry - side * dist
                dist = side * (entry - stop)
                if not 5 * PIP <= dist <= 40 * PIP:
                    continue
                lots = risk_lots(dist, slip, commission)
                margin = lots * CONTRACT * entry / 100
                if lots < 0.01 or margin > 0.20 * balance:
                    margin_skips += 1
                    continue
                before = balance
                balance -= lots * commission / 2
                pos = dict(side=side, entry=entry, stop=stop, target=entry + side * 2 * dist, lots=lots, opened=stamp, before=before, commission=lots * commission, stopPips=dist / PIP)
                entries += 1
            if pos is not None:
                side = pos['side']
                qo, qh, ql = (bo, bh, bl) if side == 1 else (ao, ah, al)
                elapsed = (stamp - pos['opened']) / 60e9
                timed = london_minute >= 960 or (strategy == 'momentum_proxy' and elapsed >= 90)
                if timed:
                    fill, reason, ambiguous = qo - side * slip, 'session_close' if london_minute >= 960 else 'time_close', False
                    adverse, favorable = fill, fill
                else:
                    fill, reason, ambiguous = exit_fill(side, pos['entry'], pos['stop'], pos['target'], qo, qh, ql, slip)
                    adverse = (ql if side == 1 else qh) - side * slip
                    favorable = (qh if side == 1 else ql)
                    # The stop bounds excursion except for worse gap fills.
                    if reason and reason.startswith('stop'):
                        adverse = fill
                    if reason and 'gap' in reason:
                        adverse = favorable = fill
                    favorable = min(favorable, pos['target']) if side == 1 else max(favorable, pos['target'])
                multiplier = side * pos['lots'] * CONTRACT
                low_equity = balance + multiplier * (adverse - pos['entry']) - pos['commission'] / 2
                high_equity = balance + multiplier * (favorable - pos['entry']) - pos['commission'] / 2
                peak = max(peak, high_equity)
                day_peak = max(day_peak, high_equity)
                day_low = min(day_low, low_equity)
                max_dd = max(max_dd, peak - low_equity)
                if first_breach is None and (low_equity <= floor or start_balance - low_equity >= account['dailyLossAllowanceUsd']):
                    first_breach = str(pd.Timestamp(stamp, tz='UTC'))
                if fill is not None:
                    balance += multiplier * (fill - pos['entry']) - pos['commission'] / 2
                    pnl = balance - pos['before']
                    trades.append(dict(entryTime=str(pd.Timestamp(pos['opened'], tz='UTC')), exitTime=str(pd.Timestamp(stamp, tz='UTC')), londonDay=str(day), side='long' if side == 1 else 'short', entry=pos['entry'], exit=fill, stop=pos['stop'], target=pos['target'], stopPips=pos['stopPips'], lots=pos['lots'], commissionUsd=pos['commission'], pnlUsd=pnl, budgetR=pnl / 15, exitReason=reason, ambiguousStopAndTarget=ambiguous, heldMinutes=elapsed))
                    peak = max(peak, balance)
                    day_low = min(day_low, balance)
                    if balance >= account['phaseOneTargetEquityUsd'] and first_target is None:
                        first_target = str(pd.Timestamp(stamp, tz='UTC'))
                    pos = None
            # A closed position cannot re-enter on the same bar; entry section is above exit.
        if pos is not None:
            raise AssertionError('Session ended with an unclosed position')
        daily.append(dict(date=str(day), pnlUsd=balance - start_balance, endingEquityUsd=balance, worstEquityUsd=day_low, dailyLossFromOpeningEquityUsd=max(0, start_balance - day_low), entries=entries, marginSkips=margin_skips))
    return trades, daily, dict(maxIntradayEquityDrawdownUsd=max_dd, firstRuleBreach=first_breach, firstTargetAtClosedEquity=first_target, targetBeforeBreach=bool(first_target and (not first_breach or first_target < first_breach)))


def metrics(trades, daily, replay):
    pnl = np.array([t['pnlUsd'] for t in trades])
    wins = int((pnl > 0).sum())
    positive = float(pnl[pnl > 0].sum())
    negative = float(-pnl[pnl < 0].sum())
    ds = pd.DataFrame(daily)
    # Resample contiguous calendar-week outcomes, retaining no-trade trading days.
    if len(ds):
        series = ds.set_index(pd.to_datetime(ds.date)).pnlUsd
        weeks = series.resample('W-FRI').sum().to_numpy()
        # Moving blocks of four consecutive weeks preserve local clustering.
        rng = np.random.default_rng(271828)
        draws = []
        if len(weeks) >= 8:
            blocks = np.array([weeks[i:i + 4] for i in range(len(weeks) - 3)])
            nblocks = math.ceil(len(weeks) / 4)
            for _ in range(2000):
                sample = blocks[rng.integers(0, len(blocks), size=nblocks)].ravel()[:len(weeks)]
                draws.append(float(sample.mean()))
        ci = np.quantile(draws, [0.025, 0.975]).tolist() if draws else [None, None]
        monthly = series.resample('MS').sum()
        per_year = {str(y): float(g.sum()) for y, g in series.groupby(series.index.year)}
        worst_daily = float(ds.dailyLossFromOpeningEquityUsd.max())
        closed = np.r_[5941.81, ds.endingEquityUsd.to_numpy()]
        closed_dd = float(np.max(np.maximum.accumulate(closed) - closed))
    else:
        ci, monthly, per_year, worst_daily, closed_dd = [None, None], pd.Series(dtype=float), {}, 0, 0
    streak = longest = 0
    for p in pnl:
        streak = streak + 1 if p < 0 else 0
        longest = max(longest, streak)
    return dict(trades=len(trades), wins=wins, losses=int((pnl < 0).sum()), winRatePct=100 * wins / len(pnl) if len(pnl) else 0, netUsd=float(pnl.sum()), profitFactor=positive / negative if negative else None, averageTradeUsd=float(pnl.mean()) if len(pnl) else 0, averageWinUsd=positive / wins if wins else 0, averageLossUsd=negative / int((pnl < 0).sum()) if negative else 0, maxClosedDailyDrawdownUsd=closed_dd, worstIntradayDailyLossUsd=worst_daily, longestLossStreak=longest, profitableMonths=int((monthly > 0).sum()), months=int(len(monthly)), calendarYearNetUsd=per_year, bootstrapMeanWeeklyPnl95PctUsd=ci, sameMinuteExits=int(sum(t['heldMinutes'] == 0 for t in trades)), ambiguousMinutes=int(sum(t['ambiguousStopAndTarget'] for t in trades)), marginSkips=int(ds.marginSkips.sum()) if len(ds) else 0, **replay)


def write_report(results, quality, plan, manifest):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    plt.style.use('seaborn-v0_8-whitegrid')
    fig, axes = plt.subplots(1, 2, figsize=(13, 5), sharey=True)
    for ax, symbol in zip(axes, plan['symbols']):
        for color, strategy in zip(['#176d9c', '#ba4b24', '#218447'], plan['strategies']):
            for cost, style in [('base', '-'), ('stress', '--')]:
                run = next(r for r in results if r['symbol'] == symbol and r['strategy'] == strategy and r['cost'] == cost and r['split'] == 'holdout')
                ds = pd.DataFrame(run['daily'])
                ax.plot(pd.to_datetime(ds.date), ds.pnlUsd.cumsum(), color=color, linestyle=style, label=f'{strategy} ({cost})', linewidth=1.3)
        ax.set_title(symbol + ' | held-out historical replay')
        ax.axhline(0, color='black', linewidth=0.7)
        ax.axhline(plan['accountReplay']['staticLossFloorUsd'] - plan['accountReplay']['initialEquityUsd'], color='#c42b38', linewidth=.8, linestyle=':', label='Challenge loss floor')
        ax.set_xlabel('Date (July 2025 to November 2026)')
        ax.tick_params(axis='x', labelrotation=25)
    axes[0].set_ylabel('Cumulative simulated net P&L, USD | $15 risk budget')
    axes[1].legend(fontsize=7, loc='best')
    fig.suptitle('Forex first screen: real Dukascopy M1 bid/ask data, estimated execution costs', fontsize=12)
    fig.tight_layout()
    fig.savefig(OUT / 'holdout-equity.png', dpi=160)
    plt.close(fig)
    summary = []
    for r in results:
        m = r['metrics']
        summary.append(dict(symbol=r['symbol'], strategy=r['strategy'], split=r['split'], cost=r['cost'], **m))
    pd.DataFrame(summary).to_csv(OUT / 'comparison.csv', index=False)
    rows = ''
    for r in results:
        if r['split'] != 'holdout':
            continue
        m = r['metrics']
        pf = f"{m['profitFactor']:.2f}" if m['profitFactor'] is not None else 'n/a'
        rows += f"<tr><td>{r['symbol']}</td><td>{r['strategy']}</td><td>{r['cost']}</td><td>{m['trades']}</td><td>{m['winRatePct']:.1f}%</td><td>${m['netUsd']:+.2f}</td><td>{pf}</td><td>${m['maxClosedDailyDrawdownUsd']:.2f}</td><td>{m['firstRuleBreach'] or 'none in replay'}</td></tr>"
    body = f"""<!doctype html><html><head><meta charset="utf-8"><title>Forex research — first screen</title><style>body{{font:16px system-ui;margin:35px auto;max-width:1200px;padding:0 20px;color:#18212b}}table{{border-collapse:collapse;width:100%;font-size:14px}}td,th{{padding:9px;border-bottom:1px solid #ccd;text-align:left}}img{{width:100%}}pre{{white-space:pre-wrap;background:#f4f6f8;padding:16px}}.note{{background:#fff3c8;padding:14px}}</style></head><body><h1>Forex research: first historical screen</h1><p class="note">SIMULATION. No challenge account connected and no orders placed. Each row is a separate one-pair experiment, not a combined portfolio. Reference broker data and assumed execution costs are not FundedNext fills.</p><p>Frozen rules: {html.escape(plan['version'])}. Development: 2024; validation: January–June 2025; historical holdout: July 2025–13 November 2026. No parameter search or strategy selection was performed on these results. $15 maximum planned stop risk including estimated costs, volume rounded down. No grid, averaging down or Martingale.</p><img src="holdout-equity.png" alt="Held-out cumulative simulated P&L"><h2>Held-out results after costs</h2><table><tr><th>Pair</th><th>Strategy</th><th>Cost</th><th>Trades</th><th>Win rate</th><th>Net</th><th>Profit factor</th><th>Closed daily drawdown</th><th>First rule breach</th></tr>{rows}</table><p>Research curves deliberately continue after a hypothetical breach so the full strategy can be assessed; a real challenge would have ended at the first breach. These curves must not be presented as achievable account growth. First target/breach checks are reported separately in report.json.</p><h2>Costs and execution</h2><pre>{html.escape(json.dumps(plan['execution'], indent=2))}</pre><h2>Data quality</h2><pre>{html.escape(json.dumps(quality, indent=2))}</pre><h2>Limits and next evidence</h2><p>{html.escape(plan['promotionGate'])}</p><ul>""" + ''.join('<li>' + html.escape(x) + '</li>' for x in plan['limitations']) + """<li>Mid-price highs/lows used for indicators are averages of separate bid/ask candle extremes; they are not reconstructed simultaneous tick midpoints.</li><li>Missing session days are excluded and listed; no prices are filled across outages. Excluding these days may bias results.</li><li>Intrabar equity drawdown checks use conservative ordering, including possible favorable price before adverse price. Closed daily drawdown uses end-of-day equity only.</li><li>Bootstrap intervals resample four-week blocks; they quantify sample uncertainty, not a guarantee or probability of future profits.</li></ul><p>See comparison.csv for all periods, trades.csv for every simulated fill, report.json for machine-readable evidence, and frozen-plan.json/data-manifest.json for rules, source URLs and hashes.</p></body></html>"""
    review = json.loads((OUT / 'source-review.json').read_text())
    source_rows = ''.join('<li><a href="' + html.escape(s['url'], quote=True) + '">' + html.escape(s['name']) + '</a>: ' + html.escape(s.get('conclusion', s.get('transferLimits', s.get('finding', '')))) + '</li>' for s in review['sources'])
    strategy_rows = ''.join('<li><strong>' + html.escape(name) + '</strong>: ' + html.escape(rule) + '</li>' for name, rule in plan['strategies'].items())
    body = body.replace('<h2>Costs and execution</h2>', '<h2>Frozen entry and exit rules</h2><ul>' + strategy_rows + '</ul><h2>Costs and execution</h2>')
    body = body.replace('</body>', '<h2>Research sources and commercial bot review</h2><p>Commercial performance figures are vendor disclosures, not an independent audit or a purchase recommendation. Exact proprietary rules were unavailable and were not replicated.</p><ul>' + source_rows + '</ul><h2>Reproduce on this Windows workspace</h2><pre>python -m venv .venv-forex\n.venv-forex/Scripts/python.exe -m pip install -r scripts/forex-requirements.txt\nnpm run test:forex\nnpm run forex:data\nnpm run forex:report</pre></body>')
    body = body.replace('</body>', '<p>Files: <a href="comparison.csv">all-period comparison CSV</a> · <a href="trades.csv">simulated fills CSV</a> · <a href="report.json">complete results JSON</a> · <a href="frozen-plan.json">frozen rules</a> · <a href="data-manifest.json">data provenance</a> · <a href="source-review.json">source review</a></p></body>')
    (OUT / 'report.html').write_text(body, encoding='utf-8')


def main():
    frozen = json.loads((OUT / 'frozen-plan.json').read_text())
    if hashlib.sha256((ROOT / 'scripts/forex-research-plan.json').read_bytes()).hexdigest() != frozen['planSha256']:
        raise RuntimeError('Frozen strategy rules changed')
    plan = frozen['plan']
    manifest = json.loads((OUT / 'data-manifest.json').read_text())
    if manifest['downloadErrors']:
        raise RuntimeError('Unresolved download errors; repair the dataset before drawing conclusions')
    splits = [('development', '2024-01-01', '2025-01-01'), ('validation', '2025-01-01', '2025-07-01'), ('holdout', '2025-07-01', '2026-11-14')]
    results, quality, flat_trades = [], [], []
    for symbol in plan['symbols']:
        df = pd.read_pickle(OUT / 'cache' / f'{symbol}-m1.pkl')
        all_sessions, excluded = sessions(df)
        expected = {str(d.date()) for d in pd.bdate_range(plan['data']['start'], plan['data']['endInclusive'])}
        observed = {str(d) for d, _ in all_sessions} | {d['date'] for d in excluded}
        quality.append(dict(symbol=symbol, validLondonSessions=len(all_sessions), excludedSessions=excluded, weekdayDatesWithNoSessionRows=sorted(expected - observed)))
        signals_by_strategy = {s: make_signals(df, s) for s in plan['strategies']}
        for strategy, signals in signals_by_strategy.items():
            for split, start, end in splits:
                frames = [(d, f) for d, f in all_sessions if start <= str(d) < end]
                for cost in ['base', 'stress']:
                    trades, daily, replay = simulate(frames, signals, strategy, plan['execution'][cost], plan['accountReplay'])
                    m = metrics(trades, daily, replay)
                    run = dict(symbol=symbol, strategy=strategy, split=split, cost=cost, metrics=m, daily=daily)
                    results.append(run)
                    flat_trades.extend(dict(symbol=symbol, strategy=strategy, split=split, cost=cost, **t) for t in trades)
                    print(json.dumps(dict(symbol=symbol, strategy=strategy, split=split, cost=cost, trades=m['trades'], net=round(m['netUsd'], 2), pf=m['profitFactor'])), flush=True)
    pd.DataFrame(flat_trades).to_csv(OUT / 'trades.csv', index=False)
    report = dict(version=plan['version'], generatedAt=dt.datetime.now(dt.timezone.utc).isoformat(), executionEnabled=False, planSha256=frozen['planSha256'], dataManifestSha256=hashlib.sha256((OUT / 'data-manifest.json').read_bytes()).hexdigest(), dataQuality=manifest['quality'], sessionQuality=quality, results=results, importantLimitations=plan['limitations'])
    (OUT / 'report.json').write_text(json.dumps(report, indent=2, allow_nan=False))
    write_report(results, quality, plan, manifest)
    subprocess.run([sys.executable, str(ROOT / 'scripts/forex-results-audit.py')], check=True)
    print('Reports written to data/forex-research', flush=True)


if __name__ == '__main__':
    main()

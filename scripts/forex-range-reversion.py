"""Fixed range reversion research. No account connection, EA or order API."""
import datetime as dt
import hashlib
import html
import importlib.util
import json
import math
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/forex-range-reversion'
PLAN_PATH = ROOT / 'scripts/forex-range-plan.json'
spec = importlib.util.spec_from_file_location('fx_reference_execution', ROOT / 'scripts/forex-backtest.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)
PIP = .0001
CONTRACT = 100000


def make_signals(df, plan):
    """At time t, every input is from a candle that has ended by t."""
    cfg = plan['signal']
    bars = fx.aggregate(df, cfg['barMinutes'])
    active = (df.bid_volume + df.ask_volume).resample('5min', label='right', closed='left').sum() > 0
    n = cfg['historyBars']
    cl = bars.close
    history = cl.shift(1)
    mean = history.rolling(n, min_periods=n).mean()
    std = history.rolling(n, min_periods=n).std(ddof=cfg['standardDeviationDof'])
    lower = mean - cfg['bandStandardDeviations'] * std
    upper = mean + cfg['bandStandardDeviations'] * std
    # n closes contain n-1 adjacent changes, not the change into the window.
    path = cl.diff().abs().shift(1).rolling(n - 1, min_periods=n - 1).sum()
    efficiency = (cl.shift(1) - cl.shift(n)).abs() / path.where(path > 0)
    width = bars.high.shift(1).rolling(n, min_periods=n).max() - bars.low.shift(1).rolling(n, min_periods=n).min()
    half = n // 2
    recent_mean = history.rolling(half, min_periods=half).mean()
    earlier_mean = cl.shift(half + 1).rolling(half, min_periods=half).mean()
    drift = (recent_mean - earlier_mean).abs()
    stamp_series = pd.Series(bars.index.as_unit('ns').asi8, index=bars.index)
    contiguous = stamp_series - stamp_series.shift(n) == n * cfg['barMinutes'] * 60e9
    was_active = active.reindex(bars.index, fill_value=False).shift(1).rolling(n, min_periods=n).sum() == n
    utc_minute = bars.index.hour * 60 + bars.index.minute
    allowed = (utc_minute >= cfg['entryStartUtcMinute']) & (utc_minute < cfg['entryEndUtcMinuteExclusive'])
    regime = (efficiency <= cfg['maximumEfficiencyRatio']) & (width >= cfg['minimumRangePips'] * PIP) & (width <= cfg['maximumRangePips'] * PIP) & (drift <= cfg['maximumMeanDriftFractionOfRange'] * width) & contiguous & was_active & active.reindex(bars.index, fill_value=False)
    long = (history < lower) & (cl > lower) & (cl < mean) & (cl > history)
    short = (history > upper) & (cl < upper) & (cl > mean) & (cl < history)
    side = np.where(allowed & regime & long, 1, np.where(allowed & regime & short, -1, 0))
    buffer = cfg['stopAtrBuffer'] * bars.atr.shift(1)
    low = pd.concat([bars.low, bars.low.shift(1)], axis=1).min(axis=1) - buffer
    high = pd.concat([bars.high, bars.high.shift(1)], axis=1).max(axis=1) + buffer
    stop = pd.Series(np.where(side == 1, low, high), index=bars.index)
    result = pd.DataFrame(dict(side=side, stop=stop, target=mean, mean=mean, lower=lower, upper=upper, efficiency=efficiency, rangePips=width / PIP, meanDriftPips=drift / PIP, previousClose=history, confirmationClose=cl), index=bars.index)
    return result[(result.side != 0) & result.stop.notna() & result.target.notna()].copy()


def day_sessions(df, start_minute=0, end_minute=360):
    minute = df.index.hour * 60 + df.index.minute
    selected = df[(minute >= start_minute) & (minute <= end_minute)].copy()
    valid, excluded = {}, []
    for day, frame in selected.groupby(selected.index.date, sort=True):
        expected = pd.date_range(pd.Timestamp(str(day), tz='UTC') + pd.Timedelta(minutes=start_minute), periods=end_minute-start_minute+1, freq='min')
        if len(frame) != len(expected) or not frame.index.equals(expected):
            excluded.append(dict(date=str(day), reason=f'incomplete UTC session minutes {start_minute}-{end_minute}', minutes=len(frame)))
        elif float(frame.bid_volume.sum() + frame.ask_volume.sum()) <= 0:
            excluded.append(dict(date=str(day), reason='no active quotes'))
        else:
            valid[day] = frame
    return valid, excluded


def execution_quote(row, symbol, cost):
    bid = np.asarray(row[:4], dtype=float)
    ask = np.asarray(row[4:8], dtype=float)
    observed = ask[0] - bid[0]
    spread = max(observed * cost['observedSpreadMultiplier'], cost['spreadFloorPips'][symbol] * PIP)
    widen = max(0., spread - observed) / 2
    return bid - widen, ask + widen, spread


def prepare_entry(signal, bid, ask, spread, cost, plan, balance):
    side = int(signal['side'])
    slip = cost['slippagePips'] * PIP
    entry = ask[0] + slip if side == 1 else bid[0] - slip
    stop, target = float(signal['stop']), float(signal['target'])
    distance = side * (entry - stop)
    reward = side * (target - entry)
    cfg = plan['signal']
    if not cfg['minimumStopPips'] * PIP <= distance <= cfg['maximumStopPips'] * PIP:
        return None, 'stop_distance'
    if spread > .2 * distance:
        return None, 'spread_fraction'
    fee_per_lot = cost['roundTripCommissionPerLotUsd']
    stop_risk_per_lot = (distance + slip) * CONTRACT + fee_per_lot
    net_reward_per_lot = (reward - slip) * CONTRACT - fee_per_lot
    ratio = net_reward_per_lot / stop_risk_per_lot
    if ratio < cfg['minimumNetRewardToRisk']:
        return None, 'net_reward_risk'
    lots = fx.risk_lots(distance, slip, fee_per_lot, plan['execution']['riskBudgetUsdPerTrade'])
    margin = lots * CONTRACT * entry / plan['execution']['referenceLeverage']
    if lots < plan['execution']['lotStep'] or margin > balance * plan['execution']['maximumMarginFraction']:
        return None, 'margin_or_lot'
    return dict(side=side, entry=entry, stop=stop, target=target, lots=lots, netRewardRisk=ratio, stopPips=distance / PIP, plannedStopRiskUsd=lots * stop_risk_per_lot, commission=lots * fee_per_lot, marginUsd=margin), None


def position_fill(pos, bid, ask, slip, elapsed, minute, plan):
    """Opening barriers precede timeout; later extremes never affect a time exit."""
    side = pos['side']
    quote = bid if side == 1 else ask
    op, high, low, close = quote
    if side * (op - pos['stop']) <= 0:
        return op - side * slip, 'stop_gap', False, op - side * slip, op - side * slip
    if side * (op - pos['target']) >= 0:
        return pos['target'], 'target_gap_capped', False, pos['target'], pos['target']
    timed = elapsed >= plan['execution']['maximumHoldMinutes'] or minute >= plan['execution']['forceFlatUtcMinute']
    if timed:
        fill = op - side * slip
        return fill, 'session_close' if minute >= plan['execution']['forceFlatUtcMinute'] else 'time_close', False, fill, fill
    fill, reason, ambiguous = fx.exit_fill(side, pos['entry'], pos['stop'], pos['target'], op, high, low, slip)
    adverse = (low if side == 1 else high) - side * slip
    favorable = min(high, pos['target']) if side == 1 else max(low, pos['target'])
    if reason == 'stop':
        adverse = fill
    return fill, reason, ambiguous, adverse, favorable


def simulate(day_frames, signals, plan, cost, start, end):
    symbols = sorted(day_frames)
    common = set.intersection(*(set(day_frames[s]) for s in symbols))
    days = sorted(d for d in common if start <= str(d) < end)
    account, rules = plan['accountReplay'], plan['execution']
    balance = peak = account['initialEquityUsd']
    max_dd = 0.
    first_breach = first_target = None
    daily, trades = [], []
    rejects = {s: {} for s in symbols}
    lookup = {s: {t.value: r.to_dict() for t, r in signals[s].iterrows()} for s in symbols}
    slip = cost['slippagePips'] * PIP
    for day in days:
        start_balance = balance
        low_day = balance
        entries = 0
        margin_before = sum(rejects[s].get('margin_or_lot', 0) for s in symbols)
        pos = None
        frames = {s: day_frames[s][day] for s in symbols}
        times = frames[symbols[0]].index.as_unit('ns').asi8
        arrays = {s: frames[s][['bid_open', 'bid_high', 'bid_low', 'bid_close', 'ask_open', 'ask_high', 'ask_low', 'ask_close']].to_numpy() for s in symbols}
        for i, stamp in enumerate(times):
            minute = frames[symbols[0]].index[i].hour * 60 + frames[symbols[0]].index[i].minute
            # Existing positions are handled first and cannot re-enter this minute.
            was_open = pos is not None
            if not was_open and minute < rules['forceFlatUtcMinute'] and entries < rules['maxEntriesPerUtcDayPortfolio'] and balance - start_balance > -rules['internalDailyLossStopUsd']:
                candidates = []
                for symbol in symbols:
                    signal = lookup[symbol].get(stamp)
                    if signal is None:
                        continue
                    bid, ask, spread = execution_quote(arrays[symbol][i], symbol, cost)
                    candidate, reason = prepare_entry(signal, bid, ask, spread, cost, plan, balance)
                    if candidate is None:
                        rejects[symbol][reason] = rejects[symbol].get(reason, 0) + 1
                    else:
                        candidate.update(symbol=symbol, signal=signal, opened=int(stamp), before=balance)
                        candidates.append(candidate)
                if candidates:
                    candidates.sort(key=lambda c: (-c['netRewardRisk'], c['symbol']))
                    pos = candidates[0]
                    balance -= pos['commission'] / 2
                    entries += 1
            if pos is not None:
                bid, ask, _ = execution_quote(arrays[pos['symbol']][i], pos['symbol'], cost)
                elapsed = (stamp - pos['opened']) / 60e9
                fill, reason, ambiguous, adverse, favorable = position_fill(pos, bid, ask, slip, elapsed, minute, plan)
                multiplier = pos['side'] * pos['lots'] * CONTRACT
                low_equity = balance + multiplier * (adverse - pos['entry']) - pos['commission'] / 2
                high_equity = balance + multiplier * (favorable - pos['entry']) - pos['commission'] / 2
                peak = max(peak, high_equity)
                max_dd = max(max_dd, peak - low_equity)
                low_day = min(low_day, low_equity)
                if first_breach is None and (low_equity <= account['staticLossFloorUsd'] or start_balance - low_equity >= account['dailyLossAllowanceUsd']):
                    first_breach = str(pd.Timestamp(stamp, tz='UTC'))
                if fill is not None:
                    balance += multiplier * (fill - pos['entry']) - pos['commission'] / 2
                    pnl = balance - pos['before']
                    trades.append(dict(symbol=pos['symbol'], entryTime=str(pd.Timestamp(pos['opened'], tz='UTC')), exitTime=str(pd.Timestamp(stamp, tz='UTC')), utcDay=str(day), side='long' if pos['side'] == 1 else 'short', entry=pos['entry'], exit=fill, stop=pos['stop'], target=pos['target'], lots=pos['lots'], stopPips=pos['stopPips'], netRewardRisk=pos['netRewardRisk'], plannedStopRiskUsd=pos['plannedStopRiskUsd'], commissionUsd=pos['commission'], pnlUsd=pnl, budgetR=pnl / rules['riskBudgetUsdPerTrade'], heldMinutes=float(elapsed), exitReason=reason, ambiguousStopAndTarget=ambiguous))
                    peak = max(peak, balance)
                    low_day = min(low_day, balance)
                    if first_target is None and balance >= account['phaseOneTargetEquityUsd']:
                        first_target = str(pd.Timestamp(stamp, tz='UTC'))
                    pos = None
        if pos is not None:
            raise AssertionError('Position survived mandatory session close')
        daily.append(dict(date=str(day), pnlUsd=balance - start_balance, endingEquityUsd=balance, worstEquityUsd=low_day, dailyLossFromOpeningEquityUsd=max(0., start_balance - low_day), entries=entries, marginSkips=sum(rejects[s].get('margin_or_lot', 0) for s in symbols) - margin_before))
    replay = dict(maxIntradayEquityDrawdownUsd=max_dd, firstRuleBreach=first_breach, firstTargetAtClosedEquity=first_target, targetBeforeBreach=bool(first_target and (first_breach is None or first_target < first_breach)))
    metrics = fx.metrics(trades, daily, replay)
    metrics['marginSkips'] = sum(rejects[s].get('margin_or_lot', 0) for s in symbols)
    win_sum = sum(t['pnlUsd'] for t in trades if t['pnlUsd'] > 0)
    unknown_quick = sum(t['pnlUsd'] for t in trades if t['pnlUsd'] > 0 and t['heldMinutes'] == 0)
    metrics['potentialFirstMinuteWinningProfitSharePct'] = 100 * unknown_quick / win_sum if win_sum else 0.
    day_set = set(days)
    raw_count = sum(sum(t.date() in day_set for t in signals[s].index) for s in symbols)
    evaluated = len(trades) + sum(sum(reasons.values()) for reasons in rejects.values())
    funnel = dict(signalsInEligibleSessions=raw_count, signalsEvaluatedWhileFlat=evaluated, entries=len(trades), skippedWhileOpenOrDailyLimit=raw_count - evaluated, rejectionCounts=rejects)
    return dict(metrics=metrics, daily=daily, trades=trades, rejectionCounts=rejects, signalFunnel=funnel, eligibleSessionDays=len(days))


def decide(results, plan):
    gate = plan['decisionGate']
    runs = {(r['name'], r['cost']): r for r in results if r['split'] == 'confirmation'}
    checks = []
    def record(name, passed, observed):
        checks.append(dict(check=name, passed=bool(passed), observed=observed))
    for cost in ['base', 'stress']:
        portfolio = runs[('AUDUSD+NZDUSD', cost)]['metrics']
        record(cost + ': portfolio trade count', portfolio['trades'] >= gate['minimumPortfolioConfirmationTrades'], portfolio['trades'])
        record(cost + ': portfolio net positive', portfolio['netUsd'] > 0, portfolio['netUsd'])
        low_ci = portfolio['bootstrapMeanWeeklyPnl95PctUsd'][0]
        record(cost + ': weekly block confidence lower bound positive', low_ci is not None and low_ci > 0, portfolio['bootstrapMeanWeeklyPnl95PctUsd'])
        record(cost + ': intraday drawdown within $250', portfolio['maxIntradayEquityDrawdownUsd'] <= gate['maximumPortfolioIntradayDrawdownUsd'], portfolio['maxIntradayEquityDrawdownUsd'])
        record(cost + ': no challenge loss breach', portfolio['firstRuleBreach'] is None, portfolio['firstRuleBreach'])
        for year in ['2025', '2026']:
            pnl = portfolio['calendarYearNetUsd'].get(year, 0.)
            record(cost + ': positive confirmation ' + year, pnl > 0, pnl)
        for symbol in plan['symbols']:
            m = runs[(symbol, cost)]['metrics']
            record(cost + ': ' + symbol + ' trade count', m['trades'] >= gate['minimumEachPairConfirmationTrades'], m['trades'])
            record(cost + ': ' + symbol + ' net positive', m['netUsd'] > 0, m['netUsd'])
    pf = runs[('AUDUSD+NZDUSD', 'base')]['metrics']['profitFactor']
    record('base: portfolio profit factor at least 1.10', pf is not None and pf >= gate['minimumBasePortfolioProfitFactor'], pf)
    passed = all(c['passed'] for c in checks)
    return dict(status='eligible_for_broker_demo_validation_only' if passed else 'not_eligible_for_broker_demo_promotion', checks=checks, failedChecks=[c['check'] for c in checks if not c['passed']], executionEnabled=False, note='One frozen version, with no search over parameters. Do not interpret failure as a test of every range-reversion strategy. Do not retune against this now-viewed confirmation period.')


def audit(results, quotes, plan):
    audited = 0
    for run in results:
        cost = plan['execution']['costs'][run['cost']]
        per_day = {}
        previous_exit = None
        pnl_sum = 0.
        for t in run['trades']:
            audited += 1
            side = 1 if t['side'] == 'long' else -1
            pnl = side * (t['exit'] - t['entry']) * t['lots'] * CONTRACT - t['commissionUsd']
            assert abs(pnl - t['pnlUsd']) < 1e-7
            expected_risk = ((t['entry'] - t['stop']) * side * CONTRACT + cost['slippagePips'] * 10 + cost['roundTripCommissionPerLotUsd']) * t['lots']
            assert expected_risk <= plan['execution']['riskBudgetUsdPerTrade'] + 1e-7
            assert abs(expected_risk - t['plannedStopRiskUsd']) < 1e-7
            assert t['netRewardRisk'] >= 1
            assert math.isclose(t['lots'] * 100, round(t['lots'] * 100), abs_tol=1e-8)
            opened = pd.Timestamp(t['entryTime'])
            closed = pd.Timestamp(t['exitTime'])
            assert previous_exit is None or opened > previous_exit
            assert closed.date() == opened.date()
            assert opened.minute + opened.hour * 60 >= 30 and opened.minute + opened.hour * 60 < 300
            assert closed.hour * 60 + closed.minute <= 360
            assert t['heldMinutes'] <= 60
            previous_exit = closed
            raw = quotes[t['symbol']].loc[opened]
            bid = float(raw.bid_open)
            ask = float(raw.ask_open)
            spread = max((ask - bid) * cost['observedSpreadMultiplier'], cost['spreadFloorPips'][t['symbol']] * PIP)
            widen = (spread - (ask - bid)) / 2
            expected_entry = ask + widen + cost['slippagePips'] * PIP if side == 1 else bid - widen - cost['slippagePips'] * PIP
            assert abs(expected_entry - t['entry']) < 1e-10
            per_day[t['utcDay']] = per_day.get(t['utcDay'], 0) + 1
            assert per_day[t['utcDay']] <= 2
            pnl_sum += pnl
        assert abs(pnl_sum - run['metrics']['netUsd']) < 1e-6
        assert abs(pnl_sum - sum(d['pnlUsd'] for d in run['daily'])) < 1e-6
    return dict(passed=True, simulatedFillsAudited=audited, checks=['Independent price/volume/commission cash reconciliation', 'Entries reconcile to reference bid/ask and declared costs', 'Planned stop risk <= $15, volume rounded down to 0.01 lot', 'No overlap across portfolio symbols; at most two entries per UTC day', 'Session and 60-minute holding limits; no overnight positions', 'Comparison totals reconcile to trades and daily cash'])


def write_report(results, plan, decision, quality, audit_result):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fig, axes = plt.subplots(1, 3, figsize=(15, 4.8), sharey=True)
    for ax, name in zip(axes, ['AUDUSD', 'NZDUSD', 'AUDUSD+NZDUSD']):
        for cost, color in [('base', '#087c60'), ('stress', '#ad452d')]:
            run = next(r for r in results if r['name'] == name and r['cost'] == cost and r['split'] == 'confirmation')
            daily = pd.DataFrame(run['daily'])
            if len(daily):
                ax.plot(pd.to_datetime(daily.date), daily.pnlUsd.cumsum(), color=color, label=cost)
        ax.axhline(0, color='black', linewidth=.8)
        ax.axhline(-541.81, color='#a7203c', linestyle=':', linewidth=.8, label='challenge floor')
        ax.set_title(name + '\nadditional-pair historical confirmation')
        ax.tick_params(axis='x', rotation=30)
        ax.grid(alpha=.25)
    axes[0].set_ylabel('Simulated cumulative net P&L, USD | $15 planned risk')
    axes[-1].legend(fontsize=8)
    fig.suptitle('Fixed range mean reversion | July 2025 to November 2026 | costs included')
    fig.tight_layout()
    fig.savefig(OUT / 'confirmation-equity.png', dpi=150)
    plt.close(fig)
    rows = []
    for r in results:
        m = r['metrics']
        rows.append(dict(name=r['name'], split=r['split'], cost=r['cost'], **m))
    pd.DataFrame(rows).to_csv(OUT / 'comparison.csv', index=False)
    def table_rows(selected):
        text = ''
        for r in selected:
            m = r['metrics']
            pf = 'n/a' if m['profitFactor'] is None else f"{m['profitFactor']:.2f}"
            text += f"<tr><td>{r['name']}</td><td>{r['split']}</td><td>{r['cost']}</td><td>{m['trades']}</td><td>{m['winRatePct']:.1f}%</td><td>${m['netUsd']:+.2f}</td><td>{pf}</td><td>${m['maxIntradayEquityDrawdownUsd']:.2f}</td><td>{m['firstRuleBreach'] or 'none'}</td></tr>"
        return text
    headings = '<tr><th>Run</th><th>Period</th><th>Cost</th><th>Trades</th><th>Win rate</th><th>Net</th><th>PF</th><th>Intraday drawdown</th><th>First loss breach</th></tr>'
    body = f"""<!doctype html><html><head><meta charset="utf-8"><title>Range reversion experiment</title><style>body{{font:16px system-ui;max-width:1250px;margin:30px auto;padding:0 20px;color:#17242b}}table{{border-collapse:collapse;width:100%;font-size:14px}}td,th{{padding:8px;border-bottom:1px solid #ccd;text-align:left}}pre{{white-space:pre-wrap;background:#f2f5f7;padding:15px}}img{{width:100%}}.notice{{padding:15px;background:#fff0ca}}</style></head><body><h1>Range mean-reversion experiment</h1><p class="notice">Historical simulation only. No paid challenge connection or orders. Fixed version: {plan['version']}. Decision: <strong>{html.escape(decision['status'])}</strong>.</p><p>Additional-pair confirmation: AUD/USD and NZD/USD, 1 July 2025 through 13 November 2026. The portfolio permits one open position total and two entries per UTC day. Individual-pair runs are diagnostics and cannot be added together to represent that portfolio.</p><img src="confirmation-equity.png" alt="Additional-pair simulated equity curves"><h2>Confirmation results</h2><table>{headings}{table_rows(r for r in results if r['split'] == 'confirmation')}</table><p>Research curves continue after hypothetical challenge breaches, to assess the full hypothesis. An actual challenge would have ended at its first breach. These curves are not achievable account-growth claims. Starting equity $5,941.81, static floor $5,400, target $6,480; figures come from the supplied screenshot, not current account access.</p><h2>Earlier diagnostic periods</h2><p>EUR/USD and GBP/USD had already been viewed in another study and are not new independent confirmation. No parameters were optimized on any of these results.</p><table>{headings}{table_rows(r for r in results if r['split'] != 'confirmation')}</table><h2>Predeclared decision checks</h2><pre>{html.escape(json.dumps(decision, indent=2))}</pre><h2>Fixed strategy</h2><pre>{html.escape(json.dumps(plan['signal'], indent=2))}</pre><h2>Execution assumptions</h2><pre>{html.escape(json.dumps(plan['execution'], indent=2))}</pre><h2>Data coverage</h2><pre>{html.escape(json.dumps(quality, indent=2))}</pre><h2>Independent accounting audit</h2><pre>{html.escape(json.dumps(audit_result, indent=2))}</pre><h2>Limits</h2><ul>""" + ''.join('<li>' + html.escape(x) + '</li>' for x in plan['limitations']) + """<li>Potential first-minute winning profit is reported as a warning for tick-level verification, not as a measured Quick Strike percentage.</li><li>Four-week block bootstrap confidence intervals reflect sample uncertainty, not a probability of future success.</li></ul><p>Sources: <a href="https://www.dukascopy.com/swiss/english/marketwatch/historical/">Dukascopy data</a>, <a href="https://fundednext.com/general-rules/cfds/symbols-and-conditions">FundedNext conditions</a>, <a href="https://fundednext.com/general-rules/cfds/trading-objectives">FundedNext loss objectives</a>.</p><p>Files: <a href="comparison.csv">comparison CSV</a>, <a href="trades.csv">simulated fills</a>, <a href="signals.csv">signals</a>, <a href="frozen-plan.json">frozen rules</a>, <a href="report.json">full report</a>, <a href="audit.json">audit</a>, <a href="data-manifest.json">download provenance</a>.</p><pre>npm run forex:range:data\nnpm run test:forex:range\nnpm run forex:range:report</pre></body></html>"""
    funnels = [dict(run=r['name'], cost=r['cost'], **r['signalFunnel']) for r in results if r['name'] == 'AUDUSD+NZDUSD']
    body = body.replace('<h2>Earlier diagnostic periods</h2>', '<h2>Why entries were scarce</h2><p>The fixed version is too inactive to establish a reliable edge. The counts below distinguish candidate signals from trades that met the execution and risk requirements. Higher-cost zero-trade runs are not evidence of profitability or robustness.</p><pre>' + html.escape(json.dumps(funnels, indent=2)) + '</pre><h2>Earlier diagnostic periods</h2>')
    (OUT / 'report.html').write_text(body, encoding='utf-8')


def main():
    frozen = json.loads((OUT / 'frozen-plan.json').read_text())
    assert hashlib.sha256(PLAN_PATH.read_bytes()).hexdigest() == frozen['planSha256'], 'Rules changed after freezing'
    plan = frozen['plan']
    manifest = json.loads((OUT / 'data-manifest.json').read_text())
    assert manifest['downloadErrors'] == 0, 'Unresolved download errors'
    quotes, frames, signals, quality, signal_rows = {}, {}, {}, [], []
    for symbol in plan['diagnosticSymbols'] + plan['symbols']:
        parent = ROOT / 'data/forex-research' if symbol in plan['diagnosticSymbols'] else OUT
        df = pd.read_pickle(parent / 'cache' / f'{symbol}-m1.pkl')
        quotes[symbol] = df
        frames[symbol], excluded = day_sessions(df)
        signals[symbol] = make_signals(df, plan)
        quality.append(dict(symbol=symbol, minuteRecords=len(df), first=str(df.index[0]), last=str(df.index[-1]), validSessionDays=len(frames[symbol]), excludedSessions=excluded, joinedDataSha256=hashlib.sha256((parent / 'cache' / f'{symbol}-m1.pkl').read_bytes()).hexdigest()))
        for t, row in signals[symbol].iterrows():
            signal_rows.append(dict(symbol=symbol, time=str(t), **row.to_dict()))
    pd.DataFrame(signal_rows).to_csv(OUT / 'signals.csv', index=False)
    results = []
    runs = [(s, 'development', '2024-01-02', '2025-01-01', [s]) for s in plan['diagnosticSymbols']]
    runs += [(s, 'validation', '2025-01-01', '2025-07-01', [s]) for s in plan['diagnosticSymbols']]
    runs += [(s, 'confirmation', '2025-07-01', '2026-11-14', [s]) for s in plan['symbols']]
    runs += [('AUDUSD+NZDUSD', 'confirmation', '2025-07-01', '2026-11-14', plan['symbols'])]
    for name, split, start, end, symbols in runs:
        for cost_name, cost in plan['execution']['costs'].items():
            result = simulate({s: frames[s] for s in symbols}, {s: signals[s] for s in symbols}, plan, cost, start, end)
            result.update(name=name, split=split, cost=cost_name)
            results.append(result)
            m = result['metrics']
            print(json.dumps(dict(name=name, split=split, cost=cost_name, trades=m['trades'], net=round(m['netUsd'], 2), pf=m['profitFactor'])), flush=True)
    decision = decide(results, plan)
    audit_result = audit(results, quotes, plan)
    flat = [dict(run=r['name'], split=r['split'], cost=r['cost'], **t) for r in results for t in r['trades']]
    pd.DataFrame(flat).to_csv(OUT / 'trades.csv', index=False)
    report = dict(version=plan['version'], generatedAt=dt.datetime.now(dt.timezone.utc).isoformat(), executionEnabled=False, implementationSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), executionDependencySha256=hashlib.sha256((ROOT / 'scripts/forex-backtest.py').read_bytes()).hexdigest(), planSha256=frozen['planSha256'], sourceManifestSha256=hashlib.sha256((OUT / 'data-manifest.json').read_bytes()).hexdigest(), results=results, decision=decision, quality=quality, audit=audit_result)
    (OUT / 'report.json').write_text(json.dumps(report, indent=2, allow_nan=False))
    (OUT / 'decision.json').write_text(json.dumps(decision, indent=2, allow_nan=False))
    (OUT / 'audit.json').write_text(json.dumps(audit_result, indent=2))
    write_report(results, plan, decision, quality, audit_result)
    print(json.dumps(dict(decision=decision['status'], failedChecks=decision['failedChecks'], audit=audit_result)), flush=True)


if __name__ == '__main__':
    main()

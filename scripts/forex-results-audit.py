"""Independently reconcile saved simulated fills against cash and source quotes."""
import hashlib
import json
from pathlib import Path
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/forex-research'
plan = json.loads((OUT / 'frozen-plan.json').read_text())['plan']
trades = pd.read_csv(OUT / 'trades.csv')
comparison = pd.read_csv(OUT / 'comparison.csv')
side = trades.side.map({'long': 1, 'short': -1})
independent_pnl = side * (trades.exit - trades.entry) * trades.lots * 100000 - trades.commissionUsd
assert np.allclose(independent_pnl, trades.pnlUsd, atol=1e-7, rtol=0)
assert (trades.groupby(['symbol', 'strategy', 'split', 'cost', 'londonDay']).size() <= 2).all()
assert (trades.lots >= .01).all()
assert np.allclose(trades.lots * 100, np.round(trades.lots * 100), atol=1e-9)
assert (trades.heldMinutes >= 0).all()
quotes = {symbol: pd.read_pickle(OUT / 'cache' / f'{symbol}-m1.pkl') for symbol in plan['symbols']}
for cost, group in trades.groupby('cost'):
    settings = plan['execution'][cost]
    planned_risk = (group.entry - group.stop).abs() * group.lots * 100000 + group.lots * (settings['commissionUsdPerLotRoundTrip'] + settings['adverseSlippagePipsPerFill'] * 10)
    assert (planned_risk <= 15 + 1e-7).all()
    assert np.allclose(group.commissionUsd, group.lots * settings['commissionUsdPerLotRoundTrip'])
    for symbol, fills in group.groupby('symbol'):
        times = pd.to_datetime(fills.entryTime, utc=True)
        raw = quotes[symbol].loc[times]
        bid, ask = raw.bid_open.to_numpy(), raw.ask_open.to_numpy()
        spread = ask - bid
        widened_spread = np.maximum(spread * settings['observedSpreadMultiplier'], settings['minimumSpreadPips'] * .0001)
        widen = np.maximum(0, widened_spread - spread) / 2
        slip = settings['adverseSlippagePipsPerFill'] * .0001
        expected_entry = np.where(fills.side.to_numpy() == 'long', ask + widen + slip, bid - widen - slip)
        assert np.allclose(expected_entry, fills.entry.to_numpy(), atol=1e-10, rtol=0)
for _, row in comparison.iterrows():
    subset = trades[(trades.symbol == row.symbol) & (trades.strategy == row.strategy) & (trades.split == row.split) & (trades.cost == row.cost)]
    assert len(subset) == row.trades
    assert abs(subset.pnlUsd.sum() - row.netUsd) < 1e-6
report = json.loads((OUT / 'report.json').read_text())
quality = [dict(symbol=q['symbol'], validLondonSessions=q['validLondonSessions'], excludedSessionCount=len(q['excludedSessions']), weekdayDatesWithNoSessionRows=q['weekdayDatesWithNoSessionRows']) for q in report['sessionQuality']]
evidence = dict(passed=True, auditedSimulatedFills=len(trades), auditedComparisonRows=len(comparison), checks=['Every fill cash P&L reconciles independently from entry, exit, side, lot size and commission', 'Every entry equals the cached reference bid/ask plus the declared spread widening and adverse slippage', 'Maximum two entries per strategy/pair/day; volume step 0.01', 'Planned stop risk including costs does not exceed $15 (gap losses remain possible)', 'Every comparison total reconciles to the saved simulated fill CSV'], sessionCoverage=quality, reportSha256=hashlib.sha256((OUT / 'report.json').read_bytes()).hexdigest())
base = comparison[(comparison.split == 'holdout') & (comparison.cost == 'base')]
verdict = dict(status='reject_all_first_screen_candidates_for_challenge_deployment', heldOutPositiveBaseCases=int((base.netUsd > 0).sum()), heldOutCases=len(base), baseCasesCrossingStaticOrDailyLimit=int(base.firstRuleBreach.notna().sum()), baseCasesReachingTarget=int(base.firstTargetAtClosedEquity.notna().sum()), important='These are three fixed intraday candidates, not a test of all forex strategies or a faithful replication of proprietary commercial bots or long-horizon institutional trend following. All cost assumptions still require broker verification.', nextEvidence='Investigate a distinct strategy family with documented rules and independently reserved data. Do not retune these rules against the now-seen holdout or deploy the least-bad loser.', ordersPlaced=False)
(OUT / 'verdict.json').write_text(json.dumps(verdict, indent=2))
page = (OUT / 'report.html').read_text(encoding='utf-8')
if 'id="verdict"' not in page:
    page = page.replace('<h1>Forex research: first historical screen</h1>', '<h1>Forex research: first historical screen</h1><p id="verdict"><strong>Verdict: none of the three fixed intraday candidates merits challenge deployment.</strong> All six normal-cost strategy/pair combinations lost in the historical holdout, five crossed the challenge loss floor, and none reached the target. Higher-cost runs also lost. This conclusion applies to these rules and assumptions, not to every forex strategy.</p>')
    page = page.replace('</body>', '<p><a href="audit.json">Independent fill audit</a> · <a href="verdict.json">Decision record</a></p></body>')
    (OUT / 'report.html').write_text(page, encoding='utf-8')
(OUT / 'audit.json').write_text(json.dumps(evidence, indent=2))
print(json.dumps(evidence, indent=2))

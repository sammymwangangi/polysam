import importlib.util
import json
from pathlib import Path
import unittest
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('range_reversion', ROOT / 'scripts/forex-range-reversion.py')
rr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rr)
PLAN = json.loads((ROOT / 'scripts/forex-range-plan.json').read_text())
COST = PLAN['execution']['costs']['base']


def candles():
    index = pd.date_range('2025-07-01T20:00:00Z', periods=720, freq='min')
    # Oscillating active range followed by an excursion and return.
    block = np.arange(720) // 5
    price = 1.1 + np.where(block % 2 == 0, .0004, -.0004)
    price[(index >= pd.Timestamp('2025-07-02T00:20:00Z')) & (index < pd.Timestamp('2025-07-02T00:25:00Z'))] = 1.0984
    price[(index >= pd.Timestamp('2025-07-02T00:25:00Z')) & (index < pd.Timestamp('2025-07-02T00:30:00Z'))] = 1.0993
    df = pd.DataFrame(index=index)
    for side, offset in [('bid', -.00004), ('ask', .00004)]:
        for field, extra in [('open', 0), ('close', 0), ('low', -.00003), ('high', .00003)]:
            df[side + '_' + field] = price + offset + extra
        df[side + '_volume'] = 10.
    return df


def stable_session():
    df = pd.DataFrame(index=pd.date_range('2025-07-02', periods=361, freq='min', tz='UTC'))
    for side, offset in [('bid', -.00004), ('ask', .00004)]:
        for field in ['open', 'close', 'low', 'high']:
            df[side + '_' + field] = 1.1 + offset
        df[side + '_volume'] = 10.
    return df


class RangeTests(unittest.TestCase):
    def test_reentry_signal_uses_previous_window_and_stop_extremes(self):
        df = candles()
        signals = rr.make_signals(df, PLAN)
        t = pd.Timestamp('2025-07-02T00:30:00Z')
        self.assertIn(t, signals.index)
        r = signals.loc[t]
        self.assertEqual(r.side, 1)
        bars = rr.fx.aggregate(df, 5)
        past = bars[bars.index < t].tail(24)
        self.assertAlmostEqual(r.target, past.close.mean())
        self.assertLess(r.stop, bars.loc[t, 'low'])
        self.assertLess(r.previousClose, r.lower)
        self.assertGreater(r.confirmationClose, r.lower)

    def test_future_prices_cannot_change_prior_signals(self):
        df = candles()
        a = rr.make_signals(df, PLAN)
        cutoff = pd.Timestamp('2025-07-02T01:00:00Z')
        changed = df.copy()
        for col in changed:
            if not col.endswith('volume'):
                changed.loc[changed.index >= cutoff, col] *= 1.4
        b = rr.make_signals(changed, PLAN)
        self.assertGreater(len(a[a.index <= cutoff]), 0)
        pd.testing.assert_frame_equal(a[a.index <= cutoff], b[b.index <= cutoff])

    def test_missing_history_cannot_form_a_contiguous_range(self):
        df = candles().drop(pd.Timestamp('2025-07-01T23:00:00Z'))
        self.assertNotIn(pd.Timestamp('2025-07-02T00:30:00Z'), rr.make_signals(df, PLAN).index)

    def test_inactive_history_is_rejected(self):
        df = candles()
        mask = (df.index >= pd.Timestamp('2025-07-01T23:00:00Z')) & (df.index < pd.Timestamp('2025-07-01T23:05:00Z'))
        df.loc[mask, ['bid_volume', 'ask_volume']] = 0
        self.assertNotIn(pd.Timestamp('2025-07-02T00:30:00Z'), rr.make_signals(df, PLAN).index)

    def test_costs_can_disqualify_apparent_reward(self):
        bid, ask, spread = rr.execution_quote([1.1] * 4 + [1.10008] * 4, 'AUDUSD', COST)
        signal = dict(side=1, stop=1.0991, target=1.1012)
        candidate, reason = rr.prepare_entry(signal, bid, ask, spread, COST, PLAN, 5941.81)
        self.assertIsNone(candidate)
        self.assertEqual(reason, 'net_reward_risk')

    def test_spread_and_risk_caps(self):
        bid, ask, spread = rr.execution_quote([1.1] * 4 + [1.10008] * 4, 'AUDUSD', COST)
        p, _ = rr.prepare_entry(dict(side=1, stop=1.0991, target=1.1025), bid, ask, spread, COST, PLAN, 5941.81)
        self.assertIsNotNone(p)
        self.assertLessEqual(p['plannedStopRiskUsd'], 15)
        p, reason = rr.prepare_entry(dict(side=1, stop=1.0991, target=1.1025), bid, ask, .0005, COST, PLAN, 5941.81)
        self.assertEqual(reason, 'spread_fraction')

    def test_timeout_does_not_use_later_extremes(self):
        pos = dict(side=1, entry=1.1, stop=1.099, target=1.102)
        fill, reason, _, _, _ = rr.position_fill(pos, np.array([1.1005, 1.105, 1.095, 1.1]), np.array([1.1006, 1.106, 1.096, 1.1]), .00002, 60, 180, PLAN)
        self.assertEqual(reason, 'time_close')
        self.assertAlmostEqual(fill, 1.10048)

    def test_opening_target_precedes_timeout(self):
        pos = dict(side=1, entry=1.1, stop=1.099, target=1.102)
        fill, reason, _, _, _ = rr.position_fill(pos, np.array([1.103] * 4), np.array([1.1031] * 4), .00002, 60, 180, PLAN)
        self.assertEqual(reason, 'target_gap_capped')
        self.assertEqual(fill, 1.102)

    def test_portfolio_tie_and_cash_reconcile(self):
        df = stable_session()
        for side, offset in [('bid', -.00004), ('ask', .00004)]:
            for field in ['open', 'high', 'low', 'close']:
                df.loc[df.index >= pd.Timestamp('2025-07-02T01:01:00Z'), side + '_' + field] = 1.103 + offset
        frames, _ = rr.day_sessions(df)
        signals = pd.DataFrame(dict(side=[1], stop=[1.0991], target=[1.1025]), index=pd.to_datetime(['2025-07-02T01:00:00Z']))
        result = rr.simulate({'AUDUSD': frames, 'NZDUSD': frames}, {'AUDUSD': signals, 'NZDUSD': signals}, PLAN, COST, '2025-07-01', '2025-07-03')
        self.assertEqual(len(result['trades']), 1)
        t = result['trades'][0]
        self.assertEqual(t['symbol'], 'AUDUSD')
        pnl = (t['exit'] - t['entry']) * t['lots'] * 100000 - t['commissionUsd']
        self.assertAlmostEqual(t['pnlUsd'], pnl)
        self.assertAlmostEqual(result['daily'][0]['endingEquityUsd'], 5941.81 + pnl)

    def test_missing_session_minute_is_disclosed(self):
        df = stable_session().drop(pd.Timestamp('2025-07-02T02:00:00Z'))
        frames, exclusions = rr.day_sessions(df)
        self.assertFalse(frames)
        self.assertEqual(len(exclusions), 1)


if __name__ == '__main__':
    unittest.main()

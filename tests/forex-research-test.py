"""Financial/execution regression cases, entirely synthetic and offline."""
import importlib.util
from pathlib import Path
import unittest

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('forex_backtest', ROOT / 'scripts/forex-backtest.py')
fx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fx)


def fixture(start='2025-03-12', periods=1440):
    index = pd.date_range(start, periods=periods, freq='min', tz='UTC')
    price = 1.10 + np.sin(np.arange(len(index)) / 45) * .0065 + np.arange(len(index)) * .0000008
    frame = pd.DataFrame(index=index)
    for side, spread in [('bid', -.00004), ('ask', .00004)]:
        frame[side + '_open'] = price + spread
        frame[side + '_close'] = price + spread + .00002
        frame[side + '_high'] = price + spread + .00007
        frame[side + '_low'] = price + spread - .00005
        frame[side + '_volume'] = 10.
    return frame


class ExecutionTests(unittest.TestCase):
    def test_stop_gap_realizes_more_than_planned_loss_long_and_short(self):
        self.assertAlmostEqual(fx.exit_fill(1, 1.1, 1.099, 1.102, 1.095, 1.096, 1.094, .00002)[0], 1.09498)
        self.assertAlmostEqual(fx.exit_fill(-1, 1.1, 1.101, 1.098, 1.105, 1.106, 1.104, .00002)[0], 1.10502)

    def test_same_minute_stop_and_target_uses_stop(self):
        fill, reason, ambiguous = fx.exit_fill(1, 1.1, 1.099, 1.102, 1.1, 1.103, 1.098, .00002)
        self.assertAlmostEqual(fill, 1.09898)
        self.assertEqual(reason, 'stop')
        self.assertTrue(ambiguous)

    def test_target_gap_has_no_optimistic_price_improvement(self):
        fill, reason, _ = fx.exit_fill(1, 1.1, 1.099, 1.102, 1.105, 1.106, 1.104, .00002)
        self.assertEqual(fill, 1.102)
        self.assertEqual(reason, 'target_gap_capped')

    def test_lot_rounding_includes_commission_and_exit_slippage(self):
        lots = fx.risk_lots(.001, .00002, 10)
        self.assertAlmostEqual(lots, .13)
        self.assertLessEqual(lots * (.001 * 100000 + .00002 * 100000 + 10), 15)
        self.assertGreater((lots + .01) * (.001 * 100000 + .00002 * 100000 + 10), 15)

    def test_future_prices_do_not_change_past_signals(self):
        before = fixture(start='2025-03-10', periods=4320)
        after = before.copy()
        future = after.index >= pd.Timestamp('2025-03-12T12:00:00Z')
        for col in after.columns:
            if not col.endswith('volume'):
                after.loc[future, col] *= 1.15
        cutoff = pd.Timestamp('2025-03-12T12:00:00Z')
        for strategy in ['momentum_proxy', 'london_orb', 'trend_breakout']:
            a = fx.make_signals(before, strategy)
            b = fx.make_signals(after, strategy)
            self.assertGreater(len(a[a.index <= cutoff]), 0, f'{strategy} causality check must include signals')
            pd.testing.assert_frame_equal(a[a.index <= cutoff], b[b.index <= cutoff])

    def test_complete_session_and_cash_reconcile_on_target(self):
        frame = fixture()
        # Stable market until entry, then move through target without touching stop.
        for side, spread in [('bid', -.00004), ('ask', .00004)]:
            for field in ['open', 'high', 'low', 'close']:
                frame[side + '_' + field] = 1.1 + spread
            future = frame.index >= pd.Timestamp('2025-03-12T09:01:00Z')
            for field in ['open', 'high', 'low', 'close']:
                frame.loc[future, side + '_' + field] = 1.103 + spread
        signal = pd.DataFrame({'side': [1], 'distance': [.001], 'stop_level': [np.nan]}, index=pd.to_datetime(['2025-03-12T09:00:00Z']))
        frames, missing = fx.sessions(frame)
        self.assertFalse(missing)
        costs = dict(adverseSlippagePipsPerFill=.2, commissionUsdPerLotRoundTrip=10, observedSpreadMultiplier=1, minimumSpreadPips=.8)
        account = dict(initialEquityUsd=5941.81, staticLossFloorUsd=5400, dailyLossAllowanceUsd=300, phaseOneTargetEquityUsd=6480)
        trades, daily, replay = fx.simulate(frames, signal, 'london_orb', costs, account)
        self.assertEqual(len(trades), 1)
        self.assertEqual(trades[0]['exitReason'], 'target_gap_capped')
        self.assertAlmostEqual(trades[0]['pnlUsd'], .13 * (200 - 10))
        self.assertAlmostEqual(daily[0]['endingEquityUsd'] - 5941.81, trades[0]['pnlUsd'])
        self.assertEqual(trades[0]['entryTime'], '2025-03-12 09:00:00+00:00')

    def test_missing_minute_excludes_session_without_filling_prices(self):
        frame = fixture().drop(pd.Timestamp('2025-03-12T09:00:00Z'))
        frames, missing = fx.sessions(frame)
        self.assertFalse(frames)
        self.assertEqual(len(missing), 1)

    def test_london_time_changes_with_dst(self):
        for day, utc_hour in [('2025-03-28', 8), ('2025-03-31', 7)]:
            frame = fixture()
            frame.index = pd.date_range(day, periods=1440, freq='min', tz='UTC')
            frames, _ = fx.sessions(frame)
            self.assertEqual(frames[0][1].index[0].hour, utc_hour)


if __name__ == '__main__':
    unittest.main()

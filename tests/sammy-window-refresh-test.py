import datetime as dt
import importlib.util
from pathlib import Path
import unittest

ROOT=Path(__file__).resolve().parents[1]


def load(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/'scripts'/file);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m


m=load('window_refresh','sammy-window-refresh.py');preset=load('window_preset','sammy-window-proposal-settings.py')


def trade(stamp,pnl=1,hold=.1):
    t=m.time(stamp).astimezone(m.EAT)
    return dict(opened=t,day=t.date().isoformat(),minute=t.hour*60+t.minute,pnl=pnl,unit=pnl/10,holdUnit=hold)


class WindowTest(unittest.TestCase):
    def test_boundaries_and_eat_date(self):
        rows=[trade('2026-11-01T10:25:00Z'),trade('2026-11-01T10:59:59Z'),trade('2026-11-01T11:00:00Z')]
        self.assertEqual(len(m.subset(rows,805,840)),2)
        self.assertEqual(m.normalize([dict(status='CLOSED',openedAt='2026-10-31T21:05:00Z',realizedPnlUsd=1,stakeUsd=10,shares=11,side='Up',officialOutcome='Up',market='m')],'paper')[0]['day'],'2026-11-01')

    def test_actual_loss_retained_when_hold_would_win(self):
        s=m.stats([trade('2026-11-04T10:35:00Z',-1,.1)])
        self.assertEqual(s['losses'],1);self.assertEqual(s['holdLosses'],0);self.assertLess(s['fixedStakeUnits'],0)

    def test_profit_from_early_exit_is_not_settlement_win(self):
        s=m.stats([trade('2026-11-04T10:35:00Z',1,-1)])
        self.assertEqual(s['wins'],1);self.assertEqual(s['holdLosses'],1)

    def test_different_stakes_do_not_change_normalized_return(self):
        source=[dict(status='CLOSED',openedAt='2026-11-04T10:35:00Z',realizedPnlUsd=p,stakeUsd=stake,shares=stake*1.1,side='Up',officialOutcome='Up',market='m') for p,stake in [(1,10),(10,100)]]
        s=m.stats(m.normalize(source,'paper'));self.assertAlmostEqual(s['fixedStakeUnits'],.2);self.assertEqual(s['actualUsd'],11)

    def test_small_zero_loss_sample_not_screened_as_established(self):
        s=m.stats([trade('2026-11-04T10:35:00Z')]);policy=dict(minimumPaperTradesSinceNov1=8,minimumDistinctPaperDays=5,minimumPaperTradesEachHalf=2)
        r=m.screen(dict(paper=s,live=m.stats([])),dict(paper=s,live=m.stats([])),policy)
        self.assertFalse(r['passesDescriptiveScreen']);self.assertFalse(r['statisticallyEstablished'])

    def test_historical_loss_disqualifies_recent_clean_range(self):
        rows=[trade(f'2026-11-{n:02}T10:35:00Z') for n in (1,2,3,4,9,10,11,12)];s=m.stats(rows);historical=m.stats(rows+[trade('2026-10-25T10:35:00Z',-10,-1)])
        policy=dict(minimumPaperTradesSinceNov1=8,minimumDistinctPaperDays=5,minimumPaperTradesEachHalf=2)
        r=m.screen(dict(paper=s,live=m.stats([])),dict(paper=historical,live=m.stats([])),policy)
        self.assertFalse(r['passesDescriptiveScreen'])

    def test_wilson_is_not_one_for_a_perfect_small_sample(self):
        s=m.stats([trade('2026-11-04T10:35:00Z')]*23)
        self.assertAlmostEqual(s['wilson95Lower'],.85688338155)

    def test_settings_guard_preserves_risk_and_hold(self):
        report=dict(currentStatus=dict(strategy=dict(liveWindows='12:20-12:50, 22:05-22:30')),currentSettings=dict(liveStakeUsd=25,liveMaxDailyLossUsd=70,livePilotMaxTrades=500,paperStakeUsd=150,holdToSettlement=True,skipDays=[]))
        body=preset.build(report,dict(windowsEat=['12:25-12:40']))
        self.assertTrue(body['holdToSettlement']);self.assertEqual(body['liveStakeUsd'],25)
        with self.assertRaisesRegex(ValueError,'Empty'):preset.build(report,dict(windowsEat=[]))
        with self.assertRaisesRegex(ValueError,'expands'):preset.build(report,dict(windowsEat=['11:00-11:30']))


if __name__=='__main__':unittest.main()

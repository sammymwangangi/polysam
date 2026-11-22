"""Execution, currency, calendar, and equity-risk regression checks."""
import datetime as dt
import importlib.util
import json
from pathlib import Path
import unittest
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('tokyo',ROOT/'scripts/forex-tokyo-replay.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
PLAN=json.loads((ROOT/'scripts/forex-tokyo-plan.json').read_text())
COST=dict(name='test',commissionRoundTripUsdPerLot=5,adverseSlippagePipsPerFill=0,latencyMilliseconds=0)
START=1700000000000


def ticks(values):
    return np.array([(START+sec*1000,bid,ask) for sec,bid,ask in values],dtype=[('time_msc','i8'),('bid','f8'),('ask','f8')])


def stream(end_bid=149.95):
    return ticks([(s,150 if s<1500 else end_bid,150.01 if s<1500 else end_bid+.01) for s in range(0,1502)])


class TokyoTest(unittest.TestCase):
    def test_short_closes_at_ask_and_converts_jpy(self):
        r=m.replay(stream(),START,PLAN,COST)
        self.assertEqual(r['reason'],'clock')
        self.assertAlmostEqual(r['pnlUsd'],(.04*3000/149.96)-.15,places=8)
        self.assertEqual(r['durationSeconds'],1500)

    def test_short_stop_fills_at_gapped_ask_not_stop(self):
        data=stream();data['ask'][10:]=150.31;data['bid'][10:]=150.30
        r=m.replay(data,START,PLAN,COST)
        self.assertEqual(r['reason'],'stop')
        self.assertAlmostEqual(r['pnlUsd'],(-.31*3000/150.30)-.15,places=8)
        self.assertLess(r['pips'],-20)

    def test_spread_wait_uses_first_eligible_quote(self):
        data=stream();data['ask'][:60]=150.03
        # Include the later scheduled exit because entry was delayed.
        data=np.concatenate([data,ticks([(s,149.95,149.96) for s in range(1502,1562)])])
        r=m.replay(data,START,PLAN,COST)
        self.assertEqual(r['entryRawMs'],START+60000)
        self.assertEqual(r['exitRawMs'],START+1560000)

    def test_missing_and_gapped_history_not_silently_flat(self):
        self.assertEqual(m.replay(None,START,PLAN,COST)['status'],'missing_ticks')
        data=stream();data=data[(data['time_msc']<START+100000)|(data['time_msc']>START+200000)]
        self.assertEqual(m.replay(data,START,PLAN,COST)['status'],'quote_gap')

    def test_no_entry_after_ten_minutes(self):
        data=stream();data['ask'][:601]=150.03
        self.assertEqual(m.replay(data,START,PLAN,COST)['status'],'spread_skip')

    def test_latency_and_slippage_reduce_execution_result(self):
        base=m.replay(stream(),START,PLAN,COST)
        stress=m.replay(stream(),START,PLAN,dict(COST,adverseSlippagePipsPerFill=.5,latencyMilliseconds=250))
        self.assertGreater(stress['entryRawMs'],base['entryRawMs'])
        self.assertLess(stress['pnlUsd'],base['pnlUsd'])

    def test_jst_dates_bank_holidays_and_weekend_rollback(self):
        # Jan 5 2025 is Sunday; Jan 3 is a bank holiday: flow rolls to Dec 30.
        self.assertEqual(m.rolled(dt.date(2025,1,5),set()),dt.date(2024,12,30))
        self.assertTrue(m.admitted(dt.date(2026,11,13),set()))
        self.assertFalse(m.admitted(dt.date(2026,11,16),set()))
        # Golden Week 2026 includes substitute holiday May 6.
        h={dt.date(2026,4,29),*(dt.date(2026,5,n) for n in (3,4,5,6))}
        self.assertTrue(m.admitted(dt.date(2026,5,1),h))
        self.assertFalse(m.admitted(dt.date(2026,5,5),h))

    def test_ny_server_mapping(self):
        a,offset=m.raw_start(dt.date(2026,1,5));self.assertEqual((a.hour,a.minute,offset),(2,55,2))
        a,offset=m.raw_start(dt.date(2026,9,10));self.assertEqual((a.hour,a.minute,offset),(3,55,3))

    def test_drawdown_tracks_intratrade_high_then_low(self):
        row=dict(status='trade',date='2026-01-05',pnlUsd=2,commissionUsd=.15,pips=1,markPath=[-.15,100,-20,2])
        r=m.summarize([row],PLAN)
        self.assertAlmostEqual(r['maxTickEquityDrawdownUsd'],120)
        self.assertFalse(r['dailyLossBreached'])


if __name__=='__main__':unittest.main()

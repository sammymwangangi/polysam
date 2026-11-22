import importlib.util
import json
from pathlib import Path
import unittest
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('execution',ROOT/'scripts/forex-tokyo-execution.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
P=json.loads((ROOT/'scripts/forex-tokyo-plan.json').read_text())
C=dict(name='test',commissionRoundTripUsdPerLot=10,adverseSlippagePipsPerFill=.1,latencyMilliseconds=250)
T=1700000000000


def quotes(rows):
    return np.array([(T+ms,b,a) for ms,b,a in rows],dtype=[('time_msc','i8'),('bid','f8'),('ask','f8')])


def continuous():
    return quotes([(s*1000,150 if s<1500 else 149.95,150.01 if s<1500 else 149.96) for s in range(-1,1601)])


class ExecutionTest(unittest.TestCase):
    def test_entry_cannot_use_future_quote(self):
        t=continuous();t['bid'][t['time_msc']==T+1000]=149.90;t['ask'][t['time_msc']==T+1000]=149.91
        r=m.replay(t,T,P,C)
        self.assertEqual(r['entryRawMs'],T+250)
        self.assertEqual(r['entryQuoteRawMs'],T)
        self.assertAlmostEqual(r['entry'],149.999)

    def test_stop_after_completed_clock_exit_cannot_override_it(self):
        t=continuous();i=np.searchsorted(t['time_msc'],T+1501000);t['bid'][i:]=150.39;t['ask'][i:]=150.40
        r=m.replay(t,T,P,C)
        self.assertEqual(r['reason'],'clock');self.assertEqual(r['exitRawMs'],T+1500250)

    def test_delayed_clock_exit_retains_position(self):
        t=continuous();t=t[(t['time_msc']<=T+1490000)|(t['time_msc']>=T+1510000)]
        r=m.replay(t,T,P,C)
        self.assertEqual(r['status'],'trade');self.assertTrue(r['exitDelayedForFreshQuote'])
        self.assertEqual(r['clockExitDelaySeconds'],10)

    def test_stop_gap_is_not_capped_at_twenty_pips(self):
        t=continuous();t['bid'][t['time_msc']>=T+10000]=150.30;t['ask'][t['time_msc']>=T+10000]=150.31
        r=m.replay(t,T,P,C)
        self.assertEqual(r['reason'],'stop');self.assertLess(r['pips'],-30)

    def test_stop_during_delayed_clock_request_is_honored(self):
        t=continuous();t=t[(t['time_msc']<=T+1490000)|(t['time_msc']>=T+1510000)]
        t['bid'][t['time_msc']>=T+1510000]=150.30;t['ask'][t['time_msc']>=T+1510000]=150.31
        r=m.replay(t,T,P,C);self.assertEqual(r['reason'],'stop')

    def test_unresolved_open_position_never_counted_as_flat(self):
        t=continuous()[:101];r=m.replay(t,T,P,C)
        self.assertEqual(r['status'],'unresolved_open_position');self.assertIn('lastKnownPnlUsd',r)

    def test_sparse_unchanged_quote_can_fill_before_next_update(self):
        t=quotes([(-1000,150,150.01),(0,150,150.01),(10000,149.98,149.99),(1500000,149.95,149.96),(1510000,149.95,149.96)])
        r=m.replay(t,T,P,C);self.assertEqual(r['status'],'trade');self.assertEqual(r['entryRawMs'],T+250)
        self.assertTrue(r['quoteGapFlag'])

    def test_spread_skip_has_full_window(self):
        t=continuous();t['ask']=150.05
        self.assertEqual(m.replay(t,T,P,C)['status'],'spread_skip')


if __name__=='__main__':unittest.main()

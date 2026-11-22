import datetime as dt
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import numpy as np
import pandas as pd

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('trend',ROOT/'scripts/forex-trend.py')
t=importlib.util.module_from_spec(spec);spec.loader.exec_module(t)
PLAN=json.loads((ROOT/'scripts/forex-trend-plan.json').read_text())


class TrendTests(unittest.TestCase):
    def test_trailing_stop_never_increases_original_risk(self):
        self.assertEqual(t.tighten_stop(1,1.1,1.11,.01),1.1)
        self.assertEqual(t.tighten_stop(-1,1.1,1.09,.01),1.1)
        self.assertAlmostEqual(t.tighten_stop(1,1.1,1.15,.01),1.12)
        self.assertAlmostEqual(t.tighten_stop(-1,1.1,1.05,.01),1.08)

    def test_triple_financing_is_wednesday_rollover(self):
        self.assertEqual(t.swap_multiplier(dt.date(2025,7,2)),3)
        self.assertEqual(t.swap_multiplier(dt.date(2025,7,3)),1)

    def test_signal_causality_and_friday_entry_cutoff(self):
        index=pd.date_range('2025-01-01',periods=1500,freq='4h',tz='UTC')
        values=1.1+np.arange(len(index))*.0001+np.sin(np.arange(len(index))/8)*.002
        h=pd.DataFrame(dict(close=values,high=values+.00005,low=values-.00005,atr=.001),index=index)
        di=pd.date_range('2024-09-01',periods=400,freq='D',tz='UTC')
        d=pd.DataFrame({'close':1+np.arange(len(di))*.0005},index=di)
        cutoff=pd.Timestamp('2025-06-01T12:00:00Z')
        with patch.object(t,'bars',side_effect=lambda df,rule:h if rule=='4h' else d):
            before=t.signals(None,PLAN)
        changed=h.copy();changed.loc[changed.index>cutoff,['close','high','low']]*=1.4
        dc=d.copy();dc.loc[dc.index>cutoff,'close']*=1.5
        with patch.object(t,'bars',side_effect=lambda df,rule:changed if rule=='4h' else dc):
            after=t.signals(None,PLAN)
        self.assertGreater(int((before.side!=0).sum()),0)
        pd.testing.assert_frame_equal(before[before.index<=cutoff],after[after.index<=cutoff])
        forbidden=(before.index.day_of_week==4)&(before.index.hour>12)
        self.assertTrue((before.loc[forbidden,'side']==0).all())

    def test_overnight_financing_and_cash_reconcile(self):
        idx=pd.date_range('2025-07-02T08:00:00Z','2025-07-04T20:01:00Z',freq='min')
        df=pd.DataFrame(index=idx)
        for s,offset in [('bid',-.00004),('ask',.00004)]:
            for f in ['open','high','low','close']:df[s+'_'+f]=1.1+offset
            df[s+'_volume']=1.
        e=pd.DataFrame(dict(side=[1],atr=[.001],strength=[1.],close=[1.1],exitLow=[1.09],exitHigh=[1.11]),index=pd.to_datetime(['2025-07-02T08:00:00Z']))
        r=t.run({'EURUSD':df},{'EURUSD':e},PLAN,PLAN['costs']['base'])
        self.assertEqual(len(r['trades']),1)
        trade=r['trades'][0]
        # Wednesday triple + Thursday single, flat before Friday rollover.
        self.assertAlmostEqual(trade['swapUsd'],trade['lots']*10*4)
        self.assertEqual(trade['reason'],'weekend_close')
        expected=(trade['exit']-trade['entry'])*trade['lots']*100000-trade['commissionUsd']-trade['swapUsd']
        self.assertAlmostEqual(expected,trade['pnlUsd'])
        self.assertAlmostEqual(sum(x['pnlUsd'] for x in r['daily']),expected)

    def test_risk_sizing_rounds_down_with_costs(self):
        lots=t.fx.risk_lots(.002,.00002,10,15)
        self.assertLessEqual(lots*(200+2+10),15)
        self.assertGreater((lots+.01)*(200+2+10),15)


if __name__=='__main__':unittest.main()

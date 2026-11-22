import importlib.util
from pathlib import Path
import unittest
import numpy as np
import pandas as pd

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('failed_breakout',ROOT/'scripts/forex-failed-breakout.py')
fb=importlib.util.module_from_spec(spec);spec.loader.exec_module(fb)
PLAN=fb.get_plan()


def fixture():
    idx=pd.date_range('2025-07-02',periods=1440,freq='min',tz='UTC')
    value=1.1+np.where((np.arange(1440)//5)%2==0,.001,-.001)
    df=pd.DataFrame(index=idx)
    for s,offset in [('bid',-.00004),('ask',.00004)]:
        for f,extra in [('open',0),('close',0),('high',.00003),('low',-.00003)]:df[s+'_'+f]=value+offset+extra
        df[s+'_volume']=1.
    mask=(idx>=pd.Timestamp('2025-07-02T07:00:00Z'))&(idx<pd.Timestamp('2025-07-02T07:05:00Z'))
    for s,offset in [('bid',-.00004),('ask',.00004)]:
        for f,v in [('open',1.0992),('close',1.0995),('high',1.0998),('low',1.0980)]:df.loc[mask,s+'_'+f]=v+offset
    return df


class FailedBreakoutTests(unittest.TestCase):
    def test_sweep_reentry_target_and_stop(self):
        sig=fb.make_signals(fixture(),PLAN)
        row=sig.loc[pd.Timestamp('2025-07-02T07:05:00Z')]
        self.assertEqual(row.side,1)
        self.assertAlmostEqual(row.target,1.10103)
        self.assertAlmostEqual(row.stop,1.0979)

    def test_future_cannot_change_prior_signal(self):
        df=fixture();a=fb.make_signals(df,PLAN)
        cutoff=pd.Timestamp('2025-07-02T08:00:00Z')
        changed=df.copy()
        for col in changed:
            if not col.endswith('volume'):changed.loc[changed.index>=cutoff,col]*=1.5
        b=fb.make_signals(changed,PLAN)
        self.assertGreater(len(a[a.index<=cutoff]),0)
        pd.testing.assert_frame_equal(a[a.index<=cutoff],b[b.index<=cutoff])

    def test_incomplete_initial_range_rejected(self):
        df=fixture().drop(pd.Timestamp('2025-07-02T03:01:00Z'))
        self.assertEqual(len(fb.make_signals(df,PLAN)),0)

    def test_double_boundary_sweep_rejected(self):
        df=fixture();mask=(df.index>=pd.Timestamp('2025-07-02T07:00:00Z'))&(df.index<pd.Timestamp('2025-07-02T07:05:00Z'))
        df.loc[mask,'bid_high']=1.102;df.loc[mask,'ask_high']=1.10208
        self.assertNotIn(pd.Timestamp('2025-07-02T07:05:00Z'),fb.make_signals(df,PLAN).index)

    def test_session_offset_and_no_early_forced_exit(self):
        frames,excluded=fb.rr.day_sessions(fixture(),360,720)
        self.assertFalse(excluded)
        self.assertEqual(next(iter(frames.values())).index[0].hour,6)
        self.assertEqual(next(iter(frames.values())).index[-1].hour,12)
        pos=dict(side=1,entry=1.1,stop=1.09,target=1.12)
        bid=np.array([1.1]*4);ask=bid+.0001
        self.assertIsNone(fb.rr.position_fill(pos,bid,ask,.00002,30,420,PLAN)[0])
        self.assertEqual(fb.rr.position_fill(pos,bid,ask,.00002,120,540,PLAN)[1],'time_close')


if __name__=='__main__':unittest.main()

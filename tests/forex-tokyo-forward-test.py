"""Persistence, prospective coverage, calendar, and readonly API boundaries."""
import ast
import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('forward_core',ROOT/'scripts/forex-tokyo-forward-core.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
DAY='2026-11-20'
ENTRY=int(dt.datetime(2026,11,20,0,55,tzinfo=m.UTC).timestamp()*1000)
OFFSET=7200000


def ticks(rows):return np.array([(ENTRY+OFFSET+ms,bid,ask) for ms,bid,ask in rows],dtype=m.TICK_DTYPE)


class ForwardTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.directory=Path(self.temp.name);self.s=m.Study(self.directory,ENTRY-3600000);self.s.ensure_sessions(ENTRY-90000)

    def tearDown(self):self.s.close();self.temp.cleanup()

    def batch(self,second,rows):
        now=ENTRY+second*1000;self.s.record_batch(DAY,ticks(rows),now+OFFSET,now);return self.s.evaluate(DAY,now)

    def enter(self):
        for second in (-90,-80,-70,-60,-50,-40,-30,-20,-10,0,2):self.batch(second,[(second*1000,150,150.01)])

    def test_captures_same_millisecond_quotes_without_deduplicating_prices(self):
        self.batch(-80,[(-80000,150,150.01),(-80000,150.01,150.02),(-80000,150,150.01)])
        rows=self.s.db.execute('SELECT ordinal,bid FROM ticks ORDER BY ordinal').fetchall()
        self.assertEqual([tuple(x) for x in rows],[(0,150),(1,150.01),(2,150)])

    def test_restart_preserves_entry_and_clock_deadline(self):
        self.enter();before=json.loads(self.s.db.execute('SELECT results FROM sessions WHERE day=?',(DAY,)).fetchone()[0])
        self.assertEqual(before['higher_fee']['status'],'paper_open')
        entry=before['higher_fee']['entryRawMs'];self.s.close();self.s=m.Study(self.directory,ENTRY+1502000)
        rows=[(sec*1000,150 if sec<1500 else 149.95,150.01 if sec<1500 else 149.96) for sec in range(3,1503)]
        after=self.batch(1502,rows)['higher_fee']
        self.assertEqual(after['status'],'paper_closed');self.assertEqual(after['entryRawMs'],entry)
        self.assertEqual(after['exitRawMs'],ENTRY+OFFSET+1500250)
        self.assertEqual(self.s.snapshot(ENTRY+1502000)['sessions'][0]['quality'],'recovered')

    def test_late_start_never_creates_a_retrospective_entry(self):
        self.s.close();self.temp.cleanup();self.temp=tempfile.TemporaryDirectory();self.directory=Path(self.temp.name)
        self.s=m.Study(self.directory,ENTRY+60000);self.s.ensure_sessions(ENTRY+60000)
        r=self.batch(120,[(60000,150,150.01),(120000,149.95,149.96)])['higher_fee']
        self.assertEqual(r['status'],'partial_start');self.assertNotIn('entryRawMs',r)

    def test_gap_over_entry_does_not_backfill_a_new_paper_trade(self):
        self.batch(-80,[(-80000,150,150.01)])
        r=self.batch(120,[(0,150,150.01),(120000,149.95,149.96)])['higher_fee']
        self.assertEqual(r['status'],'partial_start')

    def test_future_watermark_is_rejected(self):
        with self.assertRaisesRegex(ValueError,'ahead'):self.s.record_batch(DAY,ticks([]),ENTRY+OFFSET+1,ENTRY)

    def test_missed_future_day_is_unknown_and_exported(self):
        self.s.ensure_sessions(ENTRY+86400000)
        self.s.evaluate(DAY,ENTRY+86400000)
        r=self.s.snapshot(ENTRY+86400000)['sessions'][0]
        self.assertEqual(r['results']['higher_fee']['status'],'missed_observation')
        self.assertEqual(r['quality'],'missed')
        self.assertIn('missed_observation',self.s.export_csv());self.assertEqual(self.s.snapshot(ENTRY+86400000)['checkpoint']['completed'],0)

    def test_complete_observed_closed_position_counts_toward_checkpoint(self):
        self.enter()
        for second in range(10,2701,10):self.batch(second,[(second*1000,149.95,149.96)])
        snap=self.s.snapshot(ENTRY+2700000)
        self.assertEqual(snap['checkpoint']['completed'],1)
        self.assertEqual(snap['metrics']['candidate']['higher_fee']['observedTrades'],1)
        self.assertEqual(snap['metrics']['candidate']['higher_fee']['recoveredTrades'],0)

    def test_frozen_files_are_checked_on_restart(self):
        self.s.close();path=self.directory/'frozen/forward-plan.json';path.write_text('{}')
        with self.assertRaisesRegex(RuntimeError,'Frozen study file'):m.Study(self.directory,ENTRY)
        # Restore a harmless connection for tearDown.
        self.s.db=__import__('sqlite3').connect(':memory:')

    def test_next_session_and_candidate_are_distinct(self):
        now=int(dt.datetime(2026,11,16,20,tzinfo=m.UTC).timestamp()*1000)
        upcoming=self.s.next_sessions(now)
        self.assertEqual(upcoming['nextSession']['day'],'2026-11-17')
        self.assertEqual(upcoming['nextCandidate']['day'],'2026-11-20')

    def test_tracker_has_no_order_or_settings_api_calls(self):
        tree=ast.parse((ROOT/'scripts/forex-tokyo-forward.py').read_text(encoding='utf-8'))
        calls={n.func.attr for n in ast.walk(tree) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and isinstance(n.func.value,ast.Name) and n.func.value.id=='mt5'}
        self.assertLessEqual(calls,{'initialize','last_error','shutdown','account_info','terminal_info','symbol_info','symbol_info_tick','copy_ticks_range'})


if __name__=='__main__':unittest.main()

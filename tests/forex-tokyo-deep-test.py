"""Robustness-analysis accounting and readonly-boundary checks."""
import ast
import importlib.util
import json
from pathlib import Path
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('deep',ROOT/'scripts/forex-tokyo-deep.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
P=json.loads((ROOT/'scripts/forex-tokyo-plan.json').read_text())


def trade(day,pnl,pips=1):
    return dict(date=day,status='trade',pnlUsd=pnl,pips=pips,commissionUsd=.3,markPath=[-.3,pnl],durationSeconds=1500)


class DeepTest(unittest.TestCase):
    def test_best_trade_removal_never_hides_losses(self):
        rows=[trade('2024-01-05',10),trade('2024-02-05',-4),trade('2025-01-10',3)]
        s=m.statistics(rows,P,replications=100)
        self.assertEqual(s['outlierSensitivity']['withoutBestTrade'],-1)
        self.assertEqual(s['outlierSensitivity']['withoutBestYear'],3)
        self.assertEqual(s['maxConsecutiveLosses'],1)

    def test_unknown_session_is_not_a_flat_trade(self):
        rows=[trade('2024-01-05',1),dict(date='2024-01-10',status='no_quotes')]
        s=m.statistics(rows,P,replications=100)
        self.assertEqual(s['trades'],1);self.assertEqual(len(s['excludedSessions']),1)
        self.assertEqual(s['monthBlockBootstrap']['meanTradeUsd95Interval'],[1,1])

    def test_matched_control_uses_month_and_weekday(self):
        treatment=[trade('2024-01-05',1,4),trade('2024-01-10',1,8)]
        control=[trade('2024-01-12',1,-2),trade('2024-02-02',1,100)]
        r=m.matched_comparison(treatment,control)
        self.assertEqual(r['matchedTreatmentTrades'],1)
        self.assertEqual(r['controlWeightedMeanPips'],-2)

    def test_seeded_block_bootstrap_reproducible(self):
        rows=[trade('2024-01-05',1),trade('2024-02-05',-1),trade('2024-03-05',3)]
        self.assertEqual(m.statistics(rows,P,100)['monthBlockBootstrap'],m.statistics(rows,P,100)['monthBlockBootstrap'])

    def test_mt5_calls_are_readonly(self):
        allowed={'initialize','shutdown','last_error','account_info','terminal_info','symbol_info','symbol_info_tick','copy_ticks_range','copy_ticks_from','positions_get','orders_get'}
        files=['forex-tokyo-probe.py','forex-tokyo-deep-data.py','forex-tokyo-clock-audit.py','forex-tokyo-audit.py','forex-tokyo-deep-audit.py']
        for filename in files:
            tree=ast.parse((ROOT/'scripts'/filename).read_text(encoding='utf-8'))
            calls={x.func.attr for x in ast.walk(tree) if isinstance(x,ast.Call) and isinstance(x.func,ast.Attribute) and isinstance(x.func.value,ast.Name) and x.func.value.id=='mt5'}
            self.assertTrue(calls<=allowed,(filename,calls-allowed))


if __name__=='__main__':unittest.main()

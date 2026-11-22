import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('broker_audit',ROOT/'scripts/forex-broker-audit.py')
b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)


def deal(**overrides):
    fields=dict(symbol='EURUSD',position_id=1,volume=.01,type=b.mt5.DEAL_TYPE_BUY,entry=b.mt5.DEAL_ENTRY_IN,profit=0.,commission=-.05,fee=0.,swap=0.)
    fields.update(overrides)
    return SimpleNamespace(**fields)


class CommissionTests(unittest.TestCase):
    def test_upfront_round_trip_charge_is_not_doubled(self):
        rows=[deal(),deal(type=b.mt5.DEAL_TYPE_SELL,entry=b.mt5.DEAL_ENTRY_OUT,commission=0.)]
        result=b.commission_audit(rows)
        self.assertAlmostEqual(result['matchedClosedPositions'][0]['roundTripCommissionAndFeeUsdPerLot'],5.)

    def test_positive_starting_credit_is_not_a_fee(self):
        row=deal(type=b.mt5.DEAL_TYPE_CHARGE,symbol='',volume=0.,profit=6000.,commission=0.)
        result=b.commission_audit([row])
        self.assertEqual(result['separateNegativeChargeDealCount'],0)
        self.assertEqual(result['separatePositiveCreditsUsd'],6000.)

    def test_partial_closes_and_explicit_fee_reconcile(self):
        rows=[deal(volume=.02,commission=-.1),deal(volume=.01,type=b.mt5.DEAL_TYPE_SELL,entry=b.mt5.DEAL_ENTRY_OUT,commission=0.,fee=-.01),deal(volume=.01,type=b.mt5.DEAL_TYPE_SELL,entry=b.mt5.DEAL_ENTRY_OUT,commission=0.,fee=-.01)]
        result=b.commission_audit(rows)
        self.assertAlmostEqual(result['matchedClosedPositions'][0]['roundTripCommissionAndFeeUsdPerLot'],6.)

    def test_unclosed_position_does_not_establish_round_trip_rate(self):
        result=b.commission_audit([deal()])
        self.assertEqual(result['matchedClosedPositions'],[])
        self.assertEqual(result['unmatchedOrReversedPositions'],1)


if __name__=='__main__':unittest.main()

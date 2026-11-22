"""Freeze the separate range experiment and download its additional-pair data."""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('public_forex_data', ROOT / 'scripts/forex-data.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.PLAN = ROOT / 'scripts/forex-range-plan.json'
module.OUT = ROOT / 'data/forex-range-reversion'

if __name__ == '__main__':
    module.main(workers=16)

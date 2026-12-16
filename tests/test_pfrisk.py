import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import pfrisk


class TestPfRisk(unittest.TestCase):
    def test_drawdown_basic(self):
        idx = pd.date_range("2026-01-01", periods=5, freq="B")
        val = pd.Series([100.0, 120.0, 90.0, 108.0, 120.0], index=idx)
        dd = pfrisk.drawdown(val)
        self.assertEqual(dd["max"], -25.0)
        self.assertEqual(dd["current"], 0.0)
        self.assertEqual(dd["peakDate"], "2026-01-02")
        self.assertEqual(dd["troughDate"], "2026-01-05")
        self.assertEqual(len(dd["points"]), 5)

    def test_var_metrics_basic(self):
        rng = np.random.default_rng(42)
        rp = pd.Series(rng.normal(0.0005, 0.01, size=252))
        vm = pfrisk.var_metrics(rp, 1_000_000.0)
        self.assertLess(vm["var95Pct"], 0)
        self.assertLess(vm["var99Pct"], vm["var95Pct"])
        self.assertLess(vm["cvar95Pct"], vm["var95Pct"])
        self.assertLess(vm["var95Cad"], 0)
        self.assertIsNotNone(vm["paramVar95Pct"])

    def test_ratios_positive(self):
        rp = pd.Series([0.002, 0.001, 0.003, -0.001, 0.002] * 10)
        r = pfrisk.ratios(rp, 0.03)
        self.assertGreater(r["sharpe"], 0)
        self.assertGreater(r["sortino"], 0)
        self.assertGreater(r["annVol"], 0)


if __name__ == "__main__":
    unittest.main()

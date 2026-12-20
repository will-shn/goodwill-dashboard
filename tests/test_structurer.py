"""Unit tests for the S&T Trade Structurer & Paper Blotter."""
from __future__ import annotations

import io
import unittest
from pathlib import Path
from unittest.mock import patch

import structurer


class TestStructurer(unittest.TestCase):
    def test_bond_amortizing_pull_to_par_and_hedge(self):
        # Use manual term sheet mode matching a discounted amortizing bond structure
        req = structurer.PriceRequest(
            mode="bond",
            source="manual",
            name="Test Amortizing Sovereign",
            orig_notional=1_000_000.0,
            active_factor=0.909091,
            clean_price=71.25,
            coupon_pct=4.125,
            amort_pct_annual=4.55,
            mod_dur=6.25,
            ytm_pct=9.8,
            bench_yield_pct=4.5,
            horizon_months=12,
            hedge_future="ZN=F",
            fx_hedge={"enabled": True, "pair": "USDCAD", "hedge_pct": 100, "dynamic_amort": True},
            scenarios_bps=[-150, -100, 0, 150],
        )
        with patch.object(structurer, "_live_yf_last", return_value=110.0), \
             patch.object(structurer, "_short_rate_diff", return_value=0.75):
            res = structurer._price_bond(req)

        self.assertEqual(res["mode"], "bond")
        self.assertAlmostEqual(res["position"]["capitalOutlay"], 647_727, delta=50)
        self.assertGreater(res["futuresHedge"]["contracts"], 0)
        self.assertEqual(len(res["scenarios"]), 4)
        self.assertEqual(len(res["schedule"]), 8)
        # Verify pull-to-par profit > 0 for discounted amortizing bond
        self.assertGreater(res["schedule"][0]["principalProfit"], 0)
        self.assertGreater(res["summary"]["breakevenWideningBp"], 0)

    def test_export_xlsx_and_pptx(self):
        req = structurer.ExportTradeRequest(
            format="xlsx",
            title="Test Trade",
            thesis="Test thesis",
            mode="bond",
            pricing={
                "name": "Test Bond",
                "sourceLabel": "Manual Input",
                "position": {"activeNotional": 909091, "cleanPrice": 71.25, "capitalOutlay": 647727, "bondDv01": 404.8, "ytmPct": 9.8, "spreadBps": 530},
                "summary": {"horizonCarryProfit": 50000, "horizonCarryPct": 7.7, "breakevenWideningBp": 123.5},
                "schedule": [{"period": "H1 +6M", "startingNotional": 909091, "principalAmort": 22750, "principalProfit": 6540, "couponPayout": 18750, "fxCarry": 0, "totalCashPayout": 41500, "economicCarryProfit": 25290}],
                "scenarios": [{"label": "Bull Case", "spreadDeltaBp": -150, "priceChangePct": 9.38, "newPrice": 77.93, "spreadPnlUsd": 60757, "carryProfitUsd": 50000, "totalPnlUsd": 110757, "totalReturnPct": 17.1}],
            },
        )
        xlsx_bytes = structurer._build_xlsx(req)
        self.assertGreater(len(xlsx_bytes), 1000)
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(xlsx_bytes))
        self.assertIn("Trade Summary", wb.sheetnames)
        self.assertIn("Cash Flows", wb.sheetnames)
        self.assertIn("Scenarios", wb.sheetnames)

        req.format = "pptx"
        pptx_bytes = structurer._build_pptx(req)
        self.assertGreater(len(pptx_bytes), 1000)
        from pptx import Presentation
        prs = Presentation(io.BytesIO(pptx_bytes))
        self.assertEqual(len(prs.slides), 1)

    def test_seed_blotter_has_no_unverified_bonds(self):
        seeds = structurer._seed_blotter()
        self.assertEqual(len(seeds), 2)
        for t in seeds:
            self.assertEqual(t["mode"], "rates")
            self.assertNotIn("GD46", t["title"].upper())

    def test_frontend_structurer_assets_exist(self):
        root = Path(__file__).resolve().parent.parent
        self.assertTrue((root / "static" / "structurer.html").is_file())
        self.assertTrue((root / "static" / "structurer.js").is_file())

    def test_fixed_income_prewarm_hooks_registered(self):
        for name in ("auctions", "bond_quotes", "credit", "lab", "plumbing", "sovereigns", "structurer"):
            mod = __import__(name)
            self.assertTrue(callable(getattr(mod, "prewarm", None)), f"{name}.prewarm missing")

    def test_saved_ideas_crud_round_trip(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td) / "saved_ideas.json"
            with patch.object(structurer, "IDEAS_PATH", tmp_path):
                # Create a rates idea
                req = structurer.IdeaSave(
                    title="US–CA 2s10s Box Pitch",
                    mode="rates",
                    status="Pitch Ready",
                    thesis="BoC diverges from Fed.",
                    catalyst="BoC meeting",
                    tags=["Rates", "US–CA"],
                    payload={"mode": "rates", "structure_type": "box", "target_dv01": 10000, "legs": []},
                    snapshot={"k1Label": "Spread", "k1Val": "27.0 bp"},
                )
                class _DummyReq:
                    headers = {"host": "127.0.0.1:8000"}
                    client = type("C", (), {"host": "127.0.0.1"})()
                created = structurer.save_idea(req, _DummyReq())
                self.assertTrue(created["id"])
                self.assertEqual(structurer.list_ideas()["count"], 1)

                # Update in place
                req.id = created["id"]
                req.status = "Watching"
                updated = structurer.save_idea(req, _DummyReq())
                self.assertEqual(updated["id"], created["id"])
                self.assertEqual(updated["status"], "Watching")
                self.assertEqual(structurer.list_ideas()["count"], 1)

                # Delete
                deleted = structurer.delete_idea(created["id"], _DummyReq())
                self.assertEqual(deleted["deleted"], created["id"])
                self.assertEqual(structurer.list_ideas()["count"], 0)

    def test_require_local_blocks_tailscale_funnel(self):
        from fastapi import HTTPException
        fake_req = type("R", (), {
            "client": type("C", (), {"host": "127.0.0.1"})(),
            "headers": {"host": "127.0.0.1:8000", "tailscale-funnel-request": "1"},
        })()
        with self.assertRaises(HTTPException) as ctx:
            structurer._require_local(fake_req)
        self.assertEqual(ctx.exception.status_code, 403)

    def test_xlsx_neutralizes_formula_injection(self):
        from openpyxl import load_workbook
        req = structurer.ExportTradeRequest(
            format="xlsx",
            title="=CMD|' /C calc'!A0",
            thesis="+SUM(A1:A10)",
            mode="rates",
            pricing={"structureType": "spread", "targetDv01": 10000, "netDv01": 0, "summary": {}, "legs": []},
        )
        wb = load_workbook(io.BytesIO(structurer._build_xlsx(req)))
        ws = wb["Trade Summary"]
        self.assertTrue(str(ws["B1"].value).startswith("'="))
        self.assertTrue(str(ws["B2"].value).startswith("'+"))

    def test_reprice_error_never_leaks_secret_url(self):
        trade = {"id": "t1", "status": "open", "mode": "rates", "targetDv01": 10000, "legs": [{"curve": "US", "tenor": "10Y", "side": 1}]}
        with patch.object(structurer, "_price_rates", side_effect=RuntimeError("https://api.stlouisfed.org?api_key=SECRET123")):
            rep = structurer._reprice_trade(trade)
        self.assertEqual(rep.get("repriceError"), "Live repricing unavailable")
        self.assertNotIn("SECRET123", str(rep))


if __name__ == "__main__":
    unittest.main()

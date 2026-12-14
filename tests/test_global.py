"""Tests for Global Macro Atlas & Regional Comps (global_macro.py + /global.html)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ["GOODWILL_NO_PREWARM"] = "1"

import global_macro as gm  # noqa: E402


def test_classify_phase():
    assert gm.classify_phase(100.5, 0.2) == "Expansion"
    assert gm.classify_phase(100.0, 0.0) == "Expansion"
    assert gm.classify_phase(100.5, -0.1) == "Slowdown"
    assert gm.classify_phase(99.5, 0.3) == "Recovery"
    assert gm.classify_phase(99.5, -0.2) == "Contraction"
    assert gm.classify_phase(None, 0.2) is None
    assert gm.classify_phase(100.1, None) is None


def test_compute_comps_stats():
    rows = [
        {"gdpCur": 1.0, "cpiLive": 2.0},
        {"gdpCur": 2.0, "cpiLive": None},
        {"gdpCur": 3.0, "cpiLive": 4.0},
        {"gdpCur": 5.0, "cpiLive": 6.0},
    ]
    st = gm.compute_comps_stats(rows, ["gdpCur", "cpiLive", "missing"])
    assert st["gdpCur"]["n"] == 4
    assert st["gdpCur"]["min"] == 1.0
    assert st["gdpCur"]["p25"] == 1.75
    assert st["gdpCur"]["mean"] == 2.75
    assert st["gdpCur"]["median"] == 2.5
    assert st["gdpCur"]["p75"] == 3.5
    assert st["gdpCur"]["max"] == 5.0

    assert st["cpiLive"]["n"] == 3
    assert st["cpiLive"]["median"] == 4.0
    assert st["missing"]["n"] == 0
    assert st["missing"]["median"] is None


def test_parse_oecd_sdmx():
    sample = {
        "structure": {
            "dimensions": {
                "observation": [
                    {"id": "REF_AREA", "values": [{"id": "USA"}, {"id": "CAN"}]},
                    {"id": "MEASURE", "values": [{"id": "LI"}]},
                    {"id": "TIME_PERIOD", "values": [{"id": "2026-02"}, {"id": "2026-01"}]},
                ]
            }
        },
        "dataSets": [
            {
                "observations": {
                    "0:0:0": [100.8],
                    "0:0:1": [100.2],
                    "1:0:0": [99.6],
                    "1:0:1": [99.9],
                }
            }
        ],
    }
    res = gm._parse_oecd_sdmx(sample, {"USA", "CAN"})
    assert len(res["LI"]["USA"]) == 2
    assert res["LI"]["USA"][0] == {"t": "2026-01", "v": 100.2}
    assert res["LI"]["USA"][1] == {"t": "2026-02", "v": 100.8}
    assert res["LI"]["CAN"][1]["v"] == 99.6


def test_parse_bis_sdmx():
    sample = {
        "data": {
            "dataSets": [
                {
                    "series": {
                        "0:0": {"observations": {"0": [4.25], "1": [4.0]}},
                        "0:1": {"observations": {"1": [3.0]}},
                    }
                }
            ],
            "structure": {
                "dimensions": {
                    "series": [
                        {"id": "FREQ", "values": [{"id": "M"}]},
                        {"id": "REF_AREA", "values": [{"id": "US"}, {"id": "CA"}]},
                    ],
                    "observation": [
                        {"id": "TIME_PERIOD", "values": [{"id": "2026-01"}, {"id": "2026-02"}]}
                    ],
                }
            },
        }
    }
    res = gm._parse_bis_sdmx(sample)
    assert res["US"] == [{"t": "2026-01", "v": 4.25}, {"t": "2026-02", "v": 4.0}]
    assert res["CA"] == [{"t": "2026-02", "v": 3.0}]


def test_parse_eurostat_hicp():
    sample = {
        "id": ["freq", "unit", "coicop", "geo", "time"],
        "size": [1, 1, 1, 2, 3],
        "dimension": {
            "geo": {"category": {"index": {"DE": 0, "FR": 1}}},
            "time": {"category": {"index": {"2026-01": 0, "2026-02": 1, "2026-03": 2}}},
        },
        "value": {"0": 2.1, "1": 2.3, "2": 2.4, "3": 1.8, "4": 1.9},
    }
    res = gm._parse_eurostat_hicp(sample)
    assert res["DEU"] == {"hicpYoy": 2.4, "hicpAsOf": "2026-03"}
    assert res["FRA"] == {"hicpYoy": 1.9, "hicpAsOf": "2026-02"}


def test_parse_wb():
    payload = [
        {"page": 1},
        [
            {"countryiso3code": "USA", "date": "2024", "value": 28.5e12},
            {"countryiso3code": "USA", "date": "2025", "value": None},
            {"countryiso3code": "CAN", "date": "2024", "value": 2.2e12},
            {"countryiso3code": "CAN", "date": "2023", "value": 2.1e12},
        ],
    ]
    res = gm._parse_wb(payload)
    assert res["USA"] == 28.5e12
    assert res["CAN"] == 2.2e12


def test_build_atlas_and_endpoints():
    with (
        patch.object(gm, "_fetch_oecd_cli", return_value={"USA": {"cli": 100.6, "cli3m": 0.4, "cli6m": 0.7, "cliAsOf": "2026-11", "cliSeries": [{"t": "2026-10", "v": 100.3}, {"t": "2026-11", "v": 100.6}]}}),
        patch.object(gm, "_fetch_oecd_conf", return_value={"BRA": {"bci": 99.4, "bci3m": -0.3, "bci6m": -0.5, "cci": 98.1}}),
        patch.object(gm, "_fetch_oecd_10y", return_value={"USA": {"y10": 4.25, "y10AsOf": "2026-11"}}),
        patch.object(gm, "_fetch_bis_cbpol", return_value={"US": {"policyRate": 4.5}, "BR": {"policyRate": 11.25}}),
        patch.object(gm, "_fetch_bis_reer", return_value={"USA": {"reer": 112.0, "reerAvg10y": 100.0, "reerVs10yPct": 12.0, "reerValuation": "Rich", "reerSeries": []}}),
        patch.object(gm, "_fetch_eurostat_hicp", return_value={"DEU": {"hicpYoy": 2.2, "hicpAsOf": "2026-11"}}),
        patch.object(gm, "_fetch_weo_ind", return_value={"USA": {"2026": 2.5}, "BRA": {"2026": 2.1}, "DEU": {"2026": 1.1}}),
        patch.object(gm, "_fetch_wb_ind", return_value={"USA": 29e12}),
        patch.object(gm, "_fetch_etfs", return_value={"SPY": {"etfPrice": 590.0, "etf1m": 2.1, "etfYtd": 14.5, "etf1y": 21.0}}),
    ):
        atlas = gm._build_atlas()

    assert len(atlas["countries"]) == 25
    assert atlas["regions"] == ["North America", "Europe", "Asia-Pacific", "LATAM", "EMEA"]
    usa = next(c for c in atlas["countries"] if c["iso3"] == "USA")
    assert usa["phase"] == "Expansion"
    assert usa["realRate"] == 2.0  # 4.5 - 2.5
    assert usa["termSpread"] == -0.25  # 4.25 - 4.5
    assert usa["etfYtd"] == 14.5
    bra = next(c for c in atlas["countries"] if c["iso3"] == "BRA")
    assert bra["phase"] == "Contraction"  # fell back to BCI
    assert len(atlas["regionalSummary"]) == 8  # 5 regions + DM + EM + All

    html_path = ROOT / "static" / "global.html"
    assert html_path.exists()
    html_txt = html_path.read_text(encoding="utf-8")
    assert "Global Macro Atlas" in html_txt
    assert 'src="/global.js"' in html_txt

    with patch("global_macro.saved", return_value=(atlas, False)):
        j = gm.get_atlas()
        assert len(j["countries"]) == 25
        assert j["stale"] is False


if __name__ == "__main__":
    test_classify_phase()
    test_compute_comps_stats()
    test_parse_oecd_sdmx()
    test_parse_bis_sdmx()
    test_parse_eurostat_hicp()
    test_parse_wb()
    test_build_atlas_and_endpoints()
    print("test_global.py: all 7 tests passed")

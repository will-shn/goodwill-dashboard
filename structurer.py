"""S&T Trade Structurer & Paper Blotter.

Supports two live desk workflows:
  1. Rates & FX Curve Trades (`mode="rates"`):
       - Spreads (2s10s), Butterflies (2s5s10s), Cross-Country Boxes (CA 2s10s vs US 2s10s), custom legs
       - DV01-neutral leg sizing & notional computation
       - 3M / 6M / 12M Carry + Roll-Down (bp & USD) and breakeven move
       - Historical spread series, 2Y z-score & percentile
       - 2D Parallel x Slope P&L shock matrix + macro event-risk sensitivity
  2. Sovereign / Corporate Spread & Amortizing Bond Trades (`mode="bond"`):
       - Live ISIN / CUSIP lookup via bond_quotes / bonds (NO fake or hardcoded bonds)
       - Explicit manual term-sheet mode for off-API/OTC bonds
       - Pull-to-par amortization carry: Principal * (1 - CleanPrice / 100)
       - DV01-neutral CME UST futures hedge (ZT, ZF, ZN, ZB)
       - Rolling USD/CAD FX forward hedge with dynamic amortization step-down
       - Semi-annual cash flow & carry schedule + Bull/Base/Bear spread scenarios
       - Optional live Polymarket catalyst odds

Also provides:
  - Paper blotter persistence (`trade_blotter.json`) with live MTM repricing
  - Seeded with 2 genuinely live curve trades (US-CA 2s10s Box, US 2s5s10s Fly)
  - One-click XLSX (openpyxl) and 1-slide PPTX (python-pptx) trade-sheet export
"""
from __future__ import annotations

import io
import json
import math
import os
import re
import threading
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yfinance as yf
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from cache import saved

router = APIRouter(prefix="/api/structurer")

BLOTTER_PATH = Path(__file__).resolve().parent / "trade_blotter.json"
IDEAS_PATH = Path(__file__).resolve().parent / "saved_ideas.json"
_FILE_LOCK = threading.Lock()
_SLUG_RE = re.compile(r"^[A-Za-z0-9_-]{1,120}$")
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
_PROXY_HEADERS = (
    "x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded",
    "tailscale-funnel-request", "tailscale-user-login", "tailscale-headers-info",
)

FUTURES_META = {
    "ZT=F": {"name": "2Y US Treasury Note (ZT)", "notional": 200_000.0, "ctd_dur": 1.9, "margin": 1_300.0},
    "ZF=F": {"name": "5Y US Treasury Note (ZF)", "notional": 100_000.0, "ctd_dur": 4.3, "margin": 1_650.0},
    "ZN=F": {"name": "10Y US Treasury Note (ZN)", "notional": 100_000.0, "ctd_dur": 6.4, "margin": 2_200.0},
    "ZB=F": {"name": "30Y US Treasury Bond (ZB)", "notional": 100_000.0, "ctd_dur": 11.8, "margin": 4_200.0},
}


# ------------------------------------------------------------------ Helpers
def _is_local(request: Request | None) -> bool:
    if request is None:
        return True
    try:
        import server as _srv
        if hasattr(_srv, "is_local"):
            return bool(_srv.is_local(request))
    except Exception:
        pass
    hdrs = {k.lower(): v for k, v in (request.headers or {}).items()}
    if any(hdrs.get(h) for h in _PROXY_HEADERS):
        return False
    host_hdr = (hdrs.get("host") or "").split(":")[0].strip().lower()
    if host_hdr and host_hdr not in _LOCAL_HOSTS:
        return False
    client_host = (request.client.host if request.client else "") or ""
    return client_host in (*_LOCAL_HOSTS, "testclient", "")


def _require_local(request: Request) -> None:
    if not _is_local(request):
        raise HTTPException(403, "Edits are allowed only on localhost")


def _atomic_write_json(path: Path, data: Any) -> None:
    tmp = path.with_suffix(".tmp")
    text = json.dumps(data, indent=2)
    with _FILE_LOCK:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)


def _safe_cell(val: Any) -> Any:
    if isinstance(val, str) and val and val.lstrip(" ")[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + val
    return val


def _sf(x: Any, default: float = 0.0) -> float:
    try:
        v = float(x)
        return v if math.isfinite(v) else default
    except Exception:
        return default


def _par_mod_dur(ytm_pct: float, years: float) -> float:
    if years <= 0.5:
        return years / (1.0 + max(-0.04, ytm_pct / 100.0) * years)
    y = max(1e-5, ytm_pct / 100.0) / 2.0
    n = max(1, int(round(years * 2)))
    return (1.0 - (1.0 + y) ** (-n)) / (2.0 * y)


def _interp_yield(pts: list[tuple[float, float]], target_yr: float) -> float | None:
    if not pts:
        return None
    pts = sorted(pts, key=lambda x: x[0])
    if target_yr <= pts[0][0]:
        return pts[0][1]
    if target_yr >= pts[-1][0]:
        return pts[-1][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x0 <= target_yr <= x1:
            if x1 == x0:
                return y0
            w = (target_yr - x0) / (x1 - x0)
            return y0 + w * (y1 - y0)
    return None


def _live_yf_last(symbol: str, fallback: float) -> float:
    def fetch():
        try:
            h = yf.Ticker(symbol).history(period="5d")
            if h is not None and len(h):
                v = float(h["Close"].dropna().iloc[-1])
                if math.isfinite(v) and v > 0:
                    return round(v, 4)
        except Exception:
            pass
        return fallback
    data, _ = saved(f"st:yf:{symbol}", 300, lambda: {"price": fetch()})
    return float(data.get("price") or fallback)


def _short_rate_diff(curve_a: str = "US", curve_b: str = "CA") -> float:
    """Annualized short-rate differential (curve_a - curve_b) in % for CIP FX forward carry."""
    try:
        from macro import curvepanel
        pa = curvepanel(curve_a)
        pb = curvepanel(curve_b)
        ra = _curve_funding_rate(pa)
        rb = _curve_funding_rate(pb)
        return round(ra - rb, 3)
    except Exception:
        return 0.75


def _curve_funding_rate(panel: dict) -> float:
    tenors = panel.get("tenors") or []
    vals = panel.get("values") or []
    if not tenors or not vals:
        return 3.5
    # pick shortest available tenor <= 0.5Y
    order = sorted(range(len(tenors)), key=lambda j: tenors[j]["years"])
    for j in order:
        for row in reversed(vals[-10:]):
            if row[j] is not None:
                return float(row[j])
    return 3.5


def _latest_pts(panel: dict, idx: int = -1) -> list[tuple[float, float]]:
    tenors = panel.get("tenors") or []
    vals = panel.get("values") or []
    if not vals:
        return []
    n = len(vals)
    pos = n + idx if idx < 0 else min(idx, n - 1)
    out = []
    for j, t in enumerate(tenors):
        v = None
        for k in range(pos, max(-1, pos - 8), -1):
            if vals[k][j] is not None:
                v = float(vals[k][j])
                break
        if v is not None:
            out.append((float(t["years"]), v))
    return sorted(out, key=lambda x: x[0])


def _tenor_val(panel: dict, tenor: str, idx: int = -1) -> float | None:
    tenors = panel.get("tenors") or []
    vals = panel.get("values") or []
    if not vals:
        return None
    n = len(vals)
    pos = n + idx if idx < 0 else min(idx, n - 1)
    j = next((i for i, t in enumerate(tenors) if t["label"] == tenor), None)
    if j is None:
        return None
    for k in range(pos, max(-1, pos - 8), -1):
        if vals[k][j] is not None:
            return float(vals[k][j])
    return None


# ------------------------------------------------------------------ Universe Endpoint
@router.get("/universe")
def get_universe():
    """Return live curves, FX rates, CME Treasury futures, and live-only verified bond list."""
    from macro import CURVES, curvepanel

    curves_out = []
    for code, (name, points, _) in CURVES.items():
        curves_out.append({
            "code": code,
            "name": name,
            "tenors": [p[0] for p in points],
        })

    fx = {
        "USDCAD": _live_yf_last("CAD=X", 1.38),
        "EURUSD": _live_yf_last("EURUSD=X", 1.08),
        "GBPUSD": _live_yf_last("GBPUSD=X", 1.27),
        "USDJPY": _live_yf_last("JPY=X", 152.0),
    }

    futures = []
    for sym, meta in FUTURES_META.items():
        px = _live_yf_last(sym, 100.0)
        dv01_per_ct = meta["notional"] * (px / 100.0) * meta["ctd_dur"] / 10_000.0
        futures.append({
            "symbol": sym,
            "name": meta["name"],
            "price": px,
            "notional": meta["notional"],
            "ctdDur": meta["ctd_dur"],
            "dv01PerContract": round(dv01_per_ct, 2),
            "margin": meta["margin"],
        })

    # Live-only verified US Treasuries (from screener cache if present)
    live_ust = []
    try:
        from screener import universe as scr_universe
        ust_data, _ = scr_universe("us", "ust")
        for r in (ust_data.get("rows") or []):
            v = r.get("v") or {}
            if r.get("sec") in ("Note", "Bond") and v.get("ytm") is not None and v.get("price") is not None:
                live_ust.append({
                    "cusip": r["s"],
                    "name": r["n"],
                    "sec": r["sec"],
                    "price": round(float(v["price"]), 3),
                    "ytm": round(float(v["ytm"]), 3),
                    "coupon": round(float(v.get("coupon") or 0), 3),
                    "years": round(float(v.get("years") or 0), 2),
                    "modDur": round(float(v.get("modDur") or _par_mod_dur(float(v["ytm"]), float(v.get("years") or 5))), 2),
                })
        live_ust = sorted(live_ust, key=lambda x: x["years"])[:40]
    except Exception:
        live_ust = []

    return {
        "asOf": date.today().isoformat(),
        "curves": curves_out,
        "fx": fx,
        "usCaShortDiffPct": _short_rate_diff("US", "CA"),
        "futures": futures,
        "liveTreasuries": live_ust,
        "presets": [
            {
                "id": "us_ca_2s10s_box",
                "name": "US–CA 2s10s Box",
                "structure_type": "box",
                "legs": [
                    {"curve": "CA", "tenor": "10Y", "side": 1},
                    {"curve": "CA", "tenor": "2Y", "side": -1},
                    {"curve": "US", "tenor": "10Y", "side": -1},
                    {"curve": "US", "tenor": "2Y", "side": 1},
                ],
            },
            {
                "id": "us_ca_10y_spread",
                "name": "US–CA 10Y Spread",
                "structure_type": "spread",
                "legs": [
                    {"curve": "CA", "tenor": "10Y", "side": 1},
                    {"curve": "US", "tenor": "10Y", "side": -1},
                ],
            },
            {
                "id": "us_ca_2y_spread",
                "name": "US–CA 2Y Spread",
                "structure_type": "spread",
                "legs": [
                    {"curve": "CA", "tenor": "2Y", "side": 1},
                    {"curve": "US", "tenor": "2Y", "side": -1},
                ],
            },
            {
                "id": "us_2s5s10s_fly",
                "name": "US 2s5s10s Butterfly",
                "structure_type": "butterfly",
                "legs": [
                    {"curve": "US", "tenor": "2Y", "side": -1},
                    {"curve": "US", "tenor": "5Y", "side": 1},
                    {"curve": "US", "tenor": "10Y", "side": -1},
                ],
            },
            {
                "id": "ca_2s10s_steepener",
                "name": "CA 2s10s Steepener",
                "structure_type": "spread",
                "legs": [
                    {"curve": "CA", "tenor": "2Y", "side": 1},
                    {"curve": "CA", "tenor": "10Y", "side": -1},
                ],
            },
            {
                "id": "us_2s10s_steepener",
                "name": "US 2s10s Steepener",
                "structure_type": "spread",
                "legs": [
                    {"curve": "US", "tenor": "2Y", "side": 1},
                    {"curve": "US", "tenor": "10Y", "side": -1},
                ],
            },
        ],
    }


# ------------------------------------------------------------------ Pricing Models
class RateLeg(BaseModel):
    curve: str = "US"
    tenor: str = "10Y"
    side: int = 1  # +1 = long bond / receive fixed, -1 = short bond / pay fixed
    custom_dv01: float | None = None


class PriceRequest(BaseModel):
    mode: str = "rates"  # "rates" | "bond"
    # Rates fields
    structure_type: str = "spread"  # spread | butterfly | box | custom
    legs: list[RateLeg] = Field(default_factory=list, max_length=12)
    target_dv01: float = 10_000.0
    horizon_months: int = 6
    fx_hedge: dict | None = None
    # Bond fields
    source: str = "manual"  # isin | cusip | manual
    identifier: str | None = Field(default=None, max_length=32)
    name: str | None = Field(default=None, max_length=160)
    orig_notional: float = 1_000_000.0
    active_factor: float = 1.0
    clean_price: float = 100.0
    coupon_pct: float = 4.5
    amort_pct_annual: float = 0.0
    mod_dur: float = 6.0
    convexity: float | None = None
    ytm_pct: float = 5.0
    bench_yield_pct: float | None = None
    hedge_future: str = "ZN=F"
    scenarios_bps: list[float] = Field(default_factory=lambda: [-150, -100, 0, 150], max_length=20)
    polymarket_slug: str | None = Field(default=None, max_length=120)


def _price_rates(req: PriceRequest) -> dict:
    from macro import TENOR_YEARS, curvepanel

    if not req.legs:
        raise HTTPException(400, "At least one rate leg is required")
    h_yr = max(1, req.horizon_months) / 12.0
    target = max(100.0, _sf(req.target_dv01, 10_000.0))

    # Assign DV01 weights per structure type
    n = len(req.legs)
    if req.structure_type == "butterfly" and n == 3:
        weights = [0.5, 1.0, 0.5]
    elif req.structure_type == "box" and n == 4:
        weights = [1.0, 1.0, 1.0, 1.0]
    else:
        weights = [1.0] * n

    panels: dict[str, dict] = {}
    for leg in req.legs:
        c = leg.curve.upper()
        if c not in panels:
            panels[c] = curvepanel(c)

    legs_out = []
    tot_carry_usd = 0.0
    tot_roll_usd = 0.0
    net_dv01 = 0.0

    for idx, leg in enumerate(req.legs):
        c = leg.curve.upper()
        p = panels[c]
        ytm = _tenor_val(p, leg.tenor)
        if ytm is None:
            raise HTTPException(400, f"Tenor {leg.tenor} unavailable on curve {c}")
        years = float(TENOR_YEARS.get(leg.tenor, 5.0))
        mod_dur = _par_mod_dur(ytm, years)
        side = 1 if leg.side >= 0 else -1
        abs_dv01 = float(leg.custom_dv01) if leg.custom_dv01 is not None else target * weights[idx]
        signed_dv01 = side * abs_dv01
        notional = abs_dv01 * 10_000.0 / max(0.05, mod_dur)

        fund_rate = _curve_funding_rate(p)
        pts = _latest_pts(p)
        y_rolled = _interp_yield(pts, max(0.25, years - h_yr))
        roll_yield_bp = ((ytm - y_rolled) * 100.0) if y_rolled is not None else 0.0

        carry_usd = side * notional * ((ytm - fund_rate) / 100.0) * h_yr
        roll_usd = signed_dv01 * roll_yield_bp
        total_leg_usd = carry_usd + roll_usd
        carry_bp = carry_usd / max(1.0, abs_dv01)
        roll_bp = side * roll_yield_bp

        tot_carry_usd += carry_usd
        tot_roll_usd += roll_usd
        net_dv01 += signed_dv01

        legs_out.append({
            "curve": c,
            "tenor": leg.tenor,
            "years": years,
            "side": side,
            "sideLabel": "Long / Rec" if side > 0 else "Short / Pay",
            "yieldPct": round(ytm, 3),
            "fundingPct": round(fund_rate, 3),
            "modDur": round(mod_dur, 2),
            "dv01": round(signed_dv01, 2),
            "notional": round(notional, 0),
            "carryBp": round(carry_bp, 1),
            "rollBp": round(roll_bp, 1),
            "totalBp": round(carry_bp + roll_bp, 1),
            "carryUsd": round(carry_usd, 0),
            "rollUsd": round(roll_usd, 0),
            "totalUsd": round(total_leg_usd, 0),
        })

    # Optional FX forward carry overlay (e.g. USD/CAD short-rate diff)
    fx_carry_usd = 0.0
    fx_info = None
    if req.fx_hedge and req.fx_hedge.get("enabled"):
        diff_pct = _short_rate_diff("US", "CA")
        hedge_pct = _sf(req.fx_hedge.get("hedge_pct"), 100.0) / 100.0
        us_notional = sum(l["notional"] for l in legs_out if l["curve"] == "US")
        fx_notional = us_notional * hedge_pct
        fx_carry_usd = fx_notional * (diff_pct / 100.0) * h_yr
        fx_info = {
            "pair": req.fx_hedge.get("pair", "USDCAD"),
            "spot": _live_yf_last("CAD=X", 1.38),
            "shortDiffPct": diff_pct,
            "notional": round(fx_notional, 0),
            "carryUsd": round(fx_carry_usd, 0),
        }

    total_carry_roll_usd = tot_carry_usd + tot_roll_usd + fx_carry_usd
    breakeven_bps = total_carry_roll_usd / max(1.0, target)

    # Historical aligned spread series (weighted yields in bps)
    date_sets = [set(p.get("dates") or []) for p in panels.values()]
    common_dates = sorted(set.intersection(*date_sets)) if date_sets else []
    date_idx = {c: {d: i for i, d in enumerate(p["dates"])} for c, p in panels.items()}
    tenor_idx = {c: {t["label"]: j for j, t in enumerate(p["tenors"])} for c, p in panels.items()}

    hist_dates = []
    hist_bps = []
    for d in common_dates[-1260:]:  # up to ~5Y
        val_bp = 0.0
        ok = True
        for idx, leg in enumerate(req.legs):
            c = leg.curve.upper()
            j = tenor_idx[c].get(leg.tenor)
            i = date_idx[c].get(d)
            if j is None or i is None:
                ok = False
                break
            v = panels[c]["values"][i][j]
            if v is None:
                ok = False
                break
            side = 1 if leg.side >= 0 else -1
            # Spread convention: positive = receiving legs yield higher minus paying legs
            val_bp += side * weights[idx] * float(v) * 100.0
        if ok:
            hist_dates.append(d)
            hist_bps.append(round(val_bp, 2))

    # Stats over 2Y window (~504 trading days)
    cur_level = hist_bps[-1] if hist_bps else 0.0
    w2y = hist_bps[-504:] if len(hist_bps) >= 20 else hist_bps
    if w2y:
        mean_2y = sum(w2y) / len(w2y)
        var_2y = sum((x - mean_2y) ** 2 for x in w2y) / max(1, len(w2y))
        std_2y = math.sqrt(var_2y)
        z_2y = (cur_level - mean_2y) / std_2y if std_2y > 1e-6 else 0.0
        pct_2y = sum(1 for x in w2y if x <= cur_level) / len(w2y) * 100.0
        min_2y, max_2y = min(w2y), max(w2y)
    else:
        mean_2y = std_2y = z_2y = pct_2y = min_2y = max_2y = 0.0

    def chg(days: int) -> float | None:
        if len(hist_bps) <= days:
            return None
        return round(cur_level - hist_bps[-1 - days], 1)

    # Daily vol & macro surprise proxy
    daily_diffs = [abs(hist_bps[i] - hist_bps[i - 1]) for i in range(1, len(hist_bps))][-252:]
    d1_sig = (sum(daily_diffs) / len(daily_diffs) * 1.253) if daily_diffs else 4.0  # approx sigma
    macro_risk = [
        {"event": "US CPI (+0.1% surprise)", "estSpreadBp": round(d1_sig * 1.35, 1), "estPnlUsd": round(d1_sig * 1.35 * target, 0)},
        {"event": "FOMC (+25bp hawkish shift)", "estSpreadBp": round(d1_sig * 1.8, 1), "estPnlUsd": round(d1_sig * 1.8 * target, 0)},
        {"event": "CA CPI (+0.1% surprise)", "estSpreadBp": round(d1_sig * 0.9, 1), "estPnlUsd": round(d1_sig * 0.9 * target, 0)},
        {"event": "BoC (hawkish surprise)", "estSpreadBp": round(d1_sig * 1.5, 1), "estPnlUsd": round(d1_sig * 1.5 * target, 0)},
        {"event": "1σ 5-Day Realized Move", "estSpreadBp": round(d1_sig * math.sqrt(5), 1), "estPnlUsd": round(d1_sig * math.sqrt(5) * target, 0)},
    ]

    # 2D Shock Matrix: parallel shift x spread shock
    par_shocks = [-50, -25, 0, 25, 50]
    spd_shocks = [-30, -15, 0, 15, 30]
    matrix = []
    for ps in par_shocks:
        row = []
        for ss in spd_shocks:
            pnl = (-net_dv01 * ps) + (target * ss)
            row.append(round(pnl, 0))
        matrix.append({"parallelBp": ps, "pnls": row})

    return {
        "mode": "rates",
        "structureType": req.structure_type,
        "targetDv01": round(target, 2),
        "netDv01": round(net_dv01, 2),
        "horizonMonths": req.horizon_months,
        "legs": legs_out,
        "fxHedge": fx_info,
        "summary": {
            "currentLevelBp": round(cur_level, 1),
            "carryUsd": round(tot_carry_usd, 0),
            "rollUsd": round(tot_roll_usd, 0),
            "fxCarryUsd": round(fx_carry_usd, 0),
            "totalCarryRollUsd": round(total_carry_roll_usd, 0),
            "totalCarryRollBp": round(total_carry_roll_usd / max(1.0, target), 1),
            "breakevenBp": round(breakeven_bps, 1),
            "mean2yBp": round(mean_2y, 1),
            "std2yBp": round(std_2y, 1),
            "zScore2y": round(z_2y, 2),
            "percentile2y": round(pct_2y, 1),
            "min2yBp": round(min_2y, 1),
            "max2yBp": round(max_2y, 1),
            "chg1mBp": chg(21),
            "chg3mBp": chg(63),
            "chg1yBp": chg(252),
        },
        "history": {
            "dates": hist_dates[-504:],
            "values": hist_bps[-504:],
        },
        "macroRisk": macro_risk,
        "shockMatrix": {
            "spreadShocks": spd_shocks,
            "rows": matrix,
        },
    }


def _price_bond(req: PriceRequest) -> dict:
    from macro import curvepanel

    bond_name = req.name or (req.identifier or "Manual Bond Term Sheet")
    clean_px = _sf(req.clean_price, 100.0)
    coupon_pct = _sf(req.coupon_pct, 4.5)
    ytm_pct = _sf(req.ytm_pct, 5.0)
    mod_dur = max(0.1, _sf(req.mod_dur, 6.0))
    active_factor = max(0.01, min(1.0, _sf(req.active_factor, 1.0)))
    amort_annual_pct = max(0.0, _sf(req.amort_pct_annual, 0.0))
    orig_notional = max(1_000.0, _sf(req.orig_notional, 1_000_000.0))
    convexity = _sf(req.convexity, mod_dur * mod_dur * 1.15) if req.convexity is not None else mod_dur * mod_dur * 1.15
    source_label = "Manual Input"

    if req.source == "isin" and req.identifier:
        from bond_quotes import isin_quote
        try:
            q = isin_quote(req.identifier.strip().upper())
        except HTTPException:
            raise HTTPException(404, f"ISIN {req.identifier} was not found in the live API")
        bond_name = q.get("name") or req.identifier.upper()
        clean_px = _sf(q.get("mid") or q.get("last") or q.get("ask") or q.get("bid"), clean_px)
        coupon_pct = _sf(q.get("coupon"), coupon_pct)
        ytm_pct = _sf(q.get("ytm"), ytm_pct)
        mod_dur = max(0.1, _sf(q.get("modDuration") or q.get("duration"), mod_dur))
        source_label = f"Live ISIN ({req.identifier.upper()})"
    elif req.source == "cusip" and req.identifier:
        from bonds import detail as ust_detail
        try:
            q = ust_detail(req.identifier.strip().upper())
        except Exception:
            raise HTTPException(404, f"CUSIP {req.identifier} was not found in the live API")
        bond_name = q.get("name") or req.identifier.upper()
        clean_px = _sf(q.get("price"), clean_px)
        coupon_pct = _sf(q.get("coupon"), coupon_pct)
        ytm_pct = _sf(q.get("ytm"), ytm_pct)
        mod_dur = max(0.1, _sf(q.get("modDur") or q.get("duration"), mod_dur))
        source_label = f"Live CUSIP ({req.identifier.upper()})"

    # Benchmark yield (US 10Y live fallback)
    bench_yld = req.bench_yield_pct
    if bench_yld is None:
        try:
            us_p = curvepanel("US")
            bench_yld = _tenor_val(us_p, "10Y") or 4.25
        except Exception:
            bench_yld = 4.25
    spread_bps = (ytm_pct - bench_yld) * 100.0

    # Position & DV01
    active_notional = orig_notional * active_factor
    capital_outlay = active_notional * (clean_px / 100.0)
    bond_dv01 = capital_outlay * mod_dur / 10_000.0

    # Futures hedge
    hedge_info = None
    if req.hedge_future and req.hedge_future in FUTURES_META:
        fm = FUTURES_META[req.hedge_future]
        fpx = _live_yf_last(req.hedge_future, 100.0)
        dv01_ct = fm["notional"] * (fpx / 100.0) * fm["ctd_dur"] / 10_000.0
        exact_ratio = bond_dv01 / max(1.0, dv01_ct)
        contracts = int(round(exact_ratio))
        residual_dv01 = bond_dv01 - contracts * dv01_ct
        hedge_info = {
            "symbol": req.hedge_future,
            "name": fm["name"],
            "price": fpx,
            "ctdDur": fm["ctd_dur"],
            "dv01PerContract": round(dv01_ct, 2),
            "exactRatio": round(exact_ratio, 2),
            "contracts": contracts,
            "notionalUsd": round(contracts * fm["notional"] * (fpx / 100.0), 0),
            "marginUsd": round(contracts * fm["margin"], 0),
            "residualDv01": round(residual_dv01, 2),
        }

    # Dynamic FX forward hedge
    h_months = max(3, int(req.horizon_months))
    h_halves = max(1, int(round(h_months / 6)))
    fx_enabled = bool(req.fx_hedge and req.fx_hedge.get("enabled"))
    fx_short_diff = _short_rate_diff("US", "CA") if fx_enabled else 0.0
    fx_hedge_pct = _sf(req.fx_hedge.get("hedge_pct"), 100.0) / 100.0 if fx_enabled else 0.0
    fx_dynamic = bool(req.fx_hedge.get("dynamic_amort", True)) if fx_enabled else False
    fx_info = None
    if fx_enabled:
        fx_notional = capital_outlay * fx_hedge_pct
        fx_info = {
            "pair": req.fx_hedge.get("pair", "USDCAD"),
            "spot": _live_yf_last("CAD=X", 1.38),
            "initialNotional": round(fx_notional, 0),
            "shortDiffPct": fx_short_diff,
            "dynamicAmort": fx_dynamic,
            "annualCarryUsd": round(fx_notional * (fx_short_diff / 100.0), 0),
        }

    # Semi-annual cash-flow & pull-to-par schedule (8 halves = 4 years)
    amort_half = orig_notional * (amort_annual_pct / 100.0) / 2.0
    schedule = []
    cur_notional = active_notional
    cum_cash = 0.0
    cum_carry_profit = 0.0
    horizon_carry_profit = 0.0
    horizon_cash_payout = 0.0

    for k in range(1, 9):
        if cur_notional <= 0.01:
            break
        prin_pay = min(cur_notional, amort_half)
        cpn_pay = cur_notional * (coupon_pct / 100.0) / 2.0
        # Pull-to-par profit on amortized principal
        prin_profit = prin_pay * (1.0 - clean_px / 100.0)
        fx_notional_k = (cur_notional * (clean_px / 100.0) if fx_dynamic else capital_outlay) * fx_hedge_pct
        fx_carry_k = fx_notional_k * (fx_short_diff / 100.0) / 2.0 if fx_enabled else 0.0
        total_cash = prin_pay + cpn_pay
        econ_profit = prin_profit + cpn_pay + fx_carry_k
        cum_cash += total_cash
        cum_carry_profit += econ_profit
        if k <= h_halves:
            horizon_carry_profit += econ_profit
            horizon_cash_payout += total_cash
        end_notional = cur_notional - prin_pay
        schedule.append({
            "period": f"H{((k - 1) % 2) + 1} +{k * 6}M",
            "startingNotional": round(cur_notional, 0),
            "principalAmort": round(prin_pay, 0),
            "principalProfit": round(prin_profit, 0),
            "couponPayout": round(cpn_pay, 0),
            "fxCarry": round(fx_carry_k, 0),
            "totalCashPayout": round(total_cash, 0),
            "economicCarryProfit": round(econ_profit, 0),
            "endingNotional": round(end_notional, 0),
            "cumCashPayout": round(cum_cash, 0),
            "cumCarryProfit": round(cum_carry_profit, 0),
        })
        cur_notional = end_notional

    # Scale for non-multiple-of-6 horizon (e.g. 3M)
    if h_months < 6:
        scale = h_months / 6.0
        horizon_carry_profit *= scale
        horizon_cash_payout *= scale

    # Scenario table
    scenarios = []
    for ds in req.scenarios_bps:
        dy = ds / 10_000.0
        px_chg_pct = (-mod_dur * dy) + 0.5 * convexity * (dy ** 2)
        new_px = clean_px * (1.0 + px_chg_pct)
        spread_pnl = capital_outlay * px_chg_pct
        total_pnl = horizon_carry_profit + spread_pnl
        ret_pct = (total_pnl / max(1.0, capital_outlay)) * 100.0
        lbl = "Bull Case" if ds < -100 else "Base Case" if ds < 0 else "Flat Spread" if ds == 0 else "Bear Case"
        scenarios.append({
            "label": lbl,
            "spreadDeltaBp": ds,
            "priceChangePct": round(px_chg_pct * 100.0, 2),
            "newPrice": round(new_px, 2),
            "spreadPnlUsd": round(spread_pnl, 0),
            "carryProfitUsd": round(horizon_carry_profit, 0),
            "totalPnlUsd": round(total_pnl, 0),
            "totalReturnPct": round(ret_pct, 2),
        })

    breakeven_widening_bp = horizon_carry_profit / max(1.0, bond_dv01)

    # Optional live Polymarket catalyst
    catalyst = None
    if req.polymarket_slug:
        slug = req.polymarket_slug.strip()
        if _SLUG_RE.fullmatch(slug):
            try:
                from polymarket import event_detail
                ev = event_detail(slug)
                if ev:
                    catalyst = {
                        "title": ev.get("title"),
                        "slug": slug,
                        "markets": (ev.get("markets") or [])[:5],
                    }
            except Exception:
                catalyst = None

    return {
        "mode": "bond",
        "sourceLabel": source_label,
        "name": bond_name,
        "identifier": req.identifier,
        "horizonMonths": h_months,
        "position": {
            "origNotional": round(orig_notional, 0),
            "activeFactor": round(active_factor, 4),
            "activeNotional": round(active_notional, 0),
            "cleanPrice": round(clean_px, 3),
            "capitalOutlay": round(capital_outlay, 0),
            "couponPct": round(coupon_pct, 3),
            "amortAnnualPct": round(amort_annual_pct, 2),
            "ytmPct": round(ytm_pct, 3),
            "benchYieldPct": round(bench_yld, 3),
            "spreadBps": round(spread_bps, 0),
            "modDur": round(mod_dur, 2),
            "convexity": round(convexity, 2),
            "bondDv01": round(bond_dv01, 2),
        },
        "futuresHedge": hedge_info,
        "fxHedge": fx_info,
        "summary": {
            "horizonCashPayout": round(horizon_cash_payout, 0),
            "horizonCarryProfit": round(horizon_carry_profit, 0),
            "horizonCarryPct": round(horizon_carry_profit / max(1.0, capital_outlay) * 100.0, 2),
            "breakevenWideningBp": round(breakeven_widening_bp, 1),
        },
        "scenarios": scenarios,
        "schedule": schedule,
        "catalyst": catalyst,
    }


@router.post("/price")
def price_trade(req: PriceRequest):
    if req.mode == "bond":
        return _price_bond(req)
    return _price_rates(req)


# ------------------------------------------------------------------ Paper Blotter
def _load_blotter() -> list[dict]:
    if not BLOTTER_PATH.is_file():
        seeded = _seed_blotter()
        _save_blotter(seeded)
        return seeded
    try:
        data = json.loads(BLOTTER_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_blotter(trades: list[dict]) -> None:
    _atomic_write_json(BLOTTER_PATH, trades)


def _seed_blotter() -> list[dict]:
    """Seed with 2 live curve trades using historical curvepanel dates (no unverified/fake bonds)."""
    today = date.today()
    entry_date = (today - timedelta(days=14)).isoformat()
    seeds = [
        {
            "id": "seed-us-ca-2s10s-box",
            "title": "US–CA 2s10s Curve Box",
            "mode": "rates",
            "structure_type": "box",
            "thesis": "Receive CA 2s10s steepening vs. pay US 2s10s on diverging BoC vs. Fed cutting cycles and Canadian housing/growth sensitivity.",
            "catalyst": "BoC Rate Decision & US CPI",
            "status": "open",
            "entryDate": entry_date,
            "targetDv01": 10_000.0,
            "entryLevelBp": None,
            "targetBp": 15.0,
            "stopBp": -10.0,
            "realizedPnlUsd": 0.0,
            "legs": [
                {"curve": "CA", "tenor": "10Y", "side": 1},
                {"curve": "CA", "tenor": "2Y", "side": -1},
                {"curve": "US", "tenor": "10Y", "side": -1},
                {"curve": "US", "tenor": "2Y", "side": 1},
            ],
        },
        {
            "id": "seed-us-2s5s10s-fly",
            "title": "US 2s5s10s Belly Rich/Cheap Fly",
            "mode": "rates",
            "structure_type": "butterfly",
            "thesis": "Long 5Y belly vs. 2Y and 10Y wings to capture positive roll-down and belly cheapness around neutral-rate repricing.",
            "catalyst": "5Y Treasury Auction & FOMC Minutes",
            "status": "open",
            "entryDate": entry_date,
            "targetDv01": 10_000.0,
            "entryLevelBp": None,
            "targetBp": 10.0,
            "stopBp": -8.0,
            "realizedPnlUsd": 0.0,
            "legs": [
                {"curve": "US", "tenor": "2Y", "side": -1},
                {"curve": "US", "tenor": "5Y", "side": 1},
                {"curve": "US", "tenor": "10Y", "side": -1},
            ],
        },
    ]
    # Populate entryLevelBp from live history if available
    try:
        for t in seeds:
            pr = _price_rates(PriceRequest(
                mode="rates",
                structure_type=t["structure_type"],
                legs=[RateLeg(**l) for l in t["legs"]],
                target_dv01=t["targetDv01"],
                horizon_months=6,
            ))
            vals = pr["history"]["values"]
            if len(vals) > 10:
                t["entryLevelBp"] = round(vals[-10], 1)
            elif vals:
                t["entryLevelBp"] = round(vals[0], 1)
    except Exception:
        pass
    return seeds


def _reprice_trade(t: dict) -> dict:
    out = dict(t)
    if t.get("status") == "closed":
        out["currentLevelBp"] = t.get("closeLevelBp", t.get("entryLevelBp"))
        out["moveBp"] = round((out["currentLevelBp"] or 0) - (t.get("entryLevelBp") or 0), 1)
        out["carryPnlUsd"] = 0.0
        out["mtmPnlUsd"] = 0.0
        out["totalPnlUsd"] = round(_sf(t.get("realizedPnlUsd")), 0)
        return out

    mode = t.get("mode", "rates")
    dv01 = _sf(t.get("targetDv01"), 10_000.0)
    if mode == "rates":
        try:
            pr = _price_rates(PriceRequest(
                mode="rates",
                structure_type=t.get("structure_type", "spread"),
                legs=[RateLeg(**l) for l in t.get("legs", [])],
                target_dv01=dv01,
                horizon_months=6,
            ))
            cur = pr["summary"]["currentLevelBp"]
            entry = t.get("entryLevelBp")
            if entry is None:
                entry = cur
            move_bp = cur - entry
            days_open = max(0, (date.today() - date.fromisoformat(t.get("entryDate", date.today().isoformat()))).days)
            daily_carry = pr["summary"]["totalCarryRollUsd"] / 182.5
            carry_pnl = daily_carry * days_open
            mtm_pnl = move_bp * dv01
            out["currentLevelBp"] = round(cur, 1)
            out["entryLevelBp"] = round(entry, 1)
            out["moveBp"] = round(move_bp, 1)
            out["dailyCarryUsd"] = round(daily_carry, 0)
            out["carryPnlUsd"] = round(carry_pnl, 0)
            out["mtmPnlUsd"] = round(mtm_pnl, 0)
            out["totalPnlUsd"] = round(mtm_pnl + carry_pnl, 0)
            out["netDv01"] = pr["netDv01"]
        except Exception:
            out["repriceError"] = "Live repricing unavailable"
            out["totalPnlUsd"] = 0.0
    else:
        entry_px = _sf(t.get("entryPrice"), 100.0)
        cur_px = entry_px
        out["currentLevelBp"] = round(cur_px, 2)
        out["entryLevelBp"] = round(entry_px, 2)
        out["moveBp"] = 0.0
        out["carryPnlUsd"] = 0.0
        out["mtmPnlUsd"] = 0.0
        out["totalPnlUsd"] = 0.0
    return out


@router.get("/blotter")
def get_blotter():
    trades = _load_blotter()
    repriced = [_reprice_trade(t) for t in trades]
    open_trades = [t for t in repriced if t.get("status") == "open"]
    closed_trades = [t for t in repriced if t.get("status") == "closed"]
    return {
        "asOf": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "openCount": len(open_trades),
            "closedCount": len(closed_trades),
            "netDv01": round(sum(_sf(t.get("netDv01")) for t in open_trades), 2),
            "unrealizedPnlUsd": round(sum(_sf(t.get("totalPnlUsd")) for t in open_trades), 0),
            "realizedPnlUsd": round(sum(_sf(t.get("realizedPnlUsd")) for t in closed_trades), 0),
            "dailyCarryUsd": round(sum(_sf(t.get("dailyCarryUsd")) for t in open_trades), 0),
        },
        "trades": repriced,
    }


class BlotterCreate(BaseModel):
    title: str = Field(..., max_length=160)
    mode: str = "rates"
    structure_type: str = "spread"
    thesis: str = Field("", max_length=2000)
    catalyst: str = Field("", max_length=240)
    targetDv01: float = 10_000.0
    entryLevelBp: float | None = None
    entryPrice: float | None = None
    targetBp: float = 15.0
    stopBp: float = -10.0
    legs: list[dict] = Field(default_factory=list, max_length=12)
    bondSpec: dict | None = None


@router.post("/blotter")
def create_blotter_trade(body: BlotterCreate, request: Request):
    _require_local(request)
    trades = _load_blotter()
    if len(trades) >= 200:
        raise HTTPException(400, "Blotter limit reached (200 trades)")
    if len(ideas) >= 200:
        raise HTTPException(400, "Saved ideas limit reached (200 ideas)")
    rec = {
        "id": uuid.uuid4().hex[:10],
        "title": body.title.strip() or "Untitled Trade",
        "mode": body.mode,
        "structure_type": body.structure_type,
        "thesis": body.thesis.strip(),
        "catalyst": body.catalyst.strip(),
        "status": "open",
        "entryDate": date.today().isoformat(),
        "targetDv01": body.targetDv01,
        "entryLevelBp": body.entryLevelBp,
        "entryPrice": body.entryPrice,
        "targetBp": body.targetBp,
        "stopBp": body.stopBp,
        "realizedPnlUsd": 0.0,
        "legs": body.legs,
        "bondSpec": body.bondSpec,
    }
    trades.insert(0, rec)
    _save_blotter(trades)
    return _reprice_trade(rec)


@router.post("/blotter/{trade_id}/close")
def close_blotter_trade(trade_id: str, request: Request):
    _require_local(request)
    trades = _load_blotter()
    for t in trades:
        if t["id"] == trade_id:
            rep = _reprice_trade(t)
            t["status"] = "closed"
            t["closeDate"] = date.today().isoformat()
            t["closeLevelBp"] = rep.get("currentLevelBp")
            t["realizedPnlUsd"] = rep.get("totalPnlUsd", 0.0)
            _save_blotter(trades)
            return t
    raise HTTPException(404, "Trade not found")


@router.delete("/blotter/{trade_id}")
def delete_blotter_trade(trade_id: str, request: Request):
    _require_local(request)
    trades = _load_blotter()
    new_trades = [t for t in trades if t["id"] != trade_id]
    if len(new_trades) == len(trades):
        raise HTTPException(404, "Trade not found")
    _save_blotter(new_trades)
    return {"deleted": trade_id}


# ------------------------------------------------------------------ Saved Trade Ideas
def _load_ideas() -> list[dict]:
    if not IDEAS_PATH.is_file():
        return []
    try:
        data = json.loads(IDEAS_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_ideas(ideas: list[dict]) -> None:
    _atomic_write_json(IDEAS_PATH, ideas)


class IdeaSave(BaseModel):
    id: str | None = Field(default=None, max_length=32)
    title: str = Field(..., max_length=160)
    mode: str = "rates"
    status: str = Field("Watching", max_length=32)
    thesis: str = Field("", max_length=2000)
    catalyst: str = Field("", max_length=240)
    tags: list[str] = Field(default_factory=list, max_length=10)
    payload: dict = Field(default_factory=dict)
    snapshot: dict = Field(default_factory=dict)


@router.get("/ideas")
def list_ideas():
    ideas = _load_ideas()
    return {"ideas": ideas, "count": len(ideas)}


@router.post("/ideas")
def save_idea(body: IdeaSave, request: Request):
    _require_local(request)
    ideas = _load_ideas()
    now_iso = datetime.now(timezone.utc).isoformat()
    clean_tags = [t.strip() for t in body.tags if str(t).strip()][:8]
    if body.id:
        for idx, it in enumerate(ideas):
            if it.get("id") == body.id:
                updated = {
                    **it,
                    "title": body.title.strip() or it.get("title") or "Untitled Idea",
                    "mode": body.mode,
                    "status": body.status or "Watching",
                    "thesis": body.thesis.strip(),
                    "catalyst": body.catalyst.strip(),
                    "tags": clean_tags,
                    "payload": body.payload,
                    "snapshot": body.snapshot,
                    "updatedAt": now_iso,
                }
                ideas[idx] = updated
                _save_ideas(ideas)
                return updated
    if len(ideas) >= 200:
        raise HTTPException(400, "Saved ideas limit reached (200 ideas)")
    rec = {
        "id": uuid.uuid4().hex[:10],
        "title": body.title.strip() or "Untitled Idea",
        "mode": body.mode,
        "status": body.status or "Watching",
        "thesis": body.thesis.strip(),
        "catalyst": body.catalyst.strip(),
        "tags": clean_tags,
        "payload": body.payload,
        "snapshot": body.snapshot,
        "createdAt": now_iso,
        "updatedAt": now_iso,
    }
    ideas.insert(0, rec)
    _save_ideas(ideas)
    return rec


@router.delete("/ideas/{idea_id}")
def delete_idea(idea_id: str, request: Request):
    _require_local(request)
    ideas = _load_ideas()
    new_ideas = [it for it in ideas if it.get("id") != idea_id]
    if len(new_ideas) == len(ideas):
        raise HTTPException(404, "Idea not found")
    _save_ideas(new_ideas)
    return {"deleted": idea_id}


# ------------------------------------------------------------------ XLSX / PPTX Export
class ExportTradeRequest(BaseModel):
    format: str = "xlsx"  # xlsx | pptx
    title: str = "Trade Idea"
    thesis: str = ""
    mode: str = "rates"
    pricing: dict


def _build_xlsx(req: ExportTradeRequest) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill

    wb = Workbook()
    ws = wb.active
    ws.title = "Trade Summary"
    hdr_fill = PatternFill("solid", fgColor="102A43")
    hdr_font = Font(color="FFFFFF", bold=True)

    ws.append(["Trade Idea", _safe_cell(req.title)])
    ws.append(["Thesis", _safe_cell(req.thesis)])
    ws.append(["Mode", _safe_cell(req.mode.upper())])
    ws.append(["As Of", date.today().isoformat()])
    ws.append([])

    p = req.pricing
    if req.mode == "bond":
        pos = p.get("position") or {}
        summ = p.get("summary") or {}
        ws.append(["Metric", "Value"])
        ws["A6"].fill = hdr_fill; ws["B6"].fill = hdr_fill
        ws["A6"].font = hdr_font; ws["B6"].font = hdr_font
        for k, v in [
            ("Bond", _safe_cell(p.get("name"))),
            ("Source", _safe_cell(p.get("sourceLabel"))),
            ("Active Notional", pos.get("activeNotional")),
            ("Clean Price (%)", pos.get("cleanPrice")),
            ("Capital Outlay ($)", pos.get("capitalOutlay")),
            ("Bond DV01 ($/bp)", pos.get("bondDv01")),
            ("YTM (%)", pos.get("ytmPct")),
            ("Benchmark Spread (bp)", pos.get("spreadBps")),
            ("Horizon Carry + Pull-to-Par ($)", summ.get("horizonCarryProfit")),
            ("Horizon Carry Return (%)", summ.get("horizonCarryPct")),
            ("Breakeven Widening (bp)", summ.get("breakevenWideningBp")),
        ]:
            ws.append([k, v])

        ws2 = wb.create_sheet("Cash Flows")
        ws2.append(["Period", "Start Notional", "Principal Amort", "Pull-to-Par Profit", "Coupon", "FX Carry", "Total Cash", "Econ Carry Profit"])
        for c in ws2[1]:
            c.fill = hdr_fill; c.font = hdr_font
        for r in (p.get("schedule") or [])[:40]:
            ws2.append([
                _safe_cell(r["period"]), r["startingNotional"], r["principalAmort"],
                r["principalProfit"], r["couponPayout"], r["fxCarry"],
                r["totalCashPayout"], r["economicCarryProfit"],
            ])

        ws3 = wb.create_sheet("Scenarios")
        ws3.append(["Scenario", "Spread Delta (bp)", "Price Chg (%)", "New Price", "Spread P&L ($)", "Carry Profit ($)", "Total P&L ($)", "Return (%)"])
        for c in ws3[1]:
            c.fill = hdr_fill; c.font = hdr_font
        for s in (p.get("scenarios") or [])[:20]:
            ws3.append([
                _safe_cell(s["label"]), s["spreadDeltaBp"], s["priceChangePct"], s["newPrice"],
                s["spreadPnlUsd"], s["carryProfitUsd"], s["totalPnlUsd"], s["totalReturnPct"],
            ])
    else:
        summ = p.get("summary") or {}
        ws.append(["Metric", "Value"])
        ws["A6"].fill = hdr_fill; ws["B6"].fill = hdr_fill
        ws["A6"].font = hdr_font; ws["B6"].font = hdr_font
        for k, v in [
            ("Structure", _safe_cell(p.get("structureType"))),
            ("Current Level (bp)", summ.get("currentLevelBp")),
            ("2Y Z-Score", summ.get("zScore2y")),
            ("2Y Percentile", summ.get("percentile2y")),
            ("Target DV01 ($/bp)", p.get("targetDv01")),
            ("Net DV01 ($/bp)", p.get("netDv01")),
            ("Horizon Carry ($)", summ.get("carryUsd")),
            ("Horizon Roll-Down ($)", summ.get("rollUsd")),
            ("Total Carry + Roll ($)", summ.get("totalCarryRollUsd")),
            ("Breakeven Move (bp)", summ.get("breakevenBp")),
        ]:
            ws.append([k, v])

        ws2 = wb.create_sheet("Legs & Carry")
        ws2.append(["Curve", "Tenor", "Side", "Yield (%)", "Funding (%)", "Mod Dur", "DV01 ($)", "Notional ($)", "Carry ($)", "Roll ($)", "Total ($)"])
        for c in ws2[1]:
            c.fill = hdr_fill; c.font = hdr_font
        for l in (p.get("legs") or [])[:12]:
            ws2.append([
                _safe_cell(l["curve"]), _safe_cell(l["tenor"]), _safe_cell(l["sideLabel"]), l["yieldPct"], l["fundingPct"],
                l["modDur"], l["dv01"], l["notional"], l["carryUsd"], l["rollUsd"], l["totalUsd"],
            ])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _build_pptx(req: ExportTradeRequest) -> bytes:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.util import Inches, Pt

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    slide = prs.slides.add_slide(prs.slide_layouts[6])

    # Header bar
    bar = slide.shapes.add_shape(1, Inches(0), Inches(0), Inches(13.333), Inches(1.1))
    bar.fill.solid()
    bar.fill.fore_color.rgb = RGBColor(16, 42, 67)
    bar.line.fill.background()

    tb = slide.shapes.add_textbox(Inches(0.5), Inches(0.22), Inches(12.3), Inches(0.7))
    tf = tb.text_frame
    p0 = tf.paragraphs[0]
    p0.text = f"{req.title}  |  S&T Trade Tear Sheet"
    p0.font.size = Pt(24)
    p0.font.bold = True
    p0.font.color.rgb = RGBColor(255, 255, 255)

    # Thesis box
    th = slide.shapes.add_textbox(Inches(0.5), Inches(1.35), Inches(12.3), Inches(0.9))
    th.text_frame.word_wrap = True
    tp = th.text_frame.paragraphs[0]
    tp.text = req.thesis or f"Structured {req.mode.upper()} trade generated from GoodWill Fixed Income Desk ({date.today().isoformat()})."
    tp.font.size = Pt(14)
    tp.font.color.rgb = RGBColor(30, 41, 59)

    p = req.pricing
    summ = p.get("summary") or {}
    lines = []
    if req.mode == "bond":
        pos = p.get("position") or {}
        lines.append(f"Instrument: {p.get('name')} ({p.get('sourceLabel')})")
        lines.append(f"Capital Outlay: ${pos.get('capitalOutlay', 0):,.0f}   |   Bond DV01: ${pos.get('bondDv01', 0):,.0f}/bp   |   Spread: {pos.get('spreadBps', 0):.0f} bp")
        lines.append(f"Horizon Carry + Pull-to-Par: ${summ.get('horizonCarryProfit', 0):,.0f} ({summ.get('horizonCarryPct', 0):.2f}%)   |   Breakeven Widening: +{summ.get('breakevenWideningBp', 0):.1f} bp")
        if p.get("futuresHedge"):
            fh = p["futuresHedge"]
            lines.append(f"UST Hedge: Short {fh.get('contracts')}x {fh.get('symbol')} (Ratio {fh.get('exactRatio')}, Residual DV01 ${fh.get('residualDv01'):,.0f})")
        lines.append("")
        lines.append("Scenarios:")
        for s in (p.get("scenarios") or []):
            lines.append(f"  {s['label']} ({s['spreadDeltaBp']:+.0f} bp):  Total P&L ${s['totalPnlUsd']:+,.0f} ({s['totalReturnPct']:+.2f}%)  |  New Price {s['newPrice']:.2f}")
    else:
        lines.append(f"Structure: {str(p.get('structureType', '')).upper()}   |   Level: {summ.get('currentLevelBp', 0):.1f} bp   |   2Y Z-Score: {summ.get('zScore2y', 0):.2f} ({summ.get('percentile2y', 0):.0f}th %ile)")
        lines.append(f"Target DV01: ${p.get('targetDv01', 0):,.0f}/bp   |   Net DV01: ${p.get('netDv01', 0):,.0f}/bp   |   Carry + Roll: ${summ.get('totalCarryRollUsd', 0):+,.0f} ({summ.get('breakevenBp', 0):+.1f} bp breakeven)")
        lines.append("")
        lines.append("Legs:")
        for l in (p.get("legs") or []):
            lines.append(f"  {l['sideLabel']} {l['curve']} {l['tenor']}:  Yld {l['yieldPct']:.2f}%  |  Notional ${l['notional']:,.0f}  |  DV01 ${l['dv01']:+,.0f}  |  Carry+Roll ${l['totalUsd']:+,.0f}")

    body = slide.shapes.add_textbox(Inches(0.5), Inches(2.4), Inches(12.3), Inches(4.5))
    body.text_frame.word_wrap = True
    for i, ln in enumerate(lines):
        para = body.text_frame.paragraphs[0] if i == 0 else body.text_frame.add_paragraph()
        para.text = ln
        para.font.size = Pt(14)
        para.space_after = Pt(8)

    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


@router.post("/export")
def export_trade(req: ExportTradeRequest):
    if req.format == "pptx":
        raw = _build_pptx(req)
        return Response(
            raw,
            media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            headers={"Content-Disposition": 'attachment; filename="trade-idea.pptx"'},
        )
    raw = _build_xlsx(req)
    return Response(
        raw,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="trade-idea.xlsx"'},
    )


def prewarm() -> None:
    import threading
    def _run():
        try:
            get_universe()
        except Exception:
            pass
        try:
            get_blotter()
        except Exception:
            pass
    threading.Thread(target=_run, daemon=True, name="structurer-prewarm").start()

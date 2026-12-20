"""Bond Lab & Strategy Comparator: Barbell vs Bullet vs Ladder, KRD, Scenario Matrix & Horizon Calculator."""
from __future__ import annotations

from datetime import date, timedelta
import math

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter(prefix="/api/lab")
KRD_PILLARS = [2.0, 5.0, 10.0, 20.0, 30.0]

SCENARIOS = [
    ("Parallel -100 bp", lambda t: -100.0),
    ("Parallel -50 bp", lambda t: -50.0),
    ("Parallel +50 bp", lambda t: 50.0),
    ("Parallel +100 bp", lambda t: 100.0),
    ("Bull Steepener (-75bp 2Y / -15bp 30Y)", lambda t: -75.0 + 60.0 * min(1.0, max(0.0, (t - 2.0) / 28.0))),
    ("Bear Steepener (+15bp 2Y / +75bp 30Y)", lambda t: 15.0 + 60.0 * min(1.0, max(0.0, (t - 2.0) / 28.0))),
    ("Bull Flattener (-15bp 2Y / -75bp 30Y)", lambda t: -15.0 - 60.0 * min(1.0, max(0.0, (t - 2.0) / 28.0))),
    ("Bear Flattener (+75bp 2Y / +15bp 30Y)", lambda t: 75.0 - 60.0 * min(1.0, max(0.0, (t - 2.0) / 28.0))),
    ("Butterfly Belly (+35bp 5Y / -15bp wings)", lambda t: -15.0 + 50.0 * max(0.0, 1.0 - abs(t - 5.0) / 5.0)),
]


def _tent_weight(t: float, pillar: float) -> float:
    idx = KRD_PILLARS.index(pillar)
    if idx == 0 and t <= pillar:
        return 1.0
    if idx == len(KRD_PILLARS) - 1 and t >= pillar:
        return 1.0
    lo = KRD_PILLARS[idx - 1] if idx > 0 else -1e9
    hi = KRD_PILLARS[idx + 1] if idx < len(KRD_PILLARS) - 1 else 1e9
    if t <= lo or t >= hi:
        return 0.0
    if t <= pillar:
        return (t - lo) / (pillar - lo)
    return (hi - t) / (hi - pillar)


def _synth_flows(years: float, coupon_pct: float, ytm_pct: float):
    """Semiannual cash flows [(t_years, amount)] for a par-100 bond."""
    n = max(1, int(round(years * 2)))
    rem = years - (n - 1) * 0.5
    if rem <= 0.01:
        rem = 0.5
    cpn = coupon_pct / 2.0
    flows = []
    for k in range(n):
        t = rem + 0.5 * k
        amt = cpn + (100.0 if k == n - 1 else 0.0)
        flows.append((t, amt))
    return flows


def _pv_flows(flows, ytm_pct: float, shift_fn=None) -> float:
    total = 0.0
    for t, amt in flows:
        dy = (shift_fn(t) / 1e4) if shift_fn else 0.0
        y = max(-0.04, ytm_pct / 100.0 + dy)
        total += amt / ((1.0 + y / 2.0) ** (t * 2.0))
    return total


def _bond_metrics(years: float, coupon_pct: float, ytm_pct: float):
    flows = _synth_flows(years, coupon_pct, ytm_pct)
    p0 = _pv_flows(flows, ytm_pct)
    p_up = _pv_flows(flows, ytm_pct, lambda _: 1.0)
    p_dn = _pv_flows(flows, ytm_pct, lambda _: -1.0)
    mod_dur = (p_dn - p_up) / (2.0 * p0 * 0.0001)
    conv = (p_up + p_dn - 2.0 * p0) / (p0 * (0.0001 ** 2))
    krd = {}
    for pil in KRD_PILLARS:
        pu = _pv_flows(flows, ytm_pct, lambda t, p=pil: _tent_weight(t, p))
        pd_ = _pv_flows(flows, ytm_pct, lambda t, p=pil: -_tent_weight(t, p))
        krd[str(int(pil)) + "Y"] = round((pd_ - pu) / (2.0 * p0 * 0.0001), 3)
    return {"p0": p0, "modDur": mod_dur, "conv": conv, "dv01": p0 * mod_dur * 0.0001, "krd": krd, "flows": flows}


def _live_notes_bonds() -> list[dict]:
    try:
        from screener import universe
        uni, _ = universe("us", "ust")
        rows = [
            r for r in uni.get("rows", [])
            if r.get("sec") in ("Note", "Bond") and r["v"].get("years") and r["v"].get("ytm") is not None and r["v"].get("duration")
        ]
        if len(rows) >= 8:
            return rows
    except Exception:
        pass
    # Synthetic fallback if offline
    return [
        {"s": f"SYNTH{yr}Y", "n": f"UST {yr}Y Benchmark", "sec": "Note" if yr <= 10 else "Bond", "fam": "On the run",
         "v": {"years": float(yr), "ytm": 3.8 + 0.03 * yr, "coupon": 3.75 + 0.03 * yr, "duration": yr * 0.82, "price": 99.5}}
        for yr in (1, 2, 3, 5, 7, 10, 20, 30)
    ]


class LegIn(BaseModel):
    cusip: str
    weight: float


class StrategyIn(BaseModel):
    name: str
    legs: list[LegIn]


class CompareReq(BaseModel):
    strategies: list[StrategyIn]


class CalcReq(BaseModel):
    years: float = 10.0
    coupon: float = 4.25
    ytm: float | None = 4.35
    price: float | None = None
    face: float = 100000.0
    horizonMonths: int = 12
    reinvestRate: float = 4.0
    exitYield: float = 4.10


@router.get("/presets")
def presets(target_dur: float = 6.0):
    """Build duration-matched Bullet, Barbell, and Ladder portfolios from live US Treasuries."""
    target_dur = max(1.5, min(15.0, float(target_dur)))
    rows = _live_notes_bonds()
    otr = [r for r in rows if r.get("fam") == "On the run"]
    pool = otr if len(otr) >= 5 else rows

    bullet_leg = min(pool, key=lambda r: abs(r["v"]["duration"] - target_dur))
    d_target = bullet_leg["v"]["duration"]

    short_leg = min((r for r in pool if r["v"]["duration"] < d_target - 0.8), key=lambda r: abs(r["v"]["duration"] - 1.9), default=min(pool, key=lambda r: r["v"]["duration"]))
    long_leg = max((r for r in pool if r["v"]["duration"] > d_target + 0.8), key=lambda r: r["v"]["duration"], default=max(pool, key=lambda r: r["v"]["duration"]))

    d1, d2 = short_leg["v"]["duration"], long_leg["v"]["duration"]
    w_short = max(0.05, min(0.95, (d2 - d_target) / max(0.01, d2 - d1)))
    w_long = 1.0 - w_short

    # Ladder: 5 evenly spaced rungs up to ~2*target_dur
    ladder_pool = sorted([r for r in pool if r["v"]["years"] <= max(5.0, target_dur * 2.2)], key=lambda r: r["v"]["years"])
    step = max(1, len(ladder_pool) // 5)
    ladder_legs = ladder_pool[::step][:5] or [bullet_leg]
    lw = round(100.0 / len(ladder_legs), 2)

    strategies = [
        {"name": "Bullet", "legs": [{"cusip": bullet_leg["s"], "weight": 100.0}]},
        {"name": "Barbell", "legs": [{"cusip": short_leg["s"], "weight": round(w_short * 100.0, 2)}, {"cusip": long_leg["s"], "weight": round(w_long * 100.0, 2)}]},
        {"name": "Ladder", "legs": [{"cusip": r["s"], "weight": lw} for r in ladder_legs]},
    ]
    comp = compare(CompareReq(strategies=[StrategyIn(**s) for s in strategies]))
    return {"targetDur": round(d_target, 2), **comp}


@router.post("/compare")
def compare(body: CompareReq):
    rows = {r["s"]: r for r in _live_notes_bonds()}
    out = []
    notional = 1_000_000.0

    for st in body.strategies:
        tot_w = sum(max(0.0, l.weight) for l in st.legs)
        if tot_w <= 0:
            continue
        legs_info = []
        w_ytm = w_cpn = w_dur = w_conv = 0.0
        krd_tot = {f"{int(p)}Y": 0.0 for p in KRD_PILLARS}
        scen_pnl = {name: 0.0 for name, _ in SCENARIOS}

        for leg in st.legs:
            r = rows.get(leg.cusip.upper())
            if not r:
                continue
            w = max(0.0, leg.weight) / tot_w
            v = r["v"]
            m = _bond_metrics(v["years"], v.get("coupon") or v["ytm"], v["ytm"])
            w_ytm += w * v["ytm"]
            w_cpn += w * (v.get("coupon") or v["ytm"])
            w_dur += w * m["modDur"]
            w_conv += w * m["conv"]
            for k, kv_val in m["krd"].items():
                krd_tot[k] += w * kv_val
            for sname, sfn in SCENARIOS:
                p_new = _pv_flows(m["flows"], v["ytm"], sfn)
                scen_pnl[sname] += w * notional * ((p_new / m["p0"]) - 1.0)
            legs_info.append({
                "cusip": r["s"], "name": r["n"], "weight": round(w * 100.0, 1),
                "years": round(v["years"], 2), "ytm": round(v["ytm"], 3), "modDur": round(m["modDur"], 2),
            })

        out.append({
            "name": st.name,
            "legs": legs_info,
            "ytm": round(w_ytm, 3),
            "coupon": round(w_cpn, 3),
            "modDur": round(w_dur, 2),
            "convexity": round(w_conv, 1),
            "dv01": round(notional * w_dur * 0.0001, 0),
            "krd": {k: round(v, 2) for k, v in krd_tot.items()},
            "scenarios": [{"name": k, "pnl": round(v, 0), "retPct": round(v / notional * 100.0, 2)} for k, v in scen_pnl.items()],
        })

    return {"strategies": out, "notional": notional}


@router.post("/calc")
def calc_bond(req: CalcReq):
    years = max(0.25, min(50.0, req.years))
    cpn = max(0.0, min(20.0, req.coupon))
    if req.price is not None and req.ytm is None:
        # Bisection solver for YTM from clean/par price
        lo, hi = -2.0, 25.0
        for _ in range(50):
            mid = (lo + hi) / 2.0
            p = _pv_flows(_synth_flows(years, cpn, mid), mid)
            if p > req.price:
                lo = mid
            else:
                hi = mid
        ytm = (lo + hi) / 2.0
    else:
        ytm = req.ytm if req.ytm is not None else 4.25

    m = _bond_metrics(years, cpn, ytm)
    px = m["p0"]
    # Horizon total return
    h_yr = max(0.0, req.horizonMonths / 12.0)
    rem_yr = max(0.01, years - h_yr)
    exit_px = _pv_flows(_synth_flows(rem_yr, cpn, req.exitYield), req.exitYield) if years > h_yr else 100.0
    n_cpns = int(math.floor(h_yr * 2.0))
    cpn_income = 0.0
    r_semi = req.reinvestRate / 200.0
    for k in range(n_cpns):
        t_left = h_yr - (k + 1) * 0.5
        cpn_income += (cpn / 2.0) * ((1.0 + r_semi) ** max(0.0, t_left * 2.0))
    tot_end = exit_px + cpn_income
    tot_ret = (tot_end / px - 1.0) * 100.0
    f = req.face / 100.0

    return {
        "price": round(px, 4),
        "ytm": round(ytm, 3),
        "currentYield": round(cpn / px * 100.0, 3),
        "modDur": round(m["modDur"], 2),
        "convexity": round(m["conv"], 1),
        "dv01": round(m["dv01"] * f, 2),
        "cost": round(px * f, 2),
        "horizon": {
            "months": req.horizonMonths,
            "exitPrice": round(exit_px, 4),
            "couponIncome": round(cpn_income * f, 2),
            "priceGain": round((exit_px - px) * f, 2),
            "totalReturnPct": round(tot_ret, 2),
            "annualizedPct": round((((1.0 + tot_ret / 100.0) ** (1.0 / max(0.08, h_yr))) - 1.0) * 100.0, 2) if h_yr > 0 else 0.0,
        },
    }


def prewarm() -> None:
    import threading
    def _run():
        try:
            presets(6.0)
        except Exception:
            pass
    threading.Thread(target=_run, daemon=True, name="lab-prewarm").start()

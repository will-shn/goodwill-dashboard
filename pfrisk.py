"""Portfolio › Risk lab: where the portfolio's risk comes from.

- Risk-adjusted return: Sharpe and Sortino against the Canadian overnight rate (CORRA) over the same window.
- Up/down capture vs the S&P 500 and S&P/TSX: how much of the benchmark's average up day and down day you get.
- Risk contribution: each holding's share of the portfolio's variance, w_i (Σw)_i / wᵀΣw, next to its weight.
  A holding that carries far more risk than its weight is where diversification is thinnest.
- Correlation matrix of the holdings' daily returns (CAD), and a rolling 3-month beta to the S&P 500.
Same valuation as the Performance chart: today's quantities through the window, USD holdings and gold in CAD.
"""
from __future__ import annotations

import math

import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException

router = APIRouter()

BENCH = {"^GSPC": "S&P 500", "^GSPTSE": "S&P/TSX"}
MAX_CORR = 12      # the heatmap shows the largest holdings
ROLL = 63          # rolling beta window: about three months of trading days


def _f(x, d=4):
    return None if x is None or not math.isfinite(float(x)) else round(float(x), d)


def ratios(r: pd.Series, rf_annual: float) -> dict:
    """Annualized Sharpe and Sortino from daily returns and an annual risk-free rate (decimal)."""
    ex = r - rf_annual / 252
    sd = r.std()
    down = math.sqrt((np.minimum(ex, 0) ** 2).mean()) if len(ex) else 0.0
    return {"sharpe": _f(ex.mean() / sd * math.sqrt(252), 2) if sd else None,
            "sortino": _f(ex.mean() / down * math.sqrt(252), 2) if down else None,
            "annVol": _f(sd * math.sqrt(252) * 100, 2), "excessReturn": _f(ex.mean() * 252 * 100, 2)}


def capture(rp: pd.Series, rb: pd.Series) -> dict:
    """Up/down capture (%), from daily returns: your average return on the benchmark's up (down) days ÷ its own."""
    up, dn = rb > 0, rb < 0
    return {"up": _f(rp[up].mean() / rb[up].mean() * 100, 1) if up.sum() >= 5 and rb[up].mean() else None,
            "down": _f(rp[dn].mean() / rb[dn].mean() * 100, 1) if dn.sum() >= 5 and rb[dn].mean() else None,
            "upDays": int(up.sum()), "downDays": int(dn.sum())}


def risk_contrib(rets: pd.DataFrame, weights: pd.Series) -> dict:
    """Each holding's share of portfolio variance and its standalone volatility, from the covariance of daily returns."""
    cols = [c for c in rets.columns if c in weights.index]
    w = weights[cols] / weights[cols].sum()
    cov = rets[cols].cov().values * 252
    wv = w.values
    port_var = float(wv @ cov @ wv)
    if port_var <= 0:
        return {"rows": [], "vol": None, "divRatio": None, "effBets": None}
    mrc = cov @ wv
    share = wv * mrc / port_var
    vols = np.sqrt(np.diag(cov))
    port_vol = math.sqrt(port_var)
    rows = [{"symbol": c, "weight": _f(wv[i] * 100, 2), "risk": _f(share[i] * 100, 2), "vol": _f(vols[i] * 100, 1),
             "betaPf": _f(mrc[i] / port_var, 2)} for i, c in enumerate(cols)]
    rows.sort(key=lambda r: -(r["risk"] or 0))
    pos = share[share > 0]
    return {"rows": rows, "vol": _f(port_vol * 100, 2),
            # Σ w σ ÷ σ_p: 1 means no diversification benefit; 2 means correlations halve the risk
            "divRatio": _f(float(wv @ vols) / port_vol, 2),
            # 1 / Σ (risk share)²: how many equally risky, independent bets the portfolio behaves like
            "effBets": _f(1 / float((pos ** 2).sum()), 1) if len(pos) else None}


def drawdown(value: pd.Series) -> dict:
    """Max drawdown, current drawdown, peak/trough dates, and underwater curve (%) from portfolio value series."""
    if len(value) < 2:
        return {"max": None, "current": None, "peakDate": None, "troughDate": None, "points": []}
    roll_max = value.cummax()
    dd = (value / roll_max - 1.0) * 100.0
    trough_idx = dd.idxmin()
    peak_idx = value.loc[:trough_idx].idxmax()
    step = max(1, len(dd) // 150)
    pts = dd.iloc[::step]
    if len(dd) and pts.index[-1] != dd.index[-1]:
        pts = pd.concat([pts, dd.iloc[-1:]])
    return {
        "max": _f(dd.min(), 2),
        "current": _f(dd.iloc[-1], 2),
        "peakDate": peak_idx.date().isoformat() if hasattr(peak_idx, "date") else str(peak_idx),
        "troughDate": trough_idx.date().isoformat() if hasattr(trough_idx, "date") else str(trough_idx),
        "points": [{"t": t.date().isoformat(), "c": round(float(v), 2)} for t, v in pts.items() if math.isfinite(v)],
    }


def var_metrics(rp: pd.Series, port_value: float) -> dict:
    """1-day Historical VaR (95%/99%), CVaR (Expected Shortfall), and Parametric 95% VaR."""
    if len(rp) < 10:
        return {"var95Pct": None, "var99Pct": None, "cvar95Pct": None, "var95Cad": None, "var99Cad": None, "cvar95Cad": None, "paramVar95Pct": None}
    q95 = float(np.percentile(rp, 5))
    q99 = float(np.percentile(rp, 1))
    tail95 = rp[rp <= q95]
    cvar95 = float(tail95.mean()) if len(tail95) else q95
    mu, sd = float(rp.mean()), float(rp.std())
    param95 = mu - 1.6448536 * sd
    return {
        "var95Pct": _f(q95 * 100, 2),
        "var99Pct": _f(q99 * 100, 2),
        "cvar95Pct": _f(cvar95 * 100, 2),
        "var95Cad": _f(q95 * port_value, 0),
        "var99Cad": _f(q99 * port_value, 0),
        "cvar95Cad": _f(cvar95 * port_value, 0),
        "paramVar95Pct": _f(param95 * 100, 2),
    }


def rolling_beta(rp: pd.Series, rb: pd.Series, window: int = ROLL) -> list[dict]:
    cov = rp.rolling(window).cov(rb)
    beta = (cov / rb.rolling(window).var()).dropna()
    step = max(1, len(beta) // 150)
    pts = beta.iloc[::step]
    if len(beta) and pts.index[-1] != beta.index[-1]:
        pts = pd.concat([pts, beta.iloc[-1:]])
    return [{"t": t.date().isoformat(), "c": round(float(v), 3)} for t, v in pts.items() if math.isfinite(v)]


def _rf(start: pd.Timestamp) -> tuple[float, str]:
    try:
        from macro import _valet
        s = _valet("AVG.INTWO")  # CORRA, the Canadian overnight repo rate
        s = s[s.index >= start]
        if len(s):
            return float(s.mean()) / 100, "CORRA (Canadian overnight rate)"
    except Exception:
        pass
    return 0.0, "0% (the overnight rate wasn't available)"


@router.get("/api/portfolio/risk")
def portfolio_risk(range: str = "1Y", account: str = "All"):
    import server  # the running app (lazy: server imports this module)
    if range not in server.PF_RANGES:
        raise HTTPException(400, "unknown range")
    closes = server._pf_closes()
    fx = closes["CAD=X"]
    vals, names = {}, {}
    for h in server.load_holdings():
        if account != "All" and h["account"] != account:
            continue
        sym = server.GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"]
        if sym not in closes:
            continue
        px = closes[sym] * (fx if h["symbol"] == "GOLD" or h["currency"] == "USD" else 1.0)
        vals[h["symbol"]] = vals.get(h["symbol"], 0) + px * h["quantity"]
        names[h["symbol"]] = h.get("name") or h["symbol"]
    if not vals:
        raise HTTPException(404, "no holdings with prices in this account")
    pos = pd.DataFrame(vals)
    total = pos.sum(axis=1)
    start, since = server._pf_start(total[total > 0].index, range, account)
    w = pos[pos.index >= start].dropna(how="all").ffill()
    if len(w) < 30:
        raise HTTPException(503, "need at least 30 trading days for risk statistics")
    value = w.sum(axis=1)
    # per-holding price returns (quantity is fixed, so a position's return is its CAD price return)
    rets = w.pct_change().iloc[1:].replace([np.inf, -np.inf], np.nan)
    rets = rets.loc[:, rets.notna().mean() >= 0.9].fillna(0.0)
    rp = value.pct_change().dropna()
    bench = closes[list(BENCH)].reindex(rp.index).ffill().pct_change().fillna(0.0)
    rf, rf_label = _rf(start)
    weights = w.iloc[-1].clip(lower=0)
    rc = risk_contrib(rets, weights)
    for r in rc["rows"]:
        r["name"] = names.get(r["symbol"], r["symbol"])
    top = [r["symbol"] for r in sorted(rc["rows"], key=lambda r: -(r["weight"] or 0))[:MAX_CORR]]
    corr = rets[top].corr().round(2)
    pf = ratios(rp, rf)
    pf["return"] = _f((value.iloc[-1] / value.iloc[0] - 1) * 100, 2)
    dd = drawdown(value)
    vm = var_metrics(rp, float(value.iloc[-1]))
    return {
        "range": range, "account": account, "days": int(len(rp)), "from": w.index[0].date().isoformat(),
        "since": since.date().isoformat() if since is not None else None,
        "rf": {"rate": _f(rf * 100, 2), "label": rf_label},
        "portfolio": {**pf, "vol": rc["vol"], "divRatio": rc["divRatio"], "effBets": rc["effBets"], "holdings": len(rc["rows"]),
                      "maxDrawdown": dd["max"], "currentDrawdown": dd["current"], **vm},
        "drawdown": dd,
        "capture": {b: {"name": n, **capture(rp, bench[b])} for b, n in BENCH.items()},
        "rollingBeta": {"window": ROLL, "bench": "^GSPC", "points": rolling_beta(rp, bench["^GSPC"])},
        "contrib": rc["rows"],
        "corr": {"symbols": top, "matrix": [[None if pd.isna(v) else float(v) for v in row] for row in corr.values]},
        "note": ("Daily returns in CAD with today's quantities, the same basis as the Performance chart. "
                 "Risk share is each holding's part of the portfolio's variance; it adds up to 100%."),
    }

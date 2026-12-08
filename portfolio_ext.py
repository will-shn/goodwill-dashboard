"""Portfolio attribution, lot-level cost basis, what-if/rebalance simulator, and local price alerts.

/api/portfolio/attribution   FX vs price P&L decomposition, dividend income, and FIFO lot summary
/api/portfolio/lots          Add or remove a transaction lot in holdings.json
/api/portfolio/simulate      What-if / rebalance simulator comparing current vs simulated portfolio
/api/alerts                  CRUD + live evaluation for local price / % change / yield alerts
"""
from __future__ import annotations

import json
import math
import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import yfinance as yf
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from cache import drop, saved as _saved_raw


def saved(key, ttl, build):
    return _saved_raw(key, ttl, build)[0]

ROOT = Path(__file__).parent
HOLDINGS_FILE = ROOT / "holdings.json"
ALERTS_FILE = ROOT / "alerts.json"
GOLD_PROXY = "GC=F"
BENCHMARKS = ("^GSPC", "^GSPTSE")
PF_RANGES = {"1M": 31, "6M": 183, "YTD": None, "1Y": 365, "2Y": 730, "5Y": 1826}
SYMBOL_RE = re.compile(r"^[A-Za-z0-9.^=\-]{1,20}$")

router = APIRouter()


def _clean(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else round(x, 6)


def _load_holdings_doc() -> dict:
    return json.loads(HOLDINGS_FILE.read_text(encoding="utf-8"))


def _save_holdings_doc(doc: dict) -> None:
    HOLDINGS_FILE.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    drop("quotes")
    drop("pf:closes")


def _quick_quote(sym: str) -> dict:
    def build():
        try:
            fi = yf.Ticker(sym).fast_info
            last = float(fi["last_price"])
            try:
                prev = float(fi["regular_market_previous_close"])
            except Exception:
                prev = math.nan
            if not math.isfinite(prev) or prev <= 0:
                prev = float(fi["previous_close"])
            return {"symbol": sym, "price": last, "prev": prev, "currency": fi.get("currency")}
        except Exception as exc:
            return {"symbol": sym, "error": str(exc)}
    return saved(f"q:{sym}", 15, build)


def _dividends_series(sym: str) -> list[dict]:
    if sym == "GOLD":
        return []

    def build():
        try:
            s = yf.Ticker(sym).dividends
            if s is None or len(s) == 0:
                return []
            idx = pd.to_datetime(s.index).tz_localize(None)
            return [{"date": t.date().isoformat(), "amount": float(v)} for t, v in zip(idx, s.values) if float(v) > 0]
        except Exception:
            return []
    return saved(f"div:{sym}", 6 * 3600, build)


_CLOSES_CACHE: dict[str, tuple[float, pd.DataFrame]] = {}


def _closes_for(syms: list[str]) -> pd.DataFrame:
    import time
    key = ",".join(sorted(set(syms)))
    now = time.monotonic()
    hit = _CLOSES_CACHE.get(key)
    if hit and now - hit[0] < 1800:
        return hit[1]
    df = yf.download(sorted(set(syms)), period="5y", interval="1d", progress=False,
                     auto_adjust=False, group_by="column", threads=True)["Close"]
    if isinstance(df, pd.Series):
        df = df.to_frame(name=syms[0])
    df.index = pd.to_datetime(df.index).tz_localize(None).normalize()
    df = df[df.index <= pd.Timestamp(date.today())]
    df = df[~df.index.duplicated(keep="last")].sort_index().ffill()
    _CLOSES_CACHE[key] = (now, df)
    return df


def _fifo_summary(lots: list[dict]) -> dict:
    """Compute remaining open lots, total qty, cost basis, realized gain, and earliest open date using FIFO."""
    queue: list[list[float]] = []  # [qty, unit_cost_with_fees, date_str]
    realized = 0.0
    for lot in sorted(lots, key=lambda x: x.get("date", "")):
        qty = float(lot.get("quantity", 0) or 0)
        px = float(lot.get("price", 0) or 0)
        fees = float(lot.get("fees", 0) or 0)
        kind = (lot.get("type") or "buy").lower()
        if qty <= 0:
            continue
        if kind == "buy":
            unit = (qty * px + fees) / qty
            queue.append([qty, unit, lot.get("date", "")])
        elif kind == "sell":
            rem = qty
            proceeds = qty * px - fees
            cost_sold = 0.0
            while rem > 1e-9 and queue:
                take = min(rem, queue[0][0])
                cost_sold += take * queue[0][1]
                queue[0][0] -= take
                rem -= take
                if queue[0][0] <= 1e-9:
                    queue.pop(0)
            realized += proceeds - cost_sold
    open_qty = sum(q for q, _, _ in queue)
    open_cost = sum(q * u for q, u, _ in queue)
    earliest = min((d for _, _, d in queue if d), default=None)
    return {
        "quantity": round(open_qty, 6),
        "cost": round(open_cost, 2),
        "realizedGain": round(realized, 2),
        "earliestDate": earliest,
    }


@router.get("/api/portfolio/attribution")
def portfolio_attribution(account: str = "All"):
    holdings = _load_holdings_doc().get("holdings", [])
    if account != "All":
        holdings = [h for h in holdings if h.get("account") == account]

    syms = sorted({GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"] for h in holdings} | {"CAD=X"})
    with ThreadPoolExecutor(max_workers=8) as pool:
        quotes = {s: q for s, q in zip(syms, pool.map(_quick_quote, syms))}
        divs = {h["symbol"]: _dividends_series(h["symbol"]) for h in holdings}
    closes = _closes_for(syms)
    fx_series = closes["CAD=X"] if "CAD=X" in closes else pd.Series(dtype=float)
    usdcad_now = quotes.get("CAD=X", {}).get("price") or (float(fx_series.iloc[-1]) if len(fx_series) else 1.0)

    rows = []
    tot_cost_cad = tot_val_cad = tot_price_cad = tot_fx_cad = tot_div_cad = tot_realized_cad = tot_ann_div_cad = 0.0
    one_yr_ago = (date.today() - timedelta(days=365)).isoformat()

    for h in holdings:
        sym = h["symbol"]
        qsym = GOLD_PROXY if sym == "GOLD" else sym
        q = quotes.get(qsym, {})
        px = q.get("price")
        if sym == "GOLD" and px is not None:
            px = px * usdcad_now
        fx_now = usdcad_now if h.get("currency") == "USD" else 1.0

        lots = h.get("lots") or []
        fifo = _fifo_summary(lots) if lots else None
        qty = fifo["quantity"] if fifo and lots else float(h["quantity"])
        cost = fifo["cost"] if fifo and lots else float(h["cost"])
        realized = fifo["realizedGain"] if fifo and lots else 0.0
        bought = h.get("bought") or (fifo["earliestDate"] if fifo else None)

        # Lookup USD/CAD FX at purchase date (used for USD holdings and USD-exposed CAD funds/GOLD)
        usdcad_buy = usdcad_now
        if bought and len(fx_series):
            before = fx_series[fx_series.index <= pd.Timestamp(bought)]
            if len(before):
                usdcad_buy = float(before.iloc[-1])

        fx_now = usdcad_now if h.get("currency") == "USD" else 1.0
        fx_buy = usdcad_buy if h.get("currency") == "USD" else 1.0

        val = (px * qty) if px is not None else 0.0
        val_cad = val * fx_now
        cost_cad = cost * fx_buy
        unrealized_cad = val_cad - cost_cad

        # Decompose FX vs Price return:
        # 1) Direct USD holding (currency == USD): FX effect = val_usd * (usdcad_now - usdcad_buy)
        # 2) CAD-listed unhedged US fund (exposure == USD) or GOLD: FX effect = cost_cad * (usdcad_now / usdcad_buy - 1)
        is_usd_exp = h.get("exposure") == "USD" or h.get("currency") == "USD" or sym == "GOLD"
        if is_usd_exp and usdcad_buy > 0 and px is not None:
            if h.get("currency") == "USD":
                fx_gain_cad = val * (usdcad_now - usdcad_buy)
                price_gain_cad = unrealized_cad - fx_gain_cad
            else:
                fx_gain_cad = cost_cad * (usdcad_now / usdcad_buy - 1.0)
                price_gain_cad = unrealized_cad - fx_gain_cad
        else:
            fx_gain_cad = 0.0
            price_gain_cad = unrealized_cad

        # Dividends since purchase & TTM annual dividend rate
        div_list = divs.get(sym, [])
        since_str = bought or "1900-01-01"
        div_per_share_since = sum(d["amount"] for d in div_list if d["date"] >= since_str)
        ttm_div_ps = sum(d["amount"] for d in div_list if d["date"] >= one_yr_ago)
        div_cad = div_per_share_since * qty * fx_now
        ann_div_cad = ttm_div_ps * qty * fx_now
        div_yield = (ttm_div_ps / px * 100) if (px and px > 0 and ttm_div_ps > 0) else 0.0

        realized_cad = realized * fx_now
        total_ret_cad = unrealized_cad + realized_cad + div_cad

        tot_cost_cad += cost_cad
        tot_val_cad += val_cad
        tot_price_cad += price_gain_cad
        tot_fx_cad += fx_gain_cad
        tot_div_cad += div_cad
        tot_realized_cad += realized_cad
        tot_ann_div_cad += ann_div_cad

        rows.append({
            "symbol": sym,
            "ticker": h["ticker"],
            "name": h.get("name", h["ticker"]),
            "account": h.get("account", "Portfolio"),
            "currency": h.get("currency", "CAD"),
            "exposure": h.get("exposure") or ("USD" if sym == "GOLD" else h.get("currency", "CAD")),
            "quantity": qty,
            "avgCost": round(cost / qty, 4) if qty else 0.0,
            "costCad": round(cost_cad, 2),
            "valueCad": round(val_cad, 2),
            "bought": bought,
            "fxBuy": round(fx_buy, 4),
            "fxNow": round(fx_now, 4),
            "priceGainCad": round(price_gain_cad, 2),
            "fxGainCad": round(fx_gain_cad, 2),
            "dividendCad": round(div_cad, 2),
            "annualDividendCad": round(ann_div_cad, 2),
            "dividendYield": round(div_yield, 2),
            "realizedGainCad": round(realized_cad, 2),
            "unrealizedGainCad": round(unrealized_cad, 2),
            "totalReturnCad": round(total_ret_cad, 2),
            "totalReturnPct": round(total_ret_cad / cost_cad * 100, 2) if cost_cad else None,
            "lots": lots,
        })

    return {
        "usdcad": round(usdcad_now, 4),
        "holdings": rows,
        "totals": {
            "costCad": round(tot_cost_cad, 2),
            "valueCad": round(tot_val_cad, 2),
            "priceGainCad": round(tot_price_cad, 2),
            "fxGainCad": round(tot_fx_cad, 2),
            "dividendCad": round(tot_div_cad, 2),
            "annualDividendCad": round(tot_ann_div_cad, 2),
            "portfolioYield": round(tot_ann_div_cad / tot_val_cad * 100, 2) if tot_val_cad else 0.0,
            "realizedGainCad": round(tot_realized_cad, 2),
            "totalReturnCad": round(tot_val_cad - tot_cost_cad + tot_realized_cad + tot_div_cad, 2),
        },
    }


class LotRequest(BaseModel):
    symbol: str
    date: str
    quantity: float
    price: float
    type: str = "buy"  # buy | sell
    fees: float = 0.0
    account: str = "Portfolio"
    ticker: str | None = None
    name: str | None = None
    currency: str | None = None
    exposure: str | None = None
    holdingType: str | None = None


@router.post("/api/portfolio/lots")
def add_lot(body: LotRequest):
    sym = body.symbol.strip().upper()
    if not SYMBOL_RE.match(sym):
        raise HTTPException(400, "Invalid symbol")
    if body.quantity <= 0 or body.price < 0:
        raise HTTPException(400, "Quantity must be positive and price non-negative")
    kind = body.type.lower()
    if kind not in ("buy", "sell"):
        raise HTTPException(400, "Type must be buy or sell")

    doc = _load_holdings_doc()
    holdings = doc.setdefault("holdings", [])
    target = next((h for h in holdings if h["symbol"].upper() == sym and h.get("account", "Portfolio") == body.account), None)

    lot = {
        "id": uuid.uuid4().hex[:8],
        "date": body.date,
        "quantity": round(body.quantity, 6),
        "price": round(body.price, 4),
        "type": kind,
        "fees": round(body.fees, 2),
    }

    if target is None:
        if kind == "sell":
            raise HTTPException(400, "Cannot sell a holding that doesn't exist")
        q = _quick_quote(GOLD_PROXY if sym == "GOLD" else sym)
        ccy = body.currency or q.get("currency") or ("CAD" if sym.endswith(".TO") else "USD")
        target = {
            "symbol": sym,
            "ticker": body.ticker or sym.split(".")[0],
            "name": body.name or sym,
            "account": body.account,
            "currency": ccy,
            "quantity": lot["quantity"],
            "cost": round(lot["quantity"] * lot["price"] + lot["fees"], 2),
            "bought": lot["date"],
            "type": body.holdingType or "Stocks",
            "color": "#0a84ff",
            "logo": (body.ticker or sym)[0].upper(),
            "lots": [lot],
        }
        if body.exposure:
            target["exposure"] = body.exposure
        holdings.append(target)
    else:
        lots = target.setdefault("lots", [])
        if not lots and target.get("quantity", 0) > 0:
            # Seed existing aggregate position as an initial lot so history isn't lost
            avg_px = (target.get("cost", 0) / target["quantity"]) if target["quantity"] else 0.0
            lots.append({
                "id": "init",
                "date": target.get("bought") or "2026-01-01",
                "quantity": target["quantity"],
                "price": round(avg_px, 4),
                "type": "buy",
                "fees": 0.0,
            })
        lots.append(lot)
        fifo = _fifo_summary(lots)
        target["quantity"] = fifo["quantity"]
        target["cost"] = fifo["cost"]
        if fifo["earliestDate"]:
            target["bought"] = fifo["earliestDate"]

    _save_holdings_doc(doc)
    return {"ok": True, "holding": target}


@router.delete("/api/portfolio/lots/{symbol}/{lot_id}")
def delete_lot(symbol: str, lot_id: str, account: str = "Portfolio"):
    sym = symbol.strip().upper()
    doc = _load_holdings_doc()
    holdings = doc.get("holdings", [])
    target = next((h for h in holdings if h["symbol"].upper() == sym and h.get("account", "Portfolio") == account), None)
    if not target or not target.get("lots"):
        raise HTTPException(404, "Lot not found")
    before = len(target["lots"])
    target["lots"] = [l for l in target["lots"] if l.get("id") != lot_id]
    if len(target["lots"]) == before:
        raise HTTPException(404, "Lot not found")
    fifo = _fifo_summary(target["lots"])
    target["quantity"] = fifo["quantity"]
    target["cost"] = fifo["cost"]
    if fifo["earliestDate"]:
        target["bought"] = fifo["earliestDate"]
    _save_holdings_doc(doc)
    return {"ok": True}


# ---------------------------------------------------------------- What-if / Rebalance Simulator
class SimItem(BaseModel):
    symbol: str
    quantity: float | None = None
    targetWeight: float | None = None
    currency: str | None = None
    exposure: str | None = None
    type: str | None = None


class SimRequest(BaseModel):
    items: list[SimItem]
    mode: str = "weight"  # "weight" | "qty"
    range: str = "1Y"
    account: str = "All"


def _portfolio_stats(series_df: pd.DataFrame, val_col: str) -> dict:
    r = series_df.pct_change().dropna()
    v = series_df[val_col]
    dd = v / v.cummax() - 1
    ann = 252 ** 0.5

    def beta(b):
        var = r[b].var()
        return _clean(r[val_col].cov(r[b]) / var) if var else None

    return {
        "return": _clean((v.iloc[-1] / v.iloc[0] - 1) * 100),
        "vol": _clean(r[val_col].std() * ann * 100),
        "maxDrawdown": _clean(dd.min() * 100),
        "betaSpx": beta("^GSPC"),
        "betaTsx": beta("^GSPTSE"),
    }


@router.post("/api/portfolio/simulate")
def simulate_portfolio(body: SimRequest):
    if body.range not in PF_RANGES:
        raise HTTPException(400, "Unknown range")
    cur_holdings = _load_holdings_doc().get("holdings", [])
    if body.account != "All":
        cur_holdings = [h for h in cur_holdings if h.get("account") == body.account]

    cur_syms = {GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"] for h in cur_holdings}
    sim_syms = {GOLD_PROXY if i.symbol == "GOLD" else i.symbol.strip().upper() for i in body.items if i.symbol.strip()}
    all_syms = sorted(cur_syms | sim_syms | {"CAD=X", *BENCHMARKS})

    with ThreadPoolExecutor(max_workers=10) as pool:
        quotes = {s: q for s, q in zip(all_syms, pool.map(_quick_quote, all_syms))}
    closes = _closes_for(all_syms)
    fx = closes["CAD=X"]
    usdcad = quotes.get("CAD=X", {}).get("price") or float(fx.iloc[-1])

    # Current portfolio total & series
    cur_val_series = pd.Series(0.0, index=closes.index)
    cur_total_cad = 0.0
    cur_usd_cad = 0.0
    cur_weights = []
    for h in cur_holdings:
        sym = h["symbol"]
        qsym = GOLD_PROXY if sym == "GOLD" else sym
        q = quotes.get(qsym, {})
        px = q.get("price")
        if sym == "GOLD" and px is not None:
            px *= usdcad
        fx_h = usdcad if h.get("currency") == "USD" else 1.0
        val_cad = (px * h["quantity"] * fx_h) if px is not None else 0.0
        cur_total_cad += val_cad
        if h.get("exposure") == "USD" or h.get("currency") == "USD" or sym == "GOLD":
            cur_usd_cad += val_cad
        cur_weights.append(val_cad)
        if qsym in closes:
            px_s = closes[qsym] * (fx if sym == "GOLD" or h.get("currency") == "USD" else 1.0)
            cur_val_series = cur_val_series.add(px_s * h["quantity"], fill_value=0)

    # Simulated portfolio quantities
    sim_val_series = pd.Series(0.0, index=closes.index)
    sim_rows = []
    total_w = sum(max(0.0, i.targetWeight or 0.0) for i in body.items) if body.mode == "weight" else 0.0
    sim_base_cad = cur_total_cad if cur_total_cad > 0 else 1000000.0

    for item in body.items:
        sym = item.symbol.strip().upper()
        if not SYMBOL_RE.match(sym):
            raise HTTPException(400, f"Invalid symbol: {sym}")
        qsym = GOLD_PROXY if sym == "GOLD" else sym
        q = quotes.get(qsym, {})
        px = q.get("price")
        if px is None or px <= 0:
            raise HTTPException(400, f"No quote for {sym}")
        if sym == "GOLD":
            px *= usdcad
        ccy = item.currency or q.get("currency") or ("CAD" if sym.endswith(".TO") or sym == "GOLD" else "USD")
        fx_i = usdcad if ccy == "USD" else 1.0
        px_cad = px * fx_i

        if body.mode == "weight":
            w_frac = (max(0.0, item.targetWeight or 0.0) / total_w) if total_w > 0 else 0.0
            qty = (sim_base_cad * w_frac) / px_cad if px_cad > 0 else 0.0
        else:
            qty = max(0.0, item.quantity or 0.0)
        val_cad = qty * px_cad
        exp = item.exposure or ("USD" if (sym == "GOLD" or ccy == "USD") else ccy)
        sim_rows.append({
            "symbol": sym,
            "quantity": round(qty, 4),
            "priceCad": round(px_cad, 2),
            "valueCad": round(val_cad, 2),
            "currency": ccy,
            "exposure": exp,
            "type": item.type or "Equities",
        })
        if qsym in closes and qty > 0:
            px_s = closes[qsym] * (fx if sym == "GOLD" or ccy == "USD" else 1.0)
            sim_val_series = sim_val_series.add(px_s * qty, fill_value=0)

    sim_total_cad = sum(r["valueCad"] for r in sim_rows) or 1.0
    for r in sim_rows:
        r["weight"] = round(r["valueCad"] / sim_total_cad * 100, 2)

    df = pd.concat({"cur": cur_val_series, "sim": sim_val_series, **{b: closes[b] for b in BENCHMARKS}}, axis=1).dropna()
    df = df[(df["cur"] > 0) & (df["sim"] > 0)]
    days = PF_RANGES[body.range]
    start = pd.Timestamp(date(date.today().year - 1, 12, 31) if days is None else date.today() - timedelta(days=days))
    if days is None and (df.index <= start).any():
        start = df.index[df.index <= start][-1]
    w = df[df.index >= start]
    if len(w) < 3:
        raise HTTPException(503, "Not enough price history for one or more symbols")

    cur_stats = _portfolio_stats(w, "cur")
    sim_stats = _portfolio_stats(w, "sim")

    cur_hhi = sum((v / (cur_total_cad or 1.0)) ** 2 for v in cur_weights) if cur_weights else 1.0
    sim_hhi = sum((r["valueCad"] / sim_total_cad) ** 2 for r in sim_rows) if sim_rows else 1.0
    sim_usd_cad = sum(r["valueCad"] for r in sim_rows if r["exposure"] == "USD")

    cur_stats.update(
        totalCad=round(cur_total_cad, 2),
        effectiveHoldings=round(1 / cur_hhi, 2) if cur_hhi else 0,
        usdPct=round(cur_usd_cad / (cur_total_cad or 1.0) * 100, 1),
    )
    sim_stats.update(
        totalCad=round(sim_total_cad, 2),
        effectiveHoldings=round(1 / sim_hhi, 2) if sim_hhi else 0,
        usdPct=round(sim_usd_cad / sim_total_cad * 100, 1),
    )

    step = max(1, len(w) // 300)
    pts = w.iloc[::step]
    if pts.index[-1] != w.index[-1]:
        pts = pd.concat([pts, w.iloc[-1:]])
    # Rebase simulated series to start at the same CAD value as current for clean visual comparison
    k_sim = float(w["cur"].iloc[0] / w["sim"].iloc[0]) if w["sim"].iloc[0] else 1.0
    points = [
        {"t": t.date().isoformat(), "cur": round(float(r["cur"]), 2), "sim": round(float(r["sim"] * k_sim), 2)}
        for t, r in pts.iterrows()
    ]
    return {"current": cur_stats, "sim": sim_stats, "holdings": sim_rows, "points": points}


# ---------------------------------------------------------------- Local Price / Level Alerts
def _load_alerts() -> list[dict]:
    try:
        data = json.loads(ALERTS_FILE.read_text(encoding="utf-8"))
        return data.get("alerts", []) if isinstance(data, dict) else []
    except (FileNotFoundError, ValueError):
        return []


def _save_alerts(alerts: list[dict]) -> None:
    ALERTS_FILE.write_text(json.dumps({"alerts": alerts}, indent=2) + "\n", encoding="utf-8")


def _eval_alert_value(a: dict) -> float | None:
    sym = a["symbol"]
    kind = a.get("kind", "price")
    # Support US Treasury CUSIPs (9-char starting with 912)
    if re.match(r"^912[A-Z0-9]{6}$", sym):
        try:
            import bonds
            d = bonds.detail(sym)
            return d.get("yield") if kind == "yield" else d.get("cleanPrice")
        except Exception:
            return None
    q = _quick_quote(GOLD_PROXY if sym == "GOLD" else sym)
    if "price" not in q:
        return None
    if kind == "pct":
        prev = q.get("prev")
        return ((q["price"] / prev) - 1) * 100 if prev else None
    return q["price"]


@router.get("/api/alerts")
def list_alerts():
    alerts = _load_alerts()
    changed = False
    now_iso = datetime.now(timezone.utc).isoformat()
    with ThreadPoolExecutor(max_workers=8) as pool:
        vals = list(pool.map(lambda a: _eval_alert_value(a) if a.get("enabled", True) else None, alerts))
    for a, val in zip(alerts, vals):
        if val is not None:
            a["lastValue"] = round(val, 4)
            hit = (val >= a["target"]) if a.get("op") == ">=" else (val <= a["target"])
            if hit and not a.get("triggeredAt"):
                a["triggeredAt"] = now_iso
                changed = True
    if changed:
        _save_alerts(alerts)
    triggered = sum(1 for a in alerts if a.get("enabled", True) and a.get("triggeredAt"))
    return {"alerts": alerts, "triggeredCount": triggered}


class AlertCreate(BaseModel):
    symbol: str
    kind: str = "price"  # price | pct | yield
    op: str = ">="       # >= | <=
    target: float
    note: str = ""


class AlertUpdate(BaseModel):
    enabled: bool | None = None
    reset: bool = False
    target: float | None = None
    op: str | None = None
    note: str | None = None


@router.post("/api/alerts")
def create_alert(body: AlertCreate):
    sym = body.symbol.strip().upper()
    if not SYMBOL_RE.match(sym):
        raise HTTPException(400, "Invalid symbol")
    if body.op not in (">=", "<="):
        raise HTTPException(400, "op must be >= or <=")
    if body.kind not in ("price", "pct", "yield"):
        raise HTTPException(400, "kind must be price, pct, or yield")
    alerts = _load_alerts()
    alert = {
        "id": uuid.uuid4().hex[:8],
        "symbol": sym,
        "kind": body.kind,
        "op": body.op,
        "target": float(body.target),
        "note": body.note.strip()[:120],
        "enabled": True,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "triggeredAt": None,
        "lastValue": None,
    }
    alerts.insert(0, alert)
    _save_alerts(alerts)
    return list_alerts()


@router.put("/api/alerts/{aid}")
def update_alert(aid: str, body: AlertUpdate):
    alerts = _load_alerts()
    a = next((x for x in alerts if x["id"] == aid), None)
    if not a:
        raise HTTPException(404, "Alert not found")
    if body.enabled is not None:
        a["enabled"] = body.enabled
    if body.reset:
        a["triggeredAt"] = None
    if body.target is not None:
        a["target"] = float(body.target)
        a["triggeredAt"] = None
    if body.op in (">=", "<="):
        a["op"] = body.op
        a["triggeredAt"] = None
    if body.note is not None:
        a["note"] = body.note.strip()[:120]
    _save_alerts(alerts)
    return list_alerts()


@router.delete("/api/alerts/{aid}")
def delete_alert(aid: str):
    alerts = [x for x in _load_alerts() if x["id"] != aid]
    _save_alerts(alerts)
    return list_alerts()


@router.get("/api/events")
def chart_events(symbol: str):
    """Earnings, dividend, and major macro event markers for the advanced chart."""
    sym = symbol.strip().upper()
    if not SYMBOL_RE.match(sym):
        raise HTTPException(400, "Invalid symbol")

    def build():
        events = []
        # 1. Dividends
        for d in _dividends_series(sym)[-24:]:
            events.append({"date": d["date"], "kind": "D", "label": "Dividend", "detail": f"${d['amount']:.4g}/sh"})

        # 2. Earnings (stocks only)
        if not sym.startswith("^") and "=" not in sym and not sym.endswith(("-USD", "-CAD")):
            try:
                ed = yf.Ticker(sym).get_earnings_dates(limit=16)
                if ed is not None and len(ed):
                    for dt_idx, row in ed.iterrows():
                        dt_str = pd.Timestamp(dt_idx).tz_localize(None).date().isoformat()
                        eps_est = row.get("EPS Estimate")
                        eps_act = row.get("Reported EPS")
                        det = ""
                        if pd.notna(eps_act):
                            det = f"EPS {eps_act:.2f}" + (f" vs {eps_est:.2f}" if pd.notna(eps_est) else "")
                        elif pd.notna(eps_est):
                            det = f"Est {eps_est:.2f}"
                        events.append({"date": dt_str, "kind": "E", "label": "Earnings", "detail": det})
            except Exception:
                pass

        # 3. Macro (FOMC / BoC from calendar_manual.json)
        try:
            cal = json.loads((ROOT / "calendar_manual.json").read_text(encoding="utf-8"))
            for item in cal.get("events", []):
                title = item.get("name") or item.get("title", "")
                if any(k in title for k in ("FOMC", "Bank of Canada", "Fed ", "CPI")):
                    events.append({"date": item["date"], "kind": "M", "label": title[:28], "detail": item.get("country", "")})
        except Exception:
            pass

        events.sort(key=lambda x: x["date"])
        return {"symbol": sym, "events": events}

    return saved(f"events:{sym}", 12 * 3600, build)


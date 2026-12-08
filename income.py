"""Dividend calendar (received, upcoming, 12-month projection after withholding tax) and a buy-only rebalancer.

Suggestions only: nothing here places an order or moves money. Holdings come from holdings.json (the Wealthsimple
sync); dividend history from Yahoo; declared ex / pay dates, account types and the fractional-share flag from
wealthsimple_activities.json when a sync has saved it.

  GET  /api/income              received, upcoming, projection, yield on cost
  GET  /api/income/targets      per-account target weights (rebalance_targets.json)
  PUT  /api/income/targets      {account, targets: {symbol: weight %}}
  POST /api/income/plan         {account, deposit} -> buy-only plan
"""
from __future__ import annotations

import calendar
import json
import math
import statistics
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from cache import saved

ROOT = Path(__file__).parent
HOLDINGS_FILE = ROOT / "holdings.json"
ACTIVITIES_FILE = ROOT / "wealthsimple_activities.json"
TARGETS_FILE = ROOT / "rebalance_targets.json"
CA_SUFFIXES = (".TO", ".V", ".NE", ".CN")

router = APIRouter(prefix="/api/income")
_lock = threading.Lock()


# ---------------------------------------------------------------- rules
def withholding_rate(kind: str | None, symbol: str, currency: str) -> float:
    """US withholding on dividends: 15% on US-listed securities in a TFSA, FHSA, RESP or non-registered account,
    0% in an RRSP (treaty exemption). Canadian-listed securities: 0% at the account level (a Canadian ETF holding US
    stocks pays US tax inside the fund, already reflected in its distributions)."""
    s = (symbol or "").upper()
    us_listed = (currency or "").upper() == "USD" and not s.endswith(CA_SUFFIXES) and "-" not in s
    if not us_listed:
        return 0.0
    return 0.0 if kind == "RRSP" else 0.15


def regular_payment(amounts: list[float]) -> float | None:
    """The latest regular dividend per share: the most recent payment that isn't a special one (more than 1.5x
    the median of the last five)."""
    if not amounts:
        return None
    med = statistics.median(amounts[-5:])
    return next((a for a in reversed(amounts) if med <= 0 or a <= 1.5 * med), amounts[-1])


def _add_months(d: date, n: int) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    y += d.year
    m += 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def _month(d: date) -> str:
    return f"{d.year:04d}-{d.month:02d}"


def project(holdings: list[dict], div: dict[str, dict], kinds: dict[str, str | None], today: date,
            fx_usdcad: float) -> dict[str, Any]:
    """Next 12 months of dividends per holding, by month and account, net of withholding, in CAD.
    div[symbol] = {perShare, freq (payments a year), lastEx (ISO), payOffset (days from ex to pay)}.
    A payment is placed in the month it's expected to be paid (ex-date + offset)."""
    end = today + timedelta(days=365)
    months = [_month(_add_months(date(today.year, today.month, 1), k)) for k in range(12)]
    by_month = {m: {"month": m, "total": 0.0, "byAccount": {}} for m in months}
    rows = []
    for h in holdings:
        sym, ccy, qty = h["symbol"], (h.get("currency") or "CAD").upper(), float(h.get("quantity") or 0)
        kind = kinds.get(h.get("account"))
        wh = withholding_rate(kind, sym, ccy)
        d = div.get(sym) or {}
        per, freq = d.get("perShare"), d.get("freq")
        fx = fx_usdcad if ccy == "USD" else 1.0
        row = {"symbol": sym, "account": h.get("account"), "kind": kind, "currency": ccy, "quantity": qty,
               "perShare": per, "freq": freq, "withholding": wh, "next12Net": 0.0, "next12Cad": 0.0,
               "annualGross": None, "yieldOnCost": None, "payments": []}
        if per and freq and d.get("lastEx"):
            step = max(1, round(12 / freq))
            ex = date.fromisoformat(d["lastEx"])
            off = timedelta(days=int(d.get("payOffset") or 0))
            k = 0 if ex > today else 1
            while True:
                exk = _add_months(ex, step * k)
                pay = exk + off
                k += 1
                if exk > end:
                    break
                if exk <= today:
                    continue
                net = qty * per * (1 - wh)
                row["payments"].append({"ex": exk.isoformat(), "pay": pay.isoformat(), "net": net})
                row["next12Net"] += net
                row["next12Cad"] += net * fx
                m = _month(pay)
                if m in by_month:
                    by_month[m]["total"] += net * fx
                    acct = h.get("account") or ""
                    by_month[m]["byAccount"][acct] = by_month[m]["byAccount"].get(acct, 0.0) + net * fx
            row["annualGross"] = per * freq * qty
            cost = float(h.get("cost") or 0)
            row["yieldOnCost"] = row["annualGross"] / cost if cost > 0 else None
        rows.append(row)
    return {"months": [by_month[m] for m in months], "rows": rows, "total": sum(r["next12Cad"] for r in rows)}


def plan_buys(positions: list[dict], targets: dict[str, float], deposit: float, fx_usdcad: float) -> dict[str, Any]:
    """Buy-only allocation of a deposit toward target weights. positions: [{symbol, value (CAD), price (own
    currency), currency, fractional}] for everything in the account plus targets not held yet.
    Fills the largest shortfalls first (water-filling: every underweight position is topped up to the same gap),
    then sizes each buy: fractional where allowed, whole shares otherwise; leftover cash is reported. Never sells,
    never spends more than the deposit."""
    tw = {s: float(w) for s, w in (targets or {}).items() if w and float(w) > 0}
    if not tw:
        return {"buys": [], "spent": 0.0, "leftover": deposit, "notes": [],
                "error": "No target weights for this account yet: set them first."}
    wsum = sum(tw.values())
    w = {s: v / wsum for s, v in tw.items()}
    pos = {p["symbol"]: p for p in positions}
    total = sum(float(p.get("value") or 0) for p in positions) + deposit
    short = {s: max(0.0, w[s] * total - float((pos.get(s) or {}).get("value") or 0)) for s in w}
    need = sum(short.values())
    if need <= deposit + 1e-12:
        extra = deposit - need
        alloc = {s: short[s] + extra * w[s] for s in w}
    else:  # find the level lam with sum(max(0, short - lam)) == deposit
        vals = sorted(short.values(), reverse=True)
        lam, run = 0.0, 0.0
        for i, v in enumerate(vals):
            run += v
            nxt = vals[i + 1] if i + 1 < len(vals) else 0.0
            cand = (run - deposit) / (i + 1)
            if cand >= nxt:
                lam = cand
                break
        alloc = {s: max(0.0, short[s] - lam) for s in w}
    buys, notes, spent = [], [], 0.0

    def pcad(p):
        return float(p["price"]) * (fx_usdcad if (p.get("currency") or "CAD").upper() == "USD" else 1.0)
    for s in w:
        p = pos.get(s)
        if not p or not p.get("price"):
            if alloc[s] > 0:
                notes.append(f"No price for {s}: left out.")
            continue
        unit = pcad(p)
        qty = math.floor(alloc[s] / unit * 1e4) / 1e4 if p.get("fractional") else math.floor(alloc[s] / unit + 1e-9)
        if qty > 0:
            buys.append({"symbol": s, "qty": qty, "price": float(p["price"]), "currency": (p.get("currency") or "CAD").upper(),
                         "fractional": bool(p.get("fractional")), "costCad": qty * unit, "target": w[s] * 100})
            spent += qty * unit
    # whole-share leftovers: one more share of the most underweight name that still fits
    while True:
        left = deposit - spent
        bought = {b["symbol"]: b["costCad"] for b in buys}
        cands = [s for s in w if pos.get(s) and pos[s].get("price") and not pos[s].get("fractional")
                 and pcad(pos[s]) <= left + 1e-9 and short[s] - bought.get(s, 0.0) > 0]
        if not cands:
            break
        s = max(cands, key=lambda x: short[x] - bought.get(x, 0.0))
        unit = pcad(pos[s])
        b = next((b for b in buys if b["symbol"] == s), None)
        if b:
            b["qty"] += 1
            b["costCad"] += unit
        else:
            p = pos[s]
            buys.append({"symbol": s, "qty": 1, "price": float(p["price"]), "currency": (p.get("currency") or "CAD").upper(),
                         "fractional": False, "costCad": unit, "target": w[s] * 100})
        spent += unit
    for b in buys:
        v0 = float((pos.get(b["symbol"]) or {}).get("value") or 0)
        b["weightBefore"] = v0 / (total - deposit) * 100 if total - deposit > 0 else 0.0
        b["weightAfter"] = (v0 + b["costCad"]) / total * 100 if total > 0 else 0.0
    if any(b["currency"] == "USD" for b in buys):
        usd = sum(b["costCad"] for b in buys if b["currency"] == "USD")
        notes.append(f"USD buys need about C${usd:,.2f} converted to USD (Wealthsimple converts at its own rate).")
    return {"buys": buys, "spent": spent, "leftover": deposit - spent, "notes": notes}


# ---------------------------------------------------------------- data
def _read(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def _sync_meta() -> tuple[dict[str, str | None], dict[str, dict]]:
    """({account name: kind}, {symbol: security info}) from the last sync's activities file."""
    doc = _read(ACTIVITIES_FILE, {}) or {}
    kinds = {a.get("name"): a.get("kind") for a in (doc.get("accounts") or {}).values()}
    secs = {s.get("symbol"): s for s in (doc.get("securities") or {}).values() if s.get("symbol")}
    return kinds, secs


FREQ = {"MONTHLY": 12, "QUARTERLY": 4, "SEMI_ANNUALLY": 2, "SEMIANNUALLY": 2, "ANNUALLY": 1, "YEARLY": 1}


def _div_history(symbol: str) -> dict[str, Any]:
    import yfinance as yf

    def build():
        s = yf.Ticker(symbol).dividends
        if s is None or s.empty:
            return {"dates": [], "amounts": []}
        s = s[s.index >= s.index[-1] - __import__("pandas").Timedelta(days=800)]
        return {"dates": [d.date().isoformat() for d in s.index], "amounts": [float(v) for v in s.values]}
    try:
        d, _ = saved(f"divs-{symbol}", 12 * 3600, build)
        return d
    except Exception:
        return {"dates": [], "amounts": []}


def div_info(symbol: str, sec: dict | None, today: date) -> dict[str, Any]:
    h = _div_history(symbol)
    dates, amts = h["dates"], h["amounts"]
    out = {"perShare": regular_payment(amts), "freq": None, "lastEx": dates[-1] if dates else None, "payOffset": 0,
           "history": [{"ex": d, "amount": a} for d, a in zip(dates[-8:], amts[-8:])], "declared": None}
    f = FREQ.get(str((sec or {}).get("divFrequency") or "").upper())
    if not f and len(dates) >= 2:
        yr = [d for d in dates if d >= (today - timedelta(days=366)).isoformat()]
        n = len(yr) if len(yr) >= 1 else 1
        f = min((12, 4, 2, 1), key=lambda x: abs(x - n))
    elif not f and len(dates) == 1:
        f = 1
    out["freq"] = f
    for e in (sec or {}).get("events") or []:  # declared by the issuer: use its dates
        if e.get("exDividendDate"):
            out["declared"] = e
            if e.get("payableDate"):
                out["payOffset"] = (date.fromisoformat(e["payableDate"]) - date.fromisoformat(e["exDividendDate"])).days
            if not out["lastEx"] or e["exDividendDate"] > out["lastEx"]:
                out["lastEx"] = e["exDividendDate"]
    if out["perShare"] and not (sec or {}).get("events") and out["lastEx"] and out["lastEx"] < (today - timedelta(days=400)).isoformat():
        out["perShare"] = None  # stopped paying
    return out


def _fx() -> float:
    import yfinance as yf

    def build():
        h = yf.Ticker("CAD=X").history(period="5d")
        return float(h["Close"].dropna().iloc[-1])
    try:
        v, _ = saved("fx-usdcad", 3600, build)
        return v
    except Exception:
        return 1.37


def _prices(symbols: list[str]) -> dict[str, float | None]:
    import yfinance as yf

    def one(s):
        def build():
            h = yf.Ticker(s).history(period="5d")
            return float(h["Close"].dropna().iloc[-1])
        try:
            v, _ = saved(f"px-{s}", 300, build)
            return v
        except Exception:
            return None
    with ThreadPoolExecutor(6) as pool:
        return dict(zip(symbols, pool.map(one, symbols)))


def _holdings() -> list[dict]:
    return (_read(HOLDINGS_FILE, {}) or {}).get("holdings") or []


# ---------------------------------------------------------------- API
@router.get("")
def income():
    today = date.today()
    holdings = [h for h in _holdings() if h.get("type") not in ("Commodities", "Crypto")]  # no dividends
    kinds, secs = _sync_meta()
    syms = sorted({h["symbol"] for h in holdings})
    with ThreadPoolExecutor(6) as pool:
        div = dict(zip(syms, pool.map(lambda s: div_info(s, secs.get(s), today), syms)))
    fx = _fx()
    proj = project(holdings, div, kinds, today, fx)
    acts = (_read(ACTIVITIES_FILE, {}) or {}).get("activities") or []
    accts = (_read(ACTIVITIES_FILE, {}) or {}).get("accounts") or {}
    received = [{"date": a["date"], "symbol": a.get("symbol"), "account": (accts.get(a["account"]) or {}).get("name") or a["account"],
                 "net": a["amount"], "withholding": a.get("withholding") or 0, "currency": a.get("currency"),
                 "payableDate": a.get("payableDate"), "grossRate": a.get("grossRate")}
                for a in acts if a.get("side") == "dividend"]
    received.sort(key=lambda r: r["date"], reverse=True)
    upcoming = []
    for r in proj["rows"]:
        d = div.get(r["symbol"]) or {}
        dec = d.get("declared")
        nxt = r["payments"][0] if r["payments"] else None
        if dec or nxt:
            upcoming.append({"symbol": r["symbol"], "account": r["account"], "declared": bool(dec),
                             "ex": (dec or {}).get("exDividendDate") or (nxt or {}).get("ex"),
                             "pay": (dec or {}).get("payableDate") or (nxt or {}).get("pay"),
                             "net": (nxt or {}).get("net"), "currency": r["currency"]})
    upcoming.sort(key=lambda u: u["ex"] or "9999")
    return {"asOf": today.isoformat(), "fx": fx, "kinds": kinds, "synced": bool(secs), "projection": proj,
            "received": received[:200], "upcoming": upcoming,
            "history": {s: d.get("history") for s, d in div.items()}}


@router.get("/targets")
def get_targets():
    return _read(TARGETS_FILE, {}) or {}


class Targets(BaseModel):
    account: str
    targets: dict[str, float]


@router.put("/targets")
def put_targets(body: Targets):
    clean = {s.strip().upper(): round(float(v), 4) for s, v in body.targets.items() if s.strip() and v and float(v) > 0}
    with _lock:
        t = _read(TARGETS_FILE, {}) or {}
        t[body.account] = clean
        TARGETS_FILE.write_text(json.dumps(t, indent=1) + "\n", encoding="utf-8")
    return t


class PlanReq(BaseModel):
    account: str
    deposit: float


@router.post("/plan")
def plan(body: PlanReq):
    if body.deposit <= 0 or body.deposit > 10_000_000:
        raise HTTPException(400, "Enter a deposit amount.")
    targets = (_read(TARGETS_FILE, {}) or {}).get(body.account) or {}
    _kinds, secs = _sync_meta()
    held = [h for h in _holdings() if h.get("account") == body.account]
    syms = sorted({h["symbol"] for h in held} | set(targets))
    px = _prices(syms)
    fx = _fx()
    ccy = {h["symbol"]: (h.get("currency") or "CAD").upper() for h in held}
    for s in syms:
        if s not in ccy:
            ccy[s] = "CAD" if s.endswith(CA_SUFFIXES) else "USD"
    qty: dict[str, float] = {}
    for h in held:
        qty[h["symbol"]] = qty.get(h["symbol"], 0.0) + float(h.get("quantity") or 0)

    def fractional(s):
        f = (secs.get(s) or {}).get("fractional")
        if f is not None:
            return f
        return any(abs(q - round(q)) > 1e-9 for q in [qty.get(s, 0.0)])  # already held in fractions
    positions = [{"symbol": s, "value": qty.get(s, 0.0) * (px.get(s) or 0) * (fx if ccy[s] == "USD" else 1.0),
                  "price": px.get(s), "currency": ccy[s], "fractional": fractional(s)} for s in syms]
    out = plan_buys(positions, targets, body.deposit, fx)
    out.update({"account": body.account, "deposit": body.deposit, "fx": fx, "positions": positions, "targets": targets})
    return out

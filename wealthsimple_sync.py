"""Local read-only Wealthsimple portfolio sync via ws-api (GraphQL OAuth + 2FA).

Never stores your Wealthsimple password — only persists the read-only OAuth session token
in wealthsimple_session.json (git-ignored) and writes synced positions into holdings.json
(backing up the previous holdings.json to holdings.backup.json on first sync).

Endpoints (all localhost-only):
  GET  /api/wealthsimple/status          Connection & last-sync metadata
  POST /api/wealthsimple/login           Sign in with email/password (+ optional 2FA OTP) and sync
  POST /api/wealthsimple/sync            Re-sync holdings & lots using the saved OAuth session
  POST /api/wealthsimple/disconnect      Remove saved OAuth session (optionally restore backup)
  POST /api/wealthsimple/restore-backup  Restore holdings.json from holdings.backup.json
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from cache import drop

ROOT = Path(__file__).parent
HOLDINGS_FILE = ROOT / "holdings.json"
BACKUP_FILE = ROOT / "holdings.backup.json"
SESSION_FILE = ROOT / "wealthsimple_session.json"
META_FILE = ROOT / "wealthsimple_meta.json"
HISTORY_FILE = ROOT / "wealthsimple_history.json"

router = APIRouter(prefix="/api/wealthsimple")

PALETTE = [
    "#5b8ec9", "#2e659e", "#3a3a3c", "#96151d", "#2a7f62",
    "#7c5cbf", "#c47d2b", "#3d6b82", "#8c4a6e", "#4e7a51",
]
UNHEDGED_USD_CAD_ETFS = {
    "VFV", "VUN", "VOO", "XUS", "XUU", "ZSP", "ZQQ", "QQC", "TEC", "XQQ", "HXQ", "HXS",
}


def _require_local(req: Request) -> None:
    host = req.client.host if req.client else ""
    if host not in ("127.0.0.1", "::1", "localhost") or req.headers.get("x-forwarded-for") or req.headers.get("tailscale-user-login"):
        raise HTTPException(403, "Wealthsimple sync is only available locally on this PC.")


def _save_session_json(raw: str, _username: str | None = None) -> None:
    SESSION_FILE.write_text(raw, encoding="utf-8")


def _load_meta() -> dict[str, Any]:
    if not META_FILE.is_file():
        return {}
    try:
        return json.loads(META_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save_meta(meta: dict[str, Any]) -> None:
    META_FILE.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")


def _f(val: Any, default: float = 0.0) -> float:
    try:
        x = float(val)
        return x if math.isfinite(x) else default
    except (TypeError, ValueError):
        return default


def _to_yahoo_symbol(sym: str, exchange: str, mic: str, sec_type: str, currency: str, name: str = "") -> str:
    s = (sym or "").strip().upper()
    if not s:
        return ""
    ex = (exchange or "").upper()
    m = (mic or "").upper()
    st = (sec_type or "").lower()
    nm = (name or "").lower()

    # Wealthsimple physically backed gold uses server.py's built-in GC=F * USD/CAD proxy
    if s == "GOLD" and ("physically backed" in nm or "commodity" in st or "precious" in st or not ex):
        return "GOLD"

    if "crypto" in st or ex == "CRYPTO":
        base = s.split("-")[0]
        return f"{base}-USD"

    # Canadian CDRs list on Cboe Canada (NEO -> .NE)
    if currency == "CAD" and "cdr" in nm:
        return s.replace(".", "-") + ".NE"

    # Canadian exchanges
    if ex in ("TSX", "TSE", "XTSE") or m == "XTSE":
        return s.replace(".", "-") + ".TO"
    if ex in ("TSX-V", "TSXV", "XTSX", "CDNX") or m == "XTSX":
        return s.replace(".", "-") + ".V"
    if ex in ("NEO", "NEOE", "CBOE", "AEQUITAS") or m == "NEOE":
        return s.replace(".", "-") + ".NE"
    if ex in ("CSE", "CNSX", "XCNQ") or m == "XCNQ":
        return s.replace(".", "-") + ".CN"

    # Fallback: if CAD currency and no US exchange indicator, assume TSX
    if currency == "CAD" and ex not in ("NYSE", "NASDAQ", "ARCA", "BATS", "AMEX", "XNAS", "XNYS", "ARCX"):
        return s.replace(".", "-") + ".TO"

    # US equities/ETFs (BRK.B -> BRK-B)
    return s.replace(".", "-")


def _short_account_name(acct: dict[str, Any], seen: dict[str, int]) -> str:
    desc = (acct.get("description") or acct.get("nickname") or acct.get("unifiedAccountType") or "Wealthsimple").strip()
    low = desc.lower()
    if "tfsa" in low:
        base = "TFSA"
    elif "fhsa" in low:
        base = "FHSA"
    elif "rrsp" in low:
        base = "RRSP"
    elif "resp" in low:
        base = "RESP"
    elif "lira" in low:
        base = "LIRA"
    elif "crypto" in low:
        base = "Crypto"
    elif "margin" in low:
        base = "Margin"
    elif "non-registered" in low or "non_registered" in low or "personal" in low:
        base = "Non-Reg"
    elif "cash" in low or "chequing" in low or "spending" in low:
        base = "Cash"
    else:
        base = desc[:24]
    cnt = seen.get(base, 0) + 1
    seen[base] = cnt
    return base if cnt == 1 else f"{base} {cnt}"


def _color_for(ticker: str) -> str:
    h = int(hashlib.md5(ticker.encode("utf-8")).hexdigest()[:8], 16)
    return PALETTE[h % len(PALETTE)]


def _infer_type(sec_type: str, currency: str, name: str) -> str:
    st = (sec_type or "").lower()
    nm = (name or "").lower()
    if "crypto" in st:
        return "Crypto"
    if "bond" in nm or "fixed income" in nm or "treasury" in nm or "aggregate" in nm:
        return "Fixed income"
    if "gold" in nm or "silver" in nm or "commodity" in nm:
        return "Commodities"
    if currency == "CAD":
        return "Canadian equity"
    return "US equity"


def _clear_server_portfolio_caches() -> None:
    drop("quotes")
    drop("pf:closes")
    try:
        import server
        server._cache.pop("quotes", None)
        server._cache.pop("pf:closes", None)
    except Exception:
        pass
    try:
        import portfolio_ext
        portfolio_ext._CLOSES_CACHE.clear()
    except Exception:
        pass


def _extract_lots_for_account(ws, account_id: str) -> dict[str, list[dict[str, Any]]]:
    """Pull recent BUY/SELL activities for one account and group them by security_id."""
    by_sec: dict[str, list[dict[str, Any]]] = {}
    try:
        acts = ws.get_activities(account_id, how_many=100, ignore_rejected=True)
    except Exception:
        return by_sec

    for a in acts or []:
        if not isinstance(a, dict):
            continue
        atype = str(a.get("type") or "").upper()
        sub = str(a.get("subType") or "").upper()
        if "BUY" in atype or "BUY" in sub:
            side = "buy"
        elif "SELL" in atype or "SELL" in sub:
            side = "sell"
        else:
            continue

        sec_id = a.get("securityId") or (a.get("assetSymbol") or "")
        qty = abs(_f(a.get("assetQuantity"), 0.0))
        amt = abs(_f(a.get("amount"), 0.0))
        if not sec_id or qty <= 0:
            continue
        occ = str(a.get("occurredAt") or "")[:10]
        if len(occ) != 10:
            continue
        px = round(amt / qty, 6) if amt > 0 else 0.0
        by_sec.setdefault(sec_id, []).append({
            "id": str(a.get("canonicalId") or uuid.uuid4().hex[:8]),
            "type": side,
            "date": occ,
            "quantity": round(qty, 6),
            "price": px,
            "currency": (a.get("currency") or "").upper() or None,
            "fxRate": _num(a.get("fxRate")),
            "fees": 0.0,
        })
    for sec_id in by_sec:
        by_sec[sec_id].sort(key=lambda x: x["date"])
    return by_sec


# ---------------------------------------------------------------- activities for the journal and dividends
TRADE_TYPES = {"DIY_BUY", "DIY_SELL", "MANAGED_BUY", "MANAGED_SELL", "CRYPTO_BUY", "CRYPTO_SELL", "NEW_ISSUE_BUY"}


def _num(v: Any) -> float | None:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


def normalize_activity(a: dict[str, Any], account_id: str) -> dict[str, Any] | None:
    """One filled buy, sell or cash dividend in the journal's shape; None for anything else (deposits, interest,
    transfers, orders not filled yet)."""
    atype = str(a.get("type") or "").upper()
    if atype in TRADE_TYPES:
        side = "buy" if atype.endswith("_BUY") else "sell"
    elif atype == "DIVIDEND":
        side = "dividend"
    else:
        return None
    qty = abs(_num(a.get("assetQuantity")) or 0.0)
    amount = abs(_num(a.get("amount")) or 0.0)
    if side != "dividend" and qty <= 0:
        return None
    occ = str(a.get("occurredAt") or "")
    if len(occ) < 10:
        return None
    return {
        "id": str(a.get("canonicalId") or ""),
        "account": account_id,
        "securityId": a.get("securityId") or "",
        "date": occ[:10],
        "time": occ[11:16] if len(occ) >= 16 else "",
        "side": side,
        "qty": round(qty, 8),
        "price": round(amount / qty, 6) if qty > 0 and side != "dividend" else None,
        "amount": round(amount, 4),
        "currency": (a.get("currency") or "").upper(),
        "fees": abs(_num(a.get("fees")) or 0.0),
        "fxRate": _num(a.get("fxRate")),
        "realizedPnl": _num(a.get("realizedPnl")),
        "withholding": abs(_num(a.get("withholdingTaxAmount")) or 0.0),
        "payableDate": (a.get("payableDate") or None) and str(a["payableDate"])[:10],
        "recordDate": (a.get("recordDate") or None) and str(a["recordDate"])[:10],
        "grossRate": _num(a.get("grossDividendRate")),
    }


def to_security_currency(a: dict[str, Any], sec_ccy: str) -> dict[str, Any]:
    """Wealthsimple reports a US stock bought from a CAD account in CAD, with the rate it used. Convert the money
    fields to the security's own currency so fills compare with its quotes. USD/CAD is above 1 whichever way it's
    quoted, so the rate's direction is read from its size. Without a rate the fill is left as is and flagged."""
    src, dst = (a.get("currency") or "").upper(), (sec_ccy or "").upper()
    if not src or not dst or src == dst:
        return a
    fx = a.get("fxRate")
    if not fx or fx <= 0:
        a["fxUnknown"] = True
        return a
    usd_per_cad = 1 / fx if fx > 1 else fx  # CAD -> USD multiplier
    k = usd_per_cad if (src, dst) == ("CAD", "USD") else 1 / usd_per_cad if (src, dst) == ("USD", "CAD") else None
    if k is None:
        a["fxUnknown"] = True
        return a
    for f in ("price", "amount", "fees", "realizedPnl", "withholding"):
        if a.get(f) is not None:
            a[f] = a[f] * k
    a["reportedCurrency"], a["currency"] = src, dst
    return a


def account_kind(acct: dict[str, Any]) -> str:
    """TFSA / FHSA / RRSP / RESP / NONREG / CRYPTO / CASH, from the account id and Wealthsimple's account type
    (not the display name, which can be a nickname). Withholding tax depends on it."""
    text = f"{acct.get('unifiedAccountType') or ''} {acct.get('id') or ''}".lower()
    for key, kind in (("crypto", "CRYPTO"), ("fhsa", "FHSA"), ("tfsa", "TFSA"), ("rrsp", "RRSP"), ("rrif", "RRSP"),
                      ("lira", "RRSP"), ("resp", "RESP"), ("cash", "CASH"), ("non-registered", "NONREG"),
                      ("non_registered", "NONREG"), ("margin", "NONREG")):
        if key in text:
            return kind
    return "NONREG"


def fractional_allowed(market_data: dict[str, Any] | None) -> bool | None:
    """Whether Wealthsimple lets this security be bought in fractions; None when it didn't say."""
    subs = (market_data or {}).get("allowedOrderSubtypes")
    if not isinstance(subs, list):
        return None
    return any("FRACTION" in str(s).upper() for s in subs)


ACTIVITIES_FILE = ROOT / "wealthsimple_activities.json"


def _save_activities(ws, raw_accounts: list[dict[str, Any]], held: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Every buy, sell and dividend in each investment account, plus what the journal, dividend calendar and
    rebalancer need to know about each security. `held` maps security id -> the holding entry built by the sync."""
    market: dict[str, Any] = {}
    try:  # ws-api looks each traded security up once while describing activities; keep those answers
        ws.set_security_market_data_cache(lambda k: market.get(k), lambda k, v: market.setdefault(k, v))
    except Exception:
        pass
    accounts: dict[str, dict[str, Any]] = {}
    acts: list[dict[str, Any]] = []
    seen_names: dict[str, int] = {}
    for acct in raw_accounts:
        aid = acct.get("id")
        if not aid:
            continue
        kind = account_kind(acct)
        accounts[aid] = {"name": _short_account_name(acct, seen_names), "kind": kind}
        if kind == "CASH":
            continue
        try:
            raw = ws.get_activities(aid, load_all=True, ignore_rejected=True) or []
        except Exception:
            continue
        for a in raw:
            n = normalize_activity(a, aid) if isinstance(a, dict) else None
            if n and n["securityId"]:
                acts.append(n)
    sec_ids = {a["securityId"] for a in acts} | set(held)
    securities: dict[str, dict[str, Any]] = {}
    for sid in sorted(sec_ids):
        md = market.get(sid)
        if md is None:
            try:
                md = ws.get_security_market_data(sid)
            except Exception:
                md = None
        stock = (md or {}).get("stock") or {}
        h = held.get(sid) or {}
        ccy = (h.get("currency") or ((md or {}).get("fundamentals") or {}).get("currency")
               or next((a["currency"] for a in acts if a["securityId"] == sid and a["currency"]), "") or "CAD").upper()
        ticker = (h.get("ticker") or stock.get("symbol") or "").upper()
        symbol = h.get("symbol") or (_to_yahoo_symbol(ticker, stock.get("primaryExchange") or "", stock.get("primaryMic") or "",
                                                       "", ccy, stock.get("name") or "") if ticker else "")
        info = {"symbol": symbol, "ticker": ticker, "name": h.get("name") or stock.get("name") or ticker,
                "currency": ccy, "fractional": fractional_allowed(md), "divFrequency": stock.get("dividendFrequency"),
                "events": []}
        if sid in held:  # declared dividends (ex / pay dates) for what's held now
            try:
                dd = ws.get_security_dividend_details(sid) or {}
                info["events"] = [{k: (e.get(k) or None) and str(e[k])[:10] for k in ("exDividendDate", "payableDate", "recordDate")}
                                  for e in (dd.get("events") or []) if isinstance(e, dict)]
                info["divFrequency"] = ((dd.get("stock") or {}).get("dividendFrequency")) or info["divFrequency"]
            except Exception:
                pass
        securities[sid] = info
    for a in acts:
        sec = securities.get(a["securityId"], {})
        a["symbol"] = sec.get("symbol") or ""
        if a["side"] != "dividend" and sec.get("currency"):
            to_security_currency(a, sec["currency"])
    acts.sort(key=lambda a: (a["date"], a["time"], a["id"]))
    doc = {"asOf": datetime.now(timezone.utc).isoformat(), "accounts": accounts, "securities": securities,
           "activities": acts}
    ACTIVITIES_FILE.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    return doc


def _sync_with_client(ws) -> dict[str, Any]:
    """Fetch all open Wealthsimple accounts, positions, cash, and lots; write holdings.json."""
    accounts = ws.get_accounts(open_only=True, use_cache=False) or []
    identity_id = (ws.get_token_info() or {}).get("identity_canonical_id")

    seen_names: dict[str, int] = {}
    holdings: list[dict[str, Any]] = []
    held: dict[str, dict[str, Any]] = {}  # security id -> holding, for the activities file
    acct_summaries: list[dict[str, Any]] = []
    total_cash_cad = 0.0
    total_cash_usd = 0.0

    for acct in accounts:
        acct_id = acct.get("id")
        if not acct_id:
            continue
        acct_name = _short_account_name(acct, seen_names)
        acct_ccy = (acct.get("currency") or "CAD").upper()

        # Check cash / balances for summary
        cash_val = 0.0
        try:
            bals = ws.get_account_balances(acct_id) or {}
            if isinstance(bals, dict):
                cash_val = _f(bals.get("sec-c-cad"), 0.0) + _f(bals.get("sec-c-usd"), 0.0)
                total_cash_cad += _f(bals.get("sec-c-cad"), 0.0)
                total_cash_usd += _f(bals.get("sec-c-usd"), 0.0)
        except Exception:
            pass

        # Fetch positions for this specific account
        try:
            positions = ws.do_graphql_query(
                "FetchIdentityPositions",
                {
                    "identityId": identity_id,
                    "currency": "CAD",
                    "accountIds": [acct_id],
                    "aggregated": False,
                    "includeSecurity": True,
                    "includeAccountData": True,
                    "includeOneDayReturnsBaseline": False,
                },
                "identity.financials.current.positions.edges",
                "array",
                load_all_pages=True,
            )
        except Exception:
            positions = []

        lots_by_sec = _extract_lots_for_account(ws, acct_id) if positions else {}
        acct_pos_count = 0

        for pos in positions or []:
            if not isinstance(pos, dict):
                continue
            qty = _f(pos.get("quantity"), 0.0)
            if qty <= 1e-8:
                continue

            sec = pos.get("security") or {}
            sec_id = sec.get("id") or ""
            stock = sec.get("stock") or {}
            raw_sym = (stock.get("symbol") or "").strip().upper()
            if not raw_sym and sec_id:
                try:
                    raw_sym = (ws.security_id_to_symbol(sec_id) or "").strip().upper()
                except Exception:
                    raw_sym = ""
            if not raw_sym:
                continue

            sec_type = sec.get("securityType") or ""
            if "option" in str(sec_type).lower():
                continue  # skip options contracts in equity holdings table

            exchange = stock.get("primaryExchange") or ""
            mic = stock.get("primaryMic") or ""
            sec_ccy = (sec.get("currency") or acct_ccy or "CAD").upper()
            if "crypto" in str(sec_type).lower():
                sec_ccy = "USD"  # Yahoo crypto tickers (BTC-USD) price in USD

            name = (stock.get("name") or raw_sym).strip()
            yahoo_sym = _to_yahoo_symbol(raw_sym, exchange, mic, sec_type, sec_ccy, name)
            if not yahoo_sym:
                continue

            # Book cost in the security's native currency
            bv = pos.get("bookValue") or {}
            mbv = pos.get("marketBookValue") or {}
            avg_p = pos.get("averagePrice") or {}
            cost = 0.0
            if (bv.get("currency") or "").upper() == sec_ccy and _f(bv.get("amount")) > 0:
                cost = _f(bv.get("amount"))
            elif (mbv.get("currency") or "").upper() == sec_ccy and _f(mbv.get("amount")) > 0:
                cost = _f(mbv.get("amount"))
            elif (avg_p.get("currency") or "").upper() == sec_ccy and _f(avg_p.get("amount")) > 0:
                cost = _f(avg_p.get("amount")) * qty
            else:
                raw_cost = _f(bv.get("amount")) or _f(mbv.get("amount")) or 0.0
                raw_ccy = (bv.get("currency") or mbv.get("currency") or "").upper()
                if raw_cost > 0 and raw_ccy and raw_ccy != sec_ccy:
                    try:
                        import yfinance as yf
                        usdcad = float(yf.Ticker("CAD=X").fast_info["last_price"])
                    except Exception:
                        usdcad = 1.40
                    if raw_ccy == "CAD" and sec_ccy == "USD" and usdcad > 0:
                        raw_cost = raw_cost / usdcad
                    elif raw_ccy == "USD" and sec_ccy == "CAD" and usdcad > 0:
                        raw_cost = raw_cost * usdcad
                cost = raw_cost

            raw_lots = lots_by_sec.get(sec_id) or lots_by_sec.get(raw_sym) or []
            sec_lots = []
            for l in raw_lots:
                lc = dict(l)
                l_ccy = lc.pop("currency", None)
                l_fx = lc.pop("fxRate", None)
                if l_ccy and l_ccy != sec_ccy and l_fx and l_fx > 0:
                    rate = l_fx if l_fx > 1.0 else (1.0 / l_fx)
                    lc["price"] = round(lc["price"] / rate if (l_ccy == "CAD" and sec_ccy == "USD") else lc["price"] * rate, 6)
                sec_lots.append(lc)
            buy_dates = [l["date"] for l in sec_lots if l["type"] == "buy"]
            bought = min(buy_dates) if buy_dates else date.today().isoformat()

            entry: dict[str, Any] = {
                "symbol": yahoo_sym,
                "ticker": raw_sym,
                "name": name,
                "account": acct_name,
                "currency": sec_ccy,
                "quantity": round(qty, 6),
                "cost": round(cost, 2),
                "bought": bought,
                "type": _infer_type(sec_type, sec_ccy, name),
                "color": _color_for(raw_sym),
                "logo": raw_sym[:1].upper(),
            }
            if sec_ccy == "CAD" and raw_sym in UNHEDGED_USD_CAD_ETFS:
                entry["exposure"] = "USD"
            # Only attach activity lots when they reconcile with Wealthsimple's open quantity
            # (prevents partial activity windows from distorting open qty / realized P&L)
            if sec_lots:
                net_lot_qty = sum(l["quantity"] if l["type"] == "buy" else -l["quantity"] for l in sec_lots)
                if net_lot_qty > 0 and abs(net_lot_qty - qty) / max(qty, 1e-9) < 0.02:
                    entry["lots"] = sec_lots

            holdings.append(entry)
            if sec_id:
                held.setdefault(sec_id, entry)
            acct_pos_count += 1

        acct_summaries.append({
            "id": acct_id,
            "name": acct_name,
            "currency": acct_ccy,
            "positions": acct_pos_count,
            "cash": round(cash_val, 2),
        })

    if not holdings:
        raise HTTPException(
            400,
            "Connected to Wealthsimple, but no open equity/ETF/crypto positions were found. "
            "Your existing holdings.json was left untouched.",
        )

    # Back up original holdings.json once before first overwrite
    if HOLDINGS_FILE.is_file() and not BACKUP_FILE.is_file():
        BACKUP_FILE.write_text(HOLDINGS_FILE.read_text(encoding="utf-8"), encoding="utf-8")

    now_iso = datetime.now(timezone.utc).isoformat()
    doc = {
        "_note": f"Synced from Wealthsimple (read-only) at {now_iso}. Original model portfolio backed up in holdings.backup.json.",
        "holdings": holdings,
    }
    HOLDINGS_FILE.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    _clear_server_portfolio_caches()

    meta = {
        "lastSynced": now_iso,
        "accountCount": len(acct_summaries),
        "holdingCount": len(holdings),
        "accounts": acct_summaries,
        "cashCad": round(total_cash_cad, 2),
        "cashUsd": round(total_cash_usd, 2),
    }
    _save_meta(meta)
    try:
        _fetch_and_save_history(ws, acct_summaries)
    except Exception:
        pass
    try:  # trades and dividends for the journal, dividend calendar and rebalancer
        acts = _save_activities(ws, accounts, held)
        meta["activityCount"] = len(acts["activities"])
        _save_meta(meta)
    except Exception:
        pass
    return {"status": "synced", **meta}


def _fetch_and_save_history(ws, acct_summaries: list[dict[str, Any]]) -> dict[str, Any]:
    """Pull daily historical financials (netLiquidationValueV2 + netDepositsV2) for each investment account."""
    by_acct: dict[str, list[dict[str, Any]]] = {}
    for a in acct_summaries:
        aid = a.get("id") or ""
        name = a.get("name") or aid
        # Skip pure spending/chequing accounts with no investment positions
        if "cash-msb" in aid.lower() and not a.get("positions"):
            continue
        try:
            raw = ws.get_account_historical_financials(aid, currency="CAD", resolution="DAILY") or []
        except Exception:
            continue
        pts = []
        for row in raw:
            d = row.get("date")
            if not d:
                continue
            v = _f((row.get("netLiquidationValueV2") or {}).get("amount"), 0.0)
            dep = _f((row.get("netDepositsV2") or {}).get("amount"), 0.0)
            if v > 0 or dep > 0:
                pts.append({"t": str(d)[:10], "v": round(v, 2), "d": round(dep, 2)})
        if pts:
            pts.sort(key=lambda x: x["t"])
            by_acct[name] = pts
    payload = {"asOf": datetime.now(timezone.utc).isoformat(), "accounts": by_acct}
    HISTORY_FILE.write_text(json.dumps(payload), encoding="utf-8")
    return payload


def _load_or_fetch_history() -> dict[str, Any] | None:
    if HISTORY_FILE.is_file():
        try:
            data = json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
            as_of = data.get("asOf")
            if as_of:
                age = (datetime.now(timezone.utc) - datetime.fromisoformat(as_of)).total_seconds()
                if age < 3600 and data.get("accounts"):
                    return data
        except Exception:
            pass
    if not SESSION_FILE.is_file():
        return None
    try:
        from ws_api import WSAPISession, WealthsimpleAPI
        sess = WSAPISession.from_json(SESSION_FILE.read_text(encoding="utf-8"))
        ws = WealthsimpleAPI.from_token(sess, persist_session_fct=_save_session_json)
        meta = _load_meta()
        accts = meta.get("accounts") or []
        if not accts:
            raw_accts = ws.get_accounts(open_only=True, use_cache=False) or []
            seen: dict[str, int] = {}
            accts = [{"id": a["id"], "name": _short_account_name(a, seen), "positions": 1} for a in raw_accts if a.get("id")]
        return _fetch_and_save_history(ws, accts)
    except Exception:
        if HISTORY_FILE.is_file():
            try:
                return json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
            except Exception:
                pass
        return None


def compute_ws_history(rng: str = "1Y", account: str = "All", mode: str = "twr") -> dict[str, Any]:
    """Compute true Wealthsimple daily account financials: Time-Weighted Return (TWR) vs S&P 500 & TSX,
    or actual CAD Account Value vs Net Deposits."""
    import pandas as pd
    import yfinance as yf
    from datetime import timedelta

    data = _load_or_fetch_history()
    if not data or not data.get("accounts"):
        raise HTTPException(404, "No Wealthsimple historical financials available yet.")

    accts_map: dict[str, list[dict[str, Any]]] = data["accounts"]
    if account != "All":
        chosen = {account: accts_map[account]} if account in accts_map else {}
    else:
        chosen = accts_map
    if not chosen:
        raise HTTPException(404, f"No historical financials for account {account}.")

    # Combine daily value and net deposits across selected accounts (forward-fill gaps cleanly)
    frames_v = {}
    frames_d = {}
    for nm, pts in chosen.items():
        if not pts:
            continue
        idx = pd.to_datetime([p["t"] for p in pts])
        frames_v[nm] = pd.Series([p["v"] for p in pts], index=idx)
        frames_d[nm] = pd.Series([p["d"] for p in pts], index=idx)
    if not frames_v:
        raise HTTPException(404, "No historical points found.")

    df_v = pd.DataFrame(frames_v).sort_index().ffill().fillna(0.0)
    df_d = pd.DataFrame(frames_d).sort_index().ffill().fillna(0.0)
    tot_v = df_v.sum(axis=1)
    tot_d = df_d.sum(axis=1)
    hist = pd.DataFrame({"v": tot_v, "d": tot_d})
    hist = hist[hist["v"] > 0.5]
    if len(hist) < 2:
        raise HTTPException(503, "Not enough Wealthsimple history yet.")

    # Slice by range
    ranges = {"1M": 31, "6M": 183, "YTD": None, "1Y": 365, "2Y": 730, "5Y": 1826, "MAX": 10000}
    days = ranges.get(rng, 365)
    if days is None:
        start = pd.Timestamp(date(date.today().year - 1, 12, 31))
    else:
        start = pd.Timestamp(date.today() - timedelta(days=days))
    w = hist[hist.index >= start]
    if len(w) < 2:
        w = hist

    # Compute true daily Time-Weighted Return (TWR) stripping out deposits/withdrawals
    vals = w["v"].to_numpy(dtype=float)
    deps = w["d"].to_numpy(dtype=float)
    twr_idx = [100.0]
    for i in range(1, len(vals)):
        cf = deps[i] - deps[i - 1]
        v_prev = vals[i - 1]
        denom = v_prev + max(cf, 0.0)
        if denom > 1.0:
            r_day = (vals[i] - v_prev - cf) / denom
            r_day = max(-0.35, min(0.35, r_day))
        else:
            r_day = 0.0
        twr_idx.append(twr_idx[-1] * (1.0 + r_day))

    w = w.copy()
    w["twr"] = twr_idx

    # Fetch S&P 500 & S&P/TSX closes aligned to Wealthsimple dates
    benchmarks = {"^GSPC": "S&P 500", "^GSPTSE": "S&P/TSX"}
    try:
        from server import _pf_closes
        closes = _pf_closes()
    except Exception:
        raw_b = yf.download(list(benchmarks.keys()), period="5y", interval="1d", progress=False, auto_adjust=False)["Close"]
        closes = raw_b.ffill()
    for b in benchmarks:
        if b in closes:
            s = closes[b].reindex(w.index, method="ffill").bfill()
            w[b] = s
        else:
            w[b] = 100.0

    # Stats on weekday trading-day returns
    r_df = pd.DataFrame({
        "p": w["twr"].pct_change(),
        "^GSPC": w["^GSPC"].pct_change(),
        "^GSPTSE": w["^GSPTSE"].pct_change(),
    }).dropna()
    r_td = r_df[r_df.index.dayofweek < 5]
    if len(r_td) < 2:
        r_td = r_df

    twr_s = w["twr"]
    dd = twr_s / twr_s.cummax() - 1.0
    ann = 252 ** 0.5

    def _beta(b):
        var = r_td[b].var()
        return round(float(r_td["p"].cov(r_td[b]) / var), 4) if (var and math.isfinite(var)) else None

    def _corr(b):
        c = r_td["p"].corr(r_td[b])
        return round(float(c), 4) if (c is not None and math.isfinite(c)) else None

    tot_ret_pct = round(float((twr_s.iloc[-1] / twr_s.iloc[0] - 1.0) * 100.0), 2)
    vol_pct = round(float(r_td["p"].std() * ann * 100.0), 2) if len(r_td) > 1 else 0.0
    best_idx = r_td["p"].idxmax() if len(r_td) else w.index[0]
    worst_idx = r_td["p"].idxmin() if len(r_td) else w.index[0]

    end_val = round(float(w["v"].iloc[-1]), 2)
    end_dep = round(float(w["d"].iloc[-1]), 2)
    dollar_gain = round(end_val - end_dep, 2)

    stats = {
        "return": tot_ret_pct,
        "vol": vol_pct,
        "maxDrawdown": round(float(dd.min() * 100.0), 2),
        "drawdownNow": round(float(dd.iloc[-1] * 100.0), 2),
        "bestDay": {"date": best_idx.date().isoformat(), "pct": round(float(r_td["p"].loc[best_idx] * 100.0), 2) if len(r_td) else 0.0},
        "worstDay": {"date": worst_idx.date().isoformat(), "pct": round(float(r_td["p"].loc[worst_idx] * 100.0), 2) if len(r_td) else 0.0},
        "benchmarks": {
            b: {
                "name": n,
                "return": round(float((w[b].iloc[-1] / w[b].iloc[0] - 1.0) * 100.0), 2) if w[b].iloc[0] else 0.0,
                "beta": _beta(b),
                "corr": _corr(b),
                "vol": round(float(r_td[b].std() * ann * 100.0), 2) if len(r_td) > 1 else 0.0,
            }
            for b, n in benchmarks.items()
        },
        "days": int(len(r_td)),
        "endValue": end_val,
        "netDeposits": end_dep,
        "dollarGain": dollar_gain,
    }

    step = max(1, len(w) // 400)
    pts_df = w.iloc[::step]
    if pts_df.index[-1] != w.index[-1]:
        pts_df = pd.concat([pts_df, w.iloc[-1:]])

    start_iso = w.index[0].date().isoformat()
    if mode == "equity":
        points = [
            {"t": t.date().isoformat(), "c": round(float(row["v"]), 2), "dep": round(float(row["d"]), 2)}
            for t, row in pts_df.iterrows()
        ]
        note = (
            f"Actual Wealthsimple daily account value vs. cumulative net deposits (CAD) from {start_iso}. "
            f"Current value ${end_val:,.2f} on ${end_dep:,.2f} net deposits ({'+' if dollar_gain >= 0 else ''}${dollar_gain:,.2f})."
        )
    else:
        points = [
            {
                "t": t.date().isoformat(),
                "c": round(float(row["twr"]), 2),
                "v": round(float(row["v"]), 2),
                "dep": round(float(row["d"]), 2),
                **{b: round(float(row[b] / w[b].iloc[0] * 100.0), 2) if w[b].iloc[0] else 100.0 for b in benchmarks},
            }
            for t, row in pts_df.iterrows()
        ]
        note = (
            f"True Wealthsimple Time-Weighted Return (TWR, growth of 100) from {start_iso}, stripping out deposits & withdrawals "
            f"(includes real trades, cash, and dividends). Net deposits ${end_dep:,.2f} · Net gain {'+' if dollar_gain >= 0 else ''}${dollar_gain:,.2f} CAD."
        )

    return {
        "source": "wealthsimple",
        "mode": mode,
        "range": rng,
        "account": account,
        "stats": stats,
        "points": points,
        "note": note,
    }


@router.get("/history")
def ws_history(req: Request, range: str = "1Y", account: str = "All", mode: str = "twr"):
    _require_local(req)
    return compute_ws_history(rng=range, account=account, mode=mode)


class LoginReq(BaseModel):
    email: str
    password: str
    otp: str | None = None


class TokenReq(BaseModel):
    token: str
    refreshToken: str | None = None


class DisconnectReq(BaseModel):
    restoreBackup: bool = False


def _parse_browser_token(raw: str, explicit_refresh: str | None = None) -> dict[str, str | None]:
    """Accept a bare access token, 'Bearer <tok>', JSON ({access_token, refresh_token, ...}),
    or a DevTools 'Copy as cURL' / 'Copy as fetch' snippet and extract the OAuth fields."""
    text = (raw or "").strip()
    if not text:
        raise HTTPException(400, "Please paste your Wealthsimple token or cURL request.")

    # 1. Try JSON directly (or URL-encoded JSON from _oauth2_access_v2 cookie)
    for candidate in (text,):
        if candidate.startswith("{") and candidate.endswith("}"):
            try:
                obj = json.loads(candidate)
                if isinstance(obj, dict) and (obj.get("access_token") or obj.get("accessToken")):
                    return {
                        "access_token": str(obj.get("access_token") or obj.get("accessToken")).strip(),
                        "refresh_token": str(obj.get("refresh_token") or obj.get("refreshToken") or explicit_refresh or "").strip() or None,
                        "client_id": str(obj.get("client_id") or obj.get("clientId") or "").strip() or None,
                        "wssdi": str(obj.get("wssdi") or "").strip() or None,
                        "session_id": str(obj.get("session_id") or "").strip() or None,
                    }
            except Exception:
                pass

    # 2. Try extracting from 'Bearer <token>' (works for bare header, Copy as cURL, Copy as fetch)
    m_bearer = re.search(r"Bearer\s+([A-Za-z0-9._\-~+/=]{20,})", text, re.IGNORECASE)
    access_token = m_bearer.group(1).strip() if m_bearer else None

    m_dev = re.search(r"x-ws-device-id['\"]?\s*[:=]\s*['\"]?([A-Za-z0-9\-]{8,})", text, re.IGNORECASE)
    m_sid = re.search(r"x-ws-session-id['\"]?\s*[:=]\s*['\"]?([A-Za-z0-9\-]{8,})", text, re.IGNORECASE)
    m_wssdi = re.search(r"wssdi=([A-Za-z0-9\-]{8,})", text, re.IGNORECASE)
    m_ref = re.search(r"refresh_token['\"]?\s*[:=]\s*['\"]([A-Za-z0-9._\-~+/=]{20,})['\"]", text, re.IGNORECASE)

    # 3. Fallback: bare token pasted directly
    if not access_token:
        clean = text.strip().strip('"').strip("'")
        if len(clean) >= 20 and " " not in clean and "\n" not in clean:
            access_token = clean

    if not access_token:
        raise HTTPException(
            400,
            "Could not find a Bearer access token in what you pasted. "
            "In Edge DevTools → Network → click any 'graphql' request → right-click → Copy as cURL (or copy the Authorization header).",
        )

    return {
        "access_token": access_token,
        "refresh_token": (explicit_refresh.strip() if explicit_refresh else None) or (m_ref.group(1) if m_ref else None),
        "client_id": None,
        "wssdi": (m_dev.group(1) if m_dev else None) or (m_wssdi.group(1) if m_wssdi else None),
        "session_id": m_sid.group(1) if m_sid else None,
    }


@router.post("/token")
def ws_token_login(body: TokenReq, req: Request):
    """Connect using an OAuth Bearer token / DevTools cURL copied from an active Passkey browser session."""
    _require_local(req)
    from ws_api import (
        LoginFailedException,
        ManualLoginRequired,
        WSAPISession,
        WealthsimpleAPI,
        WSApiException,
    )

    fields = _parse_browser_token(body.token, body.refreshToken)
    sess = WSAPISession(
        access_token=fields["access_token"],
        refresh_token=fields["refresh_token"],
        client_id=fields["client_id"],
        wssdi=fields["wssdi"],
        session_id=fields["session_id"],
    )
    try:
        ws = WealthsimpleAPI.from_token(sess, persist_session_fct=_save_session_json)
        _save_session_json(ws.session.to_json())
        return _sync_with_client(ws)
    except (LoginFailedException, ManualLoginRequired) as exc:
        raise HTTPException(401, f"Token was rejected or expired: {exc}")
    except HTTPException:
        raise
    except WSApiException as exc:
        raise HTTPException(502, f"Wealthsimple API error: {exc}")
    except Exception as exc:
        raise HTTPException(502, f"Sync failed: {exc}")


@router.get("/status")
def ws_status(req: Request):
    _require_local(req)
    meta = _load_meta()
    return {
        "connected": SESSION_FILE.is_file(),
        "hasBackup": BACKUP_FILE.is_file(),
        "lastSynced": meta.get("lastSynced"),
        "accountCount": meta.get("accountCount", 0),
        "holdingCount": meta.get("holdingCount", 0),
        "accounts": meta.get("accounts", []),
        "cashCad": meta.get("cashCad", 0.0),
        "cashUsd": meta.get("cashUsd", 0.0),
    }


_pending_sessions: dict[str, Any] = {}


@router.post("/login")
def ws_login(body: LoginReq, req: Request):
    _require_local(req)
    import time
    from ws_api import WealthsimpleAPI, WSApiException

    email = body.email.strip()
    if not email or not body.password:
        raise HTTPException(400, "Email and password are required.")

    otp_clean = re.sub(r"\D+", "", body.otp) if body.otp else None
    ws_client = _pending_sessions.get(email.lower()) or WealthsimpleAPI()

    try:
        # 1. Get client credentials token (same as ws_api.login_internal)
        client_resp = ws_client.send_post(
            url=f"{ws_client.OAUTH_BASE_URL}/token",
            data={
                "grant_type": "client_credentials",
                "scope": "read",
                "client_id": ws_client.session.client_id,
            },
        )
        client_token = (client_resp or {}).get("access_token")
        if not client_token:
            raise HTTPException(502, "Wealthsimple client bootstrap failed.")

        data = {
            "grant_type": "password",
            "username": email,
            "password": body.password,
            "skip_provision": "true",
            "scope": "invest.read trade.read tax.read",
            "client_id": ws_client.session.client_id,
            "otp_claim": None,
        }
        headers = {
            "x-wealthsimple-client": "@wealthsimple/wealthsimple",
            "x-ws-profile": "undefined",
            "Authorization": f"Bearer {client_token}",
        }
        if otp_clean:
            headers["x-wealthsimple-otp"] = f"{otp_clean};remember=true"

        raw_resp = ws_client.send_post(
            url=f"{ws_client.OAUTH_BASE_URL}/token",
            data=data,
            headers=headers,
            return_response=True,
        )
        resp_headers = {k.lower(): v for k, v in raw_resp.headers.items()}
        try:
            response_data = raw_resp.json()
        except Exception:
            response_data = {"error": f"HTTP {raw_resp.status_code}", "raw": raw_resp.text[:200]}

        # Handle mobile app approval challenge if Wealthsimple requests it
        if (
            response_data.get("error") == "login_challenge_required"
            and response_data.get("purpose") == "login_approval"
            and response_data.get("login_challenge_id")
        ):
            deadline = time.monotonic() + 120
            while True:
                challenge = ws_client.send_get(
                    "https://api.production.wealthsimple.com/v1/login_challenge",
                    headers={
                        "Authorization": f"Bearer {client_token}",
                        "x-wealthsimple-login-challenge-id": response_data["login_challenge_id"],
                    },
                )
                if challenge.get("status") == "approved":
                    break
                if challenge.get("status") != "pending":
                    raise HTTPException(401, f"Wealthsimple mobile approval failed: {challenge.get('status')}")
                if time.monotonic() >= deadline:
                    raise HTTPException(408, "Wealthsimple mobile app approval timed out.")
                time.sleep(3)
            retry_headers = {**headers, "x-wealthsimple-login-challenge-id": response_data["login_challenge_id"]}
            retry_headers.pop("x-wealthsimple-otp", None)
            raw_resp = ws_client.send_post(
                url=f"{ws_client.OAUTH_BASE_URL}/token",
                data=data,
                headers=retry_headers,
                return_response=True,
            )
            resp_headers = {k.lower(): v for k, v in raw_resp.headers.items()}
            response_data = raw_resp.json()

        otp_hdr = resp_headers.get("x-wealthsimple-otp", "")
        otp_claim = resp_headers.get("x-wealthsimple-otp-claim", "")

        if response_data.get("error") == "invalid_grant":
            if otp_hdr and not otp_clean:
                _pending_sessions[email.lower()] = ws_client
                method = "authenticator app" if "app" in otp_hdr.lower() else ("SMS" if "sms" in otp_hdr.lower() else otp_hdr)
                return {
                    "status": "otp_required",
                    "message": f"Wealthsimple requested 2FA ({method}). Enter the 6-digit code.",
                }
            if otp_hdr and otp_clean:
                raise HTTPException(
                    401,
                    f"2FA code rejected by Wealthsimple ({otp_hdr}). Try a fresh 6-digit code.",
                )
            _pending_sessions.pop(email.lower(), None)
            extra = f" (header: {otp_hdr or otp_claim})" if (otp_hdr or otp_claim) else " (no 2FA header returned — email/password rejected, or account uses Google/Passkey sign-in)"
            raise HTTPException(401, f"Wealthsimple rejected login: invalid_grant{extra}")

        if "error" in response_data:
            _pending_sessions.pop(email.lower(), None)
            raise HTTPException(401, f"Wealthsimple login failed: {response_data.get('error_description') or response_data.get('error')}")

        ws_client.session.access_token = response_data["access_token"]
        ws_client.session.refresh_token = response_data["refresh_token"]
        sess = ws_client.session
    except HTTPException:
        raise
    except WSApiException as exc:
        raise HTTPException(502, f"Wealthsimple API error: {exc}")
    except Exception as exc:
        raise HTTPException(502, f"Could not reach Wealthsimple: {exc}")

    _pending_sessions.pop(email.lower(), None)
    # Persist session JSON immediately (never the password)
    _save_session_json(sess.to_json())
    ws = WealthsimpleAPI.from_token(sess, persist_session_fct=_save_session_json)
    return _sync_with_client(ws)


@router.post("/sync")
def ws_sync(req: Request):
    _require_local(req)
    if not SESSION_FILE.is_file():
        return {"status": "login_required", "message": "Not connected to Wealthsimple yet."}

    from ws_api import (
        LoginFailedException,
        ManualLoginRequired,
        WSAPISession,
        WealthsimpleAPI,
        WSApiException,
    )

    try:
        sess = WSAPISession.from_json(SESSION_FILE.read_text(encoding="utf-8"))
        ws = WealthsimpleAPI.from_token(sess, persist_session_fct=_save_session_json)
        return _sync_with_client(ws)
    except (LoginFailedException, ManualLoginRequired):
        return {
            "status": "login_required",
            "message": "Wealthsimple session expired — please sign in again.",
        }
    except HTTPException:
        raise
    except WSApiException as exc:
        raise HTTPException(502, f"Wealthsimple sync error: {exc}")
    except Exception as exc:
        raise HTTPException(502, f"Sync failed: {exc}")


@router.post("/disconnect")
def ws_disconnect(body: DisconnectReq, req: Request):
    _require_local(req)
    for f in (SESSION_FILE, META_FILE, HISTORY_FILE):
        try:
            f.unlink()
        except OSError:
            pass
    restored = False
    if body.restoreBackup and BACKUP_FILE.is_file():
        HOLDINGS_FILE.write_text(BACKUP_FILE.read_text(encoding="utf-8"), encoding="utf-8")
        _clear_server_portfolio_caches()
        restored = True
    return {"ok": True, "restored": restored}


@router.post("/restore-backup")
def ws_restore_backup(req: Request):
    _require_local(req)
    if not BACKUP_FILE.is_file():
        raise HTTPException(404, "No holdings backup file found.")
    HOLDINGS_FILE.write_text(BACKUP_FILE.read_text(encoding="utf-8"), encoding="utf-8")
    _clear_server_portfolio_caches()
    return {"ok": True}

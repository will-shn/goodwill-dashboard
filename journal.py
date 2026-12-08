"""Trade journal: Wealthsimple fills paired into round trips, with notes and a review of each trade.

Fills come from wealthsimple_activities.json (saved on every Wealthsimple sync). Until the first sync with this
version, the journal falls back to the buy/sell lots saved in holdings.json (open positions only, latest 100 fills).
Notes live in journal.json, keyed by the opening fill's id. Read-only towards Wealthsimple: nothing here trades.

  GET  /api/journal                   trades, review, stats by tag, needs-review list
  PUT  /api/journal/notes/{trade_id}  thesis, target, stop, tag, outcome
  POST /api/journal/tags              add a tag
  GET  /api/journal/fills?symbol=     fills and open trades' target / stop for the chart
"""
from __future__ import annotations

import json
import threading
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from cache import saved

ROOT = Path(__file__).parent
ACTIVITIES_FILE = ROOT / "wealthsimple_activities.json"
HOLDINGS_FILE = ROOT / "holdings.json"
JOURNAL_FILE = ROOT / "journal.json"
DEFAULT_TAGS = ["Earnings", "Core Long", "Macro"]
EPS = 1e-9

router = APIRouter(prefix="/api/journal")
_lock = threading.Lock()


# ---------------------------------------------------------------- pairing
def _days(a: str, b: str) -> int:
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def round_trips(fills: list[dict[str, Any]], unmatched: list | None = None) -> list[dict[str, Any]]:
    """FIFO round trips per (account, symbol). A sell closes the oldest open buys first; a partial sell closes part
    of a trade, so one buy can give several closed rows (same `id`, different `key`) plus an open remainder.
    Sell quantity with no open buy before it (history that starts mid-position) goes to `unmatched`."""
    trades: list[dict[str, Any]] = []
    books: dict[tuple, deque] = defaultdict(deque)
    today = date.today().isoformat()
    for f in sorted((f for f in fills if f.get("side") in ("buy", "sell")), key=lambda f: (f["date"], f.get("time") or "", f["id"])):
        k = (f["account"], f["symbol"])
        qty, px = float(f["qty"]), float(f["price"] or 0)
        if qty <= EPS:
            continue
        if f["side"] == "buy":
            books[k].append({"fill": f, "left": qty, "feePer": float(f.get("fees") or 0) / qty})
            continue
        sell_fee_per = float(f.get("fees") or 0) / qty
        ws_per = (f["realizedPnl"] / qty) if f.get("realizedPnl") is not None else None
        q = qty
        while q > EPS and books[k]:
            lot = books[k][0]
            take = min(q, lot["left"])
            b = lot["fill"]
            entry = float(b["price"])
            pnl = (px - entry) * take - (lot["feePer"] + sell_fee_per) * take
            trades.append({
                "key": f"{b['id']}:{f['id']}", "id": b["id"], "account": f["account"], "symbol": f["symbol"],
                "currency": b.get("currency") or f.get("currency"), "status": "closed",
                "openDate": b["date"], "closeDate": f["date"], "qty": round(take, 8), "entry": entry, "exit": px,
                "pnl": pnl, "ret": pnl / (entry * take) if entry > 0 else None, "days": _days(b["date"], f["date"]),
                "wsPnl": ws_per * take if ws_per is not None else None, "fills": [b["id"], f["id"]],
            })
            lot["left"] -= take
            q -= take
            if lot["left"] <= EPS:
                books[k].popleft()
        if q > EPS and unmatched is not None:
            unmatched.append({"id": f["id"], "account": f["account"], "symbol": f["symbol"], "date": f["date"], "qty": round(q, 8)})
    for (acct, sym), lots in books.items():
        for lot in lots:
            b = lot["fill"]
            trades.append({
                "key": b["id"], "id": b["id"], "account": acct, "symbol": sym, "currency": b.get("currency"),
                "status": "open", "openDate": b["date"], "closeDate": None, "qty": round(lot["left"], 8),
                "entry": float(b["price"]), "exit": None, "pnl": None, "ret": None, "days": _days(b["date"], today),
                "wsPnl": None, "fills": [b["id"]],
            })
    trades.sort(key=lambda t: (t["closeDate"] or "9999", t["openDate"], t["key"]))
    return trades


def tag_stats(trades: list[dict[str, Any]], notes: dict[str, dict]) -> list[dict[str, Any]]:
    """Win rate, average return and average holding time per tag, over closed trades ("All" first)."""
    groups: dict[str, list] = defaultdict(list)
    for t in trades:
        if t["status"] != "closed" or t.get("ret") is None:
            continue
        groups[(notes.get(t["id"]) or {}).get("tag") or "Untagged"].append(t)
        groups["All"].append(t)

    def row(tag, ts):
        wins = sum(1 for t in ts if (t["pnl"] or 0) > 0)
        return {"tag": tag, "n": len(ts), "wins": wins, "winRate": wins / len(ts), "pnl": sum(t["pnl"] for t in ts),
                "avgRet": sum(t["ret"] for t in ts) / len(ts), "avgDays": sum(t["days"] for t in ts) / len(ts)}
    out = [row(tag, ts) for tag, ts in groups.items()]
    out.sort(key=lambda r: (r["tag"] != "All", r["tag"] == "Untagged", -r["n"], r["tag"]))
    return out


def _num(v) -> float | None:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if x == x else None


def review(trade: dict[str, Any], note: dict[str, Any] | None, bars: list[tuple]) -> dict[str, Any]:
    """bars: [(iso date, high, low, close)] daily, ascending.
    since1w/1m/3m: close 7 / 30 / 91 days after the exit vs the exit price (positive = it kept rising after you sold).
    firstHit: which of the note's target / stop daily highs and lows touched first while the trade was open.
    leftOnTable: best high within 3 months after the exit vs the exit price (0 if it never traded higher)."""
    note = note or {}
    out = {"since1w": None, "since1m": None, "since3m": None, "firstHit": None, "leftOnTable": None}
    tgt, stp = _num(note.get("target")), _num(note.get("stop"))
    end = trade.get("closeDate") or "9999-12-31"
    if tgt is not None or stp is not None:
        out["firstHit"] = "neither"
        for d, hi, lo, _c in bars:
            if d <= trade["openDate"] or d > end:
                continue
            hit_t = tgt is not None and hi >= tgt
            hit_s = stp is not None and lo <= stp
            if hit_t or hit_s:
                out["firstHit"] = "both (same day)" if hit_t and hit_s else "target" if hit_t else "stop"
                break
    ex, cd = trade.get("exit"), trade.get("closeDate")
    if trade["status"] == "closed" and ex and cd:
        x0 = date.fromisoformat(cd)
        for key, n in (("since1w", 7), ("since1m", 30), ("since3m", 91)):
            target_day = (x0 + timedelta(days=n)).isoformat()
            c = next((c for d, _h, _l, c in bars if d >= target_day), None)
            out[key] = c / ex - 1 if c else None
        horizon = (x0 + timedelta(days=91)).isoformat()
        highs = [h for d, h, _l, _c in bars if cd < d <= horizon]
        out["leftOnTable"] = max(0.0, max(highs) / ex - 1) if highs else None
    return out


# ---------------------------------------------------------------- data
def fills_from_holdings(doc: dict[str, Any]) -> list[dict[str, Any]]:
    """Fallback before the first sync that saves activities: the lots the sync attached to each holding."""
    out = []
    for h in doc.get("holdings") or []:
        for lot in h.get("lots") or []:
            qty, px = float(lot.get("quantity") or 0), float(lot.get("price") or 0)
            out.append({"id": str(lot.get("id")), "account": h.get("account") or "", "symbol": h.get("symbol") or "",
                        "side": lot.get("type"), "date": lot.get("date"), "time": "", "qty": qty, "price": px,
                        "amount": qty * px, "fees": lot.get("fees") or 0, "realizedPnl": None,
                        "currency": h.get("currency")})
    return out


def _read(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def load_fills() -> tuple[list[dict], dict, str, str | None]:
    """(fills, accounts {key: {name, kind}}, source, asOf)."""
    doc = _read(ACTIVITIES_FILE, None)
    if doc and doc.get("activities") is not None:
        fills = [a for a in doc["activities"] if a.get("symbol")]
        return fills, doc.get("accounts") or {}, "activities", doc.get("asOf")
    h = _read(HOLDINGS_FILE, {})
    fills = fills_from_holdings(h)
    return fills, {f["account"]: {"name": f["account"], "kind": None} for f in fills}, "holdings", None


def load_journal() -> dict[str, Any]:
    j = _read(JOURNAL_FILE, {})
    return {"notes": j.get("notes") or {}, "tags": j.get("tags") or list(DEFAULT_TAGS)}


def _save_journal(j: dict[str, Any]) -> None:
    JOURNAL_FILE.write_text(json.dumps(j, indent=1) + "\n", encoding="utf-8")


def _bars(symbol: str, start: str) -> list[tuple]:
    import yfinance as yf

    def build():
        h = yf.Ticker(symbol).history(start=start, interval="1d", auto_adjust=False)
        return [[d.date().isoformat(), float(r["High"]), float(r["Low"]), float(r["Close"])]
                for d, r in h.iterrows() if r["High"] == r["High"]]
    try:
        rows, _ = saved(f"jbars-{symbol}-{start[:7]}", 6 * 3600, build)
        return [tuple(r) for r in rows]
    except Exception:
        return []


# ---------------------------------------------------------------- API
@router.get("")
def journal():
    fills, accounts, source, as_of = load_fills()
    unmatched: list = []
    trades = round_trips(fills, unmatched)
    j = load_journal()
    notes = j["notes"]
    starts: dict[str, str] = {}
    for t in trades:
        s = (date.fromisoformat(t["openDate"]) - timedelta(days=5)).isoformat()
        starts[t["symbol"]] = min(starts.get(t["symbol"], s), s)
    with ThreadPoolExecutor(6) as pool:
        bars = dict(zip(starts, pool.map(lambda s: _bars(s, starts[s]), starts)))
    for t in trades:
        b = bars.get(t["symbol"]) or []
        t["note"] = notes.get(t["id"]) or {}
        t["review"] = review(t, t["note"], b)
        t["last"] = b[-1][3] if b else None
        if t["status"] == "open" and t["last"]:
            t["pnl"] = (t["last"] - t["entry"]) * t["qty"]
            t["ret"] = t["last"] / t["entry"] - 1 if t["entry"] else None
        t["accountName"] = (accounts.get(t["account"]) or {}).get("name") or t["account"]
    closed = [t for t in trades if t["status"] == "closed"]
    return {
        "source": source, "asOf": as_of, "accounts": accounts, "trades": trades,
        "stats": tag_stats(trades, notes), "tags": j["tags"], "unmatched": unmatched,
        "needsReview": [t["key"] for t in closed if not (notes.get(t["id"]) or {}).get("outcome")],
    }


class Note(BaseModel):
    thesis: str = ""
    target: float | None = None
    stop: float | None = None
    tag: str = ""
    outcome: str = ""


@router.put("/notes/{trade_id}")
def put_note(trade_id: str, note: Note):
    if not trade_id or len(trade_id) > 120:
        raise HTTPException(400, "Bad trade id")
    with _lock:
        j = load_journal()
        j["notes"][trade_id] = note.model_dump()
        if note.tag and note.tag not in j["tags"]:
            j["tags"].append(note.tag)
        _save_journal(j)
    return {"ok": True, "note": j["notes"][trade_id]}


class Tag(BaseModel):
    tag: str


@router.post("/tags")
def add_tag(body: Tag):
    tag = body.tag.strip()[:40]
    if not tag:
        raise HTTPException(400, "Empty tag")
    with _lock:
        j = load_journal()
        if tag not in j["tags"]:
            j["tags"].append(tag)
        _save_journal(j)
    return {"tags": j["tags"]}


@router.get("/fills")
def fills_for(symbol: str):
    sym = symbol.strip().upper()
    fills, accounts, _source, _as_of = load_fills()
    mine = [f for f in fills if (f.get("symbol") or "").upper() == sym and f.get("side") in ("buy", "sell")]
    notes = load_journal()["notes"]
    trades = round_trips(mine)
    by_fill = {}
    for t in trades:
        for fid in t["fills"]:
            by_fill.setdefault(fid, t["id"])
    return {
        "symbol": sym,
        "fills": [{"id": f["id"], "trade": by_fill.get(f["id"], f["id"]), "side": f["side"], "date": f["date"],
                   "price": f["price"], "qty": f["qty"],
                   "account": (accounts.get(f["account"]) or {}).get("name") or f["account"]} for f in mine],
        "open": [{"id": t["id"], "entry": t["entry"], "qty": t["qty"], "target": (notes.get(t["id"]) or {}).get("target"),
                  "stop": (notes.get(t["id"]) or {}).get("stop")} for t in trades if t["status"] == "open"],
        "notes": {t["id"]: notes[t["id"]] for t in trades if t["id"] in notes},
    }

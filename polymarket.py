"""Live prediction market probabilities from Polymarket's public Gamma API (no key required).

Used by the Fixed Income tab (rates.html) and the AI assistant (chat.py) for:
  - Fed & US Rates
  - Bank of Canada
  - CPI & Recession
  - Iran & Geopolitics
"""
from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any

import requests
from fastapi import APIRouter, HTTPException

from cache import saved, warm

router = APIRouter(prefix="/api/polymarket")
GAMMA_SEARCH = "https://gamma-api.polymarket.com/public-search"
GAMMA_EVENTS = "https://gamma-api.polymarket.com/events"
# The old clob.polymarket.com/prices-history was retired (HTTP 410); this is its replacement.
PRICE_HISTORY = "https://data-api.polymarket.com/v2/prices-history"
UA = {"User-Agent": "MarketsDashboard/1.0"}

CATEGORIES: list[tuple[str, str, list[str]]] = [
    ("fed", "Fed & US Rates", ["Fed Decision", "Fed rate cuts"]),
    ("boc", "Bank of Canada", ["Bank of Canada"]),
    ("macro", "CPI & Recession", ["US recession", "Core CPI"]),
    ("iran", "Iran & Geopolitics", ["US-Iran ceasefire", "invade Iran"]),
]

_SEARCH_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}


def _parse_json_list(val: Any) -> list[Any]:
    if isinstance(val, list):
        return val
    if isinstance(val, str):
        try:
            parsed = json.loads(val)
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return []
    return []


def _f(val: Any, default: float = 0.0) -> float:
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _query_gamma(q: str, limit: int = 8) -> list[dict[str, Any]]:
    try:
        r = requests.get(
            GAMMA_SEARCH,
            params={"q": q, "limit_per_type": limit},
            headers=UA,
            timeout=10,
        )
        if r.status_code != 200:
            return []
        return (r.json() or {}).get("events") or []
    except Exception:
        return []


def _normalize_event(ev: dict[str, Any], cat_id: str, cat_label: str) -> dict[str, Any] | None:
    if ev.get("closed"):
        return None
    vol = _f(ev.get("volume"), 0.0)
    if vol < 1000:
        return None
    slug = (ev.get("slug") or "").strip()
    title = (ev.get("title") or "").strip()
    if not slug or not title:
        return None

    mkts = ev.get("markets") or []
    active_mkts = [m for m in mkts if not m.get("closed") and m.get("active", True)]
    if not active_mkts:
        return None

    parsed_outcomes: list[dict[str, Any]] = []
    if len(active_mkts) == 1:
        m = active_mkts[0]
        outs = _parse_json_list(m.get("outcomes"))
        prices = _parse_json_list(m.get("outcomePrices"))
        for o, p in zip(outs, prices):
            parsed_outcomes.append({"label": str(o), "prob": round(_f(p) * 100.0, 1)})
    else:
        for m in active_mkts:
            outs = _parse_json_list(m.get("outcomes"))
            prices = _parse_json_list(m.get("outcomePrices"))
            if not prices:
                continue
            # Yes probability is index 0 for standard binary sub-markets
            yes_idx = 0
            for idx, o in enumerate(outs):
                if str(o).strip().lower() == "yes":
                    yes_idx = idx
                    break
            prob = round(_f(prices[yes_idx]) * 100.0, 1)
            label = (m.get("groupItemTitle") or m.get("question") or "").strip()
            if not label:
                continue
            parsed_outcomes.append({"label": label, "prob": prob})

        if len(parsed_outcomes) > 3:
            nonzero = [x for x in parsed_outcomes if 0.2 <= x["prob"] <= 99.8]
            if nonzero:
                parsed_outcomes = nonzero
        parsed_outcomes.sort(key=lambda x: -x["prob"])
        parsed_outcomes = parsed_outcomes[:5]

    if not parsed_outcomes:
        return None

    return {
        "id": str(ev.get("id") or slug),
        "slug": slug,
        "title": title,
        "category": cat_id,
        "categoryLabel": cat_label,
        "volume": round(vol),
        "url": f"https://polymarket.com/event/{slug}",
        "outcomes": parsed_outcomes,
    }


def _build_macro() -> dict[str, Any]:
    tasks: list[tuple[str, str, str]] = [
        (cat_id, cat_label, q)
        for cat_id, cat_label, queries in CATEGORIES
        for q in queries
    ]
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda t: _query_gamma(t[2], limit=8), tasks))

    by_cat: dict[str, dict[str, dict[str, Any]]] = {cid: {} for cid, _, _ in CATEGORIES}
    for (cat_id, cat_label, _), evs in zip(tasks, results):
        for ev in evs:
            norm = _normalize_event(ev, cat_id, cat_label)
            if norm and norm["slug"] not in by_cat[cat_id]:
                by_cat[cat_id][norm["slug"]] = norm

    categories_out = []
    for cat_id, cat_label, _ in CATEGORIES:
        events = sorted(by_cat[cat_id].values(), key=lambda x: -x["volume"])[:4]
        categories_out.append({
            "id": cat_id,
            "label": cat_label,
            "events": events,
        })

    return {
        "asOf": datetime.now(timezone.utc).isoformat(),
        "categories": categories_out,
    }


@router.get("/macro")
def get_macro_odds():
    data, stale = saved("polymarket-macro", 300, _build_macro)
    return {**data, "stale": stale}


@router.get("/search")
def search_odds(q: str):
    key = (q or "").strip().lower()
    if not key:
        return {"query": q, "events": []}
    now = time.monotonic()
    hit = _SEARCH_CACHE.get(key)
    if hit and now - hit[0] < 180:
        return {"query": q, "events": hit[1]}
    raw = _query_gamma(q.strip(), limit=8)
    out = []
    for ev in raw:
        norm = _normalize_event(ev, "search", "Search")
        if norm:
            out.append(norm)
    out.sort(key=lambda x: -x["volume"])
    out = out[:6]
    _SEARCH_CACHE[key] = (now, out)
    return {"query": q, "events": out}


def _build_event(slug: str) -> dict[str, Any]:
    r = requests.get(GAMMA_EVENTS, params={"slug": slug}, headers=UA, timeout=12)
    r.raise_for_status()
    evs = r.json() or []
    if not evs:
        raise HTTPException(404, f"Polymarket event not found: {slug}")
    ev = evs[0]
    mkts = ev.get("markets") or []
    active = [m for m in mkts if not m.get("closed") and m.get("active", True)] or mkts

    outcomes: list[dict[str, Any]] = []
    if len(active) == 1:
        m = active[0]
        outs = _parse_json_list(m.get("outcomes"))
        prices = _parse_json_list(m.get("outcomePrices"))
        tids = _parse_json_list(m.get("clobTokenIds"))
        c1d = _f(m.get("oneDayPriceChange"), 0.0) * 100.0 if m.get("oneDayPriceChange") is not None else None
        c1w = _f(m.get("oneWeekPriceChange"), 0.0) * 100.0 if m.get("oneWeekPriceChange") is not None else None
        for idx, (o, p) in enumerate(zip(outs, prices)):
            tid = str(tids[idx]) if idx < len(tids) else ""
            sign = 1.0 if idx == 0 else -1.0
            outcomes.append({
                "label": str(o),
                "tokenId": tid,
                "prob": round(_f(p) * 100.0, 2),
                "chg1d": round(c1d * sign, 2) if c1d is not None else None,
                "chg1w": round(c1w * sign, 2) if c1w is not None else None,
                "volume": round(_f(m.get("volume"), 0.0)),
                "volume24hr": round(_f(m.get("volume24hr"), 0.0)),
                "bestBid": round(_f(m.get("bestBid"), 0.0) * 100.0, 2) if idx == 0 and m.get("bestBid") is not None else None,
                "bestAsk": round(_f(m.get("bestAsk"), 0.0) * 100.0, 2) if idx == 0 and m.get("bestAsk") is not None else None,
            })
    else:
        for m in active:
            outs = _parse_json_list(m.get("outcomes"))
            prices = _parse_json_list(m.get("outcomePrices"))
            tids = _parse_json_list(m.get("clobTokenIds"))
            if not prices:
                continue
            yes_idx = next((i for i, o in enumerate(outs) if str(o).strip().lower() == "yes"), 0)
            label = (m.get("groupItemTitle") or m.get("question") or "").strip()
            if not label:
                continue
            tid = str(tids[yes_idx]) if yes_idx < len(tids) else ""
            c1d = _f(m.get("oneDayPriceChange"), 0.0) * 100.0 if m.get("oneDayPriceChange") is not None else None
            c1w = _f(m.get("oneWeekPriceChange"), 0.0) * 100.0 if m.get("oneWeekPriceChange") is not None else None
            outcomes.append({
                "label": label,
                "tokenId": tid,
                "prob": round(_f(prices[yes_idx]) * 100.0, 2),
                "chg1d": round(c1d, 2) if c1d is not None else None,
                "chg1w": round(c1w, 2) if c1w is not None else None,
                "volume": round(_f(m.get("volume"), 0.0)),
                "volume24hr": round(_f(m.get("volume24hr"), 0.0)),
                "bestBid": round(_f(m.get("bestBid"), 0.0) * 100.0, 2) if m.get("bestBid") is not None else None,
                "bestAsk": round(_f(m.get("bestAsk"), 0.0) * 100.0, 2) if m.get("bestAsk") is not None else None,
            })
        outcomes.sort(key=lambda x: -x["prob"])
        outcomes = outcomes[:12]

    return {
        "id": str(ev.get("id") or slug),
        "slug": slug,
        "title": (ev.get("title") or slug).strip(),
        "description": (ev.get("description") or "").strip(),
        "endDate": ev.get("endDate"),
        "startDate": ev.get("startDate"),
        "volume": round(_f(ev.get("volume"), 0.0)),
        "volume24hr": round(_f(ev.get("volume24hr"), 0.0)),
        "liquidity": round(_f(ev.get("liquidity"), 0.0)),
        "closed": bool(ev.get("closed")),
        "url": f"https://polymarket.com/event/{slug}",
        "outcomes": outcomes,
        "asOf": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/event")
def get_event(slug: str):
    s = (slug or "").strip()
    if not s:
        raise HTTPException(400, "slug is required")
    data, stale = saved(f"pm-ev-{s}", 60, lambda: _build_event(s))
    return {**data, "stale": stale}


RANGE_MAP = {  # range -> (interval, bucket seconds)
    "1D": ("1d", 600),
    "1W": ("1w", 3600),
    "1M": ("1m", 7200),
    "ALL": ("max", 43200),
}


def _fetch_token_history(tid: str, interval: str, bucket: int) -> tuple[str, list[dict[str, float]]]:
    try:
        r = requests.get(
            PRICE_HISTORY,
            params={"token_id": tid, "interval": interval, "bucket_seconds": bucket},
            headers=UA,
            timeout=10,
        )
        if r.status_code != 200:
            return tid, []
        pts = (r.json() or {}).get("data") or []
        return tid, [{"t": int(x["timestamp"]), "p": round(_f(x["price"]) * 100.0, 2)}
                     for x in pts if "timestamp" in x and "price" in x]
    except Exception:
        return tid, []


@router.get("/history")
def get_history(tokens: str, range: str = "1M"):
    tids = [t.strip() for t in (tokens or "").split(",") if t.strip()][:6]
    if not tids:
        return {"range": range, "series": {}}
    interval, bucket = RANGE_MAP.get(range.upper(), RANGE_MAP["1M"])
    with ThreadPoolExecutor(max_workers=6) as pool:
        res = list(pool.map(lambda tid: _fetch_token_history(tid, interval, bucket), tids))
    return {"range": range.upper(), "series": dict(res)}


def prewarm():
    warm("polymarket-macro", 300, _build_macro)

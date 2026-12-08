"""Home page data: "the big news" and upcoming earnings.

Big news: Google News groups each top business story with up to five related articles from other outlets and
orders the feed by prominence. A story ranks higher when more outlets cover it, when it sits near the top of the
feed, and when it leads both the US and the Canadian business feeds. Recency breaks ties.

Earnings: next report dates (and consensus estimates) from Yahoo Finance for your stocks plus large US and Canadian
companies.
"""
from __future__ import annotations

import html
import json
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import yfinance as yf
from fastapi import APIRouter

import feeds
from cache import drop as _drop, saved

router = APIRouter(prefix="/api")
ROOT = Path(__file__).parent
_cache: dict[str, tuple[float, object]] = {}
_lock = threading.Lock()


def cached(key, ttl, fn):
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    with _lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
        value = fn()
        _cache[key] = (time.time(), value)
        return value


# ---------------------------------------------------------------- the big news
FEEDS = {
    "US": "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en",
    "CA": "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-CA&gl=CA&ceid=CA:en",
}
_LI = re.compile(r'<li><a href="([^"]+)"[^>]*>(.*?)</a>(?:&nbsp;|\s)*<font[^>]*>(.*?)</font>', re.S)
_STORY = re.compile(r'href="(https://news\.google\.com/stories/[^"]+)"')
_WORD = re.compile(r"[a-z0-9']+")
_NAME = re.compile(r"\b[A-Z][A-Za-z&.\-]+")
STOP = set("the a an and or of to in on for with at by from as is are was be its it this that after over into amid "
           "says said will new how why what who more than up down".split())
# capitalised words that aren't names (title-case headlines capitalise everything)
NOT_NAMES = STOP | set(
    "stock stocks market markets news opinion ceo us u.s. today here when live update updates breaking exclusive "
    "analysis i that his her has its their are was were will can could would should may might about into under most "
    "just not you your our we they them him she he all any some only also than then there these those been being "
    "have had before while still big top first last next year week day time dec jan nov".split())


def _clean_title(title: str, source: str) -> str:
    title = html.unescape(title)
    return title.rsplit(" - ", 1)[0] if source and title.endswith(source) else title


def _words(title: str) -> set[str]:
    return {w for w in _WORD.findall(title.lower()) if w not in STOP and len(w) > 2}


def _names(title: str) -> set[str]:
    """Capitalised words after the first one: a rough stand-in for people, companies and places."""
    toks = _NAME.findall(title)
    first = title.split(" ", 1)[0]
    return {t.lower().strip(".") for t in toks if t != first and t.lower().strip(".") not in NOT_NAMES and len(t) > 2}


def _feed(region: str) -> list[dict]:
    out = []
    entries = []
    for attempt in range(3):  # Google sometimes answers a burst of requests with an empty page: try again
        entries = feeds.parse(FEEDS[region]).entries
        if entries:
            break
        time.sleep(2 + 3 * attempt)
    for rank, e in enumerate(entries[:40]):
        source = e.get("source", {}).get("title", "")
        title = _clean_title(e.title, source)
        desc = e.get("summary", "")
        related = [{"link": html.unescape(link), "title": _clean_title(re.sub(r"<[^>]+>", "", t), src), "source": html.unescape(src)}
                   for link, t, src in _LI.findall(desc)]
        story = _STORY.search(desc)
        published = datetime(*e.published_parsed[:6], tzinfo=timezone.utc) if e.get("published_parsed") else None
        out.append({"title": title, "source": source, "link": e.link, "published": published, "rank": rank,
                    "related": [r for r in related if r["title"] != title], "fullCoverage": html.unescape(story.group(1)) if story else None,
                    "regions": [region], "words": _words(title) | {w for r in related for w in _words(r["title"])},
                    "lead": _names(title), "names": _names(title) | {n for r in related for n in _names(r["title"])}})
    return out


def _same_story(a: dict, b: dict) -> bool:
    if a["link"] == b["link"] or a["title"] == b["title"]:
        return True
    inter = len(_words(a["title"]) & b["words"]) + len(_words(b["title"]) & a["words"])
    if inter >= 6 or (len(a["words"] & b["words"]) / max(1, len(a["words"] | b["words"]))) > 0.35:
        return True
    # different angles on one event (e.g. several clusters about the same hearing) share the key names
    # (each headline's own names vs the other story group; groups keep their first story's sets so merges can't snowball)
    return len((a["lead"] & b["names"]) | (b["lead"] & a["names"])) >= 2


def build_bignews() -> list[dict]:
    with ThreadPoolExecutor(max_workers=2) as pool:
        feeds = dict(zip(FEEDS, pool.map(_feed, FEEDS)))
    if not any(feeds.values()):  # don't cache an empty list: keep serving the last good copy and try again later
        raise RuntimeError("Google News returned no stories")
    now = datetime.now(timezone.utc)
    merged: list[dict] = []
    # walk both feeds by prominence so the strongest version of a story leads its group
    for item in sorted((i for f in feeds.values() for i in f), key=lambda i: i["rank"]):
        region = item["regions"][0]
        match = next((m for m in merged if _same_story(m, item)), None)
        if match:  # same story in both feeds (or twice in one): combine
            match["regions"] = sorted(set(match["regions"]) | {region})
            match["rank"] = min(match["rank"], item["rank"])
            seen = {r["source"] for r in match["related"]} | {match["source"]}
            match["related"] += [r for r in [{"title": item["title"], "source": item["source"], "link": item["link"]}, *item["related"]]
                                 if r["source"] not in seen and not seen.add(r["source"])]
        else:
            merged.append(item)
    for m in merged:
        outlets = len({m["source"], *(r["source"] for r in m["related"])})
        age_h = (now - m["published"]).total_seconds() / 3600 if m["published"] else 24
        m["outlets"] = outlets
        m["score"] = round(outlets * 1.0 + 4 * max(0.0, 1 - m["rank"] / 20) + (2.5 if len(m["regions"]) > 1 else 0)
                           - min(age_h, 48) / 12, 2)
        m["ageHours"] = round(age_h, 1)
    fresh = [m for m in merged if m["ageHours"] <= 36]
    fresh.sort(key=lambda m: m["score"], reverse=True)
    from reader import access
    out = []
    for m in fresh[:8]:
        # every outlet covering the story (one link each), labelled free / metered / paywall for the outlet picker
        seen, rel = {m["source"]}, []
        for r in m["related"]:
            if r["source"] and r["source"] not in seen:
                seen.add(r["source"])
                rel.append({**r, "access": access(r["source"], r["link"])})
        out.append({k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in m.items() if k not in ("words", "names", "lead")}
                   | {"related": rel, "outlets": len(seen), "access": access(m["source"], m["link"])})
    return out


@router.get("/bignews")
def bignews():
    try:
        items, stale = saved("bignews", 600, build_bignews)
    except RuntimeError:  # first build ever failed: the page asks again shortly
        items, stale = [], True
    if not items:  # an empty copy saved before this check existed: rebuild it
        stale = True
        _drop("bignews")
    return {"items": items, "stale": stale,
            "method": "Ranked by how many outlets cover the story, its position in Google News' US and Canadian "
                      "business feeds, whether it leads both, and how recent it is."}


# ---------------------------------------------------------------- earnings
WATCH = {
    # US
    "AAPL": "Apple", "MSFT": "Microsoft", "NVDA": "Nvidia", "AMZN": "Amazon", "GOOGL": "Alphabet", "META": "Meta",
    "TSLA": "Tesla", "AVGO": "Broadcom", "ORCL": "Oracle", "ADBE": "Adobe", "CRM": "Salesforce", "AMD": "AMD",
    "INTC": "Intel", "QCOM": "Qualcomm", "TXN": "Texas Instruments", "CSCO": "Cisco", "IBM": "IBM", "NFLX": "Netflix",
    "PLTR": "Palantir", "SNOW": "Snowflake", "ACN": "Accenture", "COST": "Costco", "WMT": "Walmart", "HD": "Home Depot",
    "NKE": "Nike", "LULU": "Lululemon", "DG": "Dollar General", "KR": "Kroger", "GIS": "General Mills", "FDX": "FedEx",
    "MCD": "McDonald's", "SBUX": "Starbucks", "KO": "Coca-Cola", "PEP": "PepsiCo", "PG": "Procter & Gamble",
    "DIS": "Disney", "JPM": "JPMorgan", "BAC": "Bank of America", "GS": "Goldman Sachs", "MS": "Morgan Stanley",
    "WFC": "Wells Fargo", "C": "Citigroup", "V": "Visa", "MA": "Mastercard", "UNH": "UnitedHealth", "JNJ": "J&J",
    "LLY": "Eli Lilly", "PFE": "Pfizer", "XOM": "Exxon Mobil", "CVX": "Chevron", "BA": "Boeing", "CAT": "Caterpillar",
    "GE": "GE Aerospace", "MU": "Micron",
    # Canada
    "RY.TO": "Royal Bank", "TD.TO": "TD Bank", "BNS.TO": "Scotiabank", "BMO.TO": "BMO", "CM.TO": "CIBC",
    "NA.TO": "National Bank", "SHOP.TO": "Shopify", "ENB.TO": "Enbridge", "CNQ.TO": "Canadian Natural", "SU.TO": "Suncor",
    "CP.TO": "CPKC", "CNR.TO": "CN Rail", "TRI.TO": "Thomson Reuters", "ATD.TO": "Couche-Tard", "BCE.TO": "BCE",
    "T.TO": "Telus", "MFC.TO": "Manulife", "SLF.TO": "Sun Life", "BN.TO": "Brookfield", "NTR.TO": "Nutrien",
    "DOL.TO": "Dollarama", "CSU.TO": "Constellation Software", "L.TO": "Loblaw",
}


def _earnings_symbol(sym: str) -> str:
    return sym.rsplit(".", 1)[0] if sym.endswith(".NE") else sym  # Canadian CDRs report with the US parent


def _next_report(sym: str):
    try:
        cal = yf.Ticker(sym).calendar or {}
    except Exception:
        return None
    dates = [d for d in cal.get("Earnings Date") or [] if isinstance(d, date)]
    if not dates:
        return None
    return {"date": dates[0].isoformat(), "estimated": len(dates) > 1,
            "epsEst": cal.get("Earnings Average"), "revEst": cal.get("Revenue Average")}


def build_earnings() -> list[dict]:
    holdings = json.loads((ROOT / "holdings.json").read_text())["holdings"]
    held = {_earnings_symbol(h["symbol"]): h["ticker"] for h in holdings if h.get("type") == "Stocks"}
    names = dict(WATCH) | {_earnings_symbol(h["symbol"]): h["name"] for h in holdings if h.get("type") == "Stocks"}
    syms = sorted(names)
    with ThreadPoolExecutor(max_workers=12) as pool:
        reports = dict(zip(syms, pool.map(_next_report, syms)))
    lo, hi = date.today() - timedelta(days=1), date.today() + timedelta(days=21)
    out = []
    for s, r in reports.items():
        if r and lo.isoformat() <= r["date"] <= hi.isoformat():
            out.append({"symbol": s, "name": names[s], "country": "CA" if s.endswith(".TO") else "US",
                        "held": s in held, **r})
    out.sort(key=lambda e: (e["date"], not e["held"], e["name"]))
    return out


@router.get("/earnings")
def earnings():
    items, stale = saved("earnings", 6 * 3600, build_earnings)
    return {"items": items, "stale": stale}

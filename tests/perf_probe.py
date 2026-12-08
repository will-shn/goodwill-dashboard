"""Page-load latency probe: replays the API calls each page makes on load (captured from the browser) against a running
server, twice, and reports how long each page waits for its data ("settled" = its slowest call, since the browser
fires them in parallel) cold and warm, plus response sizes and the server's memory and cache stats.

    <venv python> tests/perf_probe.py [http://127.0.0.1:8001] [--json out.json]

Run it right after starting the server for cold numbers (in-memory caches empty, disk cache as left by the app).
Not part of run_all: it needs network and a running server, and its numbers are for comparison, not pass/fail.
"""
from __future__ import annotations

import gzip
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import requests

BASE = next((a for a in sys.argv[1:] if a.startswith("http")), "http://127.0.0.1:8001").rstrip("/")
OUT = sys.argv[sys.argv.index("--json") + 1] if "--json" in sys.argv else None

COMMON = ["/api/alerts", "/api/notifications?since=0"]
PAGES = {
    "home": ["/api/strip", "/api/portfolio", "/api/bignews", "/api/released", "/api/calendar", "/api/earnings",
             "/api/news", "/api/chat/brief?voice=Kore", "/api/quote?symbol=%5EGSPC", "/api/history?symbol=%5EGSPC&range=6M"],
    "portfolio": ["/api/strip", "/api/portfolio", "/api/portfolio/history?range=1Y&account=All",
                  "/api/portfolio/attribution?account=All", "/api/wealthsimple/status",
                  "/api/wealthsimple/history?range=1Y&account=All&mode=twr"],
    "equities": ["/api/strip", "/api/watchlist", "/api/calendar", "/api/news", "/api/instr/equities?market=us&n=600",
                 "/api/quote?symbol=%5EGSPC", "/api/history?symbol=%5EGSPC&range=1M"],
    "rates": ["/api/macro", "/api/macro/curves", "/api/macro/fedpath", "/api/macro/fedpath/history",
              *[f"/api/macro/series?id={i}&range=5Y" for i in
                ("us_2s10s", "us_3m10y", "us_5s30s", "us_fly", "ca_2s10s", "ca_us_2y", "ca_us_10y", "us_eur_10y")],
              "/api/polymarket/macro", "/api/quote?symbol=%5ETNX", "/api/history?symbol=%5ETNX&range=6M",
              "/api/quote?symbol=CA10Y", "/api/history?symbol=CA10Y&range=6M"],
    "fx": ["/api/macro", "/api/macro/oilcurve", "/api/macro/series?id=usdcad&range=1Y",
           "/api/macro/series?id=us_ca_2y&range=1Y", "/api/cross/reer", "/api/cross/crypto-pulse", "/api/instr/markets"],
    "crossasset": ["/api/cross/correlations", "/api/cross/liquidity", "/api/cross/cot", "/api/cross/sovereign"],
    "quote AAPL": ["/api/quote?symbol=AAPL", "/api/symbol-news?symbol=AAPL", "/api/instr/seasonality?symbol=AAPL",
                   "/api/cross/cot?symbol=AAPL", "/api/instr/analysis?symbol=AAPL", "/api/sec/overview?symbol=AAPL",
                   "/api/history?symbol=AAPL&range=1M"],
    "quote VFV.TO": ["/api/quote?symbol=VFV.TO", "/api/symbol-news?symbol=VFV.TO", "/api/instr/seasonality?symbol=VFV.TO",
                     "/api/instr/analysis?symbol=VFV.TO", "/api/history?symbol=VFV.TO&range=1M"],
    "options SPY": ["/api/options/surface?symbol=SPY", "/api/options/vol?symbol=SPY",
                    "/api/options/earnings-moves?symbol=SPY", "/api/portfolio"],
    "screener": ["/api/screener/meta", ("POST", "/api/screener/run", {"asset": "stocks", "market": "us", "size": 100})],
    "news": ["/api/newsfeed?geo=&topic=&q=&hours=48&limit=250"],
}


def call(item):
    method, path, body = item if isinstance(item, tuple) else ("GET", item, None)
    s = requests.Session()
    t = time.perf_counter()
    try:
        r = s.request(method, BASE + path, json=body, timeout=90, headers={"Accept-Encoding": "identity"})
        ms = (time.perf_counter() - t) * 1000
        raw = r.content
        return {"path": path, "status": r.status_code, "ms": round(ms), "kb": round(len(raw) / 1024, 1),
                "gzKb": round(len(gzip.compress(raw, 6)) / 1024, 1)}
    except requests.RequestException as e:
        return {"path": path, "status": 0, "ms": round((time.perf_counter() - t) * 1000), "error": str(e)[:80]}


def run_pass(label):
    out = {}
    for page, calls in PAGES.items():
        items = calls + COMMON
        t = time.perf_counter()
        with ThreadPoolExecutor(max_workers=6) as pool:  # a browser opens ~6 connections per host
            res = list(pool.map(call, items))
        settled = (time.perf_counter() - t) * 1000
        out[page] = {"settledMs": round(settled), "calls": res}
        slow = max(res, key=lambda r: r["ms"])
        bad = [r for r in res if r["status"] != 200]
        print(f"{label:5s} {page:13s} settled {settled:7.0f} ms   slowest {slow['ms']:6d} ms {slow['path'][:58]}"
              + (f"   NON-200: {[(r['status'], r['path']) for r in bad]}" if bad else ""))
    return out


if __name__ == "__main__":
    print(f"probing {BASE}")
    cold = run_pass("cold")
    warm = run_pass("warm")
    health = requests.get(BASE + "/api/health?detail=1", timeout=30).json()
    print("\nmemory:", health.get("memory"))
    c = health.get("caches") or {}
    for k in ("server", "saved", "macro"):
        v = {kk: vv for kk, vv in (c.get(k) or {}).items() if kk != "largest"}
        print(f"cache {k}: {v}")
    big = sorted((r for p in cold.values() for r in p["calls"] if r.get("kb", 0) > 150), key=lambda r: -r["kb"])
    if big:
        print("\nlargest responses (raw / gzip KB):")
        for r in big[:8]:
            print(f"  {r['kb']:8.1f} / {r['gzKb']:7.1f}  {r['path']}")
    tot = lambda p: sum(x["settledMs"] for x in p.values())  # noqa: E731
    print(f"\nsum of page settle times: cold {tot(cold)} ms, warm {tot(warm)} ms")
    if OUT:
        with open(OUT, "w", encoding="utf-8") as f:
            json.dump({"base": BASE, "cold": cold, "warm": warm, "health": health}, f, indent=1)

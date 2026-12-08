"""Live smoke test: call every read-only endpoint of a running GoodWill server across markets.

Checks each response is 200, is strict JSON (no NaN / Infinity, which browsers' JSON.parse rejects), is not
suspiciously empty, and reports latency. Needs network and a running server, so it is not part of the default
run_all; run it with `run_all.py --live`, or directly:

    <venv python> tests/smoke_live.py [http://127.0.0.1:8000] [--slow 3.0]
"""
from __future__ import annotations

import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

import requests

BASE = next((a for a in sys.argv[1:] if a.startswith("http")), "http://127.0.0.1:8000").rstrip("/")
SLOW = float(sys.argv[sys.argv.index("--slow") + 1]) if "--slow" in sys.argv else 3.0
S = requests.Session()

STOCKS = ["AAPL", "MSFT", "NVDA", "ENB.TO", "RY.TO", "SHOP.TO", "HSBA.L", "SAP.DE", "MC.PA", "7203.T", "0700.HK", "600519.SS"]
ETFS = ["SPY", "VFV.TO", "XEQT.TO", "XIC.TO"]
OTHER = ["^GSPC", "^GSPTSE", "^TNX", "CAD=X", "EURUSD=X", "GC=F", "CL=F", "BTC-USD", "CA10Y"]
CUSIP = "91282CRX1"


def _strict(text: str):
    def bad(c):
        raise ValueError(f"non-JSON constant {c}")
    return json.loads(text, parse_constant=bad)


def nonempty(*keys):
    """Check that each dotted key exists and is non-empty."""
    def chk(d):
        for k in keys:
            cur = d
            for part in k.split("."):
                if isinstance(cur, dict) and part in cur:
                    cur = cur[part]
                else:
                    return f"missing {k}"
            if cur in (None, "", [], {}):
                return f"empty {k}"
        return None
    return chk


def has_rows(d):
    if isinstance(d, list):
        return None if d else "empty list"
    return None


CASES: list[tuple] = [("/api/health", None)]
for s in STOCKS + ETFS + OTHER:
    q = quote(s, safe="")
    CASES += [(f"/api/quote?symbol={q}", nonempty("price")), (f"/api/history?symbol={q}&range=1M", None),
              (f"/api/bars?symbol={q}&interval=1d", None), (f"/api/instr/info?symbol={q}", None),
              (f"/api/instr/seasonality?symbol={q}", None)]
for s in ["AAPL", "ENB.TO", "SAP.DE", "7203.T"]:
    q = quote(s, safe="")
    CASES += [(f"/api/instr/analysis?symbol={q}", None), (f"/api/symbol-news?symbol={q}", None),
              (f"/api/events?symbol={q}", None)]
for s in ["MSFT", "ENB.TO", "SHOP.TO"]:
    CASES += [(f"/api/dcf/financials?symbol={s}", None), (f"/api/dcf/comps?symbol={s}", nonempty("peers"))]
CASES += [("/api/dcf/sec?symbol=MSFT", None), ("/api/sec/overview?symbol=AAPL", None),
          ("/api/sec/changes/summary?symbol=MSFT", None)]
for s in ["SPY", "AAPL"]:
    CASES += [(f"/api/options/surface?symbol={s}", nonempty("term")), (f"/api/options/vol?symbol={s}", None)]
CASES += [("/api/options/earnings-moves?symbol=AAPL", None)]
CASES += [("/api/quotes?symbols=AAPL,ENB.TO,SPY,^GSPC", None), ("/api/search?q=apple", nonempty("results")),
          ("/api/search?q=enbridge", None), ("/api/search?q=2036", None)]
CASES += [(p, None) for p in [
    "/api/portfolio", "/api/portfolio/history?range=1Y", "/api/portfolio/attribution", "/api/alerts",
    "/api/income", "/api/income/targets", "/api/journal", "/api/journal/fills?symbol=XIC.TO", "/api/watchlist",
    "/api/strip", "/api/notifications", "/api/chat/status", "/api/calendar", "/api/news", "/api/released",
    "/api/bignews", "/api/earnings", "/api/newsfeed", "/api/newsfeed?geo=ca&topic=bonds",
    "/api/release-history?key=us_cpi&range=5Y", "/api/ws/catalog",
    "/api/macro", "/api/macro/curves", "/api/macro/fedpath", "/api/macro/fedpath/history", "/api/macro/oilcurve",
    "/api/macro/curvepanel?curve=US", "/api/macro/curvepanel?curve=CA", "/api/macro/curvepanel?curve=EU",
    "/api/cross/correlations", "/api/cross/liquidity", "/api/cross/cot", "/api/cross/sovereign", "/api/cross/reer",
    "/api/cross/crypto-pulse", "/api/polymarket/macro", "/api/polymarket/search?q=fed",
    "/api/13f/funds", "/api/13f/fund/1067983", "/api/13f/holders?symbol=AAPL", "/api/13f/search?q=pershing",
    "/api/13f/overlap", "/api/instr/markets", "/api/instr/equities?market=us&n=300",
    "/api/instr/equities?market=ca&n=100", "/api/screener/meta", f"/api/screener/bond/{CUSIP}",
    f"/api/screener/bond/{CUSIP}/history?range=1M", "/api/tearsheet/AAPL", "/api/wealthsimple/status",
    "/api/reader/access?source=Reuters", "/api/logo/AAPL?v=6", "/api/flag/ca"]]
POSTS = [("/api/screener/run", {"market": m, "asset": a, "limit": 20}) for m in ("us", "ca", "uk", "eu", "jp", "cn")
         for a in ("stocks",)] + [("/api/screener/run", {"market": "us", "asset": "etfs", "limit": 20}),
                                  ("/api/screener/run", {"market": "ca", "asset": "etfs", "limit": 20}),
                                  ("/api/screener/run", {"market": "us", "asset": "ust", "limit": 20})]


def dynamic_cases():
    """Cases that need ids from other endpoints (a macro series, an option expiry, a Polymarket event)."""
    out = []
    try:
        hits = S.get(f"{BASE}/api/search?q=unemployment", timeout=30).json()["results"]
        mid = next((h["symbol"] for h in hits if str(h.get("symbol", "")).startswith("m:")), None)
        if mid:
            q = quote(mid, safe="")
            out += [(f"/api/quote?symbol={q}", nonempty("price")), (f"/api/history?symbol={q}&range=5Y", None),
                    (f"/api/macro/series?id={quote(mid[2:], safe='')}&range=5Y", None)]
    except Exception as e:
        out.append(("#search-macro", f"setup failed: {e}"))
    try:
        surf = S.get(f"{BASE}/api/options/surface?symbol=SPY", timeout=60).json()
        exp = surf["expiries"][min(3, len(surf["expiries"]) - 1)]
        out.append((f"/api/options/chain?symbol=SPY&expiry={exp}", nonempty("rows")))
    except Exception as e:
        out.append(("#options-chain", f"setup failed: {e}"))
    try:
        pm = S.get(f"{BASE}/api/polymarket/macro", timeout=60).json()
        ev = pm["categories"][0]["events"][0]
        out.append((f"/api/polymarket/event?slug={quote(ev['slug'], safe='')}", None))
        ev_full = S.get(f"{BASE}/api/polymarket/event?slug={quote(ev['slug'], safe='')}", timeout=60).json()
        toks = [o.get("token") or o.get("tokenId") for o in ev_full.get("outcomes", [])][:2]
        toks = [t for t in toks if t]
        if toks:
            out.append((f"/api/polymarket/history?tokens={','.join(toks)}&range=1W", None))
    except Exception as e:
        out.append(("#polymarket", f"setup failed: {e}"))
    return out


def hit(case):
    path, chk = case[0], case[1]
    if path.startswith("#"):
        return path, 0, 0, 0.0, chk
    body = case[2] if len(case) > 2 else None
    t = time.perf_counter()
    try:
        r = S.post(BASE + path, json=body, timeout=120) if body is not None else S.get(BASE + path, timeout=120)
    except Exception as e:
        return path, 0, 0, time.perf_counter() - t, f"request failed: {e}"
    dt = time.perf_counter() - t
    err = None
    if r.status_code != 200:
        err = f"HTTP {r.status_code}: {r.text[:160]}"
    elif "json" in r.headers.get("content-type", ""):
        try:
            d = _strict(r.text)
            if callable(chk):
                err = chk(d)
        except Exception as e:
            err = f"bad JSON: {e}"
    return path + (f" {json.dumps(body)}" if body else ""), r.status_code, len(r.content), dt, err


def main():
    cases = CASES + [(p, None, b) for p, b in POSTS] + dynamic_cases()
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=6) as pool:
        res = list(pool.map(hit, cases))
    wall = time.perf_counter() - t0
    bad = [r for r in res if r[4]]
    slow = sorted([r for r in res if r[3] >= SLOW and not r[4]], key=lambda r: -r[3])
    for p, st, n, dt, err in bad:
        print(f"FAIL {dt:6.2f}s {p}\n      {err}")
    for p, st, n, dt, _ in slow:
        print(f"SLOW {dt:6.2f}s {n / 1024:8.1f} KB  {p}")
    big = sorted([r for r in res if r[2] > 500_000], key=lambda r: -r[2])
    for p, st, n, dt, _ in big:
        print(f"BIG  {n / 1024:8.1f} KB  {p}")
    print(f"\n{len(res) - len(bad)}/{len(res)} endpoints OK in {wall:.1f}s wall "
          f"(median {sorted(r[3] for r in res)[len(res) // 2] * 1000:.0f} ms)")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()

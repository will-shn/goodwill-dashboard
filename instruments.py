"""Market-wide tables and per-instrument extras (all free, Yahoo Finance via yfinance).

/api/instr/markets            FX, commodity and crypto tables: price, 1D 1W 1M YTD 1Y changes, a 3-month sparkline
/api/instr/info?symbol=       what kind of instrument it is, plus: FX pair currencies and related pairs; futures
                              contract specs, the futures curve (term structure) and related commodities
/api/instr/seasonality?symbol= monthly returns by calendar year (up to 15 years) with the average and % of years up
/api/instr/analysis?symbol=   stocks: analyst price targets and ratings, earnings history, upgrades and downgrades,
                              holders, peers from the screener universe
/api/instr/equities?market=   stock heatmap (largest companies by sector) and market movers, from the screener universe
"""
from __future__ import annotations

import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from urllib.parse import parse_qs, quote_plus, urlsplit

import feedparser
import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter, HTTPException

from cache import _get as _cache_get, saved, warm

router = APIRouter(prefix="/api/instr")
SYMBOL_RE = re.compile(r"^[\w.:^=\-]{1,32}$")


def _clean(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


def _srv():
    import server  # the running app module (lazy: server imports this file)
    return server


# ---------------------------------------------------------------- universes
CCY = {  # code: (name, central bank)
    "USD": ("US dollar", "Federal Reserve"), "EUR": ("Euro", "European Central Bank"), "JPY": ("Japanese yen", "Bank of Japan"),
    "GBP": ("British pound", "Bank of England"), "CHF": ("Swiss franc", "Swiss National Bank"),
    "CAD": ("Canadian dollar", "Bank of Canada"), "AUD": ("Australian dollar", "Reserve Bank of Australia"),
    "NZD": ("New Zealand dollar", "Reserve Bank of New Zealand"), "CNY": ("Chinese yuan", "People's Bank of China"),
    "MXN": ("Mexican peso", "Banco de México"), "INR": ("Indian rupee", "Reserve Bank of India"),
    "BRL": ("Brazilian real", "Banco Central do Brasil"), "ZAR": ("South African rand", "South African Reserve Bank"),
    "KRW": ("South Korean won", "Bank of Korea"), "HKD": ("Hong Kong dollar", "Hong Kong Monetary Authority"),
    "SGD": ("Singapore dollar", "Monetary Authority of Singapore"), "SEK": ("Swedish krona", "Sveriges Riksbank"),
    "NOK": ("Norwegian krone", "Norges Bank"), "TRY": ("Turkish lira", "Central Bank of Turkey"),
}
FX = [
    ("Majors", ["EURUSD=X", "JPY=X", "GBPUSD=X", "CHF=X", "CAD=X", "AUDUSD=X", "NZDUSD=X", "DX-Y.NYB"]),
    ("Crosses", ["EURGBP=X", "EURJPY=X", "GBPJPY=X", "EURCAD=X", "CADJPY=X", "AUDCAD=X", "EURCHF=X", "GBPCAD=X", "AUDJPY=X"]),
    ("Emerging and other", ["CNY=X", "MXN=X", "INR=X", "BRL=X", "ZAR=X", "KRW=X", "HKD=X", "SGD=X", "SEK=X", "NOK=X", "TRY=X"]),
]
# root: (name, group, exchange, Yahoo contract suffix, unit, contract size, tick, notes)
FUT = {
    "CL": ("WTI crude oil", "Energy", "NYMEX", "NYM", "USD per barrel", "1,000 barrels", "$0.01 = $10", "US benchmark, delivered at Cushing, Oklahoma."),
    "BZ": ("Brent crude oil", "Energy", "NYMEX", "NYM", "USD per barrel", "1,000 barrels", "$0.01 = $10", "Global benchmark, North Sea crude; cash-settled."),
    "NG": ("Natural gas (Henry Hub)", "Energy", "NYMEX", "NYM", "USD per MMBtu", "10,000 MMBtu", "$0.001 = $10", "US benchmark, Henry Hub, Louisiana. Strongly seasonal."),
    "TTF": ("Dutch TTF natural gas", "Energy", "ICE Endex", "NYM", "EUR per MWh", "1 MWh × days", "€0.005", "European benchmark natural gas hub."),
    "RB": ("RBOB gasoline", "Energy", "NYMEX", "NYM", "USD per gallon", "42,000 gallons", "$0.0001 = $4.20", "New York Harbor gasoline blendstock."),
    "HO": ("Heating oil (ULSD)", "Energy", "NYMEX", "NYM", "USD per gallon", "42,000 gallons", "$0.0001 = $4.20", "New York Harbor ultra-low sulfur diesel."),
    "GC": ("Gold", "Metals & Mining", "COMEX", "CMX", "USD per troy ounce", "100 troy oz", "$0.10 = $10", "Safe-haven and real-yield sensitive."),
    "SI": ("Silver", "Metals & Mining", "COMEX", "CMX", "USD per troy ounce", "5,000 troy oz", "$0.005 = $25", "Part precious metal, part industrial."),
    "PL": ("Platinum", "Metals & Mining", "NYMEX", "NYM", "USD per troy ounce", "50 troy oz", "$0.10 = $5", "Mostly autocatalysts and jewellery."),
    "PA": ("Palladium", "Metals & Mining", "NYMEX", "NYM", "USD per troy ounce", "100 troy oz", "$0.05 = $5", "Mostly gasoline-car catalysts."),
    "HG": ("Copper", "Metals & Mining", "COMEX", "CMX", "USD per pound", "25,000 lb", "$0.0005 = $12.50", "Industrial bellwether (\"Dr. Copper\")."),
    "ALI": ("Aluminum", "Metals & Mining", "COMEX", "CMX", "USD per metric ton", "25 metric tons", "$0.25 = $6.25", "Cash-settled against the Platts Midwest price."),
    "TIO": ("Iron ore (62% Fe)", "Metals & Mining", "NYMEX", "NYM", "USD per metric ton", "500 metric tons", "$0.01 = $5", "Platts 62% Fe iron ore fines CFR China."),
    "ZC": ("Corn", "Agriculture", "CBOT", "CBT", "US cents per bushel", "5,000 bushels", "¼¢ = $12.50", "Prices quoted in cents per bushel."),
    "ZW": ("Wheat (SRW)", "Agriculture", "CBOT", "CBT", "US cents per bushel", "5,000 bushels", "¼¢ = $12.50", "Soft red winter wheat. Cents per bushel."),
    "ZS": ("Soybeans", "Agriculture", "CBOT", "CBT", "US cents per bushel", "5,000 bushels", "¼¢ = $12.50", "Cents per bushel."),
    "ZM": ("Soybean meal", "Agriculture", "CBOT", "CBT", "USD per short ton", "100 short tons", "$0.10 = $10", "Animal feed."),
    "ZL": ("Soybean oil", "Agriculture", "CBOT", "CBT", "US cents per pound", "60,000 lb", "0.01¢ = $6", "Food and biodiesel."),
    "ZO": ("Oats", "Agriculture", "CBOT", "CBT", "US cents per bushel", "5,000 bushels", "¼¢ = $12.50", "Cents per bushel."),
    "ZR": ("Rough rice", "Agriculture", "CBOT", "CBT", "USD per cwt", "2,000 cwt", "$0.005 = $10", "US rough rice futures."),
    "KC": ("Coffee (arabica)", "Agriculture", "ICE US", "NYB", "US cents per pound", "37,500 lb", "0.05¢ = $18.75", "Cents per pound."),
    "SB": ("Sugar No. 11", "Agriculture", "ICE US", "NYB", "US cents per pound", "112,000 lb", "0.01¢ = $11.20", "World raw sugar. Cents per pound."),
    "CC": ("Cocoa", "Agriculture", "ICE US", "NYB", "USD per metric ton", "10 metric tons", "$1 = $10", "Mostly grown in West Africa."),
    "OJ": ("Orange juice (FCOJ)", "Agriculture", "ICE US", "NYB", "US cents per pound", "15,000 lb", "0.05¢ = $7.50", "Frozen concentrated orange juice."),
    "LE": ("Live cattle", "Livestock", "CME", "CME", "US cents per pound", "40,000 lb", "0.025¢ = $10", "Cents per pound."),
    "GF": ("Feeder cattle", "Livestock", "CME", "CME", "US cents per pound", "50,000 lb", "0.025¢ = $12.50", "Cents per pound."),
    "HE": ("Lean hogs", "Livestock", "CME", "CME", "US cents per pound", "40,000 lb", "0.025¢ = $10", "Cents per pound."),
    "DC": ("Class III milk", "Livestock", "CME", "CME", "USD per cwt", "200,000 lb", "$0.01 = $20", "US dairy benchmark."),
    "LBR": ("Lumber (Timber)", "Other", "CME", "CME", "USD per 1,000 bd ft", "27,500 bd ft", "$0.50 = $13.75", "Physical-delivery North American softwood lumber."),
    "HRC": ("HRC Steel", "Other", "NYMEX", "NYM", "USD per short ton", "20 short tons", "$1 = $20", "US Midwest hot-rolled coil steel index."),
    "CT": ("Cotton No. 2", "Other", "ICE US", "NYB", "US cents per pound", "50,000 lb", "0.01¢ = $5", "Industrial textile fiber; cents per pound."),
}
FUT_GROUPS = ["Energy", "Metals & Mining", "Agriculture", "Livestock", "Other"]
CRYPTO = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "BNB-USD", "DOGE-USD", "ADA-USD", "TRX-USD", "AVAX-USD", "LINK-USD",
          "DOT-USD", "LTC-USD", "BCH-USD", "XLM-USD"]
CRYPTO_NAMES = {"BTC": "Bitcoin", "ETH": "Ether", "SOL": "Solana", "XRP": "XRP", "BNB": "BNB", "DOGE": "Dogecoin",
                "ADA": "Cardano", "TRX": "TRON", "AVAX": "Avalanche", "LINK": "Chainlink", "DOT": "Polkadot",
                "LTC": "Litecoin", "BCH": "Bitcoin Cash", "XLM": "Stellar"}


def fx_pair(sym: str):
    """Yahoo FX symbol -> (base, quote): EURUSD=X -> EUR, USD; CAD=X -> USD, CAD."""
    m = re.fullmatch(r"([A-Z]{3})([A-Z]{3})=X", sym)
    if m:
        return m.group(1), m.group(2)
    m = re.fullmatch(r"([A-Z]{3})=X", sym)
    return ("USD", m.group(1)) if m else None


def fut_root(sym: str):
    m = re.fullmatch(r"([A-Z]{1,3})(?:[FGHJKMNQUVXZ]\d{2}\.[A-Z]{3}|=F)", sym)
    return m.group(1) if m and m.group(1) in FUT else None


def label(sym: str) -> str:
    if sym == "DX-Y.NYB":
        return "US dollar index"
    p = fx_pair(sym)
    if p:
        return f"{p[0]}/{p[1]}"
    r = fut_root(sym)
    if r:
        return FUT[r][0]
    if sym.endswith("-USD"):
        return CRYPTO_NAMES.get(sym[:-4], sym[:-4])
    return sym


def kind_of(sym: str) -> str:
    if fx_pair(sym) or sym == "DX-Y.NYB":
        return "fx"
    if fut_root(sym):
        return "future"
    if sym.endswith("-USD") or sym.endswith("-CAD"):
        return "crypto"
    return "other"


# ---------------------------------------------------------------- price tables
def _closes(symbols: list[str], period: str = "2y") -> dict[str, pd.Series]:
    df = yf.download(symbols, period=period, interval="1d", progress=False, group_by="ticker", threads=True, auto_adjust=False)
    out = {}
    for s in symbols:
        try:
            c = df[s]["Close"].dropna()
            c.index = pd.to_datetime(c.index).tz_localize(None).normalize()
            out[s] = c[~c.index.duplicated(keep="last")].astype(float)
        except Exception:
            out[s] = pd.Series(dtype=float)
    return out


def _row(sym: str, c: pd.Series) -> dict | None:
    if len(c) < 2:
        return None
    t, last = c.index[-1], c.iloc[-1]

    def back(days):
        prior = c[c.index <= t - pd.Timedelta(days=days)]
        return _clean((last / prior.iloc[-1] - 1) * 100) if len(prior) and prior.iloc[-1] else None
    ytd = c[c.index < pd.Timestamp(t.year, 1, 1)]
    spark = c[c.index >= t - pd.Timedelta(days=92)]
    return {"s": sym, "n": label(sym), "price": _clean(last), "date": t.date().isoformat(),
            "d1": _clean((last / c.iloc[-2] - 1) * 100), "w1": back(7), "m1": back(30), "m3": back(91),
            "ytd": _clean((last / ytd.iloc[-1] - 1) * 100) if len(ytd) else None, "y1": back(365),
            "hi52": _clean(c[c.index > t - pd.Timedelta(days=365)].max()),
            "lo52": _clean(c[c.index > t - pd.Timedelta(days=365)].min()),
            "spark": [_clean(v) for v in spark.values]}


def _build_markets():
    fx_syms = [s for _, xs in FX for s in xs]
    fut_syms = [r + "=F" for r in FUT]
    cl = _closes(fx_syms + fut_syms + CRYPTO)
    rows = {s: _row(s, cl[s]) for s in cl}
    fx = [{"group": g, "rows": [rows[s] for s in xs if rows.get(s)]} for g, xs in FX]
    com = [{"group": g, "rows": [{**rows[r + "=F"], "unit": FUT[r][4]} for r in FUT if FUT[r][1] == g and rows.get(r + "=F")]}
           for g in FUT_GROUPS]
    crypto = [rows[s] for s in CRYPTO if rows.get(s)]
    return {"asOf": datetime.now(timezone.utc).isoformat(), "fx": fx, "commodities": com, "crypto": crypto,
            "ccy": {k: v[0] for k, v in CCY.items()}}


@router.get("/markets")
def markets():
    v, stale = saved("instr-markets", 300, _build_markets)
    return {**v, "stale": stale}


def prewarm():
    """Prewarm FX, Commodities, and Crypto market tables."""
    warm("instr-markets", 300, _build_markets)


# ---------------------------------------------------------------- one instrument
def _curve(root: str) -> list[dict]:
    from macro import _contracts
    suffix = FUT[root][3]
    contracts = _contracts(root, suffix, 24)
    syms = [c[0] for c in contracts]
    df = yf.download(syms, period="10d", interval="1d", progress=False, group_by="ticker", threads=True, auto_adjust=False)
    out = []
    for sym, month in contracts:
        try:
            c = df[sym]["Close"].dropna()
        except Exception:
            continue
        if len(c):
            out.append({"symbol": sym, "month": month.isoformat(), "price": _clean(c.iloc[-1]),
                        "weekAgo": _clean(c.iloc[-6]) if len(c) > 5 else None})
    return out[:12]


@router.get("/info")
def info(symbol: str):
    if not SYMBOL_RE.match(symbol):
        raise HTTPException(400, "bad symbol")
    if symbol.lower().startswith("m:"):
        return {"symbol": symbol, "kind": "macro"}
    sym = _srv().resolve(symbol)
    k = kind_of(sym)
    out = {"symbol": symbol, "kind": k}
    if k == "fx":
        p = fx_pair(sym)
        if p:
            out["base"], out["quote"] = [{"code": c, "name": CCY.get(c, (c, ""))[0], "bank": CCY.get(c, ("", ""))[1]} for c in p]
        codes = set(p or ("USD",))
        out["related"] = [s for _, xs in FX for s in xs if s != sym and (fx_pair(s) and codes & set(fx_pair(s)))][:10]
    elif k == "future":
        r = fut_root(sym)
        name, group, ex, _, unit, size, tick, note = FUT[r]
        out["spec"] = {"root": r, "name": name, "group": group, "exchange": ex, "unit": unit, "size": size, "tick": tick, "note": note}
        out["curve"] = _srv().cached(f"instr-curve:{r}", 900, lambda: _curve(r))
        out["related"] = [x + "=F" for x in FUT if FUT[x][1] == group and x != r]
    elif k == "crypto":
        out["related"] = [s for s in CRYPTO if s != sym][:10]
    out["names"] = {s: label(s) for s in out.get("related", [])}
    return out


@router.get("/seasonality")
def seasonality(symbol: str):
    if not SYMBOL_RE.match(symbol):
        raise HTTPException(400, "bad symbol")
    srv = _srv()
    if symbol.lower().startswith("m:"):
        mid = symbol[2:].strip().lower()
        from macro import I as MACRO_I, series as macro_series
        if mid not in MACRO_I:
            raise HTTPException(404, "unknown macro series")
        spec = MACRO_I[mid]
        is_rate_pct = spec["chg"] == "bp" and spec["unit"] == "%"
        is_diff = spec["chg"] in ("bp", "pp", "abs")
        unit = "bp" if spec["chg"] == "bp" else ("pp" if spec["chg"] == "pp" else ("pt" if spec["chg"] == "abs" else "%"))

        def build_m():
            s = macro_series(mid).dropna().sort_index()
            if s.empty:
                return {"symbol": symbol, "unit": unit, "years": [], "stats": []}
            s.index = pd.to_datetime(s.index).tz_localize(None) if getattr(s.index, "tz", None) else pd.to_datetime(s.index)
            m = s.resample("ME").last().dropna()
            chg = (m.diff() * 100) if is_rate_pct else (m.diff() if is_diff else (m.pct_change() * 100))
            chg = chg.dropna()
            this_year = date.today().year
            years = sorted({d.year for d in chg.index if d.year >= this_year - 15}, reverse=True)
            grid = {y: [None] * 12 for y in years}
            for d, v in chg.items():
                if d.year in grid:
                    grid[d.year][d.month - 1] = _clean(v)
            cur = (this_year, date.today().month)
            stats = []
            for mi in range(12):
                vals = [grid[y][mi] for y in years if grid[y][mi] is not None and (y, mi + 1) != cur]
                stats.append({"avg": _clean(sum(vals) / len(vals)) if vals else None,
                              "med": _clean(sorted(vals)[len(vals) // 2]) if vals else None,
                              "up": _clean(sum(v > 0 for v in vals) / len(vals) * 100) if vals else None, "n": len(vals)})
            return {"symbol": symbol, "unit": unit, "years": [{"year": y, "months": grid[y]} for y in years], "stats": stats}

        v, stale = saved(f"instr-season-m-{mid}", 24 * 3600, build_m)
        return {**v, "stale": stale}

    sym = srv.resolve(symbol)
    rate = sym in srv.RATE_SYMBOLS

    def build():
        if sym == "CA10Y":
            c = srv._valet_df(16)["Close"]
        else:
            c = yf.Ticker(sym).history(period="max", interval="1d", auto_adjust=False)["Close"].dropna()
        c.index = pd.to_datetime(c.index).tz_localize(None) if getattr(c.index, "tz", None) else pd.to_datetime(c.index)
        m = c.resample("ME").last().dropna()
        chg = (m.diff() * 100) if rate else (m.pct_change() * 100)
        chg = chg.dropna()
        this_year = date.today().year
        years = sorted({d.year for d in chg.index if d.year >= this_year - 15}, reverse=True)
        grid = {y: [None] * 12 for y in years}
        for d, v in chg.items():
            if d.year in grid:
                grid[d.year][d.month - 1] = _clean(v)
        # the current month is still running: keep it, flagged, but out of the averages
        cur = (this_year, date.today().month)
        stats = []
        for mi in range(12):
            vals = [grid[y][mi] for y in years if grid[y][mi] is not None and (y, mi + 1) != cur]
            stats.append({"avg": _clean(sum(vals) / len(vals)) if vals else None,
                          "med": _clean(sorted(vals)[len(vals) // 2]) if vals else None,
                          "up": _clean(sum(v > 0 for v in vals) / len(vals) * 100) if vals else None, "n": len(vals)})
        return {"symbol": symbol, "unit": "bp" if rate else "%", "years": [{"y": y, "m": grid[y]} for y in years],
                "stats": stats, "current": list(cur)}
    v, stale = saved(f"instr-season-{sym}", 24 * 3600, build)
    return {**v, "stale": stale}


def _df_records(df, cols, n):
    if df is None or not len(df):
        return []
    return df.head(n)[cols].to_dict("records")


def _peers(sym: str, industry: str, sector: str) -> list[dict]:
    import screener
    market = "ca" if re.search(r"\.(TO|V|NE|CN)$", sym) else "us"
    try:
        data, _ = screener.universe(market)
    except Exception:
        return []
    rows = [r for r in data["rows"] if r["k"] == "common" and r["s"] != sym and r["v"].get("marketCap")]
    same = [r for r in rows if industry and r["ind"] == industry] or [r for r in rows if sector and r["sec"] == sector]
    same.sort(key=lambda r: -(r["v"].get("marketCap") or 0))
    keep = ("regularMarketPrice", "regularMarketChangePercent", "marketCap", "peRatioLtm", "fiftyTwoWeekChangePercent")
    return [{"s": r["s"], "n": r["n"], **{k: r["v"].get(k) for k in keep}} for r in same[:8]]


def _enrich_rating_link(sym: str, co_word: str, c: dict) -> dict:
    """Find a public news article covering this analyst call via Bing News RSS (plus a fallback search link)."""
    firm = (c.get("firm") or "").strip()
    if not firm:
        return c
    firm_q = (firm.replace("JP Morgan", "JPMorgan")
                  .replace(" Research", "")
                  .replace(" & Co.", "")
                  .replace(" Securities", ""))
    base_sym = sym.split(".")[0]
    search_q = f"{co_word or base_sym} {firm_q} price target"
    out = {**c, "searchUrl": f"https://www.bing.com/news/search?q={quote_plus(search_q)}"}
    try:
        r = requests.get(
            "https://www.bing.com/news/search",
            params={"q": search_q, "format": "rss"},
            headers={"User-Agent": "Mozilla/5.0"},
            timeout=8,
        )
        if not r.ok:
            return out
        feed = feedparser.parse(r.content)
        firm_tok = firm_q.split()[0].lower()
        co_tok = (co_word or base_sym).split()[0].lower()
        call_date = date.fromisoformat(c["date"]) if c.get("date") else None
        for entry in feed.entries[:6]:
            title = (entry.get("title") or "").strip()
            tl = title.lower()
            if firm_tok not in tl and base_sym.lower() not in tl and co_tok not in tl:
                continue
            if call_date and entry.get("published_parsed"):
                pub_d = date(*entry.published_parsed[:3])
                if pub_d < call_date - timedelta(days=45):
                    continue
            raw_link = entry.get("link") or ""
            real_url = parse_qs(urlsplit(raw_link).query).get("url", [raw_link])[0]
            if real_url.startswith(("http://", "https://")):
                src_el = entry.get("source") or {}
                src_name = src_el.get("title") if isinstance(src_el, dict) else ""
                out.update(url=real_url, storyTitle=title[:140], storySource=src_name or firm)
                break
    except Exception:
        pass
    return out


@router.get("/analysis")
def analysis(symbol: str):
    if not SYMBOL_RE.match(symbol):
        raise HTTPException(400, "bad symbol")
    srv = _srv()
    sym = srv.resolve(symbol)

    def build():
        t = yf.Ticker(sym)
        try:
            info = srv.cached(f"info:{sym}", 600, lambda: t.info) or {}
        except Exception:
            info = {}
        if not info.get("quoteType"):
            # unknown symbol, or Yahoo's info call failed: build nothing, so a mostly-empty page isn't saved for 6 h
            raise HTTPException(404, f"No analyst data for {symbol}")
        out = {"symbol": symbol, "currency": info.get("currency")}

        def safe(fn, default=None):
            try:
                return fn()
            except Exception:
                return default
        # The Yahoo calls below are independent: run them side by side (each on its own Ticker, since a Ticker
        # caches its responses in unguarded attributes) instead of one after another; ~2 s -> ~0.6 s cold.
        # Funds, ETFs and indices have no analyst modules (each call is a 404), so only ownership is asked for.
        equity = info.get("quoteType") == "EQUITY"
        calls = {"targets": lambda x: x.analyst_price_targets, "recs": lambda x: x.recommendations,
                 "earn": lambda x: x.get_earnings_dates(limit=16), "cal": lambda x: x.calendar,
                 "est": lambda x: x.earnings_estimate, "ud": lambda x: x.upgrades_downgrades} if equity else {}
        calls.update(mh=lambda x: x.major_holders, ih=lambda x: x.institutional_holders)
        with ThreadPoolExecutor(max_workers=len(calls)) as pool:
            futs = {k: pool.submit(safe, (lambda f: lambda: f(yf.Ticker(sym)))(f)) for k, f in calls.items()}
        got = {k: f.result() for k, f in futs.items()}
        tg = got.get("targets") or {}
        out["targets"] = {k: _clean(tg.get(k)) for k in ("current", "low", "mean", "median", "high")} if tg else None
        out["rating"] = {"key": info.get("recommendationKey"), "mean": _clean(info.get("recommendationMean")),
                         "analysts": info.get("numberOfAnalystOpinions")}
        rec = got.get("recs")
        out["recs"] = [{k: (int(v) if k != "period" else v) for k, v in r.items()}
                       for r in _df_records(rec, ["period", "strongBuy", "buy", "hold", "sell", "strongSell"], 4)]
        ed = got.get("earn")
        earn = []
        if ed is not None and len(ed):
            for d, r in ed.iterrows():
                earn.append({"date": d.date().isoformat(), "est": _clean(r.get("EPS Estimate")),
                             "act": _clean(r.get("Reported EPS")), "surprise": _clean(r.get("Surprise(%)"))})
        out["earnings"] = sorted(earn, key=lambda e: e["date"])[-9:]
        cal = got.get("cal") or {}
        nxt = (cal.get("Earnings Date") or [None])[0]
        out["next"] = {"date": nxt.isoformat() if nxt else None, "epsAvg": _clean(cal.get("Earnings Average")),
                       "epsLow": _clean(cal.get("Earnings Low")), "epsHigh": _clean(cal.get("Earnings High")),
                       "revAvg": _clean(cal.get("Revenue Average"))} if nxt else None
        est = got.get("est")
        out["estimates"] = [] if est is None else [
            {"period": p, "avg": _clean(r.get("avg")), "low": _clean(r.get("low")), "high": _clean(r.get("high")),
             "yearAgo": _clean(r.get("yearAgoEps")), "growth": _clean(r.get("growth")), "n": _clean(r.get("numberOfAnalysts"))}
            for p, r in est.iterrows()]
        ud = got.get("ud")
        raw_changes = [] if ud is None else [
            {"date": d.date().isoformat(), "firm": r.get("Firm"), "to": r.get("ToGrade"), "from": r.get("FromGrade"),
             "action": r.get("Action"), "pt": _clean(r.get("currentPriceTarget")) or None,
             "ptPrior": _clean(r.get("priorPriceTarget")) or None} for d, r in ud.head(12).iterrows()]
        co_word = (info.get("shortName") or info.get("longName") or sym).split(",")[0].split(" Inc")[0].split(" Corp")[0].strip()
        # A rating change's story link doesn't change: reuse the ones the last copy found, so a refresh only asks
        # Bing News about new rating changes (~1.5 s and a dozen requests saved per refresh).
        prev = (_cache_get(f"instr-analysis-{sym}") or (0, None))[1] or {}
        known = {(c.get("date"), c.get("firm")): c for c in prev.get("changes") or [] if c.get("url")}

        def link(c):
            k = known.get((c["date"], c["firm"]))
            return {**c, **{f: k[f] for f in ("searchUrl", "url", "storyTitle", "storySource") if f in k}} if k \
                else _enrich_rating_link(sym, co_word, c)
        with ThreadPoolExecutor(max_workers=4) as pool:
            out["changes"] = list(pool.map(link, raw_changes))
        mh = got.get("mh")
        out["holders"] = {k: _clean(v) for k, v in mh["Value"].items()}             if mh is not None and "Value" in getattr(mh, "columns", ()) else {}
        ih = got.get("ih")
        out["institutions"] = [] if ih is None else [
            {"holder": r.get("Holder"), "pct": _clean(r.get("pctHeld")), "value": _clean(r.get("Value")),
             "chg": _clean(r.get("pctChange")), "date": str(r.get("Date Reported"))[:10]} for _, r in ih.head(10).iterrows()]
        out["peers"] = _peers(sym, info.get("industry") or "", info.get("sector") or "")
        out["industry"] = info.get("industry")
        return out
    v, stale = saved(f"instr-analysis-{sym}", 6 * 3600, build)
    return {**v, "stale": stale}


# ---------------------------------------------------------------- equities: heatmap and movers
@router.get("/equities")
def equities(market: str = "us", n: int = 300):
    import screener
    if market not in ("us", "ca"):
        raise HTTPException(400, "market is us or ca")
    data, stale = screener.universe(market)
    rows = [r for r in data["rows"] if r["k"] == "common" and r["v"].get("marketCap") and r["v"].get("regularMarketPrice")
            and r["v"].get("regularMarketChangePercent") is not None]
    # Deduplicate dual-class share listings (e.g. GOOGL/GOOG, BRK-A/BRK-B, RCI-A.TO/RCI-B.TO) so the same
    # company isn't double-counted in the heatmap, movers, or sector weights; keep the most liquid class.
    best_by_co = {}
    for r in rows:
        key = (re.sub(r"[^a-z0-9]+", "", (r.get("n") or r["s"]).lower()), r.get("sec") or "")
        v = r["v"]
        liq = ((v.get("regularMarketVolume") or 0) * (v.get("regularMarketPrice") or 0), v["marketCap"])
        prev = best_by_co.get(key)
        if prev is None or liq > prev[0]:
            best_by_co[key] = (liq, r)
    rows = [r for _, r in best_by_co.values()]

    def slim(r):
        v = r["v"]
        return {"s": r["s"], "n": r["n"], "sec": r["sec"] or "Other", "ind": r["ind"], "mc": v.get("marketCap"),
                "p": v.get("regularMarketPrice"), "chg": v.get("regularMarketChangePercent"),
                "y1": v.get("fiftyTwoWeekChangePercent"), "fh": v.get("fromHigh"), "vol": v.get("regularMarketVolume"),
                "rv": v.get("relVolume"), "pe": v.get("peRatioLtm")}
    rows.sort(key=lambda r: -r["v"]["marketCap"])
    heat = [slim(r) for r in rows[:max(50, min(n, 600))]]
    floor = 2e9 if market == "us" else 5e8
    big = [slim(r) for r in rows if r["v"]["marketCap"] >= floor]
    movers = {
        "gainers": sorted(big, key=lambda r: -r["chg"])[:12],
        "losers": sorted(big, key=lambda r: r["chg"])[:12],
        "active": sorted(big, key=lambda r: -((r["vol"] or 0) * (r["p"] or 0)))[:12],
        "unusual": sorted([r for r in big if r["rv"]], key=lambda r: -r["rv"])[:12],
        "highs": sorted([r for r in big if r["fh"] is not None], key=lambda r: -r["fh"])[:12],
    }
    secs = {}
    for r in big:
        s = secs.setdefault(r["sec"], [0.0, 0.0, 0])
        s[0] += r["mc"] * r["chg"]; s[1] += r["mc"]; s[2] += 1
    sectors = sorted([{"sec": k, "chg": a / b, "n": c} for k, (a, b, c) in secs.items() if b], key=lambda x: -x["chg"])
    adv = sum(r["chg"] > 0 for r in big)
    return {"market": market, "asOf": data.get("asOf"), "stale": stale, "heat": heat, "movers": movers,
            "sectors": sectors, "breadth": {"up": adv, "down": sum(r["chg"] < 0 for r in big), "n": len(big)}}

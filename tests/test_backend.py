"""Offline regression tests for backend reliability fixes (cache behaviour, RSS timeouts, bad-symbol handling).

No network: Yahoo is replaced with fakes. Run with the venv python: tests/test_backend.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.chdir(ROOT)
os.environ["GOODWILL_NO_PREWARM"] = "1"

import pandas as pd  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import cache  # noqa: E402

cache.DIR = Path(tempfile.mkdtemp(prefix="gw-cache-test-"))


def _fresh_cache():
    cache._mem.clear()
    cache._retry_at.clear()


# ---------------------------------------------------------------- cache.saved: empty builds never win
def test_saved_empty_build_keeps_recent_good_copy():
    _fresh_cache()
    v, stale = cache.saved("k1", 0.01, lambda: {"items": [1, 2]})
    assert v == {"items": [1, 2]} and not stale
    time.sleep(0.02)
    v = cache.fresh("k1", 0.01, lambda: {"items": []})  # upstream failed: build came back empty
    assert v == {"items": [1, 2]}, v
    assert cache._retry_at.get("k1", 0) > time.time()


def test_saved_first_empty_build_is_memory_only_and_stale():
    _fresh_cache()
    v, stale = cache.saved("k2", 3600, lambda: [])
    assert v == [] and stale is True
    assert not cache._file("k2").exists(), "an empty copy must not be written to disk"
    # it is not treated as fresh for the full hour
    assert time.time() - cache._mem["k2"][0] >= 3600 - cache.RETRY_EMPTY - 1


def test_refresh_later_waits_after_empty_build():
    _fresh_cache()
    calls = []
    cache.saved("k3", 3600, lambda: [])
    cache._refresh_later("k3", 3600, lambda: calls.append(1) or [1])
    time.sleep(0.1)
    assert calls == [], "a background refresh must wait RETRY_EMPTY after an empty build"


def test_emptyish():
    e = cache._emptyish
    assert e(None) and e([]) and e({}) and e({"items": [], "rows": {}})
    assert not e({"items": [1]}) and not e({"risk": None, "mdna": None}) and not e({"a": 1}) and not e([0])


# ---------------------------------------------------------------- server.cached: one fetch, short empty ttl, pruning
def _server():
    import server
    return server


def test_cached_parallel_requests_share_one_fetch():
    srv = _server()
    srv._cache.pop("t:par", None)
    calls = []

    def slow():
        calls.append(1)
        time.sleep(0.2)
        return {"x": 1}
    ts = [threading.Thread(target=lambda: srv.cached("t:par", 60, slow)) for _ in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(calls) == 1, f"fetched {len(calls)} times"


def test_cached_empty_dataframe_expires_quickly():
    srv = _server()
    srv._cache.pop("t:empty", None)
    srv.cached("t:empty", 300, lambda: pd.DataFrame())
    age = time.time() - srv._cache["t:empty"][0]
    assert 300 - age <= srv.EMPTY_TTL + 1, "an empty frame must only be kept EMPTY_TTL seconds"
    srv.cached("t:full", 300, lambda: pd.DataFrame({"Close": [1.0]}))
    assert time.time() - srv._cache["t:full"][0] < 5


def test_cached_prune_drops_old_entries():
    srv = _server()
    srv._cache["t:old"] = (time.time() - srv.CACHE_MAX_AGE - 10, 1)
    srv._cache["t:new"] = (time.time(), 2)
    srv._prune_cache(time.time())
    assert "t:old" not in srv._cache and "t:new" in srv._cache


# ---------------------------------------------------------------- bad symbols: clean 4xx, not 500
def _raises(fn, code):
    try:
        fn()
    except HTTPException as e:
        assert e.status_code == code, f"expected {code}, got {e.status_code}: {e.detail}"
        return
    raise AssertionError(f"expected HTTP {code}")


def test_quote_empty_symbol_is_400():
    _raises(lambda: _server().quote(""), 400)


def test_history_unknown_symbol_is_404():
    srv = _server()
    orig = srv.daily_df
    srv.daily_df = lambda s: pd.DataFrame(columns=["Open", "High", "Low", "Close", "Volume"])
    try:
        srv._cache.pop("h:ZZZZTEST:1Y", None)
        _raises(lambda: srv.history("ZZZZTEST", "1Y"), 404)
    finally:
        srv.daily_df = orig


class _FakeTicker:
    def __init__(self, *_a, **_k):
        pass

    @property
    def fast_info(self):
        class FI(dict):
            def __getitem__(self, k):
                raise KeyError("currentTradingPeriod")
        return FI()

    info = {}


def test_options_unknown_symbol_is_404():
    import options
    orig = options.yf.Ticker
    options.yf.Ticker = _FakeTicker
    try:
        options._cache.pop("opt:info:ZZZZTEST", None) if hasattr(options, "_cache") else None
        _raises(lambda: options._ticker_info("ZZZZTEST"), 404)
    finally:
        options.yf.Ticker = orig


def test_analysis_without_yahoo_info_is_404_and_not_saved():
    import instruments
    srv = _server()
    orig = instruments.yf.Ticker
    instruments.yf.Ticker = _FakeTicker
    srv._cache.pop("info:ZZZZTEST", None)
    try:
        _raises(lambda: instruments.analysis("ZZZZTEST"), 404)
        assert not cache._file("instr-analysis-ZZZZTEST").exists()
    finally:
        instruments.yf.Ticker = orig


def _analysis_with(info, prev_changes=None):
    """instruments.analysis on a fake Ticker; returns (result, attributes the build asked Yahoo for, Bing lookups)."""
    import instruments
    srv = _server()
    asked, looked_up = [], []

    class T:
        def __init__(self, sym):
            self.info = info

        def __getattr__(self, name):
            asked.append(name)
            if name == "upgrades_downgrades":
                return pd.DataFrame([{"Firm": "Firm A", "ToGrade": "Buy", "FromGrade": "Hold", "Action": "up"},
                                     {"Firm": "Firm B", "ToGrade": "Hold", "FromGrade": "Buy", "Action": "down"}],
                                    index=pd.to_datetime(["2026-11-02", "2026-10-01"]))
            raise AttributeError(name)  # every other module: "not available", as Yahoo's 404s are

    def enrich(sym, co, c):
        looked_up.append(c["firm"])
        return {**c, "url": "https://example.com/" + c["firm"].replace(" ", "")}
    sym = "ZZTEST" + info["quoteType"]
    orig = instruments.yf.Ticker, instruments._enrich_rating_link, instruments._peers, instruments.saved
    # cache.fresh rebuilds an old copy now (saved() would answer with it and rebuild in the background)
    instruments.yf.Ticker, instruments._enrich_rating_link, instruments._peers, instruments.saved =         T, enrich, lambda *a: [], lambda k, ttl, build: (cache.fresh(k, ttl, build), False)
    srv._cache.pop(f"info:{sym}", None)
    cache.drop(f"instr-analysis-{sym}")
    if prev_changes is not None:
        cache._mem[f"instr-analysis-{sym}"] = (0.0, {"changes": prev_changes})  # an old copy: rebuilt now
    try:
        return instruments.analysis(sym), asked, looked_up
    finally:
        instruments.yf.Ticker, instruments._enrich_rating_link, instruments._peers, instruments.saved = orig
        cache.drop(f"instr-analysis-{sym}")


def test_analysis_of_a_fund_skips_the_analyst_modules():
    v, asked, _ = _analysis_with({"quoteType": "ETF", "currency": "CAD"})
    assert set(asked) <= {"major_holders", "institutional_holders"}, asked
    assert v["changes"] == [] and v["earnings"] == [] and v["targets"] is None


def test_analysis_reuses_rating_story_links_from_the_last_copy():
    prev = [{"date": "2026-11-02", "firm": "Firm A", "url": "https://example.com/old", "storyTitle": "t"}]
    v, asked, looked_up = _analysis_with({"quoteType": "EQUITY", "shortName": "Zz Inc"}, prev)
    assert "upgrades_downgrades" in asked
    assert looked_up == ["Firm B"], looked_up  # Firm A's link came from the last copy
    by = {c["firm"]: c for c in v["changes"]}
    assert by["Firm A"]["url"] == "https://example.com/old" and by["Firm B"]["url"].endswith("FirmB")


def test_notification_earnings_check_asks_yahoo_once_not_every_minute():
    import notifications as n
    calls = []

    class T:
        def __init__(self, sym):
            self.sym = sym

        def get_earnings_dates(self, limit=4):
            calls.append(self.sym)
            if self.sym == "FUND":
                return None  # funds have no earnings dates
            return pd.DataFrame({"Reported EPS": [float("nan")], "EPS Estimate": [1.0]},
                                index=pd.DatetimeIndex([pd.Timestamp.now(tz="America/New_York")]))
    orig = n.yf.Ticker
    n.yf.Ticker = T
    n._earn_dates.clear()
    try:
        for _ in range(5):  # five one-minute checks
            n._earnings_dates("FUND")
            n._earnings_dates("CO")
        left = {k: (v[0] - time.time()) / 60 for k, v in n._earn_dates.items()}
        assert calls == ["FUND", "CO"], calls
        assert left["FUND"] > 23 * 60 and 25 <= left["CO"] <= 30, left  # a day; 30 min on its reporting day
    finally:
        n.yf.Ticker = orig
        n._earn_dates.clear()


def test_background_checker_stays_off_in_dev_and_test_copies():
    import notifications as n
    assert os.environ.get("GOODWILL_NO_PREWARM") == "1"
    n._started = False
    n.start_background_checker()
    assert n._started is False
    assert not any(t.name == "notif-checker" for t in threading.enumerate())


# ---------------------------------------------------------------- earnings hub
def test_earnings_timing_labels():
    import earnings_hub as eh
    ny = "America/New_York"
    assert eh.timing(pd.Timestamp("2026-12-08 16:05", tz=ny)) == "amc"
    assert eh.timing(pd.Timestamp("2026-12-08 07:00", tz=ny)) == "bmo"
    assert eh.timing(pd.Timestamp("2026-12-08 12:00", tz=ny)) == "dmh"
    assert eh.timing(pd.Timestamp("2026-12-08 00:00", tz=ny)) is None  # Yahoo's "no time given"


def test_earnings_reactions_moves_drift_and_beats():
    import earnings_hub as eh
    from datetime import date
    days = pd.bdate_range("2026-01-01", periods=60)
    closes = pd.Series(100.0, index=days)
    # report after the close on day 20: next session +10%, then it keeps rising to +12% four sessions later
    closes.iloc[21:] = 110.0
    closes.iloc[24:] = 112.2
    # report before the open on day 40: that session −5%, then it recovers half
    closes.iloc[40:] = 106.59
    closes.iloc[43:] = 109.395
    ny = "America/New_York"
    ed = pd.DataFrame({"EPS Estimate": [1.0, 2.0, 3.0], "Reported EPS": [1.2, 1.9, float("nan")],
                       "Surprise(%)": [20.0, -5.0, float("nan")]},
                      index=pd.DatetimeIndex([pd.Timestamp(days[20]).tz_localize(ny) + pd.Timedelta(hours=16, minutes=5),
                                              pd.Timestamp(days[40]).tz_localize(ny) + pd.Timedelta(hours=7),
                                              pd.Timestamp("2026-12-30 16:05", tz=ny)]))
    rows = eh.reactions(ed, closes, date(2026, 6, 1))
    assert [r["date"] for r in rows] == [days[40].date().isoformat(), days[20].date().isoformat()]  # newest first
    bmo, amc = rows
    assert amc["when"] == "amc" and amc["move"] == 10.0 and amc["beat"] is True
    assert amc["move5"] == 12.2 and amc["drift"] == 2.0  # kept going: +
    assert bmo["when"] == "bmo" and bmo["move"] == -5.0 and bmo["beat"] is False
    assert bmo["drift"] == -2.63  # a fall that partly reversed: −
    st = eh.summary(rows)
    assert st["beats"] == 1 and st["rated"] == 2 and st["avgAbsMove"] == 7.5 and st["upRate"] == 50.0
    assert st["avgDrift"] is None  # fewer than 3 reports: no drift figure


def test_earnings_us_cross_listings_show_under_tsx_symbol():
    import earnings_hub as eh
    uni = {"TD.TO": {}, "RY.TO": {}, "T.TO": {}, "L.TO": {}}
    assert eh._tsx("TD", uni) == "TD.TO" and eh._tsx("RY", uni) == "RY.TO"
    assert eh._tsx("T", uni) == "T" and eh._tsx("L", uni) == "L"  # AT&T and Loews, not Telus and Loblaw
    assert eh._tsx("TU", uni) == "T.TO" and eh._tsx("NTIOF", uni) == "NA.TO" and eh._tsx("AAPL", uni) == "AAPL"


def test_earnings_implied_move_isolates_the_event():
    import math
    from datetime import date, timedelta
    import earnings_hub as eh
    import options
    today = date.today()
    rep = today + timedelta(days=10)
    pre, post = rep - timedelta(days=3), rep + timedelta(days=2)
    T = (post - today).days / 365
    chains = {pre.isoformat(): {"atmIV": 0.30, "T": (pre - today).days / 365, "movePct": 4.0},
              post.isoformat(): {"atmIV": 0.50, "T": T, "movePct": 9.0}}
    orig = options._ticker_info, options.analyse
    options._ticker_info = lambda s: {"expiries": [pre.isoformat(), post.isoformat()], "spot": 100.0}
    options.analyse = lambda s, e, spot, now, **k: chains[e]
    try:
        im = eh.implied_move("ZZTEST", rep, "amc")
        want = math.sqrt(2 / math.pi) * math.sqrt((0.5 ** 2 - 0.3 ** 2) * T) * 100
        assert im["method"] == "split" and abs(im["pct"] - want) < 0.01, (im, want)
        assert eh.implied_move("ZZ.TO", rep, "amc") is None  # no Canadian chains
        chains[pre.isoformat()]["atmIV"] = 0.60  # no event premium: nothing to show
        assert eh.implied_move("ZZTEST", rep, "amc") is None
    finally:
        options._ticker_info, options.analyse = orig


# ---------------------------------------------------------------- cache housekeeping
def test_prune_dir_deletes_old_files_then_oldest_past_the_size_cap():
    d = Path(tempfile.mkdtemp(prefix="gw-prune-"))
    now = time.time()
    for i in range(6):  # f0 newest … f5 five days old, 1 MB each
        f = d / f"f{i}.bin"
        f.write_bytes(b"x" * 2 ** 20)
        os.utime(f, (now - i * 86400 - 60, now - i * 86400 - 60))
    (d / "sub").mkdir()
    assert cache.prune_dir(d, 3, None) == (3, 3 * 2 ** 20)
    assert cache.prune_dir(d, None, 2) == (1, 2 ** 20)
    assert sorted(p.name for p in d.iterdir()) == ["f0.bin", "f1.bin", "sub"]
    assert cache.prune_dir(d / "missing", 1, 1) == (0, 0)


def test_evict_idle_drops_only_copies_that_are_on_disk():
    _fresh_cache()
    cache.saved("ev1", 60, lambda: {"a": [1]})
    cache._mem["ev2"] = (time.time(), {"b": [2]})  # memory only (an empty build's placeholder, say): kept
    cache._seen.update(ev1=time.time() - 3 * 3600, ev2=time.time() - 3 * 3600)
    cache.saved("ev3", 60, lambda: {"c": [3]})  # just asked for: kept
    assert cache.evict_idle() == 1 and "ev1" not in cache._mem and {"ev2", "ev3"} <= set(cache._mem)
    assert cache.saved("ev1", 60, lambda: 1 / 0) == ({"a": [1]}, False)  # read back from disk, no rebuild


# ---------------------------------------------------------------- macro "cycle changes" use calendar horizons
def test_macro_changes_on_monthly_series_use_calendar_months():
    srv = _server()
    idx = pd.date_range("2019-01-01", "2026-11-01", freq="MS", tz="UTC")
    vals = pd.Series(range(len(idx)), index=idx, dtype=float)  # +1 a month, so an n-month change is n
    r = srv._calendar_changes(vals, lambda base: vals.iloc[-1] - base)
    assert (r["1M"], r["3M"], r["6M"], r["1Y"]) == (1, 3, 6, 12), r
    assert r["1W"] is None, "no observation a week back on a monthly series"
    gap = vals.drop(pd.Timestamp("2025-11-01", tz="UTC"))  # a missed release (the 2025 shutdown)
    assert srv._calendar_changes(gap, lambda b: gap.iloc[-1] - b)["1Y"] == 13, "falls back to the month before"


def test_macro_changes_on_quarterly_series_skip_short_horizons():
    srv = _server()
    idx = pd.date_range("2015-01-01", "2026-07-01", freq="QS", tz="UTC")
    vals = pd.Series(range(len(idx)), index=idx, dtype=float)  # +1 a quarter
    r = srv._calendar_changes(vals, lambda base: vals.iloc[-1] - base)
    assert r["1M"] is None and r["3M"] == 1 and r["6M"] == 2 and r["1Y"] == 4, r


# ---------------------------------------------------------------- RSS: never hangs
def test_feeds_parse_failure_is_empty_feed_quickly():
    import feeds
    t = time.time()
    f = feeds.parse("http://127.0.0.1:9/feed.xml", timeout=3)  # nothing listens on port 9
    assert f.entries == [] and f.bozo
    assert time.time() - t < 5


def test_no_module_fetches_rss_without_a_timeout():
    import re
    for py in ROOT.glob("*.py"):
        if py.name == "feeds.py":  # the helper itself (its docstring names the pattern)
            continue
        src = py.read_text(encoding="utf-8")
        for m in re.finditer(r"feedparser\.parse\(([^)]*)\)", src):
            arg = m.group(1).strip()
            assert not arg.startswith(("f\"http", "\"http", "url", "FEEDS")), \
                f"{py.name}: feedparser.parse({arg}) fetches with no timeout; use feeds.parse"


# ---------------------------------------------------------------- valuation history (valhist.py)
def _vh_fact(start, end, val, filed, form="10-Q"):
    return {"start": start, "end": end, "val": val, "filed": filed, "form": form}


def test_valhist_ttm_from_annual_quarters_and_year_to_date():
    import valhist as vh
    facts = vh._dedupe([
        _vh_fact("2024-01-01", "2024-12-31", 100, "2025-02-01", "10-K"),
        _vh_fact("2024-01-01", "2024-03-31", 20, "2024-05-01"),
        _vh_fact("2024-01-01", "2024-06-30", 45, "2024-08-01"),
        _vh_fact("2025-01-01", "2025-03-31", 30, "2025-05-01"),
        _vh_fact("2025-01-01", "2025-06-30", 70, "2025-08-01"),
        _vh_fact("2025-04-01", "2025-06-30", 40, "2025-08-01"),
    ], True)
    assert vh.ttm(facts, "2024-12-31") == 100                  # the annual figure
    assert vh.ttm(facts, "2025-03-31") == 100 + 30 - 20        # FY + Q1 − last year's Q1
    assert vh.ttm(facts, "2025-06-30") == 100 + 70 - 45        # FY + H1 − last year's H1 (cash flow style)
    quarters = vh._dedupe([_vh_fact(a, b, v, "2025-08-01") for a, b, v in [
        ("2024-07-01", "2024-09-30", 10), ("2024-10-01", "2024-12-31", 11),
        ("2025-01-01", "2025-03-31", 12), ("2025-04-01", "2025-06-30", 13)]], True)
    assert vh.ttm(quarters, "2025-06-30") == 46                # four quarters, no annual or YTD needed
    assert vh.ttm(quarters, "2025-03-31") is None              # only three quarters back: no guess


def test_valhist_dedupe_keeps_restated_value_known_from_first_filing():
    import valhist as vh
    d = vh._dedupe([_vh_fact("2024-01-01", "2024-12-31", 100, "2025-02-01", "10-K"),
                    _vh_fact("2024-01-01", "2024-12-31", 98, "2026-02-01", "10-K"),     # restated a year later
                    _vh_fact("2023-01-01", "2023-12-31", 77, "2024-03-01", "S-1")], True)  # not a periodic report
    assert list(d) == [("2024-01-01", "2024-12-31")]
    f = d[("2024-01-01", "2024-12-31")]
    assert f["val"] == 98 and f["first"] == "2025-02-01"


def test_valhist_share_counts_are_split_adjusted_from_their_filing_date():
    import valhist as vh
    usd = lambda rows: {"units": {"USD": [_vh_fact(a, b, v, f, "10-K") for a, b, v, f in rows]}}  # noqa: E731
    facts = {"us-gaap": {
        "Revenues": usd([("2022-01-01", "2022-12-31", 1000, "2023-02-01"), ("2023-01-01", "2023-12-31", 1200, "2024-02-01")]),
        "NetIncomeLoss": usd([("2022-01-01", "2022-12-31", 100, "2023-02-01"), ("2023-01-01", "2023-12-31", 150, "2024-02-01")]),
        "WeightedAverageNumberOfDilutedSharesOutstanding": {"units": {"shares": [
            _vh_fact("2022-01-01", "2022-12-31", 100, "2023-02-01", "10-K"),     # before the 4-for-1 split
            _vh_fact("2023-01-01", "2023-12-31", 390, "2024-02-01", "10-K")]}},  # after it
    }}
    rows = vh.sec_periods(facts, [("2023-06-01", 4.0)])
    assert [(r["end"], r["eff"], r["shares"]) for r in rows] == [("2022-12-31", "2023-02-01", 400), ("2023-12-31", "2024-02-01", 390)]
    assert rows[1]["rev"] == 1200 and rows[1]["ni"] == 150
    # the same 2022 count restated on the new basis in the 2023 10-K needs no further adjustment
    facts["us-gaap"]["WeightedAverageNumberOfDilutedSharesOutstanding"]["units"]["shares"].append(
        _vh_fact("2022-01-01", "2022-12-31", 400, "2024-02-01", "10-K"))
    assert vh.sec_periods(facts, [("2023-06-01", 4.0)])[0]["shares"] == 400


def test_valhist_share_basis_follows_the_quoted_line():
    import valhist as vh
    adr = [{"eff": "2024-03-01", "shares": 25.0}, {"eff": "2025-03-01", "shares": 26.0}]
    out = vh.rebase_shares(adr, 5.2)  # an ADR worth 5 ordinary shares
    assert [round(p["shares"], 2) for p in out] == [5.0, 5.2]
    assert vh.rebase_shares(adr, 24.0) == adr  # buybacks, not a different basis
    # Yahoo statements: whichever of raw / split-adjusted is nearer today's count
    rows = vh.fix_share_basis([{"end": "2020-06-30", "shares": 4.0}, {"end": "2022-06-30", "shares": 15.5}],
                              [("2021-01-15", 4.0)], 15.0)
    assert [r["shares"] for r in rows] == [16.0, 15.5]


def test_valhist_multiples_use_only_what_was_filed_by_then():
    import valhist as vh
    from datetime import date
    weeks = pd.date_range("2024-01-01", periods=10, freq="W-MON")
    prices = pd.Series([10.0] * 10, index=[d.date() for d in weeks])
    periods = [{"eff": "2024-01-10", "shares": 100, "ni": 50, "rev": 500, "ebitda": 80, "fcf": 40, "equity": 200,
                "debt": 300, "cashTotal": 100},
               {"eff": "2024-02-05", "shares": 100, "ni": -5, "rev": 500, "ebitda": 1, "fcf": 40, "equity": 200,
                "debt": 300, "cashTotal": 100}]
    m = vh.multiples(prices, periods)
    assert m["dates"][0] == "2024-01-15"  # the 2024-01-08 week came before anything was filed
    first = {k: m[k][0] for k in vh.MULTIPLES}
    assert first == {"pe": 20.0, "evEbitda": 15.0, "evSales": 2.4, "ps": 2.0, "pb": 5.0, "fcfYield": 4.0}, first
    after = {k: m[k][-1] for k in vh.MULTIPLES}
    assert after["pe"] is None and after["evEbitda"] is None  # a loss, and EV/EBITDA of 1200× (not meaningful)
    fx = pd.Series([2.0], index=[date(2023, 12, 1)])  # fundamentals in a currency worth 2 of the listing's
    assert vh.multiples(prices, periods, fx)["pe"][0] == 10.0
    st = vh.stats([10, 12, 14, 16] * 3 + [18], ["2024-01-%02d" % (i + 1) for i in range(13)], 5, date(2024, 2, 1))
    assert st["n"] == 13 and st["current"] == 18 and st["pct"] == 92 and st["mean"] == 13.38 and st["z"] > 1
    assert vh.stats([10] * 5, ["2024-01-0%d" % (i + 1) for i in range(5)], 5, date(2024, 2, 1)) is None  # too few weeks
    assert vh.implied_price("p", 15, 30, 100, 1000, 0) == 50
    assert vh.implied_price("yield", 5, 2.5, 100, 1000, 0) == 50
    assert vh.implied_price("ev", 10, 20, 100, 1000, 200) == 100 * (1200 * 10 / 20 - 200) / 1000


def test_valhist_build_drops_ev_multiples_for_banks():
    import valhist as vh
    from datetime import date
    weeks = pd.date_range("2024-01-01", periods=60, freq="W-MON")
    prices = pd.Series([10.0 + i % 5 for i in range(60)], index=[d.date() for d in weeks])
    fund = {"available": True, "source": "Yahoo annual statements", "finCcy": "CAD", "pxCcy": "CAD", "name": "Bank",
            "sector": "Financial Services",
            "periods": [{"end": "2023-10-31", "eff": "2023-12-01", "shares": 100, "ni": 80, "rev": 300, "ebitda": 120,
                         "fcf": 500, "equity": 600, "debt": 5000, "cashTotal": 900}]}
    old = vh.saved, vh._weekly
    try:
        vh.saved = lambda key, ttl, fn: (fund, False)
        vh._weekly = lambda sym, years=11: prices
        r = vh.build("RY.TO", today=date(2025, 2, 1))
    finally:
        vh.saved, vh._weekly = old
    assert r["available"] and sorted(r["multiples"]) == ["pb", "pe", "ps"], sorted(r.get("multiples", {}))
    st = r["multiples"]["pe"]["stats"]["5y"]
    assert st["current"] == round(prices.iloc[-1] * 100 / 80, 2) and st["impliedAtMean"] is not None


# ---------------------------------------------------------------- portfolio risk lab (pfrisk.py) and CDR history
def test_cdr_history_is_extended_with_the_us_share():
    import server as srv
    idx = pd.date_range("2026-01-01", periods=6, freq="D")
    under = pd.Series([100, 110, 120, 130, 140, 150.0], index=idx)
    cdr = pd.Series([None, None, None, None, 28.0, 30.0], index=idx, dtype=float)  # Yahoo: two days of CDR prices
    out = srv.cdr_backfill(cdr, under)
    assert out.round(2).tolist() == [20.0, 22.0, 24.0, 26.0, 28.0, 30.0], out.tolist()  # share × (28 / 140)
    full = pd.Series([19, 21, 23, 25, 27, 29.0], index=idx)
    assert srv.cdr_backfill(full, under).equals(full)  # a CDR with its own history is left alone


def test_cdr_bars_are_extended_with_the_us_share_on_the_quote_page():
    """MU.NE's quote chart was empty from 1M up: Yahoo's daily/weekly/monthly MU.NE series hold only today's bar."""
    import numpy as np
    import server as srv
    days = pd.date_range("2026-12-01", periods=6, freq="D", tz="America/New_York")
    under = pd.DataFrame({"Open": [99, 109, 119, 129, 139, 149.0], "High": [101, 111, 121, 131, 141, 151.0],
                          "Low": [98, 108, 118, 128, 138, 148.0], "Close": [100, 110, 120, 130, 140, 150.0],
                          "Volume": [1e6] * 6, "Dividends": [0.0] * 6}, index=days)
    cdr = pd.DataFrame({"Open": [29.5], "High": [30.5], "Low": [29.0], "Close": [30.0], "Volume": [5e4],
                        "Dividends": [0.0]}, index=pd.DatetimeIndex([days[-1].tz_convert("America/Toronto")]))
    out = srv.cdr_extend(cdr, under)
    assert out["Close"].round(4).tolist() == [20.0, 22.0, 24.0, 26.0, 28.0, 30.0], out["Close"].tolist()  # × 30/150
    assert out["High"].iloc[0] == 101 * 0.2 and np.isnan(out["Volume"].iloc[0]) and out["Volume"].iloc[-1] == 5e4
    assert out.index.is_monotonic_increasing and str(out.index.tz) == "America/Toronto"
    assert out.attrs["cdr"] == {"under": None, "from": "2026-12-06", "ratio": 0.2}
    # weekly bars: the share's bar for the CDR's week is the CDR's own (Yahoo dates the CDR's bar today, a Tuesday)
    weeks = pd.DatetimeIndex(["2026-11-23", "2026-11-30", "2026-12-07"]).tz_localize("America/New_York")
    uw = pd.DataFrame({"Open": [1.0, 1, 1], "High": [1.0, 1, 1], "Low": [1.0, 1, 1], "Close": [100, 120, 150.0],
                       "Volume": [1.0, 1, 1]}, index=weeks)
    cw = pd.DataFrame({"Open": [30.0], "High": [30.0], "Low": [30.0], "Close": [30.0], "Volume": [1.0]},
                      index=pd.DatetimeIndex(["2026-12-08"]).tz_localize("America/Toronto"))
    ow = srv.cdr_extend(cw, uw)
    assert ow["Close"].round(4).tolist() == [20.0, 24.0, 30.0], ow["Close"].tolist()  # no second bar for Dec 7
    own = srv.cdr_extend(under.iloc[:5] * 0.2, under)  # a CDR with its own history is left alone
    assert len(own) == 5 and "cdr" not in own.attrs and srv.cdr_extend(cdr.iloc[:0], under).empty
    assert srv.cdr_under("MU.NE") == "MU" and srv.cdr_under("BRK-B.NE") == "BRK-B" and srv.cdr_under("RY.TO") is None


def test_cdr_key_stats_come_from_the_us_share():
    """Yahoo's MU.NE stats were the CDR's own and didn't agree with Micron's: P/E 11.8 vs 9.0, a C$203B "market cap"
    from 6.6B CDR units, a 52-week range that wasn't MU's times the ratio."""
    import server as srv
    cdr = {"open": 29.82, "volume": 37900, "averageVolume": 120347, "marketCap": 203447566336, "trailingPE": 11.83,
           "trailingEps": 2.47, "dividendRate": 0.1, "dividendYield": 0.17, "beta": 1.548, "fiftyTwoWeekHigh": 66.59,
           "fiftyTwoWeekLow": 14.01, "sharesOutstanding": 6623110795}
    mu = {"currency": "USD", "marketCap": 758215671808, "trailingPE": 8.99, "forwardPE": 3.27, "trailingEps": 74.33,
          "dividendRate": 0.6, "dividendYield": 0.09, "beta": 2.46, "fiftyTwoWeekHigh": 1255.0,
          "fiftyTwoWeekLow": 221.69, "sharesOutstanding": 1134934313, "exDividendDate": 1791936000}
    s = srv.cdr_stats(cdr, mu, 0.04)
    assert s["open"] == 29.82 and s["volume"] == 37900 and s["averageVolume"] == 120347  # the CDR's own trading
    assert s["marketCap"] == 758215671808 and s["marketCapCurrency"] == "USD" and s["sharesOutstanding"] == 1134934313
    assert (s["trailingPE"], s["forwardPE"], s["beta"], s["dividendYield"]) == (8.99, 3.27, 2.46, 0.09)
    assert round(s["trailingEps"], 4) == 2.9732 and round(s["dividendRate"], 3) == 0.024  # per CDR
    assert round(s["fiftyTwoWeekHigh"], 2) == 50.2 and round(s["fiftyTwoWeekLow"], 2) == 8.87
    assert s["exDividendDate"] == 1791936000
    thin = srv.cdr_stats(cdr, {"currency": "USD", "beta": 2.0}, 0.04)  # whatever MU lacks, the CDR's figure is dropped
    assert thin["beta"] == 2.0 and "trailingPE" not in thin and "marketCap" not in thin and thin["open"] == 29.82


def test_cdr_dcf_counts_the_company_in_cdrs():
    """MU.NE's DCF split Micron's equity over 6.6B CDR units (value per CDR ~4x too high), with the CDR's own beta and
    EV/EBITDA; valuation history wasn't available (one bar of CDR prices)."""
    import dcf
    import valhist
    fin = {"symbol": "MU.NE", "equity": True, "price": 29.28, "currency": "CAD", "financialCurrency": "USD",
           "sharesOut": 6623110795.0, "marketCap": 203.9e9, "beta": 1.548, "evEbitda": 3.106}
    mu = {"currentPrice": 732.0, "sharesOutstanding": 1134934313, "marketCap": 830.8e9, "beta": 2.46,
          "enterpriseToEbitda": 6.698, "currency": "USD"}
    f = dcf.cdr_financials(fin, "MU", mu)
    ratio = 29.28 / 732.0
    assert f["cdr"] == {"under": "MU", "ratio": round(ratio, 6), "underShares": 1134934313, "underPrice": 732.0}
    assert abs(f["sharesOut"] - 1134934313 / ratio) < 1 and f["beta"] == 2.46 and f["evEbitda"] == 6.698
    assert abs(f["price"] * f["sharesOut"] - 732.0 * 1134934313) < 1e3  # equity = the company's, so WACC weights hold
    assert dcf.cdr_financials(fin, "MU", {"currentPrice": None}) == fin  # no US quote: left as it was

    vh = {"available": True, "symbol": "MU", "currency": "USD", "finCcy": "USD", "price": 732.0,
          "multiples": {"pe": {"stats": {"5y": {"current": 9.1, "impliedAtMean": 1912.0}, "10y": None}}}}
    v = valhist.cdr_view(vh, "MU.NE", 29.28, "CAD")
    assert v["symbol"] == "MU.NE" and v["price"] == 29.28 and v["currency"] == "CAD" and v["cdr"]["under"] == "MU"
    assert round(v["multiples"]["pe"]["stats"]["5y"]["impliedAtMean"], 4) == round(1912.0 * ratio, 4)
    assert v["multiples"]["pe"]["stats"]["5y"]["current"] == 9.1 and vh["price"] == 732.0  # multiples as they are; input untouched
    live = valhist.cdr_view(vh, "MU.NE", 29.28, "CAD", 0.0436)  # the live ratio wins over a day-old weekly close
    assert live["multiples"]["pe"]["stats"]["5y"]["impliedAtMean"] == 1912.0 * 0.0436 and live["cdr"]["ratio"] == 0.0436
    # comps: the company's peers (MU.NE isn't in the screener), still per US share, labelled with the ratio
    c = dcf.cdr_comps({"available": True, "target": {"symbol": "MU", "price": 670.0}, "median": {"evEbitda": 9.5}},
                      "MU.NE", 0.0436)
    assert c["cdr"] == {"symbol": "MU.NE", "under": "MU", "ratio": 0.0436} and c["median"]["evEbitda"] == 9.5
    assert c["target"]["price"] == 670.0


def test_risk_contribution_adds_up_and_flags_the_risky_sleeve():
    import numpy as np
    import pfrisk
    rng = np.random.default_rng(7)
    n = 250
    eq = rng.normal(0, 0.012, n)
    rets = pd.DataFrame({"EQ": eq, "EQ2": eq * 0.9 + rng.normal(0, 0.004, n), "BOND": rng.normal(0, 0.002, n)})
    w = pd.Series({"EQ": 30.0, "EQ2": 20.0, "BOND": 50.0})
    rc = pfrisk.risk_contrib(rets, w)
    assert abs(sum(r["risk"] for r in rc["rows"]) - 100) < 0.05
    by = {r["symbol"]: r for r in rc["rows"]}
    assert by["BOND"]["weight"] == 50 and by["BOND"]["risk"] < 5  # half the money, almost none of the risk
    assert rc["rows"][0]["symbol"] == "EQ" and rc["divRatio"] >= 1 and 1 <= rc["effBets"] <= 3
    port = rets @ (w / w.sum())
    assert abs(rc["vol"] - port.std() * 252 ** 0.5 * 100) < 0.01  # matches the portfolio's own volatility


def test_sharpe_sortino_and_capture_by_hand():
    import pfrisk
    r = pd.Series([0.01, -0.005, 0.02, -0.01, 0.005] * 20)
    q = pfrisk.ratios(r, 0.0252)  # 0.01% a day risk-free
    ex = r - 0.0001
    assert q["sharpe"] == round(ex.mean() / r.std() * 252 ** 0.5, 2)
    down = (ex.clip(upper=0) ** 2).mean() ** 0.5
    assert q["sortino"] == round(ex.mean() / down * 252 ** 0.5, 2) and q["sortino"] > q["sharpe"]
    b = pd.Series([0.02, -0.01, 0.01, -0.02, 0.0] * 4)
    p = b * 0.5  # half the benchmark's moves, both ways
    c = pfrisk.capture(p, b)
    assert c["up"] == 50.0 and c["down"] == 50.0 and c["upDays"] == 8 and c["downDays"] == 8
    assert pfrisk.capture(p[:6], b[:6])["up"] is None  # too few days to say


def test_earnings_universe_marks_equity_holdings_held():
    import earnings_hub
    import server as srv
    old = srv.load_holdings, srv.load_watchlist
    try:
        srv.load_holdings = lambda: [{"symbol": "MU.NE", "name": "Micron CDR", "type": "Canadian equity"},
                                     {"symbol": "LEU", "name": "Centrus", "type": "US equity"},
                                     {"symbol": "XHY.TO", "name": "High yield", "type": "Fixed income"},
                                     {"symbol": "OLD", "name": "Old file", "type": "Stocks"}]
        srv.load_watchlist = lambda: []
        u = earnings_hub._universe()
    finally:
        srv.load_holdings, srv.load_watchlist = old
    assert u["MU"]["held"] and u["LEU"]["held"] and u["OLD"]["held"]  # a CDR reports as its US company
    assert "XHY.TO" not in u or not u["XHY.TO"]["held"]


def test_chat_tool_errors_never_carry_api_keys():
    import chat
    e = Exception("400 Client Error for url: https://api.stlouisfed.org/fred/series/observations?series_id=X&api_key=SECRET1&file_type=json")
    assert "SECRET1" not in chat._safe_err(e) and "api_key=***" in chat._safe_err(e)
    assert "SECRET2" not in chat._safe_err(Exception("https://generativelanguage.googleapis.com/v1/m:gen?key=SECRET2"))
    import inspect
    src = inspect.getsource(chat)
    import re
    raw = [ln for ln in src.splitlines() if re.search(r"str\((e|exc)\)|\{exc\}|\{e\}", ln) and "_safe_err" not in ln
           and "_SECRET_QS.sub" not in ln]
    assert not raw, raw
    names = {t["name"] for t in chat.GEMINI_TOOLS}
    new = {"get_earnings_hub", "get_valuation_history", "get_portfolio_risk"}
    assert new <= names and new <= set(chat.TOOL_LABELS)  # declared to the model, and labelled in the chat window


def test_gemini_stream_keeps_streamed_tool_arguments():
    """The Interactions API sends a call's arguments as an arguments_delta after step.start (recorded Dec 2026);
    they were dropped, so every tool ran with {} ("No symbol provided")."""
    import json
    import chat
    events = [{"event_type": "interaction.created", "interaction": {"id": "int_1"}},
              {"event_type": "step.start", "index": 0, "step": {"type": "thought"}},
              {"event_type": "step.stop", "index": 0},
              {"event_type": "step.start", "index": 1, "step": {"id": "call_1", "type": "function_call",
                                                               "name": "get_valuation_history", "arguments": {}}},
              {"event_type": "step.delta", "index": 1, "delta": {"arguments": "{\"symbol\":", "type": "arguments_delta"}},
              {"event_type": "step.delta", "index": 1, "delta": {"arguments": "\"MSFT\"}", "type": "arguments_delta"}},
              {"event_type": "step.stop", "index": 1},
              {"event_type": "interaction.completed", "interaction": {"id": "int_1", "status": "requires_action"}}]

    class Resp:
        status_code, ok, encoding, text = 200, True, None, ""

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def iter_lines(self, decode_unicode=True):
            return iter(["data: " + json.dumps(e) for e in events])

    old = chat.requests.post
    try:
        chat.requests.post = lambda *a, **k: Resp()
        out = list(chat._stream_gemini_once("k", "m", [], "", chat.GEMINI_TOOLS))
    finally:
        chat.requests.post = old
    calls = [p for kind, p in out if kind == "tool_calls"]
    assert ("interaction_id", "int_1") in out and not [p for kind, p in out if kind == "error"], out
    assert calls and calls[0][0]["name"] == "get_valuation_history" and calls[0][0]["arguments"] == {"symbol": "MSFT"}, calls
    assert chat._call_args('{"symbol": "AAPL"}') == {"symbol": "AAPL"} and chat._call_args("not json") == {} and chat._call_args(None) == {}


# ---------------------------------------------------------------- calendar: Canada's secondary StatCan releases
def test_canadian_trade_and_sales_releases_get_print_and_consensus():
    """Merchandise trade, building permits, manufacturing, wholesale and retail were in calendar_manual.json with no
    series, so Just released showed "Out" with no print and no Above/Below (Dec 8 2026 trade release)."""
    import server as srv
    # the hand-kept calendar's names find their series (a new month's line needs no "key")
    names = {"Merchandise trade (Nov)": "ca_trade", "Building permits (Nov)": "ca_permits",
             "Manufacturing sales (Nov)": "ca_mfg", "Wholesale trade (Nov)": "ca_wholesale",
             "Retail trade (Nov)": "ca_retail", "Labour Force Survey (Dec)": "ca_unemp", "CPI (Dec)": "ca_cpi",
             "GDP by industry (Nov)": "ca_gdp", "Bank of Canada rate decision": None}
    assert {n: srv._ca_key(n) for n in names} == names
    for k in ("ca_trade", "ca_permits", "ca_mfg", "ca_wholesale", "ca_retail"):
        assert k in srv.STATCAN_VECTORS and k in srv.CONSENSUS and k in srv.RELEASE_SERIES and k in srv.VALUE_UNITS

    pts = {srv.STATCAN_VECTORS["ca_trade"]: [4852.0, 5721.7, 4544.6],  # C$ millions, Aug-Oct 2026
           srv.STATCAN_VECTORS["ca_permits"]: [14827356.0, 13429718.0, 12876924.0],
           srv.STATCAN_VECTORS["ca_mfg"]: [78818309.0, 80259630.0, 80246996.0]}  # a 0.02% dip

    class R:
        def __init__(self, body):
            self.body = body

        def json(self):
            v = self.body[0]["vectorId"]
            return [{"object": {"vectorDataPoint": [{"value": x, "releaseTime": "2026-12-08T08:30"} for x in pts[v]]}}]

    old = srv.requests.post
    try:
        srv.requests.post = lambda url, json=None, **k: R(json)
        assert srv._statcan_last_two("ca_trade") == ("4.5B", "5.7B", "2026-12-08")
        assert srv._statcan_last_two("ca_permits")[:2] == ("-4.1%", "-9.4%")  # the feed's own previous: -4.1%
        assert srv._statcan_last_two("ca_mfg")[:2] == ("+0.0%", "+1.8%")  # never "-0.0%"
    finally:
        srv.requests.post = old

    feed = [{"country": "CAD", "date": "2026-12-08T08:30:00-05:00", "title": "Trade Balance", "forecast": "4.9B"},
            {"country": "CAD", "date": "2026-12-11T08:30:00-05:00", "title": "Building Permits m/m", "forecast": "1.3%"}]
    ev = [{"key": "ca_trade", "date": "2026-12-08", "actual": "4.5B"},
          {"key": "ca_permits", "date": "2026-12-11", "actual": None}]
    old = srv._feed_data
    try:
        srv._feed_data = lambda: feed
        srv._add_consensus(ev)
    finally:
        srv._feed_data = old
    assert ev[0]["forecast"] == "4.9B" and ev[0]["vsFcst"] == "below" and ev[0]["good"] is False, ev[0]
    assert ev[1]["forecast"] == "1.3%" and "vsFcst" not in ev[1]  # not out yet: the forecast alone


def test_quote_session_comes_with_the_price_not_the_ten_minute_info():
    """The quote page said "Live · 10:23" at 10:32: its time and session came from .info, cached 10 minutes. They
    now come from the chart metadata Yahoo sends with every price (Dec 8 2026, BMO.TO)."""
    import pandas as pd
    import server as srv
    tz = "America/Toronto"
    ts = lambda hm: pd.Timestamp(f"2026-12-08 {hm}", tz=tz)
    md = {"currentTradingPeriod": {"pre": {"start": ts("08:00"), "end": ts("09:30")},
                                   "regular": {"start": ts("09:30"), "end": ts("16:00")},
                                   "post": {"start": ts("16:00"), "end": ts("17:00")}},
          "regularMarketTime": ts("10:48")}
    at = lambda hm: ts(hm).timestamp()
    assert [srv._session_state(md, at(h)) for h in ("07:00", "08:30", "10:50", "16:30", "18:00")] == \
        ["CLOSED", "PRE", "REGULAR", "POST", "CLOSED"]
    # in session hours with no trade yet today (a holiday looks like this): can't tell, so .info's flag is kept
    assert srv._session_state({**md, "regularMarketTime": ts("09:00") - pd.Timedelta(days=1)}, at("10:50")) is None
    assert srv._session_state({}, at("10:50")) is None
    # epoch seconds work as well as timestamps
    raw = {"currentTradingPeriod": {k: {"start": int(v["start"].timestamp()), "end": int(v["end"].timestamp())}
                                    for k, v in md["currentTradingPeriod"].items()}, "regularMarketTime": int(at("10:48"))}
    assert srv._session_state(raw, at("10:50")) == "REGULAR" and srv._epoch(raw["regularMarketTime"]) == int(at("10:48"))


def test_after_hours_price_stays_after_the_session_ends():
    """LULU reported after the close on Dec 8 2026 and fell 7% after hours, but at 10:30 p.m. the quote page showed only
    the 4 p.m. price: the after-hours price was shown only while the session state was POST (until 8 p.m.)."""
    import server as srv
    close, post_t = 1796763601, 1796777996  # 4:00 p.m. and 7:59 p.m. ET
    info = {"postMarketPrice": 89.18, "postMarketChangePercent": -7.22, "postMarketTime": post_t}
    assert srv._extended("CLOSED", info, close) == {"label": "After hours", "price": 89.18, "pct": -7.22}
    assert srv._extended("POST", info, close)["price"] == 89.18
    # an after-hours price older than the regular close (yesterday's) isn't shown once today's session has closed
    assert srv._extended("CLOSED", {**info, "postMarketTime": close - 86400}, close) is None
    assert srv._extended("REGULAR", info, close) is None
    assert srv._extended("PRE", {"preMarketPrice": 90.0, "preMarketChangePercent": -6.4}, close)["label"] == "Pre-market"


def test_extended_hours_bars_are_flagged_by_the_exchange_session():
    """?ext=1 adds pre-market and after-hours bars (LULU's earnings drop happened after 4 p.m.); _ext_mask marks the bars
    outside the regular session by their time of day on the exchange."""
    import pandas as pd
    import server as srv
    ny = lambda hm: pd.Timestamp(f"2026-12-08 {hm}", tz="America/New_York")  # noqa: E731
    md = {"exchangeTimezoneName": "America/New_York",
          "currentTradingPeriod": {"regular": {"start": ny("09:30"), "end": ny("16:00")}}}
    idx = pd.DatetimeIndex([ny(h) for h in ("04:00", "09:25", "09:30", "15:55", "16:00", "19:55")])
    assert srv._ext_mask(idx, md) == [True, True, False, False, True, True]
    # bars in another time zone are judged on the exchange's clock
    assert srv._ext_mask(idx.tz_convert("UTC"), md) == [True, True, False, False, True, True]
    # epoch seconds in the metadata work too, and no metadata means nothing is flagged
    raw = {"exchangeTimezoneName": "America/New_York", "currentTradingPeriod": {"regular": {
        "start": int(ny("09:30").timestamp()), "end": int(ny("16:00").timestamp())}}}
    assert srv._ext_mask(idx, raw)[2] is False and srv._ext_mask(idx, raw)[4] is True
    assert srv._ext_mask(idx, {}) == [False] * 6


def test_extended_hours_shown_only_where_the_ticker_traded():
    """A day's pre-market or after hours shows only for listings with extended-hours trading, and only when it traded:
    3+ bars at 2+ prices. TSX's 4 p.m. closing print (SHOP.TO), BRK-A's lone print and UHAL's unchanged bars go."""
    import pandas as pd
    import server as srv
    ny = lambda hm: pd.Timestamp(f"2026-12-08 {hm}", tz="America/New_York")  # noqa: E731
    reg = {"regular": {"start": ny("09:30"), "end": ny("16:00")}}
    md = {"exchangeTimezoneName": "America/New_York", "currentTradingPeriod": reg, "hasPrePostMarketData": True}

    def bars(rows):
        return pd.DataFrame({"Close": [c for _, c in rows]}, index=pd.DatetimeIndex([ny(h) for h, _ in rows]))

    regular = [("09:30", 50.0), ("12:00", 50.5), ("15:55", 51.0)]
    # real after-hours trading (LULU after earnings) stays, flagged
    df, mask = srv._ext_trim(bars(regular + [("16:00", 51.0), ("16:30", 48.0), ("19:55", 47.5)]), md)
    assert len(df) == 6 and mask == [False] * 3 + [True] * 3
    # one unchanged price after hours (UHAL), or a lone closing print (BRK-A): dropped, regular bars untouched
    for post in ([("16:00", 54.99), ("16:40", 54.99), ("17:05", 54.99)], [("16:00", 51.0)]):
        df, mask = srv._ext_trim(bars(regular + post), md)
        assert list(df["Close"]) == [50.0, 50.5, 51.0] and mask == [False] * 3
    # pre-market and after hours are judged separately
    df, mask = srv._ext_trim(bars([("04:15", 49.0), ("06:50", 49.4), ("08:00", 49.8)] + regular + [("16:00", 51.0)]), md)
    assert mask == [True] * 3 + [False] * 3
    # a listing without extended-hours trading (TSX): its 4 p.m. print isn't after hours
    df, mask = srv._ext_trim(bars(regular + [("16:00", 51.0), ("16:30", 48.0), ("19:55", 47.5)]),
                             {**md, "hasPrePostMarketData": False})
    assert len(df) == 3 and not any(mask)


def test_after_hours_badge_hidden_when_nothing_traded():
    """SUNB: Yahoo's after-hours price is the 4 p.m. close at +0.00% when nothing traded after hours; no badge then."""
    import server as srv
    info = {"postMarketPrice": 83.81, "postMarketChange": 0.0, "postMarketChangePercent": 0.0, "regularMarketPrice": 83.81}
    assert srv._extended("POSTPOST", info, None) is None
    moved = {**info, "postMarketPrice": 89.18, "postMarketChange": -6.94, "postMarketChangePercent": -7.22, "regularMarketPrice": 96.12}
    assert srv._extended("POSTPOST", moved, None)["price"] == 89.18


def test_rate_decision_not_given_yesterdays_rate_as_its_result():
    """BoC, Dec 9 2026: the overnight-rate series only has the new target from the next day, so on decision day its
    latest value (Dec 8, 2.50%) is the previous rate, not the result. The headline says what the bank did meanwhile."""
    import server as srv
    assert srv._rate_move("Bank of Canada hikes rates, says it is well placed to manage risks") == "hike"
    assert srv._rate_move("Fed cuts interest rates by a quarter point") == "cut"
    assert srv._rate_move("Fed leaves rates unchanged") == "hold"
    for t in ("Bank of Canada expected to hike rates today", "Fed holds rates but signals cuts ahead",
              "Bank of Canada says inflation risks rising", None):
        assert srv._rate_move(t) is None
    # the calendar's rule: a policy rate dated the decision day (or before) is still the previous rate
    src = open(srv.__file__, encoding="utf-8").read()
    assert 'out = e["asof"] > e["date"]' in src


def test_rate_decision_read_from_agreeing_headlines():
    """Until the official series has it (the next day), a decision's new rate comes from the headlines: the value most of
    them report, needing two that agree. Headlines from the BoC's Dec 9 2026 hike."""
    from datetime import datetime, timedelta, timezone
    import server as srv
    hr = srv._headline_rate
    assert hr("Bank of Canada raises interest rate to 2.75%", 2.5) == 2.75
    assert hr("Bank of Canada Hikes to 2.75%, Sees Neutral Stance Appropriate", 2.5) == 2.75
    assert hr("Bank of Canada raises the policy rate by 25 basis points to 2¾%", 2.5) == 2.75
    assert hr("Bank of Canada raises overnight rate by 25 basis points", 2.5) == 2.75
    assert hr("Fed lowers rate to range of 3.75% to 4%", 4.25) == 4.0      # a range: its upper bound
    assert hr("Bank of Canada holds key rate steady", 2.5) == 2.5
    for t in ("Bank of Canada expected to raise rate to 2.75%",           # a preview
              "Bank of Canada cuts rate to 2.75%",                        # the number contradicts the direction
              "Bank of Canada delivers second consecutive rate hike"):     # no number
        assert hr(t, 2.5) is None
    at = datetime(2026, 12, 9, 14, 45, tzinfo=timezone.utc)

    def run(titles):
        feed = [{"title": t, "published": (at + timedelta(minutes=5)).isoformat()} for t in titles]
        orig, srv._parse_feed = srv._parse_feed, lambda *a, **k: feed
        try:
            return srv._rate_from_news({"key": "ca_rate", "name": "Bank of Canada rate decision", "prev": "2.50%"}, at)
        finally:
            srv._parse_feed = orig
    ok = ["Bank of Canada raises interest rate to 2.75%", "Bank of Canada raises key rate to 2.75% as governor warns",
          "Bank of Canada Raises Interest Rate to 2.75% as Cost Pressures Persist"]
    assert run(ok) == ("2.75%", 3)
    assert run(ok[:1]) is None                                            # one headline isn't enough
    assert run(ok[:2] + ["Bank of Canada raises rate to 3%", "Bank of Canada raises rate to 3%"]) is None  # no clear majority


def test_rate_decisions_read_for_each_central_bank():
    """The Fed, ECB, BoE, BoJ and BoC, in the ways each decision is reported: the Fed as a range or a step (a lone
    number may be the lower bound or AP's effective rate), the ECB's deposit rate (not its refinancing rate), the
    BoJ against a call-rate average; headlines about another bank, previews and 2-to-1 splits don't decide it."""
    from datetime import datetime, timedelta, timezone
    import server as srv
    AT = datetime(2026, 12, 9, 19, 0, tzinfo=timezone.utc)
    CASES = [
        # (label, key, name, prev, headlines, expected)
        ("Fed hike 25 (range + quarter point)", "us_rate", "FOMC rate decision", "4.00%", [
            "Fed raises interest rates by a quarter point to range of 4%-4.25%",
            "Federal Reserve hikes rates by 25 basis points, signals more to come",
            "Fed raises rates to 4.25% in first hike since 2023",           # ambiguous single number: ignored for the Fed
            "Federal Reserve raises its key rate to about 4.1%",            # AP style, effective rate: ignored
            "Bank of Canada holds rate steady",                              # another bank: ignored
            "Fed expected to raise rates today",                              # preview: ignored
            "Stocks fall after Fed raises rates by a quarter-percentage-point"], "4.25%"),
        ("Fed cut 50", "us_rate", "FOMC rate decision", "5.50%", [
            "Fed cuts interest rates by half a percentage point",
            "Federal Reserve slashes rates by 50 basis points to 4.75%-5%",
            "Fed lowers rates by a half point in first cut since 2020"], "5.00%"),
        ("Fed hold", "us_rate", "FOMC rate decision", "4.50%", [
            "Fed holds interest rates steady at 4.25%-4.5%",
            "Federal Reserve keeps rates unchanged, sees two cuts this year",
            "Fed leaves rates on hold as Powell stresses patience"], "4.50%"),
        ("ECB cut 25", "m:ecb_dfr", "ECB rate decision", "2.25%", [
            "ECB cuts interest rates by 25 basis points",
            "ECB lowers deposit rate to 2%",
            "European Central Bank cuts main refinancing rate to 2.15%",    # a different ECB rate: not a vote
            "ECB trims rates again as inflation cools"], "2.00%"),
        ("ECB hold", "m:ecb_dfr", "ECB rate decision", "2.00%", [
            "ECB holds rates at 2%", "ECB keeps deposit rate unchanged at 2%", "Lagarde says ECB in good place as rates held"], "2.00%"),
        ("BoE cut", "m:boe_rate", "Bank of England rate decision", "4.00%", [
            "Bank of England cuts interest rates to 3.75%",
            "BoE cuts Bank Rate by quarter point in 5-4 vote",
            "Bank of England lowers rates to 3.75% as inflation eases",
            "Fed holds rates as Bank of England cuts"], "3.75%"),            # names two banks: ignored
        ("BoJ hike (avg previous 1.23%)", "m:jp_call", "Bank of Japan rate decision (approx. time)", "1.23%", [
            "Bank of Japan raises rates to 1.5%, highest since 1995",
            "BOJ hikes interest rates to 1.5%",
            "Bank of Japan raises rates by 25 basis points"], "1.50%"),     # step from an average: not used
        ("BoJ hold (avg previous 1.23%)", "m:jp_call", "Bank of Japan rate decision (approx. time)", "1.23%", [
            "Bank of Japan keeps rates steady at 1.25%", "BOJ holds rates at 1.25%, Ueda signals patience", "BoJ leaves rates unchanged"], "1.25%"),
        ("Split headlines: no answer", "ca_rate", "Bank of Canada rate decision", "2.50%", [
            "Bank of Canada raises rate to 2.75%", "Bank of Canada raises rate to 3%", "Bank of Canada raises rate to 3%"], None),
    ]
    orig = srv._parse_feed
    try:
        for label, key, name, prev, heads, want in CASES:
            feed = [{"title": t, "published": (AT + timedelta(minutes=10)).isoformat()} for t in heads]
            srv._parse_feed = lambda *a, _f=feed, **k: _f
            got = srv._rate_from_news({"key": key, "name": name, "prev": prev}, AT)
            assert (got[0] if got else None) == want, (label, got)
    finally:
        srv._parse_feed = orig


def test_fed_decision_found_through_broader_searches():
    """The Fed, Dec 9 2026: its own search ('Fed "interest rate" decision') had 6 headlines, none with the number;
    the "Fed raises rates" searches had "to 4%-4.25%" and "by a quarter point". "As expected" reports the result."""
    from datetime import datetime, timedelta, timezone
    import server as srv
    assert srv._rate_move("Fed raises benchmark interest rates by 25 basis points, as expected") == "hike"
    assert srv._rate_move("Fed expected to raise rates") is None
    at = datetime(2026, 12, 9, 19, 0, tzinfo=timezone.utc)
    pub = (at + timedelta(minutes=5)).isoformat()
    feeds = {'Fed "interest rate" decision': ["The Fed raises interest rates as inflation remains stubbornly high",
                                              "Key Takeaways From Fed Decision to Raise Interest Rates"],
             "Fed raises rates": ["Fed raises rates to 4%-4.25% in unanimous vote", "Fed raises rates by 25 basis points",
                                  "Fed Raises Interest Rates By Quarter Point, Forecasts Two Rate Hikes Next Year",
                                  "Bank of Canada raises rates to 2.75%"]}          # another bank: not a vote
    asked = []
    orig = srv._parse_feed
    srv._parse_feed = lambda q, *a, **k: asked.append(q) or [{"title": t, "published": pub} for t in feeds.get(q, [])]
    try:
        got = srv._rate_from_news({"key": "us_rate", "name": "FOMC rate decision", "prev": "4.00%"}, at)
    finally:
        srv._parse_feed = orig
    assert got == ("4.25%", 3), got
    assert {"Fed raises rates", "Fed cuts rates", "Fed holds rates"} <= set(asked)


def test_assistant_reads_todays_news_for_a_ticker():
    """MU, Dec 9 2026: asked why MU rose 11%, the assistant had no news tool and offered generic reasons. get_ticker_news
    merges Yahoo's feed with a Google News search for the company: newest first, repeats and old stories dropped."""
    from datetime import datetime, timedelta, timezone
    import json
    import chat
    import server as srv
    now = datetime.now(timezone.utc)
    iso = lambda h: (now - timedelta(hours=h)).isoformat()
    yahoo = [{"title": "Micron's stock is bouncing back", "source": "MarketWatch", "published": iso(1), "summary": "x" * 500},
             {"title": "Micron Q4 preview", "source": "Zacks", "published": iso(30)},
             {"title": "Micron old story", "source": "Zacks", "published": iso(24 * 5)}]
    google = [{"title": "Micron Stock Soars as Buyback Restriction Expires", "source": "GuruFocus", "published": iso(2)},
              {"title": "Micron's stock is bouncing back!", "source": "MarketWatch", "published": iso(1)}]  # a repeat
    saved = srv.symbol_news, srv._parse_feed, srv.cached
    srv.symbol_news = lambda s: {"items": yahoo}
    srv._parse_feed = lambda q, *a, **k: google if q == '"Micron Technology" stock' else []
    srv.cached = lambda k, ttl, fn: {"shortName": "Micron Technology, Inc."} if k.startswith("info:") else fn()
    try:
        out, action = chat._run_tool("get_ticker_news", {"symbol": "mu"}, None)
    finally:
        srv.symbol_news, srv._parse_feed, srv.cached = saved
    d = json.loads(out)
    assert action is None and d["symbol"] == "MU"
    assert [h["source"] for h in d["headlines"]] == ["MarketWatch", "GuruFocus", "Zacks"], d["headlines"]
    assert len(d["headlines"][0]["summary"]) == 280
    assert "get_ticker_news" in {t["name"] for t in chat.GEMINI_TOOLS} and "get_ticker_news" in chat.SYSTEM_BASE


def test_assistant_searches_news_on_any_topic():
    """'What did the Fed chair say today?' or 'HBM memory prices' aren't about one ticker: search_news runs the News
    page's Google News search for the words given, over 1-7 days (default 2), newest first, repeats dropped."""
    import json
    import chat
    import newsfeed
    asked = []
    found = [{"title": "Memory prices climb", "source": "Bloomberg", "published": "2026-12-09T15:00:00+00:00"},
             {"title": "HBM supply tight", "source": "TrendForce", "published": "2026-12-09T18:00:00+00:00"},
             {"title": "Memory prices climb!", "source": "Reuters", "published": "2026-12-09T14:00:00+00:00"}]
    saved = newsfeed._gn
    newsfeed._gn = lambda q, days=2, limit=40: asked.append((q, days)) or found
    try:
        d = json.loads(chat._run_tool("search_news", {"query": "HBM memory prices", "days": 30}, None)[0])
        chat._run_tool("search_news", {"query": "Powell"}, None)
        empty = json.loads(chat._run_tool("search_news", {"query": "  "}, None)[0])
    finally:
        newsfeed._gn = saved
    assert asked == [("HBM memory prices", 7), ("Powell", 2)]
    assert [h["source"] for h in d["headlines"]] == ["TrendForce", "Bloomberg"]
    assert "error" in empty
    assert "search_news" in {t["name"] for t in chat.GEMINI_TOOLS} and "search_news" in chat.SYSTEM_BASE


def test_news_search_keeps_only_a_time_window():
    """'Give me overnight news': Google News only takes whole days, so search_news fetches enough days to reach since
    and keeps the headlines published between since and until (New York time unless an offset is given)."""
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo
    import json
    import chat
    import newsfeed
    et = ZoneInfo("America/New_York")
    y = (datetime.now(et) - timedelta(days=1)).replace(hour=16, minute=0, second=0, microsecond=0)
    at = lambda h: (y + timedelta(hours=h)).isoformat()
    found = [{"title": "Before the close", "source": "A", "published": at(-1)},
             {"title": "Asia opens lower", "source": "B", "published": at(4)},
             {"title": "Futures slip", "source": "C", "published": at(16)},
             {"title": "After the open", "source": "D", "published": at(18)},
             {"title": "No time given", "source": "E", "published": None}]
    asked = []
    saved = newsfeed._gn
    newsfeed._gn = lambda q, days=2, limit=40: asked.append(days) or found
    try:
        d = json.loads(chat._run_tool("search_news", {"query": "markets", "since": y.strftime("%Y-%m-%dT%H:%M"),
                                                      "until": (y + timedelta(hours=17, minutes=30)).strftime("%Y-%m-%dT%H:%M")}, None)[0])
    finally:
        newsfeed._gn = saved
    assert [h["source"] for h in d["headlines"]] == ["C", "B"], d
    assert asked == [2] and d["window"].startswith("between")


def test_a_failed_source_keeps_its_last_good_numbers():
    """Merchandise trade, Dec 9 2026: a calendar built while Statistics Canada didn't answer showed the release as
    "Out" with no numbers. keep_good serves the last good values instead (for up to max_age)."""
    import cache
    k = "test:keep_good"
    cache.drop(k)
    try:
        assert cache.keep_good(k, ["4.5B", "5.7B", "2026-12-08"], 3600) == ["4.5B", "5.7B", "2026-12-08"]
        assert cache.keep_good(k, None, 3600) == ["4.5B", "5.7B", "2026-12-08"]     # the fetch failed: last good
        assert cache.keep_good(k, None, 0) is None                                  # too old to stand in
        assert cache.keep_good(k, ["4.6B", "4.5B", "2027-01-08"], 3600)[0] == "4.6B"  # a new print replaces it
    finally:
        cache.drop(k)


def test_versioned_static_injects_import_map_and_stamps_subfolders():
    import asyncio
    import json
    import re
    import server as srv
    vs = srv.VersionedStatic(directory=srv.ROOT / "static", html=True)
    vs._pages.clear()
    resp = asyncio.run(vs.get_response("index.html", {"type": "http", "method": "GET", "query_string": b""}))
    body = resp.body.decode("utf-8")
    m = re.search(r'<script type="importmap">(\{.*?\})</script>', body)
    assert m, "importmap script tag missing from rendered index.html"
    # importmap must appear before any other <script> tag
    assert body.index('<script type="importmap">') < body.index('<script type="module"'), "importmap must precede other scripts"
    data = json.loads(m.group(1))
    imports = data.get("imports") or {}
    assert "/home.js" in imports, "expected /home.js in importmap"
    for k, v in imports.items():
        assert k.startswith("/") and k.endswith(".js"), f"bad key {k}"
        assert re.match(rf"^{re.escape(k)}\?v=\d+$", v), f"unstamped importmap url: {k} -> {v}"
    # ASSET regex matches flat, relative-subfolder, and leading-slash subfolder paths
    for sample in ('src="home.js"', 'src="/home.js"', 'src="lib/format.js"', 'src="/lib/bridge.js"', 'href="style.css"'):
        assert srv.VersionedStatic.ASSET.search(sample), f"ASSET failed to match {sample}"


if __name__ == "__main__":
    tests = [(n, f) for n, f in globals().items() if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception:
            failed += 1
            print(f"FAIL {name}")
            traceback.print_exc(limit=3)
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)

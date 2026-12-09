"""Cache for the slow endpoints: answer at once from the last copy, refresh in the background, keep copies on disk.

saved(key, ttl, build) -> (value, stale)
  - a copy younger than ttl: returned as is (stale=False)
  - an older copy (in memory, or on disk from the last run): returned at once with stale=True, and one background
    thread rebuilds it; the page sees "stale": true in the response and asks again a few seconds later
  - no copy at all (first run ever): built now; parallel requests wait for that one build instead of repeating it
  - an empty build (a failed upstream, usually) never replaces a recent good copy and is retried after a minute;
    with no good copy it is kept in memory for a minute (not on disk) and reported as stale
fresh(key, ttl, build) -> value
  - the same copy, but rebuilt now (not in the background) when it's older than ttl: for code that needs current data
warm(key, ttl, build)
  - at startup: load the disk copy and start a background rebuild if it's old or missing

Values are stored as JSON (what the endpoint would send anyway), in cache/<key>.json.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from collections import defaultdict
from pathlib import Path

from fastapi.encoders import jsonable_encoder

_local = os.environ.get("LOCALAPPDATA")
DIR = (Path(_local) / "MarketsDashboard" / "cache") if _local else (Path(__file__).parent / "cache")
_mem: dict[str, tuple[float, object]] = {}
_locks: defaultdict[str, threading.Lock] = defaultdict(threading.Lock)
_busy: set[str] = set()
_busy_lock = threading.Lock()
STATS = {"fresh": 0, "stale": 0, "built": 0, "empty": 0}  # answers from a fresh copy / a stale copy / builds; /api/health
_seen: dict[str, float] = {}  # key -> when it was last asked for (evict_idle)


def _file(key: str) -> Path:
    return DIR / (re.sub(r"[^\w.-]", "_", key) + ".json")


def _get(key: str):
    _seen[key] = time.time()
    hit = _mem.get(key)
    if hit is None:
        try:
            d = json.loads(_file(key).read_text(encoding="utf-8"))
            hit = _mem.setdefault(key, (d["t"], d["v"]))
        except (OSError, ValueError, KeyError):
            pass
    return hit


RETRY_EMPTY = 60  # an empty build is retried after this long instead of being kept for the whole ttl
_retry_at: dict[str, float] = {}


def _emptyish(v) -> bool:
    """None, an empty list/dict, or a dict whose lists and dicts are all empty: what a build that caught an
    upstream failure (Yahoo, FRED, Google News…) returns."""
    if v is None or v == [] or v == {} or v == "":
        return True
    if isinstance(v, dict):
        coll = [x for x in v.values() if isinstance(x, (list, dict))]
        return bool(coll) and all(not x for x in coll)
    return False


def keep_good(key: str, value, max_age: float):
    """`value`, saved as `key`'s last good copy; or, when it's empty (a failed upstream fetch), the last good copy if
    it's under `max_age` seconds old. For one source inside a bigger build, which _build's check can't see (a calendar
    built while Statistics Canada was down kept every other release and lost that one's numbers)."""
    if not _emptyish(value):
        _build(key, lambda: value, 0)
        return value
    old = _get(key)
    return old[1] if old and not _emptyish(old[1]) and time.time() - old[0] < max_age else value


def _build(key: str, build, ttl: float):
    value = build()
    now = time.time()
    STATS["built"] += 1
    if _emptyish(value):
        STATS["empty"] += 1
        # Most likely a transient upstream failure: keep serving a recent good copy (and retry in a minute)
        # rather than overwrite it; with no good copy, keep the empty one in memory only, for a minute.
        _retry_at[key] = now + RETRY_EMPTY
        old = _get(key)
        if old and not _emptyish(old[1]) and now - old[0] < max(3 * ttl, 1800):
            return old[1]
        _mem[key] = (now - max(0.0, ttl - RETRY_EMPTY), value)
        return value
    _retry_at.pop(key, None)
    try:
        payload = json.dumps({"t": now, "v": value}, separators=(",", ":"))
    except TypeError:
        value = jsonable_encoder(value)
        payload = json.dumps({"t": now, "v": value}, separators=(",", ":"))
    _mem[key] = (now, value)
    try:
        DIR.mkdir(parents=True, exist_ok=True)
        tmp = _file(key).with_suffix(".tmp")
        tmp.write_text(payload, encoding="utf-8")
        os.replace(tmp, _file(key))
    except OSError:
        pass
    return value


def _refresh_later(key: str, ttl: float, build):
    if time.time() < _retry_at.get(key, 0):  # the last build came back empty: give the source a minute
        return
    with _busy_lock:
        if key in _busy:
            return
        _busy.add(key)

    def run():
        try:
            with _locks[key]:
                hit = _mem.get(key)
                if not hit or time.time() - hit[0] >= ttl:  # someone else may have just rebuilt it
                    _build(key, build, ttl)
        except Exception:
            pass  # keep serving the last copy; the next request tries again
        finally:
            with _busy_lock:
                _busy.discard(key)
    threading.Thread(target=run, daemon=True, name=f"refresh:{key}").start()


def saved(key: str, ttl: float, build):
    hit = _get(key)
    if hit and time.time() - hit[0] < ttl:
        STATS["fresh"] += 1
        return hit[1], False
    if hit:
        STATS["stale"] += 1
        _refresh_later(key, ttl, build)
        return hit[1], True
    with _locks[key]:
        hit = _mem.get(key)
        if hit:
            return hit[1], time.time() - hit[0] >= ttl
        v = _build(key, build, ttl)
        return v, _emptyish(v)


def fresh(key: str, ttl: float, build):
    hit = _get(key)
    if hit and time.time() - hit[0] < ttl:
        STATS["fresh"] += 1
        return hit[1]
    with _locks[key]:
        hit = _mem.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
        return _build(key, build, ttl)


def warm(key: str, ttl: float, build):
    hit = _get(key)
    if not hit or time.time() - hit[0] >= ttl:
        _refresh_later(key, ttl, build)


def drop(key: str):
    """Forget a copy (memory and disk), so the next request builds it again."""
    _mem.pop(key, None)
    try:
        _file(key).unlink()
    except OSError:
        pass


# ---------------------------------------------------------------- housekeeping (server.py runs it at startup, then every 6 h)
def evict_idle(idle: float = 2 * 3600) -> int:
    """Forget the in-memory copy of keys nobody has asked for in `idle` seconds when the disk copy is the same one
    (it's read back on the next request): the screener's lists alone hold ~100 MB once loaded."""
    now, n = time.time(), 0
    for key in list(_mem):
        hit = _mem.get(key)
        if not hit or key in _busy or now - _seen.get(key, 0) < idle:
            continue
        try:
            on_disk = abs(_file(key).stat().st_mtime - hit[0]) < 5  # written by _build with this copy
        except OSError:
            on_disk = False
        if on_disk and _mem.pop(key, None) is not None:
            n += 1
    return n


def prune_dir(d: Path, max_age_days: float | None = None, max_mb: float | None = None, pattern: str = "*") -> tuple[int, int]:
    """Delete the files in d (not its subfolders) last modified more than max_age_days ago, then the oldest ones until
    the rest fit in max_mb. Returns (files deleted, bytes freed)."""
    try:
        files = sorted(((f, f.stat()) for f in d.glob(pattern) if f.is_file()), key=lambda x: x[1].st_mtime)
    except OSError:
        return 0, 0
    now, total = time.time(), sum(st.st_size for _, st in files)
    n = freed = 0
    for f, st in files:  # oldest first
        too_old = max_age_days is not None and now - st.st_mtime > max_age_days * 86400
        too_big = max_mb is not None and total > max_mb * 2 ** 20
        if not (too_old or too_big):
            break
        try:
            f.unlink()
        except OSError:
            continue
        n, freed, total = n + 1, freed + st.st_size, total - st.st_size
    return n, freed

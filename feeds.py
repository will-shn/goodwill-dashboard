"""RSS with a timeout. feedparser.parse(url) fetches through urllib with no timeout at all, so one stalled Google
or Bing News response would hang its request thread (or a prewarm thread) for good. parse() fetches with requests
instead and, like feedparser on a network error, answers an empty feed rather than raising."""
from __future__ import annotations

import feedparser
import requests

TIMEOUT = 12


def parse(url: str, timeout: float = TIMEOUT, request_headers: dict | None = None):
    headers = {"User-Agent": feedparser.USER_AGENT, **(request_headers or {})}
    try:
        r = requests.get(url, headers=headers, timeout=timeout)
        r.raise_for_status()
    except requests.RequestException:
        return feedparser.FeedParserDict(entries=[], bozo=1)
    return feedparser.parse(r.content)

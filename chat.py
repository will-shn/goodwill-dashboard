"""Embedded AI Market Assistant backend (Gemini Interactions API with live dashboard tools + optional Claude API).

GET  /api/chat/status   Reports which API keys are configured in .env (never returns keys) and available models
POST /api/chat/send     Streams SSE text chunks, tool-status pills, and live UI actions

Keys live in .env (git-ignored):
  GEMINI_API_KEY=...     (Google AI Studio — free tier available)
  ANTHROPIC_API_KEY=...  (optional, pay-as-you-go Claude API)
"""
from __future__ import annotations

import base64
import datetime as dt
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Iterator

import requests
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/chat")
ROOT = Path(__file__).parent
import cache as _cache
CACHE_DIR = _cache.DIR

GEMINI_MODELS = [
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen · Free"),
    ("gemini-3.8-flash", "Gemini 3.8 Flash · Free"),
    ("gemini-3.7-flash", "Gemini 3.7 Flash · Free"),
    ("gemini-3.6-flash", "Gemini 3.6 Flash · Free"),
    ("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite · Fast"),
    ("gemini-4-argon", "Gemini 4 Argon · Paid"),
    ("gemini-4-neon", "Gemini 4 Neon · Paid"),
]
CLAUDE_MODELS = [
    ("claude-sonnet-4-5", "Claude Sonnet 4.5"),
    ("claude-3-5-haiku-latest", "Claude 3.5 Haiku"),
]

SYSTEM_BASE = (
    "You are a concise, quantitative markets & financial research assistant embedded inside the user's personal "
    "Markets Dashboard. You have LIVE TOOLS connected to every backend API in this dashboard (US liquidity & macro, "
    "yield curves & curve analyzer, Fed/BoC paths, Polymarket prediction markets, CFTC COT positioning, stock quotes & "
    "analyst targets/ratings/seasonality, SEC filings & Form 4 insiders, peer comps, stock/ETF/bond screeners, "
    "3-statement DCF models, Options Lab IV/skew/earnings moves, Wealthsimple portfolio & true TWR history, "
    "cross-asset correlations, IMF sovereigns, BIS REER, and crypto pulse) as well as LIVE UI ACTION TOOLS to modify "
    "the chart (indicators, horizontal lines, timeframe, chart type, comparison tickers, split view), edit the DCF "
    "model, run live screener queries, configure the Curve Analyzer, open Options Lab, edit Peer Comps, navigate "
    "pages/tabs, and create price alerts.\n\n"
    "Rules:\n"
    "- Whenever the user asks about live market data, macro, Polymarket odds, screeners, DCF/financials, options, "
    "curves, tickers, filings, comps, or portfolio that isn't already in the page context, CALL the appropriate tool "
    "instead of saying you lack live data. Be efficient: aim for 1-4 focused tool calls per turn.\n"
    "- Whenever the user asks to change the chart, update DCF assumptions, screen stocks/ETFs/bonds, analyze yield "
    "curves/spreads, open Options Lab, swap peer comps, open a ticker/tab, or set a price alert, CALL the corresponding "
    "UI action tool.\n"
    "- When asked why a ticker moved, or about its news, catalysts or events, CALL get_ticker_news (with "
    "get_ticker_snapshot for the move itself) and explain the move from the dated headlines, naming the sources. If no "
    "headline explains it, say so plainly instead of offering generic reasons such as momentum or sentiment.\n"
    "- For news about anything else (a person, central bank, sector, theme, commodity, country or event), or when "
    "the ticker's headlines don't explain a move and a sector or macro story might, CALL search_news with focused "
    "search words. Base the answer on the headlines returned, with their sources and times, not on memory.\n"
    "- Be direct, quantitative, and well-structured with clear numbers and bullets. Never fabricate prices or metrics. "
    "Reminder: you provide analytical research, not personalized investment advice."
)


def _key(name: str) -> str:
    return (os.getenv(name) or "").strip()


def _read_disk_cache(name: str):
    """Read an already-cached JSON entry from cache/ without triggering slow live fetches."""
    p = CACHE_DIR / f"{name}.json"
    if not p.is_file():
        return None
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return d.get("v", d)
    except Exception:
        return None


def _build_context(ctx: dict | None) -> str:
    if not ctx or not ctx.get("includeContext", True):
        return ""
    lines = []
    page = (ctx.get("page") or "").strip().lower()
    sym = (ctx.get("symbol") or "").strip().upper()
    cusip = (ctx.get("cusip") or "").strip().upper()

    if page:
        lines.append(f"Current dashboard page: {page}" + (f" (tab: {ctx.get('tab')})" if ctx.get("tab") else ""))

    if sym:
        lines.append(f"Active ticker: {sym}")
        try:
            from portfolio_ext import _quick_quote
            q = _quick_quote(sym)
            if "price" in q:
                chg = ((q["price"] / q["prev"]) - 1) * 100 if q.get("prev") else None
                lines.append(
                    f"Quote: {q['price']:.2f} {q.get('currency') or ''}"
                    + (f" ({chg:+.2f}% today)" if chg is not None else "")
                )
        except Exception:
            pass

        sec = _read_disk_cache(f"sec-ov-{sym}")
        if isinstance(sec, dict):
            e = sec.get("earnings") or {}
            if e.get("nextDate"):
                lines.append(f"Next earnings: {e['nextDate']} (EPS est: {e.get('epsAvg')}, Rev est: {e.get('revAvg')})")
            ins = (sec.get("insiders") or {}).get("summary")
            if ins:
                lines.append(
                    f"Form 4 insiders (180d): {ins.get('buyCount')} buys (${ins.get('buyValue', 0):,.0f}), "
                    f"{ins.get('sellCount')} sales (${ins.get('sellValue', 0):,.0f})"
                )

        an = _read_disk_cache(f"instr-analysis-{sym}")
        if isinstance(an, dict):
            tg = an.get("targets") or {}
            rt = an.get("rating") or {}
            if tg.get("mean"):
                lines.append(
                    f"Analyst consensus: {rt.get('key')} ({rt.get('analysts')} analysts), "
                    f"target mean {tg.get('mean')} (low {tg.get('low')} - high {tg.get('high')})"
                )

    if cusip:
        lines.append(f"Active US Treasury CUSIP: {cusip}")

    if ctx.get("pageSnippet"):
        lines.append("Visible page highlights:\n" + str(ctx["pageSnippet"])[:1600])

    return "\n".join(lines)


# =====================================================================
# Live Dashboard Tools (Gemini Interactions API Function Declarations)
# =====================================================================

_SECRET_QS = re.compile(r"((?:api_?key|key|token|access_token|apikey)=)[^&\s'\"]+", re.I)


def _safe_err(exc: Exception) -> str:
    """An exception as text with any key in a URL query string blanked: FRED and Gemini errors quote the request URL,
    and these messages go to the model and the chat window."""
    return _SECRET_QS.sub(r"\1***", str(exc))[:400]


TOOL_LABELS = {
    "get_macro_liquidity": "Fetching US Liquidity & Macro",
    "get_cftc_cot": "Fetching CFTC COT Positioning",
    "get_ticker_snapshot": "Fetching Ticker & Analysts",
    "get_ticker_news": "Reading Today's News",
    "search_news": "Searching the News",
    "get_sec_and_insiders": "Fetching SEC Filings & Insiders",
    "read_filing": "Reading the Filing",
    "get_peer_comps": "Fetching Peer Comps",
    "get_portfolio": "Reading Portfolio & Alerts",
    "get_cross_asset": "Fetching Cross-Asset Data",
    "get_polymarket_odds": "Fetching Polymarket Odds",
    "run_screener": "Running Screener",
    "update_dcf": "Updating DCF Model",
    "get_stock_analysis": "Analyzing Stock & Ratings",
    "update_curve_analyzer": "Updating Curve Analyzer",
    "get_options_lab": "Fetching Options Lab",
    "get_wealthsimple_history": "Reading Wealthsimple History",
    "get_earnings_hub": "Reading the Earnings Calendar",
    "get_valuation_history": "Reading Valuation History",
    "get_portfolio_risk": "Analyzing Portfolio Risk",
    "update_chart": "Updating Chart",
    "update_comps_peers": "Updating Peer Comps",
    "navigate_to": "Navigating Dashboard",
    "create_price_alert": "Creating Price Alert",
}

GEMINI_TOOLS = [
    {
        "type": "function",
        "name": "get_macro_liquidity",
        "description": (
            "Fetch live US Net Liquidity (Fed balance sheet WALCL, Treasury General Account TGA, ON RRP, SOFR, EFFR), "
            "US & Canada Treasury yield curves (2Y, 10Y, 2s10s), Fed/BoC implied rate paths, and key macro indicators."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_cftc_cot",
        "description": "Fetch live CFTC Commitments of Traders (COT) positioning and 3-year crowdedness percentiles across 19 major futures contracts (equities, rates, FX, commodities).",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {
                    "type": "string",
                    "description": "Optional futures/FX symbol filter (e.g. 'GC=F', 'CL=F', 'ES=F', 'EURUSD=X'). Leave empty for all contracts.",
                }
            },
        },
    },
    {
        "type": "function",
        "name": "get_ticker_snapshot",
        "description": "Fetch live quote, company fundamentals/valuation ratios, analyst consensus rating, price targets, and recent upgrades/downgrades for any stock, ETF, FX, or futures symbol.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker symbol, e.g. 'NVDA', 'MU', 'RY.TO', 'BTC-USD'"}
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "get_ticker_news",
        "description": "Fetch the latest news headlines (last ~3 days, newest first, with source, time and a short summary "
                       "where available) for a stock, ETF, crypto, FX or macro symbol. Use it to explain why a ticker "
                       "moved today, or for any question about recent news, catalysts or events.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker symbol, e.g. 'MU', 'RY.TO', 'BTC-USD'"}
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "search_news",
        "description": "Search Google News for any topic, person, event, sector or theme (not just one ticker): e.g. "
                       "'Powell press conference', 'HBM memory prices', 'chip stocks rally', 'Bank of Canada rate "
                       "decision', 'OPEC output'. Returns the latest headlines with source and time, newest first. Give since/until "
                       "for a time window, e.g. overnight news: since yesterday 16:00 New York time.",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search words, as you'd type them into Google News. "
                                                           "Quote exact phrases, e.g. '\"Bank of Canada\" rate'."},
                "days": {"type": "integer", "description": "How far back to look, 1-7 days (default 2)."},
                "since": {"type": "string", "description": "Only headlines published at or after this time: "
                                                           "ISO date-time in New York time, e.g. '2026-12-08T16:00' "
                                                           "for 'since yesterday's close'. Within the last 7 days."},
                "until": {"type": "string", "description": "Only headlines published at or before this time "
                                                           "(ISO date-time, New York time). Default: now."},
            },
            "required": ["query"],
        },
    },
    {
        "type": "function",
        "name": "get_sec_and_insiders",
        "description": "Fetch SEC EDGAR overview for a US stock: next earnings date & EPS/revenue consensus, latest 10-K/10-Q/8-K/DEF 14A filings, and 180-day Form 4 insider buys/sells & cluster-buy signals.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "US equity ticker, e.g. 'MU', 'AAPL', 'LEU'"}
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "read_filing",
        "description": (
            "Read a US company's latest 10-K or 10-Q and return the Risk Factors and MD&A paragraphs that best match a "
            "question (e.g. 'what does it say about China export controls?'). Quote or paraphrase only what the "
            "paragraphs say, name the section, and say so when nothing in them answers the question."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "US equity ticker, e.g. 'MSFT'"},
                "form": {"type": "string", "description": "'10-K' (annual, default) or '10-Q' (quarterly)"},
                "question": {"type": "string", "description": "What to look for in the filing"},
            },
            "required": ["question"],
        },
    },
    {
        "type": "function",
        "name": "get_peer_comps",
        "description": "Fetch live public trading comparables (EV/Sales, EV/EBITDA, P/E, growth, margins, ROE) and peer-median implied share prices for a ticker.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Target ticker symbol"},
                "peers": {
                    "type": "string",
                    "description": "Optional comma-separated custom peer tickers, e.g. 'NVDA,AMD,AVGO,MRVL'",
                },
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "get_portfolio",
        "description": "Fetch the user's model portfolio holdings, price vs USD/CAD FX return attribution, dividends, weights, and active price/yield alerts.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_cross_asset",
        "description": "Fetch cross-asset dashboard data: 10-asset correlation matrix, IMF WEO sovereign scorecard (10 countries), 10Y BIS real effective exchange rates (REER), or Crypto Pulse (Fear & Greed, DeFi TVL, top coins).",
        "parameters": {
            "type": "object",
            "properties": {
                "section": {
                    "type": "string",
                    "enum": ["correlations", "sovereign", "reer", "crypto"],
                    "description": "Which cross-asset dataset to fetch",
                }
            },
            "required": ["section"],
        },
    },
    {
        "type": "function",
        "name": "update_chart",
        "description": (
            "Modify the interactive price chart currently displayed on the Quote page: add/remove technical indicators "
            "(ema, sma, bb, rsi, macd, vwap, atr, stoch, adx, cci, supertrend, vol), draw horizontal price lines, "
            "clear drawings, change timeframe range, switch chart type, add/clear comparison ticker, or change split layout."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Optional ticker symbol to open on Quote -> Chart if not already there"},
                "add_indicators": {
                    "type": "array",
                    "description": "Indicators to add to the chart",
                    "items": {
                        "type": "object",
                        "properties": {
                            "key": {
                                "type": "string",
                                "enum": ["sma", "ema", "wma", "bb", "kc", "vwap", "psar", "supertrend", "rsi", "macd", "stoch", "atr", "adx", "cci", "mfi", "obv", "vol"],
                            },
                            "len": {"type": "integer", "description": "Optional period length (e.g. 20, 50, 200, 14)"},
                            "color": {"type": "string", "description": "Optional hex color, e.g. '#ff9f0a'"},
                        },
                        "required": ["key"],
                    },
                },
                "remove_indicators": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Indicator keys to remove (e.g. ['sma', 'rsi']) or ['all'] to remove all non-volume studies",
                },
                "add_hlines": {
                    "type": "array",
                    "description": "Horizontal price lines to draw on the chart (e.g. support/resistance/target)",
                    "items": {
                        "type": "object",
                        "properties": {
                            "price": {"type": "number", "description": "Price level for the horizontal line"},
                            "label": {"type": "string", "description": "Optional short label, e.g. 'Support' or 'Target'"},
                        },
                        "required": ["price"],
                    },
                },
                "clear_drawings": {"type": "boolean", "description": "Set true to clear all user/AI drawings on this symbol"},
                "range": {
                    "type": "string",
                    "enum": ["1D", "5D", "1M", "3M", "6M", "YTD", "1Y", "5Y", "All"],
                    "description": "Change chart timeframe range",
                },
                "chart_type": {
                    "type": "string",
                    "enum": ["candles", "hollow", "ha", "bars", "line", "area", "baseline"],
                    "description": "Change chart series type",
                },
                "compare_symbol": {"type": "string", "description": "Overlay a comparison ticker on the chart, e.g. 'NVDA' or 'SPY'"},
                "clear_compare": {"type": "boolean", "description": "Remove all comparison tickers"},
                "split": {"type": "string", "enum": ["1x1", "2x1", "2x2"], "description": "Change multi-timeframe split view"},
            },
        },
    },
    {
        "type": "function",
        "name": "update_comps_peers",
        "description": "Change the peer companies shown in the Peer Comps table on the Quote page (replaces, adds, or resets peers and switches to the Comps tab).",
        "parameters": {
            "type": "object",
            "properties": {
                "peers": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "List of peer ticker symbols, e.g. ['NVDA', 'AMD', 'AVGO', 'MRVL']",
                },
                "mode": {
                    "type": "string",
                    "enum": ["replace", "add", "reset"],
                    "description": "'replace' sets the exact peer list, 'add' appends to existing peers, 'reset' restores auto peers",
                },
                "symbol": {"type": "string", "description": "Optional target symbol (defaults to the active quote page symbol)"},
            },
            "required": ["mode"],
        },
    },
    {
        "type": "function",
        "name": "navigate_to",
        "description": "Navigate the user's dashboard to a specific ticker quote page (and optional tab) or to a top-level dashboard page.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker symbol to open on quote.html, e.g. 'MU' or 'AAPL'"},
                "tab": {
                    "type": "string",
                    "enum": ["summary", "chart", "financials", "segments", "dcf", "comps", "filings"],
                    "description": "Optional tab to open on the quote page",
                },
                "page": {
                    "type": "string",
                    "enum": ["home", "portfolio", "equities", "earnings", "superinvestors", "screener", "options", "rates", "curves", "cc", "crossasset", "news", "workspace"],
                    "description": "Top-level page to open (used if symbol is omitted)",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "create_price_alert",
        "description": "Create and save a live price or 1-day percent change alert in the dashboard's Alerts system.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker symbol, e.g. 'AAPL'"},
                "kind": {
                    "type": "string",
                    "enum": ["price_above", "price_below", "chg_above", "chg_below"],
                    "description": "Alert trigger condition",
                },
                "threshold": {"type": "number", "description": "Numeric price or % threshold"},
                "note": {"type": "string", "description": "Optional short note for the alert"},
            },
            "required": ["symbol", "kind", "threshold"],
        },
    },
    {
        "type": "function",
        "name": "get_polymarket_odds",
        "description": "Fetch live Polymarket prediction market probabilities for Fed, Bank of Canada, CPI/recession, Iran geopolitics, or an ad-hoc topic query.",
        "parameters": {
            "type": "object",
            "properties": {
                "category": {
                    "type": "string",
                    "enum": ["all", "fed", "boc", "macro", "iran"],
                    "description": "Macro/geopolitical category (ignored if query is provided)",
                },
                "query": {"type": "string", "description": "Optional custom Polymarket search query, e.g. 'tariffs' or 'oil'"},
            },
        },
    },
    {
        "type": "function",
        "name": "run_screener",
        "description": (
            "Run a live stock, ETF, US Treasury, or bond ETF screen on US or Canadian markets, returning top matches "
            "and optionally opening the Screener page with those exact filters applied. Common stock fields: "
            "marketCap, regularMarketPrice, regularMarketChangePercent, peRatioLtm, forwardPe, priceToBook, "
            "forwardDividendYieldPercent, totalRevenue1YrGrowthPercentLtm, returnOnEquityPercentLtm, debtToEquity. "
            "ETF fields: netAssets, expenseRatio, trailingDividendYieldPercent, annualReturnNavYtd. "
            "UST fields: yield, coupon, duration, years."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "asset": {"type": "string", "enum": ["stocks", "etfs", "ust", "bondetfs"]},
                "market": {"type": "string", "enum": ["us", "ca"]},
                "sectors": {"type": "array", "items": {"type": "string"}, "description": "Optional sector / asset class names"},
                "q": {"type": "string", "description": "Optional ticker or name search string"},
                "filters": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "f": {"type": "string"},
                            "min": {"type": "number"},
                            "max": {"type": "number"},
                        },
                        "required": ["f"],
                    },
                },
                "sort": {"type": "string", "description": "Field key to sort by, e.g. 'marketCap', 'forwardDividendYieldPercent', 'peRatioLtm'"},
                "asc": {"type": "boolean", "description": "Sort ascending if true (default false)"},
                "open_in_ui": {"type": "boolean", "description": "Set true (default) to open the Screener tab with these filters"},
            },
        },
    },
    {
        "type": "function",
        "name": "update_dcf",
        "description": (
            "Inspect base financial statements and update live 3-statement DCF valuation assumptions on the Quote -> Valuation (DCF) tab. "
            "Rates/margins/growth should be in decimal form (e.g. 0.085 for 8.5%, 0.12 for 12%)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Stock ticker symbol, e.g. 'MSFT'"},
                "wacc_rf": {"type": "number", "description": "Risk-free rate (decimal, e.g. 0.045)"},
                "wacc_beta": {"type": "number", "description": "Equity beta (e.g. 1.05)"},
                "wacc_erp": {"type": "number", "description": "Equity risk premium (decimal, e.g. 0.0423)"},
                "wacc_kd": {"type": "number", "description": "Pre-tax cost of debt (decimal)"},
                "tv_method": {"type": "string", "enum": ["gordon", "multiple", "avg"]},
                "tv_g": {"type": "number", "description": "Terminal perpetuity growth rate (decimal, e.g. 0.025)"},
                "tv_multiple": {"type": "number", "description": "Exit EV/EBITDA multiple (e.g. 15)"},
                "rev_growth": {"type": "array", "items": {"type": "number"}, "description": "5-year revenue growth rates (or single-element array for flat)"},
                "gm": {"type": "array", "items": {"type": "number"}, "description": "5-year gross margin rates (or single-element array)"},
                "capex": {"type": "array", "items": {"type": "number"}, "description": "5-year capex % of revenue (or single-element array)"},
                "reset": {"type": "boolean", "description": "Reset DCF assumptions to defaults"},
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "get_stock_analysis",
        "description": "Fetch deep stock analyzer data: Wall Street analyst ratings & 12M price targets, 8Q earnings beats/misses, forward estimates, upgrades/downgrades, institutional/insider ownership, peers, and optional monthly seasonality.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker symbol, e.g. 'AAPL' or 'ENB.TO'"},
                "include_seasonality": {"type": "boolean", "description": "Include 15Y monthly seasonality averages"},
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "update_curve_analyzer",
        "description": "Fetch live sovereign yield curve panels (US, CA, EU, UK, JP) and optionally open/configure the Curve Analyzer UI with curve overlays, dates, level vs change mode, or a spread/butterfly preset.",
        "parameters": {
            "type": "object",
            "properties": {
                "curves": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["US", "CA", "EU", "UK", "JP"]},
                    "description": "Countries/curves to analyze and overlay",
                },
                "dates": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["now", "1W", "1M", "3M", "6M", "1Y", "2Y", "5Y"]},
                    "description": "Comparison dates to overlay",
                },
                "mode": {"type": "string", "enum": ["level", "chg"], "description": "'level' for yield % or 'chg' for bp change vs today"},
                "preset_spread": {
                    "type": "string",
                    "description": "Optional spread preset ID: us_2s10s, us_3m10y, us_5s30s, us_fly, ca_2s10s, ca_5sl, ca_us_2y, ca_us_10y, us_eur_10y, eu_2s10s, uk_5s20s, jp_2s10s",
                },
                "open_in_ui": {"type": "boolean", "description": "Set true (default) to open the Curve Analyzer page with these settings"},
            },
        },
    },
    {
        "type": "function",
        "name": "get_options_lab",
        "description": "Fetch live Options Lab analytics for a US stock/ETF: spot, forward, ATM IV term structure, 25-delta skew, straddle expected moves, realized vs implied vol, and 8Q earnings moves. Optionally opens Options Lab.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "US optionable ticker, e.g. 'SPY', 'NVDA', 'AAPL'"},
                "open_in_ui": {"type": "boolean", "description": "Open Options Lab page for this ticker"},
                "view": {"type": "string", "enum": ["smile", "term", "surface"], "description": "Optional Options Lab chart view"},
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "get_wealthsimple_history",
        "description": "Fetch the user's true synced Wealthsimple historical performance (Time-Weighted Return, net deposits, dollar gain, drawdown, volatility, beta vs S&P 500 and TSX).",
        "parameters": {
            "type": "object",
            "properties": {
                "range": {"type": "string", "enum": ["1M", "6M", "YTD", "1Y", "2Y", "5Y"]},
                "account": {"type": "string", "description": "'All' or a specific account name like 'TFSA' or 'Non-Reg'"},
            },
        },
    },
    {
        "type": "function",
        "name": "get_earnings_hub",
        "description": "Upcoming earnings (next 6 weeks) for the user's holdings, watchlist and large caps: date, before/after the open, EPS estimate, options-implied move vs the usual reaction, beat rate and the last quarters' reactions; plus companies that just reported with their surprise and price reaction.",
        "parameters": {
            "type": "object",
            "properties": {
                "who": {"type": "string", "enum": ["all", "yours"], "description": "'yours' = only holdings and watchlist (default 'all')"},
                "days": {"type": "integer", "description": "How many days ahead to include (default 21, max 42)"},
                "open_in_ui": {"type": "boolean", "description": "Open the Earnings hub page"},
            },
        },
    },
    {
        "type": "function",
        "name": "get_valuation_history",
        "description": "A stock's valuation vs its own history: current P/E, EV/EBITDA, EV/Sales, P/S, P/B and FCF yield against the 5- and 10-year average, ±1 standard deviation, percentile, and the price at the average multiple. Built from SEC filings (US filers) or Yahoo annual statements.",
        "parameters": {
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Ticker, e.g. 'AAPL', 'SHOP.TO', 'SHEL.L'"},
                "open_in_ui": {"type": "boolean", "description": "Open the stock's Valuation tab"},
            },
            "required": ["symbol"],
        },
    },
    {
        "type": "function",
        "name": "get_portfolio_risk",
        "description": "Risk analytics for the user's current holdings: Sharpe and Sortino ratios, up/down capture vs the S&P 500 and S&P/TSX, each holding's share of portfolio risk vs its weight, diversification ratio, the most and least correlated pairs, and rolling 3-month beta.",
        "parameters": {
            "type": "object",
            "properties": {
                "range": {"type": "string", "enum": ["6M", "YTD", "1Y", "2Y", "5Y"], "description": "Window (default 1Y; never before the purchase date)"},
                "account": {"type": "string", "description": "'All' or an account name like 'Non-Reg'"},
            },
        },
    },
]


def _trim(obj: Any, max_chars: int = 4500) -> str:
    txt = json.dumps(obj, default=str)
    return txt if len(txt) <= max_chars else txt[:max_chars] + "...(truncated)"


def _ticker_news(sym: str) -> dict:
    """Headlines for a symbol: Yahoo's feed for the ticker (what the quote page's news list shows) plus a Google News
    search for the company, so a big move on the day is covered even when Yahoo's feed is behind. Newest first."""
    from zoneinfo import ZoneInfo
    import server as srv  # already loaded by uvicorn; imported here to avoid a circular import at startup
    et = ZoneInfo("America/New_York")
    items = list(srv.symbol_news(sym).get("items") or [])
    if not sym.startswith("M:"):
        ysym = srv.resolve(sym)
        try:
            info = srv.cached(f"info:{ysym}", 600, lambda: srv.yf.Ticker(ysym).info) if ysym != "CA10Y" else {}
            name = (info.get("shortName") or info.get("longName") or "").split(",")[0].strip()
            if name:
                items += srv.cached(f"chat-news:{ysym}", 600, lambda: srv._parse_feed(f'"{name}" stock', "", limit=15))
        except Exception:
            pass

    def when(i):
        try:
            t = dt.datetime.fromisoformat(str(i.get("published")).replace("Z", "+00:00"))
            return t if t.tzinfo else t.replace(tzinfo=dt.timezone.utc)
        except ValueError:
            return None

    now, oldest, seen, out = dt.datetime.now(dt.timezone.utc), dt.datetime.min.replace(tzinfo=dt.timezone.utc), set(), []
    for i in sorted(items, key=lambda i: when(i) or oldest, reverse=True):
        key = re.sub(r"\W+", " ", (i.get("title") or "").lower()).strip()
        t = when(i)
        if not key or key in seen or (t and now - t > dt.timedelta(days=3)):
            continue
        seen.add(key)
        row = {"title": i["title"], "source": i.get("source") or "",
               "published": t.astimezone(et).strftime("%a %b %d, %I:%M %p ET") if t else None}
        if i.get("summary"):
            row["summary"] = i["summary"][:280]
        out.append(row)
        if len(out) >= 15:
            break
    return {"symbol": sym, "now": now.astimezone(et).strftime("%a %b %d %Y, %I:%M %p ET"), "headlines": out,
            "note": None if out else "No headlines in the last 3 days."}


def _search_news(query: str, days: Any = None, since: Any = None, until: Any = None) -> dict:
    """Google News for any topic (the News page's search): up to 20 headlines, newest first, repeats dropped.
    since/until (ISO date-times, New York time unless they carry an offset) keep only headlines published in that
    window: Google News ignores time operators, so the search covers whole days and the window is applied here."""
    from zoneinfo import ZoneInfo
    from newsfeed import _gn
    et = ZoneInfo("America/New_York")
    now = dt.datetime.now(et)

    def at(v):
        if not v:
            return None
        try:
            t = dt.datetime.fromisoformat(str(v).strip().replace("Z", "+00:00"))
        except ValueError:
            return None
        return t if t.tzinfo else t.replace(tzinfo=et)

    start, end = at(since), at(until)
    try:
        days = max(1, min(7, int(days or 2)))
    except (TypeError, ValueError):
        days = 2
    if start:  # enough whole days to reach back to the start of the window: count calendar days (New York), not
        # elapsed 24-hour blocks, which gave 1 day for "since yesterday 16:00" asked before 4 p.m.
        days = max(1, min(7, (now.date() - start.astimezone(et).date()).days + 1))
    seen, out = set(), []
    for i in sorted(_gn(query, days=days, limit=100 if start or end else 40),
                    key=lambda i: i.get("published") or "", reverse=True):
        key = re.sub(r"\W+", " ", (i.get("title") or "").lower()).strip()
        t = dt.datetime.fromisoformat(i["published"]) if i.get("published") else None
        if not key or key in seen or ((start or end) and not t) or (start and t < start) or (end and t > end):
            continue
        seen.add(key)
        out.append({"title": i["title"], "source": i.get("source") or "",
                    "published": t.astimezone(et).strftime("%a %b %d, %I:%M %p ET") if t else None})
        if len(out) >= (30 if start or end else 20):
            break
    span = (f"between {start:%a %b %d %I:%M %p} and {(end or now):%a %b %d %I:%M %p} ET" if start
            else f"before {end:%a %b %d %I:%M %p} ET in the last {days} days" if end else f"in the last {days} days")
    return {"query": query, "window": span, "now": now.strftime("%a %b %d %Y, %I:%M %p ET"),
            "headlines": out, "note": None if out else f"No headlines for this search {span}."}


def _run_tool(name: str, args: dict[str, Any], ctx: dict | None) -> tuple[str, dict | None]:
    """Execute a dashboard data or UI action tool. Returns (json_result_str, optional_ui_action)."""
    args = args or {}
    try:
        if name == "get_macro_liquidity":
            out: dict[str, Any] = {}
            try:
                from crossasset import get_liquidity
                liq = get_liquidity()
                if isinstance(liq, dict):
                    out["plumbing"] = liq.get("plumbing")
                    pts = liq.get("series") or []
                    if pts:
                        out["netLiquidityLatest"] = pts[-1]
                        out["netLiquidity4wAgo"] = pts[-5] if len(pts) >= 5 else pts[0]
            except Exception as e:
                out["liquidityError"] = _safe_err(e)
            try:
                from macro import curves, fedpath, macro as macro_all
                cv = curves()
                if isinstance(cv, dict):
                    out["curves"] = {
                        k: {
                            "latest": v.get("latest") if isinstance(v, dict) else v,
                            "regime": v.get("regime") if isinstance(v, dict) else None,
                        }
                        for k, v in list(cv.items())[:4]
                    }
                fp = fedpath()
                if isinstance(fp, dict):
                    out["fedpath"] = {k: fp.get(k) for k in ("us", "ca", "asOf") if k in fp}
                m = macro_all()
                if isinstance(m, dict) and m.get("sections"):
                    summary = {}
                    for sec_name, rows in m["sections"].items():
                        summary[sec_name] = [
                            {"label": r.get("label"), "val": r.get("val"), "unit": r.get("unit"), "chg": r.get("chg")}
                            for r in (rows or [])[:6]
                        ]
                    out["macroSections"] = summary
            except Exception as e:
                out["macroError"] = _safe_err(e)
            return _trim(out, 5500), None

        if name == "get_cftc_cot":
            from crossasset import get_cot
            sym = (args.get("symbol") or "").strip()
            d = get_cot(symbol=sym)
            if isinstance(d, dict) and d.get("contracts"):
                d = {
                    "asOf": d.get("asOf"),
                    "contracts": [
                        {
                            "name": c.get("name"),
                            "group": c.get("group"),
                            "net": c.get("net"),
                            "chg1w": c.get("chg1w"),
                            "percentile3y": c.get("percentile3y"),
                            "signal": c.get("signal"),
                        }
                        for c in d["contracts"]
                    ],
                }
            return _trim(d, 4500), None

        if name == "get_ticker_snapshot":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from instruments import info as instr_info, analysis as instr_analysis
            out = {"symbol": sym}
            try:
                inf = instr_info(sym)
                if isinstance(inf, dict):
                    keep = (
                        "name", "sector", "industry", "currency", "price", "changePct", "marketCap",
                        "enterpriseValue", "pe", "forwardPe", "evEbitda", "priceToBook", "dividendYield",
                        "beta", "high52", "low52", "revenue", "revenueGrowth", "ebitdaMargins", "profitMargins",
                        "freeCashflow", "totalDebt", "totalCash",
                    )
                    out["info"] = {k: inf[k] for k in keep if k in inf and inf[k] is not None}
            except Exception as e:
                out["infoError"] = _safe_err(e)
            try:
                an = instr_analysis(sym)
                if isinstance(an, dict):
                    out["targets"] = an.get("targets")
                    out["rating"] = an.get("rating")
                    out["recentUpgrades"] = (an.get("upgrades") or [])[:6]
            except Exception as e:
                out["analysisError"] = _safe_err(e)
            return _trim(out, 4500), None

        if name == "get_ticker_news":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            return _trim(_ticker_news(sym), 6000), None

        if name == "search_news":
            query = (args.get("query") or "").strip()[:200]
            if not query:
                return json.dumps({"error": "No search words provided"}), None
            return _trim(_search_news(query, args.get("days"), args.get("since"), args.get("until")), 6000), None

        if name == "get_sec_and_insiders":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from sec_filings import sec_overview
            d = sec_overview(sym)
            if isinstance(d, dict):
                d = {
                    "symbol": sym,
                    "company": d.get("company"),
                    "earnings": d.get("earnings"),
                    "keyFilings": [
                        {"form": f.get("form"), "filed": f.get("filed"), "period": f.get("period"), "title": f.get("title")}
                        for f in (d.get("keyFilings") or [])[:5]
                    ],
                    "insiders": {
                        "summary": (d.get("insiders") or {}).get("summary"),
                        "recent": ((d.get("insiders") or {}).get("transactions") or [])[:8],
                    },
                }
            return _trim(d, 4500), None

        if name == "read_filing":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from filing_changes import answer_context
            d = answer_context(sym, args.get("form") or "10-K", args.get("question") or "")
            if not d["paragraphs"]:
                d["note"] = "No paragraph in the filing's Risk Factors or MD&A matches the question's words."
            while len(d["paragraphs"]) > 1 and len(json.dumps(d)) > 9000:
                d["paragraphs"].pop()  # whole paragraphs, best matches first, rather than a cut-off one
            return _trim(d, 9000), None

        if name == "get_peer_comps":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            peers = (args.get("peers") or "").strip()
            from dcf import comps as dcf_comps
            d = dcf_comps(symbol=sym, peers=peers)
            return _trim(d, 4800), None

        if name == "get_portfolio":
            from portfolio_ext import portfolio_attribution, list_alerts
            out = {}
            try:
                out["attribution"] = portfolio_attribution()
            except Exception as e:
                out["attributionError"] = _safe_err(e)
            try:
                out["alerts"] = list_alerts()
            except Exception as e:
                out["alertsError"] = _safe_err(e)
            return _trim(out, 5000), None

        if name == "get_cross_asset":
            sec = (args.get("section") or "correlations").lower()
            from crossasset import get_correlations, get_sovereign, get_reer, get_crypto_pulse
            fn = {
                "correlations": get_correlations,
                "sovereign": get_sovereign,
                "reer": get_reer,
                "crypto": get_crypto_pulse,
            }.get(sec, get_correlations)
            return _trim(fn(), 4800), None

        if name == "update_chart":
            action = {"type": "update_chart", **args}
            return json.dumps({"ok": True, "applied": args}), action

        if name == "update_comps_peers":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            action = {"type": "update_comps_peers", "symbol": sym, **args}
            return json.dumps({"ok": True, "symbol": sym, "mode": args.get("mode"), "peers": args.get("peers")}), action

        if name == "navigate_to":
            action = {"type": "navigate_to", **args}
            return json.dumps({"ok": True, "navigating": args}), action

        if name == "create_price_alert":
            from portfolio_ext import AlertCreate, create_alert
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            kind = args.get("kind") or "price_below"
            thresh = float(args.get("threshold"))
            note = str(args.get("note") or "")[:120]
            created = create_alert(AlertCreate(symbol=sym, kind=kind, threshold=thresh, note=note))
            return json.dumps({"ok": True, "alert": created}, default=str), {"type": "refresh_alerts", "alert": created}

        if name == "get_polymarket_odds":
            from polymarket import get_macro_odds, search_odds
            q = (args.get("query") or "").strip()
            if q:
                return _trim(search_odds(q), 4800), None
            cat = (args.get("category") or "all").lower()
            d = get_macro_odds()
            if cat != "all":
                d = {**d, "categories": [c for c in d.get("categories", []) if c.get("id") == cat]}
            return _trim(d, 4800), None

        if name == "run_screener":
            from screener import Filter, Screen, run as scr_run
            asset = args.get("asset") or "stocks"
            market = args.get("market") or "us"
            if asset == "ust":
                market = "us"
            flist = [Filter(f=x["f"], min=x.get("min"), max=x.get("max")) for x in (args.get("filters") or []) if x.get("f")]
            default_sort = "yield" if asset == "ust" else ("netAssets" if asset in ("etfs", "bondetfs") else "marketCap")
            scr = Screen(
                asset=asset,
                market=market,
                sectors=args.get("sectors") or [],
                q=args.get("q") or "",
                filters=flist,
                sort=args.get("sort") or default_sort,
                asc=bool(args.get("asc", False)),
                size=15,
            )
            res = scr_run(scr)
            slim = {
                "asset": asset,
                "market": market,
                "total": res.get("total"),
                "universe": res.get("universe"),
                "currency": res.get("currency"),
                "top": [
                    {"symbol": r.get("s"), "name": r.get("n"), "sector": r.get("sec"), **{k: v for k, v in (r.get("v") or {}).items() if v is not None}}
                    for r in (res.get("rows") or [])[:12]
                ],
            }
            open_ui = args.get("open_in_ui", True)
            action = {"type": "run_screener", "asset": asset, "market": market, "sectors": scr.sectors, "q": scr.q, "filters": args.get("filters") or [], "sort": scr.sort, "asc": scr.asc} if open_ui else None
            return _trim(slim, 4800), action

        if name == "update_dcf":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from dcf import financials as dcf_fin
            fin = dcf_fin(sym)
            summary = {
                "symbol": sym,
                "equity": fin.get("equity"),
                "price": fin.get("price"),
                "currency": fin.get("currency"),
                "beta": fin.get("beta"),
                "evEbitda": fin.get("evEbitda"),
                "rf": fin.get("rf"),
                "years": (fin.get("base") or {}).get("years"),
                "revenue": ((fin.get("base") or {}).get("lines") or {}).get("rev"),
                "ebit": ((fin.get("base") or {}).get("lines") or {}).get("ebit"),
            }
            action = {"type": "update_dcf", **args, "symbol": sym}
            return _trim({"ok": True, "applied": args, "base": summary}, 4500), action

        if name == "get_stock_analysis":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from instruments import analysis as instr_analysis, seasonality as instr_season
            out = {"symbol": sym, "analysis": instr_analysis(sym)}
            if args.get("include_seasonality"):
                try:
                    s = instr_season(sym)
                    out["seasonality"] = {"avg": s.get("avg"), "upPct": s.get("upPct"), "yearsCount": len(s.get("years") or [])}
                except Exception:
                    pass
            return _trim(out, 4800), None

        if name == "update_curve_analyzer":
            from macro import curvepanel
            want_curves = args.get("curves") or ["US", "CA"]
            snap = {}
            for c in want_curves[:4]:
                try:
                    p = curvepanel(c)
                    tenors = p.get("tenors") or []
                    rows = p.get("rows") or []
                    latest = rows[-1] if rows else None
                    m1 = rows[-22] if len(rows) > 22 else None
                    if latest:
                        snap[c] = {
                            "date": latest[0],
                            "yields": {t["label"]: latest[i + 1] for i, t in enumerate(tenors) if i + 1 < len(latest)},
                            "chg1M_bp": {
                                t["label"]: round((latest[i + 1] - m1[i + 1]) * 100, 1)
                                for i, t in enumerate(tenors)
                                if m1 and latest[i + 1] is not None and m1[i + 1] is not None
                            } if m1 else {},
                        }
                except Exception as e:
                    snap[c] = {"error": _safe_err(e)}
            open_ui = args.get("open_in_ui", True)
            action = {"type": "update_curve_analyzer", **args} if open_ui else None
            return _trim({"curves": snap, "uiUpdated": bool(action)}, 4800), action

        if name == "get_options_lab":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "SPY").strip().upper()
            from options import earnings_moves as opt_em, surface as opt_surf, vol as opt_vol
            surf = opt_surf(sym)
            v = opt_vol(sym)
            em = opt_em(sym)
            out = {
                "symbol": sym,
                "spot": surf.get("spot"),
                "term": (surf.get("term") or [])[:6],
                "vol": {k: v.get(k) for k in ("realized", "implied", "iv30", "rv30") if k in v},
                "earningsMoves": {
                    "impliedMovePct": em.get("impliedMovePct"),
                    "avgAbsMovePct": em.get("avgAbsMovePct"),
                    "medianAbsMovePct": em.get("medianAbsMovePct"),
                    "quarters": (em.get("quarters") or [])[:4],
                },
            }
            action = {"type": "open_options_lab", "symbol": sym, "view": args.get("view")} if args.get("open_in_ui") else None
            return _trim(out, 4800), action

        if name == "get_wealthsimple_history":
            from wealthsimple_sync import compute_ws_history
            rng = args.get("range") or "1Y"
            acct = args.get("account") or "All"
            d = compute_ws_history(rng=rng, account=acct, mode="twr")
            return _trim({"range": rng, "account": acct, "stats": d.get("stats"), "note": d.get("note")}, 4500), None

        if name == "get_earnings_hub":
            from earnings_hub import earnings_hub as eh_hub
            d = eh_hub()
            who = args.get("who") or "all"
            days = max(1, min(int(args.get("days") or 21), 42))

            def keep(r):
                return who != "yours" or r.get("held") or r.get("mine")
            up = []
            for r in d.get("upcoming") or []:
                if not keep(r) or (r.get("daysTo") is not None and r["daysTo"] > days):
                    continue
                st = r.get("stats") or {}
                up.append({k: r.get(k) for k in ("symbol", "name", "date", "when", "daysTo", "held", "mine", "epsEst", "estimated")}
                          | {"impliedMovePct": (r.get("implied") or {}).get("pct"), "vsUsualMove": (r.get("implied") or {}).get("vsUsual"),
                             "beats": f"{st.get('beats')}/{st.get('rated')}" if st.get("rated") else None,
                             "avgAbsMovePct": st.get("avgAbsMove"), "upRatePct": st.get("upRate"),
                             "lastReactionsPct": [h.get("move") for h in (r.get("history") or [])[:4]]})
            recent = [{k: r.get(k) for k in ("symbol", "name", "date", "when", "eps", "est", "beat", "reaction", "held", "mine")}
                      for r in (d.get("recent") or []) if keep(r)][:15]
            action = {"type": "navigate_to", "page": "earnings"} if args.get("open_in_ui") else None
            return _trim({"asOf": d.get("asOf"), "upcoming": up[:25], "justReported": recent,
                          "note": "impliedMovePct is the options market's expected move for the report alone; vsUsualMove = implied ÷ average past move"}, 5500), action

        if name == "get_valuation_history":
            sym = (args.get("symbol") or (ctx or {}).get("symbol") or "").strip().upper()
            if not sym:
                return json.dumps({"error": "No symbol provided"}), None
            from valhist import build as vh_build
            d = vh_build(sym)
            if not d.get("available"):
                return json.dumps({"symbol": sym, "available": False, "reason": d.get("reason")}), None
            out = {"symbol": sym, "name": d.get("name"), "source": d.get("source"), "price": d.get("price"),
                   "currency": d.get("currency"), "latestPeriod": d.get("lastPeriod"), "multiples": {}}
            for k, m in d["multiples"].items():
                out["multiples"][m["label"]] = {w: {f: st.get(f) for f in ("current", "mean", "median", "lo", "hi", "min", "max", "pct", "z", "from", "impliedAtMean")}
                                                for w, st in m["stats"].items() if st}
            out["readingGuide"] = "pct = share of weeks the multiple was below today's; z = standard deviations from the average; for FCF yield, higher means cheaper"
            action = {"type": "navigate_to", "symbol": sym, "tab": "dcf"} if args.get("open_in_ui") else None
            return _trim(out, 5000), action

        if name == "get_portfolio_risk":
            from pfrisk import portfolio_risk as pf_risk
            d = pf_risk(args.get("range") or "1Y", args.get("account") or "All")
            syms, mat = d["corr"]["symbols"], d["corr"]["matrix"]
            pairs = sorted(((mat[i][j], syms[i], syms[j]) for i in range(len(syms)) for j in range(i + 1, len(syms))
                            if mat[i][j] is not None), reverse=True)
            beta = d["rollingBeta"]["points"]
            return _trim({"window": {"days": d["days"], "from": d["from"], "sincePurchase": d["since"]}, "riskFree": d["rf"],
                          "portfolio": d["portfolio"], "capture": d["capture"], "riskContribution": d["contrib"],
                          "mostCorrelated": pairs[:4], "leastCorrelated": pairs[-4:][::-1],
                          "rollingBetaSPX": {"now": beta[-1]["c"] if beta else None,
                                             "min": min((p["c"] for p in beta), default=None), "max": max((p["c"] for p in beta), default=None)},
                          "note": d["note"]}, 5500), None

        return json.dumps({"error": f"Unknown tool: {name}"}), None
    except Exception as exc:
        return json.dumps({"error": f"{name} failed: {_safe_err(exc)}"}), None


# =====================================================================
# Routes & Streaming Loops
# =====================================================================

@router.get("/status")
def chat_status():
    has_gem = bool(_key("GEMINI_API_KEY"))
    has_ant = bool(_key("ANTHROPIC_API_KEY"))
    default = "gemini" if has_gem else ("claude" if has_ant else None)
    return {
        "gemini": has_gem,
        "claude": has_ant,
        "defaultProvider": default,
        "models": {
            "gemini": [{"id": m, "label": l} for m, l in GEMINI_MODELS],
            "claude": [{"id": m, "label": l} for m, l in CLAUDE_MODELS],
        },
    }


class ChatMessage(BaseModel):
    role: str  # "user" | "assistant"
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(default_factory=list)
    provider: str = "gemini"
    model: str = "gemini-4-hydrogen"
    context: dict | None = None


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _call_args(a) -> dict:
    """A function call's arguments as a dict, whether they came as a dict or as (streamed) JSON text."""
    if isinstance(a, dict):
        return a
    if isinstance(a, str) and a.strip():
        try:
            v = json.loads(a)
            return v if isinstance(v, dict) else {}
        except ValueError:
            return {}
    return {}


def _stream_gemini_once(
    api_key: str,
    model: str,
    steps: list[dict],
    sys_prompt: str,
    tools: list[dict],
    previous_interaction_id: str | None = None,
    force_text: bool = False,
) -> Iterator[tuple[str, Any]]:
    """Stream one Gemini Interactions turn over REST SSE.

    Yields:
      ("interaction_id", id_str)
      ("delta", text_str)
      ("error", err_str)
      ("tool_calls", [list of raw function_call step dicts])
    """
    url = "https://generativelanguage.googleapis.com/v1/interactions?alt=sse"
    gen_cfg: dict[str, Any] = {"max_output_tokens": 4096}
    if force_text:
        gen_cfg["tool_choice"] = "none"
    body: dict[str, Any] = {
        "model": model,
        "input": steps,
        "system_instruction": sys_prompt,
        "generation_config": gen_cfg,
        "store": True,
        "stream": True,
    }
    if tools:
        body["tools"] = tools
    if previous_interaction_id:
        body["previous_interaction_id"] = previous_interaction_id
    pending_calls: dict[int, dict[str, Any]] = {}
    completed_calls: list[dict[str, Any]] = []
    seen_id = False
    emitted_text = False

    try:
        for attempt in range(2):
            with requests.post(
                url,
                headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                json=body,
                stream=True,
                timeout=(15, 180),
            ) as r:
                r.encoding = "utf-8"
                if r.status_code == 503 and attempt == 0:
                    time.sleep(1.4)
                    if body.get("model") == "gemini-4-hydrogen" and not previous_interaction_id:
                        body["model"] = "gemini-3.8-flash"
                        yield ("fallback", "gemini-3.8-flash")
                    continue
                if not r.ok:
                    yield ("error", f"Gemini API {r.status_code}: {r.text[:320]}")
                    return
                for raw in r.iter_lines(decode_unicode=True):
                    if not raw or not raw.startswith("data:"):
                        continue
                    chunk = raw[5:].strip()
                    if not chunk or chunk == "[DONE]":
                        continue
                    try:
                        ev = json.loads(chunk)
                    except ValueError:
                        continue

                    et = ev.get("event_type") or ""
                    idx = ev.get("index", 0)
                    inter = ev.get("interaction")
                    if not seen_id and isinstance(inter, dict) and inter.get("id"):
                        seen_id = True
                        yield ("interaction_id", inter["id"])

                    if et == "step.start":
                        st = ev.get("step") or {}
                        if st.get("type") == "function_call":
                            pending_calls[idx] = {
                                "type": "function_call",
                                "id": st.get("id") or f"call_{idx}",
                                "name": st.get("name") or "",
                                "arguments": st.get("arguments") if isinstance(st.get("arguments"), dict) else {},
                                "_args_buf": "",
                            }
                            if st.get("signature"):
                                pending_calls[idx]["signature"] = st["signature"]

                    elif et == "step.delta":
                        d = ev.get("delta") or {}
                        dt = d.get("type")
                        if dt == "text" and d.get("text"):
                            emitted_text = True
                            yield ("delta", d["text"])
                        elif dt == "function_call":
                            fc = pending_calls.setdefault(
                                idx,
                                {
                                    "type": "function_call",
                                    "id": d.get("id") or f"call_{idx}",
                                    "name": d.get("name") or "",
                                    "arguments": {},
                                    "_args_buf": "",
                                },
                            )
                            if d.get("id"):
                                fc["id"] = d["id"]
                            if d.get("name"):
                                fc["name"] = d["name"]
                            if d.get("signature"):
                                fc["signature"] = d["signature"]
                            if isinstance(d.get("arguments"), dict):
                                fc["arguments"].update(d["arguments"])
                            if isinstance(d.get("arguments_delta"), str):
                                fc["_args_buf"] += d["arguments_delta"]
                        elif dt == "arguments_delta" or isinstance(d.get("arguments"), str):
                            # the Interactions API streams a call's arguments as JSON text after step.start:
                            # {"type": "arguments_delta", "arguments": "{\"symbol\":\"MSFT\"}"}
                            fc = pending_calls.get(idx)
                            if fc is not None:
                                a = d.get("arguments")
                                if isinstance(a, str):
                                    fc["_args_buf"] += a
                                elif isinstance(a, dict):
                                    fc["arguments"].update(a)

                    elif et == "content.delta":
                        d = ev.get("delta") or {}
                        if d.get("text"):
                            emitted_text = True
                            yield ("delta", d["text"])

                    elif et == "step.end":
                        st = ev.get("step") or {}
                        if st.get("type") == "function_call":
                            # keep arguments streamed as deltas when the closing step doesn't repeat them
                            pend = pending_calls.pop(idx, None) or {}
                            args = (_call_args(st.get("arguments")) or _call_args(pend.get("arguments"))
                                    or _call_args(pend.get("_args_buf")))
                            completed_calls.append({**{k: v for k, v in pend.items() if k != "_args_buf"}, **st, "arguments": args})
                        elif st.get("type") == "model_output" and not emitted_text:
                            for c in st.get("content") or []:
                                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                                    emitted_text = True
                                    yield ("delta", c["text"])

                    elif et == "error":
                        err = ev.get("error") or {}
                        yield ("error", err.get("message") or str(err) or "Stream interrupted by Gemini")
                        return

                    elif et in ("interaction.complete", "interaction.completed"):
                        inter = ev.get("interaction") or {}
                        if inter.get("status") == "failed":
                            err = inter.get("error") or {}
                            yield ("error", err.get("message") or "Gemini interaction failed mid-stream")
                            return
                        if not completed_calls and not pending_calls:
                            for st in inter.get("steps") or []:
                                if isinstance(st, dict) and st.get("type") == "function_call":
                                    completed_calls.append({**st, "arguments": _call_args(st.get("arguments"))})
                        if not emitted_text and not completed_calls and not pending_calls:
                            # Fallback: extract text from final interaction steps/output_text if not streamed via step.delta
                            for st in inter.get("steps") or []:
                                if isinstance(st, dict) and st.get("type") == "model_output":
                                    for c in st.get("content") or []:
                                        if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                                            emitted_text = True
                                            yield ("delta", c["text"])
                            if not emitted_text and inter.get("output_text"):
                                emitted_text = True
                                yield ("delta", str(inter["output_text"]))
                            if not emitted_text and inter.get("status") not in (None, "completed"):
                                yield ("error", f"Model stopped early (status: {inter.get('status')})")
                break

        # Finalize any streamed pending calls that didn't emit step.end
        for fc in pending_calls.values():
            buf = fc.pop("_args_buf", "").strip()
            if buf and not fc["arguments"]:
                fc["arguments"] = _call_args(buf)
            if fc.get("name"):
                completed_calls.append(fc)

        if completed_calls:
            yield ("tool_calls", completed_calls)
    except Exception as exc:
        yield ("error", f"Gemini request failed: {_safe_err(exc)}")


def _stream_gemini(
    api_key: str,
    model: str,
    messages: list[ChatMessage],
    sys_prompt: str,
    ctx: dict | None,
) -> Iterator[str]:
    next_input: list[dict[str, Any]] = [
        {
            "type": "model_output" if m.role == "assistant" else "user_input",
            "content": [{"type": "text", "text": m.content}],
        }
        for m in messages[-16:]
    ]
    prev_id: str | None = None

    active_model = model
    for _round in range(4):
        tool_calls: list[dict[str, Any]] = []
        had_error = False
        round_id: str | None = None
        # Keep tools declared consistently across chained interactions; force text on the final round
        for kind, payload in _stream_gemini_once(
            api_key, active_model, next_input, sys_prompt, GEMINI_TOOLS, prev_id, force_text=(_round >= 3)
        ):
            if kind == "fallback":
                active_model = payload
                yield _sse({"tool": "fallback", "label": f"Switched to {payload} (Hydrogen busy)", "status": "done"})
            elif kind == "interaction_id":
                round_id = payload
            elif kind == "delta":
                yield _sse({"delta": payload})
            elif kind == "error":
                yield _sse({"error": payload})
                had_error = True
                break
            elif kind == "tool_calls":
                tool_calls = payload

        if had_error:
            return
        if not tool_calls:
            yield _sse({"done": True})
            return

        # Execute every tool call in this round, stream status + UI actions, then chain via previous_interaction_id
        result_steps: list[dict[str, Any]] = []
        for fc in tool_calls:
            tname = fc.get("name") or ""
            cid = fc.get("id") or f"call_{_round}"
            targs = _call_args(fc.get("arguments"))
            sym_tag = str(targs.get("symbol") or targs.get("section") or "").strip().upper()
            base_label = TOOL_LABELS.get(tname, tname)
            label = f"{base_label} ({sym_tag})" if sym_tag else base_label
            yield _sse({"tool": tname, "label": label, "status": "running"})

            result_str, ui_action = _run_tool(tname, targs, ctx)
            if ui_action:
                yield _sse({"action": ui_action})
            yield _sse({"tool": tname, "label": label, "status": "done"})

            result_steps.append(
                {
                    "type": "function_result",
                    "name": tname,
                    "call_id": cid,
                    "result": [{"type": "text", "text": result_str}],
                }
            )

        if round_id:
            prev_id = round_id
            next_input = result_steps
        else:
            # Fallback if server didn't return an interaction id
            for fc in tool_calls:
                next_input.append(fc)
            next_input.extend(result_steps)

    yield _sse({"done": True})


def _stream_claude(api_key: str, model: str, messages: list[ChatMessage], sys_prompt: str) -> Iterator[str]:
    turns = [{"role": "assistant" if m.role == "assistant" else "user", "content": m.content} for m in messages[-16:]]
    try:
        with requests.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json={
                "model": model,
                "max_tokens": 1800,
                "system": sys_prompt,
                "messages": turns,
                "stream": True,
            },
            stream=True,
            timeout=90,
        ) as r:
            r.encoding = "utf-8"
            if not r.ok:
                yield _sse({"error": f"Claude API {r.status_code}: {r.text[:300]}"})
                return
            for raw in r.iter_lines(decode_unicode=True):
                if not raw or not raw.startswith("data:"):
                    continue
                chunk = raw[5:].strip()
                try:
                    ev = json.loads(chunk)
                except ValueError:
                    continue
                if ev.get("type") == "content_block_delta":
                    txt = (ev.get("delta") or {}).get("text")
                    if txt:
                        yield _sse({"delta": txt})
        yield _sse({"done": True})
    except Exception as exc:
        yield _sse({"error": f"Claude request failed: {_safe_err(exc)}"})


@router.post("/send")
def chat_send(req: ChatRequest):
    if not req.messages:
        raise HTTPException(400, "No messages provided")
    provider = req.provider.lower()
    if provider == "gemini":
        api_key = _key("GEMINI_API_KEY")
        if not api_key:
            raise HTTPException(400, "GEMINI_API_KEY is not set in .env")
        valid = {m for m, _ in GEMINI_MODELS}
        model = req.model if req.model in valid else "gemini-4-hydrogen"
    elif provider == "claude":
        api_key = _key("ANTHROPIC_API_KEY")
        if not api_key:
            raise HTTPException(400, "ANTHROPIC_API_KEY is not set in .env")
        valid = {m for m, _ in CLAUDE_MODELS}
        model = req.model if req.model in valid else "claude-sonnet-4-5"
    else:
        raise HTTPException(400, "Unknown provider")

    ctx_block = _build_context(req.context)
    from zoneinfo import ZoneInfo
    # the time, so "overnight", "since yesterday's close" or "this morning" can become a since/until window
    now_et = dt.datetime.now(ZoneInfo("America/New_York"))
    sys_prompt = (SYSTEM_BASE + f"\n\nThe time now is {now_et:%A %B %d %Y, %I:%M %p} in New York "
                  f"({now_et:%Y-%m-%dT%H:%M}). US stocks trade 9:30 a.m. to 4 p.m. New York time; 'overnight' means "
                  "since the previous trading day's 4 p.m. close."
                  + (f"\n\n--- LIVE DASHBOARD CONTEXT ---\n{ctx_block}" if ctx_block else ""))

    gen = (
        _stream_gemini(api_key, model, req.messages, sys_prompt, req.context)
        if provider == "gemini"
        else _stream_claude(api_key, model, req.messages, sys_prompt)
    )
    return StreamingResponse(gen, media_type="text/event-stream; charset=utf-8", headers={"Cache-Control": "no-cache"})


# =====================================================================
# Daily Morning Market Brief + Free-Tier Voice Briefing (Gemini 3.8 TTS)
# =====================================================================

TTS_VOICES = ["Kore", "Charon", "Aoede", "Fenrir", "Puck"]
TTS_CACHE_DIR = CACHE_DIR / "tts"


def _today_str() -> str:
    try:
        from zoneinfo import ZoneInfo
        return dt.datetime.now(ZoneInfo("America/Toronto")).strftime("%Y-%m-%d")
    except Exception:
        return dt.date.today().isoformat()


def _gather_brief_snapshot() -> dict[str, Any]:
    from concurrent.futures import ThreadPoolExecutor

    snap: dict[str, Any] = {"date": _today_str()}

    # Fast disk-cache reads first (0ms)
    bn = _read_disk_cache("bignews")
    if isinstance(bn, dict) and bn.get("items"):
        snap["bigNews"] = [
            {"title": it.get("title"), "source": it.get("source"), "outlets": it.get("outlets")}
            for it in bn["items"][:6]
        ]
    fc = _read_disk_cache("feed_cache")
    if isinstance(fc, list):
        snap["recentReleases"] = [
            {k: r.get(k) for k in ("date", "country", "name", "actual", "forecast", "prev") if r.get(k) is not None}
            for r in fc[:8]
            if isinstance(r, dict)
        ]

    def _get_liq():
        liq = _read_disk_cache("cross-liq")
        if not isinstance(liq, dict):
            from crossasset import get_liquidity
            liq = get_liquidity()
        if isinstance(liq, dict):
            pts = liq.get("series") or []
            return {
                "plumbing": liq.get("plumbing"),
                "netLiquidityLatest": pts[-1] if pts else None,
                "netLiquidity4wAgo": pts[-5] if len(pts) >= 5 else (pts[0] if pts else None),
            }
        return None

    def _get_cot():
        cot = _read_disk_cache("cross-cot")
        if not isinstance(cot, dict):
            from crossasset import get_cot
            cot = get_cot()
        if isinstance(cot, dict) and cot.get("contracts"):
            return [
                {"name": c.get("name"), "signal": c.get("signal"), "pct3y": c.get("percentile3y")}
                for c in cot["contracts"]
                if c.get("signal") and c.get("signal") != "Neutral"
            ][:8]
        return None

    def _get_rates():
        from macro import curves, fedpath
        out = {}
        try:
            cv = curves()
            if isinstance(cv, dict):
                out["curves"] = {k: v.get("latest") if isinstance(v, dict) else v for k, v in list(cv.items())[:3]}
        except Exception:
            pass
        try:
            fp = fedpath()
            if isinstance(fp, dict):
                out["fedpath"] = {k: fp.get(k) for k in ("us", "ca") if k in fp}
        except Exception:
            pass
        return out or None

    def _fetch_quote(sym: str):
        from portfolio_ext import _quick_quote
        q = _quick_quote(sym)
        if "price" in q:
            chg = ((q["price"] / q["prev"]) - 1) * 100 if q.get("prev") else None
            return {"price": round(q["price"], 2), "chgPct": round(chg, 2) if chg is not None else None}
        return None

    def _fetch_rss(query: str):
        import xml.etree.ElementTree as ET
        r = requests.get(
            "https://www.bing.com/news/search",
            params={"q": query, "format": "rss"},
            headers={"User-Agent": "Mozilla/5.0"},
            timeout=4,
        )
        if not r.ok:
            return []
        root = ET.fromstring(r.text)
        items = []
        for it in root.findall(".//item")[:5]:
            t = (it.findtext("title") or "").strip()
            pub = (it.findtext("pubDate") or "").strip()
            if t:
                items.append({"title": t, "pub": pub})
        return items

    syms = {
        "TSX": "^GSPTSE", "SP500": "^GSPC", "NASDAQ": "^IXIC", "VIX": "^VIX",
        "EUROSTOXX50": "^STOXX50E", "DAX": "^GDAXI", "FTSE100": "^FTSE",
        "EURUSD": "EURUSD=X", "USDCAD": "USDCAD=X", "WTI": "CL=F", "BRENT": "BZ=F", "GOLD": "GC=F",
    }
    indices: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=12) as ex:
        f_liq = ex.submit(_get_liq)
        f_rates = ex.submit(_get_rates)
        f_iran = ex.submit(_fetch_rss, "Iran geopolitics oil markets")
        f_eur = ex.submit(_fetch_rss, "Europe economy ECB markets")
        f_q = {lbl: ex.submit(_fetch_quote, sym) for lbl, sym in syms.items()}

        for name, fut in [("liq", f_liq), ("rates", f_rates), ("iranNews", f_iran), ("europeNews", f_eur)]:
            try:
                val = fut.result(timeout=6)
                if val:
                    snap[name] = val
            except Exception:
                pass
        for lbl, fut in f_q.items():
            try:
                val = fut.result(timeout=5)
                if val:
                    indices[lbl] = val
            except Exception:
                pass
    if indices:
        snap["indices"] = indices
    return snap


BRIEF_SCHEMA = {
    "type": "object",
    "properties": {
        "headline": {"type": "string"},
        "regime": {"type": "string"},
        "bullets": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "tag": {"type": "string"},
                    "text": {"type": "string"},
                },
                "required": ["tag", "text"],
            },
        },
        "script": {"type": "string"},
    },
    "required": ["headline", "regime", "bullets", "script"],
}


def _extract_json_obj(txt: str) -> dict[str, Any] | None:
    s = (txt or "").strip()
    if not s:
        return None
    s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s, flags=re.IGNORECASE | re.DOTALL).strip()
    try:
        obj = json.loads(s)
        if isinstance(obj, dict):
            return obj
    except ValueError:
        pass
    # Fallback: grab first {...} JSON object from prose
    m = re.search(r"\{[\s\S]*\}", s)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except ValueError:
            pass
    return None


def _call_gemini_json(api_key: str, prompt: str, sys_prompt: str, schema: dict | None = None,
                      what: str = "brief", timeout: float = 22) -> tuple[dict[str, Any], str]:
    url = "https://generativelanguage.googleapis.com/v1/interactions"
    # Fast path: gemini-3.5-flash-lite (~1.5-2s, no thinking delay), then 3.8-flash (low thinking) & Hydrogen
    models_to_try = [
        ("gemini-3.5-flash-lite", {"max_output_tokens": 1200}),
        ("gemini-3.8-flash", {"max_output_tokens": 1600, "thinking_level": "minimal"}),
        ("gemini-4-hydrogen", {"max_output_tokens": 1600, "thinking_level": "low"}),
    ]
    last_err = "Unknown error"
    for m, gen_cfg in models_to_try:
        body = {
            "model": m,
            "input": [{"type": "user_input", "content": [{"type": "text", "text": prompt}]}],
            "system_instruction": sys_prompt,
            "response_format": schema or BRIEF_SCHEMA,
            "generation_config": gen_cfg,
            "store": False,
        }
        try:
            r = requests.post(
                url,
                headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                json=body,
                timeout=timeout,
            )
            r.encoding = "utf-8"
            if r.status_code == 503:
                time.sleep(1.2)
                r = requests.post(
                    url,
                    headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                    json=body,
                    timeout=timeout,
                )
                r.encoding = "utf-8"
                if r.status_code == 503:
                    last_err = f"{m} busy (503)"
                    continue
            if not r.ok:
                last_err = f"{m} HTTP {r.status_code}: {r.text[:220]}"
                continue
            data = r.json()
            txt = ""
            for st in data.get("steps") or []:
                if isinstance(st, dict) and st.get("type") == "model_output":
                    for c in st.get("content") or []:
                        if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                            txt += c["text"]
            if not txt and data.get("output_text"):
                txt = str(data["output_text"])
            parsed = _extract_json_obj(txt)
            if parsed:
                return parsed, m
            last_err = f"{m} returned non-JSON: {txt[:160]}"
        except Exception as exc:
            last_err = f"{m}: {_safe_err(exc)}"
    raise HTTPException(502, f"Could not generate {what}: {last_err}")


@router.get("/brief")
def morning_brief(generate: int = 0, force: int = 0, voice: str = "Kore"):
    today = _today_str()
    cache_path = CACHE_DIR / f"morning-brief-{today}.json"
    if cache_path.is_file() and not force:
        try:
            brief = json.loads(cache_path.read_text(encoding="utf-8"))
            _prewarm_brief_tts(brief, voice)
            return {"ready": True, "cached": True, "brief": brief}
        except Exception:
            pass
    if not generate and not force:
        return {"ready": False, "cached": False, "hasKey": bool(_key("GEMINI_API_KEY")), "brief": None}

    api_key = _key("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(400, "GEMINI_API_KEY is not set in .env")

    snap = _gather_brief_snapshot()
    sys_prompt = (
        "You are a sharp, institutional-grade morning markets strategist producing a daily briefing for the user's "
        "personal Markets Dashboard. Return ONLY valid JSON (no markdown fences) with this exact shape:\n"
        '{"headline": "Short 6-10 word regime headline", '
        '"regime": "2-4 word regime badge e.g. Mildly Risk-Off", '
        '"bullets": ['
        '{"tag": "Canadian Rates", "text": "..."}, '
        '{"tag": "US Rates", "text": "..."}, '
        '{"tag": "Canadian Equities", "text": "..."}, '
        '{"tag": "US Equities", "text": "..."}, '
        '{"tag": "Europe", "text": "..."}, '
        '{"tag": "Iran", "text": "..."}], '
        '"script": "Short spoken summary"}\n'
        "Rules:\n"
        "- Produce EXACTLY those 6 bullets in that exact order with those exact tags.\n"
        "- Each bullet should be 1-2 crisp, quantitative sentences grounded strictly in the provided live snapshot "
        "(rates/BoC/Fed/liquidity for Canadian & US Rates; TSX/CAD/Canada news for Canadian Equities; "
        "S&P 500/Nasdaq/VIX/US news for US Equities; Euro Stoxx/DAX/FTSE/EUR/ECB news for Europe; "
        "Iran headlines + WTI/Brent oil/gold geopolitics impact for Iran).\n"
        "- Never invent prices, yields, or headlines not present in the snapshot."
    )
    prompt = f"Live dashboard snapshot for {today}:\n{json.dumps(snap, default=str)[:11000]}"
    parsed, used_model = _call_gemini_json(api_key, prompt, sys_prompt)
    brief = {
        "date": today,
        "generatedAt": dt.datetime.now().strftime("%I:%M %p").lstrip("0"),
        "model": used_model,
        "headline": str(parsed.get("headline") or f"Daily Market Brief · {today}"),
        "regime": str(parsed.get("regime") or ""),
        "bullets": parsed.get("bullets") if isinstance(parsed.get("bullets"), list) else [],
        "script": str(parsed.get("script") or ""),
    }
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")
    # Clear any old TTS audio for today if regenerated
    if force and TTS_CACHE_DIR.is_dir():
        for f in TTS_CACHE_DIR.glob(f"brief-{today}-*.wav"):
            try:
                f.unlink()
            except Exception:
                pass
    _prewarm_brief_tts(brief, voice)
    return {"ready": True, "cached": False, "brief": brief}


class TtsRequest(BaseModel):
    text: str
    voice: str = "Kore"
    cacheKey: str | None = None


_TTS_LOCK = threading.Lock()
_TTS_INFLIGHT: dict[str, threading.Event] = {}


def _clean_for_tts(text: str) -> str:
    s = re.sub(r"```[\s\S]*?```", " ", text or "")
    s = re.sub(r"[#*_`>|]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:2200]


def _synthesize_tts(api_key: str, clean_text: str, voice: str) -> tuple[bytes, str]:
    url = "https://generativelanguage.googleapis.com/v1beta/interactions"
    last_err = "TTS failed"
    for tts_model in ("gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"):
        body = {
            "model": tts_model,
            "input": [
                {
                    "type": "user_input",
                    "content": [
                        {
                            "type": "text",
                            "text": clean_text,
                            "annotations": [
                                {
                                    "type": "speech_metadata",
                                    "style": "crisp, articulate financial news anchor, calm and natural pace",
                                }
                            ],
                        }
                    ],
                }
            ],
            "response_format": {"type": "audio"},
            "generation_config": {"speech_config": [{"voice": voice}]},
        }
        r = requests.post(
            url,
            headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
            json=body,
            timeout=60,
        )
        if not r.ok:
            last_err = f"{tts_model} {r.status_code}: {r.text[:220]}"
            continue
        data = r.json()
        audio_b64 = None
        mime = "audio/wav"
        for st in data.get("steps") or []:
            if isinstance(st, dict) and st.get("type") == "model_output":
                for c in st.get("content") or []:
                    if isinstance(c, dict) and c.get("type") == "audio" and c.get("data"):
                        audio_b64 = c["data"]
                        if c.get("mime_type"):
                            mime = c["mime_type"]
        if not audio_b64 and isinstance(data.get("output_audio"), dict):
            audio_b64 = data["output_audio"].get("data")
        if audio_b64:
            return base64.b64decode(audio_b64), mime
        last_err = f"{tts_model} returned no audio data"
    raise HTTPException(502, last_err)


def _prewarm_brief_tts(brief: dict[str, Any], voice: str = "Kore") -> None:
    api_key = _key("GEMINI_API_KEY")
    if not api_key or not isinstance(brief, dict):
        return
    v = voice if voice in TTS_VOICES else "Kore"
    ver = re.sub(r"[^0-9A-Za-z]", "", str(brief.get("generatedAt") or ""))
    safe_key = re.sub(r"[^a-zA-Z0-9_-]", "", f"brief-{brief.get('date')}-{ver}-{v}")[:64]
    if not safe_key:
        return
    cache_file = TTS_CACHE_DIR / f"{safe_key}.wav"
    if cache_file.is_file():
        return
    parts = [brief.get("headline") or ""] + [
        f"{b.get('tag', '')}. {b.get('text', '')}" for b in (brief.get("bullets") or []) if isinstance(b, dict)
    ]
    clean_text = _clean_for_tts(" ".join(p for p in parts if p))
    if not clean_text:
        return

    with _TTS_LOCK:
        if safe_key in _TTS_INFLIGHT:
            return
        ev = threading.Event()
        _TTS_INFLIGHT[safe_key] = ev

    def _bg():
        try:
            audio_bytes, _ = _synthesize_tts(api_key, clean_text, v)
            TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            cache_file.write_bytes(audio_bytes)
        except Exception:
            pass
        finally:
            ev.set()
            with _TTS_LOCK:
                _TTS_INFLIGHT.pop(safe_key, None)

    threading.Thread(target=_bg, daemon=True).start()


@router.post("/tts")
def chat_tts(req: TtsRequest):
    api_key = _key("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(400, "GEMINI_API_KEY is not set in .env")
    voice = req.voice if req.voice in TTS_VOICES else "Kore"
    clean_text = _clean_for_tts(req.text)
    if not clean_text:
        raise HTTPException(400, "No text to speak")

    safe_key = re.sub(r"[^a-zA-Z0-9_-]", "", req.cacheKey or "")[:64]
    cache_file = (TTS_CACHE_DIR / f"{safe_key}.wav") if safe_key else None
    if cache_file and cache_file.is_file():
        return Response(content=cache_file.read_bytes(), media_type="audio/wav", headers={"X-TTS-Cache": "hit"})

    # If background prewarm is already generating this exact file, wait for it instead of duplicating the API call
    wait_ev = None
    if safe_key:
        with _TTS_LOCK:
            wait_ev = _TTS_INFLIGHT.get(safe_key)
    if wait_ev:
        wait_ev.wait(timeout=60)
        if cache_file and cache_file.is_file():
            return Response(content=cache_file.read_bytes(), media_type="audio/wav", headers={"X-TTS-Cache": "prewarmed"})

    try:
        audio_bytes, mime = _synthesize_tts(api_key, clean_text, voice)
        if cache_file:
            TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            cache_file.write_bytes(audio_bytes)
        return Response(content=audio_bytes, media_type=mime, headers={"X-TTS-Cache": "miss"})
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, f"TTS request failed: {_safe_err(exc)}")


@router.get("/tts/cached/{key}")
def chat_tts_cached(key: str):
    safe_key = re.sub(r"[^a-zA-Z0-9_-]", "", key or "")[:64]
    if not safe_key:
        raise HTTPException(404, "Audio not found")
    cache_file = TTS_CACHE_DIR / f"{safe_key}.wav"
    if not cache_file.is_file():
        raise HTTPException(404, "Cached audio not found")
    return FileResponse(cache_file, media_type="audio/wav", headers={"Cache-Control": "public, max-age=3600"})

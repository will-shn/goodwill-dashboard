"""News tab (and the Workspace news widget): business headlines from Google News searches, tagged by country/region
and by topic (asset class, commodity, sector, corporate event).

How tagging works: the pool is ~50 Google News searches (one per country, region and topic). Every headline is
tagged with what its search was for, plus anything its title mentions (the patterns below). Filters then pick from
the pool; when both a place and a topic are chosen, a combined search ("Japan" AND "bonds") is also run, so narrow
combinations still get a full list.
"""
from __future__ import annotations

import hashlib
import html
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import quote_plus

from fastapi import APIRouter

import feeds
from cache import saved, warm

router = APIRouter(prefix="/api/newsfeed")

REGIONS = {  # id -> (label, search used for combined searches and the pool)
    "na": ("North America", '"Wall Street" OR Canada OR Mexico OR "North American"'),
    "eu": ("Europe", 'Europe OR "euro zone" OR Britain OR Germany OR France OR Italy'),
    "ap": ("Asia-Pacific", 'Asia OR China OR Japan OR India OR Australia OR "South Korea"'),
    "la": ("Latin America", '"Latin America" OR Brazil OR Mexico OR Argentina OR Chile OR Colombia'),
    "mea": ("Middle East & Africa", '"Middle East" OR Africa OR "Saudi Arabia" OR UAE OR Israel OR Turkey OR "Gulf states"'),
}

# id -> (name, region, own search or None (tagged from other searches only), title pattern)
# Abbreviations outside (?i:...) are matched case-sensitively, so "US" and "UK" don't match "us" or "uk".
COUNTRIES = {
    "us": ("United States", "na", '"Wall Street" OR "Federal Reserve" OR "US economy" OR "Treasury yields" OR "S&P 500"',
           r"\bUS\b|\bU\.S\.|(?i:united states|american\b|wall street|federal reserve|\bfed\b|powell|treasur(?:y|ies)\b|s&p 500|"
           r"nasdaq|\bdow\b|white house|washington|trump|congress|new york)"),
    "ca": ("Canada", "na", '"Bank of Canada" OR "Canadian economy" OR TSX OR "Canadian dollar" OR loonie',
           r"(?i:canad|\btsx\b|loonie|ottawa|toronto|alberta|ontario|quebec|british columbia|macklem|carney)"),
    "mx": ("Mexico", "la", '"Mexican peso" OR Banxico OR "Mexico economy" OR "Mexican stocks"',
           r"(?i:mexic|banxico|sheinbaum)"),
    "br": ("Brazil", "la", '"Brazilian real" OR Bovespa OR "Brazil economy" OR Petrobras OR "Brazil central bank"',
           r"(?i:brazil|bovespa|petrobras|\blula\b)"),
    "ar": ("Argentina", "la", None, r"(?i:argentin|milei)"),
    "cl": ("Chile", "la", None, r"(?i:\bchile|codelco)"),
    "co": ("Colombia", "la", None, r"(?i:colombia)"),
    "ea": ("Euro area", "eu", '"euro zone" OR eurozone OR ECB OR "European Central Bank" OR "STOXX 600"',
           r"\bEU\b|(?i:euro ?zone|euro area|\becb\b|european|lagarde|stoxx|brussels|\beuro\b)"),
    "gb": ("United Kingdom", "eu", '"Bank of England" OR "FTSE 100" OR "UK economy" OR sterling OR gilts',
           r"\bUK\b|\bU\.K\.|(?i:britain|british(?! columbia)|bank of england|\bboe\b|ftse|sterling|\bgilts?\b|london|"
           r"england|reeves|starmer)"),
    "de": ("Germany", "eu", '"German economy" OR DAX OR Bundesbank OR "German bonds" OR "German stocks"',
           r"(?i:german|\bdax\b|bundesbank|\bbunds?\b|berlin|merz)"),
    "fr": ("France", "eu", '"French economy" OR "CAC 40" OR "French bonds" OR "French stocks"',
           r"(?i:france|french|\bcac\b|paris|macron)"),
    "it": ("Italy", "eu", '"Italian bonds" OR "Italy economy" OR "FTSE MIB" OR "Italian banks"',
           r"(?i:\bital(?:y|ian)|\bbtps?\b|meloni|milan)"),
    "es": ("Spain", "eu", None, r"(?i:\bspain|spanish|\bibex|madrid)"),
    "ch": ("Switzerland", "eu", '"Swiss National Bank" OR "Swiss franc" OR "Swiss economy"',
           r"(?i:swiss|switzerland|\bsnb\b|zurich)"),
    "ru": ("Russia", "eu", None, r"(?i:russia|kremlin|moscow|putin|ruble|rouble)"),
    "ua": ("Ukraine", "eu", None, r"(?i:ukrain|kyiv)"),
    "cn": ("China", "ap", '"China economy" OR yuan OR PBOC OR "Chinese stocks" OR "Hang Seng"',
           r"(?i:china|chinese|beijing|\byuan\b|renminbi|\bpboc\b|hang seng|hong kong|shanghai|shenzhen|xi jinping)"),
    "jp": ("Japan", "ap", 'Nikkei OR "Bank of Japan" OR "Japanese yen" OR "Japan economy" OR JGB',
           r"(?i:japan|\byen\b|nikkei|\bboj\b|\bjgbs?\b|tokyo|\bueda\b|topix|takaichi)"),
    "in": ("India", "ap", '"Indian economy" OR Sensex OR Nifty OR "Reserve Bank of India" OR rupee',
           r"(?i:\bindia|sensex|nifty|\brbi\b|rupee|mumbai|\bmodi\b)"),
    "kr": ("South Korea", "ap", '"South Korea economy" OR KOSPI OR "Korean won" OR "Bank of Korea"',
           r"(?i:korea|kospi|seoul|samsung|sk hynix)"),
    "tw": ("Taiwan", "ap", '"Taiwan economy" OR TSMC OR "Taiwan stocks"', r"(?i:taiwan|tsmc|taipei)"),
    "au": ("Australia", "ap", '"Reserve Bank of Australia" OR ASX OR "Australian dollar" OR "Australia economy"',
           r"(?i:australia|\basx\b|\brba\b|aussie|sydney)"),
    "sa": ("Saudi Arabia", "mea", '"Saudi Arabia" economy OR Aramco OR "Saudi stocks"', r"(?i:saudi|aramco|riyadh)"),
    "ae": ("UAE", "mea", None, r"\bUAE\b|(?i:emirates|dubai|abu dhabi)"),
    "il": ("Israel", "mea", None, r"(?i:israel|tel aviv)"),
    "tr": ("Turkey", "mea", None, r"(?i:turkey|turkish|t[uü]rkiye|\blira\b|erdogan|istanbul)"),
    "za": ("South Africa", "mea", '"South Africa" economy OR "South African rand" OR JSE',
           r"(?i:south africa|\brand\b|\bjse\b|johannesburg)"),
    "ng": ("Nigeria", "mea", None, r"(?i:nigeria|naira)"),
    "eg": ("Egypt", "mea", None, r"(?i:egypt)"),
}

TOPIC_GROUPS = ["Markets", "Commodities", "Sectors", "Corporate"]
# id -> (label, group, search, title pattern)
TOPICS = {
    "eq": ("Equities", "Markets", 'stocks OR "stock market" OR equities',
           r"(?i:\bstocks?\b|equit(?:y|ies)|\bshares\b|s&p 500|nasdaq|\bdow\b|\btsx\b|ftse|stoxx|nikkei|hang seng|sensex|"
           r"kospi|\bdax\b|\bcac\b|\bibex\b|\basx\b|bovespa|index futures|sell-?off|bull market|bear market)"),
    "fi": ("Fixed income", "Markets", 'bonds OR "bond yields" OR treasuries OR "credit markets" OR "bond market"',
           r"(?i:\bbonds?\b|\byields?\b|treasur(?:y|ies)\b|\bgilts?\b|\bbunds?\b|\bjgbs?\b|\bbtps?\b|credit spreads?|"
           r"high-yield|junk|debt (?:sale|market|issuance|offering)|credit market|investment-grade|\bauction|\bnotes\b|"
           r"private credit|default)"),
    "fx": ("Currencies", "Markets", 'currency OR forex OR "dollar index" OR yen OR sterling OR "exchange rate"',
           r"(?i:currenc|forex|\bfx\b|dollar index|greenback|\bdollar (?:rises|falls|slips|gains|weakens|strengthens|steady|edges)|"
           r"\byen\b|\beuro (?:rises|falls|slips|gains|weakens|strengthens)|sterling|loonie|\byuan\b|renminbi|rupee|"
           r"\bpesos?\b|swiss franc|exchange rates?|\blira\b|ringgit|\brand\b)"),
    "macro": ("Economy", "Markets", 'economy OR inflation OR GDP OR "jobs report" OR recession OR tariffs',
              r"(?i:econom|inflation|\bgdp\b|recession|jobs report|payrolls|unemployment|jobless|consumer prices|"
              r"\bcpi\b|\bpce\b|retail sales|\bpmi\b|factory activity|consumer confidence|tariff|trade (?:deficit|surplus|war|deal)|"
              r"exports|imports|budget|deficit|fiscal)"),
    "cb": ("Central banks", "Markets", '"central bank" OR "rate cut" OR "rate hike" OR "monetary policy" OR "interest rates"',
           r"(?i:central bank|federal reserve|\bfed\b|\becb\b|bank of (?:england|canada|japan|korea)|\bboe\b|\bboj\b|"
           r"\bpboc\b|\brba\b|\brbi\b|\bsnb\b|banxico|rate cuts?|rate hikes?|interest rates?|monetary policy|powell|lagarde|"
           r"\bbailey\b|\bueda\b|macklem|policymakers?|\bfomc\b)"),
    "crypto": ("Crypto", "Markets", 'bitcoin OR crypto OR ethereum OR stablecoin',
               r"(?i:bitcoin|crypto|\bether(?:eum)?\b|stablecoin|blockchain|\bbtc\b|solana|\bxrp\b|coinbase|binance|tokeni[sz])"),
    "oil": ("Oil & gas", "Commodities", '"oil prices" OR crude OR OPEC OR "natural gas" OR LNG',
            r"(?i:\boil\b|crude|brent|\bwti\b|opec|natural gas|\blng\b|gasoline|diesel|refiner|petroleum|shale|barrels?\b)"),
    "gold": ("Gold & precious metals", "Commodities", '"gold price" OR "gold prices" OR "silver prices" OR "precious metals" OR bullion',
             r"(?i:\bgold\b|\bsilver\b|platinum|palladium|precious metals?|bullion)"),
    "metals": ("Industrial metals", "Commodities", 'copper OR aluminum OR "iron ore" OR nickel OR lithium',
               r"(?i:copper|alumin(?:um|ium)|iron ore|nickel|lithium|\bzinc\b|\bsteel\b|cobalt|rare earths?|uranium|base metals)"),
    "ags": ("Agriculture", "Commodities", 'wheat OR corn OR soybeans OR coffee OR cocoa OR "grain prices"',
            r"(?i:wheat|\bcorn\b|soybeans?|\bcoffee|cocoa|\bsugar\b|cattle|\bhogs?\b|\bgrains?\b|fertili[sz]er|\bcrops?\b|"
            r"harvest|palm oil|cotton|farmers?)"),
    "tech": ("Technology", "Sectors", '"tech stocks" OR semiconductors OR "artificial intelligence" OR software OR chipmakers',
             r"(?i:\btech\b|technology|\bai\b|artificial intelligence|\bchips?\b|chipmakers?|semiconductor|software|nvidia|"
             r"\bapple\b|microsoft|alphabet|google|oracle|broadcom|\bamd\b|\bintel\b|tsmc|cloud|data cent(?:er|re)s?|"
             r"openai|anthropic|cyber)"),
    "fin": ("Financials", "Sectors", '"bank stocks" OR banks OR insurers OR lenders OR "asset managers"',
            r"(?i:(?<!central )(?<!world )\bbanks?\b(?! of (?:england|canada|japan|korea))|banking|lenders?|insurers?|insurance|"
            r"jpmorgan|goldman|morgan stanley|citigroup|wells fargo|bank of america|\bhsbc\b|barclays|\bubs\b|royal bank|"
            r"scotiabank|\bbmo\b|\bcibc\b|asset managers?|private equity|hedge funds?|blackrock|brokerage|fintech|"
            r"\bvisa\b|mastercard)"),
    "energy": ("Energy", "Sectors", '"energy stocks" OR "oil companies" OR Exxon OR Chevron OR pipelines',
               r"(?i:\benergy\b|exxon|chevron|\bshell\b|\bbp\b|totalenergies|conocophillips|occidental|enbridge|suncor|"
               r"canadian natural|cenovus|pipelines?|oil majors?|drillers?|oilfield|solar|wind (?:power|farm)|renewable)"),
    "health": ("Health care", "Sectors", 'pharma OR biotech OR drugmakers OR "health care stocks" OR FDA',
               r"(?i:pharma|biotech|drugmakers?|\bdrugs?\b|\bfda\b|health ?care|hospitals?|medic(?:al|ine|are|aid)|vaccines?|"
               r"obesity|glp-1|\blilly\b|pfizer|novo nordisk|merck|unitedhealth|johnson & johnson|abbvie|astrazeneca|moderna)"),
    "disc": ("Consumer discretionary", "Sectors", 'retailers OR automakers OR "consumer spending" OR "holiday sales"',
             r"(?i:retail(?:ers?)?\b|automakers?|carmakers?|\bevs?\b|electric vehicles?|tesla|amazon|\bnike\b|home depot|"
             r"lululemon|restaurants?|mcdonald|starbucks|luxury|hotels?|travel|cruise|consumer spending|shoppers|"
             r"holiday (?:sales|shopping)|black friday|cyber monday|e-commerce|apparel)"),
    "staples": ("Consumer staples", "Sectors", 'grocers OR "consumer staples" OR "food prices" OR Walmart OR Costco',
                r"(?i:grocer|supermarket|consumer staples|food (?:prices|makers?|compan)|beverages?|walmart|costco|procter|"
                r"coca-cola|pepsi|nestl[eé]|unilever|loblaw|kraft|tobacco|household products)"),
    "ind": ("Industrials", "Sectors", 'aerospace OR airlines OR railroads OR "defense stocks" OR industrials',
            r"(?i:industrials\b|aerospace|airlines?|airbus|boeing|defen[cs]e (?:stocks|contractors?|spending|firms?|compan)|"
            r"railroads?|railways?|shipping|freight|logistics|fedex|\bups\b|caterpillar|deere|honeywell|lockheed|machinery|"
            r"construction)"),
    "mat": ("Materials", "Sectors", 'miners OR "mining stocks" OR chemicals OR steelmakers',
            r"(?i:\bminers?\b|\bmining\b|chemicals?|\bbhp\b|rio tinto|glencore|anglo american|barrick|newmont|\bteck\b|"
            r"nutrien|freeport|\bvale\b|packaging|cement|steelmakers?)"),
    "re": ("Real estate", "Sectors", '"real estate" OR REIT OR "housing market" OR "home prices" OR mortgages',
           r"(?i:real estate|\breits?\b|propert(?:y|ies)|housing|home ?(?:prices|sales|builders?|buyers)|homebuilders?|"
           r"mortgages?|office (?:space|market|vacanc)|landlords?|\brents?\b|rental)"),
    "util": ("Utilities", "Sectors", 'utilities OR "power grid" OR electricity OR "nuclear power"',
             r"(?i:utilit(?:y|ies)|power grid|\bgrid\b|electricity|power prices|nuclear (?:power|plants?|reactors?)|"
             r"power plants?|nextera|duke energy|power demand)"),
    "comm": ("Communication services", "Sectors", 'telecom OR "media companies" OR streaming OR "social media"',
             r"(?i:telecom|wireless|broadband|\b5g\b|\bmedia\b|streaming|netflix|disney|\bmeta\b|facebook|instagram|youtube|"
             r"tiktok|warner|paramount|comcast|verizon|at&t|t-mobile|\bbce\b|\brogers\b|telus|advertising|video games?)"),
    "earn": ("Earnings", "Corporate", 'earnings OR "quarterly results" OR "profit forecast" OR "quarterly profit"',
             r"(?i:earnings|quarterly (?:results|profit|revenue|sales|loss)|\bresults\b|\bprofits?\b|revenue|\beps\b|guidance|"
             r"outlook|beats? (?:estimates|expectations)|miss(?:es)? (?:estimates|expectations)|\bq[1-4]\b)"),
    "ma": ("M&A", "Corporate", 'merger OR acquisition OR takeover OR buyout OR "agrees to buy"',
           r"(?i:merger|acqui(?:re|res|red|sition)|takeover|buyout|agrees? to (?:buy|acquire)|deal to buy|\bbids? for|"
           r"spin-?off|divest|\bm&a\b|tie-up|stake in)"),
    "ipo": ("IPOs & listings", "Corporate", 'IPO OR "initial public offering" OR "market debut"',
            r"(?i:\bipos?\b|initial public offering|market debut|trading debut|goes public|go public|listing)"),
}

BUSINESS = "(economy OR markets OR stocks OR investors OR business)"  # keeps place-only searches on business news
_CPAT = {k: re.compile(v[3]) for k, v in COUNTRIES.items()}
_TPAT = {k: re.compile(v[3]) for k, v in TOPICS.items()}
_SPACE = re.compile(r"\s+")
_NORM = re.compile(r"[^a-z0-9]+")


def _gn(query: str, days: int = 2, limit: int = 40) -> list[dict]:
    """One Google News search: [{title, source, link, published}], newest first."""
    url = (f"https://news.google.com/rss/search?q={quote_plus(query + ' -obituary -cricket when:' + str(days) + 'd')}"
           "&hl=en-CA&gl=CA&ceid=CA:en")
    out = []
    try:
        entries = feeds.parse(url).entries[:limit]
    except Exception:
        return out
    for e in entries:
        source = e.get("source", {}).get("title", "")
        title = e.title.rsplit(" - ", 1)[0] if source and e.title.endswith(source) else e.title
        pub = datetime(*e.published_parsed[:6], tzinfo=timezone.utc) if e.get("published_parsed") else None
        out.append({"title": _SPACE.sub(" ", html.unescape(title)).strip(), "source": source, "link": e.link,
                    "published": pub.isoformat() if pub else None})
    return out


def _tag(item: dict, countries=(), regions=(), topics=()) -> dict:
    """Add place and topic tags: what the search was for, plus what the headline mentions."""
    t = item["title"]
    cs = set(countries) | {k for k, p in _CPAT.items() if p.search(t)}
    rs = set(regions) | {COUNTRIES[c][1] for c in cs}
    ts = set(topics) | {k for k, p in _TPAT.items() if p.search(t)}
    return {**item, "countries": sorted(cs), "regions": sorted(rs), "topics": sorted(ts)}


def _merge(batches) -> list[dict]:
    """Union of tagged batches: one row per headline, tags combined, newest first."""
    by: dict[str, dict] = {}
    for item in (i for b in batches for i in b):
        k = _NORM.sub(" ", item["title"].lower()).strip()
        if not k:
            continue
        if k in by:
            m = by[k]
            for f in ("countries", "regions", "topics"):
                m[f] = sorted(set(m[f]) | set(item[f]))
        else:
            by[k] = {**item, "id": hashlib.md5(k.encode()).hexdigest()[:10]}
    return sorted(by.values(), key=lambda i: i["published"] or "", reverse=True)


def build_pool() -> list[dict]:
    jobs = ([(spec[2], (k,), (), ()) for k, spec in COUNTRIES.items() if spec[2]]
            + [(f"({spec[1]}) {BUSINESS}", (), (k,), ()) for k, spec in REGIONS.items()]
            + [(spec[2], (), (), (k,)) for k, spec in TOPICS.items()])
    # few at a time: a burst of ~50 searches makes Google return empty pages, also to Home's big-news feeds
    with ThreadPoolExecutor(max_workers=3) as pool:
        batches = list(pool.map(lambda j: [_tag(i, *j[1:]) for i in _gn(j[0])], jobs))
    if sum(map(bool, batches)) < len(jobs) // 3:  # mostly empty: Google is throttling; keep the last good copy
        raise RuntimeError("Google News returned too few results")
    return _merge(batches)


# combined searches (place AND topic, or a keyword), kept 15 minutes in memory
_combo: dict[str, tuple[float, list[dict]]] = {}
_combo_lock = threading.Lock()


def _combo_search(query: str, countries=(), regions=(), topics=()) -> list[dict]:
    hit = _combo.get(query)
    if hit and time.time() - hit[0] < 900:
        return hit[1]
    items = [_tag(i, countries, regions, topics) for i in _gn(query, days=3, limit=60)]
    with _combo_lock:
        if len(_combo) > 300:
            _combo.clear()
        _combo[query] = (time.time(), items)
    return items


def _place_query(g: str) -> tuple[str, tuple, tuple]:
    if g in REGIONS:
        return REGIONS[g][1], (), (g,)
    name, _, search, _ = COUNTRIES[g]
    return (search or f'"{name}"'), (g,), ()


def taxonomy() -> dict:
    return {"regions": [{"id": k, "label": v[0], "countries": [{"id": c, "name": s[0]} for c, s in COUNTRIES.items() if s[1] == k]}
                        for k, v in REGIONS.items()],
            "topicGroups": [{"label": g, "topics": [{"id": k, "label": v[0]} for k, v in TOPICS.items() if v[1] == g]}
                            for g in TOPIC_GROUPS]}


@router.get("")
def newsfeed(geo: str = "", topic: str = "", q: str = "", hours: float = 48, limit: int = 150):
    """geo: country or region ids (any of them), topic: topic ids (any of them); both must match when both are given."""
    geos = [g for g in geo.split(",") if g in COUNTRIES or g in REGIONS][:8]
    tops = [t for t in topic.split(",") if t in TOPICS][:8]
    q = q.strip()[:80]
    pool, stale = saved("newsfeed", 900, build_pool)

    # combined searches so narrow filters still fill up: each place x each topic (and the keyword, if any)
    jobs = []
    if geos and tops:
        for g in geos[:4]:
            gq, gc, gr = _place_query(g)
            for t in tops[:4]:
                jobs.append((f"({q}) ({gq}) ({TOPICS[t][2]})" if q else f"({gq}) ({TOPICS[t][2]})", gc, gr, (t,)))
    elif geos:
        for g in geos[:6]:
            gq, gc, gr = _place_query(g)
            if q or not (g in COUNTRIES and COUNTRIES[g][2]):  # countries without their own search get one here
                jobs.append((f"({q}) ({gq})" if q else f"({gq}) {BUSINESS}", gc, gr, ()))
    elif tops:
        if q:
            jobs += [(f"({q}) ({TOPICS[t][2]})", (), (), (t,)) for t in tops[:6]]
    elif q:
        jobs.append((q, (), (), ()))
    extra = []
    if jobs:
        with ThreadPoolExecutor(max_workers=8) as ex:
            extra = list(ex.map(lambda j: _combo_search(*j), jobs[:16]))
    items = _merge([pool, *extra])

    cut = (datetime.now(timezone.utc) - timedelta(hours=max(1.0, min(hours, 96)))).isoformat()
    want_c = {g for g in geos if g in COUNTRIES}
    want_r = {g for g in geos if g in REGIONS}
    words = [w for w in q.lower().split() if w]

    def keep(i):
        if i["published"] and i["published"] < cut:
            return False
        if geos and not (want_c & set(i["countries"]) or want_r & set(i["regions"])):
            return False
        if tops and not set(tops) & set(i["topics"]):
            return False
        return all(w in i["title"].lower() for w in words)

    hits = [i for i in items if keep(i)]
    return {"items": hits[:max(1, min(limit, 400))], "total": len(hits), "stale": stale,
            "taxonomy": taxonomy()}


def prewarm():
    # Brief 8s stagger after Home's news/bignews so Google News RSS isn't burst-throttled
    threading.Timer(8, lambda: warm("newsfeed", 900, build_pool)).start()

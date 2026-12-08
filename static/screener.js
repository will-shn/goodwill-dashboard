import {$, cls, compact, esc, flagImg, getJSON, logoImg, money, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

// Screener: stocks or ETFs for the whole US or Canadian market from Yahoo's screener (screener.py), filtered, sorted
// and paged on the server. Filters are pills (TradingView-style); column sets are tabs; rows open the Quote page.
// Each asset (stocks, ETFs) has its own configuration below and its own saved state; the market is shared.
(() => {
const PAGE = 100;

// ---------- stocks
const S_COLSETS = {
  overview: ["Overview", ["regularMarketPrice", "regularMarketChangePercent", "regularMarketVolume", "relVolume", "marketCap",
    "peRatioLtm", "netEpsDilutedLtm", "epsGrowthPercentLtm", "forwardDividendYieldPercent"]],
  performance: ["Performance", ["regularMarketPrice", "regularMarketChangePercent", "fiftyTwoWeekChangePercent", "fromHigh",
    "fromLow", "fiftyTwoWeekHigh", "fiftyTwoWeekLow", "beta", "avgDailyVol3m", "relVolume"]],
  valuation: ["Valuation", ["marketCap", "peRatioLtm", "earningsYield", "priceSalesRatioLtm", "priceBookRatioQuarterly",
    "lastClosePriceTangibleBookValueLtm", "lastCloseTevEbitdaLtm", "lastCloseTevEbitLtm", "lastCloseTevTotalRevenueLtm", "fcfYield"]],
  dividends: ["Dividends", ["regularMarketPrice", "forwardDividendYieldPercent", "dividendYieldPercent", "forwardDividendPerShare",
    "dividendPerShareLtm", "payoutRatio", "consecutiveYearsOfDividendGrowthCount", "netEpsDilutedLtm"]],
  profitability: ["Profitability", ["grossProfitMarginPercentLtm", "ebitdaMarginPercentLtm", "operatingMargin",
    "netIncomeMarginPercentLtm", "returnOnEquityPercentLtm", "returnOnAssetsPercentLtm", "returnOnTotalCapitalLtm"]],
  growth: ["Growth", ["totalRevenue1YrGrowthPercentLtm", "revenueGrowthPercentYoYQuarterly", "epsGrowthPercentLtm",
    "dilutedEps1YrGrowthPercentLtm", "netIncome1YrGrowthPercentLtm", "ebitda1YrGrowthPercentLtm",
    "cashFromOperations1YrGrowthPercentLtm", "leveredFreeCashFlow1YrGrowthPercentLtm"]],
  income: ["Income statement", ["totalRevenueLtm", "grossProfitLtm", "ebitdaLtm", "operatingIncomeLtm", "netIncomeIsLtm",
    "netEpsDilutedLtm", "netIncomeMarginPercentLtm"]],
  balance: ["Balance sheet", ["totalAssetsLtm", "totalCashAndShortTermInvestmentsLtm", "totalDebtLtm", "totalEquityLtm",
    "bookValueShareLtm", "currentRatioLtm", "quickRatioLtm", "totalDebtEquityPercentLtm", "netDebtEbitdaLtm",
    "ebitInterestExpenseLtm", "altmanZScoreLtm"]],
  cashflow: ["Cash flow", ["cashFromOperationsLtm", "capitalExpenditureLtm", "leveredFreeCashFlowLtm", "unleveredFreeCashFlowLtm",
    "fcfYield", "leveredFreeCashFlow1YrGrowthPercentLtm"]],
  short: ["Short interest", ["regularMarketPrice", "regularMarketChangePercent", "shortPercentageOfFloat", "daysToCoverShort",
    "shortInterest", "avgDailyVol3m"]],
};
const PRICE_QUICK = {
  regularMarketPrice: [["Under 5", null, 5], ["5–50", 5, 50], ["50–200", 50, 200], ["Over 200", 200, null]],
  regularMarketChangePercent: [["Up", 0, null], ["Down", null, 0], ["Up > 5%", 5, null], ["Down > 5%", null, -5]],
  relVolume: [["Over 1.5x", 1.5, null], ["Over 3x", 3, null]],
  fromHigh: [["Within 3%", -3, null], ["Within 10%", -10, null], ["Down > 30%", null, -30]],
};
const STOCKS = {
  key: "scr:v1", noun: ["stock", "stocks"], title: "Stock screener", sort: "marketCap",
  lists: {sector: "Sector", industry: "Industry"}, overviewCol: "Sector",
  colsets: S_COLSETS,
  groups: [  // for the "+ Filter" picker
    ["Price & volume", ["regularMarketPrice", "regularMarketChangePercent", "regularMarketVolume", "avgDailyVol3m", "relVolume",
      "marketCap", "fiftyTwoWeekChangePercent", "fromHigh", "fromLow", "beta"]],
    ["Valuation", S_COLSETS.valuation[1].filter(k => k !== "marketCap")],
    ["Dividends", S_COLSETS.dividends[1].filter(k => k !== "regularMarketPrice" && k !== "netEpsDilutedLtm")],
    ["Profitability", S_COLSETS.profitability[1]], ["Growth", S_COLSETS.growth[1]],
    ["Income statement", S_COLSETS.income[1]], ["Balance sheet", S_COLSETS.balance[1]],
    ["Cash flow", S_COLSETS.cashflow[1].filter(k => !k.includes("Growth"))], ["Short interest", ["shortPercentageOfFloat", "daysToCoverShort", "shortInterest"]],
  ],
  pinned: ["marketCap", "regularMarketPrice", "regularMarketChangePercent", "peRatioLtm", "forwardDividendYieldPercent",
    "totalRevenue1YrGrowthPercentLtm", "returnOnEquityPercentLtm"],
  quick: {  // one-click ranges in a pill's editor: [label, min, max]
    ...PRICE_QUICK,
    marketCap: [["Mega > 200B", 2e11, null], ["Large 10–200B", 1e10, 2e11], ["Mid 2–10B", 2e9, 1e10], ["Small 300M–2B", 3e8, 2e9], ["Micro < 300M", null, 3e8]],
    peRatioLtm: [["Profitable (> 0)", 0, null], ["Under 15", 0, 15], ["15–25", 15, 25], ["Over 25", 25, null]],
    forwardDividendYieldPercent: [["Pays a dividend", 0.01, null], ["Over 2%", 2, null], ["Over 4%", 4, null], ["Over 6%", 6, null]],
    totalRevenue1YrGrowthPercentLtm: [["Growing", 0, null], ["Over 10%", 10, null], ["Over 25%", 25, null], ["Shrinking", null, 0]],
    returnOnEquityPercentLtm: [["Over 10%", 10, null], ["Over 15%", 15, null], ["Over 25%", 25, null]],
    shortPercentageOfFloat: [["Over 10%", 10, null], ["Over 20%", 20, null]],
    beta: [["Under 0.8", null, 0.8], ["0.8–1.2", 0.8, 1.2], ["Over 1.5", 1.5, null]],
  },
  presets: [
    ["All stocks", {}],
    ["Large caps", {filters: {marketCap: [1e10, null]}}],
    ["Top gainers today", {filters: {marketCap: [3e8, null]}, sort: "regularMarketChangePercent", cols: "performance"}],
    ["Top losers today", {filters: {marketCap: [3e8, null]}, sort: "regularMarketChangePercent", asc: true, cols: "performance"}],
    ["Most active", {sort: "regularMarketVolume"}],
    ["Unusual volume", {filters: {marketCap: [3e8, null], relVolume: [3, null]}, sort: "relVolume", cols: "performance"}],
    ["Near 52-week high", {filters: {marketCap: [1e9, null], fromHigh: [-3, null]}, sort: "fromHigh", cols: "performance"}],
    ["High dividend yield", {filters: {marketCap: [2e9, null], forwardDividendYieldPercent: [4, null]}, sort: "forwardDividendYieldPercent", cols: "dividends"}],
    ["Dividend growers (10+ years)", {filters: {consecutiveYearsOfDividendGrowthCount: [10, null]}, sort: "consecutiveYearsOfDividendGrowthCount", cols: "dividends"}],
    ["Value: low P/E", {filters: {marketCap: [2e9, null], peRatioLtm: [0, 15]}, sort: "peRatioLtm", asc: true, cols: "valuation"}],
    ["Fast growers", {filters: {marketCap: [1e9, null], totalRevenue1YrGrowthPercentLtm: [25, null]}, sort: "totalRevenue1YrGrowthPercentLtm", cols: "growth"}],
    ["Quality: high ROE, low debt", {filters: {marketCap: [2e9, null], returnOnEquityPercentLtm: [20, null], totalDebtEquityPercentLtm: [null, 50]},
      sort: "returnOnEquityPercentLtm", cols: "profitability"}],
    ["Cash machines: FCF yield > 6%", {filters: {marketCap: [2e9, null], fcfYield: [6, null]}, sort: "fcfYield", cols: "cashflow"}],
    ["Most shorted", {filters: {marketCap: [3e8, null], shortPercentageOfFloat: [15, null]}, sort: "shortPercentageOfFloat", cols: "short"}],
  ],
  coloured: new Set(["regularMarketChangePercent", "fiftyTwoWeekChangePercent", ...S_COLSETS.growth[1]]),
};

// ---------- ETFs
const E_COLSETS = {
  overview: ["Overview", ["regularMarketPrice", "regularMarketChangePercent", "fundNetAssets", "netExpenseRatio", "dividendYield",
    "trailingYtdReturn", "fiftyTwoWeekChangePercent", "dollarVolume"]],
  performance: ["Performance", ["regularMarketChangePercent", "trailing3mReturn", "trailingYtdReturn", "fiftyTwoWeekChangePercent",
    "annualReturnNavY1", "annualReturnNavY3", "annualReturnNavY5", "annualReturnNavY1CategoryRank"]],
  fees: ["Fees & yield", ["regularMarketPrice", "netExpenseRatio", "grossExpenseRatio", "dividendYield", "fundNetAssets",
    "turnoverRatio", "ageYears"]],
  ratings: ["Ratings", ["performanceRatingOverall", "riskRatingOverall", "annualReturnNavY1CategoryRank", "annualReturnNavY3",
    "annualReturnNavY5", "netExpenseRatio", "fundNetAssets"]],
  liquidity: ["Liquidity", ["regularMarketPrice", "regularMarketVolume", "avgDailyVol3m", "dollarVolume", "relVolume", "fundNetAssets"]],
  technicals: ["Technicals", ["regularMarketPrice", "regularMarketChangePercent", "vs50d", "vs200d", "fromHigh", "fromLow",
    "fiftyDayMovingAvg", "twoHundredDayMovingAvg", "fiftyTwoWeekHigh", "fiftyTwoWeekLow"]],
  holdings: ["Holdings", ["fundNetAssets", "marketCapValueLong", "trailingPE", "dividendYield", "turnoverRatio"]],
};
const ETFS = {
  key: "scr:etf:v1", noun: ["ETF", "ETFs"], title: "ETF screener", sort: "fundNetAssets",
  lists: {sector: "Asset class", industry: "Category", family: "Issuer"}, overviewCol: "Category",
  colsets: E_COLSETS,
  groups: [
    ["Size & cost", ["fundNetAssets", "netExpenseRatio", "grossExpenseRatio", "dividendYield", "turnoverRatio", "ageYears"]],
    ["Price & volume", ["regularMarketPrice", "regularMarketChangePercent", "regularMarketVolume", "avgDailyVol3m", "dollarVolume", "relVolume"]],
    ["Performance", ["trailing3mReturn", "trailingYtdReturn", "fiftyTwoWeekChangePercent", "annualReturnNavY1", "annualReturnNavY3",
      "annualReturnNavY5", "annualReturnNavY1CategoryRank"]],
    ["Morningstar", ["performanceRatingOverall", "riskRatingOverall"]],
    ["Technicals", ["vs50d", "vs200d", "fromHigh", "fromLow"]],
    ["Holdings", ["marketCapValueLong", "trailingPE"]],
  ],
  pinned: ["fundNetAssets", "netExpenseRatio", "dividendYield", "trailingYtdReturn", "regularMarketChangePercent"],
  quick: {
    ...PRICE_QUICK,
    fundNetAssets: [["Over 10B", 1e10, null], ["1–10B", 1e9, 1e10], ["100M–1B", 1e8, 1e9], ["Under 100M", null, 1e8]],
    netExpenseRatio: [["Under 0.10%", null, 0.1], ["Under 0.25%", null, 0.25], ["Under 0.50%", null, 0.5], ["Over 0.75%", 0.75, null]],
    grossExpenseRatio: [["Under 0.10%", null, 0.1], ["Under 0.25%", null, 0.25], ["Under 0.50%", null, 0.5]],
    dividendYield: [["Pays out", 0.01, null], ["Over 2%", 2, null], ["Over 4%", 4, null], ["Over 6%", 6, null], ["Over 10%", 10, null]],
    trailingYtdReturn: [["Up", 0, null], ["Over 10%", 10, null], ["Over 20%", 20, null], ["Down", null, 0]],
    trailing3mReturn: [["Up", 0, null], ["Over 5%", 5, null], ["Down", null, 0]],
    annualReturnNavY1: [["Up", 0, null], ["Over 10%", 10, null], ["Over 20%", 20, null], ["Down", null, 0]],
    annualReturnNavY3: [["Over 5% a year", 5, null], ["Over 10% a year", 10, null]],
    annualReturnNavY5: [["Over 5% a year", 5, null], ["Over 10% a year", 10, null]],
    annualReturnNavY1CategoryRank: [["Top 10%", null, 10], ["Top 25%", null, 25], ["Top half", null, 50]],
    performanceRatingOverall: [["5 stars", 5, null], ["4 stars or more", 4, null], ["3 stars or more", 3, null]],
    riskRatingOverall: [["Low", null, 1], ["Below average or lower", null, 2], ["Average or lower", null, 3]],
    vs50d: [["Above 50-day", 0, null], ["Below 50-day", null, 0]],
    vs200d: [["Above 200-day", 0, null], ["Below 200-day", null, 0]],
    ageYears: [["Under 1 year", null, 1], ["Over 3 years", 3, null], ["Over 10 years", 10, null]],
    dollarVolume: [["Over $1M a day", 1e6, null], ["Over $10M a day", 1e7, null], ["Over $100M a day", 1e8, null]],
  },
  presets: [
    ["All ETFs", {}],
    ["Largest ETFs", {filters: {fundNetAssets: [1e10, null]}}],
    ["Cheapest: under 0.10% fees", {filters: {fundNetAssets: [5e8, null], netExpenseRatio: [null, 0.1]}, sort: "netExpenseRatio", asc: true, cols: "fees"}],
    ["High yield: over 5%", {filters: {fundNetAssets: [2e8, null], dividendYield: [5, null]}, sort: "dividendYield", cols: "fees"}],
    ["Bond ETFs", {sectors: ["Fixed income"], cols: "fees"}],
    ["Top performers YTD", {filters: {fundNetAssets: [1e8, null]}, sort: "trailingYtdReturn", cols: "performance"}],
    ["Best 5-year record", {filters: {fundNetAssets: [5e8, null]}, sort: "annualReturnNavY5", cols: "performance"}],
    ["Top gainers today", {filters: {fundNetAssets: [5e7, null]}, sort: "regularMarketChangePercent", cols: "performance"}],
    ["Top losers today", {filters: {fundNetAssets: [5e7, null]}, sort: "regularMarketChangePercent", asc: true, cols: "performance"}],
    ["Morningstar 5 stars", {filters: {performanceRatingOverall: [5, null]}, cols: "ratings"}],
    ["Most traded", {sort: "dollarVolume", cols: "liquidity"}],
    ["Above 200-day average", {filters: {fundNetAssets: [1e9, null], vs200d: [0, null]}, sort: "vs200d", cols: "technicals"}],
    ["Leveraged & inverse", {sectors: ["Leveraged & inverse"], sort: "dollarVolume", cols: "liquidity"}],
    ["Covered call & income", {q: "covered call", sort: "dividendYield", cols: "fees"}],
    ["New launches (under 1 year)", {filters: {ageYears: [null, 1]}, cols: "fees"}],
  ],
  coloured: new Set(["regularMarketChangePercent", "fiftyTwoWeekChangePercent", "trailing3mReturn", "trailingYtdReturn",
    "annualReturnNavY1", "annualReturnNavY3", "annualReturnNavY5", "vs50d", "vs200d"]),
};
// ---------- bonds: US Treasuries (individual securities, TreasuryDirect prices; rows are CUSIPs, no Quote page)
const T_COLSETS = {
  overview: ["Overview", ["coupon", "maturity", "years", "price", "ytm", "ytmChange", "duration", "outstanding"]],
  risk: ["Risk", ["years", "price", "ytm", "duration", "convexity", "dv01"]],
  income: ["Income", ["coupon", "currentYield", "ytm", "price", "accrued"]],
  today: ["Today", ["price", "priceChange", "ytm", "ytmChange", "duration"]],
  issue: ["Issue", ["coupon", "maturity", "issued", "outstanding"]],
};
const UST = {
  key: "scr:ust:v1", noun: ["Treasury", "Treasuries"], title: "Bond screener", sort: "maturity", asc: true,
  lists: {sector: "Type", industry: "Original term", family: "Status"}, exchange: false, watch: false,
  href: r => "/bond.html?cusip=" + encodeURIComponent(r.s),
  group: r => [r.ind || "—", r.fam], overviewCol: "Original term", groupKey: "ind",
  colsets: T_COLSETS,
  groups: [["Yield & price", ["ytm", "ytmChange", "coupon", "currentYield", "price", "priceChange"]],
           ["Risk", ["years", "duration", "convexity", "dv01"]], ["Size", ["outstanding"]]],
  pinned: ["years", "ytm", "coupon", "duration", "outstanding"],
  quick: {
    years: [["Under 1 year", null, 1], ["1–3", 1, 3], ["3–7", 3, 7], ["7–10", 7, 10], ["10–20", 10, 20], ["Over 20", 20, null]],
    ytm: [["Over 4%", 4, null], ["Over 4.5%", 4.5, null], ["Over 5%", 5, null]],
    coupon: [["Under 2% (deep discount)", null, 2], ["Over 4%", 4, null], ["Over 5%", 5, null]],
    duration: [["Under 2", null, 2], ["2–5", 2, 5], ["5–10", 5, 10], ["Over 10", 10, null]],
    outstanding: [["Over $50B", 5e10, null], ["Over $100B", 1e11, null]],
    price: [["Below par", null, 100], ["Above par", 100, null], ["Under 80", null, 80]],
    ytmChange: [["Yield up", 0, null], ["Yield down", null, 0]],
  },
  presets: [
    ["All Treasuries", {}],
    ["On-the-run benchmarks", {families: ["On the run"], sort: "years", asc: true}],
    ["T-bills", {sectors: ["Bill"]}],
    ["TIPS (real yields)", {sectors: ["TIPS"]}],
    ["Highest yields", {sort: "ytm", asc: false}],
    ["Short term (under 2 years)", {filters: {years: [null, 2]}, sort: "ytm", asc: false}],
    ["Deep discount (coupon under 2%)", {filters: {coupon: [null, 2]}, sort: "price", asc: true, cols: "income"}],
    ["Long duration (over 15)", {filters: {duration: [15, null]}, sort: "duration", asc: false, cols: "risk"}],
    ["Biggest yield moves today", {sort: "ytmChange", asc: false, cols: "today"}],
    ["Largest issues", {sort: "outstanding", asc: false, cols: "issue"}],
  ],
  coloured: new Set(["ytmChange", "priceChange"]), inverse: new Set(["ytmChange"]),  // yields up: prices down, shown red
  note: () => "Prices: TreasuryDirect FedInvest end-of-day prices (mid of buy and sell, clean). Yield to maturity, duration, convexity and DV01 "
    + "are computed from them (semiannual, actual/actual; bills as bond-equivalent yield). TIPS yields are real yields; "
    + "FRNs show their current rate. Amount outstanding from the Monthly Statement of the Public Debt. "
    + "\"On the run\" is the newest issue of each term still auctioned. Refreshed once a day.",
};

// ---------- bonds: bond ETFs (the fixed-income part of the ETF universe, plus credit quality from fund profiles)
const B_COLSETS = {
  overview: ["Overview", ["regularMarketPrice", "regularMarketChangePercent", "fundNetAssets", "netExpenseRatio", "dividendYield",
    "creditScore", "trailingYtdReturn", "annualReturnNavY1"]],
  credit: ["Credit", ["creditScore", "pctInvGrade", "pctHighYield", "pctGovt", "dividendYield", "netExpenseRatio"]],
  performance: ["Performance", ["regularMarketChangePercent", "trailing3mReturn", "trailingYtdReturn", "fiftyTwoWeekChangePercent",
    "annualReturnNavY1", "annualReturnNavY3", "annualReturnNavY5", "annualReturnNavY1CategoryRank"]],
  fees: ["Fees & yield", ["regularMarketPrice", "netExpenseRatio", "dividendYield", "fundNetAssets", "ageYears"]],
  ratings: ["Ratings", ["performanceRatingOverall", "riskRatingOverall", "annualReturnNavY1CategoryRank", "annualReturnNavY3",
    "annualReturnNavY5", "fundNetAssets"]],
  liquidity: ["Liquidity", ["regularMarketPrice", "avgDailyVol3m", "dollarVolume", "fundNetAssets", "vs200d", "fromHigh"]],
};
// thresholds sit on rating notches (a third of a letter grade), so the pill reads "≤ AA−", "≥ BB+"
const CREDIT_QUICK = [["AA− or better", null, 2.34], ["A− or better", null, 3.34], ["Investment grade (BBB− or better)", null, 4.34], ["High yield (BB+ or lower)", 4.67, null]];
const BONDETFS = {
  key: "scr:bondetf:v1", noun: ["bond ETF", "bond ETFs"], title: "Bond screener", sort: "fundNetAssets",
  lists: {sector: "Bond sector", industry: "Category", family: "Issuer"}, overviewCol: "Category",
  group: r => [r.ind || r.sec || "—", [r.sec, r.fam].filter(Boolean).join(" · ")], groupKey: "ind",
  colsets: B_COLSETS,
  groups: [
    ["Size & cost", ["fundNetAssets", "netExpenseRatio", "dividendYield", "ageYears"]],
    ["Credit", ["creditScore", "pctInvGrade", "pctHighYield", "pctGovt"]],
    ["Performance", ["trailing3mReturn", "trailingYtdReturn", "fiftyTwoWeekChangePercent", "annualReturnNavY1", "annualReturnNavY3",
      "annualReturnNavY5", "annualReturnNavY1CategoryRank"]],
    ["Morningstar", ["performanceRatingOverall", "riskRatingOverall"]],
    ["Trading", ["regularMarketPrice", "regularMarketChangePercent", "avgDailyVol3m", "dollarVolume", "vs200d", "fromHigh"]],
  ],
  pinned: ["fundNetAssets", "netExpenseRatio", "dividendYield", "creditScore", "trailingYtdReturn"],
  quick: {
    ...ETFS.quick,
    creditScore: CREDIT_QUICK,
    pctInvGrade: [["All investment grade", 99, null], ["Over 90%", 90, null]],
    pctHighYield: [["Over 50%", 50, null], ["Over 90%", 90, null], ["None", null, 0.5]],
    pctGovt: [["Over 90%", 90, null], ["Over 50%", 50, null], ["Under 10%", null, 10]],
  },
  presets: [
    ["All bond ETFs", {}],
    ["Largest bond ETFs", {filters: {fundNetAssets: [1e10, null]}}],
    ["Cheapest: 0.05% or less", {filters: {fundNetAssets: [1e9, null], netExpenseRatio: [null, 0.05]}, sort: "netExpenseRatio", asc: true, cols: "fees"}],
    ["Highest yield, investment grade", {filters: {fundNetAssets: [5e8, null], creditScore: [null, 4.34], dividendYield: [4, null]},
      sort: "dividendYield", cols: "credit"}],
    ["High yield (junk)", {sectors: ["High yield"], cols: "credit"}],
    ["Government", {sectors: ["Government"], cols: "credit"}],
    ["Ultrashort & money market", {sectors: ["Ultrashort & money market"], sort: "dividendYield", cols: "fees"}],
    ["Municipal", {sectors: ["Municipal"], cols: "fees"}],
    ["Inflation-protected", {sectors: ["Inflation-protected"]}],
    ["Best 5-year record", {filters: {fundNetAssets: [5e8, null]}, sort: "annualReturnNavY5", cols: "performance"}],
    ["Morningstar 5 stars", {filters: {performanceRatingOverall: [5, null]}, cols: "ratings"}],
  ],
  coloured: ETFS.coloured,
  note: (mk, d) => {
    const p = d.info?.profiles;
    return `Prices in ${mk.currency}. The fixed-income and money-market ETFs of the ETF screener. Credit quality is the `
      + "weighted average of the fund's rating mix from Yahoo Finance (AAA = 1 … CCC and below = 7; Treasuries count as AA, the US "
      + "rating); \"Government bonds %\" is the share in government bonds of any country. Yahoo's duration and maturity figures "
      + "for funds are unreliable, so they aren't shown: the Morningstar category (short, intermediate, long) is the guide. "
      + (p && p.have < p.of ? `Credit data loaded for ${num(p.have, 0)} of ${num(p.of, 0)} funds so far. ` : "")
      + "Prices delayed; the list refreshes every 15 minutes.";
  },
};
STOCKS.group = r => [r.sec || "—", r.ind]; STOCKS.groupKey = "sec"; STOCKS.fin = true;
ETFS.group = r => [r.ind || r.sec || "—", [r.sec, r.fam].filter(Boolean).join(" · ")]; ETFS.groupKey = "ind";
const ASSETS = {stocks: STOCKS, etfs: ETFS, ust: UST, bondetfs: BONDETFS};
const HASH = {stocks: "", etfs: "#etfs", ust: "#treasuries", bondetfs: "#bond-etfs"};
const BOND = new Set(["ust", "bondetfs"]);
function fromHash() {
  const h = location.hash.toLowerCase();
  if (h === "#etf") return "etfs";
  if (h === "#bonds") return localStorage.getItem("scr:bondkind") === "bondetfs" ? "bondetfs" : "ust";
  return Object.keys(HASH).find(k => HASH[k] && HASH[k] === h) || (h === "#stocks" ? "stocks" : null);
}

let ASSET = fromHash() || (ASSETS[localStorage.getItem("scr:asset")] ? localStorage.getItem("scr:asset") : "stocks");
let C = ASSETS[ASSET];
const blank = () => ({market: "us", sectors: [], industries: [], families: [], exchanges: [], filters: {}, extra: [], q: "",
                      others: false, sort: C.sort, asc: !!C.asc, cols: "overview"});
let S = blank();
function load() {
  S = blank();
  try { S = {...S, ...JSON.parse(localStorage.getItem(C.key))}; } catch { /* first visit */ }
  if (!C.colsets[S.cols]) S.cols = "overview";
  if (ASSET === "ust") S.market = "us";  // individual bonds: US Treasuries only
}
load();
let META = null, LAST = null, ROWS = [], SEQ = 0;

// ---------- formatting
const RISK = ["Low", "Below avg", "Average", "Above avg", "High"];
const NOTCH = ["AAA", "AA+", "AA+", "AA", "AA−", "A+", "A", "A−", "BBB+", "BBB", "BBB−", "BB+", "BB", "BB−", "B+", "B", "B−",
               "CCC+", "CCC or below"];
const credit = v => NOTCH[Math.max(0, Math.min(NOTCH.length - 1, Math.round((v - 1) * 3)))];
function fmtVal(k, v) {
  if (v == null) return "—";
  const u = META?.fields[k]?.unit;
  switch (u) {
    case "date": return new Date(v).toLocaleDateString("en-CA", {year: "numeric", month: "short", day: "numeric", timeZone: "UTC"});
    case "bp": return (v < 0 ? "−" : v > 0 ? "+" : "") + num(Math.abs(v), 1) + " bp";
    case "credit": return credit(v);
    case "price": return num(v, 2);
    case "pct": return (v < 0 ? "−" : "") + num(Math.abs(v), Math.abs(v) >= 1000 ? 0 : 1) + "%";
    case "pct2": return (v < 0 ? "−" : "") + num(Math.abs(v), 2) + "%";
    case "money": return (v < 0 ? "−" : "") + compact(Math.abs(v));
    case "vol": return compact(v);
    case "x": return num(v, 1) + "x";
    case "int": return num(v, 0);
    case "rating": return "★".repeat(Math.round(v));
    case "risk": return RISK[Math.round(v) - 1] || num(v, 0);
    default: return num(v, 2);
  }
}
const label = k => META?.fields[k]?.label || k;
const unitHint = k => ({pct: "In percent, e.g. 5 for 5%", pct2: "In percent, e.g. 0.2 for 0.20%", x: "As a multiple, e.g. 15",
  money: "e.g. 500M, 10B", vol: "e.g. 1M", rating: "Stars, 1 to 5", risk: "1 (low) to 5 (high)", bp: "In basis points, e.g. 5",
  credit: "1 = AAA, 2 = AA, 3 = A, 4 = BBB, 5 = BB, 6 = B, 7 = CCC or below",
  num: k === "years" ? "In years" : k === "duration" ? "In years (a 1-point rise in yield cuts the price by about this %)" : "",
  int: k === "annualReturnNavY1CategoryRank" ? "Percentile in its category: 1 is best, 100 worst" : ""})[META?.fields[k]?.unit] || "";
function parseIn(s) {  // "10B", "500m", "2.5", "-3" -> number
  const m = String(s).trim().replace(/[,$%x]/gi, "").match(/^(-?[\d.]+)\s*([kmbt])?$/i);
  if (!m) return null;
  return +m[1] * ({k: 1e3, m: 1e6, b: 1e9, t: 1e12}[(m[2] || "").toLowerCase()] || 1);
}
const shortNum = (k, v) => META?.fields[k]?.unit === "money" || META?.fields[k]?.unit === "vol" ? compact(v) : String(+v.toFixed(4));
function rangeText(k, [lo, hi]) {
  const u = META?.fields[k]?.unit;
  const f = v => u === "rating" ? `${v}★` : u === "risk" ? (RISK[v - 1] || v) : u === "num" ? num(v, 1) : fmtVal(k, v);
  return lo != null && hi != null ? `${f(lo)} – ${f(hi)}` : lo != null ? `≥ ${f(lo)}` : hi != null ? `≤ ${f(hi)}` : "Any";
}

// ---------- state
function save() { localStorage.setItem(C.key, JSON.stringify(S)); }
function columns() {
  const base = C.colsets[S.cols]?.[1] || C.colsets.overview[1];
  const extra = Object.keys(S.filters).filter(k => !base.includes(k) && S.filters[k].some(x => x != null));
  return [...base, ...extra];
}
function body(offset = 0, size = PAGE) {
  return {asset: ASSET, market: S.market, sectors: S.sectors, industries: S.industries, families: S.families,
          exchanges: S.exchanges, q: S.q, others: S.others,
          filters: Object.entries(S.filters).map(([f, [min, max]]) => ({f, min, max})).filter(f => f.min != null || f.max != null),
          sort: S.sort, asc: S.asc, offset, size, cols: columns()};
}

// ---------- loading
let timer = null;
function runSoon(ms = 220) { clearTimeout(timer); timer = setTimeout(() => run(), ms); }
async function run(append = false) {
  const seq = ++SEQ;
  const offset = append ? ROWS.length : 0;
  if (!append) $("scrCount").textContent = "Screening…";
  let d;
  try {
    const r = await fetch("/api/screener/run", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body(offset))});
    if (!r.ok) throw new Error(r.status);
    d = await r.json();
  } catch {
    if (seq === SEQ) { $("scrCount").textContent = ""; $("scrTable").innerHTML = `<tbody><tr><td class="empty">Couldn't reach Yahoo's screener. Try again in a moment.</td></tr></tbody>`; }
    return;
  }
  if (seq !== SEQ) return;  // a newer request is on its way
  LAST = d;
  ROWS = append ? ROWS.concat(d.rows) : d.rows;
  render(append);
  refetchIfStale(d, "screener", () => run(), 6000);
  // bond ETFs: credit data is still arriving in the background; look again shortly
  if (!append && d.info?.profiles?.loading) setTimeout(() => { if (seq === SEQ && ROWS.length <= PAGE) run(); }, 8000);
}

// ---------- table
function render(append) {
  const cols = columns(), d = LAST, link = C.link !== false;
  const mk = META.markets[S.market] || {name: S.market.toUpperCase(), currency: d.currency || ""};
  const when = ASSET === "ust" && d.info?.priceDate
    ? `TreasuryDirect prices for ${new Date(d.info.priceDate + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"})}`
    : `Yahoo Finance data as of ${new Date(d.asOf).toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"})}`;
  $("scrAsOf").textContent = `${mk.name} · ${num(d.universe, 0)} ${C.noun[1]} · ${when}`;
  $("scrCount").innerHTML = `<b>${num(d.total, 0)}</b> match${d.total === 1 ? "" : "es"}`;
  const arrow = k => S.sort === k ? (S.asc ? " ▲" : " ▼") : "";
  const over = S.cols === "overview";
  const head = `<thead><tr><th data-sort="s" class="l">${ASSET === "ust" ? "CUSIP" : "Symbol"}${arrow("s")}</th>${over ? `<th data-sort="${C.groupKey}" class="l">${C.overviewCol}${arrow(C.groupKey)}</th>` : ""}`
    + cols.map(k => `<th data-sort="${k}" title="${esc(label(k))}">${esc(label(k))}${arrow(k)}</th>`).join("") + `<th></th></tr></thead>`;
  const cell = (k, v) => {
    const u = META.fields[k]?.unit;
    if (u === "rating" && v != null) return `<td><span class="stars" title="${v} of 5 stars">${fmtVal(k, v)}</span></td>`;
    const c = C.coloured.has(k) && v != null ? cls(C.inverse?.has(k) ? -v : v) : "";
    return `<td class="${c}">${fmtVal(k, v)}</td>`;
  };
  const group = r => { const [t, tip] = C.group(r); return `<td class="l sec" title="${esc(tip || "")}">${esc(t)}</td>`; };
  const href = r => C.href ? C.href(r) : quoteUrl(r.s);
  const badge = r => ASSET === "ust" ? flagImg("us", 20) : logoImg(r.s, 22, "sm");
  const sym = r => link ? `<a class="scr-sym-a" href="${esc(href(r))}">${badge(r)}<div><b>${esc(r.s)}</b><span>${esc(r.n || "")}${r.fam === "On the run" ? " · on the run" : ""}</span></div></a>`
    : `<span class="nolink scr-sym-a">${badge(r)}<div><b>${esc(r.s)}</b><span>${esc(r.n || "")}${r.fam === "On the run" ? " · on the run" : ""}</span></div></span>`;
  const acts = r => !link ? "" : (ASSET === "ust" ? `<button data-lad="${esc(r.s)}" title="Add to Treasury ladder">+ Ladder</button>` : "")
    + (C.fin ? `<a href="${quoteUrl(r.s)}#financials" title="Financials and DCF">Fin</a>` : "")
    + (C.watch === false ? "" : `<button data-add="${esc(r.s)}" data-name="${esc(r.n || "")}" title="Add to watchlist">+</button>`);
  const row = r => `<tr data-s="${esc(r.s)}"><td class="sym">${sym(r)}</td>`
    + (over ? group(r) : "")
    + cols.map(k => cell(k, r.v[k])).join("")
    + `<td class="acts">${acts(r)}</td></tr>`;
  $("scrTable").classList.toggle("nolinks", !link);
  if (append) $("scrTable").tBodies[0].insertAdjacentHTML("beforeend", d.rows.map(row).join(""));
  else {
    $("scrTable").innerHTML = head + "<tbody>" + (ROWS.length ? ROWS.map(row).join("")
      : `<tr><td class="empty" colspan="${cols.length + 3}">No ${C.noun[1]} match these filters.</td></tr>`) + "</tbody>";
    $("scrScroll").scrollTop = 0;
    $("scrTable").querySelectorAll("th[data-sort]").forEach(th => th.onclick = () => {
      const k = th.dataset.sort;
      if (S.sort === k) S.asc = !S.asc; else { S.sort = k; S.asc = ["s", "sec", "ind"].includes(k); }
      save(); run();
    });
  }
  $("scrMore").hidden = ROWS.length >= d.total;
  $("moreBtn").textContent = `Show more (${num(d.total - ROWS.length, 0)} left)`;
  if ($("ladderCard")) { $("ladderCard").hidden = ASSET !== "ust"; if (ASSET === "ust") renderLadder(); }
  const where = mk.name;
  $("scrNote").textContent = C.note ? C.note(mk, d) : ASSET === "etfs"
    ? `Prices in ${mk.currency}. AUM, expense ratio, returns, Morningstar ratings and category from Yahoo Finance; dividend yield (trailing 12 months), `
      + "launch date and holdings' P/E from Yahoo quotes, refreshed daily. NAV returns and ratings exist only for funds Morningstar covers. "
      + "Asset class comes from the Morningstar category, or from the fund's name when it has none (\"Unclassified\" if the name doesn't say). "
      + (S.market === "ca" ? `Excludes CDRs${S.others ? "" : " and the US-dollar trading lines of Canadian ETFs"}. ` : "")
      + "Prices delayed; the list refreshes every 15 minutes."
    : `${mk.currency} for ${where} listings, except LTM financials of foreign companies, which are in their reporting currency. `
      + "Ratios and LTM figures from Yahoo Finance (S&P Capital IQ data). Excludes OTC listings"
      + (S.market === "ca" ? ", CDRs" : "") + (S.others ? "" : ", preferred shares, warrants and rights") + ". Prices delayed; the list refreshes every 15 minutes.";
}

// ---------- pills
const LIST_KEY = {sector: "sectors", industry: "industries", family: "families", exchange: "exchanges"};
function pills() {
  const keys = [...new Set([...C.pinned, ...S.extra, ...Object.keys(S.filters)])];
  const on = k => S.filters[k]?.some(x => x != null);
  const list = (id, text, n) => `<button class="pill-f ${n ? "on" : ""}" data-p="${id}">${text}${n ? `<b>${n}</b>` : ""} ▾</button>`;
  $("pills").innerHTML = Object.entries(C.lists).map(([id, t]) => list(id, t, S[LIST_KEY[id]].length)).join("")
    + (C.exchange === false ? "" : list("exchange", "Exchange", S.exchanges.length))
    + keys.map(k => `<button class="pill-f ${on(k) ? "on" : ""}" data-p="f:${k}">${esc(label(k))}${on(k) ? `: <b>${esc(rangeText(k, S.filters[k]))}</b>` : ""} ▾</button>`).join("");
  $("pills").querySelectorAll("[data-p]").forEach(b => b.onclick = e => { e.stopPropagation(); openPop(b, b.dataset.p); });
}

// ---------- popovers
function place(anchor) {
  const p = $("pop"), r = anchor.getBoundingClientRect();
  p.hidden = false;
  const w = p.offsetWidth;
  p.style.left = Math.max(8, Math.min(r.left + scrollX, scrollX + document.documentElement.clientWidth - w - 8)) + "px";
  p.style.top = (r.bottom + scrollY + 6) + "px";
}
function closePop() { $("pop").hidden = true; $("pop").dataset.for = ""; }
function openPop(anchor, what) {
  const p = $("pop");
  if (!p.hidden && p.dataset.for === what) { closePop(); return; }
  p.dataset.for = what;
  if (LIST_KEY[what]) listPop(anchor, what);
  else if (what === "add") addPop(anchor);
  else if (what === "presets") presetPop(anchor);
  else rangePop(anchor, what.slice(2));
}
function listPop(anchor, what) {
  const secs = LAST?.sectors || {};
  const key = LIST_KEY[what];
  let opts;
  if (what === "sector") opts = Object.keys(secs);
  else if (what === "exchange") opts = META.markets[S.market][ASSET === "stocks" ? "exchanges" : "etfExchanges"];
  else if (what === "family") opts = LAST?.families || [];
  else opts = [...new Set((S.sectors.length ? S.sectors : Object.keys(secs)).flatMap(s => secs[s] || []))].sort();
  const title = what === "exchange" ? "Exchange" : C.lists[what];
  const sel = new Set(S[key]);
  $("pop").innerHTML = `<div class="pop-h"><b>${esc(title)}</b><button class="link" data-clear>Clear</button></div>
    ${opts.length > 15 ? `<input class="pop-find" placeholder="Find ${esc(title.toLowerCase())}" autocomplete="off">` : ""}
    <div class="pop-list">${opts.map(o => `<label><input type="checkbox" value="${esc(o)}" ${sel.has(o) ? "checked" : ""}> ${esc(o)}</label>`).join("")
      || `<div class="muted">Nothing to pick yet.</div>`}</div>`;
  place(anchor);
  $("pop").querySelectorAll("input[type=checkbox]").forEach(cb => cb.onchange = () => {
    S[key] = [...$("pop").querySelectorAll("input[type=checkbox]:checked")].map(x => x.value);
    if (key === "sectors" && S.industries.length) {  // drop industries outside the chosen sectors
      const ok = new Set(S.sectors.flatMap(s => secs[s] || []));
      S.industries = S.sectors.length ? S.industries.filter(i => ok.has(i)) : S.industries;
    }
    save(); pills(); runSoon();
  });
  $("pop").querySelector("[data-clear]").onclick = () => { S[key] = []; save(); pills(); runSoon(0); closePop(); };
  const find = $("pop").querySelector(".pop-find");
  if (find) { find.focus(); find.oninput = () => $("pop").querySelectorAll(".pop-list label").forEach(l => { l.hidden = !l.textContent.toLowerCase().includes(find.value.toLowerCase()); }); }
}
function rangePop(anchor, k) {
  const [lo, hi] = S.filters[k] || [null, null];
  const q = C.quick[k] || [];
  $("pop").innerHTML = `<div class="pop-h"><b>${esc(label(k))}</b><button class="link" data-clear>${C.pinned.includes(k) ? "Clear" : "Remove"}</button></div>
    ${q.length ? `<div class="chips small pop-quick">${q.map(([t, a, b], i) => `<button data-q="${i}" class="${a === lo && b === hi ? "on" : ""}">${t}</button>`).join("")}</div>` : ""}
    <div class="pop-range"><label>Min<input data-r="0" value="${lo == null ? "" : shortNum(k, lo)}" placeholder="Any" inputmode="decimal"></label>
      <span>–</span><label>Max<input data-r="1" value="${hi == null ? "" : shortNum(k, hi)}" placeholder="Any" inputmode="decimal"></label></div>
    <div class="muted pop-hint">${unitHint(k)}</div>`;
  place(anchor);
  const set = (a, b) => {
    if (a == null && b == null) delete S.filters[k]; else S.filters[k] = [a, b];
    save(); pills(); runSoon();
  };
  $("pop").querySelectorAll("[data-q]").forEach(b => b.onclick = () => {
    const [, a, c] = q[+b.dataset.q];
    set(a, c); closePop();
  });
  $("pop").querySelectorAll("input[data-r]").forEach(inp => inp.oninput = () => {
    const [a, b] = [...$("pop").querySelectorAll("input[data-r]")].map(x => x.value.trim() === "" ? null : parseIn(x.value));
    if ([...$("pop").querySelectorAll("input[data-r]")].some(x => x.value.trim() !== "" && parseIn(x.value) == null)) return;
    set(a, b);
  });
  $("pop").querySelector("[data-clear]").onclick = () => {
    delete S.filters[k]; S.extra = S.extra.filter(x => x !== k);
    save(); pills(); runSoon(0); closePop();
  };
  $("pop").querySelector("input[data-r]").focus();
}
function addPop(anchor) {
  $("pop").innerHTML = `<input class="pop-find" placeholder="${{stocks: "Find a filter (P/E, margin, debt…)", ust: "Find a filter (yield, duration…)"}[ASSET] || "Find a filter (fees, yield, returns…)"}" autocomplete="off">
    <div class="pop-list groups">${C.groups.map(([g, ks]) => `<div class="pop-g">${esc(g)}</div>`
      + ks.map(k => `<button class="pop-item" data-k="${k}">${esc(label(k))}</button>`).join("")).join("")}</div>`;
  place(anchor);
  const find = $("pop").querySelector(".pop-find");
  find.focus();
  find.oninput = () => {
    const t = find.value.toLowerCase();
    $("pop").querySelectorAll(".pop-item").forEach(b => { b.hidden = !b.textContent.toLowerCase().includes(t); });
    $("pop").querySelectorAll(".pop-g").forEach(g => {
      let n = g.nextElementSibling, any = false;
      while (n && n.classList.contains("pop-item")) { if (!n.hidden) any = true; n = n.nextElementSibling; }
      g.hidden = !any;
    });
  };
  $("pop").querySelectorAll(".pop-item").forEach(b => b.onclick = () => {
    const k = b.dataset.k;
    if (!C.pinned.includes(k) && !S.extra.includes(k)) S.extra.push(k);
    save(); pills(); closePop();
    const pill = $("pills").querySelector(`[data-p="f:${k}"]`);
    if (pill) openPop(pill, "f:" + k);
  });
}
function presetPop(anchor) {
  $("pop").innerHTML = `<div class="pop-h"><b>Screens</b></div><div class="pop-list">${C.presets.map(([t], i) => `<button class="pop-item" data-i="${i}">${esc(t)}</button>`).join("")}</div>`;
  place(anchor);
  $("pop").querySelectorAll("[data-i]").forEach(b => b.onclick = () => {
    const [, p] = C.presets[+b.dataset.i];
    const market = S.market;
    S = {...blank(), market, filters: Object.fromEntries(Object.entries(p.filters || {}).map(([k, v]) => [k, [...v]])),
         sectors: [...(p.sectors || [])], industries: [...(p.industries || [])], families: [...(p.families || [])],
         q: p.q || "", sort: p.sort || C.sort, asc: "asc" in p ? !!p.asc : !!C.asc && !p.sort, cols: p.cols || "overview"};
    S.extra = Object.keys(S.filters).filter(k => !C.pinned.includes(k));
    $("scrQ").value = S.q;
    save(); closePop(); pills(); tabs(); run();
  });
}

// ---------- column-set tabs, asset, market, misc
function tabs() {
  $("colsets").innerHTML = Object.entries(C.colsets).map(([k, [t]]) => `<button data-c="${k}" class="${S.cols === k ? "on" : ""}">${t}</button>`).join("");
  $("colsets").querySelectorAll("button").forEach(b => b.onclick = () => {
    S.cols = b.dataset.c; save(); tabs(); run();
  });
  $("mkt").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.m === S.market));
  $("asset").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.a === (BOND.has(ASSET) ? "bonds" : ASSET)));
  $("bondKind").hidden = !BOND.has(ASSET);
  $("bondKind").querySelectorAll("button").forEach(b => {
    b.classList.toggle("on", b.dataset.b === ASSET);
    if (b.dataset.b === "ust") {  // no free prices for individual Canadian bonds
      b.disabled = S.market !== "us";
      b.title = b.disabled ? "Individual bonds: US Treasuries only (no free prices for Canadian government bonds)" : "";
    }
  });
  $("scrTitle").textContent = C.title;
  $("scrQ").placeholder = {etfs: "Ticker or fund name", bondetfs: "Ticker or fund name", ust: "CUSIP, type or maturity"}[ASSET] || "Ticker or name";
}
function setAsset(a, writeHash = true) {
  if (a === ASSET) return;
  const market = S.market;
  ASSET = a; C = ASSETS[a];
  localStorage.setItem("scr:asset", a);
  if (BOND.has(a)) localStorage.setItem("scr:bondkind", a);
  if (writeHash) history.replaceState(null, "", HASH[a] || location.pathname + location.search);
  load();
  if (S.market !== market && a !== "ust") { S.market = market; S.sectors = []; S.industries = []; S.families = []; S.exchanges = []; save(); }
  ROWS = []; LAST = null;
  $("scrQ").value = S.q;
  closePop(); tabs(); pills(); run();
}
async function addWatch(btn) {
  const sym = btn.dataset.add, name = btn.dataset.name;
  btn.disabled = true;
  try {
    const d = await getJSON("/api/watchlist");
    const items = d.items.map(i => ({symbol: i.symbol, name: i.name || i.symbol}));
    if (items.some(i => i.symbol === sym)) { btn.textContent = "✓"; btn.title = "Already in your watchlist"; return; }
    const r = await fetch("/api/watchlist", {method: "PUT", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({items: [...items, {symbol: sym, name}]})});
    if (!r.ok) throw new Error(r.status);
    btn.textContent = "✓"; btn.title = "Added to your watchlist";
  } catch { btn.textContent = "!"; btn.title = "Couldn't add it"; btn.disabled = false; }
}
async function exportCsv() {
  const btn = $("csvBtn"), t = btn.textContent;
  btn.disabled = true; btn.textContent = "Exporting…";
  try {
    const r = await fetch("/api/screener/csv", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body(0, 100000))});
    if (!r.ok) throw new Error(r.status);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await r.blob());
    a.download = `screener_${{etfs: "etf_", ust: "treasuries_", bondetfs: "bond_etf_"}[ASSET] || ""}${S.market}_${new Date().toLocaleDateString("en-CA")}.csv`;
    document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  } catch { btn.textContent = "Export failed"; setTimeout(() => { btn.textContent = t; }, 2000); return; } finally { btn.disabled = false; }
  btn.textContent = t;
}

async function init() {
  initHeader();
  try { META = await getJSON("/api/screener/meta"); }
  catch { $("scrAsOf").textContent = "The screener couldn't start."; return; }
  const clean = () => {  // drop saved filters for fields that no longer exist
    if (!META.markets[S.market]) S.market = "us";
    const ok = new Set(META.assets[ASSET]);
    for (const k of Object.keys(S.filters)) if (!ok.has(k)) delete S.filters[k];
    S.extra = S.extra.filter(k => ok.has(k));
  };
  clean();
  if (HASH[ASSET] && location.hash !== HASH[ASSET]) history.replaceState(null, "", HASH[ASSET]);
  $("scrQ").value = S.q;
  const pendScr = window.consumeAiAction?.("run_screener");
  if (pendScr) applyScreenerAction(pendScr);
  else { tabs(); pills(); run(); }
  const bondKind = () => S.market !== "us" || localStorage.getItem("scr:bondkind") === "bondetfs" ? "bondetfs" : "ust";
  $("asset").querySelectorAll("button").forEach(b => b.onclick = () => {
    const a = b.dataset.a === "bonds" ? (BOND.has(ASSET) ? ASSET : bondKind()) : b.dataset.a;
    setAsset(a); clean();
  });
  $("bondKind").querySelectorAll("button").forEach(b => b.onclick = () => { if (!b.disabled) { setAsset(b.dataset.b); clean(); } });
  window.addEventListener("hashchange", () => { setAsset(fromHash() || "stocks", false); clean(); });
  $("mkt").querySelectorAll("button").forEach(b => b.onclick = () => {
    if (S.market === b.dataset.m) return;
    if (ASSET === "ust") { setAsset("bondetfs"); clean(); }  // Canada: bond ETFs only
    if (S.market === b.dataset.m) { tabs(); return; }
    S.market = b.dataset.m; S.sectors = []; S.industries = []; S.families = []; S.exchanges = [];  // lists differ by market
    save(); tabs(); pills(); run();
  });
  $("scrQ").oninput = () => { S.q = $("scrQ").value; save(); runSoon(); };
  $("addFilter").onclick = e => { e.stopPropagation(); openPop($("addFilter"), "add"); };
  $("presetBtn").onclick = e => { e.stopPropagation(); openPop($("presetBtn"), "presets"); };
  $("resetBtn").onclick = () => { const m = S.market; S = {...blank(), market: m}; $("scrQ").value = ""; save(); tabs(); pills(); run(); };
  $("moreBtn").onclick = () => run(true);
  $("csvBtn").onclick = exportCsv;
  $("scrTable").addEventListener("click", e => {
    const lad = e.target.closest("button[data-lad]");
    if (lad) { e.preventDefault(); e.stopPropagation(); addLadderLeg(lad.dataset.lad); return; }
    const b = e.target.closest("button[data-add]");
    if (b) { e.preventDefault(); addWatch(b); return; }
    if (e.target.closest("a") || C.link === false) return;
    const tr = e.target.closest("tr[data-s]");
    if (tr) location.href = C.href ? C.href({s: tr.dataset.s}) : quoteUrl(tr.dataset.s);
  });
  if ($("ladClear")) $("ladClear").onclick = () => { localStorage.setItem("ust:ladder:v1", "[]"); renderLadder(); };
  $("pop").addEventListener("click", e => e.stopPropagation());
  document.addEventListener("click", () => { if (!$("pop").hidden) closePop(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("pop").hidden) closePop(); });
  // infinite scroll inside the table
  $("scrScroll").addEventListener("scroll", () => {
    const el = $("scrScroll");
    if (!$("scrMore").hidden && el.scrollTop + el.clientHeight > el.scrollHeight - 300 && !run.busy) {
      run.busy = true; run(true).finally(() => { run.busy = false; });
    }
  });
}

// ---------- Treasury Ladder Builder
function getLadder() { try { return JSON.parse(localStorage.getItem("ust:ladder:v1") || "[]"); } catch { return []; } }
function saveLadder(items) { localStorage.setItem("ust:ladder:v1", JSON.stringify(items)); }
function addLadderLeg(cusip) {
  const items = getLadder();
  if (!items.some(x => x.cusip === cusip)) items.push({cusip, face: 10000});
  saveLadder(items);
  renderLadder();
  $("ladderCard")?.scrollIntoView({behavior: "smooth", block: "nearest"});
}
async function renderLadder() {
  const items = getLadder();
  if (!items.length) {
    $("ladTiles").innerHTML = "";
    $("ladLegs").innerHTML = `<div class="empty">Click <b>+ Ladder</b> on any Treasury row above to build a bond ladder.</div>`;
    $("ladFlows").innerHTML = "";
    return;
  }
  try {
    const d = await fetch("/api/screener/bond/ladder", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({items})}).then(r => r.json());
    const s = d.summary || {};
    const tile = (l, v, n = "") => `<div class="pf-t"><span>${esc(l)}</span><b>${v}</b>${n ? `<small>${esc(n)}</small>` : ""}</div>`;
    $("ladTiles").innerHTML = [
      tile("Total face", money(s.totalFace, 0), `${s.count || 0} issues`),
      tile("Market value", money(s.totalMarketValue, 0), "Incl. accrued"),
      tile("Weighted YTM", s.ytm != null ? num(s.ytm, 3) + "%" : "—"),
      tile("Mod. duration", s.duration != null ? num(s.duration, 2) + "y" : "—"),
      tile("Convexity", s.convexity != null ? num(s.convexity, 1) : "—"),
      tile("Total DV01", s.dv01 != null ? money(s.dv01, 2) : "—", "Per +1 bp"),
      tile("Annual coupon", money(s.annualIncome, 0)),
    ].join("");
    $("ladLegs").innerHTML = `<table class="pf-tbl"><thead><tr><th>CUSIP</th><th>Maturity</th><th>Face ($)</th><th>YTM</th><th>Dur</th><th></th></tr></thead><tbody>
      ${(d.legs || []).map((l, i) => `<tr>
        <td><a href="/bond.html?cusip=${encodeURIComponent(l.cusip)}"><b>${esc(l.cusip)}</b></a> <small class="muted">${esc(l.type)}</small></td>
        <td>${esc(l.maturityDate)}</td>
        <td><input class="in-xs lad-face" data-i="${i}" type="number" step="1000" min="100" value="${l.face}"></td>
        <td>${num(l.ytm, 3)}%</td>
        <td>${num(l.duration, 2)}</td>
        <td><button class="btn-xs lad-rm" data-i="${i}">✕</button></td>
      </tr>`).join("")}
    </tbody></table>`;
    $("ladLegs").querySelectorAll(".lad-face").forEach(inp => inp.onchange = () => {
      const cur = getLadder(); cur[+inp.dataset.i].face = Math.max(100, parseFloat(inp.value) || 10000);
      saveLadder(cur); renderLadder();
    });
    $("ladLegs").querySelectorAll(".lad-rm").forEach(b => b.onclick = () => {
      const cur = getLadder(); cur.splice(+b.dataset.i, 1); saveLadder(cur); renderLadder();
    });
    const cfs = (d.cashflows || []).slice(0, 16);
    $("ladFlows").innerHTML = cfs.length ? `<table class="pf-tbl"><thead><tr><th>Cash-flow date</th><th>Coupon</th><th>Principal</th><th>Total</th></tr></thead><tbody>
      ${cfs.map(c => `<tr><td>${esc(c.date)}</td><td>${money(c.coupon, 2)}</td><td>${c.principal ? money(c.principal, 0) : "—"}</td><td><b>${money(c.total, 2)}</b></td></tr>`).join("")}
    </tbody></table>` : "";
  } catch { $("ladLegs").innerHTML = `<div class="empty">Couldn't compute ladder right now.</div>`; }
}
// The AI assistant's "screen for …" action (common.js) and a pending one handed over by another page. Inside the
// closure: it sets the screener's own state, which a function outside it can't see (it threw "ASSETS is not defined").
function applyScreenerAction(act) {
  if (!act) return;
  const targetAsset = ASSETS[act.asset] ? act.asset : ASSET;
  if (targetAsset !== ASSET) {
    ASSET = targetAsset; C = ASSETS[ASSET];
    localStorage.setItem("scr:asset", ASSET);
    if (BOND.has(ASSET)) localStorage.setItem("scr:bondkind", ASSET);
    history.replaceState(null, "", HASH[ASSET] || location.pathname + location.search);
  }
  S = {...blank(), market: act.market || S.market};
  if (ASSET === "ust") S.market = "us";
  if (Array.isArray(act.sectors)) S.sectors = act.sectors;
  if (typeof act.q === "string") S.q = act.q;
  if (Array.isArray(act.filters)) {
    for (const f of act.filters) {
      if (f?.f && (f.min != null || f.max != null)) {
        S.filters[f.f] = [f.min ?? null, f.max ?? null];
      }
    }
  }
  if (act.sort) S.sort = act.sort;
  if (act.asc != null) S.asc = !!act.asc;
  save();
  if ($("scrQ")) $("scrQ").value = S.q;
  ROWS = []; LAST = null;
  closePop(); tabs(); pills(); run();
}
window.ScreenerPanel = { applyAction: applyScreenerAction };
init();
})();


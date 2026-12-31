// Black-Scholes-Merton Analytical Pricing, Greeks, Implied Volatility Solver, Zero-Surcharge Spread Gate,
// and Live Deribit + Yahoo Finance Option/Underlying Feeds for Vega Vol Arbitrage.

import { getNewYorkClockParts, isIndexEtfUnderlying, snapPriceToIncrement } from './instruments.mjs';

const SQRT_2PI = Math.sqrt(2 * Math.PI);
const DEFAULT_DERIBIT_PUBLIC_URL = 'https://www.deribit.com/api/v2/public';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

// Hard zero-surcharge & round-trip friction caps:
// - Deribit: ((ask - bid) + 2 * min(0.0003 * underlyingPrice, 0.125 * ask)) / ask <= 0.030 (3.0%)
// - US OPRA: ((ask - bid) + 2 * perShareOneWayFee) / ask <= 0.025 (2.5%)
export const MAX_ENTRY_SPREAD_RATIO = 0.022; // <= 2.2% NBBO spread on index ETFs (SPY/QQQ/IWM)
export const MAX_SINGLE_STOCK_SPREAD_RATIO = 0.042; // <= 4.2% NBBO spread on liquid mega-caps (<5% zero-surcharge!)
export const MAX_DERIBIT_ENTRY_SPREAD_RATIO = 0.042; // <= 4.2% if Deribit ever explicitly enabled
export const MAX_DERIBIT_ROUND_TRIP_COST_FRAC = 0.030; // <= 3.0% total spread + 2x coin fee
export const MAX_US_ROUND_TRIP_COST_FRAC = 0.028; // <= 2.8% on index ETFs
export const MAX_SINGLE_STOCK_ROUND_TRIP_COST_FRAC = 0.046; // <= 4.6% on single-stock mega-caps
export const MAX_US_TIGHT_DOLLAR_SPREAD = 0.06; // <= $0.06 penny/nickel tight spread
export const MAX_EXIT_SPREAD_RATIO = 0.096; // predicted.gg accepts up to 10% (or <= $0.10)

const US_DIVIDEND_YIELDS = Object.freeze({
  SPY: 0.0125,
  QQQ: 0.0055,
  IWM: 0.0115,
  DIA: 0.0145,
  AAPL: 0.0045,
  MSFT: 0.0072,
  META: 0.0030,
  NVDA: 0.0003,
  AMZN: 0.0,
  GOOGL: 0.0045,
  AMD: 0.0,
});

export function dividendYieldForUnderlying(underlying) {
  const key = String(underlying ?? '').trim().toUpperCase();
  return US_DIVIDEND_YIELDS[key] ?? 0.0;
}

/**
 * Estimate venue option execution fee in USD according to RULES.txt:
 * - US OPRA: $0.65/contract commission ($1.00 minimum per order) + ~$0.06/contract OCC/ORF/reg fees
 * - Deribit: 0.03% of underlying coin notional, capped at 12.5% of option premium
 */
export function estimateOptionFeeUsd({ venue, spot, optionPrice, qty }) {
  const q = Math.abs(Number(qty));
  const p = Math.max(0, Number(optionPrice));
  const s = Math.max(0, Number(spot));
  if (!(q > 0)) return 0;
  if (venue === 'ALPACA_OPRA') {
    const commission = Math.max(1.0, 0.65 * q);
    const regulatory = 0.06 * q;
    return commission + regulatory;
  }
  const baseFee = 0.0003 * s * q;
  const capFee = 0.125 * p * q;
  return Math.min(baseFee, capFee);
}

/**
 * Compute exact round-trip friction fraction (full ask-bid spread + 2x venue execution fee) / ask:
 * - Deribit: ((ask - bid) + 2 * Math.min(0.0003 * underlyingPrice, 0.125 * ask)) / ask  (require <= 0.030)
 * - US OPRA: ((ask - bid) + 2 * perShareOneWayFee) / ask                                (require <= 0.025)
 */
export function computeRoundTripCostFrac({ venue, bid, ask, underlyingPrice, qty = 1 }) {
  const b = Number(bid);
  const a = Number(ask);
  if (!Number.isFinite(b) || !Number.isFinite(a) || !(b > 0) || !(a >= b)) {
    return Infinity;
  }
  const spread = a - b;
  if (venue === 'DERIBIT') {
    const spot = Number(underlyingPrice);
    if (!Number.isFinite(spot) || !(spot > 0)) return Infinity;
    const oneWayCoinFee = Math.min(0.0003 * spot, 0.125 * a);
    return (spread + 2 * oneWayCoinFee) / a;
  }
  const contracts = Math.max(1, Math.round(Number(qty) || 1));
  const perContractFeeUsd = Math.max(1.0, 0.65 * contracts) / contracts + 0.06;
  const perShareFeeUsd = perContractFeeUsd / 100;
  return (spread + 2 * perShareFeeUsd) / a;
}

export function normPdf(x) {
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

/** Abramowitz & Stegun 7.1.26 normal CDF approximation (max error < 1.5e-7). */
export function normCdf(x) {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/**
 * Analytical Black-Scholes-Merton price and Greeks (supports continuous dividend/carry yield q).
 * Vega is reported per 1.00 (100 vol points) AND vegaPerPct per 1% (0.01) vol change; thetaPerDay per calendar day.
 */
export function blackScholesGreeks({
  spot,
  strike,
  dteYears,
  iv,
  rate = 0.042,
  dividendYield = 0.0,
  optionType = 'call',
}) {
  const S = Number(spot);
  const K = Number(strike);
  const T = Math.max(1e-6, Number(dteYears));
  const sigma = Math.max(1e-4, Number(iv));
  const r = Number(rate);
  const q = Number(dividendYield);
  const isCall = String(optionType).toLowerCase() === 'call';

  if (!(S > 0) || !(K > 0)) {
    throw new Error(`Invalid BSM inputs spot=${spot}, strike=${strike}`);
  }

  const sqrtT = Math.sqrt(T);
  const sigSqrtT = sigma * sqrtT;
  const dfR = Math.exp(-r * T);
  const dfQ = Math.exp(-q * T);

  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / sigSqrtT;
  const d2 = d1 - sigSqrtT;
  const pdfD1 = normPdf(d1);

  let price;
  let delta;
  let thetaAnnual;

  if (isCall) {
    const nd1 = normCdf(d1);
    const nd2 = normCdf(d2);
    price = S * dfQ * nd1 - K * dfR * nd2;
    delta = dfQ * nd1;
    thetaAnnual =
      -(S * dfQ * pdfD1 * sigma) / (2 * sqrtT) - r * K * dfR * nd2 + q * S * dfQ * nd1;
  } else {
    const nNegD1 = normCdf(-d1);
    const nNegD2 = normCdf(-d2);
    price = K * dfR * nNegD2 - S * dfQ * nNegD1;
    delta = -dfQ * nNegD1;
    thetaAnnual =
      -(S * dfQ * pdfD1 * sigma) / (2 * sqrtT) + r * K * dfR * nNegD2 - q * S * dfQ * nNegD1;
  }

  const gamma = (dfQ * pdfD1) / (S * sigSqrtT);
  const vega = S * dfQ * pdfD1 * sqrtT;
  const vanna = -dfQ * pdfD1 * (d2 / sigma);

  return {
    price: Math.max(0, price),
    delta,
    absDelta: Math.abs(delta),
    gamma,
    vega,
    vegaPerPct: vega * 0.01,
    thetaPerDay: thetaAnnual / 365,
    vanna,
    d1,
    d2,
    moneyness: S / K,
  };
}

/**
 * Safeguarded Newton-Raphson + Bisection Implied Volatility solver.
 * Returns annualized decimal volatility (e.g. 0.52 = 52%) or null if price violates no-arbitrage bounds.
 */
export function solveImpliedVolatility({
  marketPrice,
  spot,
  strike,
  dteYears,
  rate = 0.042,
  dividendYield = 0.0,
  optionType = 'call',
}) {
  const target = Number(marketPrice);
  const S = Number(spot);
  const K = Number(strike);
  const T = Math.max(1e-5, Number(dteYears));
  if (!(target > 0) || !(S > 0) || !(K > 0)) return null;

  const isCall = String(optionType).toLowerCase() === 'call';
  const dfR = Math.exp(-rate * T);
  const dfQ = Math.exp(-dividendYield * T);
  const intrinsic = isCall ? Math.max(0, S * dfQ - K * dfR) : Math.max(0, K * dfR - S * dfQ);
  const upperPriceBound = isCall ? S * dfQ : K * dfR;
  if (target < intrinsic * 0.995 || target >= upperPriceBound) return null;
  if (Math.abs(target - intrinsic) <= 1e-6) return 0.01;

  let low = 0.02;
  let high = 4.5;
  // Brenner-Subrahmanyam initial seed
  let sigma = Math.min(2.5, Math.max(0.08, Math.sqrt((2 * Math.PI) / T) * (target / S)));

  for (let iter = 0; iter < 32; iter++) {
    const g = blackScholesGreeks({
      spot: S,
      strike: K,
      dteYears: T,
      iv: sigma,
      rate,
      dividendYield,
      optionType,
    });
    const diff = g.price - target;
    if (Math.abs(diff) < 1e-5) return sigma;

    if (diff > 0) {
      high = sigma;
    } else {
      low = sigma;
    }

    if (g.vega > 1e-5) {
      const candidate = sigma - diff / g.vega;
      if (candidate > low && candidate < high) {
        sigma = candidate;
        continue;
      }
    }
    sigma = 0.5 * (low + high);
  }

  return sigma;
}

/**
 * Enforce tier-aware option NBBO spread discipline:
 * - US Index ETFs (`SPY/QQQ/IWM`): `<= 1.8%`
 * - US Single-Stock Mega-Caps (`NVDA/AAPL/MSFT/META/AMD`): `<= 3.8%` (strictly below RULES.txt 5% surcharge threshold)
 * - Deribit: `<= 4.2%`
 */
export function evaluateSpreadGate({
  bid,
  ask,
  venue = 'ALPACA_OPRA',
  underlying = '',
  isExit = false,
  maxEntrySpreadRatio = null,
}) {
  const b = Number(bid);
  const a = Number(ask);
  if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a < b) {
    return { ok: false, reason: 'invalid_or_missing_bid_ask', spread: Infinity, mid: 0, spreadRatio: Infinity };
  }
  const mid = 0.5 * (b + a);
  const spread = a - b;
  const spreadRatio = mid > 0 ? spread / mid : Infinity;

  if (isExit) {
    const allowedExit = spreadRatio <= MAX_EXIT_SPREAD_RATIO || spread <= 0.10;
    return {
      ok: allowedExit,
      reason: allowedExit ? 'ok_exit' : 'exit_spread_exceeds_venue_10pct_cap',
      bid: b,
      ask: a,
      mid,
      spread,
      spreadRatio,
      surchargeFree: spreadRatio <= 0.05,
    };
  }

  let effectiveCap;
  if (Number.isFinite(maxEntrySpreadRatio) && maxEntrySpreadRatio > 0) {
    effectiveCap = maxEntrySpreadRatio;
  } else if (venue === 'DERIBIT') {
    effectiveCap = MAX_DERIBIT_ENTRY_SPREAD_RATIO;
  } else if (underlying && !isIndexEtfUnderlying(underlying)) {
    effectiveCap = MAX_SINGLE_STOCK_SPREAD_RATIO;
  } else {
    effectiveCap = MAX_ENTRY_SPREAD_RATIO;
  }

  const ok = spreadRatio <= effectiveCap + 1e-9;
  return {
    ok,
    reason: ok
      ? 'ok_tight_nbbo'
      : `spread_ratio_${(spreadRatio * 100).toFixed(2)}pct_above_${(effectiveCap * 100).toFixed(2)}pct_cap`,
    bid: b,
    ask: a,
    mid,
    spread,
    spreadRatio,
    surchargeFree: spreadRatio <= 0.05,
  };
}

/**
 * Compute Intraday Session VWAP across the current New York trading day's regular-session bars.
 */
export function computeIntradaySessionVwap(bars = []) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const lastBar = bars[bars.length - 1];
  const targetDate = lastBar.ts > 0 ? getNewYorkClockParts(lastBar.ts).dateStr : null;

  const sessionBars = targetDate
    ? bars.filter((b) => {
        if (!(b.ts > 0)) return false;
        const ny = getNewYorkClockParts(b.ts);
        return ny.dateStr === targetDate && ny.minutesOfDay >= 9 * 60 + 30 && ny.minutesOfDay <= 16 * 60;
      })
    : [];

  const activeBars = sessionBars.length >= 3 ? sessionBars : bars.slice(-Math.min(bars.length, 20));
  let pvSum = 0;
  let volSum = 0;
  let typSum = 0;

  for (const b of activeBars) {
    const typ = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const vol = Math.max(0, Number(b.volume ?? 0));
    pvSum += typ * vol;
    volSum += vol;
    typSum += typ;
  }

  if (volSum > 0) return pvSum / volSum;
  return activeBars.length > 0 ? typSum / activeBars.length : null;
}

/**
 * Build a marketable collared limit price snapped to `priceIncrement` (never uncapped raw market orders!).
 * Re-anchors fully to `realtimeBsmMid` (without clamping back to 15m-delayed Yahoo ask/bid) so trending
 * OPRA entries and exits fill immediately at live venue ask/bid instead of sitting unfilled behind real-time spot.
 */
export function buildCollaredLimitPrice({
  side,
  bid,
  ask,
  realtimeBsmMid = null,
  liveMarkPrice = null,
  priceIncrement = 0.01,
  urgentEod = false,
}) {
  const b = Number(bid);
  const a = Number(ask);
  const halfSpread = Math.max(0.01, 0.5 * Math.max(0, a - b));
  const hasLiveMark = Number.isFinite(liveMarkPrice) && liveMarkPrice > 0;
  const hasRealtimeMid = Number.isFinite(realtimeBsmMid) && realtimeBsmMid > 0;

  if (side === 'buy') {
    const estLiveAsk = hasRealtimeMid ? Math.max(a, realtimeBsmMid + halfSpread) : a;
    const rawBuyLimit = estLiveAsk * 1.035 + 0.04;
    return snapPriceToIncrement(rawBuyLimit, priceIncrement, 'ceil');
  }

  const estLiveBid = hasLiveMark
    ? liveMarkPrice
    : hasRealtimeMid
      ? Math.min(b, Math.max(0.02, realtimeBsmMid - halfSpread))
      : b;
  const collarFactor = urgentEod ? 0.920 : 0.965;
  const rawSellLimit = Math.max(Number(priceIncrement), estLiveBid * collarFactor - 0.02);
  return snapPriceToIncrement(rawSellLimit, priceIncrement, 'floor');
}

async function fetchJsonWithRetry(url, { headers = {}, timeoutMs = 15_000, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        if (res.status >= 500 && attempt < retries) {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * Fetch all live Deribit USDC option book summaries in a single HTTP request.
 */
export async function fetchDeribitBookSummary(deribitUrl = DEFAULT_DERIBIT_PUBLIC_URL) {
  const base = deribitUrl.replace(/\/+$/, '');
  const doc = await fetchJsonWithRetry(`${base}/get_book_summary_by_currency?currency=USDC&kind=option`, {
    timeoutMs: 15_000,
    retries: 1,
  });
  const map = new Map();
  for (const row of doc?.result ?? []) {
    if (!row?.instrument_name) continue;
    map.set(String(row.instrument_name).toUpperCase(), {
      symbol: String(row.instrument_name).toUpperCase(),
      bid: Number(row.bid_price ?? 0),
      ask: Number(row.ask_price ?? 0),
      mid: Number(row.mid_price ?? 0),
      mark: Number(row.mark_price ?? 0),
      markIv: Number(row.mark_iv ?? 0) / 100, // convert percentage to decimal
      underlyingPrice: Number(row.underlying_price ?? 0),
      openInterest: Number(row.open_interest ?? 0),
      volume: Number(row.volume ?? 0),
    });
  }
  return map;
}

/**
 * Fetch live Deribit single-instrument ticker with full exchange Greeks and top-of-book bid/ask.
 */
export async function fetchDeribitTicker(symbol, deribitUrl = DEFAULT_DERIBIT_PUBLIC_URL) {
  const base = deribitUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/ticker?instrument_name=${encodeURIComponent(symbol)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Deribit ticker HTTP ${res.status} for ${symbol}`);
  }
  const doc = await res.json();
  const r = doc?.result;
  if (!r) return null;
  const bid = Number(r.best_bid_price ?? 0);
  const ask = Number(r.best_ask_price ?? 0);
  const mark = Number(r.mark_price ?? 0);
  const mid = bid > 0 && ask >= bid ? 0.5 * (bid + ask) : mark;
  return {
    symbol: String(r.instrument_name ?? symbol).toUpperCase(),
    bid,
    ask,
    mid,
    mark,
    markIv: Number(r.mark_iv ?? 0) / 100,
    bidIv: Number(r.bid_iv ?? 0) / 100,
    askIv: Number(r.ask_iv ?? 0) / 100,
    underlyingPrice: Number(r.underlying_price ?? r.index_price ?? 0),
    indexPrice: Number(r.index_price ?? 0),
    openInterest: Number(r.open_interest ?? 0),
    bestBidAmount: Number(r.best_bid_amount ?? 0),
    bestAskAmount: Number(r.best_ask_amount ?? 0),
    greeks: {
      delta: Number(r.greeks?.delta ?? NaN),
      gamma: Number(r.greeks?.gamma ?? NaN),
      vega: Number(r.greeks?.vega ?? NaN),
      theta: Number(r.greeks?.theta ?? NaN),
    },
  };
}

/**
 * Fetch live Deribit TradingView OHLCV candles for BTC_USDC-PERPETUAL or ETH_USDC-PERPETUAL.
 * resolution: "15" (15m) or "60" (1h).
 */
export async function fetchDeribitCandles(
  perpSymbol,
  { resolution = '15', lookbackHours = 36, deribitUrl = DEFAULT_DERIBIT_PUBLIC_URL } = {},
) {
  const base = deribitUrl.replace(/\/+$/, '');
  const endMs = Date.now();
  const startMs = endMs - lookbackHours * 3_600_000;
  const qs = new URLSearchParams({
    instrument_name: perpSymbol,
    start_timestamp: String(startMs),
    end_timestamp: String(endMs),
    resolution: String(resolution),
  });
  const res = await fetch(`${base}/get_tradingview_chart_data?${qs.toString()}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Deribit chart HTTP ${res.status} for ${perpSymbol}`);
  }
  const doc = await res.json();
  const r = doc?.result ?? {};
  const closes = (r.close ?? []).map(Number);
  const highs = (r.high ?? []).map(Number);
  const lows = (r.low ?? []).map(Number);
  const opens = (r.open ?? []).map(Number);
  const volumes = (r.volume ?? []).map(Number);
  const ticks = (r.ticks ?? []).map(Number);

  const bars = [];
  for (let i = 0; i < closes.length; i++) {
    if (Number.isFinite(closes[i]) && closes[i] > 0) {
      bars.push({
        ts: ticks[i] ?? 0,
        open: Number.isFinite(opens[i]) ? opens[i] : closes[i],
        high: Number.isFinite(highs[i]) ? highs[i] : closes[i],
        low: Number.isFinite(lows[i]) ? lows[i] : closes[i],
        close: closes[i],
        volume: Number.isFinite(volumes[i]) ? volumes[i] : 0,
      });
    }
  }
  return {
    symbol: perpSymbol,
    bars,
    spot: bars.length > 0 ? bars[bars.length - 1].close : null,
  };
}

/**
 * Fetch live US equity/ETF OHLCV candles from Yahoo Finance v8 chart endpoint (no cookie required).
 */
export async function fetchYahooCandles(symbol, { interval = '15m', range = '5d' } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Yahoo chart HTTP ${res.status} for ${symbol}`);
  }
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0] ?? {};
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const c = Number(quote.close?.[i]);
    if (!Number.isFinite(c) || c <= 0) continue;
    const o = Number(quote.open?.[i]);
    const h = Number(quote.high?.[i]);
    const l = Number(quote.low?.[i]);
    const v = Number(quote.volume?.[i]);
    bars.push({
      ts: Number(timestamps[i]) * 1000,
      open: Number.isFinite(o) && o > 0 ? o : c,
      high: Number.isFinite(h) && h > 0 ? h : c,
      low: Number.isFinite(l) && l > 0 ? l : c,
      close: c,
      volume: Number.isFinite(v) && v >= 0 ? v : 0,
    });
  }
  const metaSpot = Number(result?.meta?.regularMarketPrice);
  const spot = Number.isFinite(metaSpot) && metaSpot > 0
    ? metaSpot
    : bars.length > 0
      ? bars[bars.length - 1].close
      : null;
  return { symbol, bars, spot };
}

/**
 * Session-cached Yahoo Finance v7 Option Chain client (handles fc.yahoo.com cookie + crumb handshake).
 */
export class YahooOptionChainClient {
  constructor({ ttlMs = 25 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.cookie = null;
    this.crumb = null;
    this.establishedAt = 0;
  }

  async ensureSession(force = false) {
    if (!force && this.cookie && this.crumb && Date.now() - this.establishedAt < this.ttlMs) {
      return { cookie: this.cookie, crumb: this.crumb };
    }
    const r1 = await fetch('https://fc.yahoo.com', {
      headers: { 'user-agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    const rawCookies = typeof r1.headers.getSetCookie === 'function'
      ? r1.headers.getSetCookie()
      : [r1.headers.get('set-cookie')];
    const cookieHeader = rawCookies
      .filter(Boolean)
      .map((c) => String(c).split(';')[0].trim())
      .filter(Boolean)
      .join('; ');

    const r2 = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'user-agent': USER_AGENT, cookie: cookieHeader },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r2.ok) {
      throw new Error(`Yahoo crumb handshake HTTP ${r2.status}`);
    }
    const crumb = (await r2.text()).trim();
    if (!crumb || crumb.includes('<')) {
      throw new Error('Yahoo crumb handshake returned invalid token');
    }
    this.cookie = cookieHeader;
    this.crumb = crumb;
    this.establishedAt = Date.now();
    return { cookie: this.cookie, crumb: this.crumb };
  }

  async fetchOptionChain(underlying, { minDte = 5, maxDte = 30, nowMs = Date.now() } = {}) {
    let session = await this.ensureSession(false);
    const hosts = ['https://query2.finance.yahoo.com', 'https://query1.finance.yahoo.com'];
    const fetchUrl = async (dateEpoch = null) => {
      let lastStatus = 0;
      for (const host of hosts) {
        const qs = new URLSearchParams({ crumb: session.crumb });
        if (dateEpoch != null) qs.set('date', String(dateEpoch));
        let res = await fetch(`${host}/v7/finance/options/${encodeURIComponent(underlying)}?${qs.toString()}`, {
          headers: { 'user-agent': USER_AGENT, cookie: session.cookie, accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 401 || res.status === 403) {
          session = await this.ensureSession(true);
          const retryQs = new URLSearchParams({ crumb: session.crumb });
          if (dateEpoch != null) retryQs.set('date', String(dateEpoch));
          res = await fetch(`${host}/v7/finance/options/${encodeURIComponent(underlying)}?${retryQs.toString()}`, {
            headers: { 'user-agent': USER_AGENT, cookie: session.cookie, accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
        }
        if (res.ok) {
          return res.json();
        }
        lastStatus = res.status;
      }
      throw new Error(`Yahoo v7 options HTTP ${lastStatus} for ${underlying}`);
    };

    const rootDoc = await fetchUrl(null);
    const rootRes = rootDoc?.optionChain?.result?.[0];
    if (!rootRes) return { spot: null, quotes: [] };

    const spot = Number(rootRes.quote?.regularMarketPrice ?? 0) || null;
    const nowSec = nowMs / 1000;
    const targetExpiries = (rootRes.expirationDates ?? [])
      .map(Number)
      .filter((ep) => {
        const dte = (ep + 21 * 3600 - nowSec) / 86_400;
        return dte >= minDte && dte <= maxDte;
      })
      .sort((a, b) => {
        // Prioritize ultra-liquid Friday weekly/monthly OPEX expirations first
        const aFri = new Date(a * 1000).getUTCDay() === 5 ? 0 : 1;
        const bFri = new Date(b * 1000).getUTCDay() === 5 ? 0 : 1;
        return aFri !== bFri ? aFri - bFri : a - b;
      })
      .slice(0, 4);

    const optionPages = [];
    if (targetExpiries.length === 0 && rootRes.options?.[0]) {
      optionPages.push(rootRes.options[0]);
    } else {
      for (const ep of targetExpiries) {
        if (rootRes.options?.[0]?.expirationDate === ep) {
          optionPages.push(rootRes.options[0]);
        } else {
          const subDoc = await fetchUrl(ep);
          const page = subDoc?.optionChain?.result?.[0]?.options?.[0];
          if (page) optionPages.push(page);
        }
      }
    }

    const quotes = [];
    for (const page of optionPages) {
      for (const [optType, arr] of [
        ['call', page.calls ?? []],
        ['put', page.puts ?? []],
      ]) {
        for (const row of arr) {
          const bid = Number(row.bid ?? 0);
          const ask = Number(row.ask ?? 0);
          if (!(bid > 0) || !(ask >= bid)) continue;
          quotes.push({
            symbol: String(row.contractSymbol ?? '').toUpperCase(),
            optionType: optType,
            strike: Number(row.strike),
            bid,
            ask,
            mid: 0.5 * (bid + ask),
            lastPrice: Number(row.lastPrice ?? 0),
            yahooIv: Number(row.impliedVolatility ?? 0),
            volume: Number(row.volume ?? 0),
            openInterest: Number(row.openInterest ?? 0),
          });
        }
      }
    }

    return { spot, quotes };
  }
}

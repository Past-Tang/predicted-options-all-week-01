// Real-Time & Discovery Option Chain Adapters, Executable Quote Validation, and 240-Second
// Resilience Cache (Candles + Held-Position Greeks) for Vega Intraday OPRA v5.0.

import { getNewYorkClockParts, resolveNewYorkWallTimeUtcMs } from './instruments.mjs';

const DEFAULT_DERIBIT_PUBLIC_URL = 'https://www.deribit.com/api/v2/public';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export const MAX_SERIES_CACHE_TTL_MS = 240_000; // <= 240s hard cache TTL after last successful validation
export const DEFAULT_OPTION_QUOTE_FRESHNESS_MS = 5_000;
export const DEFAULT_UNDERLYING_QUOTE_FRESHNESS_MS = 2_000;
export const DEFAULT_QUOTE_TIMESTAMP_SKEW_MS = 2_000;

/**
 * Validate an executable option quote before pricing, sizing, or order placement.
 * Rejects crossed, zero-bid, one-sided, stale, skew-mismatched, or depth-insufficient books.
 */
export function validateExecutableOptionQuote(
  quote,
  {
    requiredQty = 1,
    side = 'buy',
    nowMs = Date.now(),
    requireRealtimeTimestamps = false,
    requireDisplayedDepth = false,
    maxOptionQuoteAgeMs = DEFAULT_OPTION_QUOTE_FRESHNESS_MS,
    maxUnderlyingQuoteAgeMs = DEFAULT_UNDERLYING_QUOTE_FRESHNESS_MS,
    maxSkewMs = DEFAULT_QUOTE_TIMESTAMP_SKEW_MS,
  } = {},
) {
  if (!quote || typeof quote !== 'object') {
    return { ok: false, reason: 'missing_quote_object' };
  }

  const bid = Number(quote.bid);
  const ask = Number(quote.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) {
    return { ok: false, reason: 'non_finite_bid_or_ask' };
  }
  if (bid <= 0 || ask <= 0) {
    return { ok: false, reason: 'one_sided_or_zero_quote' };
  }
  if (ask < bid) {
    return { ok: false, reason: 'crossed_option_book' };
  }

  const hasOptionTs = Number.isFinite(quote.quoteTsMs) && quote.quoteTsMs > 0;
  const hasUnderlyingTs = Number.isFinite(quote.underlyingTsMs) && quote.underlyingTsMs > 0;

  if (requireRealtimeTimestamps && (!hasOptionTs || !hasUnderlyingTs)) {
    return { ok: false, reason: 'missing_realtime_quote_timestamps' };
  }
  if (hasOptionTs && nowMs - quote.quoteTsMs > maxOptionQuoteAgeMs) {
    return { ok: false, reason: `stale_option_quote_${nowMs - quote.quoteTsMs}ms` };
  }
  if (hasUnderlyingTs && nowMs - quote.underlyingTsMs > maxUnderlyingQuoteAgeMs) {
    return { ok: false, reason: `stale_underlying_quote_${nowMs - quote.underlyingTsMs}ms` };
  }
  if (hasOptionTs && hasUnderlyingTs && Math.abs(quote.quoteTsMs - quote.underlyingTsMs) > maxSkewMs) {
    return { ok: false, reason: `quote_timestamp_skew_${Math.abs(quote.quoteTsMs - quote.underlyingTsMs)}ms` };
  }

  const relevantSizeRaw = side === 'buy' ? quote.askSize ?? quote.bestAskAmount : quote.bidSize ?? quote.bestBidAmount;
  const hasDisplayedSize = Number.isFinite(relevantSizeRaw) && relevantSizeRaw >= 0;
  if (requireDisplayedDepth && !hasDisplayedSize) {
    return { ok: false, reason: 'missing_displayed_book_depth' };
  }
  if (hasDisplayedSize && Number(relevantSizeRaw) < Math.max(1e-9, Number(requiredQty))) {
    return { ok: false, reason: `insufficient_displayed_depth_${relevantSizeRaw}_lt_${requiredQty}` };
  }

  const mid = 0.5 * (bid + ask);
  const spread = ask - bid;
  const spreadRatio = mid > 0 ? spread / mid : Infinity;

  return {
    ok: true,
    reason: 'ok_executable_quote',
    bid,
    ask,
    mid,
    spread,
    spreadRatio,
    displayedSize: hasDisplayedSize ? Number(relevantSizeRaw) : null,
    depthVerified: hasDisplayedSize,
    timestampsVerified: hasOptionTs && hasUnderlyingTs,
    feedSource: quote.feedSource ?? 'discovery',
  };
}

/**
 * Bounded 240-second market-data & held-position Greeks cache.
 * - Keyed by `(symbol, interval, sessionDate)` for OHLCV series.
 * - A failed refresh NEVER advances `validatedAtMs` or `lastCompletedBarTs`.
 * - Enforces an independent ceiling on the age of the last completed bar.
 */
export class MarketDataCache {
  constructor({ maxTtlMs = MAX_SERIES_CACHE_TTL_MS } = {}) {
    this.maxTtlMs = Math.min(MAX_SERIES_CACHE_TTL_MS, Math.max(1_000, Number(maxTtlMs) || MAX_SERIES_CACHE_TTL_MS));
    this.seriesByKey = new Map();
    this.greeksBySymbol = new Map();
    this.quotesBySymbol = new Map();
  }

  recordOptionQuote(symbol, quote, nowMs = Date.now()) {
    const key = String(symbol ?? '').trim().toUpperCase();
    if (!key || !quote || !(Number(quote.bid) > 0) || !(Number(quote.ask) >= Number(quote.bid))) {
      return;
    }
    this.quotesBySymbol.set(key, {
      quote: {
        ...quote,
        bid: Number(quote.bid),
        ask: Number(quote.ask),
        mid: 0.5 * (Number(quote.bid) + Number(quote.ask)),
      },
      validatedAtMs: nowMs,
    });
  }

  getRecentOptionQuote(symbol, { nowMs = Date.now(), maxAgeMs = this.maxTtlMs } = {}) {
    const key = String(symbol ?? '').trim().toUpperCase();
    const entry = this.quotesBySymbol.get(key);
    if (!entry) return null;
    const ageMs = Math.max(0, nowMs - entry.validatedAtMs);
    if (ageMs > Math.min(this.maxTtlMs, maxAgeMs)) return null;
    return {
      ...entry.quote,
      fromCache: true,
      cacheAgeMs: ageMs,
    };
  }

  buildSeriesKey(symbol, interval, sessionDate) {
    return `${String(symbol).trim().toUpperCase()}|${String(interval).trim()}|${String(sessionDate).trim()}`;
  }

  resolveCompletedBarTs(bars = [], intervalMs = 300_000, nowMs = Date.now()) {
    if (!Array.isArray(bars) || bars.length === 0) return 0;
    for (let i = bars.length - 1; i >= 0; i--) {
      const ts = Number(bars[i]?.ts ?? 0);
      if (ts > 0 && ts + intervalMs <= nowMs + 1_000) {
        return ts;
      }
    }
    const fallbackTs = Number(bars[bars.length - 1]?.ts ?? 0);
    return fallbackTs > 0 ? fallbackTs : 0;
  }

  /**
   * Fetch fresh candles or fall back to valid cached series (`<= 240s` since last validation).
   */
  async getOrFetchSeries({
    symbol,
    interval,
    sessionDate = null,
    intervalMs = 300_000,
    maxCompletedBarAgeMs = 20 * 60_000,
    nowMs = Date.now(),
    fetcher,
  }) {
    const resolvedSession = sessionDate ?? getNewYorkClockParts(nowMs).dateStr;
    const key = this.buildSeriesKey(symbol, interval, resolvedSession);

    try {
      const fresh = await fetcher();
      const bars = Array.isArray(fresh?.bars) ? fresh.bars : [];
      if (bars.length === 0) {
        throw new Error(`empty_candle_series_${symbol}_${interval}`);
      }
      const lastCompletedBarTs = this.resolveCompletedBarTs(bars, intervalMs, nowMs);
      const entry = {
        symbol: String(symbol).toUpperCase(),
        interval,
        sessionDate: resolvedSession,
        bars,
        spot: Number.isFinite(fresh?.spot) && fresh.spot > 0 ? fresh.spot : bars[bars.length - 1].close,
        validatedAtMs: nowMs,
        lastCompletedBarTs,
      };
      this.seriesByKey.set(key, entry);
      return {
        ...entry,
        fromCache: false,
        cacheAgeMs: 0,
        barAgeMs: lastCompletedBarTs > 0 ? Math.max(0, nowMs - lastCompletedBarTs) : 0,
        stale: false,
        refreshError: null,
      };
    } catch (err) {
      const cached = this.seriesByKey.get(key);
      if (cached) {
        const cacheAgeMs = nowMs - cached.validatedAtMs;
        const barAgeMs = cached.lastCompletedBarTs > 0 ? Math.max(0, nowMs - cached.lastCompletedBarTs) : Infinity;
        if (cacheAgeMs >= 0 && cacheAgeMs <= this.maxTtlMs && barAgeMs <= maxCompletedBarAgeMs) {
          return {
            ...cached,
            fromCache: true,
            cacheAgeMs,
            barAgeMs,
            stale: false,
            refreshError: err?.message ?? String(err),
          };
        }
      }
      throw err;
    }
  }

  recordGreeks(symbol, { greeks, iv, spot, nowMs = Date.now() }) {
    const key = String(symbol ?? '').trim().toUpperCase();
    if (!key || !greeks || !Number.isFinite(greeks.delta)) return;
    this.greeksBySymbol.set(key, {
      greeks: {
        delta: Number(greeks.delta),
        gamma: Number(greeks.gamma ?? 0),
        vega: Number(greeks.vega ?? 0),
        thetaPerDay: Number(greeks.thetaPerDay ?? greeks.theta ?? 0),
      },
      iv: Number.isFinite(iv) && iv > 0 ? Number(iv) : null,
      spot: Number.isFinite(spot) && spot > 0 ? Number(spot) : null,
      validatedAtMs: nowMs,
    });
  }

  getGreeks(symbol, nowMs = Date.now()) {
    const key = String(symbol ?? '').trim().toUpperCase();
    const entry = this.greeksBySymbol.get(key);
    if (!entry) {
      return { known: false, stale: true, ageMs: null, greeks: null, iv: null, spot: null };
    }
    const ageMs = Math.max(0, nowMs - entry.validatedAtMs);
    if (ageMs > this.maxTtlMs) {
      return { known: false, stale: true, ageMs, greeks: null, iv: null, spot: null };
    }
    return {
      known: true,
      stale: false,
      ageMs,
      greeks: entry.greeks,
      iv: entry.iv,
      spot: entry.spot,
    };
  }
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
  const nowMs = Date.now();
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
      markIv: Number(row.mark_iv ?? 0) / 100,
      underlyingPrice: Number(row.underlying_price ?? 0),
      openInterest: Number(row.open_interest ?? 0),
      volume: Number(row.volume ?? 0),
      quoteTsMs: nowMs,
      underlyingTsMs: nowMs,
      feedSource: 'deribit_summary',
    });
  }
  return map;
}

/**
 * Fetch live Deribit single-instrument ticker with full exchange Greeks and top-of-book bid/ask + depth.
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
  const tsMs = Number(r.timestamp ?? Date.now());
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
    bidSize: Number(r.best_bid_amount ?? 0),
    askSize: Number(r.best_ask_amount ?? 0),
    quoteTsMs: tsMs,
    underlyingTsMs: tsMs,
    feedSource: 'deribit_realtime',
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
 * Fetch US equity/ETF OHLCV candles from Yahoo Finance v8 chart endpoint.
 */
export async function fetchYahooCandles(symbol, { interval = '5m', range = '2d' } = {}) {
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
  const metaTimeSec = Number(result?.meta?.regularMarketTime ?? 0);
  const spot = Number.isFinite(metaSpot) && metaSpot > 0
    ? metaSpot
    : bars.length > 0
      ? bars[bars.length - 1].close
      : null;
  return {
    symbol,
    bars,
    spot,
    spotTsMs: metaTimeSec > 0 ? metaTimeSec * 1000 : null,
  };
}

/**
 * Session-cached Yahoo Finance v7 Option Chain discovery adapter (with pluggable real-time quote provider hook).
 */
export class YahooOptionChainClient {
  constructor({ ttlMs = 25 * 60 * 1000, realtimeQuoteProvider = null } = {}) {
    this.ttlMs = ttlMs;
    this.cookie = null;
    this.crumb = null;
    this.establishedAt = 0;
    this.realtimeQuoteProvider = realtimeQuoteProvider;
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
    if (typeof this.realtimeQuoteProvider === 'function') {
      const custom = await this.realtimeQuoteProvider(underlying, { minDte, maxDte, nowMs });
      if (custom && Array.isArray(custom.quotes)) {
        return custom;
      }
    }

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
    if (!rootRes) return { spot: null, quotes: [], feedSource: 'yahoo_v7' };

    const spot = Number(rootRes.quote?.regularMarketPrice ?? 0) || null;
    const underlyingTsMs = Number(rootRes.quote?.regularMarketTime ?? 0) * 1000 || null;
    const targetExpiries = (rootRes.expirationDates ?? [])
      .map(Number)
      .filter((ep) => {
        const dt = new Date(ep * 1000);
        const expiryUtcMs = resolveNewYorkWallTimeUtcMs(
          dt.getUTCFullYear(),
          dt.getUTCMonth() + 1,
          dt.getUTCDate(),
          16,
          0,
          0,
        );
        const dte = (expiryUtcMs - nowMs) / 86_400_000;
        return dte >= minDte && dte <= maxDte;
      })
      .sort((a, b) => {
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
            fetchedAtMs: nowMs,
            underlyingTsMs,
            feedSource: 'yahoo_v7_discovery',
          });
        }
      }
    }

    return { spot, underlyingTsMs, quotes, feedSource: 'yahoo_v7_discovery' };
  }
}

// Live Option Instrument Discovery, Contract Parsing, Tick/Size Normalization, and NYSE Session Guard
// for Vega Vol Arbitrage (predicted-options-all-week-01).

const OCC_REGEX = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const DERIBIT_REGEX = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const INDEX_ETF_SET = new Set(['SPY', 'QQQ', 'IWM', 'DIA']);
const PRIMARY_US_GRID_ETFS = new Set(['SPY', 'QQQ']);

// Strict v5.0 buy allowlist: ultra-tight-spread liquid underlyings only.
// Legacy holdings outside this set remain parsable and closable during reconciliation/flatten.
export const DEFAULT_US_BUY_ALLOWLIST = Object.freeze(['SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'TSLA']);
const DEFAULT_US_BUY_ALLOWLIST_SET = new Set(DEFAULT_US_BUY_ALLOWLIST);

const US_BUCKET_MAP = Object.freeze({
  SPY: 'INDEX_SP500',
  DIA: 'INDEX_SP500',
  QQQ: 'INDEX_TECH_SMCAP',
  IWM: 'INDEX_TECH_SMCAP',
  NVDA: 'SEMI',
  AMD: 'SEMI',
  AVGO: 'SEMI',
  MSFT: 'MEGA_CLOUD',
  AMZN: 'MEGA_CLOUD',
  GOOGL: 'MEGA_CLOUD',
  AAPL: 'MEGA_CONSUMER',
  META: 'MEGA_CONSUMER',
  TSLA: 'EV_GROWTH',
});

export function isAllowedUsBuyUnderlying(symbol, customAllowlist = null) {
  const clean = String(symbol ?? '').trim().toUpperCase();
  if (!clean) return false;
  if (customAllowlist) {
    const allowedSet = customAllowlist instanceof Set
      ? customAllowlist
      : new Set(Array.from(customAllowlist, (s) => String(s).trim().toUpperCase()));
    return allowedSet.has(clean) && DEFAULT_US_BUY_ALLOWLIST_SET.has(clean);
  }
  return DEFAULT_US_BUY_ALLOWLIST_SET.has(clean);
}

/**
 * Classify a US option ticket against both the v5.0 buy allowlist and the hard `<= 1.15%` spread cap.
 */
export function evaluateUsBuyTicketGate({
  symbol,
  spreadRatio,
  customAllowlist = null,
  maxSpreadRatio = 0.0115,
}) {
  const parsed = parseOccSymbol(symbol);
  if (!parsed) {
    return {
      ok: false,
      allowlistOk: false,
      spreadOk: false,
      underlying: null,
      reason: 'invalid_occ_symbol',
    };
  }
  const allowlistOk = isAllowedUsBuyUnderlying(parsed.underlying, customAllowlist);
  const s = Number(spreadRatio);
  const spreadOk = Number.isFinite(s) && s >= 0 && s <= maxSpreadRatio + 1e-9;
  let reason = 'ok';
  if (!allowlistOk && !spreadOk) {
    reason = 'universe_and_spread_fail';
  } else if (!allowlistOk) {
    reason = 'universe_fail';
  } else if (!spreadOk) {
    reason = 'spread_fail';
  }
  return {
    ok: allowlistOk && spreadOk,
    allowlistOk,
    spreadOk,
    underlying: parsed.underlying,
    reason,
  };
}

export function isIndexEtfUnderlying(symbol) {
  return INDEX_ETF_SET.has(String(symbol ?? '').trim().toUpperCase());
}

export function isPrimaryUsGridUnderlying(symbol) {
  return PRIMARY_US_GRID_ETFS.has(String(symbol ?? '').trim().toUpperCase());
}

export function resolveUsCorrelationBucket(symbol) {
  const clean = String(symbol ?? '').trim().toUpperCase();
  return US_BUCKET_MAP[clean] ?? `SINGLE:${clean}`;
}

const MONTH_MAP = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

// NYSE Market Holidays covering late 2026 and 2027 race/settlement horizon.
export const NYSE_HOLIDAYS = new Set([
  '2026-11-26',
  '2026-12-25',
  '2027-01-01', // New Year's Day (Friday Jan 1, 2027 — closed!)
  '2027-01-18', // MLK Jr. Day
  '2027-02-15', // Presidents' Day
  '2027-03-26', // Good Friday
]);

// NYSE Scheduled 13:00 ET Early-Close Half-Days.
export const NYSE_HALF_DAYS = new Set([
  '2026-11-27',
  '2026-12-24',
  '2027-07-02',
  '2027-11-26',
  '2027-12-24',
]);

// Frozen splits where new opening trades are permanently disabled (Dec 31 NYE cash preservation lock).
export const FROZEN_NYSE_SPLITS = new Set(['2026-12-31']);

export function isFrozenNyseSplit(splitKey) {
  return FROZEN_NYSE_SPLITS.has(String(splitKey ?? '').trim());
}

// Official 5 NYSE trading-day splits of predicted-options-all-week-01.
export const RACE_NYSE_SPLITS = [
  '2026-12-28',
  '2026-12-29',
  '2026-12-30',
  '2026-12-31',
  '2027-01-04',
];

const NY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * Normalize caller underlying identifier to predicted.gg's /v1/instruments underlying query key.
 * On predicted.gg, Deribit BTC_USDC-* and ETH_USDC-* contracts are indexed under underlying=BTC-USD and ETH-USD.
 */
export function normalizePredictedUnderlying(underlying) {
  const upper = String(underlying ?? '').trim().toUpperCase();
  if (upper === 'BTC_USDC' || upper === 'BTC' || upper === 'BTCUSD' || upper === 'BTC-USD') {
    return 'BTC-USD';
  }
  if (upper === 'ETH_USDC' || upper === 'ETH' || upper === 'ETHUSD' || upper === 'ETH-USD') {
    return 'ETH-USD';
  }
  return upper;
}

export function isOccOptionSymbol(symbol) {
  return OCC_REGEX.test(String(symbol ?? '').trim().toUpperCase());
}

export function isDeribitOptionSymbol(symbol) {
  return DERIBIT_REGEX.test(String(symbol ?? '').trim().toUpperCase());
}

export function isValidOptionSymbol(symbol) {
  return isOccOptionSymbol(symbol) || isDeribitOptionSymbol(symbol);
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Resolve a New York local wall-clock timestamp (e.g. 16:00:00 America/New_York on expiration date)
 * accurately to UTC epoch ms across both EST (-05:00) and EDT (-04:00).
 */
export function resolveNewYorkWallTimeUtcMs(year, month, day, hour = 16, minute = 0, second = 0) {
  let guessMs = Date.UTC(year, month - 1, day, hour + 5, minute, second);
  for (let pass = 0; pass < 2; pass++) {
    const ny = getNewYorkClockParts(guessMs);
    const desiredDayMs = Date.UTC(year, month - 1, day);
    const [nyY, nyM, nyD] = ny.dateStr.split('-').map(Number);
    const actualDayMs = Date.UTC(nyY, nyM - 1, nyD);
    const dayDiffMinutes = Math.round((actualDayMs - desiredDayMs) / 60_000);
    const minDiff = dayDiffMinutes + (ny.hour * 60 + ny.minute) - (hour * 60 + minute);
    const secDiff = minDiff * 60 + (ny.second - second);
    if (secDiff === 0) break;
    guessMs -= secDiff * 1000;
  }
  return guessMs;
}

/** Parse a US OPRA OCC symbol such as SPY270115C00740000 or IWM270115P00265000. */
export function parseOccSymbol(symbol) {
  const clean = String(symbol ?? '').trim().toUpperCase();
  const m = OCC_REGEX.exec(clean);
  if (!m) return null;
  const [, root, yy, mm, dd, cp, strikeRaw] = m;
  const year = 2000 + Number(yy);
  const month = Number(mm);
  const day = Number(dd);
  if (!isValidCalendarDate(year, month, day)) return null;
  const strike = Number(strikeRaw) / 1000;
  if (!(strike > 0)) return null;
  const expiration = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const closeHour = NYSE_HALF_DAYS.has(expiration) ? 13 : 16;
  const expiryMs = resolveNewYorkWallTimeUtcMs(year, month, day, closeHour, 0, 0);
  return {
    symbol: clean,
    venue: 'ALPACA_OPRA',
    underlying: root,
    quoteUnderlying: root,
    optionType: cp === 'C' ? 'call' : 'put',
    strike,
    expiration,
    expiryMs,
    multiplier: 100,
    minQty: 1,
    qtyIncrement: 1,
    qtyDecimals: 0,
    priceIncrement: 0.01,
    settlementStyle: 'physical',
  };
}

/** Build canonical OCC option symbol (e.g. formatOccSymbol('SPY', '2027-01-15', 'call', 740) -> 'SPY270115C00740000'). */
export function formatOccSymbol(underlying, expirationDateStr, optionType, strike) {
  const root = String(underlying).trim().toUpperCase();
  const [yyyy, mm, dd] = String(expirationDateStr).split('-');
  const yy = yyyy.slice(-2);
  const cp = String(optionType).toLowerCase().startsWith('c') ? 'C' : 'P';
  const strikeMilli = Math.round(Number(strike) * 1000);
  if (!/^[A-Z]{1,6}$/.test(root) || !yy || !mm || !dd || !Number.isFinite(strikeMilli) || strikeMilli <= 0) {
    throw new Error(`Cannot format OCC symbol from (${underlying}, ${expirationDateStr}, ${optionType}, ${strike})`);
  }
  return `${root}${yy}${mm}${dd}${cp}${String(strikeMilli).padStart(8, '0')}`;
}

/**
 * Generate near-the-money Friday OCC symbols around `spot` (`14..35 DTE`) for direct O(1) `/v1/instruments/{symbol}` lookup.
 */
export function buildStandardFridayOccCandidates(underlying, spot, optionType = 'call', nowMs = Date.now()) {
  if (!(spot > 0)) return [];
  const expiries = [];
  const baseDayMs = Math.floor(nowMs / 86_400_000) * 86_400_000;
  for (let d = 5; d <= 30; d++) {
    const dt = new Date(baseDayMs + d * 86_400_000);
    if (dt.getUTCDay() === 5) {
      const friStr = dt.toISOString().slice(0, 10);
      if (!NYSE_HOLIDAYS.has(friStr)) {
        expiries.push(friStr);
      } else {
        const thuDt = new Date(baseDayMs + (d - 1) * 86_400_000);
        const thuStr = thuDt.toISOString().slice(0, 10);
        if (d - 1 >= 5 && !NYSE_HOLIDAYS.has(thuStr)) {
          expiries.push(thuStr);
        }
      }
    }
  }
  const strikeStep = spot >= 400 ? 2 : spot >= 150 ? 1 : 0.5;
  const centerStrike = Math.round(spot / strikeStep) * strikeStep;
  const symbols = [];
  for (const exp of expiries.slice(0, 2)) {
    for (let offset = -2; offset <= 2; offset++) {
      const k = centerStrike + offset * strikeStep;
      if (k > 0) symbols.push(formatOccSymbol(underlying, exp, optionType, k));
    }
  }
  return symbols;
}

/** Parse a Deribit USDC-settled option symbol such as BTC_USDC-29JAN27-50000-C or ETH_USDC-15JAN27-1600-P. */
export function parseDeribitSymbol(symbol) {
  const clean = String(symbol ?? '').trim().toUpperCase();
  const m = DERIBIT_REGEX.exec(clean);
  if (!m) return null;
  const [, coin, dayRaw, monStr, yyRaw, strikeStr, cp] = m;
  const month = MONTH_MAP[monStr];
  if (!month) return null;
  const year = 2000 + Number(yyRaw);
  const day = Number(dayRaw);
  if (!isValidCalendarDate(year, month, day)) return null;
  const expiration = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  // Deribit options expire at 08:00:00 UTC on expiration date.
  const expiryMs = Date.UTC(year, month - 1, day, 8, 0, 0);
  const isBtc = coin === 'BTC';
  return {
    symbol: clean,
    venue: 'DERIBIT',
    coin,
    underlying: isBtc ? 'BTC-USD' : 'ETH-USD',
    deribitUnderlying: `${coin}_USDC`,
    deribitPerp: `${coin}_USDC-PERPETUAL`,
    optionType: cp === 'C' ? 'call' : 'put',
    strike: Number(strikeStr),
    expiration,
    expiryMs,
    multiplier: 1,
    minQty: isBtc ? 0.01 : 0.1,
    qtyIncrement: isBtc ? 0.01 : 0.1,
    qtyDecimals: isBtc ? 2 : 1,
    priceIncrement: isBtc ? 5 : 0.2,
    settlementStyle: 'cash',
  };
}

export function parseOptionContract(symbol) {
  return parseOccSymbol(symbol) ?? parseDeribitSymbol(symbol);
}

export function hoursToExpiry(expiryMs, nowMs = Date.now()) {
  return Math.max(0, (expiryMs - nowMs) / 3_600_000);
}

export function dteDays(expiryMs, nowMs = Date.now()) {
  return Math.max(0, (expiryMs - nowMs) / 86_400_000);
}

/** Extract New York wall-clock components safely via Intl.DateTimeFormat. */
export function getNewYorkClockParts(nowMs = Date.now()) {
  const parts = NY_FORMATTER.formatToParts(new Date(nowMs));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const weekday = map.weekday; // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
  const minutesOfDay = hour * 60 + minute;
  return {
    dateStr,
    weekday,
    hour,
    minute,
    second,
    minutesOfDay,
  };
}

export function isNyseBusinessDay(dateStr, weekday) {
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  if (NYSE_HOLIDAYS.has(dateStr)) return false;
  return true;
}

export function getNyseSessionCloseMinutes(dateStr) {
  return NYSE_HALF_DAYS.has(dateStr) ? 13 * 60 : 16 * 60;
}

function isVenueClockRegularOpen(clockDoc) {
  if (!clockDoc?.classes || !Array.isArray(clockDoc.classes)) return true;
  const optCls = clockDoc.classes.find((c) => c.asset_class === 'option');
  if (optCls && optCls.open === false) return false;
  const stockCls = clockDoc.classes.find((c) => c.asset_class === 'stock');
  if (stockCls && (stockCls.session !== 'regular' || stockCls.open === false)) {
    return false;
  }
  return true;
}

/**
 * Mandatory NYSE regular-session entry guard (`09:45` to `close - 15m` America/New_York, Mon-Fri, non-holiday).
 * Skips 09:30-09:45 ET opening chop and cuts off new entries 15m before regular or half-day close.
 */
export function isNyseRegularEntryWindow(nowMs = Date.now(), clockDoc = null) {
  if (!isVenueClockRegularOpen(clockDoc)) return false;
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return false;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= 9 * 60 + 45 && ny.minutesOfDay < closeMin - 15;
}

/**
 * Entry-order cancellation cutoff (`>= 15:45 ET` on regular session, `>= 12:45 ET` on half-days).
 */
export function isNyseEntryCancelCutoff(nowMs = Date.now(), clockDoc = null) {
  if (!isVenueClockRegularOpen(clockDoc)) return true;
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return true;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= closeMin - 15;
}

/**
 * Mandatory NYSE End-of-Day 100% cash flatten window (`close - 12m` to `close - 2m`, i.e., `15:48-15:58 ET`).
 */
export function isNyseEodFlattenWindow(nowMs = Date.now(), clockDoc = null) {
  if (!isVenueClockRegularOpen(clockDoc)) return false;
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return false;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= closeMin - 12 && ny.minutesOfDay <= closeMin - 2;
}

/**
 * Residual EOD escalation window (`close - 5m` to `close - 1m`, i.e., `15:55-15:59 ET`):
 * escalates any remaining open option contracts to a tightly bounded marketable sell limit.
 */
export function isNyseEodEscalationWindow(nowMs = Date.now(), clockDoc = null) {
  if (!isVenueClockRegularOpen(clockDoc)) return false;
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return false;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= closeMin - 5 && ny.minutesOfDay <= closeMin - 1;
}

/**
 * Final pre-close flat reconciliation check (`15:58-16:00 ET` on regular day).
 */
export function isNyseFlatReconciliationWindow(nowMs = Date.now()) {
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return false;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= closeMin - 2 && ny.minutesOfDay < closeMin;
}

/**
 * Regular-session exit window (`09:31` to `close - 1m` America/New_York) so open US listed options
 * can always close cleanly inside regular trading hours before close.
 */
export function isNyseRegularExitWindow(nowMs = Date.now(), clockDoc = null) {
  if (!isVenueClockRegularOpen(clockDoc)) return false;
  const ny = getNewYorkClockParts(nowMs);
  if (!isNyseBusinessDay(ny.dateStr, ny.weekday)) return false;
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  return ny.minutesOfDay >= 9 * 60 + 31 && ny.minutesOfDay <= closeMin - 1;
}

/**
 * Resolve the actual New York trading-session calendar date (`YYYY-MM-DD`) when inside a business day,
 * distinct from the 5 race scoring split dates.
 */
export function resolveNyseTradingSessionDate(nowMs = Date.now()) {
  const ny = getNewYorkClockParts(nowMs);
  return {
    dateStr: ny.dateStr,
    isBusinessDay: isNyseBusinessDay(ny.dateStr, ny.weekday),
    isHalfDay: NYSE_HALF_DAYS.has(ny.dateStr),
    closeMinutes: getNyseSessionCloseMinutes(ny.dateStr),
  };
}

/**
 * Maps any timestamp to its active NYSE race scoring split key (rolling forward after session close or over weekends/holidays).
 */
export function resolveNyseSplitKey(nowMs = Date.now()) {
  const ny = getNewYorkClockParts(nowMs);
  const closeMin = getNyseSessionCloseMinutes(ny.dateStr);
  const probeDateStr = ny.minutesOfDay >= closeMin ? nextCalendarDate(ny.dateStr) : ny.dateStr;
  for (const split of RACE_NYSE_SPLITS) {
    if (split >= probeDateStr) return split;
  }
  return probeDateStr;
}

function nextCalendarDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

function countDecimals(stepStr) {
  const s = String(stepStr);
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

/** Merge live predicted.gg Instrument metadata onto parsed contract specification. */
export function enrichContractFromApi(parsed, apiInst) {
  if (!apiInst) return parsed;
  const qtyInc = Number(apiInst.qty_increment ?? parsed.qtyIncrement);
  const minQty = Number(apiInst.min_qty ?? parsed.minQty);
  const priceInc = Number(apiInst.price_increment ?? parsed.priceIncrement);
  const multiplier = Number(apiInst.multiplier ?? parsed.multiplier);
  return {
    ...parsed,
    venue: apiInst.venue ?? parsed.venue,
    status: apiInst.status ?? 'active',
    tradable: Boolean(apiInst.tradable),
    closeOnly: Boolean(apiInst.close_only),
    multiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : parsed.multiplier,
    minQty: Number.isFinite(minQty) && minQty > 0 ? minQty : parsed.minQty,
    qtyIncrement: Number.isFinite(qtyInc) && qtyInc > 0 ? qtyInc : parsed.qtyIncrement,
    qtyDecimals: apiInst.qty_increment ? countDecimals(apiInst.qty_increment) : parsed.qtyDecimals,
    priceIncrement: Number.isFinite(priceInc) && priceInc > 0 ? priceInc : parsed.priceIncrement,
    priceDecimals: apiInst.price_increment ? countDecimals(apiInst.price_increment) : countDecimals(parsed.priceIncrement),
  };
}

/** Floor quantity strictly to an exact integer multiple of qtyIncrement, returning null if < minQty. */
export function snapQtyToIncrement(rawQty, minQty, qtyIncrement, decimals = null) {
  const inc = Number(qtyIncrement);
  const min = Number(minQty);
  if (!Number.isFinite(rawQty) || !Number.isFinite(inc) || inc <= 0 || rawQty + 1e-12 < min) {
    return null;
  }
  const steps = Math.floor((rawQty + 1e-9) / inc);
  const snapped = steps * inc;
  if (snapped + 1e-9 < min) return null;
  const dec = decimals ?? countDecimals(qtyIncrement);
  return snapped.toFixed(dec);
}

/** Snap limit price to exact multiple of priceIncrement. */
export function snapPriceToIncrement(rawPrice, priceIncrement, mode = 'nearest') {
  const inc = Number(priceIncrement);
  if (!Number.isFinite(rawPrice) || rawPrice <= 0 || !Number.isFinite(inc) || inc <= 0) {
    return null;
  }
  const ratio = rawPrice / inc;
  const steps =
    mode === 'ceil'
      ? Math.ceil(ratio - 1e-9)
      : mode === 'floor'
        ? Math.floor(ratio + 1e-9)
        : Math.round(ratio);
  const snapped = Math.max(inc, steps * inc);
  return snapped.toFixed(countDecimals(priceIncrement));
}

/**
 * Live Option Instrument Registry backed by predicted.gg /v1/instruments with TTL caching.
 */
export class OptionInstrumentRegistry {
  constructor({ apiFetch, ttlMs = 15 * 60 * 1000 } = {}) {
    this.apiFetch = apiFetch;
    this.ttlMs = ttlMs;
    this.underlyingCache = new Map();
    this.symbolCache = new Map();
  }

  /**
   * Discover option contracts listed on predicted.gg for a given underlying
   * (automatically normalizing BTC_USDC -> BTC-USD, ETH_USDC -> ETH-USD).
   */
  async listByUnderlying(underlying, { maxPages = 3, nowMs = Date.now() } = {}) {
    const queryUnderlying = normalizePredictedUnderlying(underlying);
    const cached = this.underlyingCache.get(queryUnderlying);
    if (cached && nowMs - cached.fetchedAt < this.ttlMs) {
      return cached.contracts;
    }
    if (!this.apiFetch) return [];

    const rawItems = [];
    let cursor = '';
    let pages = 0;

    while (pages < maxPages) {
      const qs = new URLSearchParams({
        asset_class: 'option',
        underlying: queryUnderlying,
        limit: '500',
      });
      if (cursor) qs.set('cursor', cursor);
      const doc = await this.apiFetch(`/v1/instruments?${qs.toString()}`);
      const pageItems = Array.isArray(doc?.items) ? doc.items : [];
      rawItems.push(...pageItems);
      pages += 1;
      if (!doc?.next_cursor) break;
      cursor = doc.next_cursor;
    }

    const contracts = [];
    for (const item of rawItems) {
      if (item.status !== 'active') continue;
      const parsed = parseOptionContract(item.symbol);
      if (!parsed) continue;
      const enriched = enrichContractFromApi(parsed, item);
      contracts.push(enriched);
      this.symbolCache.set(enriched.symbol, { contract: enriched, fetchedAt: nowMs });
    }

    this.underlyingCache.set(queryUnderlying, { contracts, fetchedAt: nowMs });
    return contracts;
  }

  /**
   * Direct O(1) live verification via GET /v1/instruments/{symbol} before order placement.
   * Essential for US OCC symbols (where full chain has 8,000+ strikes) and fresh tradability check.
   */
  async verifySymbolLive(symbol, { forceRefresh = false, nowMs = Date.now() } = {}) {
    const clean = String(symbol ?? '').trim().toUpperCase();
    const parsed = parseOptionContract(clean);
    if (!parsed) return null;

    if (!forceRefresh) {
      const cached = this.symbolCache.get(clean);
      if (cached && nowMs - cached.fetchedAt < 60_000) {
        return cached.contract;
      }
    }
    if (!this.apiFetch) {
      return { ...parsed, status: 'active', tradable: true, closeOnly: false };
    }

    try {
      const item = await this.apiFetch(`/v1/instruments/${encodeURIComponent(clean)}`);
      if (!item || item.asset_class !== 'option') return null;
      const enriched = enrichContractFromApi(parsed, item);
      this.symbolCache.set(clean, { contract: enriched, fetchedAt: nowMs });
      return enriched;
    } catch {
      return null;
    }
  }
}

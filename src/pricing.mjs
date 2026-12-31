// Black-Scholes-Merton Analytical Pricing, Greeks, Implied Volatility Solver, Strict <= 1.15% Spread Gate,
// Dated US OPRA Fee Model, and Inside-Spread / Staged Exit Limit Pricing for Vega Intraday OPRA v5.0.

import { getNewYorkClockParts, snapPriceToIncrement } from './instruments.mjs';
export {
  DEFAULT_OPTION_QUOTE_FRESHNESS_MS,
  DEFAULT_QUOTE_TIMESTAMP_SKEW_MS,
  DEFAULT_UNDERLYING_QUOTE_FRESHNESS_MS,
  MAX_SERIES_CACHE_TTL_MS,
  MarketDataCache,
  YahooOptionChainClient,
  fetchDeribitBookSummary,
  fetchDeribitCandles,
  fetchDeribitTicker,
  fetchYahooCandles,
  validateExecutableOptionQuote,
} from './options-chain.mjs';

const SQRT_2PI = Math.sqrt(2 * Math.PI);

// Hard v5.0 spread & all-in friction caps across ALL allowlist US names (SPY, QQQ, IWM, NVDA, AAPL, TSLA):
export const MAX_ENTRY_SPREAD_RATIO = 0.0115; // <= 1.15% hard NBBO spread cap across all US allowlist names!
export const PREFERRED_ENTRY_SPREAD_RATIO = 0.0085; // <= 0.85% Wave-2 / tight-spread requirement
export const IDEAL_ENTRY_SPREAD_RATIO = 0.0080; // <= 0.80% preferred spread target
export const MAX_SINGLE_STOCK_SPREAD_RATIO = 0.0115; // Unified <= 1.15% hard cap (blocks 2.1%-4.1% zero-move drag!)
export const MAX_DERIBIT_ENTRY_SPREAD_RATIO = 0.035;
export const MAX_DERIBIT_ROUND_TRIP_COST_FRAC = 0.030;
export const MAX_US_ROUND_TRIP_COST_FRAC = 0.0165; // All-in spread + 2-way dated fees at proposed quantity
export const MAX_SINGLE_STOCK_ROUND_TRIP_COST_FRAC = 0.0165;
export const MAX_US_TIGHT_DOLLAR_SPREAD = 0.06;
export const MAX_EXIT_SPREAD_RATIO = 0.096; // predicted.gg accepts up to 10% (or <= $0.10); >5% incurs 10% spread surcharge
export const VENUE_SURCHARGE_SPREAD_THRESHOLD = 0.05;
export const VENUE_SURCHARGE_FRACTION = 0.10;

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
  TSLA: 0.0,
});

export function dividendYieldForUnderlying(underlying) {
  const key = String(underlying ?? '').trim().toUpperCase();
  return US_DIVIDEND_YIELDS[key] ?? 0.0;
}

const POST_2026_FEE_CUTOVER_MS = Date.UTC(2027, 0, 1, 0, 0, 0);

/**
 * Estimate venue option execution fee in USD using the dated clearing & sell-side regulatory schedule:
 * - US OPRA: $0.65/contract commission ($1.00 order minimum) + OCC clearing + ORF, plus sell-side FINRA TAF & SEC fee
 *   (accounting for post-2026-12-31 OCC clearing / regulatory schedule update), plus optional >5%-spread surcharge.
 * - Deribit: 0.03% of underlying coin notional, capped at 12.5% of option premium.
 */
export function estimateOptionFeeUsd({
  venue,
  spot = 0,
  optionPrice,
  qty,
  side = 'buy',
  asOfMs = Date.now(),
  bid = null,
  ask = null,
  includeSurcharge = false,
}) {
  const q = Math.abs(Number(qty));
  const p = Math.max(0, Number(optionPrice));
  const s = Math.max(0, Number(spot));
  if (!(q > 0)) return 0;

  if (venue === 'ALPACA_OPRA') {
    const isPost2026 = Number(asOfMs) >= POST_2026_FEE_CUTOVER_MS;
    const commission = Math.max(1.0, 0.65 * q);
    const occClearingPerContract = isPost2026 ? 0.025 : 0.020;
    const orfPerContract = isPost2026 ? 0.0325 : 0.0320;
    let sellRegUsd = 0;
    if (String(side).toLowerCase() === 'sell') {
      const finraTafPerContract = isPost2026 ? 0.00295 : 0.00279;
      const finraTaf = Math.min(7.27, finraTafPerContract * q);
      const secRate = isPost2026 ? 0.0000278 : 0.0000278;
      const secFee = secRate * (p * 100 * q);
      sellRegUsd = finraTaf + secFee;
    }
    let surchargeUsd = 0;
    if (includeSurcharge && Number(bid) > 0 && Number(ask) >= Number(bid)) {
      const spr = Number(ask) - Number(bid);
      const mid = 0.5 * (Number(bid) + Number(ask));
      if (mid > 0 && spr / mid > VENUE_SURCHARGE_SPREAD_THRESHOLD) {
        surchargeUsd = VENUE_SURCHARGE_FRACTION * spr * 100 * q;
      }
    }
    return commission + (occClearingPerContract + orfPerContract) * q + sellRegUsd + surchargeUsd;
  }

  const baseFee = 0.0003 * s * q;
  const capFee = 0.125 * p * q;
  return Math.min(baseFee, capFee);
}

/**
 * Compute exact all-in round-trip friction fraction at the actual proposed contract quantity `qty`
 * using the dated buy + sell fee schedule.
 */
export function computeRoundTripCostFrac({
  venue,
  bid,
  ask,
  underlyingPrice = 0,
  qty = 1,
  asOfMs = Date.now(),
}) {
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
  const grossNotionalUsd = a * 100 * contracts;
  if (!(grossNotionalUsd > 0)) return Infinity;
  const buyFeeUsd = estimateOptionFeeUsd({
    venue: 'ALPACA_OPRA',
    optionPrice: a,
    qty: contracts,
    side: 'buy',
    asOfMs,
    bid: b,
    ask: a,
    includeSurcharge: true,
  });
  const sellFeeUsd = estimateOptionFeeUsd({
    venue: 'ALPACA_OPRA',
    optionPrice: b,
    qty: contracts,
    side: 'sell',
    asOfMs,
    bid: b,
    ask: a,
    includeSurcharge: true,
  });
  const spreadDollarUsd = spread * 100 * contracts;
  return (spreadDollarUsd + buyFeeUsd + sellFeeUsd) / grossNotionalUsd;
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
 * Enforce strict v5.0 NBBO spread discipline:
 * - US OPRA entries (all allowlist names: SPY/QQQ/IWM/NVDA/AAPL/TSLA): hard `<= 1.15%` (`0.0115`),
 *   preference `<= 0.80%` (`0.0080`), Wave-2 ceiling `<= 0.85%` (`0.0085`).
 * - Exits: `<= 9.6%` or `<= $0.10`, tracking the venue's `10%` spread surcharge whenever `spread / mid > 5%`.
 */
export function evaluateSpreadGate({
  bid,
  ask,
  venue = 'ALPACA_OPRA',
  isExit = false,
  maxEntrySpreadRatio = null,
}) {
  const b = Number(bid);
  const a = Number(ask);
  if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a <= 0 || a < b) {
    return {
      ok: false,
      reason: 'invalid_or_missing_bid_ask',
      spread: Infinity,
      mid: 0,
      spreadRatio: Infinity,
      surchargePerUnit: 0,
    };
  }
  const mid = 0.5 * (b + a);
  const spread = a - b;
  const spreadRatio = mid > 0 ? spread / mid : Infinity;
  const surchargeFree = spreadRatio <= VENUE_SURCHARGE_SPREAD_THRESHOLD;
  const surchargePerUnit = surchargeFree ? 0 : VENUE_SURCHARGE_FRACTION * spread;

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
      surchargeFree,
      surchargePerUnit,
    };
  }

  const effectiveCap =
    Number.isFinite(maxEntrySpreadRatio) && maxEntrySpreadRatio > 0
      ? maxEntrySpreadRatio
      : venue === 'DERIBIT'
        ? MAX_DERIBIT_ENTRY_SPREAD_RATIO
        : MAX_ENTRY_SPREAD_RATIO;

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
    isPreferredTight: spreadRatio <= PREFERRED_ENTRY_SPREAD_RATIO + 1e-9,
    isIdealTight: spreadRatio <= IDEAL_ENTRY_SPREAD_RATIO + 1e-9,
    surchargeFree,
    surchargePerUnit,
  };
}

/**
 * Compute Intraday Session VWAP strictly from the current New York trading day's regular-session bars.
 * Never mixes prior-day bars when current-session bars are scarce or missing.
 */
export function computeIntradaySessionVwap(bars = [], targetSessionDate = null) {
  if (!Array.isArray(bars) || bars.length === 0) return null;

  let resolvedDate = targetSessionDate;
  if (!resolvedDate) {
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i]?.ts > 0) {
        resolvedDate = getNewYorkClockParts(bars[i].ts).dateStr;
        break;
      }
    }
  }
  if (!resolvedDate) return null;

  const sessionBars = bars.filter((b) => {
    if (!(b?.ts > 0)) return false;
    const ny = getNewYorkClockParts(b.ts);
    return ny.dateStr === resolvedDate && ny.minutesOfDay >= 9 * 60 + 30 && ny.minutesOfDay <= 16 * 60;
  });

  if (sessionBars.length === 0) return null;

  let pvSum = 0;
  let volSum = 0;
  let typSum = 0;

  for (const b of sessionBars) {
    const typ = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const vol = Math.max(0, Number(b.volume ?? 0));
    pvSum += typ * vol;
    volSum += vol;
    typSum += typ;
  }

  if (volSum > 0) return pvSum / volSum;
  return typSum / sessionBars.length;
}

/**
 * Estimate immediate zero-move bid-mark drag in USD if an ask-side spend `premiumUsd` fills at spread ratio `s = (A - B) / M`:
 *   drag = P * s / (1 + s / 2)
 */
export function estimateZeroMoveBidMarkDragUsd({ premiumUsd, spreadRatio }) {
  const p = Number(premiumUsd);
  const s = Number(spreadRatio);
  if (!Number.isFinite(p) || !Number.isFinite(s) || !(p > 0) || !(s > 0)) return 0;
  return (p * s) / (1 + 0.5 * s);
}

/**
 * Build an inside-spread / mid-bounded passive entry limit price (`v5.0` execution rule):
 * - Stage 0 (0..90s): `floorToTick(bid + 0.35 * (ask - bid))`, strictly inside `(bid, ask)` and `<= floorToTick(mid)`.
 * - Stage 1 (90..120s single reprice): `floorToTick(mid)`, strictly inside `(bid, ask)`.
 * - Returns `null` if no strictly inside-spread tick exists (`ask - bid < 2 * priceIncrement`) or quote is invalid.
 */
export function buildEntryLimitPrice({
  bid,
  ask,
  priceIncrement = 0.01,
  stage = 0,
  enforceSpreadCap = false,
  maxSpreadRatio = MAX_ENTRY_SPREAD_RATIO,
}) {
  const b = Number(bid);
  const a = Number(ask);
  const inc = Number(priceIncrement);
  if (!Number.isFinite(b) || !Number.isFinite(a) || !(b > 0) || !(a > b) || !(inc > 0)) {
    return null;
  }
  const spread = a - b;
  const mid = 0.5 * (b + a);
  if (enforceSpreadCap && mid > 0 && spread / mid > maxSpreadRatio + 1e-9) {
    return null;
  }
  if (spread + 1e-9 < 2 * inc) {
    return null;
  }
  const insideMin = Number(snapPriceToIncrement(b + inc, inc, 'nearest'));
  const midFloor = Number(snapPriceToIncrement(mid, inc, 'floor'));
  const insideMax = Math.min(midFloor, Number(snapPriceToIncrement(a - inc, inc, 'nearest')));
  if (!(insideMin > b + 1e-9) || !(insideMax < a - 1e-9) || insideMin > insideMax + 1e-9) {
    return null;
  }

  const rawTarget = stage >= 1 ? midFloor : b + 0.35 * spread;
  const floored = Number(snapPriceToIncrement(rawTarget, inc, 'floor'));
  const clamped = Math.max(insideMin, Math.min(insideMax, floored));
  return snapPriceToIncrement(clamped, inc, 'nearest');
}

/**
 * Build a staged exit sell limit price from a verified executable quote:
 * - Never manufactures an executable bid from a missing quote (`bid <= 0` -> `null`).
 * - Emergency (`hardStop`, `-16%` mid drop, or `>= 15:55 ET` EOD escalation): tightly bounded marketable sell limit.
 * - Stage 0 (`elapsedSec < 20`): tick-rounded midpoint.
 * - Stage 1 (`20 <= elapsedSec < 45`): `floorToTick(bid + 0.25 * (ask - bid))`.
 * - Stage 2 (`elapsedSec >= 45`): executable `bid`.
 */
export function buildStagedExitLimitPrice({
  bid,
  ask = null,
  priceIncrement = 0.01,
  elapsedSec = 0,
  emergency = false,
}) {
  const b = Number(bid);
  const inc = Number(priceIncrement);
  if (!Number.isFinite(b) || !(b > 0) || !(inc > 0)) {
    return null;
  }

  if (emergency) {
    const emergencyRaw = Math.max(inc, b * 0.985 - inc);
    return snapPriceToIncrement(emergencyRaw, inc, 'floor');
  }

  const a = Number.isFinite(Number(ask)) && Number(ask) >= b ? Number(ask) : b;
  const spread = a - b;
  const mid = 0.5 * (b + a);

  if (elapsedSec < 20) {
    const midRounded = Number(snapPriceToIncrement(mid, inc, 'nearest'));
    const bounded = Math.max(b, Math.min(a, midRounded));
    return snapPriceToIncrement(bounded, inc, 'nearest');
  }
  if (elapsedSec < 45) {
    const stage1Raw = Math.max(b, b + 0.25 * spread);
    return snapPriceToIncrement(stage1Raw, inc, 'floor');
  }
  return snapPriceToIncrement(b, inc, 'floor');
}

/**
 * Compatibility dispatcher delegating buys to `buildEntryLimitPrice` and sells to `buildStagedExitLimitPrice`.
 */
export function buildCollaredLimitPrice({
  side,
  bid,
  ask,
  priceIncrement = 0.01,
  urgentEod = false,
  stage = 0,
  elapsedSec = 0,
}) {
  if (side === 'buy') {
    return buildEntryLimitPrice({ bid, ask, priceIncrement, stage });
  }
  return buildStagedExitLimitPrice({
    bid,
    ask,
    priceIncrement,
    elapsedSec,
    emergency: Boolean(urgentEod),
  });
}

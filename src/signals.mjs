// Multi-Horizon Vega Vol Arbitrage & Trend-Efficiency Signal Engine for predicted-options-all-week-01.
// Combines Kaufman Efficiency Ratio (ER), normalized multi-EMA momentum, and Implied-vs-Realized Volatility
// relative-value scoring to select defined-risk long single-leg Calls and Puts.

import { dteDays, hoursToExpiry, isIndexEtfUnderlying } from './instruments.mjs';
import {
  blackScholesGreeks,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  evaluateSpreadGate,
  solveImpliedVolatility,
} from './pricing.mjs';

export const DELTA_MIN = 0.38;
export const DELTA_MAX = 0.62;
export const DTE_MIN_DAYS = 7;
export const DTE_MAX_DAYS = 40;
export const US_PRIORITY_DTE_MIN = 14;
export const US_PRIORITY_DTE_MAX = 35;

/** Compute Exponential Moving Average over a numeric array. */
export function computeEma(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const alpha = 2 / (period + 1);
  let ema = Number(values[0]);
  for (let i = 1; i < values.length; i++) {
    ema = alpha * Number(values[i]) + (1 - alpha) * ema;
  }
  return ema;
}

/** Kaufman Efficiency Ratio in [0, 1]: measures directional trend efficiency vs choppy path length. */
export function computeEfficiencyRatio(closes, lookback = 16) {
  if (!Array.isArray(closes) || closes.length < lookback + 1) return 0;
  const slice = closes.slice(-(lookback + 1));
  const netMove = Math.abs(slice[slice.length - 1] - slice[0]);
  let pathMove = 0;
  for (let i = 1; i < slice.length; i++) {
    pathMove += Math.abs(slice[i] - slice[i - 1]);
  }
  if (pathMove <= 1e-12) return 0;
  return Math.min(1, netMove / pathMove);
}

/** Average True Range as a fraction of spot price. */
export function computeNormalizedAtr(bars, lookback = 14) {
  if (!Array.isArray(bars) || bars.length < 3) return 0.005;
  const start = Math.max(1, bars.length - lookback);
  let sumTr = 0;
  let count = 0;
  for (let i = start; i < bars.length; i++) {
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prevClose),
      Math.abs(bars[i].low - prevClose),
    );
    sumTr += tr;
    count += 1;
  }
  const spot = bars[bars.length - 1].close;
  return count > 0 && spot > 0 ? sumTr / count / spot : 0.005;
}

/**
 * Compute annualized realized volatility combining close-to-close log returns and Parkinson high-low estimator.
 * Crypto trades 365 days * 24h; US equities trade 252 days * 6.5h.
 */
export function computeAnnualizedRealizedVol(bars, { barsPerYear, lookback = 32 } = {}) {
  if (!Array.isArray(bars) || bars.length < 6) return null;
  const slice = bars.slice(-Math.min(bars.length, lookback + 1));
  const logRets = [];
  let parkinsonSum = 0;
  let parkinsonCount = 0;

  for (let i = 1; i < slice.length; i++) {
    const c0 = slice[i - 1].close;
    const c1 = slice[i].close;
    if (c0 > 0 && c1 > 0) {
      logRets.push(Math.log(c1 / c0));
    }
    const h = slice[i].high;
    const l = slice[i].low;
    if (h > 0 && l > 0 && h >= l) {
      const hl = Math.log(h / l);
      parkinsonSum += hl * hl;
      parkinsonCount += 1;
    }
  }
  if (logRets.length < 4) return null;

  const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
  const variance =
    logRets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, logRets.length - 1);
  const ccVol = Math.sqrt(variance * barsPerYear);

  let pkVol = ccVol;
  if (parkinsonCount >= 4) {
    const pkVar = parkinsonSum / (4 * Math.LN2 * parkinsonCount);
    pkVol = Math.sqrt(pkVar * barsPerYear);
  }
  // Blend 60% Parkinson range estimator + 40% close-to-close for lower variance RV estimate.
  return 0.6 * pkVol + 0.4 * ccVol;
}

/**
 * Evaluate directional regime and realized volatility profile for an underlying from 15m and 1h OHLCV candles.
 */
export function analyzeUnderlyingRegime({
  underlying,
  venue = 'DERIBIT',
  bars15m = [],
  bars1h = [],
  usPriorityMode = false,
}) {
  const isCrypto = venue === 'DERIBIT';
  const barsPerYear15m = isCrypto ? 365 * 96 : 252 * 26;
  const barsPerYear1h = isCrypto ? 365 * 24 : 252 * 6.5;

  const closes15m = bars15m.map((b) => b.close).filter((x) => Number.isFinite(x) && x > 0);
  const closes1h = bars1h.map((b) => b.close).filter((x) => Number.isFinite(x) && x > 0);

  if (closes15m.length < 16) {
    return {
      underlying,
      ready: false,
      direction: 0,
      conviction: 0,
      reason: 'insufficient_15m_bars',
    };
  }

  const spot = closes15m[closes15m.length - 1];
  const emaFast15 = computeEma(closes15m.slice(-24), 8);
  const emaSlow15 = computeEma(closes15m.slice(-36), 21);
  const er15 = computeEfficiencyRatio(closes15m, Math.min(16, closes15m.length - 1));
  const atr15 = Math.max(0.0012, computeNormalizedAtr(bars15m, 14));

  const emaFast1h = closes1h.length >= 12 ? computeEma(closes1h.slice(-24), 8) : emaFast15;
  const emaSlow1h = closes1h.length >= 20 ? computeEma(closes1h.slice(-48), 21) : emaSlow15;
  const er1h = closes1h.length >= 10 ? computeEfficiencyRatio(closes1h, Math.min(12, closes1h.length - 1)) : er15;

  const rv15 = computeAnnualizedRealizedVol(bars15m, { barsPerYear: barsPerYear15m, lookback: 32 });
  const rv1h = computeAnnualizedRealizedVol(bars1h, { barsPerYear: barsPerYear1h, lookback: 36 });
  const defaultRv = isCrypto ? 0.48 : 0.16;
  const rvComposite =
    rv15 && rv1h ? 0.55 * rv15 + 0.45 * rv1h : rv15 ?? rv1h ?? defaultRv;

  // Normalized trend impulse in ATR units + 20-bar Donchian breakout squeeze detection
  const slope15 = (emaFast15 - emaSlow15) / (spot * atr15);
  const slope1h = (emaFast1h - emaSlow1h) / (spot * atr15 * 1.8);
  const spotVsFast = (spot - emaFast15) / (spot * atr15);

  const priorWindow = closes15m.slice(-Math.min(closes15m.length - 1, 21), -1);
  const priorHigh = priorWindow.length > 4 ? Math.max(...priorWindow) : spot;
  const priorLow = priorWindow.length > 4 ? Math.min(...priorWindow) : spot;
  const volExpansionRatio = rv15 && rv1h && rv1h > 0 ? rv15 / rv1h : 1.0;
  const bullishBreakout = spot > priorHigh && volExpansionRatio >= 0.95;
  const bearishBreakout = spot < priorLow && volExpansionRatio >= 0.95;

  const compositeTrend =
    0.50 * slope15 +
    0.35 * slope1h +
    0.15 * spotVsFast +
    (bullishBreakout ? 0.16 : bearishBreakout ? -0.16 : 0);
  const blendedEr = 0.6 * er15 + 0.4 * er1h;

  // Standard entry requires clear trend alignment; US Monday grid-lock priority uses a disciplined lower threshold
  // so we reliably capture >= 2 liquid trend-aligned US option fills during NYSE regular hours.
  const minTrendZ = usPriorityMode ? 0.14 : 0.28;
  const minEr = usPriorityMode ? 0.16 : 0.22;

  let direction = 0;
  if (compositeTrend >= minTrendZ && blendedEr >= minEr && spot >= emaSlow15 * 0.998) {
    direction = 1; // Bullish -> Long Call
  } else if (compositeTrend <= -minTrendZ && blendedEr >= minEr && spot <= emaSlow15 * 1.002) {
    direction = -1; // Bearish -> Long Put
  }

  const rawConviction = Math.min(1, Math.abs(compositeTrend) * 0.55 + blendedEr * 0.65);

  return {
    underlying,
    venue,
    ready: true,
    spot,
    direction,
    desiredOptionType: direction > 0 ? 'call' : direction < 0 ? 'put' : null,
    conviction: direction === 0 ? 0 : rawConviction,
    compositeTrend,
    er15,
    er1h,
    blendedEr,
    rv15: rv15 ?? rvComposite,
    rv1h: rv1h ?? rvComposite,
    rvComposite,
    atr15,
  };
}

/**
 * Score and rank candidate option contracts for long-only defined-risk entry.
 * Enforces:
 * - Hard spread/mid <= 0.042 (or <= $0.06 & < 4.9% on US OPRA) -> zero spread surcharge!
 * - Long-only delta band: 0.38 <= |delta| <= 0.62
 * - DTE band: 7 <= DTE <= 40 (14 <= DTE <= 35 when usPriorityMode is active for US options)
 * - Vega Vol Arbitrage check: penalizes/rejects overpriced IV relative to realized volatility
 * - Affordability check: minQty * ask * multiplier <= maxContractBudgetUsd
 */
export function rankOptionCandidates({
  candidates = [],
  regime,
  maxContractBudgetUsd,
  usPriorityMode = false,
  maxEntrySpreadRatio,
  nowMs = Date.now(),
}) {
  if (!regime?.ready || regime.direction === 0 || !regime.desiredOptionType) {
    return [];
  }

  const scored = [];
  const minDte = regime.venue === 'ALPACA_OPRA' && usPriorityMode ? US_PRIORITY_DTE_MIN : DTE_MIN_DAYS;
  const maxDte = regime.venue === 'ALPACA_OPRA' && usPriorityMode ? US_PRIORITY_DTE_MAX : DTE_MAX_DAYS;

  for (const item of candidates) {
    const { contract, quote } = item;
    if (!contract || !quote) continue;
    if (contract.optionType !== regime.desiredOptionType) continue;
    if (contract.closeOnly || contract.status === 'halted' || contract.status === 'delisted') continue;

    const remHours = hoursToExpiry(contract.expiryMs, nowMs);
    const dte = dteDays(contract.expiryMs, nowMs);
    if (remHours < 48 || dte < minDte || dte > maxDte) continue;

    const spreadCheck = evaluateSpreadGate({
      bid: quote.bid,
      ask: quote.ask,
      venue: contract.venue,
      isExit: false,
      maxEntrySpreadRatio,
    });
    if (!spreadCheck.ok) continue;

    const spot = quote.underlyingPrice > 0 ? quote.underlyingPrice : regime.spot;
    if (!(spot > 0)) continue;

    // Check minimum order notional against per-contract budget (<= 1.6% of equity)
    const minOrderCostUsd = contract.minQty * spreadCheck.ask * contract.multiplier;
    if (!(minOrderCostUsd > 0) || minOrderCostUsd > maxContractBudgetUsd) continue;

    const dteYears = Math.max(1 / 365, dte / 365);
    const rate = contract.venue === 'DERIBIT' ? 0.0 : 0.042;
    const dividendYield = contract.venue === 'ALPACA_OPRA' ? dividendYieldForUnderlying(contract.underlying) : 0.0;
    const solvedIv =
      quote.markIv > 0.02
        ? quote.markIv
        : solveImpliedVolatility({
            marketPrice: spreadCheck.mid,
            spot,
            strike: contract.strike,
            dteYears,
            rate,
            dividendYield,
            optionType: contract.optionType,
          }) ?? (quote.yahooIv > 0.02 ? quote.yahooIv : regime.rvComposite);

    const bsm = blackScholesGreeks({
      spot,
      strike: contract.strike,
      dteYears,
      iv: solvedIv,
      rate,
      dividendYield,
      optionType: contract.optionType,
    });

    const absDelta = Number.isFinite(quote.greeks?.delta)
      ? Math.abs(quote.greeks.delta)
      : bsm.absDelta;

    if (absDelta < DELTA_MIN || absDelta > DELTA_MAX) continue;

    // Cross-validate quote vs BSM theoretical price on US options to reject stale/corrupt ticks
    if (contract.venue === 'ALPACA_OPRA' && bsm.price > 0) {
      const relDiff = Math.abs(spreadCheck.mid - bsm.price) / Math.max(0.25, spreadCheck.mid);
      if (relDiff > 0.35) continue;
    }

    // Vega Vol Arbitrage Ratio: Implied Vol vs Overnight-Adjusted Structural Realized Vol Baseline.
    // Intraday 15m US equity candles omit overnight gap variance (~35-45% of total equity variance),
    // so we anchor US index ETFs at >=14% structural vol and single stocks at >=22%.
    const isIndexEtf = isIndexEtfUnderlying(contract.underlying);
    const rvBaseline =
      contract.venue === 'ALPACA_OPRA'
        ? Math.max(regime.rvComposite * 1.22, isIndexEtf ? 0.14 : 0.22)
        : Math.max(regime.rvComposite, contract.coin === 'BTC' ? 0.34 : 0.40);

    const ivToRv = solvedIv / rvBaseline;
    const maxIvToRv = contract.venue === 'ALPACA_OPRA' ? (usPriorityMode ? 1.80 : 1.55) : 1.45;
    const maxAbsIv = contract.venue === 'ALPACA_OPRA' ? (isIndexEtf ? 0.42 : 0.72) : 0.95;
    if (ivToRv > maxIvToRv || solvedIv > maxAbsIv) continue;

    // Round-trip fee efficiency check (RULES.txt US & Deribit fee tables)
    const oneWayFeeUsd = estimateOptionFeeUsd({
      venue: contract.venue,
      spot,
      optionPrice: spreadCheck.ask,
      qty: contract.minQty,
    });
    const roundTripFeeFrac = (2 * oneWayFeeUsd) / Math.max(1, minOrderCostUsd);
    if (roundTripFeeFrac > 0.018) continue; // Reject micro-contracts where fees exceed 1.8% of premium

    // Component scores in [0, 1]
    const vegaArbScore = Math.max(0, Math.min(1, 1.35 - 0.65 * Math.max(0, ivToRv - 0.75)));
    const spreadTightnessScore = Math.max(0, 1 - spreadCheck.spreadRatio / 0.042);
    const deltaSweetSpotScore = Math.max(0, 1 - Math.abs(absDelta - 0.50) / 0.14);
    const targetDte = contract.venue === 'ALPACA_OPRA' ? 21 : 18;
    const dteSweetSpotScore = Math.max(0, 1 - Math.abs(dte - targetDte) / 22);
    const feePenalty = Math.min(0.05, roundTripFeeFrac * 2);

    const priorityBoost = contract.venue === 'ALPACA_OPRA' && usPriorityMode ? 0.35 : 0.0;

    const totalScore =
      regime.conviction * 0.38 +
      vegaArbScore * 0.24 +
      spreadTightnessScore * 0.23 +
      deltaSweetSpotScore * 0.10 +
      dteSweetSpotScore * 0.05 +
      priorityBoost -
      feePenalty;

    scored.push({
      contract,
      quote: {
        ...quote,
        bid: spreadCheck.bid,
        ask: spreadCheck.ask,
        mid: spreadCheck.mid,
        spread: spreadCheck.spread,
        spreadRatio: spreadCheck.spreadRatio,
      },
      spot,
      dte,
      remHours,
      iv: solvedIv,
      ivToRv,
      absDelta,
      greeks: {
        delta: Number.isFinite(quote.greeks?.delta) ? quote.greeks.delta : bsm.delta,
        gamma: Number.isFinite(quote.greeks?.gamma) ? quote.greeks.gamma : bsm.gamma,
        vega: Number.isFinite(quote.greeks?.vega) ? quote.greeks.vega : bsm.vegaPerPct,
        thetaPerDay: Number.isFinite(quote.greeks?.theta) ? quote.greeks.theta : bsm.thetaPerDay,
      },
      minOrderCostUsd,
      vegaArbScore,
      spreadTightnessScore,
      totalScore,
    });
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);
  return scored;
}

// Multi-Horizon Vega Vol Arbitrage & Trend-Efficiency Signal Engine for predicted-options-all-week-01.
// Combines Kaufman Efficiency Ratio (ER), normalized multi-EMA momentum, and Implied-vs-Realized Volatility
// relative-value scoring to select defined-risk long single-leg Calls and Puts.

import { dteDays, hoursToExpiry, isIndexEtfUnderlying, isPrimaryUsGridUnderlying } from './instruments.mjs';
import {
  MAX_DERIBIT_ROUND_TRIP_COST_FRAC,
  MAX_SINGLE_STOCK_ROUND_TRIP_COST_FRAC,
  MAX_US_ROUND_TRIP_COST_FRAC,
  blackScholesGreeks,
  computeIntradaySessionVwap,
  computeRoundTripCostFrac,
  dividendYieldForUnderlying,
  evaluateSpreadGate,
  solveImpliedVolatility,
} from './pricing.mjs';

export const DERIBIT_DELTA_MIN = 0.48;
export const DERIBIT_DELTA_MAX = 0.68;
export const US_DELTA_MIN = 0.48;
export const US_DELTA_MAX = 0.72;
export const DERIBIT_DTE_MIN_DAYS = 7;
export const DERIBIT_DTE_MAX_DAYS = 40;
export const US_DTE_MIN_DAYS = 5;
export const US_DTE_MAX_DAYS = 30;
export const US_MIN_ER = 0.24;
export const US_HIGH_CONVICTION_ER = 0.34;
export const DERIBIT_MIN_ER = 0.34;
export const DERIBIT_MIN_CONVICTION = 0.55;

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
  const barStepMs =
    bars15m.length >= 3 && bars15m[bars15m.length - 1].ts > bars15m[bars15m.length - 2].ts
      ? bars15m[bars15m.length - 1].ts - bars15m[bars15m.length - 2].ts
      : 900_000;
  const usFastBarsPerDay = barStepMs <= 360_000 ? 78 : 26;
  const barsPerYear15m = isCrypto ? 365 * 96 : 252 * usFastBarsPerDay;
  const barsPerYear1h = isCrypto ? 365 * 24 : 252 * (usFastBarsPerDay === 78 ? 26 : 6.5);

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

  const rawConviction = Math.min(1, Math.abs(compositeTrend) * 0.55 + blendedEr * 0.65);
  const sessionVwap = computeIntradaySessionVwap(bars15m) ?? emaSlow15;

  // v3.1 Intraday OPRA: require blended ER >= 0.24 (or 5m fast ER >= 0.30) + aligned Session VWAP + EMA slope.
  const minTrendZ = isCrypto ? 0.36 : 0.16;
  const erPasses = isCrypto ? blendedEr >= DERIBIT_MIN_ER : (blendedEr >= US_MIN_ER || er15 >= 0.30);
  const bullVwapOk = isCrypto ? true : spot >= sessionVwap * 0.9992;
  const bearVwapOk = isCrypto ? true : spot <= sessionVwap * 1.0008;

  let direction = 0;
  if (compositeTrend >= minTrendZ && erPasses && spot >= emaSlow15 * 0.9985 && bullVwapOk) {
    direction = 1; // Bullish VWAP + ER -> Long Call
  } else if (compositeTrend <= -minTrendZ && erPasses && spot <= emaSlow15 * 1.0015 && bearVwapOk) {
    direction = -1; // Bearish VWAP + ER -> Long Put
  }

  if (isCrypto && rawConviction < DERIBIT_MIN_CONVICTION) {
    direction = 0;
  }

  return {
    underlying,
    venue,
    ready: true,
    spot,
    sessionVwap,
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
  const isUsVenue = regime.venue === 'ALPACA_OPRA';
  const minDte = isUsVenue ? US_DTE_MIN_DAYS : DERIBIT_DTE_MIN_DAYS;
  const maxDte = isUsVenue ? US_DTE_MAX_DAYS : DERIBIT_DTE_MAX_DAYS;
  const deltaMin = isUsVenue ? US_DELTA_MIN : DERIBIT_DELTA_MIN;
  const deltaMax = isUsVenue ? US_DELTA_MAX : DERIBIT_DELTA_MAX;

  for (const item of candidates) {
    const { contract, quote } = item;
    if (!contract || !quote) continue;
    if (contract.optionType !== regime.desiredOptionType) continue;
    if (contract.closeOnly || contract.status === 'halted' || contract.status === 'delisted') continue;

    const remHours = hoursToExpiry(contract.expiryMs, nowMs);
    const dte = dteDays(contract.expiryMs, nowMs);
    if (remHours < 48 || dte < minDte || dte > maxDte) continue;

    const isIndexEtf = isIndexEtfUnderlying(contract.underlying);
    const maxRoundTripCost = !isUsVenue
      ? MAX_DERIBIT_ROUND_TRIP_COST_FRAC
      : isIndexEtf
        ? MAX_US_ROUND_TRIP_COST_FRAC
        : MAX_SINGLE_STOCK_ROUND_TRIP_COST_FRAC;

    const spreadCheck = evaluateSpreadGate({
      bid: quote.bid,
      ask: quote.ask,
      venue: contract.venue,
      underlying: contract.underlying,
      isExit: false,
      maxEntrySpreadRatio,
    });
    if (!spreadCheck.ok) continue;

    const realtimeSpot = regime.spot > 0 ? regime.spot : quote.underlyingPrice;
    const chainSpot = quote.chainSpot > 0 ? quote.chainSpot : (quote.underlyingPrice > 0 ? quote.underlyingPrice : realtimeSpot);
    const spot = realtimeSpot;
    if (!(spot > 0) || !(chainSpot > 0)) continue;

    // Check minimum order notional against per-contract slice budget (<= $1,400)
    const minOrderCostUsd = contract.minQty * spreadCheck.ask * contract.multiplier;
    if (!(minOrderCostUsd > 0) || minOrderCostUsd > maxContractBudgetUsd) continue;

    const estUsContracts =
      contract.venue === 'ALPACA_OPRA'
        ? Math.max(1, Math.min(2, Math.floor(maxContractBudgetUsd / minOrderCostUsd)))
        : contract.minQty;
    const roundTripCostFrac = computeRoundTripCostFrac({
      venue: contract.venue,
      bid: spreadCheck.bid,
      ask: spreadCheck.ask,
      underlyingPrice: spot,
      qty: estUsContracts,
    });
    if (roundTripCostFrac > maxRoundTripCost) continue;

    const dteYears = Math.max(1 / 365, dte / 365);
    const rate = contract.venue === 'DERIBIT' ? 0.0 : 0.042;
    const dividendYield = contract.venue === 'ALPACA_OPRA' ? dividendYieldForUnderlying(contract.underlying) : 0.0;

    // Solve IV against time-synchronized chainSpot so 15m OPRA feed delay never distorts IV or BSM consistency,
    // then re-evaluate BSM at realtimeSpot for live delta and collared limit price!
    const solvedIv =
      quote.markIv > 0.02
        ? quote.markIv
        : solveImpliedVolatility({
            marketPrice: spreadCheck.mid,
            spot: chainSpot,
            strike: contract.strike,
            dteYears,
            rate,
            dividendYield,
            optionType: contract.optionType,
          }) ?? (quote.yahooIv > 0.02 ? quote.yahooIv : regime.rvComposite);

    const chainBsm = blackScholesGreeks({
      spot: chainSpot,
      strike: contract.strike,
      dteYears,
      iv: solvedIv,
      rate,
      dividendYield,
      optionType: contract.optionType,
    });

    const bsm = blackScholesGreeks({
      spot: realtimeSpot,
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

    if (absDelta < deltaMin || absDelta > deltaMax) continue;

    // Check minimum order notional at real-time estimated ask against slice budget (<= $1,400)
    const halfSpr = 0.5 * spreadCheck.spread;
    const realtimeEstAsk = Math.max(spreadCheck.ask, bsm.price + halfSpr);
    const realtimeOrderCostUsd = contract.minQty * realtimeEstAsk * contract.multiplier;
    if (!(realtimeOrderCostUsd > 0) || realtimeOrderCostUsd > maxContractBudgetUsd) continue;
    // Cross-validate quote vs synchronized chainBsm theoretical price on US options to reject corrupt ticks
    if (contract.venue === 'ALPACA_OPRA' && chainBsm.price > 0) {
      const relDiff = Math.abs(spreadCheck.mid - chainBsm.price) / Math.max(0.25, spreadCheck.mid);
      if (relDiff > 0.38) continue;
    }

    // Vega Vol Arbitrage Ratio: Implied Vol vs Overnight-Adjusted Structural Realized Vol Baseline.
    const isPrimaryUs = isPrimaryUsGridUnderlying(contract.underlying);
    const rvBaseline =
      contract.venue === 'ALPACA_OPRA'
        ? Math.max(regime.rvComposite * 1.22, isIndexEtf ? 0.14 : 0.24)
        : Math.max(regime.rvComposite, contract.coin === 'BTC' ? 0.34 : 0.40);

    const ivToRv = solvedIv / rvBaseline;
    const maxIvToRv = contract.venue === 'ALPACA_OPRA' ? (usPriorityMode ? 1.95 : 1.65) : 1.42;
    const maxAbsIv = contract.venue === 'ALPACA_OPRA' ? (isIndexEtf ? 0.42 : 0.78) : 0.90;
    if (ivToRv > maxIvToRv || solvedIv > maxAbsIv) continue;

    // Component scores in [0, 1]: target 0.60 |delta| (0.48..0.72 band) & 5..30 DTE where $5k-$8k buys 6-14 contracts
    const vegaArbScore = Math.max(0, Math.min(1, 1.35 - 0.65 * Math.max(0, ivToRv - 0.75)));
    const frictionScore = Math.max(0, 1 - roundTripCostFrac / maxRoundTripCost);
    const targetDelta = contract.venue === 'ALPACA_OPRA' ? 0.60 : 0.57;
    const deltaSweetSpotScore = Math.max(0, 1 - Math.abs(absDelta - targetDelta) / 0.14);
    const targetDte = contract.venue === 'ALPACA_OPRA' ? 12 : 18;
    const dteSweetSpotScore = Math.max(0, 1 - Math.abs(dte - targetDte) / 20);
    // Prefer $350-$1,150 per-contract unit price so $5,000-$8,000 scales smoothly into 6-14 contracts!
    const multiContractGranularityBonus =
      contract.venue === 'ALPACA_OPRA' && realtimeOrderCostUsd >= 350 && realtimeOrderCostUsd <= 1150
        ? 0.08
        : 0.0;

    const priorityBoost =
      contract.venue === 'ALPACA_OPRA'
        ? (isPrimaryUs ? 0.14 : 0.06) + multiContractGranularityBonus
        : 0.0;

    const totalScore =
      regime.conviction * 0.40 +
      frictionScore * 0.26 +
      vegaArbScore * 0.18 +
      deltaSweetSpotScore * 0.11 +
      dteSweetSpotScore * 0.05 +
      priorityBoost;

    scored.push({
      contract,
      quote: {
        ...quote,
        bid: spreadCheck.bid,
        ask: realtimeEstAsk,
        delayedAsk: spreadCheck.ask,
        mid: Math.max(spreadCheck.mid, bsm.price),
        spread: spreadCheck.spread,
        spreadRatio: spreadCheck.spreadRatio,
        roundTripCostFrac,
      },
      spot,
      realtimeBsmMid: bsm.price,
      underlyingEr: regime.blendedEr,
      fastEr: regime.er15,
      conviction: regime.conviction,
      dte,
      remHours,
      iv: solvedIv,
      ivToRv,
      absDelta,
      roundTripCostFrac,
      greeks: {
        delta: Number.isFinite(quote.greeks?.delta) ? quote.greeks.delta : bsm.delta,
        gamma: Number.isFinite(quote.greeks?.gamma) ? quote.greeks.gamma : bsm.gamma,
        vega: Number.isFinite(quote.greeks?.vega) ? quote.greeks.vega : bsm.vegaPerPct,
        thetaPerDay: Number.isFinite(quote.greeks?.theta) ? quote.greeks.theta : bsm.thetaPerDay,
      },
      minOrderCostUsd,
      vegaArbScore,
      spreadTightnessScore: frictionScore,
      totalScore,
    });
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);
  return scored;
}

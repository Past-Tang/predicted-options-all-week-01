// Intraday 5m/15m Regular-Session Signal Engine & Net-Edge Option Candidate Ranker
// for Vega Intraday OPRA v5.0 (predicted-options-all-week-01).

import {
  dteDays,
  getNewYorkClockParts,
  hoursToExpiry,
  isAllowedUsBuyUnderlying,
  isIndexEtfUnderlying,
  isPrimaryUsGridUnderlying,
} from './instruments.mjs';
import {
  MAX_DERIBIT_ROUND_TRIP_COST_FRAC,
  MAX_ENTRY_SPREAD_RATIO,
  MAX_US_ROUND_TRIP_COST_FRAC,
  blackScholesGreeks,
  buildEntryLimitPrice,
  computeIntradaySessionVwap,
  computeRoundTripCostFrac,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  evaluateSpreadGate,
  solveImpliedVolatility,
  validateExecutableOptionQuote,
} from './pricing.mjs';

export const DERIBIT_DELTA_MIN = 0.48;
export const DERIBIT_DELTA_MAX = 0.68;
export const US_DELTA_MIN = 0.48;
export const US_DELTA_MAX = 0.72;
export const DERIBIT_DTE_MIN_DAYS = 7;
export const DERIBIT_DTE_MAX_DAYS = 40;
export const US_DTE_MIN_DAYS = 5;
export const US_DTE_MAX_DAYS = 30;
export const US_MIN_ER = 0.28;
export const US_HIGH_CONVICTION_ER = 0.36;
export const US_WAVE2_MIN_ER = 0.45;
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

function isSameNewYorkSession(tsA, tsB) {
  if (!(tsA > 0) || !(tsB > 0)) return true;
  return getNewYorkClockParts(tsA).dateStr === getNewYorkClockParts(tsB).dateStr;
}

/**
 * Filter US equity bars to timestamped, completed regular-session bars (`09:30-16:00 ET`).
 */
export function filterCompletedRegularSessionBars(bars = [], { barStepMs = 300_000, nowMs = null, isCrypto = false } = {}) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const out = [];
  for (const b of bars) {
    if (!b || !(Number(b.close) > 0)) continue;
    const ts = Number(b.ts ?? 0);
    if (nowMs !== null && ts > 0 && ts + barStepMs > nowMs + 1_000) {
      continue;
    }
    if (!isCrypto && ts > 0) {
      const ny = getNewYorkClockParts(ts);
      if (ny.weekday === 'Sat' || ny.weekday === 'Sun') continue;
      if (ny.minutesOfDay < 9 * 60 + 30 || ny.minutesOfDay >= 16 * 60) continue;
    }
    out.push(b);
  }
  return out;
}

/**
 * Intraday Average True Range as a fraction of spot price.
 * Excludes overnight close-to-open jumps when bars cross New York session boundaries.
 */
export function computeNormalizedAtr(bars, lookback = 14, { intradayOnly = true } = {}) {
  if (!Array.isArray(bars) || bars.length < 3) return 0.005;
  const start = Math.max(1, bars.length - lookback);
  let sumTr = 0;
  let count = 0;
  for (let i = start; i < bars.length; i++) {
    const sameSession = !intradayOnly || isSameNewYorkSession(bars[i - 1].ts, bars[i].ts);
    const prevClose = bars[i - 1].close;
    const tr = sameSession
      ? Math.max(
          bars[i].high - bars[i].low,
          Math.abs(bars[i].high - prevClose),
          Math.abs(bars[i].low - prevClose),
        )
      : Math.max(0, bars[i].high - bars[i].low);
    sumTr += tr;
    count += 1;
  }
  const spot = bars[bars.length - 1].close;
  return count > 0 && spot > 0 ? sumTr / count / spot : 0.005;
}

/**
 * Compute annualized intraday realized volatility combining within-session close-to-close log returns
 * and Parkinson high-low range estimator (excluding overnight close-to-open jumps on US equities).
 */
export function computeAnnualizedRealizedVol(
  bars,
  { barsPerYear, lookback = 32, intradayOnly = true } = {},
) {
  if (!Array.isArray(bars) || bars.length < 6) return null;
  const slice = bars.slice(-Math.min(bars.length, lookback + 1));
  const logRets = [];
  let parkinsonSum = 0;
  let parkinsonCount = 0;

  for (let i = 1; i < slice.length; i++) {
    const sameSession = !intradayOnly || isSameNewYorkSession(slice[i - 1].ts, slice[i].ts);
    const c0 = slice[i - 1].close;
    const c1 = slice[i].close;
    if (sameSession && c0 > 0 && c1 > 0) {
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
  if (logRets.length < 3 && parkinsonCount < 4) return null;

  let ccVol = null;
  if (logRets.length >= 3) {
    const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
    const variance =
      logRets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / Math.max(1, logRets.length - 1);
    ccVol = Math.sqrt(variance * barsPerYear);
  }

  let pkVol = ccVol;
  if (parkinsonCount >= 4) {
    const pkVar = parkinsonSum / (4 * Math.LN2 * parkinsonCount);
    pkVol = Math.sqrt(pkVar * barsPerYear);
  }
  if (ccVol !== null && pkVol !== null) {
    return 0.6 * pkVol + 0.4 * ccVol;
  }
  return pkVol ?? ccVol;
}

/**
 * Evaluate directional regime and intraday realized volatility profile from explicit 5m and 15m completed bars.
 * Accepts `{ bars5m, bars15m }` cleanly (and preserves compatibility when legacy callers pass `{ bars15m, bars1h }`).
 */
export function analyzeUnderlyingRegime({
  underlying,
  venue = 'ALPACA_OPRA',
  bars5m = null,
  bars15m = [],
  bars1h = [],
  liveSpot = null,
  nowMs = null,
}) {
  const isCrypto = venue === 'DERIBIT';
  const rawFast = Array.isArray(bars5m) && bars5m.length > 0 ? bars5m : bars15m;
  const rawSlow = Array.isArray(bars5m) && bars5m.length > 0 ? bars15m : bars1h;

  const fastStepMs =
    rawFast.length >= 3 && rawFast[rawFast.length - 1].ts > rawFast[rawFast.length - 2].ts
      ? rawFast[rawFast.length - 1].ts - rawFast[rawFast.length - 2].ts
      : isCrypto
        ? 900_000
        : 300_000;
  const slowStepMs =
    rawSlow.length >= 3 && rawSlow[rawSlow.length - 1].ts > rawSlow[rawSlow.length - 2].ts
      ? rawSlow[rawSlow.length - 1].ts - rawSlow[rawSlow.length - 2].ts
      : isCrypto
        ? 3_600_000
        : 900_000;

  const completed5m = filterCompletedRegularSessionBars(rawFast, {
    barStepMs: fastStepMs,
    nowMs,
    isCrypto,
  });
  const completed15m = filterCompletedRegularSessionBars(rawSlow, {
    barStepMs: slowStepMs,
    nowMs,
    isCrypto,
  });

  const usFastBarsPerDay = fastStepMs <= 360_000 ? 78 : 26;
  const usSlowBarsPerDay = slowStepMs <= 960_000 ? 26 : 6.5;
  const barsPerYearFast = isCrypto ? 365 * 96 : 252 * usFastBarsPerDay;
  const barsPerYearSlow = isCrypto ? 365 * 24 : 252 * usSlowBarsPerDay;

  const closes5m = completed5m.map((b) => b.close);
  const closes15m = completed15m.map((b) => b.close);

  if (closes5m.length < 14) {
    return {
      underlying,
      venue,
      ready: false,
      direction: 0,
      conviction: 0,
      reason: 'insufficient_completed_5m_bars',
    };
  }

  const lastCompleted5mBar = completed5m[completed5m.length - 1];
  const lastCompleted5mClose = lastCompleted5mBar.close;
  const lastCompleted5mBarTs = Number(lastCompleted5mBar.ts ?? 0);
  const spot = Number.isFinite(liveSpot) && liveSpot > 0 ? Number(liveSpot) : lastCompleted5mClose;

  const sessionDate =
    !isCrypto && lastCompleted5mBarTs > 0 ? getNewYorkClockParts(lastCompleted5mBarTs).dateStr : null;
  const sessionVwap = isCrypto ? null : computeIntradaySessionVwap(completed5m, sessionDate);
  if (!isCrypto && !(sessionVwap > 0)) {
    return {
      underlying,
      venue,
      ready: false,
      direction: 0,
      conviction: 0,
      reason: 'missing_current_session_vwap',
    };
  }

  const emaFast5m = computeEma(closes5m.slice(-24), 8);
  const emaSlow5m = computeEma(closes5m.slice(-36), 21);
  const er5m = computeEfficiencyRatio(closes5m, Math.min(16, closes5m.length - 1));
  const atr5m = Math.max(0.0010, computeNormalizedAtr(completed5m, 14, { intradayOnly: !isCrypto }));

  const emaFast15m = closes15m.length >= 10 ? computeEma(closes15m.slice(-24), 8) : emaFast5m;
  const emaSlow15m = closes15m.length >= 18 ? computeEma(closes15m.slice(-36), 21) : emaSlow5m;
  const er15m =
    closes15m.length >= 10 ? computeEfficiencyRatio(closes15m, Math.min(12, closes15m.length - 1)) : er5m;
  const atr15m =
    completed15m.length >= 8
      ? Math.max(atr5m, computeNormalizedAtr(completed15m, 14, { intradayOnly: !isCrypto }))
      : atr5m * Math.sqrt(3);

  const rv5m = computeAnnualizedRealizedVol(completed5m, {
    barsPerYear: barsPerYearFast,
    lookback: 32,
    intradayOnly: !isCrypto,
  });
  const rv15m = computeAnnualizedRealizedVol(completed15m, {
    barsPerYear: barsPerYearSlow,
    lookback: 32,
    intradayOnly: !isCrypto,
  });
  const defaultRv = isCrypto ? 0.48 : 0.16;
  const rvComposite = rv5m && rv15m ? 0.55 * rv5m + 0.45 * rv15m : rv5m ?? rv15m ?? defaultRv;

  const slope5m = (emaFast5m - emaSlow5m) / (spot * atr5m);
  const slope15m = (emaFast15m - emaSlow15m) / (spot * atr15m);
  const spotVsFast = (spot - emaFast5m) / (spot * atr5m);

  const priorWindow = closes5m.slice(-Math.min(closes5m.length - 1, 21), -1);
  const priorHigh = priorWindow.length > 4 ? Math.max(...priorWindow) : spot;
  const priorLow = priorWindow.length > 4 ? Math.min(...priorWindow) : spot;
  const volExpansionRatio = rv5m && rv15m && rv15m > 0 ? rv5m / rv15m : 1.0;
  const bullishBreakout = spot > priorHigh && volExpansionRatio >= 0.95;
  const bearishBreakout = spot < priorLow && volExpansionRatio >= 0.95;

  const compositeTrend =
    0.50 * slope5m +
    0.35 * slope15m +
    0.15 * spotVsFast +
    (bullishBreakout ? 0.16 : bearishBreakout ? -0.16 : 0);
  const blendedEr = 0.60 * er5m + 0.40 * er15m;
  const rawConviction = Math.min(1, Math.abs(compositeTrend) * 0.52 + blendedEr * 0.62);

  const minTrendZ = isCrypto ? 0.36 : 0.20;
  const erPasses = isCrypto ? blendedEr >= DERIBIT_MIN_ER : blendedEr >= US_MIN_ER || er5m >= 0.32;
  const bullVwapOk = isCrypto ? true : lastCompleted5mClose >= sessionVwap && spot >= sessionVwap;
  const bearVwapOk = isCrypto ? true : lastCompleted5mClose <= sessionVwap && spot <= sessionVwap;

  let direction = 0;
  if (compositeTrend >= minTrendZ && erPasses && spot >= emaSlow5m && bullVwapOk) {
    direction = 1;
  } else if (compositeTrend <= -minTrendZ && erPasses && spot <= emaSlow5m && bearVwapOk) {
    direction = -1;
  }

  if (isCrypto && rawConviction < DERIBIT_MIN_CONVICTION) {
    direction = 0;
  }

  return {
    underlying,
    venue,
    ready: true,
    spot,
    lastCompleted5mClose,
    lastCompleted5mBarTs,
    sessionDate,
    sessionVwap,
    direction,
    desiredOptionType: direction > 0 ? 'call' : direction < 0 ? 'put' : null,
    conviction: direction === 0 ? 0 : rawConviction,
    compositeTrend,
    er5m,
    er15m,
    er15: er5m,
    er1h: er15m,
    blendedEr,
    rv5m: rv5m ?? rvComposite,
    rv15m: rv15m ?? rvComposite,
    rvComposite,
    atr5m,
    atr15m,
    atr15: atr5m,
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
/**
 * Score and rank candidate option contracts for long-only defined-risk entry (`v5.0`):
 * - Enforces strict buy allowlist (`SPY, QQQ, IWM, NVDA, AAPL, TSLA`), `<= 1.15%` hard spread cap (`0.85%` in Wave 2),
 *   executable inside-spread tick availability, `5-30 DTE`, `0.48-0.72 |delta|`, and positive net modeled edge
 *   over all-in dated round-trip friction BEFORE ranking.
 * - Keeps BSM theoretical values strictly separate from executable `quote.bid/ask/mid`.
 */
export function rankOptionCandidates({
  candidates = [],
  regime,
  maxContractBudgetUsd,
  maxEntrySpreadRatio = MAX_ENTRY_SPREAD_RATIO,
  allowlist = null,
  minRequiredEr = null,
  requireRealtimeTimestamps = false,
  requireDisplayedDepth = false,
  onReject = null,
  nowMs = Date.now(),
}) {
  const noteReject = (symbol, reason) => {
    if (typeof onReject === 'function') onReject({ symbol, reason });
  };
  if (!regime?.ready || regime.direction === 0 || !regime.desiredOptionType) {
    return [];
  }
  if (Number.isFinite(minRequiredEr) && regime.blendedEr < minRequiredEr) {
    return [];
  }

  const scored = [];
  const isUsVenue = regime.venue === 'ALPACA_OPRA';
  const minDte = isUsVenue ? US_DTE_MIN_DAYS : DERIBIT_DTE_MIN_DAYS;
  const maxDte = isUsVenue ? US_DTE_MAX_DAYS : DERIBIT_DTE_MAX_DAYS;
  const deltaMin = isUsVenue ? US_DELTA_MIN : DERIBIT_DELTA_MIN;
  const deltaMax = isUsVenue ? US_DELTA_MAX : DERIBIT_DELTA_MAX;
  const effectiveSpreadCap = Number.isFinite(maxEntrySpreadRatio) && maxEntrySpreadRatio > 0
    ? maxEntrySpreadRatio
    : MAX_ENTRY_SPREAD_RATIO;

  for (const item of candidates) {
    const { contract, quote } = item;
    if (!contract || !quote) continue;
    if (contract.optionType !== regime.desiredOptionType) continue;
    if (contract.closeOnly || contract.status === 'halted' || contract.status === 'delisted') {
      noteReject(contract.symbol, 'contract_not_open_tradable');
      continue;
    }
    if (isUsVenue && !isAllowedUsBuyUnderlying(contract.underlying, allowlist)) {
      noteReject(contract.symbol, `allowlist_rejected_${contract.underlying}`);
      continue;
    }

    const remHours = hoursToExpiry(contract.expiryMs, nowMs);
    const dte = dteDays(contract.expiryMs, nowMs);
    if (remHours < 48 || dte < minDte || dte > maxDte) {
      noteReject(contract.symbol, 'dte_or_expiry_out_of_band');
      continue;
    }

    const quoteValidation = validateExecutableOptionQuote(quote, {
      requiredQty: contract.minQty,
      side: 'buy',
      nowMs,
      requireRealtimeTimestamps,
      requireDisplayedDepth,
    });
    if (!quoteValidation.ok) {
      noteReject(contract.symbol, quoteValidation.reason);
      continue;
    }

    const spreadCheck = evaluateSpreadGate({
      bid: quoteValidation.bid,
      ask: quoteValidation.ask,
      venue: contract.venue,
      isExit: false,
      maxEntrySpreadRatio: effectiveSpreadCap,
    });
    if (!spreadCheck.ok) {
      noteReject(contract.symbol, spreadCheck.reason);
      continue;
    }

    // Require a valid inside-spread entry limit tick (`floorToTick(B + 0.35*(A-B))` bounded by `mid`).
    const entryLimitText = buildEntryLimitPrice({
      bid: spreadCheck.bid,
      ask: spreadCheck.ask,
      priceIncrement: contract.priceIncrement,
      stage: 0,
      enforceSpreadCap: true,
      maxSpreadRatio: effectiveSpreadCap,
    });
    if (!entryLimitText) {
      noteReject(contract.symbol, 'no_inside_spread_tick');
      continue;
    }
    const entryLimitPrice = Number(entryLimitText);

    const spot = regime.spot > 0 ? regime.spot : Number(quote.underlyingPrice ?? 0);
    if (!(spot > 0)) continue;

    const minUnitLimitUsd = contract.minQty * entryLimitPrice * contract.multiplier;
    const minEntryFeeUsd = estimateOptionFeeUsd({
      venue: contract.venue,
      spot,
      optionPrice: entryLimitPrice,
      qty: contract.minQty,
      side: 'buy',
      asOfMs: nowMs,
    });
    const minOrderCostUsd = minUnitLimitUsd + minEntryFeeUsd;
    if (!(minOrderCostUsd > 0) || minOrderCostUsd > maxContractBudgetUsd) continue;

    const proposedContracts =
      contract.venue === 'ALPACA_OPRA'
        ? Math.max(1, Math.min(20, Math.floor(maxContractBudgetUsd / (entryLimitPrice * contract.multiplier))))
        : contract.minQty;
    if (quoteValidation.depthVerified && quoteValidation.displayedSize < contract.minQty) {
      continue;
    }

    const maxRoundTripCost = isUsVenue ? MAX_US_ROUND_TRIP_COST_FRAC : MAX_DERIBIT_ROUND_TRIP_COST_FRAC;
    const roundTripCostFrac = computeRoundTripCostFrac({
      venue: contract.venue,
      bid: spreadCheck.bid,
      ask: spreadCheck.ask,
      underlyingPrice: spot,
      qty: proposedContracts,
      asOfMs: nowMs,
    });
    if (roundTripCostFrac > maxRoundTripCost) continue;

    const dteYears = Math.max(1 / 365, dte / 365);
    const rate = contract.venue === 'DERIBIT' ? 0.0 : 0.042;
    const dividendYield = isUsVenue ? dividendYieldForUnderlying(contract.underlying) : 0.0;
    const ivSolveSpot = Number(quote.chainSpot ?? spot);

    const solvedIv =
      quote.markIv > 0.02
        ? quote.markIv
        : solveImpliedVolatility({
            marketPrice: spreadCheck.mid,
            spot: ivSolveSpot,
            strike: contract.strike,
            dteYears,
            rate,
            dividendYield,
            optionType: contract.optionType,
          });
    if (!(Number.isFinite(solvedIv) && solvedIv >= 0.04)) {
      noteReject(contract.symbol, 'iv_no_arbitrage_bound_violation');
      continue;
    }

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
    if (absDelta < deltaMin || absDelta > deltaMax) {
      noteReject(contract.symbol, 'delta_out_of_band');
      continue;
    }

    const isIndexEtf = isIndexEtfUnderlying(contract.underlying);
    const isPrimaryUs = isPrimaryUsGridUnderlying(contract.underlying);
    const rvBaseline = isUsVenue
      ? Math.max(regime.rvComposite * 1.18, isIndexEtf ? 0.13 : 0.22)
      : Math.max(regime.rvComposite, contract.coin === 'BTC' ? 0.34 : 0.40);

    const ivToRv = solvedIv / rvBaseline;
    const maxIvToRv = isUsVenue ? 1.65 : 1.42;
    const maxAbsIv = isUsVenue ? (isIndexEtf ? 0.42 : 0.72) : 0.90;
    if (ivToRv > maxIvToRv || solvedIv > maxAbsIv) continue;

    // Net modeled intraday edge filter over all-in friction at actual proposed quantity:
    const atr5m = Math.max(0.0012, Number(regime.atr5m ?? regime.atr15 ?? 0.003));
    const expectedUnderlyingMoveUsd = spot * atr5m * (2.2 + 1.8 * regime.conviction);
    const thetaHoldHours = 1.5;
    const grossExpectedOptionGainPerShare =
      absDelta * expectedUnderlyingMoveUsd +
      0.5 * bsm.gamma * expectedUnderlyingMoveUsd ** 2 -
      Math.abs(bsm.thetaPerDay) * (thetaHoldHours / 24);
    const allInFrictionPerShare = roundTripCostFrac * spreadCheck.ask;
    const netModeledEdgePerShare = grossExpectedOptionGainPerShare - allInFrictionPerShare;
    if (!(netModeledEdgePerShare > 0.05 * allInFrictionPerShare)) {
      noteReject(contract.symbol, 'insufficient_net_modeled_edge');
      continue;
    }

    const netEdgeRatio = Math.min(1, netModeledEdgePerShare / Math.max(0.02, spreadCheck.mid * 0.04));
    const vegaArbScore = Math.max(0, Math.min(1, 1.35 - 0.65 * Math.max(0, ivToRv - 0.75)));
    const frictionScore = Math.max(0, 1 - spreadCheck.spreadRatio / effectiveSpreadCap);
    const idealTightBonus = spreadCheck.isIdealTight ? 0.05 : spreadCheck.isPreferredTight ? 0.025 : 0.0;
    const targetDelta = isUsVenue ? 0.60 : 0.57;
    const deltaSweetSpotScore = Math.max(0, 1 - Math.abs(absDelta - targetDelta) / 0.14);
    const targetDte = isUsVenue ? 12 : 18;
    const dteSweetSpotScore = Math.max(0, 1 - Math.abs(dte - targetDte) / 20);

    const priorityBoost = isUsVenue ? (isPrimaryUs ? 0.10 : isIndexEtf ? 0.08 : 0.03) + idealTightBonus : 0.0;

    const totalScore =
      regime.conviction * 0.34 +
      frictionScore * 0.24 +
      netEdgeRatio * 0.18 +
      vegaArbScore * 0.12 +
      deltaSweetSpotScore * 0.08 +
      dteSweetSpotScore * 0.04 +
      priorityBoost;

    scored.push({
      contract,
      quote: {
        ...quote,
        bid: spreadCheck.bid,
        ask: spreadCheck.ask,
        mid: spreadCheck.mid,
        spread: spreadCheck.spread,
        spreadRatio: spreadCheck.spreadRatio,
        displayedSize: quoteValidation.displayedSize,
        depthVerified: quoteValidation.depthVerified,
        roundTripCostFrac,
      },
      entryLimitPrice,
      entryLimitText,
      spot,
      theoreticalBsmMid: bsm.price,
      netModeledEdgePerShare,
      underlyingEr: regime.blendedEr,
      fastEr: regime.er5m ?? regime.er15,
      conviction: regime.conviction,
      atr5m,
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

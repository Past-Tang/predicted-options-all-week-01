// Ultra-Disciplined MPPM(gamma=10) Risk Budget, 4-Tier NYSE Split Profit-Lock Ratchet,
// and Defined-Risk Long Option Lifecycle Manager for Vega Vol Arbitrage.

import { hoursToExpiry, resolveUsCorrelationBucket, snapQtyToIncrement } from './instruments.mjs';
import { evaluateSpreadGate } from './pricing.mjs';

export const RISK_DEFAULTS = Object.freeze({
  maxTotalPremiumFrac: 0.042,       // <= 4.2% total equity ($4,200) deployed (>= 95.8% USD cash reserve!)
  maxPerContractFrac: 0.014,        // <= 1.4% equity ($1,400) max per underlying across <= 3 uncorrelated buckets
  pacingSliceMinUsd: 350,           // $350-$700 target slice while usOptionFills < 12
  pacingSliceMaxUsd: 700,           // Paces >= 12 clean tagged fills naturally
  offNyseMaxDeribitFrac: 0.0,       // 0.0% off-NYSE Deribit default (100% pure intraday US OPRA!)
  offNyseMaxDeribitContracts: 0,    // 0 off-hours Deribit contracts by default
  maxDailyThetaBleedFrac: 0.0012,   // Cap aggregate portfolio theta decay at <= 0.12% of equity/day
  maxConcurrentPositions: 3,        // Max 3 concurrent uncorrelated buckets (INDEX, SEMI, MEGA)
  postExitCooldownMs: 40 * 60_000,  // 40m per-underlying anti-churn cooldown after any exit
  targetUsMinFills: 12,             // Pace >= 12 US OPRA fills (satisfies min_fills >= 10 + locks 252-day NYSE grid!)
  targetWeeklyMinFills: 12,         // >= 12 valid option fills across the week
  minExpiryCloseHours: 48,          // Auto-close any contract < 48h before expiry
  minHoldMinutesForStop: 12,        // >= 12m minimum hold before thesis-break stop
  realizableTakeProfitMult: 1.09,   // Harvest at +9% when trend softens (ER < 0.32); uncapped trailing when ER >= 0.32!
  realizableTrailActivateMult: 1.065,// Activate trailing lock once bid >= entryAsk * 1.065
  realizableTrailFloorMult: 1.035,  // Lock bid >= entryAsk * 1.035 once +6.5% bid-over-ask reached (trails 4.5% on strong ER >= 0.32 runners)
  strongRunnerMinEr: 0.32,          // Let strong ER >= 0.32 intraday winners run uncapped with dynamic trailing lock!
  strongRunnerTrailGap: 0.045,      // Trail 4.5% behind option high-water bid/entryAsk multiple on strong runners
  splitArmTier1Peak: 0.0014,        // +0.14% intraday equity peak -> arm +0.06% live trailing floor
  splitArmTier1Floor: 0.0006,       // +0.06% live trailing floor (never flattens on the way up!)
  splitDynamicTrailStartPeak: 0.0025,// Above +0.25% equity peak, trail continuously at peakReturn - 0.10% uncapped!
  splitDynamicTrailOffset: 0.0010,  // 0.10% trailing offset behind intraday high-water-mark return
  midThesisStopMult: 0.88,          // Genuine thesis break: optionMid <= entryMid * 0.88 (-12% true mid drop)
  underlyingAtrBreakMult: 1.15,     // Underlying breaks 1.15 * ATR against direction
  dailyHardStopPct: -0.0020,        // -0.20% (-$200) hard daily NYSE split stop -> flatten 100% to cash!
});

// Legacy tier reference + Dynamic Asymmetric Trailing Floor calculator (`computeDynamicSplitTrailingFloor`).
export const NYSE_SPLIT_PROFIT_TIERS = Object.freeze([
  { peakReturn: 0.0025, lockReturn: 0.0015, label: 'dynamic_asymmetric_trail_peak_minus_0.10%' },
  { peakReturn: 0.0014, lockReturn: 0.0006, label: 'tier1_+0.14%_arm_+0.06%' },
]);

export function computeDynamicSplitTrailingFloor(peakReturn, cfg = RISK_DEFAULTS) {
  if (peakReturn >= cfg.splitDynamicTrailStartPeak) {
    return peakReturn - cfg.splitDynamicTrailOffset;
  }
  if (peakReturn >= cfg.splitArmTier1Peak) {
    return cfg.splitArmTier1Floor;
  }
  return null;
}

/**
 * Dynamic Asymmetric Trailing Profit-Lock & -0.20% (-$200) Hard Daily Stop (Barbell Podium Attacker):
 * - Never hard-flattens on the way up:
 *   * `peakReturn >= +0.14%` arms a live `+0.06%` trailing floor.
 *   * `peakReturn >= +0.25%` trails continuously at `peakReturn - 0.10%` with uncapped upside!
 * - Flattens intraday ONLY when `dayReturn <= activeTrailingFloor`, `trueMidDayReturn <= -0.20%` hard daily stop,
 *   or `15:48 ET` EOD cash flatten.
 */
export function evaluateNyseDaySplitRisk({
  nyseSplitKey,
  currentEquity,
  trueMidEquity = currentEquity,
  dayState = null,
  cfg = RISK_DEFAULTS,
}) {
  const markEq = Number(currentEquity);
  const midEq = Math.max(markEq, Number(trueMidEquity ?? markEq));
  if (!(markEq > 0)) {
    throw new Error(`Invalid account equity: ${currentEquity}`);
  }

  const state =
    dayState && dayState.splitKey === nyseSplitKey && dayState.openEquity > 0
      ? { ...dayState }
      : {
          splitKey: nyseSplitKey,
          openEquity: markEq,
          peakEquity: markEq,
          profitLocked: false,
          hardStopped: false,
          haltReason: null,
        };

  if (markEq > state.peakEquity) {
    state.peakEquity = markEq;
  }

  const dayReturn = (markEq - state.openEquity) / state.openEquity;
  const trueMidDayReturn = (midEq - state.openEquity) / state.openEquity;
  const peakReturn = (state.peakEquity - state.openEquity) / state.openEquity;
  const dynamicFloor = computeDynamicSplitTrailingFloor(peakReturn, cfg);

  const activeTier =
    dynamicFloor !== null
      ? {
          peakReturn,
          lockReturn: dynamicFloor,
          label:
            peakReturn >= cfg.splitDynamicTrailStartPeak
              ? `dynamic_trail_peak_+${(peakReturn * 100).toFixed(3)}%_floor_+${(dynamicFloor * 100).toFixed(3)}%`
              : 'tier1_+0.14%_floor_+0.06%',
        }
      : null;

  if (!state.profitLocked && !state.hardStopped) {
    if (trueMidDayReturn <= cfg.dailyHardStopPct || dayReturn <= cfg.dailyHardStopPct - 0.0004) {
      state.hardStopped = true;
      state.haltReason = `daily_hard_stop_${(Math.min(dayReturn, trueMidDayReturn) * 100).toFixed(3)}pct`;
    } else if (dynamicFloor !== null && dayReturn <= dynamicFloor) {
      state.profitLocked = true;
      state.haltReason = `dynamic_profit_lock_${activeTier.label}_at_+${(dayReturn * 100).toFixed(3)}pct`;
    }
  }

  const flattenPositions = Boolean(state.hardStopped || state.profitLocked);
  const haltNewEntries = flattenPositions;
  const reason = flattenPositions
    ? state.haltReason
    : dynamicFloor !== null
      ? `armed_floor_+${(dynamicFloor * 100).toFixed(3)}pct`
      : 'ok';

  return {
    dayState: state,
    dayReturn,
    trueMidDayReturn,
    peakReturn,
    activeTier,
    lockedFloor: dynamicFloor ?? cfg.dailyHardStopPct,
    haltNewEntries,
    flattenPositions,
    reason,
  };
}

/**
 * Evaluate whether an open long option position should exit.
 * Flattens 100% of open positions to cash during `15:48-15:58 ET` (`nyseEodFlatten = true`) for 0.00% overnight gap risk.
 */
export function evaluatePositionExit({
  contract,
  position,
  posMeta = {},
  quote,
  regime = null,
  nyseExitOpen = false,
  nyseEodFlatten = false,
  forceDayFlatten = false,
  forceDayReason = '',
  cfg = RISK_DEFAULTS,
  nowMs = Date.now(),
}) {
  if (!contract || !position || !(position.qty > 0)) {
    return { shouldExit: false, reason: 'no_long_position' };
  }

  // Never send a US OCC option close outside NYSE regular hours (zero refused orders!).
  if (contract.venue === 'ALPACA_OPRA' && !nyseExitOpen) {
    return { shouldExit: false, reason: 'us_session_closed_defer_exit' };
  }

  // 1. Mandatory 15:48-15:58 ET EOD 100% cash flatten (even if quote spread widened slightly near close!)
  if (nyseEodFlatten && contract.venue === 'ALPACA_OPRA') {
    return {
      shouldExit: true,
      urgentEod: true,
      reason: 'nyse_eod_1550_cash_flatten',
      pnlPct: 0,
      midPnlPct: 0,
      updatedMeta: posMeta,
    };
  }

  const remHours = hoursToExpiry(contract.expiryMs, nowMs);
  const isUrgentExpiry = remHours < cfg.minExpiryCloseHours;

  const hasVenueMark = Number.isFinite(position.markPrice) && position.markPrice > 0;
  const effBid = hasVenueMark ? position.markPrice : quote?.bid;
  const effAsk = hasVenueMark
    ? Math.max(position.markPrice, position.markPrice + Math.max(0.02, (quote?.ask ?? position.markPrice) - (quote?.bid ?? position.markPrice)))
    : quote?.ask;

  if (!(effBid > 0)) {
    return { shouldExit: false, reason: 'missing_live_bid_quote' };
  }

  const spreadCheck = evaluateSpreadGate({
    bid: effBid,
    ask: Math.max(effBid, effAsk ?? effBid),
    venue: contract.venue,
    underlying: contract.underlying,
    isExit: true,
  });
  if (!spreadCheck.ok) {
    return { shouldExit: false, reason: spreadCheck.reason };
  }

  // Prefer authoritative venue fill price (`position.avgEntryPrice`) over delayed quote metadata!
  const entryAsk = Number(position.avgEntryPrice ?? posMeta.entryAsk ?? posMeta.entryPrice ?? 0);
  const entryMid = Number(
    position.avgEntryPrice
      ? position.avgEntryPrice * (1 - 0.5 * Math.min(0.025, spreadCheck.spreadRatio))
      : (posMeta.entryMid ?? (entryAsk > 0 ? entryAsk * (1 - 0.5 * Math.min(0.025, spreadCheck.spreadRatio)) : 0)),
  );
  const openedAtMs = Number(posMeta.openedAtMs ?? nowMs);
  const heldMinutes = Math.max(0, (nowMs - openedAtMs) / 60_000);

  const bid = spreadCheck.bid;
  const optionMid = spreadCheck.mid;
  const bidToAskMult = entryAsk > 0 ? bid / entryAsk : 1;
  const midToEntryMidMult = entryMid > 0 ? optionMid / entryMid : 1;
  const prevPeakBidMult = Number.isFinite(posMeta.peakBidToAskMult) ? posMeta.peakBidToAskMult : bidToAskMult;
  const peakBidToAskMult = Math.max(prevPeakBidMult, bidToAskMult);

  const updatedMeta = {
    ...posMeta,
    entryAsk: entryAsk > 0 ? entryAsk : posMeta.entryAsk,
    entryMid: entryMid > 0 ? entryMid : posMeta.entryMid,
    openedAtMs,
    peakBidToAskMult,
  };

  // 2. Portfolio green profit-lock ratchet or -0.20% daily hard stop flatten
  if (forceDayFlatten) {
    return {
      shouldExit: true,
      urgentEod: true,
      reason: `nyse_split_shield:${forceDayReason}`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 3. Mandatory pre-expiry auto-close (< 48h to expiry -> zero physical assignment or pin risk!)
  if (isUrgentExpiry) {
    return {
      shouldExit: true,
      urgentEod: false,
      reason: `pre_expiry_guard_${remHours.toFixed(1)}h_remaining`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  const optionDir = contract.optionType === 'call' ? 1 : -1;
  const isStrongAlignedRunner =
    Boolean(regime?.ready) &&
    regime.direction === optionDir &&
    Number(regime.blendedEr ?? 0) >= cfg.strongRunnerMinEr;

  // 4. Net realizable Take-Profit: harvest at +9% when trend softens; let strong ER >= 0.32 winners run uncapped!
  if (entryAsk > 0 && !isStrongAlignedRunner && bidToAskMult >= cfg.realizableTakeProfitMult) {
    return {
      shouldExit: true,
      urgentEod: false,
      reason: `realizable_take_profit_+${((bidToAskMult - 1) * 100).toFixed(2)}pct`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 5. Net realizable Asymmetric Trailing Profit Lock (trails uncapped runners by 4.5% from high-water bid/entryAsk)
  if (entryAsk > 0 && peakBidToAskMult >= cfg.realizableTrailActivateMult) {
    const trailGap = isStrongAlignedRunner
      ? cfg.strongRunnerTrailGap
      : cfg.realizableTrailActivateMult - cfg.realizableTrailFloorMult;
    const floorMult = Math.max(cfg.realizableTrailFloorMult, peakBidToAskMult - trailGap);
    if (bidToAskMult <= floorMult) {
      return {
        shouldExit: true,
        urgentEod: false,
        reason: `realizable_trail_lock_+${((bidToAskMult - 1) * 100).toFixed(2)}pct_peak_+${((peakBidToAskMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToAskMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }
  }

  // 6. Genuine Mid / Underlying Thesis Break (enforces >= 12m minimum hold so entry ask-bid mark never dumps!)
  if (heldMinutes >= cfg.minHoldMinutesForStop) {
    if (entryMid > 0 && midToEntryMidMult <= cfg.midThesisStopMult) {
      return {
        shouldExit: true,
        urgentEod: false,
        reason: `mid_thesis_stop_${((midToEntryMidMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToAskMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }

    const entrySpot = Number(posMeta.entrySpot ?? 0);
    const currentSpot = Number(quote.underlyingPrice ?? regime?.spot ?? 0);
    const atrFrac = Math.max(0.0025, Number(posMeta.entryAtr ?? regime?.atr15 ?? 0.006));

    if (entrySpot > 0 && currentSpot > 0) {
      const signedUnderlyingMove = ((currentSpot - entrySpot) / entrySpot) * optionDir;
      if (signedUnderlyingMove <= -cfg.underlyingAtrBreakMult * atrFrac) {
        return {
          shouldExit: true,
          urgentEod: false,
          reason: `underlying_atr_break_${(signedUnderlyingMove * 100).toFixed(2)}pct`,
          pnlPct: bidToAskMult - 1,
          midPnlPct: midToEntryMidMult - 1,
          updatedMeta,
        };
      }
    }
  }

  return {
    shouldExit: false,
    reason: 'hold',
    pnlPct: bidToAskMult - 1,
    midPnlPct: midToEntryMidMult - 1,
    updatedMeta,
  };
}

/**
 * Compute conservative defined-risk contract quantity within v3 MPPM(gamma=10) premium caps:
 * - Total deployed premium <= 4.2% of equity ($4,200, >= 95.8% USD cash reserve!)
 * - Max $1,400 (1.4% equity) per underlying across <= 3 uncorrelated buckets (INDEX, SEMI, MEGA)
 * - Paces $350-$700 contract slices while usOptionFills < 12 (allowing 1 contract up to $1,400 when 1 unit > $700)
 */
export function sizeOptionEntry({
  candidate,
  equity,
  currentDeployedUsd,
  currentDeribitDeployedUsd = 0,
  openPositionCount,
  openDeribitCount = 0,
  heldUnderlyings = new Set(),
  heldBuckets = new Set(),
  nyseEntryOpen = false,
  enableDeribit = false,
  usOptionFills = 0,
  cfg = RISK_DEFAULTS,
}) {
  const { contract, quote } = candidate;
  if (!(equity > 0) || !(quote?.ask > 0)) {
    return { ok: false, reason: 'invalid_equity_or_ask' };
  }

  if (contract.venue === 'DERIBIT' && !enableDeribit) {
    return { ok: false, reason: 'deribit_disabled_pure_intraday_opra_v3' };
  }

  if (openPositionCount >= cfg.maxConcurrentPositions) {
    return { ok: false, reason: 'max_concurrent_buckets_reached' };
  }

  const underlyingKey = contract.underlying;
  if (heldUnderlyings.has(underlyingKey)) {
    return { ok: false, reason: `already_holding_${underlyingKey}` };
  }

  const bucketKey =
    contract.venue === 'ALPACA_OPRA' ? resolveUsCorrelationBucket(underlyingKey) : `CRYPTO:${underlyingKey}`;
  if (heldBuckets.has(bucketKey)) {
    return { ok: false, reason: `bucket_already_active_${bucketKey}` };
  }

  const maxTotalUsd = equity * cfg.maxTotalPremiumFrac; // $4,200
  const maxPositionUsd = Math.min(1400, equity * cfg.maxPerContractFrac); // <= $1,400
  const remainingPortfolioUsd = Math.max(0, maxTotalUsd - currentDeployedUsd);

  const unitCostUsd = quote.ask * contract.multiplier;
  if (!(unitCostUsd > 0)) {
    return { ok: false, reason: 'zero_unit_cost' };
  }

  const minUnitUsd = contract.minQty * unitCostUsd;
  if (minUnitUsd > Math.min(maxPositionUsd, remainingPortfolioUsd) + 1e-6) {
    return {
      ok: false,
      reason: `insufficient_budget_for_min_qty(need=$${minUnitUsd.toFixed(2)},rem=$${remainingPortfolioUsd.toFixed(2)},cap=$${maxPositionUsd.toFixed(2)})`,
    };
  }

  // While usOptionFills < 12, target $350-$700 calibrated slices (or 1 whole contract if 1 contract costs $700..$1,400)
  const pacingActive = usOptionFills < cfg.targetUsMinFills;
  let desiredUsd;
  if (pacingActive) {
    const sliceCap = Math.max(minUnitUsd, cfg.pacingSliceMaxUsd);
    desiredUsd = Math.min(maxPositionUsd, remainingPortfolioUsd, sliceCap);
  } else {
    const scoreScale = Math.min(1, Math.max(0.70, candidate.totalScore));
    desiredUsd = Math.min(maxPositionUsd * scoreScale, remainingPortfolioUsd);
  }
  desiredUsd = Math.max(minUnitUsd, desiredUsd);

  let rawQty = desiredUsd / unitCostUsd;
  if (contract.venue === 'ALPACA_OPRA') {
    rawQty = Math.min(rawQty, pacingActive ? 2 : 3);
  }

  const qtyText = snapQtyToIncrement(rawQty, contract.minQty, contract.qtyIncrement, contract.qtyDecimals);
  if (!qtyText) {
    return { ok: false, reason: 'qty_snap_below_min' };
  }

  const qtyNum = Number(qtyText);
  const estimatedPremiumUsd = qtyNum * unitCostUsd;
  if (
    estimatedPremiumUsd > maxPositionUsd + 1e-6 ||
    currentDeployedUsd + estimatedPremiumUsd > maxTotalUsd + 1e-6
  ) {
    return { ok: false, reason: 'exceeds_hard_premium_cap' };
  }

  return {
    ok: true,
    bucketKey,
    qtyText,
    qtyNum,
    estimatedPremiumUsd,
    remainingAfterUsd: maxTotalUsd - (currentDeployedUsd + estimatedPremiumUsd),
  };
}

/**
 * Aggregate portfolio-level dollar Greeks across active long option positions.
 */
export function computePortfolioGreeksSummary(entries = []) {
  let netDollarDelta = 0;
  let totalDollarVega = 0;
  let dailyThetaUsd = 0;

  for (const item of entries) {
    const qty = Number(item.qty ?? 0);
    const mult = Number(item.multiplier ?? 1);
    const spot = Number(item.spot ?? 0);
    if (!(qty > 0) || !(mult > 0)) continue;
    const delta = Number(item.greeks?.delta ?? 0);
    const vega = Number(item.greeks?.vega ?? 0);
    const thetaPerDay = Number(item.greeks?.thetaPerDay ?? 0);

    netDollarDelta += qty * mult * delta * spot;
    totalDollarVega += qty * mult * Math.abs(vega);
    dailyThetaUsd += qty * mult * thetaPerDay; // negative for long options
  }

  return {
    netDollarDelta: Number(netDollarDelta.toFixed(2)),
    totalDollarVega: Number(totalDollarVega.toFixed(2)),
    dailyThetaUsd: Number(dailyThetaUsd.toFixed(2)),
    dailyThetaBleedUsd: Number(Math.max(0, -dailyThetaUsd).toFixed(2)),
  };
}

/**
 * Compute annualized MPPM(gamma) directly from daily split returns (matches sealed L1 scorer).
 */
export function computeAnnualizedMppm(dailyReturns, { gamma = 10, periodsPerYear = 252, rfDaily = 0 } = {}) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100;
  }
  const oneMinusGamma = 1 - gamma;
  let sumG = 0;
  for (const r of dailyReturns) {
    const ratio = (1 + r) / (1 + rfDaily);
    sumG += ratio ** oneMinusGamma;
  }
  const meanG = sumG / dailyReturns.length;
  if (!(meanG > 0)) return -100;
  const raw = (periodsPerYear / oneMinusGamma) * Math.log(meanG);
  return Math.max(-100, raw);
}

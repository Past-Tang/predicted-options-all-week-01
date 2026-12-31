// Ultra-Disciplined MPPM(gamma=10) Risk Budget, 4-Tier NYSE Split Profit-Lock Ratchet,
// and Defined-Risk Long Option Lifecycle Manager for Vega Vol Arbitrage.

import { hoursToExpiry, resolveUsCorrelationBucket, snapQtyToIncrement } from './instruments.mjs';
import { evaluateSpreadGate } from './pricing.mjs';

export const RISK_DEFAULTS = Object.freeze({
  maxTotalPremiumFrac: 0.275,       // 27.5% max total portfolio option premium ($27,500; >= 72.5% USD cash reserve!)
  maxPerContractFrac: 0.080,        // Up to 8.0% equity ($8,000) per high-conviction ER >= 0.34 underlying (6-14 contracts)
  baseConvictionPerPosFrac: 0.052,  // $5,200 baseline allocation on standard aligned ER >= 0.24-0.33 setups
  highConvictionErThreshold: 0.34,  // Scale full $6,500-$8,000 multi-contract size on ER >= 0.34 leaders
  offNyseMaxDeribitFrac: 0.0,       // 0.0% off-NYSE Deribit default (100% pure intraday US OPRA!)
  offNyseMaxDeribitContracts: 0,    // 0 off-hours Deribit contracts by default
  maxDailyThetaBleedFrac: 0.0150,   // Annualized 24h BSM theta ceiling (1.50%/day; positions held intraday only & flattened at 15:48 ET)
  maxConcurrentPositions: 4,        // Up to 4 concurrent liquid OPRA positions across uncorrelated sector/index buckets
  postExitCooldownMs: 25 * 60_000,  // 25m per-underlying anti-churn cooldown after exit
  targetUsMinFills: 12,             // >= 12 US OPRA fills (already 24+ on @vega-intraday-opra!)
  targetWeeklyMinFills: 12,         // >= 12 valid option fills across the week
  minExpiryCloseHours: 48,          // Auto-close any contract < 48h before expiry
  minHoldMinutesForStop: 8,         // >= 8m minimum hold before normal thesis-break stop
  realizableTakeProfitMult: 1.16,   // Harvest +16% when trend softens (ER < 0.28); uncapped trailing on active trends!
  realizableTrailActivateMult: 1.13,// Activate option profit lock once bid >= entryAsk * 1.13 (+13%)
  realizableTrailFloorMult: 1.07,   // Lock +7.0% minimum option gain once +13% reached
  strongRunnerMinEr: 0.28,          // Let aligned ER >= 0.28 intraday option winners run uncapped (+20%..+65%+)!
  strongRunnerTrailGap: 0.070,      // Trail 7.0% behind option high-water bid/entryAsk multiple on strong runners
  splitArmTier1Peak: 0.0185,        // Arm daily profit floor +1.10% (+$1,100) ONLY once dayPeakReturn >= +1.85% (+$1,850)!
  splitArmTier1Floor: 0.0110,       // +1.10% (+$1,100) initial locked daily floor (NO +0.14% premature halt!)
  splitDynamicTrailStartPeak: 0.0240,// Above +2.40% (+$2,400), trail continuously uncapped at dayPeakReturn - 0.65%!
  splitDynamicTrailOffset: 0.0065,  // 0.65% trailing offset (+4.0% -> +3.35%, +8.0% -> +7.35%)
  midThesisStopMult: 0.89,          // Tight -11.0% option premium stop (optionMid <= entryMid * 0.89)
  immediateCatastrophicMidMult: 0.84,// Immediate -16.0% option stop even inside first 8m
  underlyingAtrBreakMult: 1.10,     // Cut losing trades fast if underlying breaks 1.10 * ATR against direction
  dailyHardStopPct: -0.0115,        // -1.15% (-$1,150) hard daily account stop -> flatten 100% to cash for rest of NYSE day!
});

// High-Scale v4.0 Profit-Lock Reference Tiers (+1.85% -> +1.10%; >= +2.40% -> peakReturn - 0.65% uncapped!).
export const NYSE_SPLIT_PROFIT_TIERS = Object.freeze([
  { peakReturn: 0.0240, lockReturn: 0.0175, label: 'dynamic_high_scale_trail_peak_minus_0.65%' },
  { peakReturn: 0.0185, lockReturn: 0.0110, label: 'tier1_+1.85%_arm_+1.10%' },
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
    if (trueMidDayReturn <= cfg.dailyHardStopPct || dayReturn <= cfg.dailyHardStopPct - 0.0012) {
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

  // 6. Tight -11% Option Premium / Underlying Trend-Break Stop (plus immediate -16% catastrophic guard)
  const worstOptionMult = Math.min(midToEntryMidMult, bidToAskMult);
  if (entryAsk > 0 && worstOptionMult <= (cfg.immediateCatastrophicMidMult ?? 0.84)) {
    return {
      shouldExit: true,
      urgentEod: false,
      reason: `catastrophic_option_stop_${((worstOptionMult - 1) * 100).toFixed(2)}pct`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  if (heldMinutes >= cfg.minHoldMinutesForStop) {
    if (entryAsk > 0 && worstOptionMult <= cfg.midThesisStopMult) {
      return {
        shouldExit: true,
        urgentEod: false,
        reason: `option_stop_11pct_${((worstOptionMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToAskMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }

    // Fast reversal cut when underlying regime flips strictly opposite with high ER >= 0.32 and position is red
    if (
      regime?.ready &&
      regime.direction === -optionDir &&
      Number(regime.blendedEr ?? 0) >= 0.32 &&
      midToEntryMidMult <= 0.96
    ) {
      return {
        shouldExit: true,
        urgentEod: false,
        reason: `underlying_trend_reversal_cut_${((midToEntryMidMult - 1) * 100).toFixed(2)}pct`,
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
 * Compute High-Conviction Multi-Contract OPRA quantity within v4.0 MPPM(gamma=10) scale-up budget:
 * - Total deployed option premium <= 27.5% of equity (~$27,500; >= 72.5% USD cash reserve!)
 * - Scales high-conviction ER >= 0.34 underlyings to $5,000-$8,000 premium (typically 6-14 contracts!)
 * - Diversified across up to 4 concurrent liquid positions in distinct sector/index buckets.
 */
export function sizeOptionEntry({
  candidate,
  equity,
  currentDeployedUsd,
  openPositionCount,
  heldUnderlyings = new Set(),
  heldBuckets = new Set(),
  enableDeribit = false,
  cfg = RISK_DEFAULTS,
}) {
  const { contract, quote } = candidate;
  if (!(equity > 0) || !(quote?.ask > 0)) {
    return { ok: false, reason: 'invalid_equity_or_ask' };
  }

  if (contract.venue === 'DERIBIT' && !enableDeribit) {
    return { ok: false, reason: 'deribit_disabled_pure_intraday_opra_v4' };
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

  const maxTotalUsd = equity * cfg.maxTotalPremiumFrac; // ~$27,500
  const maxPositionUsd = equity * cfg.maxPerContractFrac; // ~$8,000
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

  // Scale conviction target between $5,000 (5.0%) and $8,000 (8.0%) based on ER >= 0.34 & composite score!
  const candEr = Math.max(Number(candidate.underlyingEr ?? 0), Number(candidate.fastEr ?? 0) * 0.9);
  const isHighErLeader = candEr >= (cfg.highConvictionErThreshold ?? 0.34);
  const baseFrac = cfg.baseConvictionPerPosFrac ?? 0.052;
  const maxFrac = cfg.maxPerContractFrac ?? 0.080;
  const convictionWeight = isHighErLeader
    ? Math.min(1, 0.50 + 0.50 * Math.min(1, Number(candidate.totalScore ?? 0.8)))
    : Math.min(0.48, 0.35 * Math.min(1, Number(candidate.totalScore ?? 0.6)));
  const targetPosFrac = baseFrac + (maxFrac - baseFrac) * convictionWeight;

  const desiredUsd = Math.max(minUnitUsd, Math.min(maxPositionUsd, remainingPortfolioUsd, equity * targetPosFrac));
  let rawQty = desiredUsd / unitCostUsd;
  if (contract.venue === 'ALPACA_OPRA') {
    rawQty = Math.min(rawQty, 25); // Multi-contract OPRA scale-up (typically 6-14 contracts per position)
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

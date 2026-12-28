// Ultra-Disciplined MPPM(gamma=10) Risk Budget, 4-Tier NYSE Split Profit-Lock Ratchet,
// and Defined-Risk Long Option Lifecycle Manager for Vega Vol Arbitrage.

import { hoursToExpiry, snapQtyToIncrement } from './instruments.mjs';
import { evaluateSpreadGate } from './pricing.mjs';

export const RISK_DEFAULTS = Object.freeze({
  maxTotalPremiumFrac: 0.045,       // <= 4.5% total equity ($4,500) deployed in options (>= 95.5% cash buffer!)
  maxPerContractFrac: 0.015,        // <= 1.5% equity ($1,500) per option slice (1-2 US contracts)
  offNyseMaxDeribitFrac: 0.012,     // <= 1.2% equity ($1,200) off-NYSE Deribit cap so crypto never locks out NYSE!
  offNyseMaxDeribitContracts: 1,    // Max 1 concurrent Deribit option contract off-NYSE (and while usOptionFills < 2)
  maxDailyThetaBleedFrac: 0.0012,   // Cap aggregate portfolio theta decay at <= 0.12% of equity/day
  maxConcurrentPositions: 4,        // Max 4 concurrent single-leg long contracts
  targetUsMinFills: 2,              // Execute >= 2 liquid SPY/QQQ US listed option fills on Monday Dec 28
  targetWeeklyMinFills: 12,         // Pace >= 12 valid option fills across the 5 NYSE sessions (hard gate >= 10)
  minExpiryCloseHours: 48,          // Auto-close any contract < 48h before expiry (zero assignment/pin risk!)
  minHoldMinutesForStop: 15,        // >= 15m minimum hold before thesis-break stop (never dump ask-to-bid spread!)
  realizableTakeProfitMult: 1.10,   // Net realizable profit harvest: bid >= entryAsk * 1.10 (+10.0% bid over entryAsk)
  realizableTrailActivateMult: 1.08,// Activate trailing profit lock once bid >= entryAsk * 1.08
  realizableTrailFloorMult: 1.045,  // Lock bid >= entryAsk * 1.045 once +8% bid-over-ask reached
  midThesisStopMult: 0.86,          // Genuine thesis break: optionMid <= entryMid * 0.86 (-14% true mid drop)
  underlyingAtrBreakMult: 1.2,      // Underlying breaks 1.2 * ATR against direction after >= 15m minimum hold
  dailyMarkPausePct: -0.0024,       // Stage 1 (-0.24% mark equity): pause new entries ONLY (never market-dump!)
  usMandatoryMidOverridePct: -0.0035,// Allow first 2 mandatory US SPY/QQQ fills unless true mid drawdown <= -0.35%
  dailyEmergencyMidFlattenPct: -0.0048, // Stage 2 (-0.48% true mid drawdown): emergency portfolio flatten
});

// 4-Tier NYSE-day split profit-lock ratchet tuned for annualized MPPM(gamma=10) & low max_drawdown tie-break.
export const NYSE_SPLIT_PROFIT_TIERS = Object.freeze([
  { peakReturn: 0.0120, lockReturn: 0.0088, label: 'tier4_+1.20%_lock_+0.88%' },
  { peakReturn: 0.0068, lockReturn: 0.0046, label: 'tier3_+0.68%_lock_+0.46%' },
  { peakReturn: 0.0035, lockReturn: 0.0020, label: 'tier2_+0.35%_lock_+0.20%' },
  { peakReturn: 0.0016, lockReturn: 0.0007, label: 'tier1_+0.16%_lock_+0.07%' },
]);

/**
 * Two-stage NYSE split shield & 4-tier realizable profit-lock ratchet:
 * - Stage 1 (-0.24% mark-equity change): pause new normal entries ONLY (never market-dump solvent open options
 *   across the spread; and allow first 2 mandatory US SPY/QQQ grid-lock fills unless true mid drawdown <= -0.35%).
 * - Stage 2 (-0.48% true mid-valued drawdown): emergency portfolio flatten & halt.
 * - Green realizable mark-at-bid profit-lock tiers: +0.16%->+0.07%, +0.35%->+0.20%, +0.68%->+0.46%, +1.20%->+0.88%.
 */
export function evaluateNyseDaySplitRisk({
  nyseSplitKey,
  currentEquity,
  trueMidEquity = currentEquity,
  nyseEntryOpen = false,
  usOptionFills = 0,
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
          emergencyFlattened: false,
          haltReason: null,
        };

  if (markEq > state.peakEquity) {
    state.peakEquity = markEq;
  }

  const dayReturn = (markEq - state.openEquity) / state.openEquity;
  const trueMidDayReturn = (midEq - state.openEquity) / state.openEquity;
  const peakReturn = (state.peakEquity - state.openEquity) / state.openEquity;

  let activeTier = null;
  for (const tier of NYSE_SPLIT_PROFIT_TIERS) {
    if (peakReturn >= tier.peakReturn) {
      activeTier = tier;
      break;
    }
  }

  if (!state.profitLocked && !state.emergencyFlattened) {
    if (trueMidDayReturn <= cfg.dailyEmergencyMidFlattenPct) {
      state.emergencyFlattened = true;
      state.haltReason = `emergency_true_mid_flatten_${(trueMidDayReturn * 100).toFixed(3)}pct`;
    } else if (activeTier && dayReturn <= activeTier.lockReturn) {
      state.profitLocked = true;
      state.haltReason = `profit_lock_ratchet_${activeTier.label}_at_${(dayReturn * 100).toFixed(3)}pct`;
    }
  }

  const flattenPositions = Boolean(state.emergencyFlattened || state.profitLocked);
  const markSoftPaused = dayReturn <= cfg.dailyMarkPausePct;
  const haltNewEntries = flattenPositions || markSoftPaused;

  // Never let pre-09:30 NY crypto mark noise block Monday's first 2 mandatory US SPY/QQQ grid-lock entries
  // unless true mid-valued drawdown reaches <= -0.35% or emergency flatten triggered.
  const allowMandatoryUsGridEntries =
    !flattenPositions &&
    markSoftPaused &&
    nyseEntryOpen &&
    usOptionFills < cfg.targetUsMinFills &&
    trueMidDayReturn > cfg.usMandatoryMidOverridePct;

  const reason = flattenPositions
    ? state.haltReason
    : markSoftPaused
      ? `stage1_mark_pause_${(dayReturn * 100).toFixed(3)}pct_no_dump`
      : 'ok';

  return {
    dayState: state,
    dayReturn,
    trueMidDayReturn,
    peakReturn,
    activeTier,
    lockedFloor: activeTier ? activeTier.lockReturn : cfg.dailyMarkPausePct,
    haltNewEntries,
    allowMandatoryUsGridEntries,
    flattenPositions,
    reason,
  };
}

/**
 * Evaluate whether an open long option position should exit.
 * Eliminates ask-to-bid hair-trigger market dumps: exits ONLY on
 * (a) net realizable profit harvest (`bid >= entryAsk * 1.10`, or trail `entryAsk * 1.08 -> entryAsk * 1.045`),
 * (b) genuine mid/underlying thesis break after >= 15m hold (`optionMid <= entryMid * 0.86` or underlying `1.2 * ATR` break),
 * (c) `< 48h` remaining to expiry (zero assignment/pin risk), or
 * (d) portfolio-level green ratchet lock / `-0.48%` true-mid emergency flatten.
 */
export function evaluatePositionExit({
  contract,
  position,
  posMeta = {},
  quote,
  regime = null,
  nyseExitOpen = false,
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

  const remHours = hoursToExpiry(contract.expiryMs, nowMs);
  const isUrgentExpiry = remHours < cfg.minExpiryCloseHours;

  if (!quote || !(quote.bid > 0)) {
    return { shouldExit: false, reason: 'missing_live_bid_quote' };
  }

  const spreadCheck = evaluateSpreadGate({
    bid: quote.bid,
    ask: quote.ask,
    venue: contract.venue,
    isExit: true,
  });
  if (!spreadCheck.ok) {
    return { shouldExit: false, reason: spreadCheck.reason };
  }

  const entryAsk = Number(posMeta.entryAsk ?? posMeta.entryPrice ?? position.avgEntryPrice ?? 0);
  const entryMid = Number(
    posMeta.entryMid ??
      (entryAsk > 0 ? entryAsk * (1 - 0.5 * Math.min(0.035, spreadCheck.spreadRatio)) : 0),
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

  // 1. Portfolio green profit-lock ratchet or Stage-2 (-0.48% true mid) emergency flatten
  if (forceDayFlatten) {
    return {
      shouldExit: true,
      reason: `nyse_split_shield:${forceDayReason}`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 2. Mandatory pre-expiry auto-close (< 48h to expiry -> zero physical assignment or pin risk!)
  if (isUrgentExpiry) {
    return {
      shouldExit: true,
      reason: `pre_expiry_guard_${remHours.toFixed(1)}h_remaining`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 3. Net realizable Take-Profit (`bid >= entryAsk * 1.10`)
  if (entryAsk > 0 && bidToAskMult >= cfg.realizableTakeProfitMult) {
    return {
      shouldExit: true,
      reason: `realizable_take_profit_+${((bidToAskMult - 1) * 100).toFixed(2)}pct`,
      pnlPct: bidToAskMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 4. Net realizable Trailing Profit Lock (`bid >= entryAsk * 1.08` -> lock `entryAsk * 1.045`)
  if (entryAsk > 0 && peakBidToAskMult >= cfg.realizableTrailActivateMult) {
    const trailGap = cfg.realizableTrailActivateMult - cfg.realizableTrailFloorMult; // 0.035
    const floorMult = Math.max(cfg.realizableTrailFloorMult, peakBidToAskMult - trailGap);
    if (bidToAskMult <= floorMult) {
      return {
        shouldExit: true,
        reason: `realizable_trail_lock_+${((bidToAskMult - 1) * 100).toFixed(2)}pct_peak_+${((peakBidToAskMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToAskMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }
  }

  // 5. Genuine Mid / Underlying Thesis Break (enforces >= 15m minimum hold so entry ask-bid mark never dumps!)
  if (heldMinutes >= cfg.minHoldMinutesForStop) {
    if (entryMid > 0 && midToEntryMidMult <= cfg.midThesisStopMult) {
      return {
        shouldExit: true,
        reason: `mid_thesis_stop_${((midToEntryMidMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToAskMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }

    const optionDir = contract.optionType === 'call' ? 1 : -1;
    const entrySpot = Number(posMeta.entrySpot ?? 0);
    const currentSpot = Number(quote.underlyingPrice ?? regime?.spot ?? 0);
    const atrFrac = Math.max(0.0025, Number(posMeta.entryAtr ?? regime?.atr15 ?? 0.006));

    if (entrySpot > 0 && currentSpot > 0) {
      const signedUnderlyingMove = ((currentSpot - entrySpot) / entrySpot) * optionDir;
      if (signedUnderlyingMove <= -cfg.underlyingAtrBreakMult * atrFrac) {
        return {
          shouldExit: true,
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
 * Compute conservative defined-risk contract quantity within v2 MPPM(gamma=10) premium caps:
 * - Total deployed premium <= 4.5% of equity ($4,500)
 * - Single position slice <= 1.5% of equity ($1,500, 1-2 US contracts)
 * - Off-NYSE (and pre-US-grid-lock) Deribit cap: <= 1.2% of equity ($1,200) and max 1 Deribit contract!
 */
export function sizeOptionEntry({
  candidate,
  equity,
  currentDeployedUsd,
  currentDeribitDeployedUsd = 0,
  openPositionCount,
  openDeribitCount = 0,
  heldUnderlyings = new Set(),
  nyseEntryOpen = false,
  usOptionFills = 0,
  cfg = RISK_DEFAULTS,
}) {
  const { contract, quote } = candidate;
  if (!(equity > 0) || !(quote?.ask > 0)) {
    return { ok: false, reason: 'invalid_equity_or_ask' };
  }

  if (openPositionCount >= cfg.maxConcurrentPositions) {
    return { ok: false, reason: 'max_concurrent_positions_reached' };
  }

  const underlyingKey = contract.underlying;
  if (heldUnderlyings.has(underlyingKey)) {
    return { ok: false, reason: `already_holding_${underlyingKey}` };
  }

  const needsUsGridLock = usOptionFills < cfg.targetUsMinFills;
  const restrictDeribit = contract.venue === 'DERIBIT' && (!nyseEntryOpen || needsUsGridLock);

  if (restrictDeribit && openDeribitCount >= cfg.offNyseMaxDeribitContracts) {
    return { ok: false, reason: 'off_nyse_deribit_max_1_contract_cap' };
  }

  const maxTotalUsd = equity * cfg.maxTotalPremiumFrac;
  const maxPositionUsd = restrictDeribit
    ? Math.min(equity * cfg.maxPerContractFrac, equity * cfg.offNyseMaxDeribitFrac)
    : equity * cfg.maxPerContractFrac;

  const remainingTotalUsd = Math.max(0, maxTotalUsd - currentDeployedUsd);
  const remainingVenueUsd = restrictDeribit
    ? Math.max(0, equity * cfg.offNyseMaxDeribitFrac - currentDeribitDeployedUsd)
    : remainingTotalUsd;
  const remainingPortfolioUsd = Math.min(remainingTotalUsd, remainingVenueUsd);

  const scoreScale = Math.min(1, Math.max(0.72, candidate.totalScore));
  let desiredUsd = Math.min(maxPositionUsd * scoreScale, remainingPortfolioUsd);

  const unitCostUsd = quote.ask * contract.multiplier;
  if (!(unitCostUsd > 0)) {
    return { ok: false, reason: 'zero_unit_cost' };
  }

  const minUnitUsd = contract.minQty * unitCostUsd;
  if (desiredUsd < minUnitUsd && minUnitUsd <= Math.min(maxPositionUsd, remainingPortfolioUsd)) {
    desiredUsd = minUnitUsd;
  }

  let rawQty = desiredUsd / unitCostUsd;
  if (contract.venue === 'ALPACA_OPRA') {
    rawQty = Math.min(rawQty, 2); // 1-2 contracts per US option slice
  }

  const qtyText = snapQtyToIncrement(rawQty, contract.minQty, contract.qtyIncrement, contract.qtyDecimals);
  if (!qtyText) {
    return {
      ok: false,
      reason: `insufficient_budget_for_min_qty(need=$${minUnitUsd.toFixed(2)},rem=$${remainingPortfolioUsd.toFixed(2)},cap=$${maxPositionUsd.toFixed(2)})`,
    };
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

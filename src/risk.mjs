// Ultra-Disciplined MPPM(gamma=10) Risk Budget, 4-Tier NYSE Split Profit-Lock Ratchet,
// and Defined-Risk Long Option Lifecycle Manager for Vega Vol Arbitrage.

import { hoursToExpiry, snapQtyToIncrement } from './instruments.mjs';
import { evaluateSpreadGate } from './pricing.mjs';

export const RISK_DEFAULTS = Object.freeze({
  maxTotalPremiumFrac: 0.05,        // <= 5.0% total equity deployed in options (>= 95.0% cash buffer!)
  maxPerContractFrac: 0.016,        // <= 1.6% equity ($1,600) per option position
  usReserveFracWhenPending: 0.018,  // Reserve 1.8% within 5.0% budget for US options until usOptionFills >= 2
  maxDailyThetaBleedFrac: 0.0012,   // Cap aggregate portfolio theta decay at <= 0.12% of equity/day
  maxConcurrentPositions: 4,        // Max 4 concurrent single-leg long contracts
  targetUsMinFills: 2,              // Execute >= 2 liquid US listed option fills on Monday Dec 28
  targetWeeklyMinFills: 12,         // Pace >= 12 valid option fills across the week (hard gate >= 10)
  minExpiryCloseHours: 36,          // Auto-close any option < 36h before expiry
  usPreExpiryAfternoonHours: 45,    // Close US physically-settled options Thursday afternoon before Friday expiry
  takeProfitPct: 0.14,              // +14.0% bid-over-entry immediate take profit
  trailActivatePct: 0.11,           // Activate trailing profit lock once peak bid gain reaches +11.0%
  trailFloorAtActivatePct: 0.07,    // Lock +7.0% minimum gain once +11.0% reached (trails 4.0% below higher peaks)
  confirmedStopLossPct: -0.14,      // -14.0% stop-loss on underlying-confirmed trend break
  hardEmergencyStopLossPct: -0.18,  // -18.0% unconditional protective stop-loss
  stagnationHoldHours: 18,          // Rotate stagnant trades after 18h when trend reverses and gain >= +3.5%
  dailyHardStopPct: -0.0028,        // -0.28% NYSE-day split hard equity stop
});

// 4-Tier NYSE-day split profit-lock ratchet tuned for annualized MPPM(gamma=10) & low max_drawdown tie-break.
export const NYSE_SPLIT_PROFIT_TIERS = Object.freeze([
  { peakReturn: 0.0120, lockReturn: 0.0088, label: 'tier4_+1.20%_lock_+0.88%' },
  { peakReturn: 0.0068, lockReturn: 0.0046, label: 'tier3_+0.68%_lock_+0.46%' },
  { peakReturn: 0.0035, lockReturn: 0.0020, label: 'tier2_+0.35%_lock_+0.20%' },
  { peakReturn: 0.0016, lockReturn: 0.0007, label: 'tier1_+0.16%_lock_+0.07%' },
]);

/**
 * Update and evaluate the 4-tier NYSE-day split profit-lock ratchet and -0.28% daily hard stop.
 */
export function evaluateNyseDaySplitRisk({
  nyseSplitKey,
  currentEquity,
  dayState = null,
  cfg = RISK_DEFAULTS,
}) {
  if (!(currentEquity > 0)) {
    throw new Error(`Invalid account equity: ${currentEquity}`);
  }

  const state =
    dayState && dayState.splitKey === nyseSplitKey && dayState.openEquity > 0
      ? { ...dayState }
      : {
          splitKey: nyseSplitKey,
          openEquity: currentEquity,
          peakEquity: currentEquity,
          halted: false,
          haltReason: null,
        };

  if (currentEquity > state.peakEquity) {
    state.peakEquity = currentEquity;
  }

  const dayReturn = (currentEquity - state.openEquity) / state.openEquity;
  const peakReturn = (state.peakEquity - state.openEquity) / state.openEquity;

  let activeTier = null;
  for (const tier of NYSE_SPLIT_PROFIT_TIERS) {
    if (peakReturn >= tier.peakReturn) {
      activeTier = tier;
      break;
    }
  }

  let shouldFlattenAndHalt = Boolean(state.halted);
  let reason = state.haltReason ?? 'ok';

  if (!shouldFlattenAndHalt) {
    if (dayReturn <= cfg.dailyHardStopPct) {
      shouldFlattenAndHalt = true;
      reason = `daily_hard_stop_${(dayReturn * 100).toFixed(3)}pct`;
    } else if (activeTier && dayReturn <= activeTier.lockReturn) {
      shouldFlattenAndHalt = true;
      reason = `profit_lock_ratchet_${activeTier.label}_at_${(dayReturn * 100).toFixed(3)}pct`;
    }
  }

  state.halted = shouldFlattenAndHalt;
  state.haltReason = shouldFlattenAndHalt ? reason : null;

  return {
    dayState: state,
    dayReturn,
    peakReturn,
    activeTier,
    lockedFloor: activeTier ? activeTier.lockReturn : cfg.dailyHardStopPct,
    haltNewEntries: shouldFlattenAndHalt,
    flattenPositions: shouldFlattenAndHalt,
    reason,
  };
}

/**
 * Evaluate whether an open long option position must be closed now.
 * Never opens or leaves short positions; checks venue session availability and spread safety.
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
  const expiryCutoffHours =
    contract.venue === 'ALPACA_OPRA' ? cfg.usPreExpiryAfternoonHours : cfg.minExpiryCloseHours;
  const isUrgentExpiry = remHours < expiryCutoffHours;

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

  const entryPrice = Number(position.avgEntryPrice ?? posMeta.entryPrice ?? 0);
  const bid = spreadCheck.bid;
  const pnlPct = entryPrice > 0 ? (bid - entryPrice) / entryPrice : 0;
  const prevPeakPct = Number.isFinite(posMeta.peakPnlPct) ? posMeta.peakPnlPct : pnlPct;
  const peakPnlPct = Math.max(prevPeakPct, pnlPct);

  const updatedMeta = {
    ...posMeta,
    entryPrice: entryPrice > 0 ? entryPrice : posMeta.entryPrice,
    openedAtMs: posMeta.openedAtMs ?? nowMs,
    peakPnlPct,
  };

  // 1. Daily split profit-lock ratchet or daily hard stop flatten
  if (forceDayFlatten) {
    return {
      shouldExit: true,
      reason: `nyse_split_shield:${forceDayReason}`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  // 2. Mandatory pre-expiry auto-close (< 36h crypto / < 45h US OPRA -> zero physical assignment risk!)
  if (isUrgentExpiry) {
    return {
      shouldExit: true,
      reason: `pre_expiry_guard_${remHours.toFixed(1)}h_remaining`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  // 3. Hard Take-Profit (+14.0% bid-over-entry)
  if (entryPrice > 0 && pnlPct >= cfg.takeProfitPct) {
    return {
      shouldExit: true,
      reason: `take_profit_+${(pnlPct * 100).toFixed(2)}pct`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  // 4. Trailing Profit Lock (+7.0% floor once +11.0% reached, trailing 4.0% below higher peaks)
  if (entryPrice > 0 && peakPnlPct >= cfg.trailActivatePct) {
    const trailOffset = cfg.trailActivatePct - cfg.trailFloorAtActivatePct; // 0.04
    const trailFloor = Math.max(cfg.trailFloorAtActivatePct, peakPnlPct - trailOffset);
    if (pnlPct <= trailFloor) {
      return {
        shouldExit: true,
        reason: `trailing_profit_lock_+${(pnlPct * 100).toFixed(2)}pct_from_peak_+${(peakPnlPct * 100).toFixed(2)}pct`,
        pnlPct,
        peakPnlPct,
        updatedMeta,
      };
    }
  }

  // 5. Underlying-confirmed -14.0% Stop-Loss & -18.0% Hard Emergency Stop
  const optionDir = contract.optionType === 'call' ? 1 : -1;
  const underlyingBroken =
    !regime?.ready ||
    regime.direction === -optionDir ||
    (regime.compositeTrend != null && regime.compositeTrend * optionDir < -0.05);

  if (entryPrice > 0 && pnlPct <= cfg.hardEmergencyStopLossPct) {
    return {
      shouldExit: true,
      reason: `hard_emergency_stop_${(pnlPct * 100).toFixed(2)}pct`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  if (entryPrice > 0 && pnlPct <= cfg.confirmedStopLossPct && underlyingBroken) {
    return {
      shouldExit: true,
      reason: `confirmed_stop_loss_${(pnlPct * 100).toFixed(2)}pct`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  // 6. Stagnation / Theta-preservation rotation after >= 18h when trend reverses
  const heldHours = (nowMs - updatedMeta.openedAtMs) / 3_600_000;
  if (
    entryPrice > 0 &&
    heldHours >= cfg.stagnationHoldHours &&
    pnlPct >= 0.035 &&
    regime?.ready &&
    regime.direction !== optionDir
  ) {
    return {
      shouldExit: true,
      reason: `theta_rotation_${heldHours.toFixed(1)}h_+${(pnlPct * 100).toFixed(2)}pct`,
      pnlPct,
      peakPnlPct,
      updatedMeta,
    };
  }

  return {
    shouldExit: false,
    reason: 'hold',
    pnlPct,
    peakPnlPct,
    updatedMeta,
  };
}

/**
 * Compute conservative defined-risk contract quantity within MPPM(gamma=10) premium caps:
 * - Total deployed premium <= 5.0% of equity ($5,000)
 * - Reserves 1.8% within the 5.0% budget for US listed options while usOptionFills < 2
 * - Single position premium <= 1.6% of equity ($1,600)
 * - Max 4 concurrent option contracts (and max 2 Deribit contracts while usOptionFills < 2)
 */
export function sizeOptionEntry({
  candidate,
  equity,
  currentDeployedUsd,
  openPositionCount,
  openDeribitCount = 0,
  heldUnderlyings = new Set(),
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
  if (contract.venue === 'DERIBIT' && needsUsGridLock && openDeribitCount >= 2) {
    return { ok: false, reason: 'reserved_slots_for_monday_us_option_fills' };
  }

  const maxTotalUsd = equity * cfg.maxTotalPremiumFrac;
  const effectiveCeilingUsd =
    contract.venue === 'DERIBIT' && needsUsGridLock
      ? equity * (cfg.maxTotalPremiumFrac - cfg.usReserveFracWhenPending)
      : maxTotalUsd;

  const remainingPortfolioUsd = Math.max(0, effectiveCeilingUsd - currentDeployedUsd);
  const maxPositionUsd = equity * cfg.maxPerContractFrac;

  // Scale target allocation between 1.05% and 1.60% of equity based on signal score, capped at remaining budget
  const scoreScale = Math.min(1, Math.max(0.68, candidate.totalScore));
  let desiredUsd = Math.min(maxPositionUsd * scoreScale, remainingPortfolioUsd);

  const unitCostUsd = quote.ask * contract.multiplier;
  if (!(unitCostUsd > 0)) {
    return { ok: false, reason: 'zero_unit_cost' };
  }

  // If 1 minimum unit fits inside hard maxPositionUsd and remainingPortfolioUsd, allow minimum unit
  const minUnitUsd = contract.minQty * unitCostUsd;
  if (desiredUsd < minUnitUsd && minUnitUsd <= Math.min(maxPositionUsd, remainingPortfolioUsd)) {
    desiredUsd = minUnitUsd;
  }

  // For US grid-lock priority trades (SPY/QQQ/IWM), cap at 1-2 contracts cleanly within 1.6% equity
  let rawQty = desiredUsd / unitCostUsd;
  if (contract.venue === 'ALPACA_OPRA' && needsUsGridLock) {
    rawQty = Math.min(rawQty, 2);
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

// Conservative MPPM(gamma=10) Risk Ledger, Three-Measure Fair-Drift Valuation, Common-Factor Stress Sizing,
// 2-Cycle Hysteresis Exit Manager, and Multi-Wave Ratcheted-Floor Split Engine for Vega Intraday OPRA v5.0.

import {
  dteDays,
  getNewYorkClockParts,
  hoursToExpiry,
  isFrozenNyseSplit,
  resolveUsCorrelationBucket,
  snapQtyToIncrement,
} from './instruments.mjs';
import {
  MAX_ENTRY_SPREAD_RATIO,
  PREFERRED_ENTRY_SPREAD_RATIO,
  blackScholesGreeks,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  evaluateSpreadGate,
} from './pricing.mjs';

export const RISK_DEFAULTS = Object.freeze({
  maxTotalPremiumFrac: 0.100,               // 10.0% gross deployed premium default (~$9,877; >= 90% USD cash!)
  highConvictionMaxTotalPremiumFrac: 0.120, // 12.0% absolute gross cap only when explicitly enabled
  allowHighConviction12Pct: false,          // Default strictly to 10.0% gross cap
  maxPerContractFrac: 0.050,                // 5.0% equity premium per position (~$4,938)
  baseConvictionPerPosFrac: 0.038,          // 3.8% baseline per-position target before stress clamp
  highConvictionErThreshold: 0.36,          // Full 5.0% target on ER >= 0.36 leaders
  maxConcurrentPositions: 2,                // At most 2 concurrent long positions (filled + pending buys)
  maxIncrementalStressFrac: 0.0025,         // <= 0.25% of split-opening equity incremental stress per trade
  minProjectedStressedSplitReturnPct: -0.0090, // Stressed split close strictly above -0.90%
  fairDriftSoftPausePct: -0.0055,           // -0.55% fair-drift soft entry pause (no panic dump)
  fairDriftHardStopPct: -0.0075,            // -0.75% confirmed fair-drift hard stop latch (~15 bp exit reserve)
  fairDriftEmergencyBypassPct: -0.0090,     // Immediate hard-stop latch on verified <= -0.90% fair-drift jump
  hardStopConfirmObservations: 2,           // 2 distinct valuations required to latch -0.75% hard stop
  waveArmGainPct: 0.0110,                   // Arm wave profit-banking once realizable wave gain >= +1.10%
  waveMinLockedGainPct: 0.0075,             // Minimum +0.75% wave lock once +1.10% reached
  waveDynamicTrailStartGainPct: 0.0145,     // Above +1.45% wave gain, trail continuously at peak - 0.35%
  waveDynamicTrailOffsetPct: 0.0035,        // 0.35% pullback triggers staged WAVE_FLATTENING into cash
  nextWaveRiskAllowancePct: 0.0035,         // Lock ratchetedDailyFloorPct = realizedCashReturn - 0.35%
  waveCooldownMs: 25 * 60_000,              // 25m cooldown after confirmed flat cash before Wave #2
  maxDailyWaves: 2,                         // Up to 2 distinct intraday profit waves per session
  wave2MinEr: 0.45,                         // Wave 2 requires high-conviction ER >= 0.45
  wave2MaxSpreadRatio: PREFERRED_ENTRY_SPREAD_RATIO, // Wave 2 requires tight spread <= 0.85%
  wave2LatestStartMinutesEt: 15 * 60 + 15,  // Do not start a new wave after 15:15 ET
  offNyseMaxDeribitFrac: 0.0,
  offNyseMaxDeribitContracts: 0,
  maxDailyThetaBleedFrac: 0.0120,
  postExitCooldownMs: 25 * 60_000,          // 25m per-underlying cooldown AFTER confirmed position close
  minExpiryCloseHours: 48,                  // Auto-close any contract < 48h before expiry
  minHoldMinutesForStop: 8,                 // >= 8m hold before normal confirmed thesis stop
  realizableTakeProfitMult: 1.15,           // Harvest +15% realizable bid/fill when trend softens
  realizableTrailActivateMult: 1.13,        // Activate option runner trail once bid >= fill * 1.13
  realizableTrailFloorMult: 1.07,           // Lock +7.0% minimum option gain once +13% reached
  strongRunnerMinEr: 0.30,
  strongRunnerTrailGap: 0.065,
  midThesisStopMult: 0.89,                  // -11.0% mid-to-entry-mid thesis stop (2 distinct fresh quotes)
  immediateCatastrophicMidMult: 0.84,       // -16.0% credible mid-to-entry-mid emergency stop
  midStopConfirmQuotes: 2,
  underlyingAtrBreakMult: 1.25,             // 1.25x entry ATR + 0.25x ATR adverse of session VWAP across 2 bars
  vwapAdverseAtrMult: 0.25,
  underlyingStopConfirmBars: 2,
});

export const NYSE_SPLIT_PROFIT_TIERS = Object.freeze([
  { peakReturn: 0.0145, lockReturn: 0.0110, label: 'wave_dynamic_trail_peak_minus_0.35%' },
  { peakReturn: 0.0110, lockReturn: 0.0075, label: 'wave_tier1_+1.10%_lock_+0.75%' },
]);

export function computeWaveTrailingFloorGain(wavePeakGain, cfg = RISK_DEFAULTS) {
  if (wavePeakGain >= cfg.waveDynamicTrailStartGainPct) {
    return wavePeakGain - cfg.waveDynamicTrailOffsetPct;
  }
  if (wavePeakGain >= cfg.waveArmGainPct) {
    return cfg.waveMinLockedGainPct;
  }
  return null;
}

/**
 * Compute bounded per-unit entry-spread credit:
 *   c_i = min(max(F_i - M_i0, 0), max(M_i0 - B_i0, 0))
 * Returns 0 whenever the entry quote was unverified or failed the entry spread gate.
 */
export function computeBoundedEntrySpreadCreditPerUnit({
  fillPrice,
  entryBidAtOpen,
  entryMidAtOpen,
  quoteVerified = true,
}) {
  if (!quoteVerified) return 0;
  const f = Number(fillPrice);
  const b0 = Number(entryBidAtOpen);
  const m0 = Number(entryMidAtOpen);
  if (!Number.isFinite(f) || !Number.isFinite(b0) || !Number.isFinite(m0)) return 0;
  if (!(f > 0) || !(b0 > 0) || !(m0 >= b0)) return 0;
  return Math.min(Math.max(f - m0, 0), Math.max(m0 - b0, 0));
}

/**
 * Compute the three distinct portfolio equity measures:
 * - `venueMarkEquity` (E_venue): raw venue account equity (which marks long options at venue mark/bid).
 * - `midEquity` (E_mid): E_venue + sum_i n_i * (M_it - V_it).
 * - `fairDriftEquity` (E_fair): E_mid + sum_i n_i * c_i, removing only bounded entry-side half-spread cost
 *   on remaining open lots while counting fees, overpay, realized PnL, and genuine midpoint drift.
 * - `executableLiquidationEquity`: estimated immediate cash after bid-side execution, dated sell fees & surcharges.
 * When flat (`openPositions.length === 0`), all measures reconcile identically to `venueMarkEquity`.
 */
export function computePortfolioValuation({
  venueMarkEquity,
  openPositions = [],
  positionsMeta = {},
  quotesBySymbol = new Map(),
  nowMs = Date.now(),
}) {
  const venueEq = Number(venueMarkEquity);
  if (!(venueEq > 0)) {
    throw new Error(`Invalid venueMarkEquity: ${venueMarkEquity}`);
  }

  if (!Array.isArray(openPositions) || openPositions.length === 0) {
    return {
      venueMarkEquity: venueEq,
      midEquity: venueEq,
      fairDriftEquity: venueEq,
      executableLiquidationEquity: venueEq,
      midMinusVenueUsd: 0,
      entrySpreadCreditUsd: 0,
      exitLiquidationCostUsd: 0,
      valuationIncomplete: false,
      lotDetails: [],
    };
  }

  let totalMidMinusVenueUsd = 0;
  let totalEntrySpreadCreditUsd = 0;
  let totalExecAdjustmentUsd = 0;
  let valuationIncomplete = false;
  const lotDetails = [];

  for (const pos of openPositions) {
    const qty = Number(pos?.qty ?? 0);
    if (!(qty > 0) || !pos?.contract) continue;
    const mult = Number(pos.contract.multiplier ?? 100);
    const units = qty * mult;

    const venueUnitMark =
      Number(pos.markPrice) > 0
        ? Number(pos.markPrice)
        : Number(pos.marketValueUsd) > 0 && units > 0
          ? Number(pos.marketValueUsd) / units
          : null;

    const quote = quotesBySymbol instanceof Map ? quotesBySymbol.get(pos.symbol) : quotesBySymbol?.[pos.symbol];
    const hasValidQuote =
      Boolean(quote) &&
      Number.isFinite(Number(quote.bid)) &&
      Number.isFinite(Number(quote.ask)) &&
      Number(quote.bid) > 0 &&
      Number(quote.ask) >= Number(quote.bid);

    if (!(venueUnitMark > 0) || !hasValidQuote) {
      valuationIncomplete = true;
      lotDetails.push({
        symbol: pos.symbol,
        qty,
        units,
        reconciled: false,
      });
      continue;
    }

    const bid = Number(quote.bid);
    const ask = Number(quote.ask);
    const currentMid = 0.5 * (bid + ask);
    const midMinusVenueUsd = units * (currentMid - venueUnitMark);
    totalMidMinusVenueUsd += midMinusVenueUsd;

    const meta = positionsMeta?.[pos.symbol] ?? {};
    const rawLots = Array.isArray(meta.lots) && meta.lots.length > 0
      ? meta.lots
      : [
          {
            qty,
            fillPrice: Number(pos.avgEntryPrice ?? meta.entryFillPrice ?? meta.entryAsk ?? 0),
            entryBidAtOpen: Number(meta.entryBidAtOpen ?? meta.entryBid ?? 0),
            entryMidAtOpen: Number(meta.entryMidAtOpen ?? meta.entryMid ?? 0),
            quoteVerified: Boolean(
              meta.quoteVerified !== false &&
                (meta.entryBidAtOpen ?? meta.entryBid) > 0 &&
                (meta.entryMidAtOpen ?? meta.entryMid) > 0,
            ),
          },
        ];

    let remainingToAllocate = qty;
    let symbolCreditUsd = 0;
    for (const lot of rawLots) {
      if (remainingToAllocate <= 1e-9) break;
      const lotQty = Math.min(remainingToAllocate, Math.max(0, Number(lot.qty ?? 0)));
      if (!(lotQty > 0)) continue;
      const cUnit = computeBoundedEntrySpreadCreditPerUnit({
        fillPrice: lot.fillPrice ?? pos.avgEntryPrice,
        entryBidAtOpen: lot.entryBidAtOpen,
        entryMidAtOpen: lot.entryMidAtOpen,
        quoteVerified: lot.quoteVerified !== false,
      });
      symbolCreditUsd += lotQty * mult * cUnit;
      remainingToAllocate -= lotQty;
    }
    const unrecordedUnits = Math.max(0, remainingToAllocate) * mult;
    totalEntrySpreadCreditUsd += symbolCreditUsd;

    const sellFeeAndSurchargeUsd = estimateOptionFeeUsd({
      venue: pos.contract.venue,
      spot: Number(quote.underlyingPrice ?? 0),
      optionPrice: bid,
      qty,
      side: 'sell',
      asOfMs: nowMs,
      bid,
      ask,
      includeSurcharge: true,
    });
    const execDiffUsd = units * (bid - venueUnitMark) - sellFeeAndSurchargeUsd;
    totalExecAdjustmentUsd += execDiffUsd;

    lotDetails.push({
      symbol: pos.symbol,
      qty,
      units,
      reconciled: true,
      venueUnitMark,
      currentMid,
      midMinusVenueUsd,
      entrySpreadCreditUsd: symbolCreditUsd,
      unrecordedUnits,
      sellFeeAndSurchargeUsd,
    });
  }

  const midEquity = venueEq + totalMidMinusVenueUsd;
  const fairDriftEquity = midEquity + totalEntrySpreadCreditUsd;
  const executableLiquidationEquity = venueEq + totalExecAdjustmentUsd;

  return {
    venueMarkEquity: venueEq,
    midEquity,
    fairDriftEquity,
    executableLiquidationEquity,
    midMinusVenueUsd: totalMidMinusVenueUsd,
    entrySpreadCreditUsd: totalEntrySpreadCreditUsd,
    exitLiquidationCostUsd: Math.max(0, midEquity - executableLiquidationEquity),
    valuationIncomplete,
    lotDetails,
  };
}

/**
 * Multi-Wave Ratcheted-Floor NYSE Split Shield & Fair-Drift Hard-Stop Engine (`v5.0`):
 * - Freezes `2026-12-31` permanently (`haltNewEntries = true`, preserving persisted state).
 * - Adverse protection is driven by `fairDriftEquity` (NOT raw bid-mark!), preventing spread-manufactured panics:
 *   * `-0.55%` fair-drift soft pause blocks new entries without panic-dumping.
 *   * `-0.75%` confirmed fair-drift hard stop (across 2 distinct observations, or immediate `<= -0.90%`)
 *     latches `HARD_DAILY_LOCK` and flattens positions with ~15 bp exit reserve.
 * - Wave profit-banking is driven by realizable `venueMarkEquity`:
 *   * Pullback below armed wave floor transitions `ACTIVE_WAVE -> WAVE_FLATTENING` (staged mid-first exits).
 *   * ONLY once `openPositionCount === 0 && workingOptionOrderCount === 0` (confirmed flat cash!),
 *     locks `ratchetedDailyFloorPct = max(floor, realizedCashReturn - 0.35%)`, enters `25m` `WAVE_COOLDOWN`,
 *     and permits a high-conviction Wave #2 (`ER >= 0.45`, `spread <= 0.85%`) sized strictly above the ratcheted floor!
 */
export function evaluateNyseDaySplitRisk({
  nyseSplitKey,
  venueMarkEquity = null,
  currentEquity = null,
  midEquity = null,
  trueMidEquity = null,
  fairDriftEquity = null,
  executableLiquidationEquity = null,
  valuationIncomplete = false,
  openPositionCount = 0,
  workingOptionOrderCount = 0,
  observationKey = null,
  nowMs = Date.now(),
  dayState = null,
  cfg = RISK_DEFAULTS,
}) {
  const markEq = Number(venueMarkEquity ?? currentEquity);
  if (!(markEq > 0)) {
    throw new Error(`Invalid account equity: ${venueMarkEquity ?? currentEquity}`);
  }
  const midEq = Number(midEquity ?? trueMidEquity ?? markEq);
  const fairEq = Number(fairDriftEquity ?? midEq);
  const execEq = Number(executableLiquidationEquity ?? markEq);
  const isConfirmedFlatCash = openPositionCount === 0 && workingOptionOrderCount === 0;
  const frozenSplit = isFrozenNyseSplit(nyseSplitKey);

  const state =
    dayState && dayState.splitKey === nyseSplitKey && dayState.openEquity > 0
      ? {
          waveIndex: 1,
          phase: 'ACTIVE_WAVE',
          waveBaseReturn: 0,
          wavePeakMarkReturn: 0,
          ratchetedDailyFloorPct: cfg.fairDriftHardStopPct,
          hardStopBreachCount: 0,
          lastHardStopObsKey: null,
          waveCooldownUntilMs: 0,
          profitLocked: false,
          hardStopped: false,
          frozen: false,
          haltReason: null,
          ...dayState,
        }
      : {
          splitKey: nyseSplitKey,
          openEquity: markEq,
          peakEquity: markEq,
          peakFairEquity: fairEq,
          phase: frozenSplit ? 'FROZEN_SPLIT' : 'ACTIVE_WAVE',
          waveIndex: 1,
          waveBaseReturn: 0,
          wavePeakMarkReturn: 0,
          ratchetedDailyFloorPct: cfg.fairDriftHardStopPct,
          hardStopBreachCount: 0,
          lastHardStopObsKey: null,
          waveCooldownUntilMs: 0,
          profitLocked: false,
          hardStopped: false,
          frozen: frozenSplit,
          haltReason: frozenSplit ? `frozen_split_${nyseSplitKey}_cash_preserved` : null,
        };

  if (frozenSplit) {
    state.frozen = true;
    state.phase = 'FROZEN_SPLIT';
    if (!state.haltReason) {
      state.haltReason = `frozen_split_${nyseSplitKey}_cash_preserved`;
    }
  }

  if (markEq > state.peakEquity) state.peakEquity = markEq;
  if (fairEq > (state.peakFairEquity ?? state.openEquity)) state.peakFairEquity = fairEq;

  const dayReturn = (markEq - state.openEquity) / state.openEquity;
  const trueMidDayReturn = (midEq - state.openEquity) / state.openEquity;
  const fairDriftDayReturn = (fairEq - state.openEquity) / state.openEquity;
  const execLiqDayReturn = (execEq - state.openEquity) / state.openEquity;
  const peakReturn = (state.peakEquity - state.openEquity) / state.openEquity;

  // If the persisted split baseline was flagged as unverified/inconsistent, block opens while managing holdings.
  if (state.baselineUnverified) {
    return {
      dayState: state,
      dayReturn,
      trueMidDayReturn,
      fairDriftDayReturn,
      execLiqDayReturn,
      peakReturn,
      phase: state.phase,
      waveIndex: state.waveIndex,
      ratchetedDailyFloorPct: state.ratchetedDailyFloorPct,
      lockedFloor: state.ratchetedDailyFloorPct,
      softPaused: true,
      haltNewEntries: true,
      flattenPositions: false,
      emergencyFlatten: false,
      minEntryEr: cfg.wave2MinEr,
      maxEntrySpreadRatio: MAX_ENTRY_SPREAD_RATIO,
      reason: 'split_baseline_unverified_pause_opens',
    };
  }

  // Frozen split (e.g. 2026-12-31): never clear existing lock/halt latch and never allow new entries.
  if (state.frozen) {
    const shouldFlattenResidual = !isConfirmedFlatCash && Boolean(state.hardStopped || state.profitLocked);
    return {
      dayState: state,
      dayReturn,
      trueMidDayReturn,
      fairDriftDayReturn,
      execLiqDayReturn,
      peakReturn,
      phase: state.phase,
      waveIndex: state.waveIndex,
      ratchetedDailyFloorPct: state.ratchetedDailyFloorPct,
      lockedFloor: state.ratchetedDailyFloorPct,
      softPaused: true,
      haltNewEntries: true,
      flattenPositions: shouldFlattenResidual,
      emergencyFlatten: Boolean(state.hardStopped),
      minEntryEr: cfg.wave2MinEr,
      maxEntrySpreadRatio: MAX_ENTRY_SPREAD_RATIO,
      reason: state.haltReason ?? `frozen_split_${nyseSplitKey}`,
    };
  }

  // 1. Adverse Fair-Drift Hard Stop & Ratcheted Floor Check (applies across all non-hard-stopped phases)
  const effectiveHardFloorPct = Math.max(
    cfg.fairDriftHardStopPct,
    Number(state.ratchetedDailyFloorPct ?? cfg.fairDriftHardStopPct),
  );
  const obsKey = observationKey ?? String(nowMs);

  if (!state.hardStopped && !state.profitLocked) {
    const immediateCatastrophic =
      !valuationIncomplete && fairDriftDayReturn <= cfg.fairDriftEmergencyBypassPct;
    const ratchetedFloorBreached =
      state.waveIndex >= 2 &&
      state.ratchetedDailyFloorPct > cfg.fairDriftHardStopPct &&
      (fairDriftDayReturn <= state.ratchetedDailyFloorPct ||
        execLiqDayReturn <= state.ratchetedDailyFloorPct - 0.0010);

    if (immediateCatastrophic || ratchetedFloorBreached) {
      state.hardStopped = true;
      state.phase = 'HARD_DAILY_LOCK';
      state.haltReason = ratchetedFloorBreached
        ? `ratcheted_split_floor_lock_${(fairDriftDayReturn * 100).toFixed(3)}pct_floor_${(state.ratchetedDailyFloorPct * 100).toFixed(3)}pct`
        : `emergency_fair_drift_hard_stop_${(fairDriftDayReturn * 100).toFixed(3)}pct`;
    } else if (!valuationIncomplete && fairDriftDayReturn <= effectiveHardFloorPct) {
      if (state.lastHardStopObsKey !== obsKey) {
        state.hardStopBreachCount = Number(state.hardStopBreachCount ?? 0) + 1;
        state.lastHardStopObsKey = obsKey;
      }
      if (state.hardStopBreachCount >= (cfg.hardStopConfirmObservations ?? 2)) {
        state.hardStopped = true;
        state.phase = 'HARD_DAILY_LOCK';
        state.haltReason = `confirmed_fair_drift_hard_stop_${(fairDriftDayReturn * 100).toFixed(3)}pct`;
      }
    } else if (!valuationIncomplete && fairDriftDayReturn > effectiveHardFloorPct + 0.0004) {
      state.hardStopBreachCount = 0;
      state.lastHardStopObsKey = obsKey;
    }
  }

  // 2. Multi-Wave Profit-Banking State Machine (WAVE_FLATTENING -> confirmed cash -> WAVE_COOLDOWN -> Wave #2)
  if (!state.hardStopped && !state.profitLocked) {
    if (state.phase === 'ACTIVE_WAVE') {
      if (dayReturn > state.wavePeakMarkReturn) {
        state.wavePeakMarkReturn = dayReturn;
      }
      const wavePeakGain = Math.max(0, state.wavePeakMarkReturn - state.waveBaseReturn);
      const waveTrailGain = computeWaveTrailingFloorGain(wavePeakGain, cfg);
      if (waveTrailGain !== null) {
        const waveFloorReturn = state.waveBaseReturn + waveTrailGain;
        if (dayReturn <= waveFloorReturn) {
          state.phase = 'WAVE_FLATTENING';
          state.haltReason = `wave${state.waveIndex}_profit_banking_at_+${(dayReturn * 100).toFixed(3)}pct`;
        }
      }
    }

    if (state.phase === 'WAVE_FLATTENING' && isConfirmedFlatCash) {
      const realizedCashReturn = dayReturn;
      const newRatchetFloor = realizedCashReturn - cfg.nextWaveRiskAllowancePct;
      state.ratchetedDailyFloorPct = Math.max(state.ratchetedDailyFloorPct, newRatchetFloor);

      const ny = getNewYorkClockParts(nowMs);
      const canRunNextWave =
        state.waveIndex < cfg.maxDailyWaves &&
        ny.minutesOfDay + Math.ceil(cfg.waveCooldownMs / 60_000) <= cfg.wave2LatestStartMinutesEt;

      if (canRunNextWave) {
        state.phase = 'WAVE_COOLDOWN';
        state.waveCooldownUntilMs = nowMs + cfg.waveCooldownMs;
        state.haltReason = `wave${state.waveIndex}_banked_+${(realizedCashReturn * 100).toFixed(3)}pct_floor_+${(state.ratchetedDailyFloorPct * 100).toFixed(3)}pct_cooldown`;
      } else {
        state.phase = 'HARD_DAILY_LOCK';
        state.profitLocked = true;
        state.haltReason = `final_wave${state.waveIndex}_profit_locked_+${(realizedCashReturn * 100).toFixed(3)}pct`;
      }
    }

    if (state.phase === 'WAVE_COOLDOWN' && nowMs >= state.waveCooldownUntilMs && isConfirmedFlatCash) {
      state.waveIndex += 1;
      state.phase = 'ACTIVE_WAVE';
      state.waveBaseReturn = dayReturn;
      state.wavePeakMarkReturn = dayReturn;
      state.haltReason = null;
    }
  }

  const softPauseThreshold = Math.max(
    cfg.fairDriftSoftPausePct,
    state.ratchetedDailyFloorPct + 0.0012,
  );
  const softPaused =
    !state.hardStopped &&
    !state.profitLocked &&
    (valuationIncomplete ||
      fairDriftDayReturn <= softPauseThreshold ||
      state.hardStopBreachCount > 0);

  const flattenPositions = Boolean(
    state.hardStopped || state.profitLocked || state.phase === 'WAVE_FLATTENING',
  );
  const emergencyFlatten = Boolean(state.hardStopped);
  const haltNewEntries = Boolean(
    flattenPositions || state.phase === 'WAVE_COOLDOWN' || softPaused,
  );

  const wavePeakGain = Math.max(0, state.wavePeakMarkReturn - state.waveBaseReturn);
  const armedWaveGain = computeWaveTrailingFloorGain(wavePeakGain, cfg);
  const armedWaveFloor = armedWaveGain !== null ? state.waveBaseReturn + armedWaveGain : null;

  let reason = 'ok';
  if (flattenPositions || state.phase === 'WAVE_COOLDOWN') {
    reason = state.haltReason ?? state.phase.toLowerCase();
  } else if (valuationIncomplete) {
    reason = 'fair_valuation_incomplete_pause_opens';
  } else if (softPaused) {
    reason = `fair_drift_soft_pause_${(fairDriftDayReturn * 100).toFixed(3)}pct`;
  } else if (armedWaveFloor !== null) {
    reason = `wave${state.waveIndex}_armed_floor_+${(armedWaveFloor * 100).toFixed(3)}pct`;
  } else if (state.waveIndex >= 2) {
    reason = `wave${state.waveIndex}_active_ratcheted_floor_+${(state.ratchetedDailyFloorPct * 100).toFixed(3)}pct`;
  }

  return {
    dayState: state,
    dayReturn,
    trueMidDayReturn,
    fairDriftDayReturn,
    execLiqDayReturn,
    peakReturn,
    phase: state.phase,
    waveIndex: state.waveIndex,
    ratchetedDailyFloorPct: state.ratchetedDailyFloorPct,
    lockedFloor: armedWaveFloor ?? Math.max(cfg.fairDriftHardStopPct, state.ratchetedDailyFloorPct),
    softPaused,
    haltNewEntries,
    flattenPositions,
    emergencyFlatten,
    minEntryEr: state.waveIndex >= 2 ? cfg.wave2MinEr : null,
    maxEntrySpreadRatio: state.waveIndex >= 2 ? cfg.wave2MaxSpreadRatio : MAX_ENTRY_SPREAD_RATIO,
    reason,
  };
}

/**
 * Evaluate whether an open long option position should exit (`v5.0`):
 * - Uses pure `mid-to-entry-mid` for option thesis stops (NEVER bid-to-ask hair-triggers!).
 * - Missing quote data never manufactures a stop or crashes on `quote.underlyingPrice`.
 * - Requires 2 distinct fresh quote observations for `-11%` mid stop (immediate emergency on `-16%` credible mid loss).
 * - Requires 2 distinct, consecutive completed 5-minute bar closes beyond BOTH `1.25x entry ATR`
 *   AND `0.25x ATR` on the adverse side of current-session VWAP (cached same-timestamp bars cannot increment!).
 * - Escalates to emergency marketable limit only on hard-stop emergency, `-16%` mid drop, or `>= 15:55 ET` EOD escalation.
 */
export function evaluatePositionExit({
  contract,
  position,
  posMeta = {},
  quote = null,
  regime = null,
  nyseExitOpen = false,
  nyseEodFlatten = false,
  nyseEodEscalation = false,
  forceDayFlatten = false,
  forceDayEmergency = false,
  forceDayReason = '',
  quoteObservationKey = null,
  cfg = RISK_DEFAULTS,
  nowMs = Date.now(),
}) {
  if (!contract || !position || !(position.qty > 0)) {
    return { shouldExit: false, emergency: false, reason: 'no_long_position' };
  }

  if (contract.venue === 'ALPACA_OPRA' && !nyseExitOpen) {
    return { shouldExit: false, emergency: false, reason: 'us_session_closed_defer_exit' };
  }

  const hasValidQuote =
    Boolean(quote) &&
    Number.isFinite(Number(quote.bid)) &&
    Number.isFinite(Number(quote.ask)) &&
    Number(quote.bid) > 0 &&
    Number(quote.ask) >= Number(quote.bid);

  // 1. Mandatory 15:48-15:58 ET scheduled EOD flatten (staged mid-first until 15:55 ET, emergency escalation >= 15:55 ET)
  if (nyseEodFlatten && contract.venue === 'ALPACA_OPRA') {
    if (!hasValidQuote && !(Number(position.markPrice) > 0 && nyseEodEscalation)) {
      return {
        shouldExit: false,
        emergency: false,
        reason: 'eod_awaiting_executable_quote',
        updatedMeta: posMeta,
      };
    }
    return {
      shouldExit: true,
      urgentEod: Boolean(nyseEodEscalation),
      emergency: Boolean(nyseEodEscalation),
      reason: nyseEodEscalation ? 'nyse_eod_1555_residual_escalation' : 'nyse_eod_1548_staged_flatten',
      pnlPct: 0,
      midPnlPct: 0,
      updatedMeta: posMeta,
    };
  }

  // 2. Portfolio split shield flatten (wave profit-banking uses staged exits; hard-stop uses emergency exit)
  if (forceDayFlatten) {
    if (!hasValidQuote && !(Number(position.markPrice) > 0 && forceDayEmergency)) {
      return {
        shouldExit: false,
        emergency: false,
        reason: 'split_shield_awaiting_executable_quote',
        updatedMeta: posMeta,
      };
    }
    return {
      shouldExit: true,
      urgentEod: Boolean(forceDayEmergency),
      emergency: Boolean(forceDayEmergency),
      reason: `nyse_split_shield:${forceDayReason}`,
      pnlPct: 0,
      midPnlPct: 0,
      updatedMeta: posMeta,
    };
  }

  const remHours = hoursToExpiry(contract.expiryMs, nowMs);
  const isUrgentExpiry = remHours < cfg.minExpiryCloseHours;

  const entryFillPrice = Number(
    posMeta.entryFillPrice ?? position.avgEntryPrice ?? posMeta.entryAsk ?? posMeta.entryPrice ?? 0,
  );
  const entryMidAtOpen = Number(
    posMeta.entryMidAtOpen ?? posMeta.entryMid ?? entryFillPrice,
  );
  const openedAtMs = Number(posMeta.openedAtMs ?? nowMs);
  const heldMinutes = Math.max(0, (nowMs - openedAtMs) / 60_000);

  let updatedMeta = {
    ...posMeta,
    entryFillPrice: entryFillPrice > 0 ? entryFillPrice : posMeta.entryFillPrice,
    entryMidAtOpen: entryMidAtOpen > 0 ? entryMidAtOpen : posMeta.entryMidAtOpen,
    openedAtMs,
    adverseMidQuoteCount: Number(posMeta.adverseMidQuoteCount ?? 0),
    lastMidQuoteObsKey: posMeta.lastMidQuoteObsKey ?? null,
    adverseBarCount: Number(posMeta.adverseBarCount ?? 0),
    lastChecked5mBarTs: Number(posMeta.lastChecked5mBarTs ?? 0),
  };

  const optionDir = contract.optionType === 'call' ? 1 : -1;

  // Evaluate 2-distinct-completed-5m-bar underlying VWAP + ATR invalidation whenever a new completed 5m bar arrives
  const completedBarTs = Number(regime?.lastCompleted5mBarTs ?? 0);
  const completedBarClose = Number(regime?.lastCompleted5mClose ?? regime?.spot ?? 0);
  const sessionVwap = Number(regime?.sessionVwap ?? 0);
  const entrySpot = Number(posMeta.entryUnderlyingPx ?? posMeta.entrySpot ?? 0);
  const entryAtr = Math.max(0.0015, Number(posMeta.entryAtr ?? regime?.atr5m ?? regime?.atr15 ?? 0.004));
  const liveAtr5m = Math.max(0.0012, Number(regime?.atr5m ?? entryAtr));

  if (
    regime?.ready &&
    completedBarTs > 0 &&
    completedBarTs > updatedMeta.lastChecked5mBarTs &&
    entrySpot > 0 &&
    completedBarClose > 0 &&
    sessionVwap > 0
  ) {
    const signedMoveFromEntry = ((completedBarClose - entrySpot) / entrySpot) * optionDir;
    const signedMoveFromVwap = ((completedBarClose - sessionVwap) / sessionVwap) * optionDir;
    const breachedEntryAtr = signedMoveFromEntry <= -cfg.underlyingAtrBreakMult * entryAtr;
    const breachedAdverseVwap = signedMoveFromVwap <= -cfg.vwapAdverseAtrMult * liveAtr5m;

    updatedMeta.lastChecked5mBarTs = completedBarTs;
    if (breachedEntryAtr && breachedAdverseVwap) {
      updatedMeta.adverseBarCount += 1;
    } else {
      updatedMeta.adverseBarCount = 0;
    }
  }

  // Without a valid executable quote, never manufacture an option price stop or synthesize a fake bid.
  if (!hasValidQuote) {
    return {
      shouldExit: false,
      emergency: false,
      reason: 'missing_valid_executable_quote',
      updatedMeta,
    };
  }

  const spreadCheck = evaluateSpreadGate({
    bid: quote.bid,
    ask: quote.ask,
    venue: contract.venue,
    isExit: true,
  });
  if (!spreadCheck.ok) {
    return { shouldExit: false, emergency: false, reason: spreadCheck.reason, updatedMeta };
  }

  const bid = spreadCheck.bid;
  const optionMid = spreadCheck.mid;
  const bidToFillMult = entryFillPrice > 0 ? bid / entryFillPrice : 1;
  const midToEntryMidMult = entryMidAtOpen > 0 ? optionMid / entryMidAtOpen : 1;
  const prevPeakBidMult = Number.isFinite(posMeta.peakBidToAskMult) ? posMeta.peakBidToAskMult : bidToFillMult;
  const peakBidToAskMult = Math.max(prevPeakBidMult, bidToFillMult);
  updatedMeta.peakBidToAskMult = peakBidToAskMult;

  // 3. Mandatory pre-expiry auto-close (< 48h to expiry -> zero physical assignment or pin risk!)
  if (isUrgentExpiry) {
    return {
      shouldExit: true,
      urgentEod: false,
      emergency: false,
      reason: `pre_expiry_guard_${remHours.toFixed(1)}h_remaining`,
      pnlPct: bidToFillMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  const isStrongAlignedRunner =
    Boolean(regime?.ready) &&
    regime.direction === optionDir &&
    Number(regime.blendedEr ?? 0) >= cfg.strongRunnerMinEr;

  // 4. Net realizable Take-Profit on executable bid over fill price when trend softens
  if (entryFillPrice > 0 && !isStrongAlignedRunner && bidToFillMult >= cfg.realizableTakeProfitMult) {
    return {
      shouldExit: true,
      urgentEod: false,
      emergency: false,
      reason: `realizable_take_profit_+${((bidToFillMult - 1) * 100).toFixed(2)}pct`,
      pnlPct: bidToFillMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // 5. Net realizable Asymmetric Trailing Profit Lock on executable bid over fill price
  if (entryFillPrice > 0 && peakBidToAskMult >= cfg.realizableTrailActivateMult) {
    const trailGap = isStrongAlignedRunner
      ? cfg.strongRunnerTrailGap
      : cfg.realizableTrailActivateMult - cfg.realizableTrailFloorMult;
    const floorMult = Math.max(cfg.realizableTrailFloorMult, peakBidToAskMult - trailGap);
    if (bidToFillMult <= floorMult) {
      return {
        shouldExit: true,
        urgentEod: false,
        emergency: false,
        reason: `realizable_trail_lock_+${((bidToFillMult - 1) * 100).toFixed(2)}pct_peak_+${((peakBidToAskMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToFillMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }
  }

  // 6. Immediate -16% credible mid-to-entry-mid emergency stop (bypasses 2-bar wait!)
  if (entryMidAtOpen > 0 && !quote.fromCache && midToEntryMidMult <= cfg.immediateCatastrophicMidMult) {
    return {
      shouldExit: true,
      urgentEod: true,
      emergency: true,
      reason: `catastrophic_mid_stop_${((midToEntryMidMult - 1) * 100).toFixed(2)}pct`,
      pnlPct: bidToFillMult - 1,
      midPnlPct: midToEntryMidMult - 1,
      updatedMeta,
    };
  }

  // Track 2-distinct-fresh-quote observations for -11% mid-to-entry-mid thesis stop
  const obsKey = quoteObservationKey ?? String(quote.quoteTsMs ?? quote.fetchedAtMs ?? nowMs);
  if (entryMidAtOpen > 0 && !quote.fromCache) {
    if (midToEntryMidMult <= cfg.midThesisStopMult) {
      if (updatedMeta.lastMidQuoteObsKey !== obsKey) {
        updatedMeta.adverseMidQuoteCount += 1;
        updatedMeta.lastMidQuoteObsKey = obsKey;
      }
    } else if (midToEntryMidMult > cfg.midThesisStopMult + 0.005) {
      updatedMeta.adverseMidQuoteCount = 0;
      updatedMeta.lastMidQuoteObsKey = obsKey;
    }
  }

  if (heldMinutes >= cfg.minHoldMinutesForStop) {
    if (updatedMeta.adverseMidQuoteCount >= (cfg.midStopConfirmQuotes ?? 2)) {
      return {
        shouldExit: true,
        urgentEod: false,
        emergency: false,
        reason: `confirmed_mid_stop_11pct_${((midToEntryMidMult - 1) * 100).toFixed(2)}pct`,
        pnlPct: bidToFillMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }

    if (updatedMeta.adverseBarCount >= (cfg.underlyingStopConfirmBars ?? 2)) {
      const currentSpot = Number(quote?.underlyingPrice ?? regime?.spot ?? completedBarClose ?? 0);
      const signedMove =
        entrySpot > 0 && currentSpot > 0 ? ((currentSpot - entrySpot) / entrySpot) * optionDir : 0;
      return {
        shouldExit: true,
        urgentEod: false,
        emergency: false,
        reason: `confirmed_2bar_vwap_atr_invalidation_${(signedMove * 100).toFixed(2)}pct`,
        pnlPct: bidToFillMult - 1,
        midPnlPct: midToEntryMidMult - 1,
        updatedMeta,
      };
    }
  }

  return {
    shouldExit: false,
    emergency: false,
    reason: 'hold',
    pnlPct: bidToFillMult - 1,
    midPnlPct: midToEntryMidMult - 1,
    updatedMeta,
  };
}

/**
 * Reprice a single option exposure under a common-factor underlying move (`±2x 5m ATR`),
 * `2 vol pt` IV drop, `30m` decay, and stressed bid-side exit execution + dated sell fees.
 */
export function estimateSingleExposureStressLossUsd(
  item,
  {
    underlyingShockSign = -1,
    atrShockMult = 2.0,
    ivDropPts = 0.02,
    decayMinutes = 30,
    nowMs = Date.now(),
  } = {},
) {
  const qty = Number(item?.qty ?? 0);
  const contract = item?.contract;
  if (!(qty > 0) || !contract) return 0;

  const mult = Number(contract.multiplier ?? 100);
  const spot = Number(item.spot ?? contract.strike ?? 0);
  const atr5m = Math.max(0.0015, Number(item.atr5m ?? 0.0035));
  const iv = Math.max(0.06, Number(item.iv ?? 0.24));
  const spreadRatio = Math.max(0.004, Number(item.spreadRatio ?? 0.01));
  const currentBasisPerUnit = Number(item.basisPerUnit ?? item.mid ?? 0);
  const entryFeeUsd = Math.max(0, Number(item.entryFeeUsd ?? 0));

  if (!(spot > 0) || !(currentBasisPerUnit > 0)) {
    return qty * mult * Math.max(0.1, currentBasisPerUnit) * 0.18 + entryFeeUsd;
  }

  const dte = Math.max(1 / 24, dteDays(contract.expiryMs, nowMs) - decayMinutes / (60 * 24));
  const dteYears = Math.max(1e-5, dte / 365);
  const shockedSpot = Math.max(0.01, spot * (1 + underlyingShockSign * atrShockMult * atr5m));
  const shockedIv = Math.max(0.04, iv - ivDropPts);
  const rate = contract.venue === 'DERIBIT' ? 0.0 : 0.042;
  const dividendYield = contract.venue === 'ALPACA_OPRA' ? dividendYieldForUnderlying(contract.underlying) : 0.0;

  const stressedBsm = blackScholesGreeks({
    spot: shockedSpot,
    strike: contract.strike,
    dteYears,
    iv: shockedIv,
    rate,
    dividendYield,
    optionType: contract.optionType,
  });

  const stressedSpreadRatio = Math.min(0.09, Math.max(0.010, spreadRatio * 1.4));
  const stressedBid = Math.max(0.01, stressedBsm.price * (1 - 0.5 * stressedSpreadRatio));
  const stressedAsk = stressedBsm.price * (1 + 0.5 * stressedSpreadRatio);
  const sellFeeUsd = estimateOptionFeeUsd({
    venue: contract.venue,
    spot: shockedSpot,
    optionPrice: stressedBid,
    qty,
    side: 'sell',
    asOfMs: nowMs,
    bid: stressedBid,
    ask: stressedAsk,
    includeSurcharge: true,
  });

  const currentBasisUsd = qty * mult * currentBasisPerUnit + entryFeeUsd;
  const stressedLiquidationUsd = qty * mult * stressedBid - sellFeeUsd;
  return Math.max(0, currentBasisUsd - stressedLiquidationUsd);
}

/**
 * Compute worst-case correlated common-factor stress loss across existing + proposed exposures
 * (counting same-direction index ETF and mega-cap single-stock exposure together under market-up and market-down shocks).
 */
export function computeCommonFactorPortfolioStressUsd(exposures = [], opts = {}) {
  if (!Array.isArray(exposures) || exposures.length === 0) return 0;
  let lossMarketDown = 0;
  let lossMarketUp = 0;
  for (const exp of exposures) {
    lossMarketDown += estimateSingleExposureStressLossUsd(exp, { ...opts, underlyingShockSign: -1 });
    lossMarketUp += estimateSingleExposureStressLossUsd(exp, { ...opts, underlyingShockSign: 1 });
  }
  return Math.max(lossMarketDown, lossMarketUp);
}

/**
 * Conservative v5.0 MPPM(gamma=10) position sizer with actual submitted limit + fee outlay
 * and common-factor correlated stress gating:
 * - Cash-only (`availableCashUsd`), <= 2 concurrent longs, <= 5% equity per position, <= 10% gross (12% if validated).
 * - Caps incremental trade stress <= 0.25% of split-opening equity AND keeps projected stressed split close
 *   strictly above `max(-0.90%, ratchetedDailyFloorPct)`.
 */
export function sizeOptionEntry({
  candidate,
  equity,
  availableCashUsd = null,
  splitOpenEquity = null,
  fairDriftDayReturn = 0,
  ratchetedDailyFloorPct = null,
  currentDeployedUsd = 0,
  openPositionCount = 0,
  existingStressExposures = [],
  heldUnderlyings = new Set(),
  heldBuckets = new Set(),
  enableDeribit = false,
  nowMs = Date.now(),
  cfg = RISK_DEFAULTS,
}) {
  const { contract, quote } = candidate ?? {};
  const limitPrice = Number(candidate?.entryLimitPrice ?? quote?.mid ?? quote?.ask ?? 0);
  if (!(equity > 0) || !(limitPrice > 0) || !contract || !quote) {
    return { ok: false, reason: 'invalid_equity_or_limit_price' };
  }

  if (contract.venue === 'DERIBIT' && !enableDeribit) {
    return { ok: false, reason: 'deribit_disabled_pure_intraday_opra_v5' };
  }

  if (openPositionCount >= cfg.maxConcurrentPositions) {
    return { ok: false, reason: 'max_concurrent_positions_reached' };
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

  const candEr = Math.max(Number(candidate.underlyingEr ?? 0), Number(candidate.fastEr ?? 0) * 0.9);
  const grossCapFrac =
    cfg.allowHighConviction12Pct && candEr >= 0.45
      ? cfg.highConvictionMaxTotalPremiumFrac
      : cfg.maxTotalPremiumFrac;

  const maxTotalUsd = equity * grossCapFrac;
  const maxPositionUsd = equity * cfg.maxPerContractFrac;
  const cashBudgetUsd = Number.isFinite(Number(availableCashUsd)) && Number(availableCashUsd) >= 0
    ? Number(availableCashUsd)
    : equity - currentDeployedUsd;
  const remainingPortfolioUsd = Math.max(0, Math.min(maxTotalUsd - currentDeployedUsd, cashBudgetUsd));

  const unitLimitUsd = limitPrice * contract.multiplier;
  if (!(unitLimitUsd > 0)) {
    return { ok: false, reason: 'zero_unit_limit_cost' };
  }

  const minFeeUsd = estimateOptionFeeUsd({
    venue: contract.venue,
    spot: candidate.spot,
    optionPrice: limitPrice,
    qty: contract.minQty,
    side: 'buy',
    asOfMs: nowMs,
  });
  const minAllInUsd = contract.minQty * unitLimitUsd + minFeeUsd;
  if (minAllInUsd > Math.min(maxPositionUsd, remainingPortfolioUsd) + 1e-6) {
    return {
      ok: false,
      reason: `insufficient_budget_for_min_qty(need=$${minAllInUsd.toFixed(2)},rem=$${remainingPortfolioUsd.toFixed(2)},cap=$${maxPositionUsd.toFixed(2)})`,
    };
  }

  const isHighErLeader = candEr >= (cfg.highConvictionErThreshold ?? 0.36);
  const baseFrac = cfg.baseConvictionPerPosFrac ?? 0.038;
  const maxFrac = cfg.maxPerContractFrac ?? 0.050;
  const convictionWeight = isHighErLeader
    ? Math.min(1, 0.55 + 0.45 * Math.min(1, Number(candidate.totalScore ?? 0.8)))
    : Math.min(0.60, 0.45 * Math.min(1, Number(candidate.totalScore ?? 0.6)));
  const targetPosFrac = baseFrac + (maxFrac - baseFrac) * convictionWeight;

  const desiredUsd = Math.max(minAllInUsd, Math.min(maxPositionUsd, remainingPortfolioUsd, equity * targetPosFrac));
  let maxRawQty = desiredUsd / unitLimitUsd;
  if (quote.depthVerified && Number(quote.displayedSize) > 0) {
    maxRawQty = Math.min(maxRawQty, Number(quote.displayedSize));
  }
  if (contract.venue === 'ALPACA_OPRA') {
    maxRawQty = Math.min(maxRawQty, 20);
  }

  const snappedMaxText = snapQtyToIncrement(
    maxRawQty,
    contract.minQty,
    contract.qtyIncrement,
    contract.qtyDecimals,
  );
  if (!snappedMaxText) {
    return { ok: false, reason: 'qty_snap_below_min' };
  }

  const openEq = Number(splitOpenEquity) > 0 ? Number(splitOpenEquity) : equity;
  const maxIncrementalStressUsd = openEq * (cfg.maxIncrementalStressFrac ?? 0.0025);
  const minStressedSplitReturn = Math.max(
    cfg.minProjectedStressedSplitReturnPct ?? -0.0090,
    Number.isFinite(ratchetedDailyFloorPct) ? ratchetedDailyFloorPct : -Infinity,
  );
  const baselineStressUsd = computeCommonFactorPortfolioStressUsd(existingStressExposures, { nowMs });

  const step = Number(contract.qtyIncrement);
  const maxSteps = Math.round(Number(snappedMaxText) / step);
  const minSteps = Math.max(1, Math.round(Number(contract.minQty) / step));

  let lastRejectReason = 'common_factor_stress_budget_exceeded';
  for (let s = maxSteps; s >= minSteps; s--) {
    const probeQty = Number((s * step).toFixed(contract.qtyDecimals ?? 0));
    const entryFeeUsd = estimateOptionFeeUsd({
      venue: contract.venue,
      spot: candidate.spot,
      optionPrice: limitPrice,
      qty: probeQty,
      side: 'buy',
      asOfMs: nowMs,
    });
    const allInOutlayUsd = probeQty * unitLimitUsd + entryFeeUsd;
    if (
      allInOutlayUsd > maxPositionUsd + 1e-6 ||
      allInOutlayUsd > remainingPortfolioUsd + 1e-6 ||
      currentDeployedUsd + allInOutlayUsd > maxTotalUsd + 1e-6
    ) {
      lastRejectReason = 'exceeds_hard_premium_or_cash_cap';
      continue;
    }

    const candidateExposure = {
      contract,
      qty: probeQty,
      spot: candidate.spot ?? quote.underlyingPrice ?? contract.strike,
      atr5m: candidate.atr5m ?? 0.0035,
      iv: candidate.iv ?? 0.24,
      spreadRatio: quote.spreadRatio ?? 0.008,
      basisPerUnit: limitPrice,
      entryFeeUsd,
    };
    const combinedStressUsd = computeCommonFactorPortfolioStressUsd(
      [...existingStressExposures, candidateExposure],
      { nowMs },
    );
    const incrementalStressUsd = Math.max(0, combinedStressUsd - baselineStressUsd);
    const projectedStressedSplitReturn = fairDriftDayReturn - combinedStressUsd / openEq;

    if (incrementalStressUsd > maxIncrementalStressUsd + 1e-6) {
      lastRejectReason = `incremental_stress_$${incrementalStressUsd.toFixed(2)}_gt_$${maxIncrementalStressUsd.toFixed(2)}`;
      continue;
    }
    if (projectedStressedSplitReturn <= minStressedSplitReturn) {
      lastRejectReason = `projected_stressed_split_${(projectedStressedSplitReturn * 100).toFixed(3)}pct_le_floor_${(minStressedSplitReturn * 100).toFixed(3)}pct`;
      continue;
    }

    const qtyText = snapQtyToIncrement(probeQty, contract.minQty, contract.qtyIncrement, contract.qtyDecimals);
    return {
      ok: true,
      bucketKey,
      qtyText,
      qtyNum: Number(qtyText),
      entryLimitPrice: limitPrice,
      entryFeeUsd: Number(entryFeeUsd.toFixed(2)),
      estimatedPremiumUsd: Number(allInOutlayUsd.toFixed(2)),
      incrementalStressUsd: Number(incrementalStressUsd.toFixed(2)),
      projectedStressedSplitReturn: Number(projectedStressedSplitReturn.toFixed(6)),
      remainingAfterUsd: Number((maxTotalUsd - (currentDeployedUsd + allInOutlayUsd)).toFixed(2)),
    };
  }

  return { ok: false, reason: lastRejectReason };
}

/**
 * Aggregate portfolio-level dollar Greeks across active long option positions,
 * publishing Greek coverage and age so missing Greeks are never mistaken for zero exposure.
 */
export function computePortfolioGreeksSummary(entries = [], { maxStaleAgeMs = 240_000 } = {}) {
  let netDollarDelta = 0;
  let totalDollarVega = 0;
  let dailyThetaUsd = 0;
  let totalPositions = 0;
  let coveredPositions = 0;
  let maxGreekAgeMs = 0;

  for (const item of entries) {
    const qty = Number(item.qty ?? 0);
    const mult = Number(item.multiplier ?? 1);
    const spot = Number(item.spot ?? 0);
    if (!(qty > 0) || !(mult > 0)) continue;
    totalPositions += 1;

    const ageMs = Number(item.greekAgeMs ?? 0);
    const isKnown =
      Boolean(item.greeks) &&
      Number.isFinite(Number(item.greeks.delta)) &&
      !item.stale &&
      ageMs <= maxStaleAgeMs;
    if (!isKnown) continue;

    coveredPositions += 1;
    if (ageMs > maxGreekAgeMs) maxGreekAgeMs = ageMs;

    const delta = Number(item.greeks.delta);
    const vega = Number(item.greeks.vega ?? 0);
    const thetaPerDay = Number(item.greeks.thetaPerDay ?? 0);

    netDollarDelta += qty * mult * delta * spot;
    totalDollarVega += qty * mult * Math.abs(vega);
    dailyThetaUsd += qty * mult * thetaPerDay;
  }

  const coverageRatio = totalPositions > 0 ? coveredPositions / totalPositions : 1;
  return {
    netDollarDelta: Number(netDollarDelta.toFixed(2)),
    totalDollarVega: Number(totalDollarVega.toFixed(2)),
    dailyThetaUsd: Number(dailyThetaUsd.toFixed(2)),
    dailyThetaBleedUsd: Number(Math.max(0, -dailyThetaUsd).toFixed(2)),
    totalPositions,
    coveredPositions,
    unknownPositions: totalPositions - coveredPositions,
    coverageRatio: Number(coverageRatio.toFixed(4)),
    maxGreekAgeMs: coveredPositions > 0 ? Math.round(maxGreekAgeMs) : null,
    hasUnknownGreeks: coveredPositions < totalPositions,
  };
}

/**
 * Numerically stable annualized MPPM(gamma) supporting per-split benchmark rates and explicit floor.
 */
export function computeAnnualizedMppm(
  dailyReturns,
  { gamma = 10, periodsPerYear = 252, rfDaily = 0, rfBySplit = null, minFloor = -100 } = {},
) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  const oneMinusGamma = 1 - gamma;
  const logs = [];

  for (let i = 0; i < dailyReturns.length; i++) {
    const r = Number(dailyReturns[i]);
    const rf = Array.isArray(rfBySplit) && i < rfBySplit.length ? Number(rfBySplit[i]) : Number(rfDaily);
    if (!Number.isFinite(r) || !Number.isFinite(rf) || 1 + r <= 0 || 1 + rf <= 0) {
      return minFloor;
    }
    const logRatio = Math.log((1 + r) / (1 + rf));
    logs.push(oneMinusGamma * logRatio);
  }

  const maxLog = Math.max(...logs);
  let sumScaled = 0;
  for (const lg of logs) {
    sumScaled += Math.exp(lg - maxLog);
  }
  const logMeanG = maxLog + Math.log(sumScaled / logs.length);
  const raw = (periodsPerYear / oneMinusGamma) * logMeanG;
  return Number.isFinite(raw) ? Math.max(minFloor, raw) : minFloor;
}

/**
 * Offline diagnostic helper: solve exact final-split return required to reach `targetMppm` given prior split returns.
 * Returns `null` when `D <= 0` (unreachable by any finite final-split gain). Never used as a live position-sizing input.
 */
export function computeRequiredFinalSplitReturnForMppm(
  priorSplitReturns = [],
  {
    totalSplits = 5,
    targetMppm = 4.0,
    gamma = 10,
    periodsPerYear = 252,
    rfPrior = 0,
    rfFinal = 0,
  } = {},
) {
  const oneMinusGamma = 1 - gamma;
  let priorSum = 0;
  for (let i = 0; i < priorSplitReturns.length; i++) {
    const r = Number(priorSplitReturns[i]);
    const rf = Array.isArray(rfPrior) ? Number(rfPrior[i] ?? 0) : Number(rfPrior);
    if (!(1 + r > 0) || !(1 + rf > 0)) return null;
    priorSum += ((1 + r) / (1 + rf)) ** oneMinusGamma;
  }
  const targetSum = totalSplits * Math.exp((targetMppm * oneMinusGamma) / periodsPerYear);
  const rem = targetSum - priorSum;
  if (!(rem > 0)) return null;
  return (1 + Number(rfFinal)) * rem ** (1 / oneMinusGamma) - 1;
}

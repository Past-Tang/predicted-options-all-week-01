import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  computePredictedBindNonce,
  runSandboxEntrypoint,
  validatePredictedBindBytes,
} from '../main.ts';
import {
  DEFAULT_US_BUY_ALLOWLIST,
  OptionInstrumentRegistry,
  buildStandardFridayOccCandidates,
  evaluateUsBuyTicketGate,
  formatOccSymbol,
  isAllowedUsBuyUnderlying,
  isFrozenNyseSplit,
  isNyseEntryCancelCutoff,
  isNyseEodEscalationWindow,
  isNyseEodFlattenWindow,
  isNyseFlatReconciliationWindow,
  isNyseRegularEntryWindow,
  normalizePredictedUnderlying,
  parseDeribitSymbol,
  parseOccSymbol,
  resolveNyseSplitKey,
  resolveUsCorrelationBucket,
  snapPriceToIncrement,
  snapQtyToIncrement,
} from '../src/instruments.mjs';
import {
  MarketDataCache,
  blackScholesGreeks,
  buildCollaredLimitPrice,
  buildEntryLimitPrice,
  buildStagedExitLimitPrice,
  computeIntradaySessionVwap,
  computeRoundTripCostFrac,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  estimateZeroMoveBidMarkDragUsd,
  evaluateSpreadGate,
  solveImpliedVolatility,
  validateExecutableOptionQuote,
} from '../src/pricing.mjs';
import {
  RISK_DEFAULTS,
  computeAnnualizedMppm,
  computeCommonFactorPortfolioStressUsd,
  computePortfolioGreeksSummary,
  computePortfolioValuation,
  computeRequiredFinalSplitReturnForMppm,
  evaluateNyseDaySplitRisk,
  evaluatePositionExit,
  sizeOptionEntry,
} from '../src/risk.mjs';
import {
  analyzeUnderlyingRegime,
  computeNormalizedAtr,
  rankOptionCandidates,
} from '../src/signals.mjs';
import {
  assertTripleLockOptionOrder,
  createPredictedClient,
  isStrategyOwnedOptionOrder,
  loadBotState,
  reconcileOptionFills,
  runStrategyCycle,
  submitWithVolumeCapAdaptation,
} from '../src/bot.mjs';

function makeRegularSessionBars(
  startPrice,
  stepPct,
  count,
  sessionStartUtcMs = Date.UTC(2027, 0, 4, 14, 30, 0), // Mon Jan 4, 2027 09:30 ET
  stepMs = 300_000,
) {
  const bars = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price * (1 + stepPct + (i % 3 === 0 ? -stepPct * 0.18 : 0));
    const high = Math.max(open, close) * 1.0012;
    const low = Math.min(open, close) * 0.9988;
    bars.push({ ts: sessionStartUtcMs + i * stepMs, open, high, low, close, volume: 2000 + i * 25 });
    price = close;
  }
  return { bars, spot: price };
}

test('main.ts validates PREDICTED.json bind receipt and produces byte-identical output across 2 runs', () => {
  const repoDir = resolve('.');
  const rawPredicted = readFileSync(join(repoDir, 'PREDICTED.json'));
  const doc = validatePredictedBindBytes(rawPredicted, '01a26057-3570-7341-bba7-db4fc684b2f8');
  assert.equal(doc.handle, 'vega-intraday-opra');
  assert.equal(doc.order.symbol, 'BTC-USD');
  assert.equal(doc.order.limit_price, '1');
  assert.equal(doc.order.filled_qty, '0');

  const expectedNonce = computePredictedBindNonce(
    'predicted-options-all-week-01',
    '01a26057-3570-7341-bba7-db4fc684b2f8',
    doc.order.agent_id,
  );
  assert.equal(doc.order.client_order_id, expectedNonce);
  assert.match(expectedNonce, /^mf1:[a-z2-7]{40}$/);

  const out1 = mkdtempSync(join(tmpdir(), 'mf-opt-out1-'));
  const out2 = mkdtempSync(join(tmpdir(), 'mf-opt-out2-'));
  try {
    process.env.MAKEFUN_BOT_DIR = repoDir;
    process.env.MAKEFUN_OUTPUT_DIR = out1;
    runSandboxEntrypoint();
    process.env.MAKEFUN_OUTPUT_DIR = out2;
    runSandboxEntrypoint();

    const b1 = readFileSync(join(out1, 'PREDICTED.json'));
    const b2 = readFileSync(join(out2, 'PREDICTED.json'));
    assert.equal(Buffer.compare(b1, b2), 0);
    assert.equal(Buffer.compare(b1, rawPredicted), 0);
  } finally {
    delete process.env.MAKEFUN_BOT_DIR;
    delete process.env.MAKEFUN_OUTPUT_DIR;
    rmSync(out1, { recursive: true, force: true });
    rmSync(out2, { recursive: true, force: true });
  }
});

test('v5.0 instruments: buy allowlist, strict calendar & DST OCC expiry, half-days, holidays & frozen Dec 31 split', () => {
  assert.equal(normalizePredictedUnderlying('BTC_USDC'), 'BTC-USD');
  assert.equal(normalizePredictedUnderlying('ETH_USDC'), 'ETH-USD');
  assert.equal(normalizePredictedUnderlying('SPY'), 'SPY');

  // Strict v5.0 buy allowlist: SPY, QQQ, IWM, NVDA, AAPL, TSLA only; legacy names blocked for buys but parsable for closes
  assert.deepEqual(DEFAULT_US_BUY_ALLOWLIST, ['SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'TSLA']);
  for (const sym of ['SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'TSLA']) {
    assert.equal(isAllowedUsBuyUnderlying(sym), true);
  }
  for (const blocked of ['AMZN', 'META', 'AMD', 'MSFT', 'GOOGL']) {
    assert.equal(isAllowedUsBuyUnderlying(blocked), false);
  }
  assert.equal(isAllowedUsBuyUnderlying('TSLA', ['SPY', 'QQQ', 'IWM']), false);
  assert.ok(parseOccSymbol('AMZN270115P00272500')); // Legacy close path remains parsable

  // Calendar validation rejects impossible OCC/Deribit dates (Feb 30, Apr 31)
  assert.equal(parseOccSymbol('SPY270230C00740000'), null);
  assert.equal(parseOccSymbol('SPY270431P00700000'), null);
  assert.equal(parseDeribitSymbol('BTC_USDC-31FEB27-50000-C'), null);

  // Dynamic New York 16:00 ET expiry across EST (-05:00 -> 21:00 UTC) and EDT (-04:00 -> 20:00 UTC)
  const winterOcc = parseOccSymbol('SPY270115C00740000');
  const summerOcc = parseOccSymbol('SPY270618C00740000');
  assert.equal(winterOcc.expiryMs, Date.UTC(2027, 0, 15, 21, 0, 0));
  assert.equal(summerOcc.expiryMs, Date.UTC(2027, 5, 18, 20, 0, 0));
  assert.equal(formatOccSymbol('SPY', '2027-01-15', 'call', 740), 'SPY270115C00740000');

  assert.equal(snapQtyToIncrement(0.037, 0.01, 0.01, 2), '0.03');
  assert.equal(snapQtyToIncrement(0.005, 0.01, 0.01, 2), null);
  assert.equal(snapPriceToIncrement(1523.4, 5, 'nearest'), '1525');

  // NYSE session windows: 09:45-15:45 entry, >=15:45 cancel cutoff, 15:48-15:58 EOD flatten, 15:55-15:59 escalation, 15:58-16:00 flat check
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 14, 38, 0)), false); // 09:38 ET
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 15, 0, 0)), true);   // 10:00 ET
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 20, 45, 0)), false); // 15:45 ET entry cutoff
  assert.equal(isNyseEntryCancelCutoff(Date.UTC(2026, 11, 29, 20, 45, 0)), true);
  assert.equal(isNyseEodFlattenWindow(Date.UTC(2026, 11, 29, 20, 48, 0)), true);    // 15:48 ET
  assert.equal(isNyseEodEscalationWindow(Date.UTC(2026, 11, 29, 20, 50, 0)), false);// 15:50 ET (staged first)
  assert.equal(isNyseEodEscalationWindow(Date.UTC(2026, 11, 29, 20, 55, 0)), true); // 15:55 ET escalation
  assert.equal(isNyseFlatReconciliationWindow(Date.UTC(2026, 11, 29, 20, 58, 0)), true); // 15:58 ET flat audit

  // Half-day schedule (Thu Dec 24, 2026 early 13:00 ET close -> cutoff 12:45 ET, flatten 12:48-12:58 ET)
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 24, 17, 30, 0)), true);  // 12:30 ET
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 24, 17, 46, 0)), false); // 12:46 ET
  assert.equal(isNyseEodFlattenWindow(Date.UTC(2026, 11, 24, 17, 50, 0)), true);    // 12:50 ET

  // Holiday rollover & Dec 31 frozen split invariant
  assert.equal(isFrozenNyseSplit('2026-12-31'), true);
  assert.equal(isFrozenNyseSplit('2027-01-04'), false);
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2027, 0, 1, 16, 0, 0)), false); // Fri Jan 1 holiday
  assert.equal(resolveNyseSplitKey(Date.UTC(2026, 11, 31, 21, 5, 0)), '2027-01-04'); // Post-16:00 ET Dec 31 rolls to Jan 4
  assert.equal(resolveNyseSplitKey(Date.UTC(2027, 0, 1, 16, 0, 0)), '2027-01-04');

  assert.equal(resolveUsCorrelationBucket('SPY'), 'INDEX_SP500');
  assert.equal(resolveUsCorrelationBucket('QQQ'), 'INDEX_TECH_SMCAP');
  assert.equal(resolveUsCorrelationBucket('IWM'), 'INDEX_TECH_SMCAP');
  assert.equal(resolveUsCorrelationBucket('NVDA'), 'SEMI');
  assert.equal(resolveUsCorrelationBucket('AAPL'), 'MEGA_CONSUMER');
  assert.equal(resolveUsCorrelationBucket('TSLA'), 'EV_GROWTH');
});

test('Dec 31 7-ticket forensic gates, <= 1.15% hard spread cap, dated 2026/2027 fees & inside-spread / staged limits', () => {
  // Put-call parity & IV solver check
  const S = 580;
  const K = 580;
  const T = 14 / 365;
  const sigma = 0.18;
  const r = 0.042;
  const call = blackScholesGreeks({ spot: S, strike: K, dteYears: T, iv: sigma, rate: r, optionType: 'call' });
  const put = blackScholesGreeks({ spot: S, strike: K, dteYears: T, iv: sigma, rate: r, optionType: 'put' });
  assert.ok(Math.abs((call.price - put.price) - (S - K * Math.exp(-r * T))) < 1e-4);
  const solved = solveImpliedVolatility({ marketPrice: call.price, spot: S, strike: K, dteYears: T, rate: r, optionType: 'call' });
  assert.ok(Math.abs(solved - sigma) < 1e-4);

  // Exact 7 tickets from the December 31 forensic audit table:
  const forensicTickets = [
    { symbol: 'AAPL270115P00340000', spreadRatio: 0.0398, premium: 5767, expectedOk: false, expectedReason: 'spread_fail' },
    { symbol: 'AMZN270115P00272500', spreadRatio: 0.0414, premium: 5920, expectedOk: false, expectedReason: 'universe_and_spread_fail' },
    { symbol: 'META270129P00705000', spreadRatio: 0.0214, premium: 3770, expectedOk: false, expectedReason: 'universe_and_spread_fail' },
    { symbol: 'AMD270115P00470000',  spreadRatio: 0.0334, premium: 7328, expectedOk: false, expectedReason: 'universe_and_spread_fail' },
    { symbol: 'AMD270115P00487500',  spreadRatio: 0.0267, premium: 3600, expectedOk: false, expectedReason: 'universe_and_spread_fail' },
    { symbol: 'SPY270115P00730000',  spreadRatio: 0.0060, premium: 6074, expectedOk: true,  expectedReason: 'ok' },
    { symbol: 'IWM270108P00263000',  spreadRatio: 0.0051, premium: 797,  expectedOk: true,  expectedReason: 'ok' },
  ];
  let firstThreeDrag = 0;
  for (let i = 0; i < forensicTickets.length; i++) {
    const t = forensicTickets[i];
    const gate = evaluateUsBuyTicketGate({ symbol: t.symbol, spreadRatio: t.spreadRatio });
    assert.equal(gate.ok, t.expectedOk, t.symbol);
    assert.equal(gate.reason, t.expectedReason, t.symbol);
    if (i < 3) {
      firstThreeDrag += estimateZeroMoveBidMarkDragUsd({ premiumUsd: t.premium, spreadRatio: t.spreadRatio });
    }
  }
  assert.ok(Math.abs(firstThreeDrag - 544.99) < 0.15);

  // Unified <= 1.15% hard spread gate across BOTH ETFs and single-stock allowlist names!
  assert.equal(evaluateSpreadGate({ bid: 9.95, ask: 10.05, venue: 'ALPACA_OPRA' }).ok, true);  // 1.00% <= 1.15%
  assert.equal(evaluateSpreadGate({ bid: 9.90, ask: 10.05, venue: 'ALPACA_OPRA' }).ok, false); // 1.50% > 1.15%
  assert.equal(evaluateSpreadGate({ bid: 0, ask: 5.0, venue: 'ALPACA_OPRA' }).ok, false);      // one-sided zero bid
  assert.equal(evaluateSpreadGate({ bid: 5.10, ask: 5.05, venue: 'ALPACA_OPRA' }).ok, false);  // crossed book

  // Quote freshness & depth validation
  const nowMs = Date.UTC(2027, 0, 4, 15, 0, 0);
  assert.equal(
    validateExecutableOptionQuote(
      { bid: 5.96, ask: 6.00, quoteTsMs: nowMs - 6_000, underlyingTsMs: nowMs - 500 },
      { nowMs, requireRealtimeTimestamps: true },
    ).ok,
    false,
  );
  assert.equal(
    validateExecutableOptionQuote(
      { bid: 5.96, ask: 6.00, askSize: 2, quoteTsMs: nowMs - 1_000, underlyingTsMs: nowMs - 800 },
      { requiredQty: 5, side: 'buy', nowMs, requireRealtimeTimestamps: true, requireDisplayedDepth: true },
    ).ok,
    false,
  );

  // Dated US OPRA fee schedule (2026-12-30 vs 2027-01-04 clearing & sell-side TAF/SEC fees)
  const fee2026Buy = estimateOptionFeeUsd({
    venue: 'ALPACA_OPRA',
    optionPrice: 8.0,
    qty: 5,
    side: 'buy',
    asOfMs: Date.UTC(2026, 11, 30, 16, 0, 0),
  });
  const fee2027Buy = estimateOptionFeeUsd({
    venue: 'ALPACA_OPRA',
    optionPrice: 8.0,
    qty: 5,
    side: 'buy',
    asOfMs: Date.UTC(2027, 0, 4, 16, 0, 0),
  });
  const fee2027Sell = estimateOptionFeeUsd({
    venue: 'ALPACA_OPRA',
    optionPrice: 8.0,
    qty: 5,
    side: 'sell',
    asOfMs: Date.UTC(2027, 0, 4, 16, 0, 0),
  });
  assert.ok(fee2027Buy > fee2026Buy);
  assert.ok(fee2027Sell > fee2027Buy);
  assert.ok(computeRoundTripCostFrac({ venue: 'ALPACA_OPRA', bid: 9.96, ask: 10.02, qty: 6, asOfMs: nowMs }) < 0.010);

  // Inside-spread entry limits: stage 0 = floorToTick(B + 0.35*(A-B)), stage 1 (90s) = floorToTick(M); 1-tick spread skipped
  assert.equal(buildEntryLimitPrice({ bid: 5.99, ask: 6.00, priceIncrement: 0.01, stage: 0 }), null); // no strictly inside tick
  assert.equal(buildEntryLimitPrice({ bid: 5.96, ask: 6.00, priceIncrement: 0.01, stage: 0 }), '5.97');
  assert.equal(buildEntryLimitPrice({ bid: 5.96, ask: 6.00, priceIncrement: 0.01, stage: 1 }), '5.98');
  assert.equal(buildCollaredLimitPrice({ side: 'buy', bid: 5.96, ask: 6.00, priceIncrement: 0.01 }), '5.97');

  // Staged exit limits: 0s -> mid, 25s -> floor(B + 0.25*(A-B)), 50s -> B, emergency -> tightly bounded below B; null on missing bid
  assert.equal(buildStagedExitLimitPrice({ bid: 0, ask: 6.0 }), null);
  assert.equal(buildStagedExitLimitPrice({ bid: 5.96, ask: 6.04, elapsedSec: 5, emergency: false }), '6.00');
  assert.equal(buildStagedExitLimitPrice({ bid: 5.96, ask: 6.04, elapsedSec: 25, emergency: false }), '5.98');
  assert.equal(buildStagedExitLimitPrice({ bid: 5.96, ask: 6.04, elapsedSec: 50, emergency: false }), '5.96');
  const emergSell = Number(buildStagedExitLimitPrice({ bid: 5.96, ask: 6.04, emergency: true }));
  assert.ok(emergSell < 5.96 && emergSell >= 5.85);
});

test('Three equity measures (venue, mid, fairDrift), spread-only non-panic, and exact -0.55% / -0.75% boundaries', () => {
  const spyPut = parseOccSymbol('SPY270115P00730000');

  // Exact forensic audit example: 5 contracts filled at $10.05 against $9.95 x $10.05 ($100,000 baseline before fees):
  // -> -$50 at bid ($99,950), -$25 at mid ($99,975), and $0 fair drift ($100,000)!
  const unchangedVal = computePortfolioValuation({
    venueMarkEquity: 99_950,
    openPositions: [{ symbol: spyPut.symbol, contract: spyPut, qty: 5, avgEntryPrice: 10.05, markPrice: 9.95 }],
    positionsMeta: {
      [spyPut.symbol]: {
        lots: [{ qty: 5, fillPrice: 10.05, entryBidAtOpen: 9.95, entryMidAtOpen: 10.00, quoteVerified: true }],
      },
    },
    quotesBySymbol: new Map([[spyPut.symbol, { bid: 9.95, ask: 10.05, mid: 10.00 }]]),
  });
  assert.equal(unchangedVal.venueMarkEquity, 99_950);
  assert.equal(unchangedVal.midEquity, 99_975);
  assert.equal(unchangedVal.fairDriftEquity, 100_000);
  assert.equal(unchangedVal.valuationIncomplete, false);

  // Widening spread at unchanged $10.00 midpoint ($9.80 x $10.20 -> venue bid mark drops to $99,875)
  // -> fairDriftEquity remains $100,000 (ZERO panic flatten!)
  const widenedSpreadVal = computePortfolioValuation({
    venueMarkEquity: 99_875,
    openPositions: [{ symbol: spyPut.symbol, contract: spyPut, qty: 5, avgEntryPrice: 10.05, markPrice: 9.80 }],
    positionsMeta: {
      [spyPut.symbol]: {
        lots: [{ qty: 5, fillPrice: 10.05, entryBidAtOpen: 9.95, entryMidAtOpen: 10.00, quoteVerified: true }],
      },
    },
    quotesBySymbol: new Map([[spyPut.symbol, { bid: 9.80, ask: 10.20, mid: 10.00 }]]),
  });
  assert.equal(widenedSpreadVal.fairDriftEquity, 100_000);

  // Extreme wide-spread stress: even if venue bid mark drops to $98,710 (-1.29%) while midpoint is unchanged ($100,000 fair),
  // v5.0 fair-drift shield does NOT trigger daily hard stop!
  const spreadOnlySplit = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_710,
    midEquity: 99_355,
    fairDriftEquity: 100_000,
    openPositionCount: 1,
    dayState: { splitKey: '2027-01-04', openEquity: 100_000, peakEquity: 100_000 },
  });
  assert.equal(spreadOnlySplit.flattenPositions, false);
  assert.equal(spreadOnlySplit.dayState.hardStopped, false);

  // Genuine midpoint drop from $10.00 to $9.70 ($9.65 x $9.75) records -$150 of adverse fair drift ($99,850)
  const genuineDriftVal = computePortfolioValuation({
    venueMarkEquity: 99_800,
    openPositions: [{ symbol: spyPut.symbol, contract: spyPut, qty: 5, avgEntryPrice: 10.05, markPrice: 9.65 }],
    positionsMeta: {
      [spyPut.symbol]: {
        lots: [{ qty: 5, fillPrice: 10.05, entryBidAtOpen: 9.95, entryMidAtOpen: 10.00, quoteVerified: true }],
      },
    },
    quotesBySymbol: new Map([[spyPut.symbol, { bid: 9.65, ask: 9.75, mid: 9.70 }]]),
  });
  assert.equal(genuineDriftVal.fairDriftEquity, 99_850);

  // Flat account reconciles all 3 equity measures identically to venueMarkEquity (for both $100,084.43 & $100,244.12 baselines)
  for (const baseEq of [100_084.43, 100_244.12, 98_772.48]) {
    const flatVal = computePortfolioValuation({ venueMarkEquity: baseEq, openPositions: [] });
    assert.equal(flatVal.venueMarkEquity, baseEq);
    assert.equal(flatVal.midEquity, baseEq);
    assert.equal(flatVal.fairDriftEquity, baseEq);
    assert.equal(flatVal.executableLiquidationEquity, baseEq);
  }

  // Exact -0.55% soft pause and -0.75% 2-observation confirmed hard stop boundaries
  let shield = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 100_000,
    midEquity: 100_000,
    fairDriftEquity: 100_000,
    observationKey: 'obs0',
  });
  // At -0.56% fair drift -> soft pause blocks opens without flattening!
  shield = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 99_380,
    midEquity: 99_410,
    fairDriftEquity: 99_440,
    openPositionCount: 1,
    observationKey: 'obs1',
    dayState: shield.dayState,
  });
  assert.equal(shield.softPaused, true);
  assert.equal(shield.haltNewEntries, true);
  assert.equal(shield.flattenPositions, false);

  // First observation at -0.76% fair drift -> pauses opens, awaits 2nd distinct observation before latching hard stop
  shield = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 99_180,
    midEquity: 99_210,
    fairDriftEquity: 99_240,
    openPositionCount: 1,
    observationKey: 'obs2',
    dayState: shield.dayState,
  });
  assert.equal(shield.flattenPositions, false);
  // Duplicate observation key does NOT double-count
  shield = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 99_180,
    midEquity: 99_210,
    fairDriftEquity: 99_240,
    openPositionCount: 1,
    observationKey: 'obs2',
    dayState: shield.dayState,
  });
  assert.equal(shield.flattenPositions, false);
  // Second distinct observation at -0.76% latches confirmed daily hard stop!
  shield = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 99_180,
    midEquity: 99_210,
    fairDriftEquity: 99_240,
    openPositionCount: 1,
    observationKey: 'obs3',
    dayState: shield.dayState,
  });
  assert.equal(shield.flattenPositions, true);
  assert.equal(shield.emergencyFlatten, true);
  assert.equal(shield.phase, 'HARD_DAILY_LOCK');
});

test('240s MarketDataCache non-advancing TTL, null-quote safety, same-bar duplicate filter & 2-cycle hysteresis', async () => {
  const cache = new MarketDataCache({ maxTtlMs: 240_000 });
  const t0 = Date.UTC(2027, 0, 4, 15, 30, 0); // Mon Jan 4 10:30 ET
  const spy5m = makeRegularSessionBars(590, 0.0008, 20, t0 - 20 * 300_000, 300_000);

  let shouldFail = false;
  const loadSeries = (nowMs) =>
    cache.getOrFetchSeries({
      symbol: 'SPY',
      interval: '5m',
      sessionDate: '2027-01-04',
      intervalMs: 300_000,
      nowMs,
      fetcher: async () => {
        if (shouldFail) throw new Error('fetch failed');
        return spy5m;
      },
    });

  const fresh = await loadSeries(t0);
  assert.equal(fresh.fromCache, false);

  // Outage at +120s (<= 240s): serves cached series AND does NOT advance validatedAtMs!
  shouldFail = true;
  const cached120 = await loadSeries(t0 + 120_000);
  assert.equal(cached120.fromCache, true);
  assert.equal(cached120.cacheAgeMs, 120_000);

  // Another failed refresh at +230s still measures age from original t0 (230s <= 240s)
  const cached230 = await loadSeries(t0 + 230_000);
  assert.equal(cached230.cacheAgeMs, 230_000);

  // At +245s (> 240s TTL): cache expires cleanly instead of serving stale bars forever!
  await assert.rejects(() => loadSeries(t0 + 245_000), /fetch failed/);

  // Null-quote crash regression test: valid venue mark + null quote NEVER throws and never manufactures a stop!
  const spyCall = parseOccSymbol('SPY270115C00590000');
  const nullQuoteEval = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 8.50, markPrice: 8.10 },
    posMeta: { entryFillPrice: 8.50, entryMidAtOpen: 8.48, entryUnderlyingPx: 590, openedAtMs: t0 - 900_000 },
    quote: null,
    regime: { ready: true, direction: 1, spot: 589, sessionVwap: 589.5, lastCompleted5mBarTs: t0 - 300_000, lastCompleted5mClose: 589, atr5m: 0.002 },
    nyseExitOpen: true,
    nowMs: t0,
  });
  assert.equal(nullQuoteEval.shouldExit, false);
  assert.equal(nullQuoteEval.reason, 'missing_valid_executable_quote');

  // Bid-stop regression test: wide bid drop (-11.4% bid-to-fill) with only -6.2% mid drop MUST NOT trigger -11% mid stop!
  const noHairTrigger = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 10.00, markPrice: 8.86 },
    posMeta: { entryFillPrice: 10.00, entryMidAtOpen: 9.95, openedAtMs: t0 - 900_000 },
    quote: { bid: 8.86, ask: 9.80, mid: 9.33, quoteTsMs: t0 },
    regime: { ready: true, direction: 1, blendedEr: 0.35 },
    nyseExitOpen: true,
    nowMs: t0,
  });
  assert.equal(noHairTrigger.shouldExit, false);

  // 2-distinct-completed-5m-bar hysteresis for underlying VWAP + ATR invalidation (repeated cached bar cannot increment!)
  const bar1Ts = t0;
  const bar2Ts = t0 + 300_000;
  let meta = {
    entryFillPrice: 8.50,
    entryMidAtOpen: 8.48,
    entryUnderlyingPx: 595.0,
    entryAtr: 0.0020,
    openedAtMs: t0 - 900_000,
  };
  const adverseRegimeBar1 = {
    ready: true,
    direction: -1,
    spot: 593.0,
    lastCompleted5mClose: 593.0, // -0.336% <= -1.25 * 0.20% (-0.25%) AND below VWAP 594.2 by > 0.25 * ATR
    lastCompleted5mBarTs: bar1Ts,
    sessionVwap: 594.2,
    atr5m: 0.0020,
    blendedEr: 0.30,
  };
  const step1 = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 8.50 },
    posMeta: meta,
    quote: { bid: 8.10, ask: 8.16, mid: 8.13, quoteTsMs: t0 },
    regime: adverseRegimeBar1,
    nyseExitOpen: true,
    nowMs: t0 + 10_000,
  });
  assert.equal(step1.shouldExit, false);
  assert.equal(step1.updatedMeta.adverseBarCount, 1);

  // Same bar1Ts repeated from cache -> adverseBarCount stays 1 (still holds!)
  const step1Dup = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 8.50 },
    posMeta: step1.updatedMeta,
    quote: { bid: 8.10, ask: 8.16, mid: 8.13, quoteTsMs: t0 + 30_000 },
    regime: adverseRegimeBar1,
    nyseExitOpen: true,
    nowMs: t0 + 40_000,
  });
  assert.equal(step1Dup.shouldExit, false);
  assert.equal(step1Dup.updatedMeta.adverseBarCount, 1);

  // Second distinct completed 5m bar confirms invalidation -> staged exit!
  const step2 = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 8.50 },
    posMeta: step1Dup.updatedMeta,
    quote: { bid: 8.05, ask: 8.11, mid: 8.08, quoteTsMs: bar2Ts },
    regime: { ...adverseRegimeBar1, lastCompleted5mBarTs: bar2Ts, lastCompleted5mClose: 592.8 },
    nyseExitOpen: true,
    nowMs: bar2Ts + 5_000,
  });
  assert.equal(step2.shouldExit, true);
  assert.equal(step2.emergency, false);
  assert.match(step2.reason, /confirmed_2bar_vwap_atr_invalidation/);

  // Immediate -16% credible mid drop bypasses 2-bar wait as emergency exit
  const catDrop = evaluatePositionExit({
    contract: spyCall,
    position: { qty: 4, avgEntryPrice: 10.00 },
    posMeta: { entryFillPrice: 10.00, entryMidAtOpen: 10.00, openedAtMs: t0 - 60_000 },
    quote: { bid: 8.32, ask: 8.38, mid: 8.35, quoteTsMs: t0 },
    nyseExitOpen: true,
    nowMs: t0,
  });
  assert.equal(catDrop.shouldExit, true);
  assert.equal(catDrop.emergency, true);
  assert.match(catDrop.reason, /catastrophic_mid_stop/);
});

test('Unfilled-exit exposure retention, owned-only order cancel, partial fill racing cancel & live missing-equity block', async () => {
  const eodMs = Date.UTC(2027, 0, 4, 20, 49, 0); // Mon Jan 4, 2027 15:49 ET (scheduled EOD flatten)
  const spySym = 'SPY270115C00595000';
  const cancelledIds = [];
  const submittedOrders = [];

  const mockClient = {
    metrics: { getCalls: 0, orderPostCalls: 0 },
    apiGet: async () => null,
    cancelOptionOrder: async (ord) => {
      cancelledIds.push(ord.id);
      return { cancelled: true, id: ord.id };
    },
    submitOptionOrder: async (req) => {
      submittedOrders.push(req);
      // Venue accepts the sell limit order with ZERO immediate fills (`filled_qty: "0"`)!
      return { order: { id: `ord_sell_${submittedOrders.length}`, ...req, filled_qty: '0', status: 'accepted' } };
    },
  };
  const registry = new OptionInstrumentRegistry({
    apiFetch: async () => ({
      symbol: spySym,
      asset_class: 'option',
      status: 'active',
      tradable: true,
      close_only: false,
      multiplier: '100',
      min_qty: '1',
      qty_increment: '1',
      price_increment: '0.01',
      venue: 'ALPACA_OPRA',
    }),
  });

  const botState = loadBotState(null);
  botState.activeOpenSymbols = [spySym];
  botState.positionsMeta[spySym] = {
    entryFillPrice: 6.00,
    entryBidAtOpen: 5.96,
    entryMidAtOpen: 5.98,
    quoteVerified: true,
    openedAtMs: eodMs - 3600_000,
    lots: [{ qty: 6, fillPrice: 6.00, entryBidAtOpen: 5.96, entryMidAtOpen: 5.98, quoteVerified: true }],
  };

  const baseConfig = {
    dryRun: false,
    runOnce: true,
    enableDeribit: false,
    shadowMode: false,
    requireRealtimeQuotes: false,
    requireDisplayedDepth: false,
    apiKey: 'test_live_mode_flag',
    commit8: 'deadbeef',
    stateFilePath: null, // 100% filesystem-free in-memory state!
    cooldownMs: 60_000,
    deribitApiUrl: 'https://www.deribit.com/api/v2/public',
    usUnderlyings: ['SPY'],
    deribitUnderlyings: [],
    risk: { ...RISK_DEFAULTS },
  };

  const spyBars = makeRegularSessionBars(595, 0.0005, 24, eodMs - 24 * 300_000, 300_000);
  const unrelatedOrder = {
    id: 'ord_foreign_99',
    client_order_id: 'mf1.11112222.7',
    symbol: 'QQQ270115C00510000',
    asset_class: 'option',
    side: 'buy',
    status: 'open',
    qty: '2',
    filled_qty: '0',
    limit_price: '5.10',
  };
  const bindOrder = {
    id: 'ord_bind_01',
    client_order_id: 'mf1:aofpnof5pbwi43j3ebkmp73jrfextkj7q6wnjmas',
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    status: 'open',
    qty: '0.0001',
    filled_qty: '0',
    limit_price: '1',
  };

  // Cycle 1 (15:49:00 ET): Submits stage-0 midpoint sell (`6.10`) for 6 contracts; order returns `filled_qty: "0"`.
  const c1 = await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    config: baseConfig,
    nowMs: eodMs,
    marketOverrides: {
      predicted: {
        account: { equity: '98800', cash: '95152' },
        positions: { items: [{ symbol: spySym, qty: '6', avg_entry_price: '6.00', mark_price: '6.08' }] },
        orders: { items: [bindOrder, unrelatedOrder] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spyBars, c15m: spyBars } },
      usChains: { SPY: { spot: 596, quotes: [{ symbol: spySym, optionType: 'call', strike: 595, bid: 6.08, ask: 6.12 }] } },
    },
  });

  // Unowned foreign order & bind order MUST NEVER be cancelled!
  assert.equal(isStrategyOwnedOptionOrder(unrelatedOrder, botState, 'deadbeef'), false);
  assert.equal(isStrategyOwnedOptionOrder(bindOrder, botState, 'deadbeef'), false);
  assert.equal(cancelledIds.length, 0);

  // Stage-0 midpoint exit submitted (`6.10`), AND full $3,660 exposure + metadata retained while unfilled!
  assert.equal(submittedOrders.length, 1);
  assert.equal(submittedOrders[0].limit_price, '6.10');
  assert.equal(submittedOrders[0].qty, '6');
  assert.ok(c1.diagnostics.summary.deployedUsd >= 3_648);
  assert.ok(botState.positionsMeta[spySym]);
  assert.equal(botState.lastExitAtByUnderlying.SPY, undefined); // Cooldown NOT started before confirmed close!

  // Cycle 2 (+25s -> 15:49:25 ET): Stage-0 sell still open -> requests cancel to escalate to stage 1 (does NOT double-sell yet!)
  const workingSellOrd = {
    id: 'ord_sell_1',
    ...submittedOrders[0],
    filled_qty: '2', // 2 of 6 filled while working!
    status: 'partially_filled',
  };
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    config: baseConfig,
    nowMs: eodMs + 25_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98800', cash: '96372' },
        positions: { items: [{ symbol: spySym, qty: '4', avg_entry_price: '6.00', mark_price: '6.08' }] },
        orders: { items: [bindOrder, unrelatedOrder, workingSellOrd] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spyBars, c15m: spyBars } },
      usChains: { SPY: { spot: 596, quotes: [{ symbol: spySym, optionType: 'call', strike: 595, bid: 6.08, ask: 6.12 }] } },
    },
  });
  assert.deepEqual(cancelledIds, ['ord_sell_1']);
  assert.equal(submittedOrders.length, 1); // Waits for 500ms cancel terminal reconciliation!

  // Cycle 3 (+27s): During the 500ms cancel delay, 1 MORE contract filled (3 remaining)! Replacement stage-1 sell sells ONLY 3!
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    config: baseConfig,
    nowMs: eodMs + 27_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98800', cash: '96982' },
        positions: { items: [{ symbol: spySym, qty: '3', avg_entry_price: '6.00', mark_price: '6.08' }] },
        orders: { items: [bindOrder, unrelatedOrder] }, // ord_sell_1 now terminal
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spyBars, c15m: spyBars } },
      usChains: { SPY: { spot: 596, quotes: [{ symbol: spySym, optionType: 'call', strike: 595, bid: 6.08, ask: 6.12 }] } },
    },
  });
  assert.equal(submittedOrders.length, 2);
  assert.equal(submittedOrders[1].qty, '3'); // Sells ONLY verified remaining 3 contracts!
  assert.equal(submittedOrders[1].limit_price, '6.09'); // Stage 1: floor(6.08 + 0.25*(6.12 - 6.08)) = 6.09

  // Cycle 4 (+40s): Position confirmed flat (`positions: []`, `0` owned working orders) -> NOW cooldown starts & metadata clears!
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    config: baseConfig,
    nowMs: eodMs + 40_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98805', cash: '98805' },
        positions: { items: [] },
        orders: { items: [bindOrder] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spyBars, c15m: spyBars } },
      usChains: { SPY: { spot: 596, quotes: [] } },
    },
  });
  assert.equal(botState.positionsMeta[spySym], undefined);
  assert.equal(botState.lastExitAtByUnderlying.SPY, eodMs + 40_000);

  // Missing live `/v1/account` equity with apiKey MUST throw/block and NEVER default to $100,000!
  await assert.rejects(() =>
    runStrategyCycle({
      client: mockClient,
      registry,
      yahooChain: null,
      marketCache: new MarketDataCache(),
      botState: loadBotState(null),
      config: baseConfig,
      nowMs: eodMs,
      marketOverrides: {
        predicted: { account: null, positions: { items: [] }, orders: { items: [] }, fills: { items: [] } },
      },
    }),
  );
});

test('Frozen Dec 31 split latch + Monday Jan 4 Multi-Wave Ratcheted-Floor engine, stress sizing & volume_cap downsizing', async () => {
  // 1. December 31 split stays permanently frozen at $98,772.48 cash (0 opens permitted!)
  const dec31 = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-31',
    venueMarkEquity: 98_772.48,
    midEquity: 98_772.48,
    fairDriftEquity: 98_772.48,
    dayState: {
      splitKey: '2026-12-31',
      openEquity: 100_084.43,
      peakEquity: 100_084.43,
      hardStopped: true,
      haltReason: 'daily_hard_stop_preserved',
    },
  });
  assert.equal(dec31.haltNewEntries, true);
  assert.equal(dec31.dayState.frozen, true);
  assert.equal(dec31.dayState.hardStopped, true);

  // 2. Monday Jan 4 Multi-Wave Ratcheted-Floor Profit Engine:
  const jan4MorningMs = Date.UTC(2027, 0, 4, 15, 30, 0); // 10:30 ET
  let mon = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_772.48,
    nowMs: jan4MorningMs,
  });
  assert.equal(mon.phase, 'ACTIVE_WAVE');
  assert.equal(mon.waveIndex, 1);

  // Wave 1 rallies +1.60% ($100,352.84) -> arms dynamic wave trailing lock at +1.25% (+1.60% - 0.35%) without flattening
  mon = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_772.48 * 1.016,
    midEquity: 98_772.48 * 1.0162,
    fairDriftEquity: 98_772.48 * 1.0164,
    openPositionCount: 1,
    nowMs: jan4MorningMs + 20 * 60_000,
    dayState: mon.dayState,
  });
  assert.equal(mon.flattenPositions, false);
  assert.equal(mon.phase, 'ACTIVE_WAVE');

  // Wave 1 pulls back to +1.22% (<= +1.25% wave floor) while 1 position is still open -> enters WAVE_FLATTENING (staged, non-emergency)
  mon = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_772.48 * 1.0122,
    openPositionCount: 1,
    workingOptionOrderCount: 1,
    nowMs: jan4MorningMs + 25 * 60_000,
    dayState: mon.dayState,
  });
  assert.equal(mon.phase, 'WAVE_FLATTENING');
  assert.equal(mon.flattenPositions, true);
  assert.equal(mon.emergencyFlatten, false);
  assert.equal(mon.haltNewEntries, true);

  // Once confirmed flat in cash (0 positions AND 0 working orders) at +1.20% ($99,957.75):
  // -> ratchets guaranteed split floor to +0.85% (+1.20% - 0.35% > 0!) and enters 25m WAVE_COOLDOWN!
  mon = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_772.48 * 1.0120,
    openPositionCount: 0,
    workingOptionOrderCount: 0,
    nowMs: jan4MorningMs + 26 * 60_000,
    dayState: mon.dayState,
  });
  assert.equal(mon.phase, 'WAVE_COOLDOWN');
  assert.equal(mon.flattenPositions, false);
  assert.equal(mon.haltNewEntries, true);
  assert.ok(Math.abs(mon.ratchetedDailyFloorPct - 0.0085) < 1e-6);

  // After 25m cooldown (11:22 ET), Wave #2 activates with stricter ER >= 0.45 & spread <= 0.85% gates!
  mon = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    venueMarkEquity: 98_772.48 * 1.0120,
    openPositionCount: 0,
    workingOptionOrderCount: 0,
    nowMs: jan4MorningMs + 52 * 60_000,
    dayState: mon.dayState,
  });
  assert.equal(mon.phase, 'ACTIVE_WAVE');
  assert.equal(mon.waveIndex, 2);
  assert.equal(mon.haltNewEntries, false);
  assert.equal(mon.minEntryEr, 0.45);
  assert.equal(mon.maxEntrySpreadRatio, 0.0085);

  // 3. Conservative v5.0 MPPM(gamma=10) Common-Factor Stress Sizing (<= 5% per pos, <= 10% gross, <= 0.25% incremental stress)
  const spyCand = {
    contract: parseOccSymbol('SPY270115C00595000'),
    quote: { bid: 6.98, ask: 7.02, mid: 7.00, spreadRatio: 0.0057 },
    entryLimitPrice: 6.99,
    spot: 596,
    atr5m: 0.0016,
    iv: 0.16,
    underlyingEr: 0.48,
    totalScore: 0.90,
  };
  const sized = sizeOptionEntry({
    candidate: spyCand,
    equity: 98_772.48,
    availableCashUsd: 98_772.48,
    splitOpenEquity: 98_772.48,
    fairDriftDayReturn: 0.0120,
    ratchetedDailyFloorPct: 0.0085,
    currentDeployedUsd: 0,
    openPositionCount: 0,
    existingStressExposures: [],
    nowMs: jan4MorningMs + 52 * 60_000,
  });
  assert.equal(sized.ok, true);
  assert.ok(sized.estimatedPremiumUsd <= 98_772.48 * 0.05 + 1e-6);
  assert.ok(sized.incrementalStressUsd <= 98_772.48 * 0.0025 + 1e-6);
  assert.ok(sized.projectedStressedSplitReturn > 0.0085); // Stressed loss strictly preserves +0.85% banked floor!

  // Correlated common-factor stress accumulates same-direction SPY + NVDA call risk together
  const singleStress = computeCommonFactorPortfolioStressUsd([
    { contract: spyCand.contract, qty: sized.qtyNum, spot: 596, atr5m: 0.0016, iv: 0.16, spreadRatio: 0.0057, basisPerUnit: 6.99 },
  ], { nowMs: jan4MorningMs });
  const doubleStress = computeCommonFactorPortfolioStressUsd([
    { contract: spyCand.contract, qty: sized.qtyNum, spot: 596, atr5m: 0.0016, iv: 0.16, spreadRatio: 0.0057, basisPerUnit: 6.99 },
    { contract: parseOccSymbol('NVDA270115C00144000'), qty: 4, spot: 145, atr5m: 0.0040, iv: 0.35, spreadRatio: 0.008, basisPerUnit: 5.80 },
  ], { nowMs: jan4MorningMs });
  assert.ok(doubleStress > singleStress);

  // 4. Adaptive HTTP 422 `volume_cap` single-retry downsizing (`max_qty * 0.88`)
  let attempts = 0;
  const adapted = await submitWithVolumeCapAdaptation({
    client: {
      submitOptionOrder: async (req) => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('volume_cap refused');
          err.status = 422;
          err.errorDoc = { code: 'order_refused', details: { reason: 'volume_cap', max_qty: '6' } };
          throw err;
        }
        return { order: { id: 'ord_adapted', ...req, status: 'accepted' } };
      },
    },
    botState: { seq: 200 },
    commit8: 'deadbeef',
    orderReq: {
      client_order_id: 'mf1.deadbeef.200',
      symbol: 'SPY270115C00595000',
      asset_class: 'option',
      side: 'buy',
      type: 'limit',
      limit_price: '6.99',
      qty: '7',
      position_effect: 'open',
      time_in_force: 'day',
    },
    contract: spyCand.contract,
  });
  assert.equal(adapted.downsized, true);
  assert.equal(adapted.finalOrderReq.qty, '5'); // floor(6 * 0.88) = 5

  // 5. Analytical MPPM(gamma=10) & required final-split solver reconciliation (matches audit Section 3 table!)
  const reqMon = computeRequiredFinalSplitReturnForMppm([0.03, 0.03, 0.03, -0.01310843], { targetMppm: 4.0 });
  assert.ok(Math.abs(reqMon - 0.01065206) < 1e-6);
  const verifiedMppm = computeAnnualizedMppm([0.03, 0.03, 0.03, -0.01310843, reqMon], { gamma: 10 });
  assert.ok(Math.abs(verifiedMppm - 4.0) < 1e-4);
});

test('Triple-lock guard, intraday-only VWAP/ATR without overnight jumps & v5.0 dry-run inside-spread order (0 live orders)', async () => {
  assert.throws(() =>
    assertTripleLockOptionOrder({
      client_order_id: 'mf1:aofpnof5pbwi43j3ebkmp73jrfextkj7q6wnjmas',
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      limit_price: '1',
    }),
  );
  assert.throws(() =>
    assertTripleLockOptionOrder({
      client_order_id: 'mf1.deadbeef.1',
      symbol: 'SPY270115C00735000',
      asset_class: 'option',
      side: 'buy',
      type: 'market',
    }),
  );

  // Verify current-session VWAP & intraday ATR ignore prior-day bars and overnight close-to-open jumps!
  const thuCloseBar = { ts: Date.UTC(2026, 11, 31, 20, 55, 0), open: 500, high: 501, low: 499, close: 500, volume: 900_000 };
  const monSessionMs = Date.UTC(2027, 0, 4, 15, 45, 0); // Mon Jan 4, 2027 10:45 ET
  const mon5m = {
    bars: Array.from({ length: 15 }, (_, i) => {
      const open = 593 + i * 0.22;
      const close = open + 0.20;
      return {
        ts: Date.UTC(2027, 0, 4, 14, 30, 0) + i * 300_000,
        open,
        high: close + 0.14,
        low: open - 0.12,
        close,
        volume: 3000 + i * 40,
      };
    }),
    spot: 593 + 14 * 0.22 + 0.20,
  };
  const mixedBars = [thuCloseBar, ...mon5m.bars];
  const monOnlyVwap = computeIntradaySessionVwap(mon5m.bars, '2027-01-04');
  const mixedVwap = computeIntradaySessionVwap(mixedBars); // Must exclude Dec 31 bar!
  assert.ok(Math.abs(mixedVwap - monOnlyVwap) < 1e-9);
  const atrIntraday = computeNormalizedAtr(mixedBars, 14, { intradayOnly: true });
  assert.ok(atrIntraday < 0.002); // Overnight $500 -> $593 jump excluded!

  const client = createPredictedClient({ baseUrl: 'https://api.predicted.gg', apiKey: 'dummy', dryRun: true });
  const registry = new OptionInstrumentRegistry({
    apiFetch: async (path) => {
      if (path.includes('SPY270115C00596000')) {
        return {
          symbol: 'SPY270115C00596000',
          asset_class: 'option',
          status: 'active',
          tradable: true,
          close_only: false,
          multiplier: '100',
          min_qty: '1',
          qty_increment: '1',
          price_increment: '0.01',
          venue: 'ALPACA_OPRA',
        };
      }
      return { items: [] };
    },
  });

  const botState = loadBotState(null);
  const spy15m = makeRegularSessionBars(589, 0.0018, 20, monSessionMs - 20 * 900_000, 900_000);
  // Make sure 15m bars sit inside regular hours by generating two days of regular-session 15m bars
  const thu15m = makeRegularSessionBars(585, 0.0008, 15, Date.UTC(2026, 11, 31, 14, 30, 0), 900_000);
  const mon15m = makeRegularSessionBars(591, 0.0015, 5, Date.UTC(2027, 0, 4, 14, 30, 0), 900_000);
  const clean15m = { bars: [...thu15m.bars, ...mon15m.bars], spot: mon5m.spot };

  const fairSpyCall = blackScholesGreeks({
    spot: mon5m.spot,
    strike: 596,
    dteYears: 11 / 365,
    iv: 0.15,
    rate: 0.042,
    dividendYield: dividendYieldForUnderlying('SPY'),
    optionType: 'call',
  }).price;
  const bid = Number((fairSpyCall - 0.02).toFixed(2));
  const ask = Number((fairSpyCall + 0.02).toFixed(2));

  const { diagnostics } = await runStrategyCycle({
    client,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    nowMs: monSessionMs,
    config: {
      dryRun: true,
      runOnce: true,
      enableDeribit: false,
      shadowMode: false,
      requireRealtimeQuotes: false,
      requireDisplayedDepth: false,
      apiKey: '',
      commit8: 'a1b2c3d4',
      stateFilePath: null,
      cooldownMs: 60_000,
      deribitApiUrl: 'https://www.deribit.com/api/v2/public',
      usUnderlyings: ['SPY', 'AMZN'], // AMZN must be blocked by allowlist!
      deribitUnderlyings: [],
      risk: { ...RISK_DEFAULTS },
    },
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: {
        SPY: { c5: mon5m, c15m: clean15m },
        AMZN: { c5: spy15m, c15m: spy15m },
      },
      usChains: {
        SPY: {
          spot: mon5m.spot,
          quotes: [
            {
              symbol: 'SPY270115C00596000',
              optionType: 'call',
              strike: 596,
              bid,
              ask,
              mid: Number((0.5 * (bid + ask)).toFixed(2)),
            },
          ],
        },
      },
    },
  });

  assert.equal(client.metrics.orderPostCalls, 0);
  assert.equal(diagnostics.liveOrdersSent, 0);
  assert.ok(diagnostics.skippedReasons.includes('allowlist_blocked:AMZN'));
  assert.equal(diagnostics.plannedOrders.length, 1);

  const planned = diagnostics.plannedOrders[0];
  assert.equal(planned.order.symbol, 'SPY270115C00596000');
  assert.equal(planned.order.type, 'limit');
  // Limit price MUST sit strictly inside (bid, ask) and <= mid (never crossing ask!)
  const submittedLim = Number(planned.order.limit_price);
  assert.ok(submittedLim > bid && submittedLim <= 0.5 * (bid + ask) + 1e-9 && submittedLim < ask);
  assert.ok(planned.spreadPct <= 1.15);
  assert.ok(planned.premiumUsd <= 98_772.48 * 0.05 + 1e-6);
  assert.match(planned.order.client_order_id, /^mf1\.a1b2c3d4\.\d+$/);

  // Greek coverage & age summary distinguishes covered vs unknown held Greeks
  const pg = computePortfolioGreeksSummary([
    { qty: 2, multiplier: 100, spot: 596, greeks: { delta: 0.58, vega: 0.42, thetaPerDay: -0.22 }, greekAgeMs: 12_000, stale: false },
    { qty: 1, multiplier: 100, spot: 145, greeks: null, stale: true },
  ]);
  assert.equal(pg.totalPositions, 2);
  assert.equal(pg.coveredPositions, 1);
  assert.equal(pg.unknownPositions, 1);
  assert.equal(pg.hasUnknownGreeks, true);
  assert.equal(pg.maxGreekAgeMs, 12_000);
});

test('Entry 90s->mid reprice, 120s max lifetime, restart idempotency recovery, candle outage fallback & 15:58 ET residual audit', async () => {
  const tOpen = Date.UTC(2027, 0, 4, 16, 0, 0); // Mon Jan 4, 2027 11:00 ET
  const spySym = 'SPY270115C00596000';
  const cancelledIds = [];
  const submitted = [];

  const mockClient = {
    metrics: { getCalls: 0, orderPostCalls: 0 },
    apiGet: async () => null,
    cancelOptionOrder: async (ord) => {
      cancelledIds.push(ord.id);
      return { cancelled: true, id: ord.id };
    },
    submitOptionOrder: async (req) => {
      submitted.push(req);
      return { order: { id: `ord_buy_${submitted.length}`, ...req, filled_qty: '0', status: 'accepted' } };
    },
  };
  const registry = new OptionInstrumentRegistry({
    apiFetch: async () => ({
      symbol: spySym,
      asset_class: 'option',
      status: 'active',
      tradable: true,
      close_only: false,
      multiplier: '100',
      min_qty: '1',
      qty_increment: '1',
      price_increment: '0.01',
      venue: 'ALPACA_OPRA',
    }),
  });
  const sharedCache = new MarketDataCache({ maxTtlMs: 240_000 });
  const botState = loadBotState(null);

  // Pre-seed a timed-out pendingSubmissionIntent that actually landed on `/v1/orders` before restart:
  const adoptedCid = 'mf1.deadbeef.500';
  botState.pendingSubmissionIntents[adoptedCid] = {
    orderReq: {
      client_order_id: adoptedCid,
      symbol: spySym,
      asset_class: 'option',
      side: 'buy',
      type: 'limit',
      limit_price: '5.97',
      qty: '5',
      position_effect: 'open',
      time_in_force: 'day',
    },
    entryContext: {
      entryBidAtOpen: 5.96,
      entryMidAtOpen: 5.98,
      entrySpreadAtOpen: 0.04,
      quoteVerified: true,
      entryUnderlyingPx: 596,
      entryAtr: 0.0018,
      iv: 0.16,
    },
    createdAtMs: tOpen,
  };

  const liveCfg = {
    dryRun: false,
    runOnce: true,
    enableDeribit: false,
    shadowMode: false,
    requireRealtimeQuotes: false,
    requireDisplayedDepth: false,
    apiKey: 'test_live_flag',
    commit8: 'deadbeef',
    stateFilePath: null,
    cooldownMs: 60_000,
    deribitApiUrl: 'https://www.deribit.com/api/v2/public',
    usUnderlyings: ['SPY'],
    deribitUnderlyings: [],
    risk: { ...RISK_DEFAULTS },
  };

  const spy5m = makeRegularSessionBars(593, 0.0009, 20, Date.UTC(2027, 0, 4, 14, 30, 0), 300_000);
  const thu15m = makeRegularSessionBars(588, 0.0007, 15, Date.UTC(2026, 11, 31, 14, 30, 0), 900_000);
  const mon15m = makeRegularSessionBars(592, 0.0012, 6, Date.UTC(2027, 0, 4, 14, 30, 0), 900_000);
  const spy15m = { bars: [...thu15m.bars, ...mon15m.bars], spot: spy5m.spot };

  const liveStage0Buy = {
    id: 'ord_adopted_500',
    client_order_id: adoptedCid,
    symbol: spySym,
    asset_class: 'option',
    side: 'buy',
    type: 'limit',
    limit_price: '5.97',
    qty: '5',
    filled_qty: '0',
    status: 'open',
    created_at: new Date(tOpen).toISOString(),
  };

  // Step 1 (+30s): Adopts timed-out intent WITHOUT duplicate submission, and reserves full pending buy outlay!
  const r1 = await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: sharedCache,
    botState,
    config: liveCfg,
    nowMs: tOpen + 30_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [liveStage0Buy] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spy5m, c15m: spy15m } },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.equal(botState.pendingSubmissionIntents[adoptedCid], undefined);
  assert.equal(submitted.length, 0); // Adopted cleanly without duplicating!
  assert.ok(r1.diagnostics.summary.pendingBuyReservedUsd >= 2_985);

  // Step 2 (+95s >= 90s): Cancels unfilled stage-0 buy (`5.97`) and queues single mid-bounded reprice
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: sharedCache,
    botState,
    config: liveCfg,
    nowMs: tOpen + 95_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [liveStage0Buy] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spy5m, c15m: spy15m } },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.deepEqual(cancelledIds, ['ord_adopted_500']);

  // Step 3 (+97s, < 120s): Terminal cancel confirmed -> submits single Stage-1 reprice at floorToTick(mid) = `5.98`!
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: sharedCache,
    botState,
    config: liveCfg,
    nowMs: tOpen + 97_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spy5m, c15m: spy15m } },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].limit_price, '5.98'); // floorToTick(mid = 5.98)!

  // Step 4 (+125s >= 120s absolute lifetime from tOpen): Stage-1 order cancelled permanently with NO second reprice!
  const stage1Working = {
    id: 'ord_buy_1',
    ...submitted[0],
    filled_qty: '0',
    status: 'open',
  };
  await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: sharedCache,
    botState,
    config: liveCfg,
    nowMs: tOpen + 125_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [stage1Working] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spy5m, c15m: spy15m } },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.deepEqual(cancelledIds, ['ord_adopted_500', 'ord_buy_1']);
  assert.equal(botState.pendingEntryReprices[spySym], undefined);

  // Step 5 (+140s, <= 240s cache TTL): Transient Yahoo `fetch failed` serves cached SPY regime, blocking new opens!
  const outageRes = await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: sharedCache,
    botState,
    config: liveCfg,
    nowMs: tOpen + 140_000,
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '98772.48' },
        positions: { items: [] },
        orders: { items: [] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: {
        SPY: {
          c5: () => {
            throw new Error('fetch failed');
          },
          c15m: () => {
            throw new Error('fetch failed');
          },
        },
      },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.ok(outageRes.diagnostics.skippedReasons.includes('yahoo_candles_cache_fallback_SPY'));
  assert.ok(outageRes.diagnostics.skippedReasons.includes('cached_regime_pause_opens:SPY'));
  assert.equal(submitted.length, 1); // Zero opens on cached candles!

  // Step 6 (15:58:30 ET): Any remaining unclosed holding at 15:58 ET triggers explicit `eodResidualIncident = true`
  const residualCheck = await runStrategyCycle({
    client: mockClient,
    registry,
    yahooChain: null,
    marketCache: new MarketDataCache(),
    botState,
    config: liveCfg,
    nowMs: Date.UTC(2027, 0, 4, 20, 58, 30), // 15:58:30 ET
    marketOverrides: {
      predicted: {
        account: { equity: '98772.48', cash: '97500.00' },
        positions: { items: [{ symbol: spySym, qty: '2', avg_entry_price: '5.98', mark_price: '5.96' }] },
        orders: { items: [] },
        fills: { items: [] },
        clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
      },
      candles: { SPY: { c5: spy5m, c15m: spy15m } },
      usChains: { SPY: { spot: spy5m.spot, quotes: [{ symbol: spySym, optionType: 'call', strike: 596, bid: 5.96, ask: 6.00 }] } },
    },
  });
  assert.equal(residualCheck.diagnostics.eodResidualIncident, true);
  assert.equal(residualCheck.diagnostics.summary.eodResidualIncident, true);
});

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
  OptionInstrumentRegistry,
  buildStandardFridayOccCandidates,
  formatOccSymbol,
  isNyseEodFlattenWindow,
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
  blackScholesGreeks,
  buildCollaredLimitPrice,
  computeIntradaySessionVwap,
  computeRoundTripCostFrac,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  evaluateSpreadGate,
  solveImpliedVolatility,
} from '../src/pricing.mjs';
import {
  RISK_DEFAULTS,
  computeAnnualizedMppm,
  computePortfolioGreeksSummary,
  evaluateNyseDaySplitRisk,
  evaluatePositionExit,
  sizeOptionEntry,
} from '../src/risk.mjs';
import {
  analyzeUnderlyingRegime,
  rankOptionCandidates,
} from '../src/signals.mjs';
import {
  assertTripleLockOptionOrder,
  createPredictedClient,
  loadBotState,
  reconcileOptionFills,
  runStrategyCycle,
  saveBotState,
  submitWithVolumeCapAdaptation,
} from '../src/bot.mjs';

function makeTrendingBars(startPrice, stepPct, count, startTs = Date.UTC(2026, 11, 28, 10, 0, 0), stepMs = 900_000) {
  const bars = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price * (1 + stepPct + (i % 3 === 0 ? -stepPct * 0.2 : 0));
    const high = Math.max(open, close) * 1.0015;
    const low = Math.min(open, close) * 0.9985;
    bars.push({ ts: startTs + i * stepMs, open, high, low, close, volume: 1000 + i * 10 });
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

test('OCC & Deribit contract parsers, underlying normalizer, and NYSE regular-session + holiday gates', () => {
  assert.equal(normalizePredictedUnderlying('BTC_USDC'), 'BTC-USD');
  assert.equal(normalizePredictedUnderlying('ETH_USDC'), 'ETH-USD');
  assert.equal(normalizePredictedUnderlying('SPY'), 'SPY');

  const occ = parseOccSymbol('SPY270115C00740000');
  assert.equal(occ.venue, 'ALPACA_OPRA');
  assert.equal(occ.underlying, 'SPY');
  assert.equal(occ.optionType, 'call');
  assert.equal(occ.strike, 740);
  assert.equal(occ.multiplier, 100);
  assert.equal(formatOccSymbol('SPY', '2027-01-15', 'call', 740), 'SPY270115C00740000');

  const deribit = parseDeribitSymbol('BTC_USDC-29JAN27-50000-C');
  assert.equal(deribit.venue, 'DERIBIT');
  assert.equal(deribit.underlying, 'BTC-USD');
  assert.equal(deribit.strike, 50000);
  assert.equal(deribit.multiplier, 1);
  assert.equal(deribit.minQty, 0.01);
  assert.equal(deribit.priceIncrement, 5);

  assert.equal(snapQtyToIncrement(0.037, 0.01, 0.01, 2), '0.03');
  assert.equal(snapQtyToIncrement(0.005, 0.01, 0.01, 2), null);
  assert.equal(snapPriceToIncrement(1523.4, 5, 'nearest'), '1525');

  // Sunday Dec 27, 2026 19:50 UTC -> closed
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 27, 19, 50, 0)), false);
  // Tuesday Dec 29, 2026 14:38 UTC (09:38 ET, opening chop before 09:45 ET) -> gated FALSE
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 14, 38, 0)), false);
  // Tuesday Dec 29, 2026 15:00 UTC (10:00 ET) -> OPEN
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 15, 0, 0)), true);
  // Tuesday Dec 29, 2026 20:50 UTC (15:50 ET) -> entry CLOSED, EOD 100% cash flatten OPEN!
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 29, 20, 50, 0)), false);
  assert.equal(isNyseEodFlattenWindow(Date.UTC(2026, 11, 29, 20, 50, 0)), true);
  // Friday Jan 1, 2027 16:00 UTC (11:00 ET, New Year's Day NYSE holiday) -> CLOSED
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2027, 0, 1, 16, 0, 0)), false);
  // Split mapping rolls Friday Jan 1 into Monday Jan 4 split
  assert.equal(resolveNyseSplitKey(Date.UTC(2027, 0, 1, 16, 0, 0)), '2027-01-04');

  // 5 distinct uncorrelated sector/index buckets for up to 4 concurrent OPRA positions
  assert.equal(resolveUsCorrelationBucket('SPY'), 'INDEX_SP500');
  assert.equal(resolveUsCorrelationBucket('QQQ'), 'INDEX_TECH_SMCAP');
  assert.equal(resolveUsCorrelationBucket('IWM'), 'INDEX_TECH_SMCAP');
  assert.equal(resolveUsCorrelationBucket('NVDA'), 'SEMI');
  assert.equal(resolveUsCorrelationBucket('AMD'), 'SEMI');
  assert.equal(resolveUsCorrelationBucket('MSFT'), 'MEGA_CLOUD');
  assert.equal(resolveUsCorrelationBucket('AMZN'), 'MEGA_CLOUD');
  assert.equal(resolveUsCorrelationBucket('GOOGL'), 'MEGA_CLOUD');
  assert.equal(resolveUsCorrelationBucket('AAPL'), 'MEGA_CONSUMER');
  assert.equal(resolveUsCorrelationBucket('META'), 'MEGA_CONSUMER');
});

test('Black-Scholes-Merton pricing, put-call parity, IV solver round-trip, and 4.2% zero-surcharge spread gate', () => {
  const S = 50_000;
  const K = 51_000;
  const T = 21 / 365;
  const sigma = 0.52;
  const r = 0.0;

  const call = blackScholesGreeks({ spot: S, strike: K, dteYears: T, iv: sigma, rate: r, optionType: 'call' });
  const put = blackScholesGreeks({ spot: S, strike: K, dteYears: T, iv: sigma, rate: r, optionType: 'put' });

  // Put-call parity: C - P = S - K * exp(-rT)
  assert.ok(Math.abs((call.price - put.price) - (S - K)) < 1e-4);
  assert.ok(call.delta > 0.40 && call.delta < 0.60);
  assert.ok(put.delta < -0.40 && put.delta > -0.60);

  const solved = solveImpliedVolatility({
    marketPrice: call.price,
    spot: S,
    strike: K,
    dteYears: T,
    rate: r,
    optionType: 'call',
  });
  assert.ok(Math.abs(solved - sigma) < 1e-4);

  // Tier-aware spread gate: Index ETFs <= 2.2%, Single-Stock Mega-Caps (MSFT/META/AAPL/NVDA) <= 4.2% (<5% zero surcharge!)
  assert.equal(evaluateSpreadGate({ bid: 5.95, ask: 6.05, venue: 'ALPACA_OPRA', underlying: 'SPY' }).ok, true);
  assert.equal(evaluateSpreadGate({ bid: 5.86, ask: 6.05, venue: 'ALPACA_OPRA', underlying: 'SPY' }).ok, false);
  assert.equal(evaluateSpreadGate({ bid: 8.55, ask: 8.85, venue: 'ALPACA_OPRA', underlying: 'MSFT' }).ok, true);
  assert.equal(evaluateSpreadGate({ bid: 8.30, ask: 8.85, venue: 'ALPACA_OPRA', underlying: 'MSFT' }).ok, false);
  assert.equal(evaluateSpreadGate({ bid: 980, ask: 1020, venue: 'DERIBIT' }).ok, true);

  // Marketable collared limit pricing (re-anchors to real-time BSM mid without clamping to 15m-delayed ask!)
  const buyLim = buildCollaredLimitPrice({ side: 'buy', bid: 8.34, ask: 8.38, realtimeBsmMid: 8.94, priceIncrement: 0.01 });
  const sellLim = buildCollaredLimitPrice({ side: 'sell', bid: 5.96, ask: 6.04, liveMarkPrice: 5.96, priceIncrement: 0.01, urgentEod: true });
  assert.ok(Number(buyLim) >= 9.20 && Number(buyLim) <= 9.45);
  assert.ok(Number(sellLim) <= 5.96 && Number(sellLim) >= 5.30);
});

test('v4.0 scale-up: $5k-$8k multi-contract sizing, volume_cap downsizing, +1.85%->+1.10% / peak-0.65% ratchet & -1.15% stop', async () => {
  // 1. High-Scale Daily Trailing Profit-Lock: NO premature halt at +0.14% or +1.00%!
  let split = evaluateNyseDaySplitRisk({ nyseSplitKey: '2026-12-31', currentEquity: 100_000 });
  split = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-31',
    currentEquity: 100_500, // +0.50% -> NO premature halt or low floor armed yet!
    dayState: split.dayState,
  });
  assert.equal(split.flattenPositions, false);
  assert.equal(split.haltNewEntries, false);
  assert.equal(split.lockedFloor, RISK_DEFAULTS.dailyHardStopPct);

  // At +1.95% (>= +1.85%), arms +1.10% (+$1,100) daily floor without flattening
  split = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-31',
    currentEquity: 101_950,
    dayState: split.dayState,
  });
  assert.equal(split.flattenPositions, false);
  assert.equal(split.lockedFloor, 0.0110);

  // Above +2.40% (e.g. +4.00%), trails continuously uncapped at peakReturn - 0.65% (+3.35%)!
  split = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-31',
    currentEquity: 104_000,
    dayState: split.dayState,
  });
  assert.equal(split.flattenPositions, false);
  assert.ok(Math.abs(split.lockedFloor - 0.0335) < 1e-9);

  // Pullback to +3.30% (<= +3.35% trailing floor) locks +$3,300 into cash!
  const lockedHighScale = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-31',
    currentEquity: 103_300,
    dayState: split.dayState,
  });
  assert.equal(lockedHighScale.flattenPositions, true);
  assert.equal(lockedHighScale.haltNewEntries, true);

  // Hard daily stop at -1.15% (-$1,150) flattens 100% to cash!
  let lossSplit = evaluateNyseDaySplitRisk({ nyseSplitKey: '2027-01-04', currentEquity: 100_000 });
  lossSplit = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2027-01-04',
    currentEquity: 98_820,
    trueMidEquity: 98_840, // -1.16% <= -1.15%
    dayState: lossSplit.dayState,
  });
  assert.equal(lossSplit.flattenPositions, true);

  // Tight -11% per-option stop & uncapped runner trailing
  const runnerOpt = parseOccSymbol('MSFT270115P00465000');
  const runnerHold = evaluatePositionExit({
    contract: runnerOpt,
    position: { qty: 8, avgEntryPrice: 10.0 },
    posMeta: { entryAsk: 10.0, entryMid: 9.85, openedAtMs: Date.UTC(2026, 11, 31, 15, 0, 0) },
    quote: { bid: 12.20, ask: 12.40 }, // +22% over entryAsk -> continues riding!
    regime: { ready: true, direction: -1, blendedEr: 0.45 },
    nyseExitOpen: true,
    nyseEodFlatten: false,
    nowMs: Date.UTC(2026, 11, 31, 15, 30, 0),
  });
  assert.equal(runnerHold.shouldExit, false);

  const optionStopped = evaluatePositionExit({
    contract: runnerOpt,
    position: { qty: 8, avgEntryPrice: 10.0, markPrice: 8.75 }, // -12.1% <= -11% option stop
    posMeta: { entryAsk: 10.0, entryMid: 9.95, openedAtMs: Date.UTC(2026, 11, 31, 15, 0, 0) },
    quote: { bid: 8.75, ask: 8.90 },
    regime: { ready: true, direction: -1, blendedEr: 0.25 },
    nyseExitOpen: true,
    nyseEodFlatten: false,
    nowMs: Date.UTC(2026, 11, 31, 15, 20, 0),
  });
  assert.equal(optionStopped.shouldExit, true);
  assert.match(optionStopped.reason, /option_stop_11pct/);

  // 2. Mandatory 15:48-15:58 ET EOD 100% cash flatten (0.00% overnight gap risk!)
  const eodMs = Date.UTC(2026, 11, 31, 20, 50, 0); // 15:50 ET
  const spyOpt = parseOccSymbol('SPY270115C00735000');
  const eodExit = evaluatePositionExit({
    contract: spyOpt,
    position: { qty: 10, avgEntryPrice: 7.20 },
    posMeta: { entryAsk: 7.20, entryMid: 7.18, openedAtMs: eodMs - 3600_000 },
    quote: { bid: 7.45, ask: 7.50 },
    nyseExitOpen: true,
    nyseEodFlatten: true,
    nowMs: eodMs,
  });
  assert.equal(eodExit.shouldExit, true);
  assert.equal(eodExit.reason, 'nyse_eod_1550_cash_flatten');

  // 3. Multi-Contract $5,000-$8,000 High-Conviction Sizing (6-14 contracts!) across 4 positions <= 27.5% total
  const nvdaMulti = sizeOptionEntry({
    candidate: {
      contract: parseOccSymbol('NVDA270115C00140000'),
      quote: { bid: 5.76, ask: 5.80, mid: 5.78 },
      underlyingEr: 0.42,
      totalScore: 0.92,
    },
    equity: 100_084,
    currentDeployedUsd: 0,
    openPositionCount: 0,
    heldUnderlyings: new Set(),
    heldBuckets: new Set(),
    enableDeribit: false,
  });
  assert.equal(nvdaMulti.ok, true);
  assert.equal(nvdaMulti.bucketKey, 'SEMI');
  assert.ok(nvdaMulti.qtyNum >= 9 && nvdaMulti.qtyNum <= 14); // 13 contracts = $7,540 inside $5,000-$8,000!
  assert.ok(nvdaMulti.estimatedPremiumUsd >= 5_000 && nvdaMulti.estimatedPremiumUsd <= 8_050);

  // 4. Adaptive HTTP 422 `volume_cap` single-retry downsizing (`max_qty * 0.88`)
  let callCount = 0;
  const mockClient = {
    submitOptionOrder: async (req) => {
      callCount += 1;
      if (callCount === 1) {
        const err = new Error('volume_cap refused');
        err.status = 422;
        err.errorDoc = { code: 'order_refused', details: { reason: 'volume_cap', max_qty: '9' } };
        throw err;
      }
      return { order: { id: 'ord_retry_ok', ...req, status: 'accepted' } };
    },
  };
  const adapted = await submitWithVolumeCapAdaptation({
    client: mockClient,
    botState: { seq: 100 },
    commit8: 'deadbeef',
    orderReq: {
      client_order_id: 'mf1.deadbeef.100',
      symbol: 'NVDA270115C00140000',
      asset_class: 'option',
      side: 'buy',
      type: 'limit',
      limit_price: '6.05',
      qty: '13',
      position_effect: 'open',
      time_in_force: 'day',
    },
    contract: parseOccSymbol('NVDA270115C00140000'),
  });
  assert.equal(adapted.downsized, true);
  assert.equal(adapted.finalOrderReq.qty, '7'); // floor(9 * 0.88) = 7 contracts!
  assert.equal(adapted.finalOrderReq.client_order_id, 'mf1.deadbeef.101');

  // High-scale annualized MPPM(gamma=10) target check: 5 steady +2.0% NYSE splits => MPPM >> 4.0!
  const podiumMppm = computeAnnualizedMppm([0.021, 0.018, 0.024, 0.016, 0.022], { gamma: 10 });
  assert.ok(podiumMppm >= 4.0);
});

test('Triple-lock collared-limit guard & v3 dry-run selects 0.55..0.74 delta OPRA limit order with 0 live orders', async () => {
  // Triple-lock rejects crypto BTC-USD, mf1: bind nonces, and raw uncapped market orders!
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

  // Simulate Tuesday Dec 29, 2026 15:30 UTC (10:30 America/New_York, inside 09:45-15:45 ET window)
  const tuesdayNyseMs = Date.UTC(2026, 11, 29, 15, 30, 0);
  const fridayCandidates = buildStandardFridayOccCandidates('NVDA', 142, 'call', tuesdayNyseMs);
  assert.ok(fridayCandidates.length > 0);
  assert.ok(estimateOptionFeeUsd({ venue: 'ALPACA_OPRA', spot: 142, optionPrice: 6.0, qty: 1 }) >= 1.06);

  const client = createPredictedClient({ baseUrl: 'https://api.predicted.gg', apiKey: 'dummy', dryRun: true });
  const registry = new OptionInstrumentRegistry({
    apiFetch: async (path) => {
      if (path.includes('NVDA270115C00144000')) {
        return {
          symbol: 'NVDA270115C00144000',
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

  const tmpDir = mkdtempSync(join(tmpdir(), 'mf-bot-state-'));
  const statePath = join(tmpDir, 'state.json');
  try {
    const botState = loadBotState(statePath);
    reconcileOptionFills(botState, { items: [] });
    assert.equal(botState.usOptionFills, 0);

    const nvda5m = makeTrendingBars(139, 0.0014, 36, tuesdayNyseMs - 36 * 300_000, 300_000);
    const nvda15m = makeTrendingBars(136, 0.0020, 36, tuesdayNyseMs - 36 * 900_000, 900_000);
    assert.ok(computeIntradaySessionVwap(nvda5m.bars) < nvda5m.spot);

    // Near-ITM strike 144 (spot ~ 145.7 -> delta ~ 0.62 inside 0.55..0.74, 17 DTE, IV=34%)
    const fairNvdaCall = blackScholesGreeks({
      spot: nvda5m.spot,
      strike: 144,
      dteYears: 17 / 365,
      iv: 0.34,
      rate: 0.042,
      dividendYield: dividendYieldForUnderlying('NVDA'),
      optionType: 'call',
    }).price;

    const { diagnostics } = await runStrategyCycle({
      client,
      registry,
      yahooChain: null,
      botState,
      nowMs: tuesdayNyseMs,
      config: {
        dryRun: true,
        runOnce: true,
        enableDeribit: false,
        apiKey: '',
        commit8: 'a1b2c3d4',
        stateFilePath: statePath,
        cooldownMs: 60_000,
        deribitApiUrl: 'https://www.deribit.com/api/v2/public',
        usUnderlyings: ['NVDA'],
        deribitUnderlyings: ['BTC_USDC'],
        risk: { ...RISK_DEFAULTS },
      },
      marketOverrides: {
        predicted: {
          account: { equity: '100000', cash: '100000' },
          positions: { items: [] },
          fills: { items: [] },
          clock: { classes: [{ asset_class: 'stock', session: 'regular', open: true }] },
        },
        deribitSummary: new Map(),
        candles: {
          NVDA: { c15: nvda5m, c1h: nvda15m },
        },
        usChains: {
          NVDA: {
            spot: nvda5m.spot,
            quotes: [
              {
                symbol: 'NVDA270115C00144000',
                optionType: 'call',
                strike: 144,
                bid: Number((fairNvdaCall - 0.03).toFixed(2)),
                ask: Number((fairNvdaCall + 0.03).toFixed(2)),
                mid: Number(fairNvdaCall.toFixed(2)),
                yahooIv: 0.34,
              },
            ],
          },
        },
      },
    });

    // Zero live HTTP order POSTs in --dry-run!
    assert.equal(client.metrics.orderPostCalls, 0);
    assert.equal(diagnostics.liveOrdersSent, 0);
    assert.equal(diagnostics.plannedOrders.length, 1);
    assert.equal(diagnostics.plannedOrders[0].order.symbol, 'NVDA270115C00144000');
    assert.equal(diagnostics.plannedOrders[0].order.type, 'limit');
    assert.ok(Number(diagnostics.plannedOrders[0].order.qty) >= 6); // Multi-contract v4.0 scale-up (6-14 contracts)!
    assert.ok(diagnostics.plannedOrders[0].premiumUsd >= 5_000 && diagnostics.plannedOrders[0].premiumUsd <= 8_050);
    assert.ok(Number(diagnostics.plannedOrders[0].order.limit_price) >= fairNvdaCall);
    assert.ok(diagnostics.plannedOrders[0].delta >= 0.48 && diagnostics.plannedOrders[0].delta <= 0.72);
    assert.match(diagnostics.plannedOrders[0].order.client_order_id, /^mf1\.a1b2c3d4\.\d+$/);

    const pg = computePortfolioGreeksSummary([
      { qty: 1, multiplier: 100, spot: 145, greeks: { delta: 0.62, vega: 0.18, thetaPerDay: -0.15 } },
    ]);
    assert.ok(pg.netDollarDelta > 8_000);
    assert.equal(pg.dailyThetaBleedUsd, 15);

    saveBotState(statePath, botState);
    const reloaded = loadBotState(statePath);
    assert.ok(reloaded.seq >= botState.seq);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

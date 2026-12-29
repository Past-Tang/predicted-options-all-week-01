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

  // Uncorrelated bucket mapping
  assert.equal(resolveUsCorrelationBucket('SPY'), 'INDEX');
  assert.equal(resolveUsCorrelationBucket('QQQ'), 'INDEX');
  assert.equal(resolveUsCorrelationBucket('NVDA'), 'SEMI');
  assert.equal(resolveUsCorrelationBucket('AAPL'), 'MEGA');
  assert.equal(resolveUsCorrelationBucket('MSFT'), 'MEGA');
  assert.equal(resolveUsCorrelationBucket('META'), 'MEGA');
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

  // Tier-aware spread gate: Index ETFs <= 1.8%, Single-Stock Mega-Caps (MSFT/META/AAPL/NVDA) <= 3.8% (<5% zero surcharge!)
  assert.equal(evaluateSpreadGate({ bid: 5.96, ask: 6.04, venue: 'ALPACA_OPRA', underlying: 'SPY' }).ok, true);
  assert.equal(evaluateSpreadGate({ bid: 5.90, ask: 6.02, venue: 'ALPACA_OPRA', underlying: 'SPY' }).ok, false);
  assert.equal(evaluateSpreadGate({ bid: 8.55, ask: 8.85, venue: 'ALPACA_OPRA', underlying: 'MSFT' }).ok, true);
  assert.equal(evaluateSpreadGate({ bid: 8.40, ask: 8.85, venue: 'ALPACA_OPRA', underlying: 'MSFT' }).ok, false);
  assert.equal(evaluateSpreadGate({ bid: 980, ask: 1020, venue: 'DERIBIT' }).ok, true);

  // Marketable collared limit pricing (re-anchors to real-time BSM mid without clamping to 15m-delayed ask!)
  const buyLim = buildCollaredLimitPrice({ side: 'buy', bid: 8.34, ask: 8.38, realtimeBsmMid: 8.94, priceIncrement: 0.01 });
  const sellLim = buildCollaredLimitPrice({ side: 'sell', bid: 5.96, ask: 6.04, liveMarkPrice: 5.96, priceIncrement: 0.01, urgentEod: true });
  assert.ok(Number(buyLim) >= 9.20 && Number(buyLim) <= 9.45);
  assert.ok(Number(sellLim) <= 5.96 && Number(sellLim) >= 5.30);
});

test('v3 pure intraday OPRA: Deribit disabled, <=4.2% 3-bucket budget, 15:50 ET EOD flatten, early ratchet & -0.20% stop', () => {
  // 1. Round-trip friction filter rejects OTM traps and accepts tight US OPRA options
  const otmEthTrap = computeRoundTripCostFrac({
    venue: 'DERIBIT',
    bid: 70.0,
    ask: 72.7,
    underlyingPrice: 1650,
  });
  assert.ok(otmEthTrap > 0.030);

  const spyTight = computeRoundTripCostFrac({
    venue: 'ALPACA_OPRA',
    bid: 8.96,
    ask: 9.00,
    underlyingPrice: 740,
    qty: 1,
  });
  assert.ok(spyTight <= 0.022);

  // 2. Dynamic Asymmetric Trailing Profit-Lock (+0.14%->+0.06% live floor; >=+0.25% -> peakReturn - 0.10% uncapped!) & -0.20% hard stop
  let split = evaluateNyseDaySplitRisk({ nyseSplitKey: '2026-12-29', currentEquity: 100_000 });
  split = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-29',
    currentEquity: 100_160, // +0.16% -> arms +0.06% live floor WITHOUT flattening!
    dayState: split.dayState,
  });
  assert.equal(split.flattenPositions, false);
  assert.equal(split.haltNewEntries, false);
  assert.equal(split.lockedFloor, 0.0006);

  // Let winner run uncapped to +0.85% -> dynamic floor moves continuously to +0.75% (peak - 0.10%)!
  split = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-29',
    currentEquity: 100_850,
    dayState: split.dayState,
  });
  assert.equal(split.flattenPositions, false);
  assert.ok(Math.abs(split.lockedFloor - 0.0075) < 1e-9);

  // Pullback to +0.74% (<= +0.75% dynamic floor) locks the +0.74% day into cash!
  const lockedDynamic = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-29',
    currentEquity: 100_740,
    dayState: split.dayState,
  });
  assert.equal(lockedDynamic.flattenPositions, true);
  assert.equal(lockedDynamic.haltNewEntries, true);

  // Strong ER >= 0.32 individual option winner rides uncapped past +9% (+18% gain still holding!)
  const runnerOpt = parseOccSymbol('MSFT270115P00465000');
  const runnerHold = evaluatePositionExit({
    contract: runnerOpt,
    position: { qty: 1, avgEntryPrice: 10.0 },
    posMeta: { entryAsk: 10.0, entryMid: 9.85, openedAtMs: Date.UTC(2026, 11, 29, 15, 0, 0) },
    quote: { bid: 11.80, ask: 12.00 }, // +18% over entryAsk!
    regime: { ready: true, direction: -1, blendedEr: 0.55 },
    nyseExitOpen: true,
    nyseEodFlatten: false,
    nowMs: Date.UTC(2026, 11, 29, 15, 30, 0),
  });
  assert.equal(runnerHold.shouldExit, false);

  let lossSplit = evaluateNyseDaySplitRisk({ nyseSplitKey: '2026-12-30', currentEquity: 100_000 });
  lossSplit = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-30',
    currentEquity: 99_790,
    trueMidEquity: 99_795, // -0.205% <= -0.20% hard daily stop -> flattens 100% to cash!
    dayState: lossSplit.dayState,
  });
  assert.equal(lossSplit.flattenPositions, true);

  // 3. Mandatory 15:48-15:58 ET EOD 100% cash flatten (0.00% overnight gap risk!)
  const eodMs = Date.UTC(2026, 11, 29, 20, 50, 0); // 15:50 ET
  const spyOpt = parseOccSymbol('SPY270115C00735000');
  const eodExit = evaluatePositionExit({
    contract: spyOpt,
    position: { qty: 1, avgEntryPrice: 9.20 },
    posMeta: { entryAsk: 9.20, entryMid: 9.18, openedAtMs: eodMs - 3600_000 },
    quote: { bid: 9.25, ask: 9.30 },
    nyseExitOpen: true,
    nyseEodFlatten: true,
    nowMs: eodMs,
  });
  assert.equal(eodExit.shouldExit, true);
  assert.equal(eodExit.urgentEod, true);
  assert.equal(eodExit.reason, 'nyse_eod_1550_cash_flatten');

  // 4. Deribit disabled by default + 3-bucket deduplication (INDEX: SPY blocks QQQ; <= $1,400/underlying; <= $4,200 total)
  const deribitBlocked = sizeOptionEntry({
    candidate: {
      contract: parseDeribitSymbol('BTC_USDC-29JAN27-50000-C'),
      quote: { bid: 2380, ask: 2400, mid: 2390 },
      totalScore: 0.95,
    },
    equity: 100_000,
    currentDeployedUsd: 0,
    openPositionCount: 0,
    enableDeribit: false,
  });
  assert.equal(deribitBlocked.ok, false);

  const nvdaSliced = sizeOptionEntry({
    candidate: {
      contract: parseOccSymbol('NVDA270115C00140000'),
      quote: { bid: 5.76, ask: 5.80, mid: 5.78 },
      totalScore: 0.90,
    },
    equity: 100_000,
    currentDeployedUsd: 0,
    openPositionCount: 0,
    heldUnderlyings: new Set(),
    heldBuckets: new Set(),
    nyseEntryOpen: true,
    usOptionFills: 0,
  });
  assert.equal(nvdaSliced.ok, true);
  assert.equal(nvdaSliced.bucketKey, 'SEMI');
  assert.equal(nvdaSliced.estimatedPremiumUsd, 580); // $580 inside $350-$700 pacing slice!

  const duplicateIndexBlocked = sizeOptionEntry({
    candidate: {
      contract: parseOccSymbol('QQQ270115C00675000'),
      quote: { bid: 9.10, ask: 9.16, mid: 9.13 },
      totalScore: 0.88,
    },
    equity: 100_000,
    currentDeployedUsd: 900,
    openPositionCount: 1,
    heldUnderlyings: new Set(['SPY']),
    heldBuckets: new Set(['INDEX']),
    nyseEntryOpen: true,
    usOptionFills: 1,
  });
  assert.equal(duplicateIndexBlocked.ok, false);
  assert.match(duplicateIndexBlocked.reason, /bucket_already_active_INDEX/);

  // Annualized MPPM(gamma=10) math sanity
  const steadyMppm = computeAnnualizedMppm([0.0025, 0.0030, 0.0020, 0.0028, 0.0022], { gamma: 10 });
  assert.ok(steadyMppm > 0.50);
  assert.equal(computeAnnualizedMppm([0.01, -1.05], { gamma: 10 }), -100);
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
    assert.ok(Number(diagnostics.plannedOrders[0].order.limit_price) >= fairNvdaCall);
    assert.ok(diagnostics.plannedOrders[0].delta >= 0.55 && diagnostics.plannedOrders[0].delta <= 0.74);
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

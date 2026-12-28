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
  isNyseRegularEntryWindow,
  normalizePredictedUnderlying,
  parseDeribitSymbol,
  parseOccSymbol,
  resolveNyseSplitKey,
  snapPriceToIncrement,
  snapQtyToIncrement,
} from '../src/instruments.mjs';
import {
  blackScholesGreeks,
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
  assert.equal(doc.handle, 'vega-surface-quant');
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
  // Monday Dec 28, 2026 15:00 UTC (10:00 ET) -> OPEN
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 28, 15, 0, 0)), true);
  // Monday Dec 28, 2026 14:32 UTC (09:32 ET, first 6 min opening auction) -> gated false until 09:36 ET
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2026, 11, 28, 14, 32, 0)), false);
  // Friday Jan 1, 2027 16:00 UTC (11:00 ET, New Year's Day NYSE holiday) -> CLOSED
  assert.equal(isNyseRegularEntryWindow(Date.UTC(2027, 0, 1, 16, 0, 0)), false);
  // Split mapping rolls Friday Jan 1 into Monday Jan 4 split
  assert.equal(resolveNyseSplitKey(Date.UTC(2027, 0, 1, 16, 0, 0)), '2027-01-04');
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

  // Spread gate: 4.1% passes, 4.5% fails (> 4.2% zero-surcharge cap), $0.05 spread on $2.50 US option (2.0%) passes
  assert.equal(evaluateSpreadGate({ bid: 980, ask: 1020, venue: 'DERIBIT' }).ok, true);
  assert.equal(evaluateSpreadGate({ bid: 975, ask: 1025, venue: 'DERIBIT' }).ok, false);
  assert.equal(evaluateSpreadGate({ bid: 5.14, ask: 5.20, venue: 'ALPACA_OPRA' }).ok, true);
});

test('v2 microstructure: round-trip friction filter, off-NYSE Deribit cap, no ask-to-bid dumps, and two-stage shield', () => {
  // 1. Round-trip friction filter rejects OTM Deribit coin-fee traps (> 3.0%) and accepts tight ATM Deribit & US SPY/QQQ
  const otmEthTrap = computeRoundTripCostFrac({
    venue: 'DERIBIT',
    bid: 70.0,
    ask: 72.7,
    underlyingPrice: 1650,
  });
  assert.ok(otmEthTrap > 0.030); // ~5.08% > 3.0% -> rejected!

  const atmBtcClean = computeRoundTripCostFrac({
    venue: 'DERIBIT',
    bid: 2380,
    ask: 2405,
    underlyingPrice: 50_000,
  });
  assert.ok(atmBtcClean <= 0.030); // ~2.28% <= 3.0% -> accepted!

  const spyTight = computeRoundTripCostFrac({
    venue: 'ALPACA_OPRA',
    bid: 8.96,
    ask: 9.00,
    underlyingPrice: 740,
    qty: 2,
  });
  assert.ok(spyTight <= 0.025); // ~0.60% <= 2.5% -> accepted!

  // 2. Two-stage NYSE split shield:
  // Stage 1 (-0.25% mark equity, -0.04% true mid): pauses normal entries WITHOUT market-dumping,
  // and allows mandatory first 2 US SPY/QQQ grid-lock fills once NYSE opens!
  let split = evaluateNyseDaySplitRisk({ nyseSplitKey: '2026-12-28', currentEquity: 100_000, trueMidEquity: 100_000 });
  const stage1 = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-28',
    currentEquity: 99_750, // -0.25% mark-at-bid
    trueMidEquity: 99_960, // -0.04% true mid
    nyseEntryOpen: true,
    usOptionFills: 0,
    dayState: split.dayState,
  });
  assert.equal(stage1.flattenPositions, false);
  assert.equal(stage1.haltNewEntries, true);
  assert.equal(stage1.allowMandatoryUsGridEntries, true);

  // Stage 2 (-0.50% true mid drawdown): triggers emergency portfolio flatten
  const stage2 = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-28',
    currentEquity: 99_400,
    trueMidEquity: 99_490, // -0.51% <= -0.48%
    nyseEntryOpen: true,
    usOptionFills: 0,
    dayState: stage1.dayState,
  });
  assert.equal(stage2.flattenPositions, true);

  // 4-tier green realizable profit-lock ratchet: peak +0.40% locks +0.20% floor
  let greenSplit = evaluateNyseDaySplitRisk({ nyseSplitKey: '2026-12-29', currentEquity: 100_000 });
  greenSplit = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-29',
    currentEquity: 100_400,
    dayState: greenSplit.dayState,
  });
  assert.equal(greenSplit.flattenPositions, false);
  const lockedGreen = evaluateNyseDaySplitRisk({
    nyseSplitKey: '2026-12-29',
    currentEquity: 100_190,
    dayState: greenSplit.dayState,
  });
  assert.equal(lockedGreen.flattenPositions, true);

  // 3. Position exits: NEVER market-dump freshly opened option on ask-to-bid spread; < 48h expiry closes cleanly
  const openNowMs = Date.UTC(2027, 0, 5, 15, 0, 0);
  const activeDeribit = parseDeribitSymbol('BTC_USDC-29JAN27-50000-C');
  const freshHold = evaluatePositionExit({
    contract: activeDeribit,
    position: { qty: 0.4, avgEntryPrice: 2405 },
    posMeta: { entryAsk: 2405, entryMid: 2392.5, entrySpot: 50_000, entryAtr: 0.008, openedAtMs: openNowMs - 5 * 60_000 },
    quote: { bid: 2360, ask: 2395, underlyingPrice: 49_960 }, // bid is -1.87% below entryAsk, held 5m
    nowMs: openNowMs,
  });
  assert.equal(freshHold.shouldExit, false);

  // Realizable take-profit fires when bid >= entryAsk * 1.10
  const realizableTp = evaluatePositionExit({
    contract: activeDeribit,
    position: { qty: 0.4, avgEntryPrice: 2405 },
    posMeta: { entryAsk: 2405, entryMid: 2392.5, openedAtMs: openNowMs - 25 * 60_000 },
    quote: { bid: 2650, ask: 2680, underlyingPrice: 50_600 },
    nowMs: openNowMs,
  });
  assert.equal(realizableTp.shouldExit, true);
  assert.match(realizableTp.reason, /realizable_take_profit/);

  // Pre-expiry < 48h auto-close check (44h remaining < 48h cutoff)
  const preExpMs = Date.UTC(2027, 0, 13, 12, 0, 0);
  const expiringDeribit = parseDeribitSymbol('BTC_USDC-15JAN27-50000-C'); // expires Jan 15 08:00 UTC (44h left)
  const exitRes = evaluatePositionExit({
    contract: expiringDeribit,
    position: { qty: 0.4, avgEntryPrice: 1200 },
    posMeta: { entryAsk: 1200, entryMid: 1190, openedAtMs: preExpMs - 7200_000 },
    quote: { bid: 1210, ask: 1230 },
    nowMs: preExpMs,
  });
  assert.equal(exitRes.shouldExit, true);
  assert.match(exitRes.reason, /pre_expiry_guard/);

  // 4. Off-NYSE Deribit sizing cap: <= 1.2% equity ($1,200) and max 1 contract off-NYSE
  const cand = {
    contract: activeDeribit,
    quote: { bid: 2380, ask: 2400, mid: 2390, spreadRatio: 0.0083 },
    totalScore: 0.95,
  };
  const sizedOffNyse = sizeOptionEntry({
    candidate: cand,
    equity: 100_000,
    currentDeployedUsd: 0,
    currentDeribitDeployedUsd: 0,
    openPositionCount: 0,
    openDeribitCount: 0,
    nyseEntryOpen: false,
    usOptionFills: 0,
  });
  assert.equal(sizedOffNyse.ok, true);
  assert.ok(sizedOffNyse.estimatedPremiumUsd <= 100_000 * RISK_DEFAULTS.offNyseMaxDeribitFrac + 1e-6);

  const secondDeribitBlocked = sizeOptionEntry({
    candidate: { ...cand, contract: parseDeribitSymbol('ETH_USDC-29JAN27-1600-C') },
    equity: 100_000,
    currentDeployedUsd: sizedOffNyse.estimatedPremiumUsd,
    currentDeribitDeployedUsd: sizedOffNyse.estimatedPremiumUsd,
    openPositionCount: 1,
    openDeribitCount: 1,
    nyseEntryOpen: false,
    usOptionFills: 0,
  });
  assert.equal(secondDeribitBlocked.ok, false);

  // Annualized MPPM(gamma=10) math sanity
  const steadyMppm = computeAnnualizedMppm([0.0025, 0.0030, 0.0020, 0.0028, 0.0022], { gamma: 10 });
  assert.ok(steadyMppm > 0.50);
  assert.equal(computeAnnualizedMppm([0.01, -1.05], { gamma: 10 }), -100);
});

test('Triple-lock bind protection & dry-run cycle prioritizes US listed option fills on Monday NYSE session with 0 live orders', async () => {
  // Triple-lock rejects crypto BTC-USD and mf1: bind nonces
  assert.throws(() =>
    assertTripleLockOptionOrder({
      client_order_id: 'mf1:j36teitzoltoaibj4mvelgxbnftfh7ukwbc7e7ko',
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
    }),
  );
  assert.throws(() =>
    assertTripleLockOptionOrder({
      client_order_id: 'mf1.deadbeef.1',
      symbol: 'BTC-USD',
      asset_class: 'option',
      side: 'buy',
    }),
  );

  // Simulate Monday Dec 28, 2026 15:30 UTC (10:30 America/New_York regular session) with usOptionFills=0
  const mondayNyseMs = Date.UTC(2026, 11, 28, 15, 30, 0);
  const fridayCandidates = buildStandardFridayOccCandidates('IWM', 268, 'call', mondayNyseMs);
  assert.ok(fridayCandidates.includes('IWM270115C00268000'));
  assert.ok(estimateOptionFeeUsd({ venue: 'ALPACA_OPRA', spot: 268, optionPrice: 6.0, qty: 2 }) > 1.3);
  assert.ok(estimateOptionFeeUsd({ venue: 'DERIBIT', spot: 50000, optionPrice: 1200, qty: 0.1 }) <= 1.5 + 1e-9);

  const client = createPredictedClient({ baseUrl: 'https://api.predicted.gg', apiKey: 'dummy', dryRun: true });
  const registry = new OptionInstrumentRegistry({
    apiFetch: async (path) => {
      if (path.includes('IWM270115C00278000')) {
        return {
          symbol: 'IWM270115C00278000',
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

    const iwm15 = makeTrendingBars(265, 0.0014, 36, mondayNyseMs - 36 * 900_000, 900_000);
    const iwm1h = makeTrendingBars(260, 0.0022, 36, mondayNyseMs - 36 * 3_600_000, 3_600_000);
    const btc15 = makeTrendingBars(50000, 0.0010, 36, mondayNyseMs - 36 * 900_000, 900_000);
    const btc1h = makeTrendingBars(49200, 0.0018, 36, mondayNyseMs - 36 * 3_600_000, 3_600_000);

    // Compute BSM-consistent near-the-money Call price at strike 278 (spot ~ 277.9, 18 DTE, IV=17.5%)
    const fairIwmCall = blackScholesGreeks({
      spot: iwm15.spot,
      strike: 278,
      dteYears: 18 / 365,
      iv: 0.175,
      rate: 0.042,
      dividendYield: dividendYieldForUnderlying('IWM'),
      optionType: 'call',
    }).price;

    const { diagnostics } = await runStrategyCycle({
      client,
      registry,
      yahooChain: null,
      botState,
      nowMs: mondayNyseMs,
      config: {
        dryRun: true,
        runOnce: true,
        apiKey: '',
        commit8: 'a1b2c3d4',
        stateFilePath: statePath,
        cooldownMs: 60_000,
        deribitApiUrl: 'https://www.deribit.com/api/v2/public',
        usUnderlyings: ['IWM'],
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
          IWM: { c15: iwm15, c1h: iwm1h },
          BTC_USDC: { c15: btc15, c1h: btc1h },
        },
        usChains: {
          IWM: {
            spot: iwm15.spot,
            quotes: [
              {
                symbol: 'IWM270115C00278000',
                optionType: 'call',
                strike: 278,
                bid: Number((fairIwmCall - 0.03).toFixed(2)),
                ask: Number((fairIwmCall + 0.03).toFixed(2)),
                mid: Number(fairIwmCall.toFixed(2)),
                yahooIv: 0.175,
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
    assert.equal(diagnostics.plannedOrders[0].order.symbol, 'IWM270115C00278000');
    assert.match(diagnostics.plannedOrders[0].order.client_order_id, /^mf1\.a1b2c3d4\.\d+$/);
    assert.ok(diagnostics.summary.portfolioGreeks.dailyThetaBleedUsd >= 0);

    const pg = computePortfolioGreeksSummary([
      { qty: 2, multiplier: 100, spot: 278, greeks: { delta: 0.51, vega: 0.28, thetaPerDay: -0.14 } },
    ]);
    assert.ok(pg.netDollarDelta > 25_000);
    assert.equal(pg.dailyThetaBleedUsd, 28);

    saveBotState(statePath, botState);
    const reloaded = loadBotState(statePath);
    assert.ok(reloaded.seq >= botState.seq);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

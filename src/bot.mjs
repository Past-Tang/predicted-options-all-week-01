// Vega Vol Arbitrage — Championship Autonomous US OPRA + Deribit Options Engine
// for predicted-options-all-week-01 (Node 22+, zero external dependencies).
//
// Features:
// - Live contract discovery via GET /v1/instruments (normalizing BTC-USD/ETH-USD & direct OCC O(1) verification)
// - Mandatory NYSE regular-session US option fill grid-lock (`usOptionFills >= 2` on Monday Dec 28, 09:36-15:45 ET)
// - Strictly zero out-of-session US OCC orders (24/7 Deribit BTC_USDC/ETH_USDC outside NYSE hours)
// - Hard zero-surcharge spread gate (`spread / mid <= 0.042`, or `<= $0.06` & `< 4.9%` on US OPRA)
// - Long-only defined-risk single-leg Calls/Puts (`0.38 <= |delta| <= 0.62`, `7 <= DTE <= 40`)
// - Ultra-disciplined MPPM(gamma=10) budget: <= 5.0% total equity ($5,000), <= 1.6% per contract ($1,600), max 4 concurrent
// - Pre-expiry < 36h auto-close, +14% TP / +11%->+7% trail / -14% confirmed SL, 4-tier NYSE split profit-lock ratchet
// - 100% `mf1.<commit8>.<n>` order tagging & Triple-Lock protection of the `mf1:` BTC-USD resting bind order
// - Full `--dry-run` mode guaranteed to send 0 live orders

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  OptionInstrumentRegistry,
  dteDays,
  getNewYorkClockParts,
  hoursToExpiry,
  isNyseEodFlattenWindow,
  isOccOptionSymbol,
  isPrimaryUsGridUnderlying,
  isValidOptionSymbol,
  isNyseRegularEntryWindow,
  isNyseRegularExitWindow,
  parseOptionContract,
  resolveNyseSplitKey,
  resolveUsCorrelationBucket,
  snapQtyToIncrement,
} from './instruments.mjs';
import {
  MAX_ENTRY_SPREAD_RATIO,
  YahooOptionChainClient,
  buildCollaredLimitPrice,
  evaluateSpreadGate,
  fetchDeribitBookSummary,
  fetchDeribitCandles,
  fetchDeribitTicker,
  fetchYahooCandles,
} from './pricing.mjs';
import {
  RISK_DEFAULTS,
  computePortfolioGreeksSummary,
  evaluateNyseDaySplitRisk,
  evaluatePositionExit,
  sizeOptionEntry,
} from './risk.mjs';
import { analyzeUnderlyingRegime, rankOptionCandidates } from './signals.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;
const DEFAULT_US_UNDERLYINGS = ['SPY', 'QQQ', 'IWM', 'NVDA', 'AAPL', 'MSFT', 'META', 'AMD', 'AMZN', 'GOOGL'];
const DEFAULT_DERIBIT_UNDERLYINGS = ['BTC_USDC', 'ETH_USDC'];

/**
 * Triple-Lock assertion guaranteeing we NEVER send an out-of-class order or touch the `mf1:` BTC-USD bind order.
 */
export function assertTripleLockOptionOrder(orderRequest) {
  if (!orderRequest || typeof orderRequest !== 'object') {
    throw new Error('Triple-Lock violation: missing order payload');
  }
  // Lock 1: Asset class purity (`out_of_class_fills === 0`)
  if (orderRequest.asset_class !== 'option') {
    throw new Error(`Triple-Lock violation: forbidden asset_class="${orderRequest.asset_class}" (must be "option")`);
  }
  // Lock 2: Option contract symbol syntax & explicit BTC-USD / ETH-USD spot block
  const sym = String(orderRequest.symbol ?? '').trim().toUpperCase();
  if (sym === 'BTC-USD' || sym === 'ETH-USD' || !isValidOptionSymbol(sym)) {
    throw new Error(`Triple-Lock violation: non-option symbol="${sym}" refused`);
  }
  // Lock 3: Bind nonce isolation (race orders use `mf1.<commit8>.<n>`, NEVER `mf1:<base32>`)
  const cid = String(orderRequest.client_order_id ?? '');
  if (cid.startsWith('mf1:') || !RACE_ORDER_TAG_RE.test(cid)) {
    throw new Error(`Triple-Lock violation: invalid race client_order_id="${cid}"`);
  }
  if (orderRequest.side !== 'buy' && orderRequest.side !== 'sell') {
    throw new Error(`Triple-Lock violation: invalid side="${orderRequest.side}"`);
  }
  if (orderRequest.type !== 'limit' || !(Number(orderRequest.limit_price) > 0)) {
    throw new Error(`Triple-Lock violation: v3 requires collared limit orders with positive limit_price`);
  }
  return true;
}

/** Load persistent bot state from BOT_STATE_FILE safely. */
export function loadBotState(stateFilePath) {
  const initialSeq = Math.floor(Date.now() / 1000);
  const base = {
    version: 3,
    seq: initialSeq,
    totalOptionFills: 0,
    usOptionFills: 0,
    deribitOptionFills: 0,
    ordersSubmitted: 0,
    seenFillIds: [],
    positionsMeta: {},
    nyseDayState: null,
    lastTradeAtByUnderlying: {},
    lastExitAtByUnderlying: {},
    rejectBackoffBySymbol: {},
    updatedAt: new Date().toISOString(),
  };
  if (!stateFilePath || !existsSync(stateFilePath)) {
    return base;
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8'));
    return {
      ...base,
      ...raw,
      seq: Math.max(initialSeq, Number(raw.seq ?? 0)),
      seenFillIds: Array.isArray(raw.seenFillIds) ? raw.seenFillIds.slice(-500) : [],
      positionsMeta: raw.positionsMeta && typeof raw.positionsMeta === 'object' ? raw.positionsMeta : {},
      lastTradeAtByUnderlying:
        raw.lastTradeAtByUnderlying && typeof raw.lastTradeAtByUnderlying === 'object'
          ? raw.lastTradeAtByUnderlying
          : {},
      lastExitAtByUnderlying:
        raw.lastExitAtByUnderlying && typeof raw.lastExitAtByUnderlying === 'object'
          ? raw.lastExitAtByUnderlying
          : {},
      rejectBackoffBySymbol:
        raw.rejectBackoffBySymbol && typeof raw.rejectBackoffBySymbol === 'object'
          ? raw.rejectBackoffBySymbol
          : {},
    };
  } catch {
    return base;
  }
}

/** Atomically persist BOT_STATE_FILE via temp-file rename. */
export function saveBotState(stateFilePath, state) {
  if (!stateFilePath) return;
  mkdirSync(dirname(stateFilePath), { recursive: true });
  const payload = {
    ...state,
    seenFillIds: Array.isArray(state.seenFillIds) ? state.seenFillIds.slice(-500) : [],
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${stateFilePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, stateFilePath);
}

/** Reconcile persistent fill counters (`usOptionFills`, `totalOptionFills`) against live GET /v1/fills. */
export function reconcileOptionFills(botState, fillsDoc) {
  const items = Array.isArray(fillsDoc?.items) ? fillsDoc.items : Array.isArray(fillsDoc) ? fillsDoc : [];
  if (items.length === 0) return botState;

  const seen = new Set(botState.seenFillIds ?? []);
  let usCount = Number(botState.usOptionFills ?? 0);
  let deribitCount = Number(botState.deribitOptionFills ?? 0);

  // Also count directly from full items snapshot when smaller than pagination window
  let snapshotUs = 0;
  let snapshotDeribit = 0;

  for (const fill of items) {
    const sym = String(fill.symbol ?? '').toUpperCase();
    const cls = String(fill.asset_class ?? '');
    if (cls !== 'option' && !isValidOptionSymbol(sym)) continue;
    const isUs = isOccOptionSymbol(sym);
    if (isUs) snapshotUs += 1;
    else snapshotDeribit += 1;

    const fid = String(fill.id ?? fill.fill_id ?? `${sym}:${fill.created_at ?? fill.seq ?? ''}`);
    if (fid && !seen.has(fid)) {
      seen.add(fid);
      if (isUs) usCount += 1;
      else deribitCount += 1;
    }
  }

  botState.usOptionFills = Math.max(usCount, snapshotUs);
  botState.deribitOptionFills = Math.max(deribitCount, snapshotDeribit);
  botState.totalOptionFills = botState.usOptionFills + botState.deribitOptionFills;
  botState.seenFillIds = [...seen].slice(-500);
  return botState;
}

export function createPredictedClient({ baseUrl, apiKey, dryRun = false }) {
  const cleanBase = (baseUrl || 'https://api.predicted.gg').replace(/\/+$/, '');
  const metrics = { getCalls: 0, orderPostCalls: 0 };

  async function apiGet(path) {
    if (!apiKey) return null;
    metrics.getCalls += 1;
    const res = await fetch(`${cleanBase}${path}`, {
      method: 'GET',
      signal: AbortSignal.timeout(25_000),
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} GET ${path}: ${text.slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  async function submitOptionOrder(orderRequest) {
    assertTripleLockOptionOrder(orderRequest);
    if (dryRun) {
      return {
        dryRun: true,
        order: {
          id: 'dryrun_ord_0',
          ...orderRequest,
          status: 'simulated_dry_run',
        },
      };
    }
    if (!apiKey) {
      throw new Error('CT_API_KEY is required for live order submission');
    }
    metrics.orderPostCalls += 1;
    const res = await fetch(`${cleanBase}/v1/orders`, {
      method: 'POST',
      signal: AbortSignal.timeout(25_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(orderRequest),
    });
    const text = await res.text();
    if (!res.ok) {
      let errorDoc = null;
      try {
        errorDoc = text ? JSON.parse(text) : null;
      } catch {
        errorDoc = null;
      }
      const err = new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 320)}`);
      err.status = res.status;
      err.errorDoc = errorDoc;
      throw err;
    }
    return JSON.parse(text);
  }

  async function cancelOptionOrder(order) {
    const cid = String(order?.client_order_id ?? '');
    const sym = String(order?.symbol ?? '').toUpperCase();
    // Triple-Lock: NEVER cancel or touch the resting mf1: BTC-USD bind order!
    if (cid.startsWith('mf1:') || sym === 'BTC-USD' || sym === 'ETH-USD' || !isValidOptionSymbol(sym)) {
      throw new Error(`Triple-Lock violation: refusing to cancel protected order cid="${cid}" sym="${sym}"`);
    }
    if (dryRun || !apiKey || !order?.id) return { dryRun: true };
    const res = await fetch(`${cleanBase}/v1/orders/${encodeURIComponent(order.id)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
    });
    if (!res.ok && res.status !== 409 && res.status !== 404) {
      const text = await res.text();
      throw new Error(`HTTP ${res.status} DELETE /v1/orders/${order.id}: ${text.slice(0, 200)}`);
    }
    return { cancelled: true, id: order.id };
  }

  return { apiGet, submitOptionOrder, cancelOptionOrder, metrics };
}

/**
 * Submit an option order with automatic single-retry downsizing (`max_qty * 0.88`) on HTTP 422 `volume_cap`.
 */
export async function submitWithVolumeCapAdaptation({ client, botState, commit8, orderReq, contract }) {
  try {
    const res = await client.submitOptionOrder(orderReq);
    return { res, finalOrderReq: orderReq, downsized: false };
  } catch (err) {
    const details = err?.errorDoc?.details;
    if (err?.status === 422 && details?.reason === 'volume_cap') {
      const maxQty = Number(details.max_qty ?? 0);
      const adaptedQty =
        maxQty > 0
          ? snapQtyToIncrement(maxQty * 0.88, contract.minQty, contract.qtyIncrement, contract.qtyDecimals)
          : null;
      if (adaptedQty && Number(adaptedQty) >= contract.minQty && Number(adaptedQty) < Number(orderReq.qty)) {
        botState.seq += 1;
        const retryReq = {
          ...orderReq,
          client_order_id: `mf1.${commit8}.${botState.seq}`,
          qty: adaptedQty,
        };
        const res = await client.submitOptionOrder(retryReq);
        return { res, finalOrderReq: retryReq, downsized: true };
      }
      err.shortBackoffMs = 90_000;
    }
    throw err;
  }
}

/**
 * Execute one complete evaluation, risk-management, and execution cycle of Vega Vol Arbitrage.
 */
export async function runStrategyCycle({
  client,
  registry,
  yahooChain,
  botState,
  config,
  nowMs = Date.now(),
  marketOverrides = null,
}) {
  const actions = [];
  const diagnostics = {
    timestamp: new Date(nowMs).toISOString(),
    dryRun: config.dryRun,
    liveOrdersSent: 0,
    plannedOrders: [],
    skippedReasons: [],
  };

  // 1. Fetch live account, positions, fills, open orders, and venue clock
  const [accountDoc, positionsDoc, fillsDoc, clockDoc, openOrdersDoc] = marketOverrides?.predicted
    ? [
        marketOverrides.predicted.account,
        marketOverrides.predicted.positions,
        marketOverrides.predicted.fills,
        marketOverrides.predicted.clock,
        marketOverrides.predicted.orders ?? { items: [] },
      ]
    : config.apiKey
      ? await Promise.all([
          client.apiGet('/v1/account'),
          client.apiGet('/v1/positions'),
          client.apiGet('/v1/fills?limit=200').catch(() => ({ items: [] })),
          client.apiGet('/v1/clock').catch(() => null),
          client.apiGet('/v1/orders').catch(() => ({ items: [] })),
        ])
      : [
          { equity: '100000', cash: '100000' },
          { items: [] },
          { items: [] },
          null,
          { items: [] },
        ];

  const equity = Number(accountDoc?.equity ?? 100_000);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity from /v1/account: ${accountDoc?.equity}`);
  }

  reconcileOptionFills(botState, fillsDoc);

  // Cancel any stale unfilled option limit orders from prior cycle (NEVER touching the mf1: BTC-USD bind order!)
  for (const ord of openOrdersDoc?.items ?? []) {
    const cid = String(ord?.client_order_id ?? '');
    const sym = String(ord?.symbol ?? '').toUpperCase();
    const st = String(ord?.status ?? '');
    if (cid.startsWith('mf1:') || sym === 'BTC-USD' || ord?.asset_class !== 'option') continue;
    if (st === 'accepted' || st === 'open' || st === 'partially_filled') {
      await client.cancelOptionOrder(ord).catch(() => null);
    }
  }

  const nyClock = getNewYorkClockParts(nowMs);
  const nyseSplitKey = resolveNyseSplitKey(nowMs);
  const nyseEntryOpen = isNyseRegularEntryWindow(nowMs, clockDoc);
  const nyseExitOpen = isNyseRegularExitWindow(nowMs, clockDoc);
  const nyseEodFlatten = isNyseEodFlattenWindow(nowMs, clockDoc);

  // 2. Parse open option positions
  const rawPositions = Array.isArray(positionsDoc?.items) ? positionsDoc.items : [];
  const openPositions = [];
  for (const p of rawPositions) {
    const qty = Number(p.qty ?? 0);
    if (!(qty > 0)) continue;
    const contract = parseOptionContract(p.symbol);
    if (!contract) continue;
    openPositions.push({
      symbol: contract.symbol,
      contract,
      qty,
      qtyText: String(p.qty),
      avgEntryPrice: Number(p.avg_entry_price ?? p.entry_price ?? p.cost_basis_per_unit ?? 0) || null,
      markPrice: Number(p.mark_price ?? 0) || null,
      marketValueUsd: Math.abs(Number(p.market_value ?? 0)) || null,
    });
  }

  // 3. Pure Intraday US OPRA default: fetch Deribit ONLY when ENABLE_DERIBIT=true or holding a legacy Deribit contract
  const holdingDeribit = openPositions.some((p) => p.contract.venue === 'DERIBIT');
  const deribitSummary =
    config.enableDeribit || holdingDeribit
      ? (marketOverrides?.deribitSummary ??
          (await fetchDeribitBookSummary(config.deribitApiUrl).catch((err) => {
            diagnostics.skippedReasons.push(`deribit_summary_err:${err.message}`);
            return new Map();
          })))
      : new Map();

  const regimes = new Map();
  const usPriorityMode = nyseEntryOpen && botState.usOptionFills < config.risk.targetUsMinFills;

  if (config.enableDeribit || holdingDeribit) {
    for (const u of config.deribitUnderlyings) {
      const perp = u.startsWith('BTC') ? 'BTC_USDC-PERPETUAL' : 'ETH_USDC-PERPETUAL';
      try {
        const [c15, c1h] = marketOverrides?.candles?.[u]
          ? [marketOverrides.candles[u].c15, marketOverrides.candles[u].c1h]
          : await Promise.all([
              fetchDeribitCandles(perp, { resolution: '15', lookbackHours: 24, deribitUrl: config.deribitApiUrl }),
              fetchDeribitCandles(perp, { resolution: '60', lookbackHours: 72, deribitUrl: config.deribitApiUrl }),
            ]);
        regimes.set(
          u.startsWith('BTC') ? 'BTC-USD' : 'ETH-USD',
          analyzeUnderlyingRegime({
            underlying: u.startsWith('BTC') ? 'BTC-USD' : 'ETH-USD',
            venue: 'DERIBIT',
            bars15m: c15.bars,
            bars1h: c1h.bars,
            usPriorityMode: false,
          }),
        );
      } catch (err) {
        diagnostics.skippedReasons.push(`deribit_candles_${u}:${err.message}`);
      }
    }
  }

  // Analyze US OPRA underlying regimes (VWAP + Kaufman ER >= 0.30 + multi-EMA)
  const holdingUs = openPositions.some((p) => p.contract.venue === 'ALPACA_OPRA');
  if (nyseEntryOpen || nyseExitOpen || holdingUs || config.dryRun) {
    for (const sym of config.usUnderlyings) {
      try {
        const [c15, c1h] = marketOverrides?.candles?.[sym]
          ? [marketOverrides.candles[sym].c15, marketOverrides.candles[sym].c1h]
          : await Promise.all([
              fetchYahooCandles(sym, { interval: '5m', range: '2d' }),
              fetchYahooCandles(sym, { interval: '15m', range: '5d' }),
            ]);
        regimes.set(
          sym,
          analyzeUnderlyingRegime({
            underlying: sym,
            venue: 'ALPACA_OPRA',
            bars15m: c15.bars,
            bars1h: c1h.bars,
            usPriorityMode,
          }),
        );
      } catch (err) {
        diagnostics.skippedReasons.push(`yahoo_candles_${sym}:${err.message}`);
      }
    }
  }

  const usChainsCache = new Map();
  async function getUsChainCached(underlying) {
    if (usChainsCache.has(underlying)) return usChainsCache.get(underlying);
    const data = marketOverrides?.usChains?.[underlying]
      ? marketOverrides.usChains[underlying]
      : await yahooChain.fetchOptionChain(underlying, { minDte: 5, maxDte: 30, nowMs });
    usChainsCache.set(underlying, data);
    return data;
  }

  // 4. Resolve live quotes on open positions FIRST to compute true mid-valued equity
  const openQuotesBySymbol = new Map();
  let halfSpreadCushionUsd = 0;
  for (const pos of openPositions) {
    let quote = null;
    if (pos.contract.venue === 'DERIBIT') {
      quote =
        marketOverrides?.tickers?.[pos.symbol] ??
        (await fetchDeribitTicker(pos.symbol, config.deribitApiUrl).catch(() => deribitSummary.get(pos.symbol) ?? null));
    } else if (nyseExitOpen || config.dryRun) {
      const chain = await getUsChainCached(pos.contract.underlying).catch(() => ({ quotes: [] }));
      quote = chain.quotes.find((q) => q.symbol === pos.symbol) ?? null;
    }
    if (quote && quote.bid > 0 && quote.mid >= quote.bid) {
      openQuotesBySymbol.set(pos.symbol, quote);
      halfSpreadCushionUsd += (quote.mid - quote.bid) * pos.qty * pos.contract.multiplier;
    }
  }
  const trueMidEquity = equity + halfSpreadCushionUsd;

  // 5. Evaluate Intraday NYSE-day split profit-lock ratchet & -0.20% (-$200) hard daily stop
  const splitRisk = evaluateNyseDaySplitRisk({
    nyseSplitKey,
    currentEquity: equity,
    trueMidEquity,
    dayState: botState.nyseDayState,
    cfg: config.risk,
  });
  botState.nyseDayState = splitRisk.dayState;

  // 6. LIFECYCLE EXIT PASS: 15:48-15:58 ET 100% EOD cash flatten, +9% TP / +6.5%->+3.5% trail, -12% mid / 1.15*ATR stop
  let currentDeployedUsd = 0;
  let currentDeribitDeployedUsd = 0;
  let activePositionCount = 0;
  let activeDeribitCount = 0;
  const heldUnderlyings = new Set();
  const heldBuckets = new Set();

  const portfolioGreekItems = [];
  for (const pos of openPositions) {
    const quote = openQuotesBySymbol.get(pos.symbol) ?? null;

    const posMeta = botState.positionsMeta[pos.symbol] ?? {};
    const exitEval = evaluatePositionExit({
      contract: pos.contract,
      position: pos,
      posMeta,
      quote,
      regime: regimes.get(pos.contract.underlying) ?? null,
      nyseExitOpen,
      nyseEodFlatten,
      forceDayFlatten: splitRisk.flattenPositions,
      forceDayReason: splitRisk.reason,
      cfg: config.risk,
      nowMs,
    });

    if (exitEval.updatedMeta) {
      botState.positionsMeta[pos.symbol] = exitEval.updatedMeta;
    }

    if (exitEval.shouldExit) {
      const closeQty =
        snapQtyToIncrement(
          pos.qty,
          pos.contract.minQty,
          pos.contract.qtyIncrement,
          pos.contract.qtyDecimals,
        ) ?? pos.qtyText;

      const fallbackBid = pos.markPrice ?? quote?.bid ?? pos.avgEntryPrice ?? 0.05;
      const fallbackAsk = Math.max(fallbackBid, quote?.ask ?? fallbackBid * 1.02);
      const sellLimitPrice = buildCollaredLimitPrice({
        side: 'sell',
        bid: Math.max(0.01, fallbackBid),
        ask: fallbackAsk,
        liveMarkPrice: pos.markPrice,
        priceIncrement: pos.contract.priceIncrement,
        urgentEod: Boolean(exitEval.urgentEod),
      });

      const verified = await registry.verifySymbolLive(pos.symbol, { forceRefresh: true, nowMs });
      if (verified && !verified.tradable && !config.dryRun) {
        diagnostics.skippedReasons.push(`exit_deferred_not_tradable:${pos.symbol}`);
      } else if (sellLimitPrice) {
        botState.seq += 1;
        const orderReq = {
          client_order_id: `mf1.${config.commit8}.${botState.seq}`,
          symbol: pos.symbol,
          asset_class: 'option',
          side: 'sell',
          type: 'limit',
          limit_price: sellLimitPrice,
          qty: closeQty,
          position_effect: 'close',
          time_in_force: 'day',
        };
        try {
          const { res, finalOrderReq } = await submitWithVolumeCapAdaptation({
            client,
            botState,
            commit8: config.commit8,
            orderReq,
            contract: pos.contract,
          });
          if (!config.dryRun) {
            diagnostics.liveOrdersSent += 1;
            botState.ordersSubmitted += 1;
            if (Number(finalOrderReq.qty) >= pos.qty - 1e-9) {
              botState.lastExitAtByUnderlying[pos.contract.underlying] = nowMs;
              delete botState.positionsMeta[pos.symbol];
            }
          }
          diagnostics.plannedOrders.push({ action: 'EXIT', reason: exitEval.reason, order: finalOrderReq });
          actions.push({ type: 'exit', reason: exitEval.reason, order: finalOrderReq, response: res });
          continue;
        } catch (err) {
          botState.rejectBackoffBySymbol[pos.symbol] = nowMs + (err.shortBackoffMs ?? 10 * 60_000);
          diagnostics.skippedReasons.push(`exit_err_${pos.symbol}:${err.message}`);
        }
      }
    }

    const unitMid = quote?.mid ?? pos.markPrice ?? pos.avgEntryPrice ?? 0;
    const posUsd = Math.max(0, pos.marketValueUsd ?? pos.qty * unitMid * pos.contract.multiplier);
    currentDeployedUsd += posUsd;
    activePositionCount += 1;
    if (pos.contract.venue === 'DERIBIT') {
      activeDeribitCount += 1;
      currentDeribitDeployedUsd += posUsd;
    }
    heldUnderlyings.add(pos.contract.underlying);
    heldBuckets.add(
      pos.contract.venue === 'ALPACA_OPRA'
        ? resolveUsCorrelationBucket(pos.contract.underlying)
        : `CRYPTO:${pos.contract.underlying}`,
    );

    const posSpot = quote?.underlyingPrice ?? regimes.get(pos.contract.underlying)?.spot ?? pos.contract.strike;
    if (quote?.greeks && Number.isFinite(quote.greeks.delta)) {
      portfolioGreekItems.push({
        qty: pos.qty,
        multiplier: pos.contract.multiplier,
        spot: posSpot,
        greeks: {
          delta: quote.greeks.delta,
          vega: quote.greeks.vega ?? 0,
          thetaPerDay: quote.greeks.theta ?? 0,
        },
      });
    }
  }

  // 7. ENTRY PASS: Skip new entries during EOD flatten window or once NYSE split profit-lock / -0.20% daily stop triggers
  if (nyseEodFlatten) {
    diagnostics.skippedReasons.push('nyse_eod_1548_flatten_window_no_entries');
    return { diagnostics, actions, equity, trueMidEquity, nyseSplitKey, nyseEntryOpen };
  }

  if (splitRisk.haltNewEntries) {
    diagnostics.skippedReasons.push(`nyse_split_halted:${splitRisk.reason}`);
    diagnostics.summary = {
      equity,
      trueMidEquity: Number(trueMidEquity.toFixed(2)),
      nyseSplitKey,
      nyseEntryOpen,
      enableDeribit: config.enableDeribit,
      splitShield: splitRisk.reason,
      usOptionFills: botState.usOptionFills,
      totalOptionFills: botState.totalOptionFills,
      deployedUsd: Number(currentDeployedUsd.toFixed(2)),
      openPositions: activePositionCount,
    };
    return { diagnostics, actions, equity, trueMidEquity, nyseSplitKey, nyseEntryOpen };
  }

  if (activePositionCount >= config.risk.maxConcurrentPositions) {
    diagnostics.skippedReasons.push('max_concurrent_buckets_full');
    return { diagnostics, actions, equity, trueMidEquity, nyseSplitKey, nyseEntryOpen };
  }

  const maxContractBudgetUsd = equity * config.risk.maxPerContractFrac; // ~$8,000 per underlying (6-14 contracts!)
  const allRankedCandidates = [];

  // 7A. PURE INTRADAY US OPRA DISCOVERY (`09:45-15:45 America/New_York` ONLY!)
  if (nyseEntryOpen) {
    for (const sym of config.usUnderlyings) {
      const bucket = resolveUsCorrelationBucket(sym);
      if (heldUnderlyings.has(sym) || heldBuckets.has(bucket)) continue;

      const lastEntryTs = Number(botState.lastTradeAtByUnderlying[sym] ?? 0);
      const lastExitTs = Number(botState.lastExitAtByUnderlying[sym] ?? 0);
      if (nowMs - lastEntryTs < config.cooldownMs) continue;
      if (nowMs - lastExitTs < config.risk.postExitCooldownMs) {
        diagnostics.skippedReasons.push(`post_exit_40m_cooldown:${sym}`);
        continue;
      }

      const regime = regimes.get(sym);
      if (!regime?.ready || regime.direction === 0) continue;

      try {
        const chain = await getUsChainCached(sym);
        const rawCandidates = [];
        for (const q of chain.quotes) {
          if (Number(botState.rejectBackoffBySymbol[q.symbol] ?? 0) > nowMs) continue;
          const parsed = parseOptionContract(q.symbol);
          if (!parsed) continue;
          rawCandidates.push({
            contract: parsed,
            quote: {
              ...q,
              chainSpot: chain.spot ?? regime.spot,
              underlyingPrice: regime.spot ?? chain.spot,
            },
          });
        }

        const topForSym = rankOptionCandidates({
          candidates: rawCandidates,
          regime,
          maxContractBudgetUsd,
          usPriorityMode,
          maxEntrySpreadRatio: null,
          nowMs,
        }).slice(0, 5);

        for (const cand of topForSym) {
          const liveInst = await registry.verifySymbolLive(cand.contract.symbol, { nowMs });
          if (!liveInst || liveInst.status !== 'active' || liveInst.closeOnly) continue;
          if (!liveInst.tradable && !config.dryRun) continue;
          allRankedCandidates.push({ ...cand, contract: liveInst });
          break;
        }
      } catch (err) {
        diagnostics.skippedReasons.push(`us_discovery_${sym}:${err.message}`);
      }
    }
  } else {
    diagnostics.skippedReasons.push(
      `us_opra_intraday_only_0945_1545_ET(ny=${nyClock.weekday}_${nyClock.dateStr}_${String(nyClock.hour).padStart(2, '0')}:${String(nyClock.minute).padStart(2, '0')}_ET)`,
    );
  }

  // 7B. DERIBIT CRYPTO OPTIONS (STRICTLY DISABLED BY DEFAULT IN v3: `ENABLE_DERIBIT=false`)
  if (config.enableDeribit) {
    for (const u of config.deribitUnderlyings) {
      const normU = u.startsWith('BTC') ? 'BTC-USD' : 'ETH-USD';
      if (heldUnderlyings.has(normU)) continue;
      const lastTs = Number(botState.lastTradeAtByUnderlying[normU] ?? 0);
      const lastExitTs = Number(botState.lastExitAtByUnderlying[normU] ?? 0);
      if (nowMs - lastTs < config.cooldownMs || nowMs - lastExitTs < config.risk.postExitCooldownMs) continue;

      const regime = regimes.get(normU);
      if (!regime?.ready || regime.direction === 0) continue;

      try {
        const listed = await registry.listByUnderlying(u, { maxPages: 2, nowMs });
        const preCandidates = [];
        for (const contract of listed) {
          if (contract.optionType !== regime.desiredOptionType) continue;
          const dte = dteDays(contract.expiryMs, nowMs);
          if (hoursToExpiry(contract.expiryMs, nowMs) < 48 || dte < 7 || dte > 40) continue;
          const sumQuote = deribitSummary.get(contract.symbol);
          if (!sumQuote) continue;
          const spr = evaluateSpreadGate({ bid: sumQuote.bid, ask: sumQuote.ask, venue: 'DERIBIT' });
          if (!spr.ok) continue;
          if (contract.minQty * spr.ask * contract.multiplier > maxContractBudgetUsd) continue;
          preCandidates.push({ contract, quote: sumQuote });
        }

        const preRanked = rankOptionCandidates({
          candidates: preCandidates,
          regime,
          maxContractBudgetUsd,
          usPriorityMode: false,
          maxEntrySpreadRatio: MAX_ENTRY_SPREAD_RATIO,
          nowMs,
        }).slice(0, 3);

        const tickerVerified = [];
        for (const pre of preRanked) {
          const tk =
            marketOverrides?.tickers?.[pre.contract.symbol] ??
            (await fetchDeribitTicker(pre.contract.symbol, config.deribitApiUrl).catch(() => null));
          if (tk) tickerVerified.push({ contract: pre.contract, quote: tk });
        }

        const finalDeribit = rankOptionCandidates({
          candidates: tickerVerified,
          regime,
          maxContractBudgetUsd,
          usPriorityMode: false,
          maxEntrySpreadRatio: MAX_ENTRY_SPREAD_RATIO,
          nowMs,
        });

        if (finalDeribit.length > 0) {
          const best = finalDeribit[0];
          const liveInst = await registry.verifySymbolLive(best.contract.symbol, { nowMs });
          if (liveInst && liveInst.status === 'active' && !liveInst.closeOnly && (liveInst.tradable || config.dryRun)) {
            allRankedCandidates.push({ ...best, contract: liveInst });
          }
        }
      } catch (err) {
        diagnostics.skippedReasons.push(`deribit_discovery_${u}:${err.message}`);
      }
    }
  }

  allRankedCandidates.sort((a, b) => b.totalScore - a.totalScore);

  const minScoreThreshold = 0.50;

  // Submit up to 3 high-conviction uncorrelated multi-contract entries per cycle (up to 4 concurrent positions)
  let entriesThisCycle = 0;
  for (const cand of allRankedCandidates) {
    if (entriesThisCycle >= 3 || activePositionCount >= config.risk.maxConcurrentPositions) break;
    if (cand.totalScore < minScoreThreshold) continue;
    if (cand.contract.venue === 'ALPACA_OPRA' && !nyseEntryOpen) continue;

    const sizing = sizeOptionEntry({
      candidate: cand,
      equity,
      currentDeployedUsd,
      openPositionCount: activePositionCount,
      heldUnderlyings,
      heldBuckets,
      enableDeribit: config.enableDeribit,
      cfg: config.risk,
    });

    if (!sizing.ok) {
      diagnostics.skippedReasons.push(`size_skip_${cand.contract.symbol}:${sizing.reason}`);
      continue;
    }

    const currGreeks = computePortfolioGreeksSummary(portfolioGreekItems);
    const addedThetaBleed =
      sizing.qtyNum * cand.contract.multiplier * Math.max(0, -(cand.greeks.thetaPerDay ?? 0));
    if (currGreeks.dailyThetaBleedUsd + addedThetaBleed > equity * config.risk.maxDailyThetaBleedFrac) {
      diagnostics.skippedReasons.push(`theta_cap_skip_${cand.contract.symbol}`);
      continue;
    }

    const buyLimitPrice = buildCollaredLimitPrice({
      side: 'buy',
      bid: cand.quote.bid,
      ask: cand.quote.ask,
      realtimeBsmMid: cand.realtimeBsmMid,
      priceIncrement: cand.contract.priceIncrement,
    });
    if (!buyLimitPrice) continue;

    botState.seq += 1;
    const orderReq = {
      client_order_id: `mf1.${config.commit8}.${botState.seq}`,
      symbol: cand.contract.symbol,
      asset_class: 'option',
      side: 'buy',
      type: 'limit',
      limit_price: buyLimitPrice,
      qty: sizing.qtyText,
      position_effect: 'open',
      time_in_force: 'day',
    };

    try {
      const { res, finalOrderReq, downsized } = await submitWithVolumeCapAdaptation({
        client,
        botState,
        commit8: config.commit8,
        orderReq,
        contract: cand.contract,
      });
      const finalQtyNum = Number(finalOrderReq.qty);
      const finalPremiumUsd = finalQtyNum * cand.quote.ask * cand.contract.multiplier;
      const candRegime = regimes.get(cand.contract.underlying);

      if (!config.dryRun) {
        diagnostics.liveOrdersSent += 1;
        botState.ordersSubmitted += 1;
        botState.lastTradeAtByUnderlying[cand.contract.underlying] = nowMs;
        botState.positionsMeta[cand.contract.symbol] = {
          entryAsk: cand.quote.ask,
          entryBid: cand.quote.bid,
          entryMid: cand.quote.mid,
          entrySpot: cand.spot,
          entryAtr: candRegime?.atr15 ?? 0.006,
          openedAtMs: nowMs,
          peakBidToAskMult: cand.quote.bid / cand.quote.ask,
          venue: cand.contract.venue,
        };
      }

      currentDeployedUsd += finalPremiumUsd;
      activePositionCount += 1;
      if (cand.contract.venue === 'DERIBIT') {
        activeDeribitCount += 1;
        currentDeribitDeployedUsd += finalPremiumUsd;
      }
      heldUnderlyings.add(cand.contract.underlying);
      if (sizing.bucketKey) heldBuckets.add(sizing.bucketKey);
      entriesThisCycle += 1;
      portfolioGreekItems.push({
        qty: finalQtyNum,
        multiplier: cand.contract.multiplier,
        spot: cand.spot,
        greeks: cand.greeks,
      });

      diagnostics.plannedOrders.push({
        action: 'ENTER_LONG',
        bucket: sizing.bucketKey,
        downsized,
        score: Number(cand.totalScore.toFixed(4)),
        spreadPct: Number((cand.quote.spreadRatio * 100).toFixed(2)),
        roundTripCostPct: Number(((cand.roundTripCostFrac ?? 0) * 100).toFixed(2)),
        delta: Number(cand.greeks.delta.toFixed(3)),
        ivPct: Number((cand.iv * 100).toFixed(1)),
        premiumUsd: Number(finalPremiumUsd.toFixed(2)),
        order: finalOrderReq,
      });
      actions.push({ type: 'entry', candidate: cand, sizing, order: finalOrderReq, response: res });
    } catch (err) {
      botState.rejectBackoffBySymbol[cand.contract.symbol] = nowMs + (err.shortBackoffMs ?? 10 * 60_000);
      diagnostics.skippedReasons.push(`entry_err_${cand.contract.symbol}:${err.message}`);
    }
  }

  const portfolioGreeks = computePortfolioGreeksSummary(portfolioGreekItems);
  diagnostics.summary = {
    equity,
    trueMidEquity: Number(trueMidEquity.toFixed(2)),
    splitShield: splitRisk.reason,
    nyseSplitKey,
    nyseEntryOpen,
    nyseEodFlatten,
    enableDeribit: config.enableDeribit,
    usOptionFills: botState.usOptionFills,
    totalOptionFills: botState.totalOptionFills,
    deployedUsd: Number(currentDeployedUsd.toFixed(2)),
    deployedPct: Number(((currentDeployedUsd / equity) * 100).toFixed(2)),
    cashBufferPct: Number((100 - (currentDeployedUsd / equity) * 100).toFixed(2)),
    openPositions: activePositionCount,
    activeBuckets: [...heldBuckets],
    portfolioGreeks,
    candidatesEvaluated: allRankedCandidates.length,
    regimes: Object.fromEntries(
      [...regimes.entries()].map(([k, r]) => [
        k,
        r.ready
          ? {
              dir: r.direction,
              conv: Number(r.conviction.toFixed(3)),
              vwap: r.sessionVwap ? Number(r.sessionVwap.toFixed(2)) : null,
              rvPct: Number((r.rvComposite * 100).toFixed(1)),
              er: Number(r.blendedEr.toFixed(2)),
            }
          : { ready: false },
      ]),
    ),
  };

  return { diagnostics, actions, equity, trueMidEquity, nyseSplitKey, nyseEntryOpen };
}

export function parseCliConfig(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run') || env.DRY_RUN === '1';
  const runOnce = argv.includes('--once') || dryRun || env.ONCE === '1';
  const baseUrl = env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = env.CT_API_KEY?.trim() || '';
  const commit8Raw = env.RACE_COMMIT8?.trim() || (dryRun ? '00000000' : '');
  const enableDeribit = env.ENABLE_DERIBIT === 'true' || env.ENABLE_DERIBIT === '1';

  if (!dryRun && !apiKey) {
    throw new Error('Missing required environment variable CT_API_KEY for live execution');
  }
  if (!COMMIT8_RE.test(commit8Raw)) {
    throw new Error('RACE_COMMIT8 must be 8 hexadecimal characters from your submitted commit SHA');
  }

  const stateFilePath = resolve(env.BOT_STATE_FILE?.trim() || '.bot-state.json');
  const pollSec = Math.max(15, Number(env.POLL_INTERVAL_SEC ?? '60'));
  const cooldownMs = Math.max(60_000, Number(env.UNDERLYING_COOLDOWN_SEC ?? '600') * 1000);
  const deribitApiUrl = env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public';

  const usUnderlyings = (env.US_UNDERLYINGS ?? DEFAULT_US_UNDERLYINGS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const deribitUnderlyings = (env.DERIBIT_UNDERLYINGS ?? DEFAULT_DERIBIT_UNDERLYINGS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  return {
    dryRun,
    runOnce,
    enableDeribit,
    baseUrl,
    apiKey,
    commit8: commit8Raw.toLowerCase(),
    stateFilePath,
    pollSec,
    cooldownMs,
    deribitApiUrl,
    usUnderlyings,
    deribitUnderlyings,
    risk: { ...RISK_DEFAULTS },
  };
}

async function main() {
  const config = parseCliConfig();
  const botState = loadBotState(config.stateFilePath);
  const client = createPredictedClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    dryRun: config.dryRun,
  });
  const registry = new OptionInstrumentRegistry({ apiFetch: config.apiKey ? client.apiGet : null });
  const yahooChain = new YahooOptionChainClient();

  console.log(
    `[Vega Intraday OPRA v4.0] starting (dryRun=${config.dryRun}, once=${config.runOnce}, enableDeribit=${config.enableDeribit}, commit8=${config.commit8}, stateFile=${config.stateFilePath})`,
  );

  while (true) {
    try {
      const { diagnostics } = await runStrategyCycle({
        client,
        registry,
        yahooChain,
        botState,
        config,
      });

      if (!config.dryRun) {
        saveBotState(config.stateFilePath, botState);
      }

      console.log(
        JSON.stringify({
          ts: diagnostics.timestamp,
          dryRun: diagnostics.dryRun,
          liveOrdersSent: client.metrics.orderPostCalls,
          summary: diagnostics.summary,
          plannedOrders: diagnostics.plannedOrders,
          skipped: diagnostics.skippedReasons.slice(0, 8),
        }),
      );
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      if (config.dryRun) throw err;
    }

    if (config.runOnce) break;
    await new Promise((r) => setTimeout(r, config.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

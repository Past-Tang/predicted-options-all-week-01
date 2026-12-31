// Vega Intraday OPRA v5.0 — Fair-Drift Multi-Wave US OPRA Options Engine
// for predicted-options-all-week-01 (Node 22+, zero external dependencies).
//
// Core v5.0 Architecture:
// - Strict allowlist (`SPY, QQQ, IWM, NVDA, AAPL, TSLA`) & hard `<= 1.15%` NBBO spread gate (`<= 0.85%` Wave 2)
// - Inside-spread passive entry (`floorToTick(B + 0.35*(A-B))`, 90s reprice to `floorToTick(M)`, 120s max lifetime)
// - Staged exit lifecycle (`mid` -> 20s `B + 0.25*(A-B)` -> 45s `B`, emergency marketable limit on hard-stop / >=15:55 ET)
// - Three equity measures (`venueMarkEquity`, `midEquity`, `fairDriftEquity`) eliminating spread-manufactured panics
// - Full exposure retention across working/unfilled exit orders, pending buy reservations & 500ms cancel reconciliation
// - 240-second non-advancing MarketDataCache (5m/15m candles + held Greeks) & 2-cycle hysteresis exit confirmation
// - Frozen `2026-12-31` NYE split preservation + Monday `2027-01-04` Multi-Wave Ratcheted-Floor Intraday Profit Engine
// - 100% `mf1.<commit8>.<n>` order tagging & Triple-Lock isolation of the resting `mf1:` BTC-USD bind order

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  DEFAULT_US_BUY_ALLOWLIST,
  OptionInstrumentRegistry,
  dteDays,
  getNewYorkClockParts,
  hoursToExpiry,
  isAllowedUsBuyUnderlying,
  isFrozenNyseSplit,
  isNyseEntryCancelCutoff,
  isNyseEodEscalationWindow,
  isNyseEodFlattenWindow,
  isNyseFlatReconciliationWindow,
  isNyseRegularEntryWindow,
  isNyseRegularExitWindow,
  isOccOptionSymbol,
  isValidOptionSymbol,
  parseOptionContract,
  resolveNyseSplitKey,
  resolveUsCorrelationBucket,
  snapQtyToIncrement,
} from './instruments.mjs';
import {
  MAX_ENTRY_SPREAD_RATIO,
  MarketDataCache,
  YahooOptionChainClient,
  blackScholesGreeks,
  buildEntryLimitPrice,
  buildStagedExitLimitPrice,
  dividendYieldForUnderlying,
  estimateOptionFeeUsd,
  evaluateSpreadGate,
  fetchDeribitBookSummary,
  fetchDeribitCandles,
  fetchDeribitTicker,
  fetchYahooCandles,
  solveImpliedVolatility,
  validateExecutableOptionQuote,
} from './pricing.mjs';
import {
  RISK_DEFAULTS,
  computePortfolioGreeksSummary,
  computePortfolioValuation,
  evaluateNyseDaySplitRisk,
  evaluatePositionExit,
  sizeOptionEntry,
} from './risk.mjs';
import { analyzeUnderlyingRegime, rankOptionCandidates } from './signals.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;
const DEFAULT_US_UNDERLYINGS = [...DEFAULT_US_BUY_ALLOWLIST];
const DEFAULT_DERIBIT_UNDERLYINGS = ['BTC_USDC', 'ETH_USDC'];
const ACTIVE_ORDER_STATUSES = new Set([
  'accepted',
  'open',
  'new',
  'working',
  'partially_filled',
  'pending_cancel',
  'simulated_dry_run',
]);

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

/** Load persistent bot state from BOT_STATE_FILE safely, preserving split baselines and Dec 31 halt latches. */
export function loadBotState(stateFilePath) {
  const initialSeq = Math.floor(Date.now() / 1000);
  const base = {
    version: 5,
    seq: initialSeq,
    totalOptionFills: 0,
    usOptionFills: 0,
    deribitOptionFills: 0,
    ordersSubmitted: 0,
    seenFillIds: [],
    positionsMeta: {},
    activeOpenSymbols: [],
    workingOrders: {},
    pendingSubmissionIntents: {},
    pendingEntryReprices: {},
    pendingExitEscalations: {},
    ownedOrderPrefixes: [],
    lastVerifiedEquity: null,
    nyseDayState: null,
    splitLedger: {},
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
    const splitLedger =
      raw.splitLedger && typeof raw.splitLedger === 'object' ? { ...raw.splitLedger } : {};
    if (raw.nyseDayState?.splitKey && raw.nyseDayState.openEquity > 0) {
      const sk = raw.nyseDayState.splitKey;
      splitLedger[sk] = {
        ...raw.nyseDayState,
        ...(splitLedger[sk] ?? {}),
        frozen: isFrozenNyseSplit(sk) || Boolean(raw.nyseDayState.frozen),
        hardStopped: Boolean(raw.nyseDayState.hardStopped || splitLedger[sk]?.hardStopped),
        profitLocked: Boolean(raw.nyseDayState.profitLocked || splitLedger[sk]?.profitLocked),
      };
    }
    return {
      ...base,
      ...raw,
      version: 5,
      seq: Math.max(initialSeq, Number(raw.seq ?? 0)),
      seenFillIds: Array.isArray(raw.seenFillIds) ? raw.seenFillIds.slice(-600) : [],
      positionsMeta: raw.positionsMeta && typeof raw.positionsMeta === 'object' ? raw.positionsMeta : {},
      activeOpenSymbols: Array.isArray(raw.activeOpenSymbols) ? raw.activeOpenSymbols : [],
      workingOrders: raw.workingOrders && typeof raw.workingOrders === 'object' ? raw.workingOrders : {},
      pendingSubmissionIntents:
        raw.pendingSubmissionIntents && typeof raw.pendingSubmissionIntents === 'object'
          ? raw.pendingSubmissionIntents
          : {},
      pendingEntryReprices:
        raw.pendingEntryReprices && typeof raw.pendingEntryReprices === 'object'
          ? raw.pendingEntryReprices
          : {},
      pendingExitEscalations:
        raw.pendingExitEscalations && typeof raw.pendingExitEscalations === 'object'
          ? raw.pendingExitEscalations
          : {},
      ownedOrderPrefixes: Array.isArray(raw.ownedOrderPrefixes) ? raw.ownedOrderPrefixes.slice(-20) : [],
      splitLedger,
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
    version: 5,
    seenFillIds: Array.isArray(state.seenFillIds) ? state.seenFillIds.slice(-600) : [],
    ownedOrderPrefixes: Array.isArray(state.ownedOrderPrefixes) ? state.ownedOrderPrefixes.slice(-20) : [],
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${stateFilePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, stateFilePath);
}

/**
 * Determine whether an open option order on `/v1/orders` belongs to this strategy instance.
 * Never touches `mf1:` bind orders, non-option orders, or orders created by other prefixes unless tracked.
 */
export function isStrategyOwnedOptionOrder(order, botState, commit8) {
  if (!order || typeof order !== 'object') return false;
  const cid = String(order.client_order_id ?? '');
  const sym = String(order.symbol ?? '').trim().toUpperCase();
  if (!cid || cid.startsWith('mf1:') || sym === 'BTC-USD' || sym === 'ETH-USD') return false;
  if (order.asset_class && order.asset_class !== 'option') return false;
  if (!isValidOptionSymbol(sym) || !RACE_ORDER_TAG_RE.test(cid)) return false;

  if (botState?.workingOrders?.[cid] || botState?.pendingSubmissionIntents?.[cid]) {
    return true;
  }
  const activePrefix = commit8 ? `mf1.${String(commit8).toLowerCase()}.` : null;
  if (activePrefix && cid.toLowerCase().startsWith(activePrefix)) {
    return true;
  }
  const knownPrefixes = Array.isArray(botState?.ownedOrderPrefixes) ? botState.ownedOrderPrefixes : [];
  return knownPrefixes.some((p) => p && cid.toLowerCase().startsWith(String(p).toLowerCase()));
}

/**
 * Reconcile persistent fill counters AND per-symbol fill-lot ledger (`lots`) against GET /v1/fills.
 */
export function reconcileOptionFills(botState, fillsDoc, { nowMs = Date.now() } = {}) {
  const items = Array.isArray(fillsDoc?.items) ? fillsDoc.items : Array.isArray(fillsDoc) ? fillsDoc : [];
  if (!botState.positionsMeta || typeof botState.positionsMeta !== 'object') {
    botState.positionsMeta = {};
  }
  if (items.length === 0) return botState;

  const seen = new Set(botState.seenFillIds ?? []);
  let usCount = Number(botState.usOptionFills ?? 0);
  let deribitCount = Number(botState.deribitOptionFills ?? 0);
  let snapshotUs = 0;
  let snapshotDeribit = 0;

  // Process oldest-first so buy lots precede partial/full sell fills
  const orderedFills = [...items].sort((a, b) => {
    const ta = Date.parse(a?.created_at ?? '') || Number(a?.seq ?? 0);
    const tb = Date.parse(b?.created_at ?? '') || Number(b?.seq ?? 0);
    return ta - tb;
  });

  for (const fill of orderedFills) {
    const sym = String(fill.symbol ?? '').trim().toUpperCase();
    const cls = String(fill.asset_class ?? '');
    if (cls !== 'option' && !isValidOptionSymbol(sym)) continue;
    const isUs = isOccOptionSymbol(sym);
    if (isUs) snapshotUs += 1;
    else snapshotDeribit += 1;

    const fid = String(fill.id ?? fill.fill_id ?? `${sym}:${fill.created_at ?? fill.seq ?? ''}`);
    if (!fid || seen.has(fid)) continue;

    seen.add(fid);
    if (isUs) usCount += 1;
    else deribitCount += 1;

    const side = String(fill.side ?? '').toLowerCase();
    const fillQty = Math.abs(Number(fill.qty ?? fill.filled_qty ?? 0));
    const fillPrice = Number(fill.price ?? fill.fill_price ?? 0);
    const cid = String(fill.client_order_id ?? '');
    const fillTsMs = Date.parse(fill.created_at ?? '') || nowMs;
    if (!(fillQty > 0)) continue;

    const workingCtx =
      botState.workingOrders?.[cid]?.entryContext ??
      botState.pendingSubmissionIntents?.[cid]?.entryContext ??
      null;
    const meta = botState.positionsMeta[sym] ?? {};
    const existingLots = Array.isArray(meta.lots) ? [...meta.lots] : [];

    if (side === 'buy' && fillPrice > 0) {
      const entryBidAtOpen = Number(workingCtx?.entryBidAtOpen ?? meta.entryBidAtOpen ?? meta.entryBid ?? 0);
      const entryMidAtOpen = Number(workingCtx?.entryMidAtOpen ?? meta.entryMidAtOpen ?? meta.entryMid ?? fillPrice);
      const entrySpreadAtOpen = Number(
        workingCtx?.entrySpreadAtOpen ?? meta.entrySpreadAtOpen ?? Math.max(0, 2 * (entryMidAtOpen - entryBidAtOpen)),
      );
      const quoteVerified = Boolean(
        workingCtx?.quoteVerified ??
          (entryBidAtOpen > 0 &&
            entryMidAtOpen >= entryBidAtOpen &&
            (entryMidAtOpen > 0 ? entrySpreadAtOpen / entryMidAtOpen <= MAX_ENTRY_SPREAD_RATIO + 1e-6 : false)),
      );

      existingLots.push({
        fillId: fid,
        qty: fillQty,
        fillPrice,
        entryBidAtOpen,
        entryMidAtOpen,
        entrySpreadAtOpen,
        quoteVerified,
        entryUnderlyingPx: Number(workingCtx?.entryUnderlyingPx ?? meta.entryUnderlyingPx ?? meta.entrySpot ?? 0),
        entryAtr: Number(workingCtx?.entryAtr ?? meta.entryAtr ?? 0.004),
        feesUsd: Number(fill.fee ?? fill.fees ?? 0),
        filledAtMs: fillTsMs,
      });

      const totalLotQty = existingLots.reduce((acc, l) => acc + Number(l.qty ?? 0), 0);
      const weightedFill =
        totalLotQty > 0
          ? existingLots.reduce((acc, l) => acc + Number(l.qty) * Number(l.fillPrice), 0) / totalLotQty
          : fillPrice;
      const weightedMid =
        totalLotQty > 0
          ? existingLots.reduce((acc, l) => acc + Number(l.qty) * Number(l.entryMidAtOpen), 0) / totalLotQty
          : entryMidAtOpen;

      botState.positionsMeta[sym] = {
        ...meta,
        entryFillPrice: weightedFill,
        entryBidAtOpen: entryBidAtOpen > 0 ? entryBidAtOpen : meta.entryBidAtOpen,
        entryMidAtOpen: weightedMid,
        entrySpreadAtOpen,
        quoteVerified,
        entryUnderlyingPx: Number(workingCtx?.entryUnderlyingPx ?? meta.entryUnderlyingPx ?? meta.entrySpot ?? 0),
        entryAtr: Number(workingCtx?.entryAtr ?? meta.entryAtr ?? 0.004),
        openedAtMs: Number(meta.openedAtMs ?? fillTsMs),
        lots: existingLots,
      };
    } else if (side === 'sell' && existingLots.length > 0) {
      let toReduce = fillQty;
      const remainingLots = [];
      for (const lot of existingLots) {
        const lq = Number(lot.qty ?? 0);
        if (toReduce <= 1e-9) {
          remainingLots.push(lot);
        } else if (lq > toReduce + 1e-9) {
          remainingLots.push({ ...lot, qty: Number((lq - toReduce).toFixed(6)) });
          toReduce = 0;
        } else {
          toReduce -= lq;
        }
      }
      botState.positionsMeta[sym] = {
        ...meta,
        lots: remainingLots,
      };
    }
  }

  botState.usOptionFills = Math.max(usCount, snapshotUs);
  botState.deribitOptionFills = Math.max(deribitCount, snapshotDeribit);
  botState.totalOptionFills = botState.usOptionFills + botState.deribitOptionFills;
  botState.seenFillIds = [...seen].slice(-600);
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
 * Submit an option order with pre-send idempotency persistence and single-retry downsizing (`max_qty * 0.88`)
 * on HTTP 422 `volume_cap`.
 */
export async function submitWithVolumeCapAdaptation({
  client,
  botState,
  commit8,
  orderReq,
  contract,
  entryContext = null,
  persistFn = null,
  nowMs = Date.now(),
}) {
  if (!botState.pendingSubmissionIntents || typeof botState.pendingSubmissionIntents !== 'object') {
    botState.pendingSubmissionIntents = {};
  }
  const recordIntent = (req) => {
    botState.pendingSubmissionIntents[req.client_order_id] = {
      orderReq: req,
      entryContext,
      createdAtMs: nowMs,
    };
    if (typeof persistFn === 'function') persistFn();
  };
  const clearIntent = (cid) => {
    if (botState.pendingSubmissionIntents) {
      delete botState.pendingSubmissionIntents[cid];
    }
  };

  recordIntent(orderReq);
  try {
    const res = await client.submitOptionOrder(orderReq);
    clearIntent(orderReq.client_order_id);
    return { res, finalOrderReq: orderReq, downsized: false };
  } catch (err) {
    const details = err?.errorDoc?.details;
    if (err?.status === 422 && details?.reason === 'volume_cap') {
      clearIntent(orderReq.client_order_id);
      const maxQty = Number(details.max_qty ?? 0);
      const adaptedQty =
        maxQty > 0
          ? snapQtyToIncrement(maxQty * 0.88, contract.minQty, contract.qtyIncrement, contract.qtyDecimals)
          : null;
      if (adaptedQty && Number(adaptedQty) >= contract.minQty && Number(adaptedQty) < Number(orderReq.qty)) {
        botState.seq = Number(botState.seq ?? 0) + 1;
        const retryReq = {
          ...orderReq,
          client_order_id: `mf1.${commit8}.${botState.seq}`,
          qty: adaptedQty,
        };
        recordIntent(retryReq);
        try {
          const res = await client.submitOptionOrder(retryReq);
          clearIntent(retryReq.client_order_id);
          return { res, finalOrderReq: retryReq, downsized: true };
        } catch (retryErr) {
          if (retryErr?.status && retryErr.status >= 400 && retryErr.status < 500) {
            clearIntent(retryReq.client_order_id);
          }
          throw retryErr;
        }
      }
      err.shortBackoffMs = 90_000;
    } else if (err?.status && err.status >= 400 && err.status < 500) {
      clearIntent(orderReq.client_order_id);
    }
    throw err;
  }
}

const DEFAULT_SHARED_MARKET_CACHE = new MarketDataCache({ maxTtlMs: 240_000 });

/**
 * Execute one complete reconciliation, valuation, exit/order-lifecycle, and entry cycle of Vega Intraday OPRA v5.0.
 */
export async function runStrategyCycle({
  client,
  registry,
  yahooChain,
  marketCache = DEFAULT_SHARED_MARKET_CACHE,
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
    reconciliationOk: true,
    eodResidualIncident: false,
    plannedOrders: [],
    cancelledOrders: [],
    skippedReasons: [],
  };

  const persistIfLive = () => {
    if (!config.dryRun && config.stateFilePath) {
      saveBotState(config.stateFilePath, botState);
    }
  };

  if (config.commit8) {
    const prefix = `mf1.${config.commit8.toLowerCase()}.`;
    botState.ownedOrderPrefixes = Array.isArray(botState.ownedOrderPrefixes) ? botState.ownedOrderPrefixes : [];
    if (!botState.ownedOrderPrefixes.includes(prefix)) {
      botState.ownedOrderPrefixes.push(prefix);
    }
  }

  // 1. Reconcile account, positions, orders, fills, and venue clock (NEVER default live missing equity to $100,000!)
  let accountDoc = null;
  let positionsDoc = null;
  let fillsDoc = null;
  let clockDoc = null;
  let openOrdersDoc = null;

  if (marketOverrides?.predicted) {
    accountDoc = marketOverrides.predicted.account ?? null;
    positionsDoc = marketOverrides.predicted.positions ?? null;
    fillsDoc = marketOverrides.predicted.fills ?? { items: [] };
    clockDoc = marketOverrides.predicted.clock ?? null;
    openOrdersDoc = marketOverrides.predicted.orders ?? { items: [] };
  } else if (config.apiKey) {
    const [accRes, posRes, ordRes, fillRes, clkRes] = await Promise.allSettled([
      client.apiGet('/v1/account'),
      client.apiGet('/v1/positions'),
      client.apiGet('/v1/orders'),
      client.apiGet('/v1/fills?limit=200'),
      client.apiGet('/v1/clock'),
    ]);
    accountDoc = accRes.status === 'fulfilled' ? accRes.value : null;
    positionsDoc = posRes.status === 'fulfilled' ? posRes.value : null;
    openOrdersDoc = ordRes.status === 'fulfilled' ? ordRes.value : null;
    fillsDoc = fillRes.status === 'fulfilled' ? fillRes.value : null;
    clockDoc = clkRes.status === 'fulfilled' ? clkRes.value : null;

    if (!accountDoc || !positionsDoc || !openOrdersDoc || !fillsDoc) {
      diagnostics.reconciliationOk = false;
      diagnostics.skippedReasons.push('live_snapshot_incomplete_block_opens');
    }
  } else {
    // Unauthenticated offline preview mode ONLY
    accountDoc = { equity: '100000', cash: '100000' };
    positionsDoc = { items: [] };
    fillsDoc = { items: [] };
    clockDoc = null;
    openOrdersDoc = { items: [] };
  }

  const rawEquity = Number(accountDoc?.equity);
  const hasValidLiveEquity = Number.isFinite(rawEquity) && rawEquity > 0;
  if (!hasValidLiveEquity) {
    diagnostics.reconciliationOk = false;
    diagnostics.skippedReasons.push('missing_or_invalid_live_account_equity_block_opens');
    // If we also lack open positions to protect, surface the broken snapshot without inventing $100,000!
    if (!Array.isArray(positionsDoc?.items) || positionsDoc.items.length === 0) {
      throw new Error(`Missing or invalid account equity from /v1/account: ${accountDoc?.equity ?? 'null'}`);
    }
  } else {
    botState.lastVerifiedEquity = rawEquity;
  }
  const venueMarkEquity = hasValidLiveEquity
    ? rawEquity
    : Number(botState.lastVerifiedEquity) > 0
      ? Number(botState.lastVerifiedEquity)
      : null;
  if (!(venueMarkEquity > 0)) {
    throw new Error(`Missing or invalid account equity from /v1/account: ${accountDoc?.equity ?? 'null'}`);
  }
  const availableCashUsd = Number.isFinite(Number(accountDoc?.cash ?? accountDoc?.buying_power))
    ? Number(accountDoc?.cash ?? accountDoc?.buying_power)
    : null;

  if (!Array.isArray(positionsDoc?.items) || !Array.isArray(openOrdersDoc?.items)) {
    diagnostics.reconciliationOk = false;
    diagnostics.skippedReasons.push('positions_or_orders_snapshot_missing_block_opens');
  }

  // Reconcile fills and per-symbol fill lots first
  reconcileOptionFills(botState, fillsDoc, { nowMs });

  const nyClock = getNewYorkClockParts(nowMs);
  const nyseSplitKey = resolveNyseSplitKey(nowMs);
  const nyseEntryOpen = isNyseRegularEntryWindow(nowMs, clockDoc);
  const nyseEntryCutoff = isNyseEntryCancelCutoff(nowMs, clockDoc);
  const nyseExitOpen = isNyseRegularExitWindow(nowMs, clockDoc);
  const nyseEodFlatten = isNyseEodFlattenWindow(nowMs, clockDoc);
  const nyseEodEscalation = isNyseEodEscalationWindow(nowMs, clockDoc);
  const nyseFlatCheck = isNyseFlatReconciliationWindow(nowMs);

  // 2. Parse verified open option positions
  const rawPositions = Array.isArray(positionsDoc?.items) ? positionsDoc.items : [];
  const openPositions = [];
  const currentOpenSymbols = new Set();

  for (const p of rawPositions) {
    const qty = Number(p.qty ?? 0);
    if (!(qty > 0)) continue;
    const contract = parseOptionContract(p.symbol);
    if (!contract) continue;
    currentOpenSymbols.add(contract.symbol);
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

  // 3. Reconcile working option orders & timed-out submission intents (accounting for 500ms cancel delay)
  botState.workingOrders = botState.workingOrders ?? {};
  botState.pendingSubmissionIntents = botState.pendingSubmissionIntents ?? {};
  botState.pendingEntryReprices = botState.pendingEntryReprices ?? {};
  botState.pendingExitEscalations = botState.pendingExitEscalations ?? {};

  const liveOrders = Array.isArray(openOrdersDoc?.items) ? openOrdersDoc.items : [];
  const activeOwnedOrdersByCid = new Map();
  const activeOwnedBuyBySymbol = new Map();
  const activeOwnedSellBySymbol = new Map();

  for (const ord of liveOrders) {
    if (!isStrategyOwnedOptionOrder(ord, botState, config.commit8)) continue;
    const cid = String(ord.client_order_id);
    const st = String(ord.status ?? '').toLowerCase();

    // If this order had a pending submission intent from a prior timeout, adopt it cleanly without duplicating!
    const pendingIntent = botState.pendingSubmissionIntents[cid];
    if (pendingIntent) {
      delete botState.pendingSubmissionIntents[cid];
    }

    if (!ACTIVE_ORDER_STATUSES.has(st)) {
      delete botState.workingOrders[cid];
      continue;
    }

    const sym = String(ord.symbol).trim().toUpperCase();
    const side = String(ord.side ?? '').toLowerCase();
    const totalQty = Number(ord.qty ?? pendingIntent?.orderReq?.qty ?? 0);
    const filledQty = Number(ord.filled_qty ?? 0);
    const remainingQty = Math.max(0, totalQty - filledQty);
    const createdAtParsed = Date.parse(ord.created_at ?? '') || null;
    const existingW = botState.workingOrders[cid];

    const record = {
      id: ord.id,
      clientOrderId: cid,
      symbol: sym,
      side,
      status: st,
      limitPrice: Number(ord.limit_price ?? existingW?.limitPrice ?? pendingIntent?.orderReq?.limit_price ?? 0),
      qty: totalQty,
      filledQty,
      remainingQty,
      stage: existingW?.stage ?? pendingIntent?.orderReq?._stage ?? 0,
      repriceCount: existingW?.repriceCount ?? 0,
      firstAcceptedAtMs: existingW?.firstAcceptedAtMs ?? createdAtParsed ?? pendingIntent?.createdAtMs ?? nowMs,
      stageStartedAtMs: existingW?.stageStartedAtMs ?? createdAtParsed ?? nowMs,
      cancelRequestedAtMs: existingW?.cancelRequestedAtMs ?? null,
      cancelReason: existingW?.cancelReason ?? null,
      entryContext: existingW?.entryContext ?? pendingIntent?.entryContext ?? null,
      rawOrder: ord,
    };

    botState.workingOrders[cid] = record;
    activeOwnedOrdersByCid.set(cid, record);
    if (side === 'buy') activeOwnedBuyBySymbol.set(sym, record);
    else if (side === 'sell') activeOwnedSellBySymbol.set(sym, record);
  }

  // Remove any previously-tracked workingOrders that have now reached terminal status off `/v1/orders`
  for (const cid of Object.keys(botState.workingOrders)) {
    if (!activeOwnedOrdersByCid.has(cid)) {
      delete botState.workingOrders[cid];
    }
  }

  // Recover or expire timed-out pendingSubmissionIntents not found on `/v1/orders`
  if (diagnostics.reconciliationOk) {
    for (const [cid, intent] of Object.entries(botState.pendingSubmissionIntents)) {
      const seenFill = (fillsDoc?.items ?? []).some((f) => String(f?.client_order_id ?? '') === cid);
      if (seenFill) {
        delete botState.pendingSubmissionIntents[cid];
        continue;
      }
      const intentAgeMs = nowMs - Number(intent.createdAtMs ?? 0);
      if (intentAgeMs <= 45_000 && intent.orderReq) {
        const contract = parseOptionContract(intent.orderReq.symbol);
        const canRetryBuy = intent.orderReq.side === 'buy' && nyseEntryOpen && !currentOpenSymbols.has(intent.orderReq.symbol);
        const canRetrySell = intent.orderReq.side === 'sell' && nyseExitOpen && currentOpenSymbols.has(intent.orderReq.symbol);
        if (contract && (canRetryBuy || canRetrySell)) {
          try {
            const res = await client.submitOptionOrder(intent.orderReq);
            delete botState.pendingSubmissionIntents[cid];
            if (!config.dryRun) diagnostics.liveOrdersSent += 1;
            actions.push({ type: 'recovered_intent', order: intent.orderReq, response: res });
          } catch {
            delete botState.pendingSubmissionIntents[cid];
          }
          continue;
        }
      }
      if (intentAgeMs > 45_000) {
        delete botState.pendingSubmissionIntents[cid];
      }
    }
  }

  // Start `postExitCooldownMs` and delete `positionsMeta` ONLY after position is confirmed closed (`qty === 0`)
  // AND has zero active/pending-cancel working orders!
  const prevOpenSymbols = new Set(Array.isArray(botState.activeOpenSymbols) ? botState.activeOpenSymbols : []);
  for (const prevSym of prevOpenSymbols) {
    if (!currentOpenSymbols.has(prevSym) && !activeOwnedSellBySymbol.has(prevSym) && !activeOwnedBuyBySymbol.has(prevSym)) {
      const parsedPrev = parseOptionContract(prevSym);
      if (parsedPrev) {
        botState.lastExitAtByUnderlying[parsedPrev.underlying] = nowMs;
      }
      delete botState.positionsMeta[prevSym];
      delete botState.pendingExitEscalations[prevSym];
    }
  }
  botState.activeOpenSymbols = [...currentOpenSymbols];

  // 4. Fetch Market Data (with 240s non-advancing MarketDataCache resilience for 5m/15m candles & Greeks)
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
  if (config.enableDeribit || holdingDeribit) {
    for (const u of config.deribitUnderlyings) {
      const perp = u.startsWith('BTC') ? 'BTC_USDC-PERPETUAL' : 'ETH_USDC-PERPETUAL';
      const normKey = u.startsWith('BTC') ? 'BTC-USD' : 'ETH-USD';
      try {
        const [c15, c1h] = marketOverrides?.candles?.[u]
          ? [marketOverrides.candles[u].c15, marketOverrides.candles[u].c1h]
          : await Promise.all([
              marketCache.getOrFetchSeries({
                symbol: perp,
                interval: '15m',
                sessionDate: nyClock.dateStr,
                intervalMs: 900_000,
                maxCompletedBarAgeMs: 45 * 60_000,
                nowMs,
                fetcher: () =>
                  fetchDeribitCandles(perp, { resolution: '15', lookbackHours: 24, deribitUrl: config.deribitApiUrl }),
              }),
              marketCache.getOrFetchSeries({
                symbol: perp,
                interval: '1h',
                sessionDate: nyClock.dateStr,
                intervalMs: 3_600_000,
                maxCompletedBarAgeMs: 120 * 60_000,
                nowMs,
                fetcher: () =>
                  fetchDeribitCandles(perp, { resolution: '60', lookbackHours: 72, deribitUrl: config.deribitApiUrl }),
              }),
            ]);
        const r = analyzeUnderlyingRegime({
          underlying: normKey,
          venue: 'DERIBIT',
          bars5m: c15.bars,
          bars15m: c1h.bars,
          liveSpot: c15.spot,
          nowMs,
        });
        regimes.set(normKey, { ...r, fromCache: Boolean(c15.fromCache || c1h.fromCache) });
      } catch (err) {
        diagnostics.skippedReasons.push(`deribit_candles_${u}:${err.message}`);
      }
    }
  }

  // Prioritize held & working-order underlyings FIRST; only scan broader discovery universe when opens are eligible
  const heldOrWorkingUs = new Set();
  for (const pos of openPositions) {
    if (pos.contract.venue === 'ALPACA_OPRA') heldOrWorkingUs.add(pos.contract.underlying);
  }
  for (const w of activeOwnedBuyBySymbol.values()) {
    const c = parseOptionContract(w.symbol);
    if (c?.venue === 'ALPACA_OPRA') heldOrWorkingUs.add(c.underlying);
  }
  const usSymbolsToAnalyze = new Set(heldOrWorkingUs);
  if ((nyseEntryOpen || config.dryRun) && !isFrozenNyseSplit(nyseSplitKey)) {
    for (const sym of config.usUnderlyings) usSymbolsToAnalyze.add(sym);
  }

  const holdingUs = openPositions.some((p) => p.contract.venue === 'ALPACA_OPRA');
  if (nyseEntryOpen || nyseExitOpen || holdingUs || config.dryRun) {
    for (const sym of usSymbolsToAnalyze) {
      try {
        const overrideEntry = marketOverrides?.candles?.[sym];
        const fetch5m = async () => {
          if (overrideEntry) {
            if (typeof overrideEntry.c5 === 'function') return overrideEntry.c5();
            if (typeof overrideEntry.c15 === 'function') return overrideEntry.c15();
            const val = overrideEntry.c5 ?? overrideEntry.c15;
            if (val instanceof Error) throw val;
            return val;
          }
          return fetchYahooCandles(sym, { interval: '5m', range: '2d' });
        };
        const fetch15m = async () => {
          if (overrideEntry) {
            if (typeof overrideEntry.c15m === 'function') return overrideEntry.c15m();
            if (typeof overrideEntry.c1h === 'function') return overrideEntry.c1h();
            const val = overrideEntry.c15m ?? overrideEntry.c1h ?? overrideEntry.c15;
            if (val instanceof Error) throw val;
            return val;
          }
          return fetchYahooCandles(sym, { interval: '15m', range: '5d' });
        };

        const [s5m, s15m] = await Promise.all([
          marketCache.getOrFetchSeries({
            symbol: sym,
            interval: '5m',
            sessionDate: nyClock.dateStr,
            intervalMs: 300_000,
            maxCompletedBarAgeMs: 25 * 60_000,
            nowMs,
            fetcher: fetch5m,
          }),
          marketCache.getOrFetchSeries({
            symbol: sym,
            interval: '15m',
            sessionDate: nyClock.dateStr,
            intervalMs: 900_000,
            maxCompletedBarAgeMs: 45 * 60_000,
            nowMs,
            fetcher: fetch15m,
          }),
        ]);

        const r = analyzeUnderlyingRegime({
          underlying: sym,
          venue: 'ALPACA_OPRA',
          bars5m: s5m.bars,
          bars15m: s15m.bars,
          liveSpot: s5m.spot,
          nowMs,
        });
        if (s5m.fromCache || s15m.fromCache) {
          diagnostics.skippedReasons.push(`yahoo_candles_cache_fallback_${sym}`);
        }
        regimes.set(sym, {
          ...r,
          fromCache: Boolean(s5m.fromCache || s15m.fromCache),
          cacheAgeMs: Math.max(Number(s5m.cacheAgeMs ?? 0), Number(s15m.cacheAgeMs ?? 0)),
        });
      } catch (err) {
        diagnostics.skippedReasons.push(`yahoo_candles_${sym}:${err.message}`);
      }
    }
  }

  const usChainsCache = new Map();
  async function getUsChainCached(underlying) {
    if (usChainsCache.has(underlying)) return usChainsCache.get(underlying);
    const overrideChain = marketOverrides?.usChains?.[underlying];
    let data;
    if (overrideChain !== undefined) {
      data = typeof overrideChain === 'function' ? await overrideChain() : overrideChain;
      if (data instanceof Error) throw data;
    } else {
      data = await yahooChain.fetchOptionChain(underlying, { minDte: 5, maxDte: 30, nowMs });
    }
    usChainsCache.set(underlying, data);
    return data;
  }

  // 5. Resolve quotes on open positions & working buy orders to compute 3 equity measures (`venue`, `mid`, `fairDrift`)
  const openQuotesBySymbol = new Map();
  const symbolsNeedingQuotes = new Set([
    ...openPositions.map((p) => p.symbol),
    ...activeOwnedBuyBySymbol.keys(),
  ]);

  for (const sym of symbolsNeedingQuotes) {
    const contract = parseOptionContract(sym);
    if (!contract) continue;
    let quote = null;
    if (contract.venue === 'DERIBIT') {
      quote =
        marketOverrides?.tickers?.[sym] ??
        (await fetchDeribitTicker(sym, config.deribitApiUrl).catch(() => deribitSummary.get(sym) ?? null));
    } else if (nyseExitOpen || nyseEntryOpen || config.dryRun) {
      const chain = await getUsChainCached(contract.underlying).catch(() => null);
      const found = chain?.quotes?.find((q) => q.symbol === sym) ?? null;
      if (found) {
        quote = {
          ...found,
          chainSpot: chain.spot ?? regimes.get(contract.underlying)?.spot ?? null,
          underlyingPrice: regimes.get(contract.underlying)?.spot ?? chain.spot ?? null,
        };
        marketCache.recordOptionQuote(sym, quote, nowMs);
      } else {
        quote = marketCache.getRecentOptionQuote(sym, { nowMs, maxAgeMs: 240_000 });
      }
    }
    if (quote && Number(quote.bid) > 0 && Number(quote.ask) >= Number(quote.bid)) {
      openQuotesBySymbol.set(sym, {
        ...quote,
        mid: 0.5 * (Number(quote.bid) + Number(quote.ask)),
      });
    }
  }

  const valuation = computePortfolioValuation({
    venueMarkEquity,
    openPositions,
    positionsMeta: botState.positionsMeta,
    quotesBySymbol: openQuotesBySymbol,
    nowMs,
  });

  // 6. Evaluate Multi-Wave Ratcheted-Floor Split State & Fair-Drift Daily Shield (preserving Dec 31 freeze!)
  const persistedSplitState =
    botState.splitLedger?.[nyseSplitKey] ??
    (botState.nyseDayState?.splitKey === nyseSplitKey ? botState.nyseDayState : null);

  const splitRisk = evaluateNyseDaySplitRisk({
    nyseSplitKey,
    venueMarkEquity: valuation.venueMarkEquity,
    midEquity: valuation.midEquity,
    fairDriftEquity: valuation.fairDriftEquity,
    executableLiquidationEquity: valuation.executableLiquidationEquity,
    valuationIncomplete: valuation.valuationIncomplete,
    openPositionCount: openPositions.length,
    workingOptionOrderCount: activeOwnedOrdersByCid.size,
    observationKey: String(nowMs),
    nowMs,
    dayState: persistedSplitState,
    cfg: config.risk,
  });
  botState.nyseDayState = splitRisk.dayState;
  botState.splitLedger = botState.splitLedger ?? {};
  botState.splitLedger[nyseSplitKey] = splitRisk.dayState;

  // 7. Manage Active Entry Working Orders (`90s` Reprice -> `floorToTick(mid)`, `120s` Lifetime, `15:45 ET` Cutoff)
  let currentDeployedUsd = 0;
  let pendingBuyReservedUsd = 0;
  let activePositionCount = 0;
  const heldUnderlyings = new Set();
  const heldBuckets = new Set();
  const existingStressExposures = [];
  const portfolioGreekItems = [];

  for (const w of activeOwnedBuyBySymbol.values()) {
    const contract = parseOptionContract(w.symbol);
    if (!contract) continue;
    const remQty = Math.max(0, w.remainingQty);
    const estBuyFee = estimateOptionFeeUsd({
      venue: contract.venue,
      optionPrice: w.limitPrice,
      qty: Math.max(1, remQty),
      side: 'buy',
      asOfMs: nowMs,
    });
    const reservedUsd = remQty * w.limitPrice * contract.multiplier + estBuyFee;
    pendingBuyReservedUsd += reservedUsd;
    currentDeployedUsd += reservedUsd;
    activePositionCount += 1;
    heldUnderlyings.add(contract.underlying);
    heldBuckets.add(
      contract.venue === 'ALPACA_OPRA'
        ? resolveUsCorrelationBucket(contract.underlying)
        : `CRYPTO:${contract.underlying}`,
    );

    const wQuote = openQuotesBySymbol.get(w.symbol) ?? null;
    const wRegime = regimes.get(contract.underlying) ?? null;
    existingStressExposures.push({
      contract,
      qty: Math.max(contract.minQty, remQty),
      spot: wRegime?.spot ?? wQuote?.underlyingPrice ?? contract.strike,
      atr5m: wRegime?.atr5m ?? 0.0035,
      iv: w.entryContext?.iv ?? 0.24,
      spreadRatio: wQuote ? (wQuote.ask - wQuote.bid) / wQuote.mid : 0.009,
      basisPerUnit: w.limitPrice,
      entryFeeUsd: estBuyFee,
    });

    const totalAgeMs = Math.max(0, nowMs - w.firstAcceptedAtMs);
    const spreadCheck = wQuote
      ? evaluateSpreadGate({
          bid: wQuote.bid,
          ask: wQuote.ask,
          venue: contract.venue,
          isExit: false,
          maxEntrySpreadRatio: splitRisk.maxEntrySpreadRatio,
        })
      : { ok: false, reason: 'quote_missing' };
    const optionDir = contract.optionType === 'call' ? 1 : -1;
    const signalInvalid = Boolean(wRegime?.ready && wRegime.direction !== optionDir);

    let cancelReason = null;
    let queueSingleReprice = false;
    if (contract.venue === 'ALPACA_OPRA' && nyseEntryCutoff) {
      cancelReason = 'entry_cutoff_1545_et';
    } else if (splitRisk.haltNewEntries) {
      cancelReason = `split_halt_${splitRisk.reason}`;
    } else if (totalAgeMs >= 120_000) {
      cancelReason = 'entry_max_lifetime_120s_expired';
    } else if (!spreadCheck.ok) {
      cancelReason = `entry_spread_broken_${spreadCheck.reason}`;
    } else if (signalInvalid) {
      cancelReason = 'entry_signal_invalidated';
    } else if (totalAgeMs >= 90_000 && w.stage === 0 && w.repriceCount === 0) {
      cancelReason = 'entry_90s_cancel_for_mid_reprice';
      queueSingleReprice = true;
    }

    if (cancelReason && !w.cancelRequestedAtMs) {
      try {
        await client.cancelOptionOrder(w.rawOrder);
        w.cancelRequestedAtMs = nowMs;
        w.cancelReason = cancelReason;
        diagnostics.cancelledOrders.push({ client_order_id: w.clientOrderId, symbol: w.symbol, reason: cancelReason });
        if (queueSingleReprice && remQty >= contract.minQty) {
          botState.pendingEntryReprices[w.symbol] = {
            symbol: w.symbol,
            underlying: contract.underlying,
            firstAcceptedAtMs: w.firstAcceptedAtMs,
            targetTotalQty: w.qty,
            remainingQty: remQty,
            entryContext: w.entryContext,
          };
        } else {
          delete botState.pendingEntryReprices[w.symbol];
        }
      } catch (err) {
        diagnostics.skippedReasons.push(`cancel_buy_err_${w.symbol}:${err.message}`);
      }
    }
  }

  // 8. LIFECYCLE EXIT PASS: Full Exposure Retention + Staged Mid -> 20s -> 45s -> Emergency Exits
  for (const pos of openPositions) {
    const quote = openQuotesBySymbol.get(pos.symbol) ?? null;
    const regime = regimes.get(pos.contract.underlying) ?? null;
    const posMeta = botState.positionsMeta[pos.symbol] ?? {};

    // ALWAYS account for full open position exposure (NEVER skip when an exit order is working or zero-filled!)
    const unitBasis =
      quote?.mid ?? pos.markPrice ?? pos.avgEntryPrice ?? posMeta.entryFillPrice ?? posMeta.entryMidAtOpen ?? 0;
    const posUsd = Math.max(
      0,
      pos.qty * unitBasis * pos.contract.multiplier,
      pos.marketValueUsd ?? 0,
    );
    currentDeployedUsd += posUsd;
    activePositionCount += 1;
    heldUnderlyings.add(pos.contract.underlying);
    heldBuckets.add(
      pos.contract.venue === 'ALPACA_OPRA'
        ? resolveUsCorrelationBucket(pos.contract.underlying)
        : `CRYPTO:${pos.contract.underlying}`,
    );

    const posSpot = Number(quote?.underlyingPrice ?? regime?.spot ?? pos.contract.strike);
    const dte = dteDays(pos.contract.expiryMs, nowMs);
    const dteYears = Math.max(1 / 365, dte / 365);
    const rate = pos.contract.venue === 'DERIBIT' ? 0.0 : 0.042;
    const divYield = pos.contract.venue === 'ALPACA_OPRA' ? dividendYieldForUnderlying(pos.contract.underlying) : 0.0;

    let posGreeks = null;
    let posIv = null;
    let greekAgeMs = 0;
    let greekStale = false;

    if (quote?.greeks && Number.isFinite(quote.greeks.delta)) {
      posGreeks = {
        delta: quote.greeks.delta,
        gamma: quote.greeks.gamma ?? 0,
        vega: quote.greeks.vega ?? 0,
        thetaPerDay: quote.greeks.theta ?? 0,
      };
      posIv = quote.markIv ?? 0.24;
      marketCache.recordGreeks(pos.symbol, { greeks: posGreeks, iv: posIv, spot: posSpot, nowMs });
    } else if (quote && quote.mid > 0 && posSpot > 0) {
      const solved = solveImpliedVolatility({
        marketPrice: quote.mid,
        spot: Number(quote.chainSpot ?? posSpot),
        strike: pos.contract.strike,
        dteYears,
        rate,
        dividendYield: divYield,
        optionType: pos.contract.optionType,
      });
      if (Number.isFinite(solved) && solved > 0.03) {
        const bsm = blackScholesGreeks({
          spot: posSpot,
          strike: pos.contract.strike,
          dteYears,
          iv: solved,
          rate,
          dividendYield: divYield,
          optionType: pos.contract.optionType,
        });
        posIv = solved;
        posGreeks = {
          delta: bsm.delta,
          gamma: bsm.gamma,
          vega: bsm.vegaPerPct,
          thetaPerDay: bsm.thetaPerDay,
        };
        marketCache.recordGreeks(pos.symbol, { greeks: posGreeks, iv: posIv, spot: posSpot, nowMs });
      }
    }

    if (!posGreeks) {
      const cachedGreeks = marketCache.getGreeks(pos.symbol, nowMs);
      if (cachedGreeks.known) {
        posGreeks = cachedGreeks.greeks;
        posIv = cachedGreeks.iv;
        greekAgeMs = cachedGreeks.ageMs ?? 0;
        greekStale = false;
      } else {
        greekStale = true;
      }
    }

    portfolioGreekItems.push({
      symbol: pos.symbol,
      qty: pos.qty,
      multiplier: pos.contract.multiplier,
      spot: posSpot,
      greeks: posGreeks,
      greekAgeMs,
      stale: greekStale,
    });

    existingStressExposures.push({
      contract: pos.contract,
      qty: pos.qty,
      spot: posSpot,
      atr5m: regime?.atr5m ?? posMeta.entryAtr ?? 0.0035,
      iv: posIv ?? 0.24,
      spreadRatio: quote ? (quote.ask - quote.bid) / quote.mid : 0.01,
      basisPerUnit: unitBasis,
      entryFeeUsd: 0,
    });

    const exitEval = evaluatePositionExit({
      contract: pos.contract,
      position: pos,
      posMeta,
      quote,
      regime,
      nyseExitOpen,
      nyseEodFlatten,
      nyseEodEscalation,
      forceDayFlatten: splitRisk.flattenPositions,
      forceDayEmergency: splitRisk.emergencyFlatten,
      forceDayReason: splitRisk.reason,
      quoteObservationKey: quote ? `${nowMs}:${quote.bid}:${quote.ask}` : null,
      cfg: config.risk,
      nowMs,
    });

    if (exitEval.updatedMeta) {
      botState.positionsMeta[pos.symbol] = exitEval.updatedMeta;
    }

    const workingSell = activeOwnedSellBySymbol.get(pos.symbol) ?? null;
    if (workingSell) {
      const isEmergencyNow = Boolean(exitEval.emergency || nyseEodEscalation || splitRisk.emergencyFlatten);
      const totalExitElapsedSec = Math.max(0, (nowMs - workingSell.firstAcceptedAtMs) / 1000);
      const desiredStage = isEmergencyNow
        ? 3
        : totalExitElapsedSec >= 45
          ? 2
          : totalExitElapsedSec >= 20
            ? 1
            : 0;

      if (desiredStage > Number(workingSell.stage ?? 0) && !workingSell.cancelRequestedAtMs) {
        try {
          await client.cancelOptionOrder(workingSell.rawOrder);
          workingSell.cancelRequestedAtMs = nowMs;
          workingSell.cancelReason = `exit_stage_escalation_${workingSell.stage}_to_${desiredStage}`;
          botState.pendingExitEscalations[pos.symbol] = {
            firstAcceptedAtMs: workingSell.firstAcceptedAtMs,
            targetStage: desiredStage,
          };
          diagnostics.cancelledOrders.push({
            client_order_id: workingSell.clientOrderId,
            symbol: pos.symbol,
            reason: workingSell.cancelReason,
          });
        } catch (err) {
          diagnostics.skippedReasons.push(`cancel_sell_err_${pos.symbol}:${err.message}`);
        }
      }
      // Wait for terminal cancel & partial-fill reconciliation before submitting replacement sell!
      continue;
    }

    if (!exitEval.shouldExit) continue;

    const closeQty =
      snapQtyToIncrement(
        pos.qty,
        pos.contract.minQty,
        pos.contract.qtyIncrement,
        pos.contract.qtyDecimals,
      ) ?? pos.qtyText;

    const isEmergencyExit = Boolean(exitEval.emergency || nyseEodEscalation || splitRisk.emergencyFlatten);
    const verifiedBid =
      quote && quote.bid > 0
        ? quote.bid
        : isEmergencyExit && Number(pos.markPrice) > 0
          ? Number(pos.markPrice)
          : null;

    if (!(verifiedBid > 0)) {
      diagnostics.skippedReasons.push(`exit_deferred_missing_verified_bid:${pos.symbol}`);
      continue;
    }

    const escalationState = botState.pendingExitEscalations[pos.symbol] ?? null;
    const elapsedExitSec = escalationState
      ? Math.max(0, (nowMs - Number(escalationState.firstAcceptedAtMs ?? nowMs)) / 1000)
      : 0;
    const exitStage = isEmergencyExit ? 3 : elapsedExitSec >= 45 ? 2 : elapsedExitSec >= 20 ? 1 : 0;

    const sellLimitPrice = buildStagedExitLimitPrice({
      bid: verifiedBid,
      ask: quote?.ask ?? verifiedBid,
      priceIncrement: pos.contract.priceIncrement,
      elapsedSec: elapsedExitSec,
      emergency: isEmergencyExit,
    });

    const verified = await registry.verifySymbolLive(pos.symbol, { forceRefresh: true, nowMs });
    if (verified && !verified.tradable && !config.dryRun) {
      diagnostics.skippedReasons.push(`exit_deferred_not_tradable:${pos.symbol}`);
      continue;
    }
    if (!sellLimitPrice) {
      diagnostics.skippedReasons.push(`exit_deferred_no_limit_price:${pos.symbol}`);
      continue;
    }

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
        persistFn: persistIfLive,
        nowMs,
      });
      const firstAcceptedAtMs = escalationState?.firstAcceptedAtMs ?? nowMs;
      delete botState.pendingExitEscalations[pos.symbol];

      if (!config.dryRun) {
        diagnostics.liveOrdersSent += 1;
        botState.ordersSubmitted += 1;
        const respOrd = res?.order ?? res ?? {};
        const filledImmediately = Number(respOrd.filled_qty ?? 0);
        const totalOrdQty = Number(finalOrderReq.qty);
        const st = String(respOrd.status ?? 'accepted').toLowerCase();
        if (filledImmediately < totalOrdQty - 1e-9 && ACTIVE_ORDER_STATUSES.has(st)) {
          botState.workingOrders[finalOrderReq.client_order_id] = {
            id: respOrd.id ?? null,
            clientOrderId: finalOrderReq.client_order_id,
            symbol: pos.symbol,
            side: 'sell',
            status: st,
            limitPrice: Number(finalOrderReq.limit_price),
            qty: totalOrdQty,
            filledQty: filledImmediately,
            remainingQty: Math.max(0, totalOrdQty - filledImmediately),
            stage: exitStage,
            repriceCount: 0,
            firstAcceptedAtMs,
            stageStartedAtMs: nowMs,
            cancelRequestedAtMs: null,
            cancelReason: null,
          };
        }
        // NOTE: Do NOT delete positionsMeta[pos.symbol] or start postExitCooldownMs here!
        // Exposure remains tracked until GET /v1/positions confirms qty === 0!
      }
      diagnostics.plannedOrders.push({
        action: 'EXIT',
        stage: exitStage,
        emergency: isEmergencyExit,
        reason: exitEval.reason,
        order: finalOrderReq,
      });
      actions.push({ type: 'exit', stage: exitStage, reason: exitEval.reason, order: finalOrderReq, response: res });
    } catch (err) {
      botState.rejectBackoffBySymbol[pos.symbol] = nowMs + (err.shortBackoffMs ?? 60_000);
      diagnostics.skippedReasons.push(`exit_err_${pos.symbol}:${err.message}`);
    }
  }

  // 15:58 ET Flat Reconciliation Incident Check: any open position or working option order at >= 15:58 ET is an incident!
  if (nyseFlatCheck && (openPositions.length > 0 || activeOwnedOrdersByCid.size > 0)) {
    diagnostics.eodResidualIncident = true;
    diagnostics.skippedReasons.push(
      `eod_unfilled_residual_incident(openPositions=${openPositions.length},workingOrders=${activeOwnedOrdersByCid.size})`,
    );
  }

  const buildSummary = (candidatesCount = 0) => {
    const portfolioGreeks = computePortfolioGreeksSummary(portfolioGreekItems);
    return {
      equity: venueMarkEquity,
      venueMarkEquity: Number(valuation.venueMarkEquity.toFixed(2)),
      trueMidEquity: Number(valuation.midEquity.toFixed(2)),
      midEquity: Number(valuation.midEquity.toFixed(2)),
      fairDriftEquity: Number(valuation.fairDriftEquity.toFixed(2)),
      executableLiquidationEquity: Number(valuation.executableLiquidationEquity.toFixed(2)),
      entrySpreadCreditUsd: Number(valuation.entrySpreadCreditUsd.toFixed(2)),
      valuationIncomplete: valuation.valuationIncomplete,
      reconciliationOk: diagnostics.reconciliationOk,
      eodResidualIncident: diagnostics.eodResidualIncident,
      splitShield: splitRisk.reason,
      splitPhase: splitRisk.phase,
      waveIndex: splitRisk.waveIndex,
      ratchetedDailyFloorPct: Number((splitRisk.ratchetedDailyFloorPct * 100).toFixed(3)),
      nyseSplitKey,
      nyseEntryOpen,
      nyseEodFlatten,
      enableDeribit: config.enableDeribit,
      usOptionFills: botState.usOptionFills,
      totalOptionFills: botState.totalOptionFills,
      deployedUsd: Number(currentDeployedUsd.toFixed(2)),
      pendingBuyReservedUsd: Number(pendingBuyReservedUsd.toFixed(2)),
      deployedPct: Number(((currentDeployedUsd / venueMarkEquity) * 100).toFixed(2)),
      cashBufferPct: Number((100 - (currentDeployedUsd / venueMarkEquity) * 100).toFixed(2)),
      openPositions: openPositions.length,
      workingOptionOrders: activeOwnedOrdersByCid.size,
      activeBuckets: [...heldBuckets],
      portfolioGreeks,
      candidatesEvaluated: candidatesCount,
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
                cached: Boolean(r.fromCache),
              }
            : { ready: false },
        ]),
      ),
    };
  };

  // 9. ENTRY GATES: Block opens if reconciliation failed, EOD/cutoff reached, split halted/paused, or slots full
  if (!diagnostics.reconciliationOk) {
    diagnostics.summary = buildSummary(0);
    return {
      diagnostics,
      actions,
      equity: venueMarkEquity,
      trueMidEquity: valuation.midEquity,
      fairDriftEquity: valuation.fairDriftEquity,
      nyseSplitKey,
      nyseEntryOpen,
    };
  }

  if (nyseEodFlatten || (nyseEntryCutoff && !config.enableDeribit)) {
    diagnostics.skippedReasons.push(
      nyseEodFlatten
        ? 'nyse_eod_1548_flatten_window_no_entries'
        : `us_opra_intraday_only_0945_1545_ET(ny=${nyClock.weekday}_${nyClock.dateStr}_${String(nyClock.hour).padStart(2, '0')}:${String(nyClock.minute).padStart(2, '0')}_ET)`,
    );
    diagnostics.summary = buildSummary(0);
    return {
      diagnostics,
      actions,
      equity: venueMarkEquity,
      trueMidEquity: valuation.midEquity,
      fairDriftEquity: valuation.fairDriftEquity,
      nyseSplitKey,
      nyseEntryOpen,
    };
  }

  if (splitRisk.haltNewEntries) {
    diagnostics.skippedReasons.push(`nyse_split_halted:${splitRisk.reason}`);
    diagnostics.summary = buildSummary(0);
    return {
      diagnostics,
      actions,
      equity: venueMarkEquity,
      trueMidEquity: valuation.midEquity,
      fairDriftEquity: valuation.fairDriftEquity,
      nyseSplitKey,
      nyseEntryOpen,
    };
  }

  if (activePositionCount >= config.risk.maxConcurrentPositions) {
    diagnostics.skippedReasons.push('max_concurrent_positions_full');
    diagnostics.summary = buildSummary(0);
    return {
      diagnostics,
      actions,
      equity: venueMarkEquity,
      trueMidEquity: valuation.midEquity,
      fairDriftEquity: valuation.fairDriftEquity,
      nyseSplitKey,
      nyseEntryOpen,
    };
  }

  // 9A. Handle single 90s->120s mid-bounded reprice for recently cancelled stage-0 entry orders
  for (const [repriceSym, rep] of Object.entries(botState.pendingEntryReprices)) {
    if (activeOwnedBuyBySymbol.has(repriceSym)) continue;
    const alreadyHeldQty = openPositions.find((p) => p.symbol === repriceSym)?.qty ?? 0;
    const remainingAfterCancelRace = Number.isFinite(Number(rep.targetTotalQty))
      ? Math.max(0, Number(rep.targetTotalQty) - alreadyHeldQty)
      : Number(rep.remainingQty ?? 0);
    const totalLifetimeMs = nowMs - Number(rep.firstAcceptedAtMs ?? 0);
    if (
      remainingAfterCancelRace <= 0 ||
      alreadyHeldQty > 0 ||
      totalLifetimeMs >= 120_000 ||
      !nyseEntryOpen ||
      activePositionCount >= config.risk.maxConcurrentPositions
    ) {
      delete botState.pendingEntryReprices[repriceSym];
      continue;
    }
    const contract = await registry.verifySymbolLive(repriceSym, { nowMs });
    const regime = contract ? regimes.get(contract.underlying) : null;
    if (
      !contract ||
      !contract.tradable ||
      contract.closeOnly ||
      !regime?.ready ||
      regime.fromCache ||
      (regime.desiredOptionType !== contract.optionType)
    ) {
      delete botState.pendingEntryReprices[repriceSym];
      continue;
    }
    const chain = await getUsChainCached(contract.underlying).catch(() => null);
    const freshQuote = chain?.quotes?.find((q) => q.symbol === repriceSym) ?? null;
    const qValid = validateExecutableOptionQuote(freshQuote, {
      requiredQty: rep.remainingQty,
      side: 'buy',
      nowMs,
      requireRealtimeTimestamps: config.requireRealtimeQuotes,
      requireDisplayedDepth: config.requireDisplayedDepth,
    });
    const spr = qValid.ok
      ? evaluateSpreadGate({
          bid: qValid.bid,
          ask: qValid.ask,
          venue: contract.venue,
          isExit: false,
          maxEntrySpreadRatio: splitRisk.maxEntrySpreadRatio,
        })
      : { ok: false };
    const repricedLimit = spr.ok
      ? buildEntryLimitPrice({
          bid: spr.bid,
          ask: spr.ask,
          priceIncrement: contract.priceIncrement,
          stage: 1,
        })
      : null;

    delete botState.pendingEntryReprices[repriceSym];
    if (!repricedLimit) continue;

    const repriceQtyText = snapQtyToIncrement(
      rep.remainingQty,
      contract.minQty,
      contract.qtyIncrement,
      contract.qtyDecimals,
    );
    if (!repriceQtyText) continue;

    const repriceCand = {
      contract,
      quote: { ...freshQuote, bid: spr.bid, ask: spr.ask, mid: spr.mid, spread: spr.spread, spreadRatio: spr.spreadRatio },
      entryLimitPrice: Number(repricedLimit),
      spot: regime.spot,
      atr5m: regime.atr5m,
      iv: rep.entryContext?.iv ?? 0.24,
      underlyingEr: regime.blendedEr,
      fastEr: regime.er5m,
      totalScore: 0.85,
    };
    const sizing = sizeOptionEntry({
      candidate: repriceCand,
      equity: venueMarkEquity,
      availableCashUsd: availableCashUsd !== null ? Math.max(0, availableCashUsd - pendingBuyReservedUsd) : null,
      splitOpenEquity: splitRisk.dayState.openEquity,
      fairDriftDayReturn: splitRisk.fairDriftDayReturn,
      ratchetedDailyFloorPct: splitRisk.ratchetedDailyFloorPct,
      currentDeployedUsd,
      openPositionCount: activePositionCount,
      existingStressExposures,
      heldUnderlyings,
      heldBuckets,
      enableDeribit: config.enableDeribit,
      nowMs,
      cfg: config.risk,
    });
    if (!sizing.ok) continue;

    const finalRepriceQty = Math.min(Number(repriceQtyText), sizing.qtyNum);
    const snappedFinalQty = snapQtyToIncrement(
      finalRepriceQty,
      contract.minQty,
      contract.qtyIncrement,
      contract.qtyDecimals,
    );
    if (!snappedFinalQty) continue;

    botState.seq += 1;
    const repriceReq = {
      client_order_id: `mf1.${config.commit8}.${botState.seq}`,
      symbol: contract.symbol,
      asset_class: 'option',
      side: 'buy',
      type: 'limit',
      limit_price: repricedLimit,
      qty: snappedFinalQty,
      position_effect: 'open',
      time_in_force: 'day',
    };
    const entryCtx = {
      entryBidAtOpen: spr.bid,
      entryMidAtOpen: spr.mid,
      entrySpreadAtOpen: spr.spread,
      quoteVerified: true,
      entryUnderlyingPx: regime.spot,
      entryAtr: regime.atr5m,
      iv: repriceCand.iv,
    };
    try {
      const { res, finalOrderReq } = await submitWithVolumeCapAdaptation({
        client,
        botState,
        commit8: config.commit8,
        orderReq: repriceReq,
        contract,
        entryContext: entryCtx,
        persistFn: persistIfLive,
        nowMs,
      });
      const qNum = Number(finalOrderReq.qty);
      const feeUsd = estimateOptionFeeUsd({
        venue: contract.venue,
        spot: regime.spot,
        optionPrice: Number(repricedLimit),
        qty: qNum,
        side: 'buy',
        asOfMs: nowMs,
      });
      const outlayUsd = qNum * Number(repricedLimit) * contract.multiplier + feeUsd;
      if (!config.dryRun) {
        diagnostics.liveOrdersSent += 1;
        botState.ordersSubmitted += 1;
        botState.workingOrders[finalOrderReq.client_order_id] = {
          id: res?.order?.id ?? null,
          clientOrderId: finalOrderReq.client_order_id,
          symbol: contract.symbol,
          side: 'buy',
          status: String(res?.order?.status ?? 'accepted').toLowerCase(),
          limitPrice: Number(finalOrderReq.limit_price),
          qty: qNum,
          filledQty: Number(res?.order?.filled_qty ?? 0),
          remainingQty: Math.max(0, qNum - Number(res?.order?.filled_qty ?? 0)),
          stage: 1,
          repriceCount: 1,
          firstAcceptedAtMs: rep.firstAcceptedAtMs,
          stageStartedAtMs: nowMs,
          cancelRequestedAtMs: null,
          cancelReason: null,
          entryContext: entryCtx,
        };
      }
      pendingBuyReservedUsd += outlayUsd;
      currentDeployedUsd += outlayUsd;
      activePositionCount += 1;
      heldUnderlyings.add(contract.underlying);
      heldBuckets.add(sizing.bucketKey);
      diagnostics.plannedOrders.push({
        action: 'REPRICE_ENTRY_MID',
        stage: 1,
        spreadPct: Number((spr.spreadRatio * 100).toFixed(2)),
        premiumUsd: Number(outlayUsd.toFixed(2)),
        order: finalOrderReq,
      });
      actions.push({ type: 'reprice_entry', order: finalOrderReq, response: res });
    } catch (err) {
      diagnostics.skippedReasons.push(`reprice_err_${repriceSym}:${err.message}`);
    }
  }

  // 10. NEW ENTRY DISCOVERY PASS (Strict Allowlist + <= 1.15% Hard Spread Gate + Fresh Non-Cached Regimes Only!)
  const maxContractBudgetUsd = venueMarkEquity * config.risk.maxPerContractFrac;
  const allRankedCandidates = [];

  if (nyseEntryOpen) {
    for (const sym of config.usUnderlyings) {
      if (!isAllowedUsBuyUnderlying(sym, config.usUnderlyings)) {
        diagnostics.skippedReasons.push(`allowlist_blocked:${sym}`);
        continue;
      }
      const bucket = resolveUsCorrelationBucket(sym);
      if (heldUnderlyings.has(sym) || heldBuckets.has(bucket)) continue;

      const lastEntryTs = Number(botState.lastTradeAtByUnderlying[sym] ?? 0);
      const lastExitTs = Number(botState.lastExitAtByUnderlying[sym] ?? 0);
      if (nowMs - lastEntryTs < config.cooldownMs) continue;
      if (nowMs - lastExitTs < config.risk.postExitCooldownMs) {
        diagnostics.skippedReasons.push(`post_exit_25m_cooldown:${sym}`);
        continue;
      }

      const regime = regimes.get(sym);
      if (!regime?.ready || regime.direction === 0) continue;
      // Require fresh non-cached candle validation before opening new positions!
      if (regime.fromCache) {
        diagnostics.skippedReasons.push(`cached_regime_pause_opens:${sym}`);
        continue;
      }

      try {
        const chain = await getUsChainCached(sym);
        const rawCandidates = [];
        for (const q of chain.quotes ?? []) {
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
          maxEntrySpreadRatio: splitRisk.maxEntrySpreadRatio,
          allowlist: config.usUnderlyings,
          minRequiredEr: splitRisk.minEntryEr,
          requireRealtimeTimestamps: config.requireRealtimeQuotes,
          requireDisplayedDepth: config.requireDisplayedDepth,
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

  // Optional Deribit path (disabled by default: `ENABLE_DERIBIT=false`)
  if (config.enableDeribit) {
    for (const u of config.deribitUnderlyings) {
      const normU = u.startsWith('BTC') ? 'BTC-USD' : 'ETH-USD';
      if (heldUnderlyings.has(normU)) continue;
      const lastTs = Number(botState.lastTradeAtByUnderlying[normU] ?? 0);
      const lastExitTs = Number(botState.lastExitAtByUnderlying[normU] ?? 0);
      if (nowMs - lastTs < config.cooldownMs || nowMs - lastExitTs < config.risk.postExitCooldownMs) continue;

      const regime = regimes.get(normU);
      if (!regime?.ready || regime.direction === 0 || regime.fromCache) continue;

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
          preCandidates.push({ contract, quote: sumQuote });
        }

        const preRanked = rankOptionCandidates({
          candidates: preCandidates,
          regime,
          maxContractBudgetUsd,
          maxEntrySpreadRatio: 0.035,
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
          maxEntrySpreadRatio: 0.035,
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

  const minScoreThreshold = splitRisk.waveIndex >= 2 ? 0.58 : 0.50;
  let entriesThisCycle = 0;

  for (const cand of allRankedCandidates) {
    if (entriesThisCycle >= config.risk.maxConcurrentPositions) break;
    if (activePositionCount >= config.risk.maxConcurrentPositions) break;
    if (cand.totalScore < minScoreThreshold) continue;
    if (cand.contract.venue === 'ALPACA_OPRA' && !nyseEntryOpen) continue;

    // Re-check quote freshness, spread gate & inside-spread limit price immediately at send time!
    const sendTimeQuoteCheck = validateExecutableOptionQuote(cand.quote, {
      requiredQty: cand.contract.minQty,
      side: 'buy',
      nowMs,
      requireRealtimeTimestamps: config.requireRealtimeQuotes,
      requireDisplayedDepth: config.requireDisplayedDepth,
    });
    if (!sendTimeQuoteCheck.ok) {
      diagnostics.skippedReasons.push(`send_time_quote_reject_${cand.contract.symbol}:${sendTimeQuoteCheck.reason}`);
      continue;
    }

    const sendTimeSpread = evaluateSpreadGate({
      bid: sendTimeQuoteCheck.bid,
      ask: sendTimeQuoteCheck.ask,
      venue: cand.contract.venue,
      isExit: false,
      maxEntrySpreadRatio: splitRisk.maxEntrySpreadRatio,
    });
    if (!sendTimeSpread.ok) {
      diagnostics.skippedReasons.push(`send_time_spread_reject_${cand.contract.symbol}:${sendTimeSpread.reason}`);
      continue;
    }

    const buyLimitPrice = buildEntryLimitPrice({
      bid: sendTimeSpread.bid,
      ask: sendTimeSpread.ask,
      priceIncrement: cand.contract.priceIncrement,
      stage: 0,
    });
    if (!buyLimitPrice) {
      diagnostics.skippedReasons.push(`no_inside_spread_tick_${cand.contract.symbol}`);
      continue;
    }

    const pricedCandidate = {
      ...cand,
      entryLimitPrice: Number(buyLimitPrice),
    };

    const sizing = sizeOptionEntry({
      candidate: pricedCandidate,
      equity: venueMarkEquity,
      availableCashUsd: availableCashUsd !== null ? Math.max(0, availableCashUsd - pendingBuyReservedUsd) : null,
      splitOpenEquity: splitRisk.dayState.openEquity,
      fairDriftDayReturn: splitRisk.fairDriftDayReturn,
      ratchetedDailyFloorPct: splitRisk.ratchetedDailyFloorPct,
      currentDeployedUsd,
      openPositionCount: activePositionCount,
      existingStressExposures,
      heldUnderlyings,
      heldBuckets,
      enableDeribit: config.enableDeribit,
      nowMs,
      cfg: config.risk,
    });

    if (!sizing.ok) {
      diagnostics.skippedReasons.push(`size_skip_${cand.contract.symbol}:${sizing.reason}`);
      continue;
    }

    const currGreeks = computePortfolioGreeksSummary(portfolioGreekItems);
    const addedThetaBleed =
      sizing.qtyNum * cand.contract.multiplier * Math.max(0, -(cand.greeks.thetaPerDay ?? 0));
    if (currGreeks.dailyThetaBleedUsd + addedThetaBleed > venueMarkEquity * config.risk.maxDailyThetaBleedFrac) {
      diagnostics.skippedReasons.push(`theta_cap_skip_${cand.contract.symbol}`);
      continue;
    }

    // In shadow mode (when venue-side <= 1.15% fill-time guarantee is required without live execution), plan only.
    if (config.shadowMode) {
      diagnostics.plannedOrders.push({
        action: 'SHADOW_ENTER_LONG',
        bucket: sizing.bucketKey,
        wave: splitRisk.waveIndex,
        score: Number(cand.totalScore.toFixed(4)),
        spreadPct: Number((sendTimeSpread.spreadRatio * 100).toFixed(2)),
        delta: Number(cand.greeks.delta.toFixed(3)),
        ivPct: Number((cand.iv * 100).toFixed(1)),
        premiumUsd: sizing.estimatedPremiumUsd,
        incrementalStressUsd: sizing.incrementalStressUsd,
        order: {
          symbol: cand.contract.symbol,
          side: 'buy',
          type: 'limit',
          limit_price: buyLimitPrice,
          qty: sizing.qtyText,
        },
      });
      continue;
    }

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

    const candRegime = regimes.get(cand.contract.underlying);
    const entryContext = {
      entryBidAtOpen: sendTimeSpread.bid,
      entryMidAtOpen: sendTimeSpread.mid,
      entrySpreadAtOpen: sendTimeSpread.spread,
      quoteVerified: true,
      entryUnderlyingPx: cand.spot,
      entryAtr: candRegime?.atr5m ?? cand.atr5m ?? 0.004,
      iv: cand.iv,
    };

    try {
      const { res, finalOrderReq, downsized } = await submitWithVolumeCapAdaptation({
        client,
        botState,
        commit8: config.commit8,
        orderReq,
        contract: cand.contract,
        entryContext,
        persistFn: persistIfLive,
        nowMs,
      });
      const finalQtyNum = Number(finalOrderReq.qty);
      const finalFeeUsd = estimateOptionFeeUsd({
        venue: cand.contract.venue,
        spot: cand.spot,
        optionPrice: Number(buyLimitPrice),
        qty: finalQtyNum,
        side: 'buy',
        asOfMs: nowMs,
      });
      const finalAllInOutlayUsd = finalQtyNum * Number(buyLimitPrice) * cand.contract.multiplier + finalFeeUsd;

      if (!config.dryRun) {
        diagnostics.liveOrdersSent += 1;
        botState.ordersSubmitted += 1;
        botState.lastTradeAtByUnderlying[cand.contract.underlying] = nowMs;

        const respOrd = res?.order ?? res ?? {};
        const filledQty = Number(respOrd.filled_qty ?? 0);
        const ordStatus = String(respOrd.status ?? 'accepted').toLowerCase();

        if (filledQty < finalQtyNum - 1e-9 && ACTIVE_ORDER_STATUSES.has(ordStatus)) {
          botState.workingOrders[finalOrderReq.client_order_id] = {
            id: respOrd.id ?? null,
            clientOrderId: finalOrderReq.client_order_id,
            symbol: cand.contract.symbol,
            side: 'buy',
            status: ordStatus,
            limitPrice: Number(finalOrderReq.limit_price),
            qty: finalQtyNum,
            filledQty,
            remainingQty: Math.max(0, finalQtyNum - filledQty),
            stage: 0,
            repriceCount: 0,
            firstAcceptedAtMs: nowMs,
            stageStartedAtMs: nowMs,
            cancelRequestedAtMs: null,
            cancelReason: null,
            entryContext,
          };
        }

        // Only initialize positionsMeta immediately if an immediate fill occurred on submission;
        // otherwise workingOrders carries `entryContext` until `reconcileOptionFills` sees the fill!
        if (filledQty > 0) {
          botState.positionsMeta[cand.contract.symbol] = {
            ...(botState.positionsMeta[cand.contract.symbol] ?? {}),
            entryFillPrice: Number(respOrd.avg_fill_price ?? finalOrderReq.limit_price),
            entryBidAtOpen: entryContext.entryBidAtOpen,
            entryMidAtOpen: entryContext.entryMidAtOpen,
            entrySpreadAtOpen: entryContext.entrySpreadAtOpen,
            quoteVerified: true,
            entryUnderlyingPx: entryContext.entryUnderlyingPx,
            entryAtr: entryContext.entryAtr,
            openedAtMs: nowMs,
            venue: cand.contract.venue,
          };
        }
      }

      pendingBuyReservedUsd += finalAllInOutlayUsd;
      currentDeployedUsd += finalAllInOutlayUsd;
      activePositionCount += 1;
      heldUnderlyings.add(cand.contract.underlying);
      if (sizing.bucketKey) heldBuckets.add(sizing.bucketKey);
      entriesThisCycle += 1;

      existingStressExposures.push({
        contract: cand.contract,
        qty: finalQtyNum,
        spot: cand.spot,
        atr5m: cand.atr5m ?? 0.0035,
        iv: cand.iv,
        spreadRatio: sendTimeSpread.spreadRatio,
        basisPerUnit: Number(buyLimitPrice),
        entryFeeUsd: finalFeeUsd,
      });

      portfolioGreekItems.push({
        symbol: cand.contract.symbol,
        qty: finalQtyNum,
        multiplier: cand.contract.multiplier,
        spot: cand.spot,
        greeks: cand.greeks,
        greekAgeMs: 0,
        stale: false,
      });
      marketCache.recordGreeks(cand.contract.symbol, {
        greeks: cand.greeks,
        iv: cand.iv,
        spot: cand.spot,
        nowMs,
      });

      diagnostics.plannedOrders.push({
        action: 'ENTER_LONG',
        bucket: sizing.bucketKey,
        wave: splitRisk.waveIndex,
        downsized,
        score: Number(cand.totalScore.toFixed(4)),
        spreadPct: Number((sendTimeSpread.spreadRatio * 100).toFixed(2)),
        roundTripCostPct: Number(((cand.roundTripCostFrac ?? 0) * 100).toFixed(2)),
        delta: Number(cand.greeks.delta.toFixed(3)),
        ivPct: Number((cand.iv * 100).toFixed(1)),
        premiumUsd: Number(finalAllInOutlayUsd.toFixed(2)),
        incrementalStressUsd: sizing.incrementalStressUsd,
        order: finalOrderReq,
      });
      actions.push({ type: 'entry', candidate: cand, sizing, order: finalOrderReq, response: res });
    } catch (err) {
      botState.rejectBackoffBySymbol[cand.contract.symbol] = nowMs + (err.shortBackoffMs ?? 120_000);
      diagnostics.skippedReasons.push(`entry_err_${cand.contract.symbol}:${err.message}`);
    }
  }

  diagnostics.summary = buildSummary(allRankedCandidates.length);
  return {
    diagnostics,
    actions,
    equity: venueMarkEquity,
    trueMidEquity: valuation.midEquity,
    fairDriftEquity: valuation.fairDriftEquity,
    nyseSplitKey,
    nyseEntryOpen,
  };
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
  const pollSec = Math.max(10, Number(env.POLL_INTERVAL_SEC ?? '45'));
  const fastManagePollSec = Math.max(5, Number(env.FAST_EXIT_POLL_SEC ?? '12'));
  const cooldownMs = Math.max(60_000, Number(env.UNDERLYING_COOLDOWN_SEC ?? '600') * 1000);
  const deribitApiUrl = env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public';
  const shadowMode = env.SHADOW_MODE === '1' || env.SHADOW_MODE === 'true';
  const requireRealtimeQuotes = env.REQUIRE_REALTIME_QUOTES === '1' || env.REQUIRE_REALTIME_QUOTES === 'true';
  const requireDisplayedDepth = env.REQUIRE_DISPLAYED_DEPTH === '1' || env.REQUIRE_DISPLAYED_DEPTH === 'true';
  const allowHighConviction12Pct =
    env.ALLOW_HIGH_CONVICTION_12PCT === '1' || env.ALLOW_HIGH_CONVICTION_12PCT === 'true';

  const rawUsList = (env.US_UNDERLYINGS ?? DEFAULT_US_UNDERLYINGS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => isAllowedUsBuyUnderlying(s));
  const usUnderlyings = rawUsList.length > 0 ? rawUsList : [...DEFAULT_US_UNDERLYINGS];
  const deribitUnderlyings = (env.DERIBIT_UNDERLYINGS ?? DEFAULT_DERIBIT_UNDERLYINGS.join(','))
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  return {
    dryRun,
    runOnce,
    enableDeribit,
    shadowMode,
    requireRealtimeQuotes,
    requireDisplayedDepth,
    baseUrl,
    apiKey,
    commit8: commit8Raw.toLowerCase(),
    stateFilePath,
    pollSec,
    fastManagePollSec,
    cooldownMs,
    deribitApiUrl,
    usUnderlyings,
    deribitUnderlyings,
    risk: {
      ...RISK_DEFAULTS,
      allowHighConviction12Pct,
    },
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
  const marketCache = new MarketDataCache({ maxTtlMs: 240_000 });

  console.log(
    `[Vega Intraday OPRA v5.0] starting (dryRun=${config.dryRun}, once=${config.runOnce}, shadowMode=${config.shadowMode}, enableDeribit=${config.enableDeribit}, commit8=${config.commit8}, stateFile=${config.stateFilePath})`,
  );

  while (true) {
    let sleepSec = config.pollSec;
    try {
      const { diagnostics } = await runStrategyCycle({
        client,
        registry,
        yahooChain,
        marketCache,
        botState,
        config,
      });

      if (!config.dryRun) {
        saveBotState(config.stateFilePath, botState);
      }

      if (
        (diagnostics.summary?.openPositions ?? 0) > 0 ||
        (diagnostics.summary?.workingOptionOrders ?? 0) > 0
      ) {
        sleepSec = config.fastManagePollSec;
      }

      console.log(
        JSON.stringify({
          ts: diagnostics.timestamp,
          dryRun: diagnostics.dryRun,
          liveOrdersSent: client.metrics.orderPostCalls,
          summary: diagnostics.summary,
          plannedOrders: diagnostics.plannedOrders,
          cancelledOrders: diagnostics.cancelledOrders,
          skipped: diagnostics.skippedReasons.slice(0, 10),
        }),
      );
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      if (config.dryRun) throw err;
    }

    if (config.runOnce) break;
    await new Promise((r) => setTimeout(r, sleepSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

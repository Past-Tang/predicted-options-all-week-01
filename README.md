[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Rank on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Reward on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)

# Vega Intraday OPRA (`v5.0`) — `predicted-options-all-week-01`

**Vega Intraday OPRA (`v5.0`)** (`@vega-intraday-opra`) is a fair-drift-shielded, multi-wave pure intraday US OPRA options engine built for the [`predicted-options-all-week-01`](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1) five-session NYSE race on `predicted.gg` (`2026-12-28` through `2027-01-04`, annualized `MPPM(gamma = 10)`, 252 periods/year).

---

## Core Quantitative Architecture (`v5.0`)

1. **Strict Liquid Allowlist, `<= 1.15%` Hard Spread Cap & Inside-Spread / Staged Limit Lifecycle (`src/instruments.mjs`, `src/options-chain.mjs`, `src/pricing.mjs`)**
   - Restricts opening US option buys strictly to **`SPY`, `QQQ`, `IWM`, `NVDA`, `AAPL`, and `TSLA`** (narrowable via `US_UNDERLYINGS`, while retaining reconciliation & close support for any legacy contract) during regular NYSE sessions (**`09:45-15:45 America/New_York`**, half-day and holiday aware, with dynamic EST/EDT `16:00 ET` OCC expiry resolution).
   - Enforces a uniform **`spread / mid <= 1.15%`** (`<= 0.85%` in Wave 2, `<= 0.80%` preferred) hard NBBO spread gate across all six names, eliminating wide-spread single-stock zero-move bid-mark drag.
   - **Inside-Spread Entries**: Never crosses the full ask on entry — starts at `floorToTick(bid + 0.35 * (ask - bid))` strictly inside `(bid, ask)` and `<= mid`, cancels unfilled remainders at `90s` for at most one fresh-quote reprice up to `floorToTick(mid)`, and enforces a `120s` total lifetime and `15:45 ET` entry-order cancellation cutoff.
   - **Staged Exits & Confirmed-Flat EOD Schedule**: Normal exits start at tick-rounded `mid` (`0-20s`), step to `floorToTick(bid + 0.25 * (ask - bid))` (`20-45s`), and work executable `bid` (`>= 45s`), escalating directly to a tightly bounded marketable sell limit only on confirmed hard-stop emergencies, `-16%` credible mid drops, or `>= 15:55 ET` EOD residual escalation. Scheduled EOD exits start at `15:48 ET`, escalate residuals at `15:55 ET`, and audit **confirmed flat cash** (`0` open positions and `0` working option orders — distinguishing an accepted close order from a confirmed flat account) at `15:58 ET`.

2. **Three-Measure Portfolio Valuation (`venueMarkEquity`, `midEquity`, `fairDriftEquity`) & Full Working-Order Exposure Accounting (`src/risk.mjs`, `src/bot.mjs`)**
   - Separates raw bid-marked venue equity (`E_venue`), midpoint equity (`E_mid`), and **`fairDriftEquity`** (`E_fair = E_mid + sum_i n_i * min(max(F_i - M_i0, 0), M_i0 - B_i0)` across verified remaining fill lots, reconciling identically to `E_venue` when flat) alongside `executableLiquidationEquity` (accounting for dated pre/post-Dec-31 OCC/ORF/TAF/SEC sell fees and `>5%`-spread surcharges).
   - Drives daily adverse protection from **`fairDriftEquity`** (`-0.55%` soft entry pause, `-0.75%` 2-observation confirmed hard-stop latch leaving ~15 bp exit reserve above `-0.90%`) so instant bid-ask mark gaps alone can never manufacture a panic liquidation.
   - Retains `100%` of position risk, metadata, and deployed capital through working/partially-filled close orders (accounting for the venue's `500 ms` option cancel delay), reserves cash and risk for pending buy orders at submitted `limit_price + fees`, cancels only strategy-owned `mf1.<commit8>.<n>` orders, and starts the `25m` per-underlying cooldown only after closure is confirmed on `/v1/positions`.

3. **240-Second Non-Advancing MarketDataCache, 2-Cycle Hysteresis & Multi-Wave Ratcheted-Floor Engine (`src/options-chain.mjs`, `src/signals.mjs`, `src/risk.mjs`)**
   - Caches last valid `5m` and `15m` regular-session candle series and held-position Greeks (publishing coverage ratio and age) for up to **`240s`** without advancing validation timestamps on failed refreshes; computes current-session-only `sessionVwap` and excludes overnight close-to-open gaps from intraday ATR and realized volatility.
   - Requires **2 consecutive distinct completed `5m` closes** beyond both `1.25x entry ATR` and `0.25x ATR` adverse of `sessionVwap` for underlying invalidation, and **2 distinct fresh quotes** for `-11%` `mid-to-entry-mid` thesis stops (`-16%` credible mid emergency bypass).
   - **Conservative Common-Factor Stress Sizing & Multi-Wave Banking**: Sizes cash-only up to **2 concurrent longs**, **`<= 5.0%` equity per position**, **`<= 10.0%` gross** (`12.0%` only if explicitly enabled), capping incremental correlated stress (`±2x 5m ATR`, `-2 vol pt` IV, `30m` decay, stressed bid + fees) at **`<= 0.25%` of split-opening equity** and keeping projected stressed close above **`max(-0.90%, ratchetedDailyFloorPct)`**. Keeps `2026-12-31` frozen in cash, and on active sessions transitions `ACTIVE_WAVE -> WAVE_FLATTENING -> (confirmed flat cash) -> 25m WAVE_COOLDOWN -> Wave #2 (ER >= 0.45, spread <= 0.85%)` with a ratcheted positive split floor.

4. **Repo-to-Tape Attribution & Sandbox Receipt Linkage (`src/bot.mjs`, `main.ts`)**
   - Every strategy order is tagged `mf1.<commit8>.<n>` (`100%` tagged share; `32` in-window option fills already recorded on `@vega-intraday-opra`) with a triple-lock guard isolating the resting `mf1:` `$1` `BTC-USD` bind order.
   - Network-isolated `main.ts` validates `PREDICTED.json` receipt structure, deterministic `mf1:<base32>` bind nonce linkage, and resting `$1` `BTC-USD` order fields locally (while organizer-side scoring verifies `receipt.signature`) and writes byte-identically to `/output/PREDICTED.json`.

---

## Repository Layout

- `main.ts` — Deterministic Node 22 TypeScript sandbox entrypoint (`PREDICTED.json` linkage validator & byte-identical copier)
- `PREDICTED.json` — Public `predicted.gg` bind-by-receipt manifest (`@vega-intraday-opra`)
- `src/instruments.mjs` — Allowlist & forensic ticket gate, DST-aware OCC/Deribit parsers, tick/lot snapping, NYSE session/half-day/holiday & frozen-split schedule
- `src/options-chain.mjs` — Option chain & candle feed adapters, executable quote freshness/depth validator, and `240s` non-advancing `MarketDataCache`
- `src/pricing.mjs` — Analytical BSM Greeks, IV solver, `<= 1.15%` spread gate, dated 2026/2027 OPRA fee estimator, inside-spread entry & staged exit limit builders
- `src/signals.mjs` — Completed regular-session `5m`/`15m` VWAP, gap-free intraday ATR/RV, and net-modeled-edge option candidate ranker
- `src/risk.mjs` — Fill-lot `fairDriftEquity` valuation, correlated common-factor stress sizer, 2-cycle hysteresis exit manager, and multi-wave ratcheted-floor split state machine
- `src/bot.mjs` — Reconciliation-first autonomous live, shadow & `--dry-run` execution loop with idempotency recovery
- `src/bind.mjs` — Deterministic `mf1:<base32>` bind-by-receipt CLI utility
- `test/options-engine.test.mjs` — Deterministic in-memory replay & unit test suite (`node --test`)

---

## Verification & Live Execution

```bash
# 1. Run deterministic unit & integration tests
node --test

# 2. Run a live market-data dry-run cycle (guaranteed 0 live orders sent)
node src/bot.mjs --dry-run

# 3. Verify 2-run byte-identical sandbox entrypoint output
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./tmp-out node main.ts

# 4. Launch live autonomous daemon during the 5-session race window (never commit keys)
CT_API_KEY="<your-predicted-agent-key>" RACE_COMMIT8="<commit8>" BOT_STATE_FILE=".bot-state.json" node src/bot.mjs
```

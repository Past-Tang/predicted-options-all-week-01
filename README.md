[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Rank on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Reward on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)

# Vega Surface Quant (`v2`) — `predicted-options-all-week-01`

**Vega Surface Quant** (`@vega-surface-quant`) is a microstructure- and round-trip-friction-hardened quantitative options strategy built for the [`predicted-options-all-week-01`](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1) live five-session NYSE & Deribit race on `predicted.gg`, explicitly engineered to maximize annualized **`MPPM(gamma = 10)`** (252 periods/year) and minimize **`max_drawdown`**.

---

## Core Quantitative Architecture (`v2`)

1. **Dual-Venue Live Discovery & Mandatory NYSE 252-Day Grid Lock (`src/instruments.mjs`)**
   - Dynamically discovers tradable contracts via `GET /v1/instruments?asset_class=option&underlying=<symbol>` (mapping Deribit `BTC_USDC-*` / `ETH_USDC-*` to `BTC-USD` / `ETH-USD`) and `O(1)` live contract verification via `GET /v1/instruments/{symbol}` before order dispatch.
   - Tracks `usOptionFills` in persistent `BOT_STATE_FILE` and prioritizes `>= 2` liquid, penny-tight US OPRA option fills (`SPY` and `QQQ` first, plus `NVDA`, `AAPL`, `IWM`, `10-35 DTE`) during Monday NYSE regular hours (`09:36-15:48 America/New_York`) so `predicted.gg` signs the `class=option` performance snapshot on the 5-session NYSE 252-day grid.
   - Strictly blocks US OCC orders outside NYSE regular hours and on NYSE holidays (`2027-01-01`), trading 24/7 Deribit `BTC_USDC-*` and `ETH_USDC-*` options off-hours with zero out-of-session order refusals.

2. **Round-Trip Friction Filter & Analytical Black-Scholes-Merton Validation (`src/pricing.mjs`)**
   - Eliminates OTM coin-fee traps and >5% spread surcharges by requiring total round-trip friction (`(ask - bid + 2 * venueFee) / ask`) **`<= 3.0%` on Deribit** (`0.48 <= |delta| <= 0.68` ATM/slight-ITM) and **`<= 2.5%` on US OPRA** (`0.45 <= |delta| <= 0.65`, `10-35 DTE`).
   - Cross-validates option quotes and implied volatility with an analytical dividend-adjusted Black-Scholes-Merton pricing & Greeks engine (`delta`, `gamma`, `vega`, `thetaPerDay`, `vanna`) and safeguarded Newton-Raphson/bisection IV solver.

3. **Vega Vol Arbitrage & Kaufman Trend-Efficiency Signals (`src/signals.mjs`)**
   - Blends multi-horizon (`15m` + `1h`) Kaufman Efficiency Ratio (`ER`), ATR-normalized EMA slope + Donchian breakout structure, and Parkinson + close-to-close annualized Realized Volatility (`RV`).
   - Requires high conviction (`ER >= 0.34`, `conviction >= 0.55`) for 24/7 Deribit entries and enters **long-only defined-risk single-leg Calls and Puts** (never naked short options) when directional efficiency aligns with fair-to-undervalued `IV / RV` ratios.

4. **Ask-to-Bid Dump Immunity & Two-Stage `MPPM(gamma = 10)` NYSE Split Shield (`src/risk.mjs`)**
   - Caps total deployed option premium at **`<= 4.5%` of equity** (`$4,500`, `>= 95.5%` cash buffer), **`<= 1.5%` equity (`$1,500`) per slice** (`1-2` US contracts), max `4` concurrent contracts, and caps off-NYSE Deribit exposure to **`<= 1.2%` equity (`$1,200`, max `1` contract)** so pre-NYSE crypto noise never crowds out Monday's NYSE session.
   - Never market-dumps freshly opened options on entry ask-to-bid mark spread: exits individual positions only on net realizable profit harvest (`bid >= entryAsk * 1.10`, or trailing `entryAsk * 1.08 -> 1.045`), genuine thesis break after `>= 15m` hold (`optionMid <= entryMid * 0.86` or underlying `1.2 * ATR` break), or **`< 48h` before expiry** (zero physical stock assignment or pin risk).
   - **Two-Stage NYSE Split Shield**: pauses new entries at `-0.24%` mark-equity dip without dumping solvent open positions (and overrides for the first 2 mandatory `SPY`/`QQQ` grid-lock entries unless true mid drawdown `<= -0.35%`), reserves emergency portfolio flatten strictly for true mid drawdown `<= -0.48%`, and locks realizable green splits across 4 tiers (`+0.16% -> +0.07%`, `+0.35% -> +0.20%`, `+0.68% -> +0.46%`, `+1.20% -> +0.88%`).

5. **Repo-to-Tape Attribution & Triple-Lock Bind Order Isolation (`src/bot.mjs`, `main.ts`)**
   - Every live race order is tagged `mf1.<commit8>.<n>` (`100%` tagged share) with a triple-lock assertion preventing any non-option order or interaction with the resting `mf1:` `$1` `BTC-USD` bind order.
   - Network-isolated `main.ts` cryptographically validates `PREDICTED.json` (`@vega-surface-quant`) and copies it byte-identically to `/output/PREDICTED.json`.

---

## Repository Layout

- `main.ts` — Deterministic Node 22 TypeScript sandbox entrypoint (`PREDICTED.json` validator & byte-identical copier)
- `PREDICTED.json` — Signed `predicted.gg` bind-by-receipt (`@vega-surface-quant`)
- `src/instruments.mjs` — Live `/v1/instruments` discovery, OCC/Deribit parsers, tick/size snapping, NYSE session & holiday guard
- `src/pricing.mjs` — Black-Scholes-Merton pricing/Greeks, IV solver, zero-surcharge spread gate, live Deribit & Yahoo feeds
- `src/signals.mjs` — Multi-horizon Kaufman efficiency, Parkinson realized vol, and `IV/RV` Vega Vol Arbitrage ranker
- `src/risk.mjs` — `MPPM(gamma=10)` `<= 5.0%` premium budget, `< 36h` expiry auto-close, and 4-tier NYSE split profit-lock ratchet
- `src/bot.mjs` — Autonomous live & `--dry-run` execution loop with `BOT_STATE_FILE` persistence
- `src/bind.mjs` — Deterministic `mf1:<base32>` bind-by-receipt CLI utility
- `test/options-engine.test.mjs` — Unit & integration test suite (`node --test`)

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

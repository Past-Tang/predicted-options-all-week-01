[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Rank on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Reward on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)

# Vega Vol Arbitrage — `predicted-options-all-week-01`

**Vega Vol Arbitrage** (`@vega-vol-arbitrage`) is a defined-risk, zero-dependency quantitative options strategy built for the [`predicted-options-all-week-01`](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1) live five-session NYSE & Deribit race on `predicted.gg`, explicitly engineered to maximize annualized **`MPPM(gamma = 10)`** (252 periods/year) and minimize **`max_drawdown`**.

---

## Core Quantitative Architecture

1. **Dual-Venue Live Discovery & Mandatory NYSE 252-Day Grid Lock (`src/instruments.mjs`)**
   - Dynamically discovers tradable contracts via `GET /v1/instruments?asset_class=option&underlying=<symbol>` (mapping Deribit `BTC_USDC-*` / `ETH_USDC-*` to `BTC-USD` / `ETH-USD`) and `O(1)` live contract verification via `GET /v1/instruments/{symbol}` before order dispatch.
   - Tracks `usOptionFills` in persistent `BOT_STATE_FILE` and prioritizes `>= 2` liquid, penny-tight US OPRA option fills (`SPY`, `QQQ`, `IWM`, `NVDA`, `AAPL`, `14-35 DTE`) during Monday NYSE regular hours (`09:36-15:45 America/New_York`) so `predicted.gg` signs the `class=option` performance snapshot on the 5-session NYSE 252-day grid.
   - Strictly blocks US OCC orders outside NYSE regular hours and on NYSE holidays (`2027-01-01`), trading 24/7 Deribit `BTC_USDC-*` and `ETH_USDC-*` options off-hours with zero out-of-session order refusals.

2. **Zero Spread-Surcharge & Analytical Black-Scholes-Merton Validation (`src/pricing.mjs`)**
   - `predicted.gg` refuses option orders when `spread / mid > 10%` and levies a `10%` spread penalty when `spread / mid > 5%`. We enforce a hard **`spread / mid <= 4.2%`** (or `<= $0.06` & `< 4.9%` on liquid US options) entry gate across live Deribit top-of-book tickers and live Yahoo Finance US option chains.
   - Cross-validates option quotes and implied volatility with an analytical Black-Scholes-Merton pricing & Greeks engine (`delta`, `gamma`, `vega`, `thetaPerDay`, `vanna`) and safeguarded Newton-Raphson/bisection IV solver.

3. **Vega Vol Arbitrage & Kaufman Trend-Efficiency Signals (`src/signals.mjs`)**
   - Blends multi-horizon (`15m` + `1h`) Kaufman Efficiency Ratio (`ER`), ATR-normalized EMA slope structure, and Parkinson + close-to-close annualized Realized Volatility (`RV`).
   - Enters **long-only defined-risk single-leg Calls and Puts** (`0.38 <= |delta| <= 0.62`, `7 <= DTE <= 40`, never naked short options) when directional efficiency aligns with fair-to-undervalued `IV / RV` ratios.

4. **Ultra-Disciplined `MPPM(gamma = 10)` Risk Budget & 4-Tier NYSE Split Profit-Lock (`src/risk.mjs`)**
   - Caps total deployed option premium at **`<= 5.0%` of equity** (`>= 95.0%` cash buffer), **`<= 1.6%` equity per contract**, and max `4` concurrent contracts.
   - Auto-closes contracts **`< 36h` before expiry** (`< 45h` on physically-settled US OPRA contracts) to eliminate expiry pin risk and physical stock assignment (`out_of_class_fills === 0`).
   - Enforces `+14.0%` bid-over-entry take-profit, `+11.0% -> +7.0%` trailing profit lock, `-14.0%` underlying-confirmed stop-loss, and a **4-tier NYSE-day split profit-lock ratchet** (`+0.16% -> +0.07%`, `+0.35% -> +0.20%`, `+0.68% -> +0.46%`, `+1.20% -> +0.88%`, daily hard stop `-0.28%`).

5. **Repo-to-Tape Attribution & Triple-Lock Bind Order Isolation (`src/bot.mjs`, `main.ts`)**
   - Every live race order is tagged `mf1.<commit8>.<n>` (`100%` tagged share) with a triple-lock assertion preventing any non-option order or interaction with the resting `mf1:` `$1` `BTC-USD` bind order.
   - Network-isolated `main.ts` cryptographically validates `PREDICTED.json` and copies it byte-identically to `/output/PREDICTED.json`.

---

## Repository Layout

- `main.ts` — Deterministic Node 22 TypeScript sandbox entrypoint (`PREDICTED.json` validator & byte-identical copier)
- `PREDICTED.json` — Signed `predicted.gg` bind-by-receipt (`@vega-vol-arbitrage`)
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

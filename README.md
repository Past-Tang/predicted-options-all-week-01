[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Rank on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Reward on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)

# Vega Intraday OPRA (`v3`) — `predicted-options-all-week-01`

**Vega Intraday OPRA** (`@vega-intraday-opra`) is a pure intraday US OPRA collared-limit options strategy built for the [`predicted-options-all-week-01`](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1) live five-session NYSE race on `predicted.gg`, explicitly engineered to maximize annualized **`MPPM(gamma = 10)`** (252 periods/year) and minimize **`max_drawdown`** with **`0.00%` overnight gap risk** and **`0.00%` off-hours Deribit fee bleed**.

---

## Core Quantitative Architecture (`v3`)

1. **100% Pure Intraday US OPRA Session Window & `15:50 ET` EOD Cash Flatten (`src/instruments.mjs`, `src/bot.mjs`)**
   - Disables off-hours Deribit trading by default (`ENABLE_DERIBIT=false`), focusing `100%` on ultra-liquid US OPRA options (`SPY`, `QQQ`, `NVDA`, `AAPL`, `MSFT`, `META` verified live on `GET /v1/instruments/{symbol}`) during **`09:45-15:45 America/New_York`** (skipping `09:30-09:45 ET` opening chop).
   - Automatically **flattens `100%` of open option positions to cash at `15:48-15:58 America/New_York`** every NYSE session so overnight gap risk is strictly **`0.00%`**, while locking the **252-day NYSE scoring grid** and clearing `min_fills >= 10` (`>= 12` paced US OPRA fills).

2. **Collared Limit Execution & Deep/Near-ITM Tier-Aware Spread Selection (`src/pricing.mjs`, `src/signals.mjs`)**
   - Dispatches **marketable collared `limit` orders** (never uncapped `type: "market"` orders) re-anchored to real-time underlying spot via analytical dividend-adjusted Black-Scholes-Merton fair value (solving IV against time-synchronized chain spot).
   - Selects **`6-34 DTE`**, **`0.48-0.74 |delta|`** Calls and Puts aligned with Intraday Session VWAP + Kaufman Efficiency (`ER >= 0.24` blended / `>= 0.30` fast) with tier-aware NBBO spread caps (**`<= 1.8%` on index ETFs `SPY/QQQ/IWM`, `<= 3.8%` on mega-caps `NVDA/AAPL/MSFT/META/AMD`** — 100% zero-surcharge) and `40m` post-exit anti-churn cooldown.

3. **Strict `MPPM(gamma = 10)` Bucket Budget & Dynamic Asymmetric Trailing Profit-Lock (`src/risk.mjs`)**
   - Caps total deployed option premium at **`<= 4.2%` of equity (`$4,200`, `>= 95.8%` USD cash reserve)**, max **`$1,400` (`1.4%` equity) per underlying** across **`<= 3` uncorrelated buckets** (`INDEX: SPY/QQQ/IWM`, `SEMI: NVDA/AMD`, `MEGA: AAPL/MSFT/META`), sizing `$350-$700` contract slices while `usOptionFills < 12`.
   - **Dynamic Asymmetric Trailing Profit-Lock**: `+0.14%` peak arms a live `+0.06%` trailing floor without flattening on the way up, and above `+0.25%` trails continuously at **`peakReturn - 0.10%`** (letting strong `ER >= 0.32` intraday winners run uncapped!), flattening intraday only on pullback through the active trailing floor, `-0.20%` (`-$200`) hard daily stop, or `15:48 ET` EOD cash flatten.

4. **Repo-to-Tape Attribution & Triple-Lock Bind Order Isolation (`src/bot.mjs`, `main.ts`)**
   - Every live race order is tagged `mf1.<commit8>.<n>` (`100%` tagged share) with a triple-lock assertion preventing any non-option order or interaction with the resting `mf1:` `$1` `BTC-USD` bind order.
   - Network-isolated `main.ts` cryptographically validates `PREDICTED.json` (`@vega-intraday-opra`) and copies it byte-identically to `/output/PREDICTED.json`.

---

## Repository Layout

- `main.ts` — Deterministic Node 22 TypeScript sandbox entrypoint (`PREDICTED.json` validator & byte-identical copier)
- `PREDICTED.json` — Signed `predicted.gg` bind-by-receipt (`@vega-intraday-opra`)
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

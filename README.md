[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Rank on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)
[![Reward on make.fun](https://make.fun/badge/predicted-options-all-week-01/Past-Tang/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1)

# Vega Intraday OPRA (`v4.0`) — `predicted-options-all-week-01`

**Vega Intraday OPRA (`v4.0`)** (`@vega-intraday-opra`) is a high-conviction multi-contract pure intraday US OPRA collared-limit options strategy built for the [`predicted-options-all-week-01`](https://make.fun/bounty/predicted-options-all-week-01?ref=e6t2yqk1) live five-session NYSE race on `predicted.gg`, explicitly calibrated to achieve **`MPPM(gamma = 10) >= 4.0+`** (252 periods/year) with **`0.00%` overnight gap risk** and **`0.00%` off-hours Deribit fee bleed**.

---

## Core Quantitative Architecture (`v4.0`)

1. **100% Pure Intraday US OPRA Session Window & `15:50 ET` EOD Cash Flatten (`src/instruments.mjs`, `src/bot.mjs`)**
   - Disables off-hours Deribit trading by default (`ENABLE_DERIBIT=false`), focusing `100%` on 10 ultra-liquid US OPRA underlyings (`SPY`, `QQQ`, `IWM`, `NVDA`, `AAPL`, `MSFT`, `META`, `AMD`, `AMZN`, `GOOGL` verified live on `GET /v1/instruments/{symbol}`) during **`09:45-15:45 America/New_York`**.
   - Automatically **flattens `100%` of open option positions to cash at `15:48-15:58 America/New_York`** every NYSE session so overnight gap risk is strictly **`0.00%`**, while locking the **252-day NYSE scoring grid**.

2. **Collared Limit Execution, Adaptive `volume_cap` Downsizing & Real-Time BSM Re-Anchoring (`src/pricing.mjs`, `src/signals.mjs`)**
   - Dispatches **marketable collared `limit` orders** (never uncapped `type: "market"` orders) re-anchored to real-time underlying spot via analytical dividend-adjusted Black-Scholes-Merton fair value, with automatic single-retry HTTP 422 `volume_cap` downsizing (`max_qty * 0.88`).
   - Selects **`5-30 DTE`**, **`0.48-0.72 |delta|`** Calls and Puts aligned with Intraday Session VWAP + Kaufman Efficiency (`ER >= 0.24`, full conviction at `ER >= 0.34`) under zero-surcharge `<5%` NBBO spreads (`<= 2.2%` on index ETFs, `<= 4.2%` on single-stock mega-caps).

3. **High-Conviction Multi-Contract OPRA Sizing (`22%-28%` Deployed) & High-Scale Trailing Profit-Lock (`src/risk.mjs`)**
   - Scales high-conviction `ER >= 0.34` leaders to **`$5,000-$8,000` premium per position (`6-14` contracts)** across up to **4 concurrent uncorrelated positions (`<= 27.5%` max total portfolio premium = `~$27,500`, keeping `>= 72.5%` USD cash reserve)** across 5 distinct buckets (`INDEX_SP500`, `INDEX_TECH_SMCAP`, `SEMI`, `MEGA_CLOUD`, `MEGA_CONSUMER`).
   - **High-Scale Daily & Position Trailing Profit-Lock**: Arms daily profit lock **`+1.10%` (`+$1,100`) ONLY once `dayPeakReturn >= +1.85%` (`+$1,850`)**, and above **`+2.40%`** trails continuously uncapped at **`dayPeakReturn - 0.65%`** (`+4.0% -> +3.35%`, `+8.0% -> +7.35%`), paired with a disciplined **`-1.15%` (`-$1,150`) hard daily account stop** and tight **`-11%` per-option premium / trend-break stop**.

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

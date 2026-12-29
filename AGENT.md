# AGENT.md — Vega Intraday OPRA v3 (`predicted-options-all-week-01`)

Operational & architectural notes for running and verifying **Vega Intraday OPRA** (`@vega-intraday-opra`).

## Hard Gates & v3 Pure Intraday OPRA Invariants

- **Sandbox Isolation (`env_secrets: false`)**: `main.ts` uses Node 22 standard library modules only, reads `PREDICTED.json`, verifies `@vega-intraday-opra` & cryptographic bind invariants (`<= 16384` bytes, `^mf1:[a-z2-7]{40}$`, `$1` `BTC-USD` resting GTC order, `filled_qty === "0"`, signed receipt), and writes byte-identically to `/output/PREDICTED.json`.
- **100% Pure Intraday US OPRA (`ENABLE_DERIBIT=false`)**: Trades ultra-liquid US OPRA options (`SPY`, `QQQ`, `NVDA`, `AAPL`, `MSFT`, `META`) strictly during `09:45-15:45 America/New_York` and flattens `100%` of open option positions to cash at `15:48-15:58 America/New_York` (`0.00%` overnight gap risk, `0.00%` Deribit off-hours fee bleed, 252-day NYSE grid locked).
- **Collared Limit Execution & Deep/Near-ITM Filter**: Dispatches marketable collared `limit` orders on `10-28 DTE`, `0.55-0.74 |delta|` Calls/Puts with NBBO spread `<= 1.4%`, Intraday Session VWAP + Kaufman `ER >= 0.30` alignment, and `40m` post-exit per-underlying cooldown.
- **Strict `MPPM(gamma = 10)` Budget & Ratchet**: `<= 4.2%` total deployed (`$4,200`, `>= 95.8%` cash reserve), `<= $1,400` per underlying across `<= 3` uncorrelated buckets (`INDEX`, `SEMI`, `MEGA`), `$350-$700` paced slices while `usOptionFills < 12`, early 3-tier profit-lock ratchet (`+0.14%->+0.06%`, `+0.32%->+0.20%`, `+0.65%->+0.45%`), and `-0.20%` (`-$200`) hard daily stop.

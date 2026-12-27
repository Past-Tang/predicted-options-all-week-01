# AGENT.md — Vega Vol Arbitrage (`predicted-options-all-week-01`)

Operational & architectural notes for running and verifying **Vega Vol Arbitrage** (`@vega-vol-arbitrage`).

## Hard Gates & Safety Invariants

- **Sandbox Isolation (`env_secrets: false`)**: `main.ts` uses Node 22 standard library modules only, reads `PREDICTED.json`, verifies structural & cryptographic bind invariants (`<= 16384` bytes, `^mf1:[a-z2-7]{40}$`, `$1` `BTC-USD` resting GTC order, `filled_qty === "0"`, signed receipt), and writes byte-identically to `/output/PREDICTED.json`.
- **Asset Class Purity (`out_of_class_fills === 0`)**: `assertTripleLockOptionOrder` in `src/bot.mjs` hard-enforces `asset_class === "option"`, `isValidOptionSymbol(symbol)`, and `mf1.<commit8>.<n>` order tags, never touching `BTC-USD`, `ETH-USD`, or the `mf1:` bind order.
- **NYSE 252-Day Grid Lock**: Tracks `usOptionFills` in `BOT_STATE_FILE` (reconciled against `GET /v1/fills`) and prioritizes `>= 2` tight-spread US listed option fills (`SPY`, `QQQ`, `IWM`, `NVDA`, `AAPL`, `14-35 DTE`) during Monday NYSE regular hours (`09:36-15:45 America/New_York`). Outside NYSE regular hours, zero US OCC orders are ever attempted.
- **Zero Spread Surcharge**: Enforces `spread / mid <= 0.042` (`<= 4.2%`, or `<= $0.06` & `< 4.9%` on US OPRA) so fills never incur the `> 5%` spread surcharge or `> 10%` venue refusal.
- **MPPM(`gamma = 10`) Discipline**: Long-only single-leg Calls/Puts (`0.38 <= |delta| <= 0.62`, `7-40 DTE`), `<= 5.0%` total equity deployed (`>= 95%` cash buffer), `<= 1.6%` per contract, `< 36h` pre-expiry auto-close, and 4-tier NYSE split daily profit-lock ratchet.

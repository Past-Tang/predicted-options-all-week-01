# AGENT.md — Vega Surface Quant v2 (`predicted-options-all-week-01`)

Operational & architectural notes for running and verifying **Vega Surface Quant** (`@vega-surface-quant`).

## Hard Gates & v2 Microstructure Safety Invariants

- **Sandbox Isolation (`env_secrets: false`)**: `main.ts` uses Node 22 standard library modules only, reads `PREDICTED.json`, verifies `@vega-surface-quant` & cryptographic bind invariants (`<= 16384` bytes, `^mf1:[a-z2-7]{40}$`, `$1` `BTC-USD` resting GTC order, `filled_qty === "0"`, signed receipt), and writes byte-identically to `/output/PREDICTED.json`.
- **Asset Class Purity (`out_of_class_fills === 0`)**: `assertTripleLockOptionOrder` in `src/bot.mjs` hard-enforces `asset_class === "option"`, `isValidOptionSymbol(symbol)`, and `mf1.<commit8>.<n>` order tags, never touching `BTC-USD`, `ETH-USD`, or the `mf1:` bind order.
- **NYSE 252-Day Grid Lock**: Tracks `usOptionFills` in `BOT_STATE_FILE` (reconciled against `GET /v1/fills`) and prioritizes `>= 2` tight-spread `SPY`/`QQQ` US listed option fills (`10-35 DTE`, `0.45-0.65 |delta|`) during Monday NYSE regular hours (`09:36-15:48 America/New_York`). Outside NYSE regular hours, zero US OCC orders are ever attempted.
- **Round-Trip Friction Filter**: Enforces `(ask - bid + 2 * fee) / ask <= 3.0%` on Deribit (`0.48-0.68 |delta|`, `ER >= 0.34`, `conviction >= 0.55`) and `<= 2.5%` on US OPRA (`0.45-0.65 |delta|`).
- **Two-Stage `MPPM(gamma = 10)` Shield & Dump Immunity**: `<= 4.5%` total equity deployed (`$4,500`), `<= 1.5%` per slice (`$1,500`), `<= 1.2%` (`$1,200`, max `1` contract) off-NYSE Deribit cap, `< 48h` pre-expiry auto-close, net realizable `+10%` bid-over-entryAsk TP (`+8% -> +4.5%` trail), `>= 15m` true-mid `-14%` / `1.2*ATR` thesis stop, Stage-1 `-0.24%` entry pause (with `-0.35%` mid override for mandatory `SPY`/`QQQ` fills), Stage-2 `-0.48%` true-mid emergency flatten, and 4-tier green split profit-lock ratchet.

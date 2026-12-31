# AGENT.md — Vega Intraday OPRA v4.0 (`predicted-options-all-week-01`)

Operational & architectural notes for running and verifying **Vega Intraday OPRA (`v4.0`)** (`@vega-intraday-opra`).

## Hard Gates & v4.0 High-Conviction OPRA Gamma Scale-Up Invariants

- **Sandbox Isolation (`env_secrets: false`)**: `main.ts` uses Node 22 standard library modules only, reads `PREDICTED.json`, verifies `@vega-intraday-opra` & cryptographic bind invariants (`<= 16384` bytes, `^mf1:[a-z2-7]{40}$`, `$1` `BTC-USD` resting GTC order, `filled_qty === "0"`, signed receipt), and writes byte-identically to `/output/PREDICTED.json`.
- **100% Pure Intraday US OPRA (`ENABLE_DERIBIT=false`)**: Trades 10 ultra-liquid US OPRA underlyings (`SPY`, `QQQ`, `IWM`, `NVDA`, `AAPL`, `MSFT`, `META`, `AMD`, `AMZN`, `GOOGL`) strictly during `09:45-15:45 America/New_York` and flattens `100%` of open option positions to cash at `15:48-15:58 America/New_York` (`0.00%` overnight gap risk, `0.00%` Deribit off-hours fee bleed).
- **Multi-Contract Conviction Sizing (`$5k-$8k` / Position, `<= 27.5%` Total) & Adaptive `volume_cap` Downsizing**: Scales high-conviction `ER >= 0.34` signals to `$5,000-$8,000` (`6-14` contracts, adaptive to HTTP 422 `volume_cap` `max_qty * 0.88` downsizing) across up to 4 concurrent uncorrelated positions (`<= 27.5%` total premium = `~$27,500`, `>= 72.5%` cash reserve) on `5-30 DTE`, `0.48-0.72 |delta|` zero-surcharge `<5%` NBBO options.
- **High-Scale Daily & Position Profit-Lock**: No premature `+0.14%` halt — arms daily floor `+1.10%` (`+$1,100`) only once `dayPeakReturn >= +1.85%` (`+$1,850`), trails continuously uncapped at `dayPeakReturn - 0.65%` above `+2.40%`, and enforces `-1.15%` (`-$1,150`) hard daily account stop + `-11%` per-option stop.

# Trial Registry (`research/TRIALS.md`)

A log of every strategy and sizing variant tested on the pinned Binance dataset. It keeps the multiple-testing penalty (Šidák correction) transparent and auditable. Labels below are the `name` strings in each script.

**Variants evaluated before the freeze: `M = 28` rows across 5 scripts. Of these, at least 17 (`M_core ≥ 17`) are distinct strategy/timeframe signals; the rest are re-runs on another window or sizing/timeframe variants of a signal.**

| Batch / Script | Variants Tested | Notes |
| :--- | :--- | :--- |
| `research/bakeoff.mjs` | **5** strategies (`S1a`, `S1b`, `S1c`, `S2`, `S3`) on 1H, 365d | Initial 1H exploration |
| `research/bakeoff-h4.mjs` | **4** strategies (`H4-A`..`H4-D`) on 4H, 365d | Pointed to the H4 Donchian 20 family. Here `H4-B` is Donchian 20 + Chandelier 3×ATR trail **without** a macro filter, which is **not** the deployed rule |
| `research/bakeoff-shortterm.mjs` | **6** intraday strategies (`ST1`..`ST6`, 15m / 1H) | All failed or were noisy after fees |
| `research/bakeoff-3y.mjs` | **5** H4 variants on 3Y (`2023-12 → 2026-12`): `H4-A`, `H4-C`, `H4-D` (re-runs), `H4-E`, `H4-F` (new) | **`H4-E` = the deployed rule**: Donchian 20 + D1 EMA50 macro + Donchian 10 exit, 2×ATR stop. Kept `H4-E` (`+40.39R`) over the no-macro `H4-A` (`+40.24R`): same total R, better PF and drawdown. These are two-sided runs |
| `research/research-3k.mjs` | **8** sizing/timeframe variants (`1H` vs `4H`, Futures vs Spot, `฿2k`/`฿3k`, `2%`/`3%`) | Rejected `1H` (53.1% DD on Futures, −46.5% on Spot) |

`M = 5 + 4 + 6 + 5 + 8 = 28`. `M_core ≥ 17`: the 5 + 4 + 6 signals above, plus the 2 new signals `H4-E` and `H4-F`. Some `research-3k.mjs` rows (e.g. 1H vs 4H, Futures vs Spot) may also count as distinct signals, so 17 is a lower bound. The Šidák figures below, which use 17, are therefore the *minimum* penalty.

## Statistical Honesty Notes
- Picking the best of `M >= 17` core trials inflates the false discovery rate. The Šidák adjustment `1 - (1 - p)^17` moves single-test p-values up a lot: for example `p = 0.0057 -> 0.093`, and the regime-preserving null `p ≈ 0.06 -> 0.65`.
- The `2023-12 → 2026-12` 3-year `BTCUSDT` result is therefore **unvalidated in-sample**.
- Validation relies on:
  1. Frozen-rule out-of-sample runs via `node research/oos-validate.mjs` → `research/results.json`: BTC `2019-01 → 2023-11`, plus ETH/SOL and Binance Futures Perp with funding.
     - Those runs trade **both sides**. Since 2026-12-14 the file also has the deployed Spot LONG-only config on the in-sample and 2019–2023 windows (`inSample_BTC_SpotLongOnly_020pct_stopSlip`, `oos_BTC_2019_2023_SpotLongOnly_020pct_stopSlip`; reviews#49). Adding these rows re-ran the script: every pre-existing row was byte-identical.
     - Start-date sensitivity is still pending (reviews#49).
  2. The pre-registered forward test: [`FORWARD_TEST.md`](../FORWARD_TEST.md) v2, with execution parity against a mainnet twin and a bootstrap control band. It explicitly states that N = 50–100 cannot prove an edge.

## Post-Freeze Analysis Runs (not selection candidates)

These runs measured the already-frozen rule. They did not choose between rules, and the formula was not changed. They are logged here so every run on this data is visible.

| Date | Run | Purpose |
| :--- | :--- | :--- |
| 2026-12-14 | Replay engine (`runBtcHistoricalReplay`), 2,000 days, three configs: Spot LONG-only + macro (deployed), PERP both sides + macro, Spot LONG-only without macro | Correct the trade frequency and the README headline to the deployed config (reviews#39, #49) |
| 2026-12-14 | iid bootstrap of the deployed config's historical-replay R list (2020-02 → 2026-12, 173 trades; overlaps the selection and 2019–2023 held-out windows), `research/forward-test-band.ts` | Forward-test control band and power table (`FORWARD_TEST.md` §2, §7) |
| 2026-12-14 | `node research/oos-validate.mjs` with two added Spot LONG-only runs | Report the deployed config in `results.json` (reviews#49) |
| 2026-12-14 | oos-validate datasets pinned (full-row SHA-256, exact windows) | The earlier `results.json` had been computed from caches written by another script with a narrower window. So the legacy two-sided in-sample regime-null p values and the 2026 benchmark changed (0.1029→0.1354, 0.1384→0.1909, −39.7%→−48.09%, −42.6%→−50.59%). No trade, R or drawdown value changed |

### Replay-engine results of the 2026-12-14 runs (not README numbers)

App engine `runBtcHistoricalReplay` (`src/trading/replay.util.ts` @ `c01bb44`), Binance public BTCUSDT 4h/1d klines fetched 2026-12-14, 2,000 days ending 2026-12-14, `0.20%` round trip, **no stop slippage**. The data window is not checksum-pinned and the engine will change with reviews#65/#76, so these values are a log entry, not a reproducible claim.

| Config | Trades | Trades/month | Win rate | Expectancy | PF | Total R | Without top-5 | MTM DD (replay `mtmMaxDrawdownR`, intrabar) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Spot LONG-only + D1 EMA50 (deployed) | 127 | 1.93 | 32% | +0.41R | 1.78 | +52.5R | −4.8R | 15.2R |
| PERP both sides + D1 EMA50 (not deployed) | — | 3.70 | — | +0.30R | 1.59 | — | +12.7R | — |
| Spot LONG-only without macro (not deployed) | — | 3.14 | — | +0.24R | 1.46 | — | −11.1R | — |

Deployed config per year: 2021 (from Jun) +3.4R · 2022 −5.1R · 2023 +31.8R · 2024 +16.2R · 2025 +3.0R · 2026 +4.1R (the yearly figures sum to +53.4R vs the window total +52.5R; not reconciled). Longest gap without entry: 128 days (from 2022-03-24); longest D1 bear run: 111 days. Trailing 365 days to 2026-12-14, same engine and config: 18 trades (1.5/month); this is the source of that figure in `FORWARD_TEST.md` §4.

The window overlaps both the selection window (2023-12 → 2026-12) and the 2019–2023 held-out window, so these are historical-replay values, not out-of-sample ones. In this engine `mtmMaxDrawdownR` includes intrabar adverse moves of open positions (`replay.util.ts` @ `c01bb44`). The journal statistics use the same field name for closed-trade drawdown (reviews#48).

---
*`reviews#N` refers to the project's private review tracker.*

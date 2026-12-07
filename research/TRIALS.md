# Trial Registry (`research/TRIALS.md`)

Log of every strategy/sizing variant tested on the pinned Binance dataset so multiple-testing penalties (Šidák correction) remain transparent and auditable.

**Total variants evaluated before freeze (`M = 28` rows across 5 scripts, with `M_core = 17+` distinct strategy/timeframe signals):**

| Batch / Script | Variants Tested | Notes |
| :--- | :--- | :--- |
| `research/bakeoff.mjs` | **5** strategies (`S1a`, `S1b`, `S2`, `S3`, `S4`) on 1H 365d | Initial 1H exploration (`comment` fixed `4 -> 5`) |
| `research/bakeoff-h4.mjs` | **4** strategies (`H4-A`..`H4-D`) on 4H 365d | Identified `Donchian 20/10 + D1 EMA50` (`H4-B`) |
| `research/bakeoff-shortterm.mjs` | **6** intraday strategies (`15m`/`1H`) | All failed/noisy vs fees (`max 6 variants`) |
| `research/bakeoff-3y.mjs` | **2** extended 3Y H4 tests (`E`, `F` filters on `2023-12 -> 2026-12`) | `H4-B` (`+40.39R`) kept over raw `H4-A` (`+40.24R`) |
| `research/research-3k.mjs` | **8** sizing/timeframe variants (`1H` vs `4H`, Futures vs Spot, `฿2k`/`฿3k`, `2%`/`3%`) | Rejected `1H` (53.1% DD Futures, -46.5% Spot) |

## Statistical Honesty Notes
- Selecting the top-performing variant out of `M >= 17` core strategy trials inflates false discovery rate; Šidák adjustment `1 - (1 - p)^17` shifts single-test `p` upward (e.g. `p = 0.0057 -> 0.093`, and regime-preserving null `p ≈ 0.06 -> 0.65`).
- Therefore, the `2023-12 → 2026-12` 3-year `BTCUSDT` result is classified strictly as **unvalidated in-sample**.
- True validation relies on:
  1. Frozen-rule **Out-of-Sample (`2019-01 → 2023-11` BTC, plus `ETH`/`SOL` and Binance Futures Perp + Funding)** via `node research/oos-validate.mjs` → `research/results.json`.
  2. Pre-registered **Live Paper Forward-Test** (`FORWARD_TEST.md`, target `N >= 50–100` live trades).

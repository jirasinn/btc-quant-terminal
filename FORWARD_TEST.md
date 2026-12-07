# Pre-Registered Forward Test Protocol (`FORWARD_TEST.md`)

This document pre-registers our live paper forward-test criteria **before** accumulating sample size, so we cannot move the goalposts after seeing results.

## 1. Frozen System Definition
- **Baseline Formula (FROZEN — Zero Parameter Tuning Allowed):**
  - Macro Filter: `D1 EMA(50)` strictly from closed Daily bars (`>= 250` D1 bars warmup)
  - Entry Trigger: `H4 Donchian(20)` closed-bar breakout (`close > prior 20 high` for LONG when D1 Bull; `close < prior 20 low` for SHORT when D1 Bear; `BINANCE_SPOT` is LONG-only)
  - Initial Stop-Loss: `2.0 × Wilder ATR(14)`
  - Exit: Closed `H4 Donchian(10)` trailing stop (no fixed TP cap)
  - Venue Filters: `applyVenueOrderFilters` floor-only (`BINANCE_PERP`: `0.001 BTC` step / `$50` min; `BINANCE_SPOT`: `0.00001 BTC` step / `$5` min; sub-minimum trades skipped cleanly)
- **Git Reference / Freeze Anchor:** Tag/commit at completion of P0/P1 hardening (`2026-12-07`)
- **Forward-Test Start Date:** `2026-12-04` (VPS `bot-vps-1`, Paper Account `#1`)

## 2. Required Sample Size & Horizon
- **Trade Frequency (`4H`):** Historically ~`3.6 trades/month` (~`1.7 trades per 14 days`).
- **Minimum Evaluation Sample:** **`N >= 50` closed live Demo trades** (~14–16 months), with full validation at **`N = 100` closed live Demo trades** (~2–2.5 years).
- Short `14-day` or `30-day` snapshots check **operational execution parity only** (WS health, stop reconciliation, ledger balance `฿0.0000`, LINE notifications) — never strategy profitability.

## 3. Pre-Registered Go / Kill Decision Rules (Evaluated at `N >= 50` Trades)
| Metric | **GO (Candidate for Next Phase)** | **HOLD / EXTEND to `N = 100`** | **KILL (Retire Strategy)** |
| :--- | :--- | :--- | :--- |
| **Net Profit Factor (`PF`)** | `>= 1.25` | `1.05 – 1.24` | `< 1.00` |
| **Mean Expectancy (`R/trade`)** | `>= +0.12R` | `+0.02R – +0.11R` | `<= 0.00R` |
| **MTM Max Drawdown (`R`)** | `<= 14.0R` | `14.1R – 18.0R` | `> 18.0R` |
| **Regime-Timing Null `p`** | `< 0.05` | `0.05 – 0.15` | `> 0.15` |
| **Live Fill Execution Drift** | Median entry/exit slip `<= 0.15%` | `0.16% – 0.30%` | Systematic missed stops / parity break |

## 4. Disqualification Rules (Automatic Pause)
Pause immediately and audit before continuing if any occur:
- Double-entry ledger sum deviates from `฿0.0000`.
- Live paper fill deviates from closed-bar replay rules (`no look-ahead`) due to stale ticks or missed 1m stop reconciliation.
- Unintentional parameter tuning during the test window (resets the forward-test clock to trade #0 under a new version tag).

# BTC Quant Terminal (`BTCUSDT` · Turtle H4 + D1 EMA50 Macro)

## Project status

**Finished at Binance Spot testnet. Real-money mode is intentionally not enabled.**

This project was built to prove the execution side of a trading bot on a real exchange API, not to make money:

- Order management on Binance Spot testnet: IOC/FOK entries, exchange-side stop-loss orders, trailing stop ratchet, reconcile after restart, kill switch.
- Money ledger checked against the exchange, with database-level invariants.
- Risk guards (position sizing, 2×ATR stop, drawdown circuit breaker) pinned by regression mutants: CI breaks each guard on purpose and fails if no test notices.

**Why not live:** at the account size this was designed for, the expected return is below the cost of the server, and testnet cannot measure the strategy itself (its prices and liquidity differ from mainnet). Going live would need a separate pre-live gate (`docs/LIVE-RUNBOOK-TH.md`), which was deliberately not pursued.

**Known limitations:** the forward-test evaluator, backups and off-box monitoring were scoped for live trading and are not complete. Backtest figures below describe the past and are not a forecast.

A deterministic Bitcoin trend-following bot and forward-test engine for Binance Spot. Built on NestJS 11, Prisma 6, PostgreSQL 16 (a double-entry ledger enforced by DB triggers), Redis 7, Decimal.js, Socket.IO and TradingView Lightweight Charts. It has an order-management layer with three execution modes: `PAPER`, `BINANCE_TESTNET` and `BINANCE_LIVE`.

> "Textbook 4H Donchian trend-follower, deployed as Binance Spot LONG-only behind a daily EMA50 filter. With spot costs and stop slippage: +0.29R per trade over 73 trades in the 3-year in-sample window (negative once its 5 best trades are removed) and +0.67R over 123 trades on 2019–2023. About 2 trades per month. I tested 17+ variants before freezing it, so I treat the edge as unproven. The forward test is pre-registered in `FORWARD_TEST.md`."

## Current Status (2026-12-26)

| Mode | What it does | Status |
| :--- | :--- | :--- |
| `PAPER` | Simulated fills inside the app, at mainnet prices | Available |
| `BINANCE_TESTNET` | Real signed orders to `testnet.binance.vision`, with an exchange-side stop | **Production runs this.** It tests plumbing only: testnet prices diverge from mainnet and its fees are 0, so testnet R does not measure the strategy (see `FORWARD_TEST.md` §5) |
| `BINANCE_LIVE` | Real money on `api*.binance.com` | **Not enabled.** It needs `BINANCE_LIVE_ARMED=true` and a mainnet host, and the app refuses orders otherwise. Prerequisites are in [`docs/LIVE-RUNBOOK-TH.md`](./docs/LIVE-RUNBOOK-TH.md) |

- **Forward-test sample: N = 0.** D1 has been bear since 2026-11-05, and the spot rule does not enter in a bear regime. The dashboard and LINE `N / 50` counter counts only closed non-simulated `TURTLE_H4` trades in the active venue (`MANUAL` trades are excluded).

## System Architecture & OMS Lifecycle

```mermaid
flowchart LR
    BN["Binance WS / REST<br/>(bookTicker, kline, Spot API)"] --> MKT["MarketService<br/>(hasBook guard + Indicators)"]
    MKT --> BOT["BotService<br/>(Turtle H4 + D1 EMA50)"]
    BOT --> OMS["TradingService + ExecutionAdapter<br/>(PAPER / TESTNET / LIVE)"]
    OMS -->|Intent + Claim-then-Act| PG[("PostgreSQL 16<br/>Double-Entry Ledger + Triggers")]
    MKT -->|FX cache + Once-keys| RD[("Redis 7<br/>(outside money lock path)")]
    OMS -->|Signed REST Orders| BN
    OMS -->|Alerts / /kill| LINE["line-webhook-bot-go<br/>(:8080 Public / :8081 Internal)"]
    OMS -->|Socket.IO + REST| UI["Dashboard 5 Tabs<br/>(Vanilla JS + Vendored Charts)"]
```

```mermaid
stateDiagram-v2
    [*] --> PENDING_BUY: Store Intent (ExchangeOrder)
    PENDING_BUY --> OPEN: FILLED (place deterministic SL)
    PENDING_BUY --> [*]: REJECTED / EXPIRED
    PENDING_BUY --> UNKNOWN_BLOCKED: Timeout / 5xx (no blind retry)
    UNKNOWN_BLOCKED --> OPEN: Reconcile finds fill
    UNKNOWN_BLOCKED --> [*]: Reconcile confirms not filled
    OPEN --> CLOSING: Atomic Claim (no DB lock across HTTP)
    CLOSING --> CLOSED: Cancel SL + Sell confirmed
    CLOSING --> OPEN: Cancel/Sell aborted + SL restored
```

## Strategy Rules (Frozen)

- **Macro filter (`D1 EMA50`):** computed from closed daily bars only. The live bot loads 250 D1 bars; replay and research start once 50 exist. Closed daily close above EMA50 = bull, below = bear.
- **Direction:** the deployed `BINANCE_SPOT` mode is **LONG-only**. In a bear regime it takes **no trades** (idle by design). SHORT entries exist only in the PERP configuration, which is not deployed.
- **Entry (`H4 Donchian 20`):** a closed 4H bar breaks the prior 20-bar high, and the order goes in at the next bar open. `1H` is marked **experimental (failed research)**.
- **Initial risk:** stop-loss at `2.0 × Wilder ATR(14)`, sized to risk 1% of bot equity.
  - Quantities are floored to the Binance step: `0.00001 BTC` on Spot, `0.001 BTC` on Perp.
  - Orders below the minimum notional (`$5` Spot / `$50` Perp) are skipped.
- **Exit (`H4 Donchian 10` trailing):** the stop ratchets on each closed 4H bar. Stops missed during downtime are settled on boot or reconnect: in `PAPER` from 1m klines, and in the exchange modes from the exchange's own stop-order fills (the app never replays klines or sends a SELL for this).

## Backtest Metrics — Reproducible (`research/results.json`)

Every number in this section comes from [`research/results.json`](./research/results.json), produced by:

```bash
node research/oos-validate.mjs
```

The datasets are trimmed to fixed windows and checked against pinned full-row SHA-256 values; the script refuses to run on any mismatch. It uses a fixed random seed, so a rerun on the pinned data reproduces these values exactly. Costs: `0.20%` round trip plus `0.05%` stop slippage. They describe the past, not what to expect live.

### Deployed config: Spot LONG-only + D1 EMA50

| Window | Trades | ≈ Trades/month | Win rate | Expectancy | Profit factor | Total R | Total R without top-5 | Closed DD | MTM DD | Bootstrap 95% CI of total R | Regime-timing null `p` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| In-sample `2023-12-15` → `2026-12-04` (rule chosen here) | 73 | 2.0 | 32.9% | **+0.294R** | 1.57 | +21.46R | **−17.22R** | 9.37R | 15.54R | **[−15.30, +67.08]** (includes 0) | `0.069` |
| Held-out `2019-01-01` → `2023-11-30` | 123 | 2.1 | 36.6% | **+0.673R** | 2.30 | +82.75R | +11.40R | 6.74R | 13.28R | [+15.12, +164.64] | `0.0235` |

*Keys: `inSample_BTC_SpotLongOnly_020pct_stopSlip`, `oos_BTC_2019_2023_SpotLongOnly_020pct_stopSlip`. Trades/month = trades ÷ window length in months (30.44 days).*

**Per year (R, same runs):**

| 2019 | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 | 2026 (to Dec 4) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| +36.01 | +19.52 | +7.54 | **−5.33** | +25.02 / +0.14 | +15.58 | +2.21 | +3.53 |

*2019–2023 come from the held-out run and 2023 (from Dec 15) to 2026 from the in-sample run; 2023 shows both.*

**How to read this:**
- The in-sample window is where the rule was chosen, and even there the bootstrap interval of total R includes 0.
- The 2019–2023 window was held out when the rule was frozen, but at least 17 variants were tried overall ([`research/TRIALS.md`](./research/TRIALS.md)), so treat its single-test `p` as optimistic.
- The two most recent years (2025, 2026) are weaker than 2023–2024. 2022 is the only losing year.
- The regime-timing null compares against random entries taken inside the same D1 regime; it is not calibrated (reviews#48), so it is information, not proof.
- A start-date sensitivity check is still pending (reviews#49).

The in-app replay (`POST /api/trading/replay?days=365`) uses a different engine, the account's current config and a window relative to today, so its numbers drift and will not match this table. Longer-window replay-engine runs are logged in [`research/TRIALS.md`](./research/TRIALS.md) (post-freeze runs); they are not README numbers.

### Legacy rows from `research/results.json` — BOTH SIDES · PERP only, not deployed

Same script and file. These rows trade **both sides** (LONG and SHORT). The deployed spot bot cannot take the SHORT trades, so none of these rows describes the running system.

| Dataset / Cost Assumption (**both sides**) | Trades | WR | Total R | Excl. Top-5 | PF | Closed DD | MTM DD | Regime-Timing Null `p` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| BTC 3Y in-sample, spot price feed (`0.10% RT, 0 slip`) (`2023-12` → `2026-12`) | 131 | 31.3% | +40.07R | -6.83R | 1.64 | 7.78R | 12.83R | `0.1354` (median +23.57R) |
| BTC 3Y in-sample (`0.20% RT + 0.05% stop slip`) | 131 | 31.3% | +32.01R | -14.47R | 1.47 | 8.96R | 14.51R | `0.1909` (median +18.51R) |
| BTC 3Y Futures Perp (`fapi` + real 8h funding, `1,120` intervals, `-1.53R`) | 130 | 30.0% | +30.94R | -11.50R | 1.48 | 8.13R | 14.75R | `0.2974` (median +23.52R) |
| BTC 5Y out-of-sample (`2019-01` → `2023-11`, `0.10% RT + 0.05% slip`) | 220 | 34.1% | +89.88R | +14.52R | 1.79 | 10.36R | 14.33R | `0.0250` (median +47.22R) |
| ETH 3Y cross-asset (`2023-12` → `2026-12`, `0.10% RT + 0.05% slip`) | 144 | 27.8% | +17.64R | -23.94R | 1.23 | 13.63R | 17.33R | `0.6862` (median +25.16R) |
| SOL 3Y cross-asset (`2023-12` → `2026-12`, `0.10% RT + 0.05% slip`) | 152 | 30.3% | +19.71R | -17.98R | 1.27 | 8.67R | 12.34R | `0.2589` (median +10.83R) |

*Reference benchmark over the in-sample window: calendar 2026 BTC `-48.09%` · trailing 365d BTC `-50.59%`. Year-by-year breakdowns and SHA-256 dataset checksums are in [`research/results.json`](./research/results.json).*

## What to Expect (deployed config)

- **Long idle stretches are normal.** In a D1 bear regime the spot bot takes no trades. Silence in a bear market is not a fault (D1 has been bear since 2026-11-05).
- **Mostly small losses, a few large wins.**
  - About 1 trade in 3 wins (32.9% in-sample, 36.6% on 2019–2023).
  - In the in-sample window all of the profit came from a handful of trades: without the top 5 it is −17.22R.
  - Missing, or closing early, one big trend trade can turn a year negative.
- **Plan for less than the backtest.** Use **+0.1 to +0.2R per trade** for planning, not the backtest expectancy.
  - At the current bot equity of ~฿4,900, 1R ≈ ฿49. That is about ฿5–10 per trade, or roughly ฿10–20 per month at ~2 trades/month.
  - At the backtest expectancy it would be ~฿29/month (+0.294R, in-sample) to ~฿69/month (+0.673R, 2019–2023).
  - This is less than the VPS cost. At this size the bot is a test of execution, not income.
- **Losing years happen.** 2022 was −5.33R in the 2019–2023 run.
- **The forward test cannot prove the edge.** At ~2 trades/month, N = 50 takes about two years and still cannot separate a real small edge from zero (see `FORWARD_TEST.md` §2). The first two years answer one question: *does the bot follow its rules, and does its book match the exchange?*

## Limitations

- **Multiple testing:** at least 17 core strategy variants (28 rows in total) were evaluated before the H4 rule was locked ([`research/TRIALS.md`](./research/TRIALS.md)). Single-test p-values are optimistic after that many trials.
- **Tail concentration:**
  - Deployed config, in-sample: +21.46R with all trades, −17.22R without the top 5.
  - Legacy two-sided 3Y rows: the top 5 contributed more than 100% of total R.
- **Edge not established for the deployed config:** the in-sample bootstrap interval includes 0. The held-out 2019–2023 row is positive but follows 17+ trials, and the most recent two years are weak. Start-date sensitivity is pending (reviews#49).
- **Drawdown depth:** MTM drawdown of the deployed config was 15.54R in-sample and 13.28R on 2019–2023. Multi-quarter flat or losing stretches are normal for this rule.
- **Slippage model is thin:** the research rows add a flat 0.05% to stop fills; the in-app replay models stop fills at the stop price (or at the bar open on a gap) with no slippage (reviews#65). The exchange-side stop is a stop-limit order with a default `250 bps` (2.50%) limit buffer (`SL_LIMIT_BUFFER_BPS`, falling back to `250 bps` if missing/invalid), which can still fill worse or go unfilled in a fast gap market.
- **Venue minimum lot:** Binance USD-M Futures (`0.001 BTC` step / `$50` minimum) rejects micro-accounts (`<= ฿5,000`) at 1–2% risk. Spot (`$5` minimum) works at the current size.
- **The vault is a ledger label, not a safe:** the "ตู้เซฟ" (Safe Vault) and the profit skim only move numbers between ledger wallets. On `BINANCE_TESTNET` / `BINANCE_LIVE` all money stays on the same Binance account as the bot, and the bot never withdraws (the API key has withdrawals disabled). Moving skimmed profit off the exchange is a manual owner step: [`docs/LIVE-RUNBOOK-TH.md`](./docs/LIVE-RUNBOOK-TH.md) §9 (reviews#72).
- **Scope:** a personal research project, not investment advice and not a managed product.

## Documents

- [`FORWARD_TEST.md`](./FORWARD_TEST.md) — the pre-registered forward-test protocol (v2): sample, parity, control band, circuit-breaker procedure.
- [`DEPLOY-VPS-TH.md`](./DEPLOY-VPS-TH.md) — VPS setup, pinned-tag deploy, backup and restore (Thai).
- [`docs/LIVE-RUNBOOK-TH.md`](./docs/LIVE-RUNBOOK-TH.md) — steps before `BINANCE_LIVE` (Thai).
- [`docs/GUIDE-BEGINNER-TH.md`](./docs/GUIDE-BEGINNER-TH.md) — owner guide to the dashboard (Thai).
- [`research/TRIALS.md`](./research/TRIALS.md) — the registry of every variant tested.
- [`AGENTS.md`](./AGENTS.md) — engineering rules for contributors and AI agents.

## Quick Start (Local PC · Port `3006`)

```bash
npm install
npx prisma generate
npx prisma migrate deploy
npm test
npm run build
npm run start:prod
```

Open: `http://localhost:3006`

---
*Docs checked against commit `27a0b2d` (2026-12-26), including PR #34 (`reviews#62`), PR #35 (`reviews#92`), and PR #36. `reviews#N` refers to the project's private review tracker.*

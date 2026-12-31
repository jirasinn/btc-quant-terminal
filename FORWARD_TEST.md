# Pre-Registered Forward Test Protocol — v2 (`FORWARD_TEST.md`)

This document pre-registers how the frozen strategy is measured in the forward test, **before** any qualifying trade exists, so the goalposts cannot move after results are seen.

- **Version:** v2, pre-registered **2026-12-14** with **N = 0** qualifying trades. Replaces v1 (2026-12-07). v1 is kept verbatim in [§12 Version history](#12-version-history).
- **Why v2:** v1 used the trade frequency of a two-sided PERP backtest, counted trades that cannot measure the strategy (testnet fills, MANUAL soak trades), and used GO/KILL gates that have almost no statistical power at N = 50 (reviews#39, #46, #47, #48).
- **Why this is not goalpost-moving:** the strategy formula and parameters are unchanged (§1). Only the *measurement* changes: which trades count, which price source gives R, the horizon arithmetic, and the decision rules. No qualifying trade exists yet, so no result has been seen. **Correcting the horizon or the measurement is not parameter tuning and does not reset the forward-test clock** — the count simply starts at 0 under v2.

> `reviews#N` refers to the project's private review tracker. Sections marked **⏳ pending implementation** depend on code that does not exist yet; until it ships, follow the interim procedure stated in that section.

---

## 1. Frozen System Definition (unchanged)

- **Baseline formula (FROZEN — zero parameter tuning):**
  - Macro filter: `D1 EMA(50)` from closed daily bars only. Text correction in v2: the live bot loads 250 closed D1 bars; replay and research start signalling once 50 D1 bars exist. The code is unchanged — v1 described both as "`>= 250` bars warmup".
  - Entry trigger: closed `H4 Donchian(20)` breakout. `close > prior 20-bar high` → LONG when D1 is bull. `close < prior 20-bar low` → SHORT when D1 is bear, **PERP only**. `BINANCE_SPOT` (deployed) is LONG-only, so a D1 bear regime means **no entries**.
  - Initial stop-loss: `2.0 × Wilder ATR(14)`.
  - Exit: trailing stop at the closed `H4 Donchian(10)`. No fixed take-profit.
  - Max one concurrent TURTLE position (existing code constant, listed for completeness).
  - Venue filters: `applyVenueOrderFilters`, floor-only. `BINANCE_SPOT`: `0.00001 BTC` step / `$5` minimum. `BINANCE_PERP`: `0.001 BTC` / `$50`. Trades below the minimum are skipped.
- **Deployed configuration (part of the strategy version):** timeframe `4h`, cost model `BINANCE_SPOT` (0.20% round trip), macro guard ON, LONG-only. (Sizing is currently 1% of bot equity per trade. It is not part of the version, see below.)
- **Freeze anchor:** the formula files (`src/trading/quant.util.ts`, `src/trading/replay.util.ts`, `src/market/indicators.ts`) are byte-identical from commit `ab40ad1` to `c01bb44` (verified with `git diff`). v1 claimed a tag; **no git tag exists**. Creating tag `strategy-v1` and a CI check that the formula files match it is ⏳ pending (reviews#47).
- **What creates a new strategy version (resets N to 0 under a new version id):** any change to the items above, including switching timeframe, macro filter or cost model in the Settings page. (The Settings page does not warn about this yet — reviews#73.)
- **What does *not* create a new version, but must be logged in §12:** risk % per trade (all statistics are in R), the circuit-breaker threshold, the stop-limit buffer of the exchange stop order (widened to `250 bps` = 2.50% default via `SL_LIMIT_BUFFER_BPS` — reviews#66), and any change to the measurement code (twin, evaluator).

## 2. What This Forward Test Can and Cannot Answer

**It cannot prove an edge at any horizon this project will reach.** Per-trade R is extremely dispersed: sd ≈ 2.7R, win rate ≈ 32%, and the profit comes from a few large trades. To check this, take a bootstrap of the frozen rule's trades in a historical replay (§7). That replay overlaps both the selection window and the 2019–2023 held-out window. It asks how often a system with a real **+0.15R** edge ends above the 95th percentile of a **zero-edge** system after N trades:

| N trades | 50 | 100 | 150 | 200 | 300 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Probability a true +0.15R system's cumulative R beats the zero-edge p95 | 10% | 11% | 15% | 17% | 22% |

At ~1.9 trades/month, N = 300 takes ~13 years and still separates +0.15R from 0R only ~22% of the time. N = 50 or N = 100 therefore **cannot** confirm or reject the edge. Any GO/KILL rule at those N that claims to would be a coin flip dressed as statistics.

**What it *can* answer:**
1. **Execution parity** — does the bot do exactly what the frozen rule says, at the prices the rule assumes? (primary, §6)
2. **Gross departure from the backtest** — is live behaviour so far outside the backtest's own distribution that the backtest should not be trusted to size real money? (secondary, §7)

## 3. The Sample — Which Trades Count

Two series are kept. They are never pooled.

**S — strategy series (used for N, cumulative R and drawdown):**
- Every trade the frozen rule (§1, deployed configuration) takes from **2026-12-14T00:00Z** onward, priced on **Binance mainnet** BTCUSDT, as produced by the *mainnet twin* (§5).
- S follows the rule independently of the bot's state. Signals taken while the bot was down, disabled or circuit-breaker-locked are still in S.
- R per trade = net P&L after the deployed cost model (0.20% round trip) ÷ (`abs(entry − initial stop)` × quantity). It is independent of size, so position sizing and minimum-notional skips do not apply to S.

**E — execution sample (used for parity only):** positions in the bot's database that match **all** of:
- `rule = 'TURTLE_H4'` and `is_simulated = false`
- strategy version = the frozen v1 formula with the deployed configuration. Stamping a version id on each position is ⏳ pending (reviews#47). Until then, the version is established from the deployed image SHA and the account settings at entry time.
- `venue IN ('BINANCE_TESTNET', 'BINANCE_LIVE')`, reported **per venue**
- `opened_at >= 2026-12-14T00:00Z`

**Excluded from both:**
- `rule = 'MANUAL'` positions: soak events E1–E7, tests, manual experiments.
- `PAPER` venue positions.
- Simulated (`SIM`) positions.

**Starting count:**
- **N(S) = 0 and N(E) = 0.** D1 has been bear since 2026-11-05, so the spot rule cannot enter.
- One `TURTLE_H4` trade closed on `PAPER` on 2026-12-04. It predates this protocol and the PAPER venue is excluded, so it is not counted.
- The dashboard and LINE "x / 50 ไม้" counter (`countForwardTestTrades()`) now filters `rule = 'TURTLE_H4'`, `isSimulated = false`, and active `venue` (so `MANUAL` and `PAPER`/`SIM` trades are excluded). Strategy-version stamping (`strategyVersion`) is still pending (reviews#47).

**Edge cases (pre-registered):**
- **Trades before the twin ships:** if a frozen-rule signal occurs before the twin exists (§5), its S entry is the deterministic replay of that signal bar on mainnet klines with the deployed cost model. It is flagged `twin_backfilled`.
- **Owner closes a TURTLE position by hand:** S is unaffected (the twin keeps following the rule). In E the trade stays, flagged `human_close`, and its R drift (§6) is the cost of the intervention.
- **Partial closes:** the R of an E trade is the R of the whole position across all partial fills. Today the journal keeps only the last part (⏳ pending, reviews#47). Until fixed, compute it from the ledger by hand.

## 4. Frequency and Horizon (deployed config: SPOT LONG-only + D1 EMA50)

Historical replay, 2021-06 → 2026-12-14 (127 trades): **~1.93 trades/month**. It overlaps both the selection window and the 2019–2023 held-out window. The trailing 365 days had 18 trades (1.5/month). Both figures come from replay-engine runs logged in `research/TRIALS.md`. The pinned `research/results.json` rows give ~2.0–2.1/month on their own windows.

| N (closed trades in S) | 20 | 30 | 50 | 100 |
| :--- | :---: | :---: | :---: | :---: |
| Expected calendar time at 1.93/month | ~10 months | ~16 months | ~26 months | ~4.3 years |

- **Idle periods are expected, not a fault.** In a D1 bear regime the spot rule takes no trades. In the same replay, the longest gap without an entry was 128 days (from 2022-03-24) and the longest D1 bear run was 111 days. A silent bot in a bear regime is not a disqualification; a silent bot in a **bull** regime with breakouts is a parity question (§6).
- The PERP two-sided figure v1 used (~3.6 trades/month) does not apply to the deployed system.
- 14-day or 30-day snapshots check **operations only** (feed health, stop placement, reconcile, ledger balance, alerts). They never judge the strategy.

## 5. Price Source — The Mainnet Twin ⏳ pending implementation (reviews#46)

Owner decision 2026-12-14: **testnet tests the plumbing; strategy R comes from a mainnet twin.**

- **Why testnet cannot measure strategy R.** On 2026-12-14 testnet was compared with mainnet over 11 days:
  - In ~15% of hours, testnet 1h lows were 5–17% below mainnet's. This happened every day (11 of 11).
  - Every testnet fill had commission = 0.

  So testnet stops can trigger on prices mainnet never traded, and fee handling is never exercised.
- **Twin requirements:**
  1. Uses mainnet prices only.
  2. Follows the frozen rule (§1) independently of bot, kill-switch and circuit-breaker state. If the twin is built on `replay.util`, its internal drawdown stop must not gate the twin.
  3. Uses the deployed cost model.
  4. Uses the replay's fill convention: entry = open of the H4 bar after the signal bar; initial stop = entry − 2.0 × ATR(14) of the signal bar; a stop is filled at the stop price, or at the bar open if the bar opens through it.
  5. Records signal bar, entry, initial stop, every trailing-stop level, exit bar and R.

  It may be built as a live shadow driven by mainnet ticks, or as a deterministic replay over mainnet klines from the start date. Either way, its output is S.
- **Venue roles:**
  - `BINANCE_TESTNET`: plumbing parity only (§6a). A testnet exit is flagged `testnet_artifact` and excluded from all R statistics when it filled while the mainnet 1-minute low was still above the stop.
  - `BINANCE_LIVE`: plumbing parity plus R parity (§6b).
  - Because S always comes from mainnet prices, the switch from testnet to LIVE does not restart S.
- **Interim (until the twin ships):** no qualifying signal is possible while D1 is bear. If one occurs, use the backfill rule in §3.

## 6. Primary Criterion — Per-Trade Execution Parity

Every E trade is matched to its S trade, and every S trade is checked for a matching E trade.

**6a. Structural parity (both venues):**
- same signal bar (H4 close time) and side
- entry order sent after that bar closed and filled within the next H4 bar
- initial stop **distance** (`fill − initial stop`) equal to the twin's (2×ATR(14) of the same signal bar) within **1%**
  - The bot reads mainnet klines in every mode, so both sides use the same bars.
  - The tolerance is not $0.01, because the bot seeds Wilder ATR on its last ~80 H4 bars and a full-history replay seeds it much earlier. After ~65 Wilder steps the seed keeps a weight of about (13/14)^65 ≈ 0.8%, so the two ATRs are close but not identical. If the twin computes ATR on the same 80-bar window as the bot, the check can be tightened to $0.01.
  - The bot anchors its stop to its own fill price, and the twin to the next bar's mainnet open. Their stop *prices* therefore differ by exactly the entry difference.
  - On LIVE that difference is part of R drift (§6b). On testnet it also includes the testnet/mainnet price gap and is not a parity break.
- trailing-stop updates at the same H4 closes and to the same Donchian(10) levels, within $0.01, on both venues. Donchian levels are plain highs/lows of mainnet bars, so they have no seed effect. Testnet *fills* at those levels can still differ from the twin's.
- exit on the same bar as the twin. On testnet, exits flagged `testnet_artifact` are exempt.
- **missed entries** (in S, not in E) and **extra entries** (in E, not in S) are listed, each with its cause: bot disabled, circuit breaker, IOC expired, below minimum notional, data gap, …

A miss with a logged, legitimate cause is *explained*. An unexplained miss or extra entry is a **parity break**.

**6b. R parity (`BINANCE_LIVE` only):** drift `dᵢ = R_live,i − R_twin,i`, in R.

| Measure | OK | WATCH (no capital scale-up) | PAUSE + AUDIT |
| :--- | :---: | :---: | :---: |
| Mean drift over all LIVE trades (evaluated from 5 trades) | `≥ −0.03R` | `−0.03R … −0.06R` | `< −0.06R` |
| Single trade | `abs(dᵢ) ≤ 0.25R` | — | `abs(dᵢ) > 0.25R` and no recorded cause, such as a gap through the stop |

Rationale: the planning edge is +0.1 to +0.2R per trade (README). A persistent −0.06R drift would remove 30–60% of it. Drift is measured in R, not in % of price, because the same 0.15% slip costs a different share of R depending on stop distance. This replaces v1's "median slip ≤ 0.15%".

The parity report is computed by the evaluator (⏳ pending, reviews#48). **Interim:** for each E trade, fill in by hand the fields above from `positions`, `exchange_orders` and `position_stop_events`, next to the twin/replay values for the same signal bar.

## 7. Secondary Criterion — Control Band (gross departure from the backtest)

**Reference distribution (frozen with this document):**
- iid bootstrap of the frozen rule's R list from a historical replay (deployed config).
  - The window overlaps both the selection window and the 2019–2023 held-out window, so this is not an out-of-sample distribution.
  - The replay engine has **no stop slippage**: a stop fills at the stop price, or at the bar open on a gap (reviews#65). The band is therefore somewhat optimistic compared with live stop fills.
- Window 2020-02-08 → 2026-12-13: 173 trades, mean +0.42R, sd 2.73R, WR 32.4%.
- 20,000 resampled paths, seed 20261214. The power table in §2 used 8,000 paths per arm from the same script.
- Drawdown = closed-trade peak-to-trough in R since the start of S. A "loss" in the streak count is any trade with R ≤ 0.
- An iid bootstrap ignores autocorrelation, so it **understates** loss streaks and drawdowns.
- Reproduce: `npx ts-node --transpile-only research/forward-test-band.ts`. It fetches a checksum-pinned BTCUSDT 4h/1d window (closed bars before 2026-12-14T00:00Z) and runs the app replay engine as of `c01bb44`. If a later engine change alters this output, the band in this document stays frozen; log the new output in `research/TRIALS.md` instead of editing the table.

| Checkpoint N | 20 | 30 | 50 | 100 |
| :--- | :---: | :---: | :---: | :---: |
| **Backtest cumulative R — p05 (band floor)** | **−7.9R** | **−8.3R** | **−7.2R** | **+0.8R** |
| Backtest cumulative R — p50 / p95 | +6.5 / +30.9 | +10.8 / +40.0 | +19.2 / +55.9 | +40.7 / +90.3 |
| **Backtest closed drawdown — p99 (band ceiling)** | **13.0R** | **16.2R** | **20.9R** | **27.1R** |
| Backtest closed drawdown — p50 / p95 | 5.1 / 10.4 | 6.4 / 12.8 | 8.2 / 16.3 | 11.0 / 21.0 |
| Backtest loss streak — p95 | 11 | 12 | 14 | 16 |
| Backtest P(cumulative R < 0) | 26% | 21% | 13% | 5% |
| *Context: +0.15R system — cumulative R p05 / p50* | −13.2 / +1.0 | −16.6 / +2.5 | −20.6 / +5.5 | −26.0 / +12.8 |
| *Context: zero-edge system — cumulative R p05 / p50* | −16.3 / −2.0 | −20.9 / −2.0 | −28.5 / −1.8 | −41.7 / −1.9 |

**Rules:**
- The band is checked **only at the checkpoints N = 20, 30, 50, 100** (then every 50 trades, with the evaluator computing the band at that N from the same script). Between checkpoints, only parity, ledger and circuit-breaker triggers apply. Below N = 20 there is no band.
- **Band breach** = at a checkpoint, cumulative R(S) < band floor **or** closed drawdown(S) > band ceiling.
- A breach means "the backtest distribution does not describe live behaviour", **not** "the strategy has no edge". Staying inside the band also does not mean the edge is real: the +0.15R and zero-edge rows overlap the backtest band almost completely.
- Note that the N = 100 floor is **positive** (+0.8R). After 100 trades, the backtest's own distribution is rarely below that.
- A long losing streak alone is not a trigger. Streaks of 11–14 non-winning trades are inside the backtest's own 95% range.
- Even if the backtest is exactly right, a breach still happens about 5% of the time at any single checkpoint, and more often across all checkpoints. That is why a breach triggers an audit, not an automatic kill.
- **Drawdown metric:** the band uses closed-trade drawdown in R. Two fields called `mtmMaxDrawdownR` mean different things (reviews#48):
  - in the journal statistics (`computeQuantStats`, `quant.util.ts`) it is closed-trade drawdown despite its name
  - in the replay result (`botQuant`, `replay.util.ts` @ `c01bb44`) it is overwritten with an intrabar mark-to-market value

  Neither MTM figure is comparable with this band. That covers the replay-engine run (15.2R, 2021-06 → 2026-12) and the `results.json` in-sample row (15.54R).

## 8. Decision Rules and How They Combine

**PAUSE + AUDIT if ANY one of these occurs (OR):**
1. A structural parity break (§6a).
2. A LIVE R-drift trigger (§6b).
3. A band breach at a checkpoint (§7).
4. A circuit-breaker trip, for any reason (§9).
5. A disqualification event (§10).

"Pause" means no new real-money risk (bot disabled) while the audit runs. The twin (S) keeps running. The audit result and the decision are written to §12 *before* the next trade is taken.

**After an audit (pre-registered outcomes):**
- **Execution defect found** → fix it through the normal issue → review → deploy flow. The strategy is unchanged and N continues. Affected trades are flagged in E.
- **No defect, first band breach** → continue at the same size: no capital scale-up, no risk-% increase. Re-evaluate at the next checkpoint.
- **No defect, band breach at two consecutive checkpoints** → default: **stop real-money trading** of this strategy. Testnet and the twin may keep running for observation. The owner may override only with a written reason in §12. This is a risk control, not a test of edge. It will sometimes stop a strategy that has a small real edge.

**Progress gates — ALL conditions must hold (AND), plus a full-system review and an explicit owner decision:**

| Gate | Conditions |
| :--- | :--- |
| **A — TESTNET → LIVE (minimum size)** | (1) Soak E1–E7 plus 3 clean days on the exact SHA being deployed. (2) Full-system review passed. (3) All pre-LIVE review items closed (reviews#40, group a). (4) LIVE runbook (`docs/LIVE-RUNBOOK-TH.md`) completed. (5) Twin, evaluator and version stamp deployed (reviews#46, #47, #48). (6) LIVE safety code merged (reviews#51 — done) and a ledger-alignment procedure in place (reviews#53 — pending). There is no waiver for (6). **No minimum N(S)**: testnet cannot measure strategy R and N = 50 cannot prove an edge, so small LIVE size is the cost of learning about execution, not a reward for a result. |
| **B — Capital scale-up** | (1) ≥ 20 LIVE trades in E. (2) No unexplained structural parity break. (3) Mean LIVE drift `≥ −0.03R`. (4) No band breach at the latest checkpoint. (5) Full-system review passed. The new size is an owner decision. Risk % stays at 1%; capital, not risk %, is what scales. |

**Checkpoint reports at N = 50 and N = 100** are reports, not verdicts. Each contains:
- cumulative R and drawdown against the band
- bootstrap 80% and 95% intervals of mean R
- the parity summary
- the missed/extra entry list

Expect the 95% interval of mean R to still include 0 at these N, even if the edge is real.

**Removed from v1, and why:**
- *Profit factor gate:* at N = 50 it is noise, and it is redundant with expectancy.
- *Regime-timing null `p > 0.15` → KILL:* "cannot reject the null yet" is not "no edge". The sampler is also not calibrated (reviews#48). p is kept as information only.
- *Expectancy ≥ +0.12R / ≤ 0 gates:* at N = 50 the standard error of mean R is ≈ 0.4R, several times wider than the gate spacing.
- *MTM drawdown ≤ 14R / > 18R:* the frozen system's own historical MTM drawdown already exceeds the GO ceiling (15.54R on the `results.json` in-sample row; 15.2R in the 2021-06 → 2026-12 replay-engine run), and the live journal cannot compute MTM drawdown.
- *Slip in % of price:* replaced by drift in R (§6b).

## 9. When the Circuit Breaker Trips

The circuit breaker stops **all** new entries, including `MANUAL`, when bot equity falls 15% from its peak, or on operational faults (reconcile mismatch, orphan fill, unprotected position, cross-venue position, kill switch). At 1% risk per trade, a 15% drawdown is roughly **16R of closed losses**. That is about the backtest's own p95–p99 drawdown at N = 30–50. With a +0.15R edge, the median closed drawdown at N = 50 is already 13.4R. **A drawdown trip is an expected event over this horizon, not evidence that the strategy failed.**

The circuit breaker and the kill switch refuse new `MANUAL` entries with HTTP 409, and `BINANCE_LIVE` refuses every `MANUAL` entry (reviews#62). `MANUAL` trades never count toward N / 50.

1. **Do not reset immediately.** Do not change parameters, risk % or the drawdown threshold.
2. **Read the reason:** the LINE alert, the dashboard banner, or `GET /api/trading/account` → `circuitBreakerReason`.
3. **Reconcile:** `POST /api/trading/execution/reconcile`. Confirm there are no `CLOSING` positions and no `PENDING`/`UNKNOWN` exchange orders.
4. **Classify the trip:**
   - **Operational** reason → follow `DEPLOY-VPS-TH.md` / `docs/LIVE-RUNBOOK-TH.md` and fix the cause through an issue.
   - **Drawdown** reason → record N(S), cumulative R(S) and drawdown(S) against the band (§7), and run the parity audit (§6) on every trade in the drawdown.
5. **Owner decision, recorded in §12** (date, reason, N, cumulative R, drawdown, decision). Then reset: `POST /api/trading/execution/reset-circuit-breaker`. It refuses while any `CLOSING` or cross-venue position exists. In the exchange modes it also refuses when the reconcile it runs first fails.
6. While the breaker is locked, S keeps recording. The bot's missed entries are *explained misses* in E.
7. A reset is not tuning and does not reset the clock. Changing the drawdown threshold is a risk-policy change: it is logged in §12 and does not create a new strategy version.

## 10. Disqualification Events (automatic pause)

- A ledger journal does not sum to `฿0.0000`. The database trigger should make this impossible, so any occurrence is a defect.
- A live decision used an unclosed bar, a stale price, or otherwise departs from the closed-bar rules.
- Exchange state and database state disagree after reconcile.
- An unintentional strategy-parameter change (§1). That starts a new version at N = 0.

## 11. Reporting

- The evaluator (⏳ pending, reviews#48) computes §6 and §7 from S and E and prints the gate status. The output goes to the private review tracker at every checkpoint and every audit.
- p-values, profit factor and the "Shadow" (opposite-side) trades on the dashboard are information only. They are not inputs to any rule in this document.
- Every change to this document after N > 0 needs a §12 entry that says why, and must not change how already-observed trades are judged.

## 12. Version History

### v2 — 2026-12-14 (N = 0)
- Horizon corrected to the deployed SPOT LONG-only config: 1.93 trades/month, not 3.6 (reviews#39).
- Testnet R excluded from strategy statistics. Strategy R comes from a mainnet twin (owner decision 2026-12-14, reviews#46).
- Sample defined (rule, simulation flag, version, venue). MANUAL/soak trades excluded (reviews#47).
- GO/HOLD/KILL table replaced by execution parity (primary) plus a bootstrap control band (secondary). The p > 0.15 KILL rule removed. Combination rules (OR for pauses, AND for gates) and the circuit-breaker procedure added (reviews#48).
- Full-system review required at every gate (owner decision 2026-12-14).
- Freeze anchor corrected (no tag existed; formula files unchanged since `ab40ad1`). Warmup text corrected to match the code.
- Owner decisions and audits after this point are appended below.
- **2026-12-20 (reviews#86):** Extended the 15-minute no-chase guard from boot/timeframe-switch to the running-bot path after a data outage or expired retry window. Bars closing > 15 min before evaluation are skipped (`STALE_BAR_NO_CHASE` in `bot_decisions` + alert; trailing stops still ratchet). Execution-hygiene guard matching §6a's explained data-gap miss — not strategy parameter tuning; does not reset N.

- **2026-12-26 (reviews#47 / #62 / #66 doc sync):** `countForwardTestTrades()` now excludes `MANUAL` trades (`rule: 'TURTLE_H4'`); `BINANCE_LIVE` hard-blocks `MANUAL` opens (`e3e9195`); default `SL_LIMIT_BUFFER_BPS` is `250` bps (2.50%). No strategy formula change; N remains 0.

### v1 — 2026-12-07 (superseded, kept verbatim for the record)

> ## 1. Frozen System Definition
> - **Baseline Formula (FROZEN — Zero Parameter Tuning Allowed):**
>   - Macro Filter: `D1 EMA(50)` strictly from closed Daily bars (`>= 250` D1 bars warmup)
>   - Entry Trigger: `H4 Donchian(20)` closed-bar breakout (`close > prior 20 high` for LONG when D1 Bull; `close < prior 20 low` for SHORT when D1 Bear; `BINANCE_SPOT` is LONG-only)
>   - Initial Stop-Loss: `2.0 × Wilder ATR(14)`
>   - Exit: Closed `H4 Donchian(10)` trailing stop (no fixed TP cap)
>   - Venue Filters: `applyVenueOrderFilters` floor-only (`BINANCE_PERP`: `0.001 BTC` step / `$50` min; `BINANCE_SPOT`: `0.00001 BTC` step / `$5` min; sub-minimum trades skipped cleanly)
> - **Git Reference / Freeze Anchor:** Tag/commit at completion of P0/P1 hardening (`2026-12-07`)
> - **Forward-Test Start Date:** `2026-12-04` (VPS `bot-vps-1`, Paper Account `#1`)
>
> ## 2. Required Sample Size & Horizon
> - **Trade Frequency (`4H`):** Historically ~`3.6 trades/month` (~`1.7 trades per 14 days`).
> - **Minimum Evaluation Sample:** **`N >= 50` closed live Demo trades** (~14–16 months), with full validation at **`N = 100` closed live Demo trades** (~2–2.5 years).
> - Short `14-day` or `30-day` snapshots check **operational execution parity only** (WS health, stop reconciliation, ledger balance `฿0.0000`, LINE notifications) — never strategy profitability.
>
> ## 3. Pre-Registered Go / Kill Decision Rules (Evaluated at `N >= 50` Trades)
> | Metric | **GO (Candidate for Next Phase)** | **HOLD / EXTEND to `N = 100`** | **KILL (Retire Strategy)** |
> | :--- | :--- | :--- | :--- |
> | **Net Profit Factor (`PF`)** | `>= 1.25` | `1.05 – 1.24` | `< 1.00` |
> | **Mean Expectancy (`R/trade`)** | `>= +0.12R` | `+0.02R – +0.11R` | `<= 0.00R` |
> | **MTM Max Drawdown (`R`)** | `<= 14.0R` | `14.1R – 18.0R` | `> 18.0R` |
> | **Regime-Timing Null `p`** | `< 0.05` | `0.05 – 0.15` | `> 0.15` |
> | **Live Fill Execution Drift** | Median entry/exit slip `<= 0.15%` | `0.16% – 0.30%` | Systematic missed stops / parity break |
>
> ## 4. Disqualification Rules (Automatic Pause)
> Pause immediately and audit before continuing if any occur:
> - Double-entry ledger sum deviates from `฿0.0000`.
> - Live paper fill deviates from closed-bar replay rules (`no look-ahead`) due to stale ticks or missed 1m stop reconciliation.
> - Unintentional parameter tuning during the test window (resets the forward-test clock to trade #0 under a new version tag).

---
*Numbers in this document come from historical replays with the repo's replay engine on Binance public BTCUSDT klines, run on 2026-12-14. Their windows overlap both the selection window and the 2019–2023 held-out window, so they are not out-of-sample. The replay engine has no stop slippage. Docs checked against commit `27a0b2d` (2026-12-26).*

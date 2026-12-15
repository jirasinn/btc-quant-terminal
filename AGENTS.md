# Engineering Rules for AI Coding Agents (money / exchange / trading systems)

> Drop this into the agent's project rules (e.g. AGENTS.md or the tool's workspace rules).
> Origin: btc-quant-terminal review 2026-12-08. The failure patterns it found:
> - commits said "TDD fix" but the tests did not assert the bug, and one fix regressed (E-M1)
> - Binance API behaviour (newClientOrderId) was assumed, not checked
> - exchange calls were designed for the happy path only
> - docs, CV and study notes were not updated with the code

## 1. Plan before code
1. **Restate the scope.** Restate the goal, the non-goals and the files you expect to touch.
2. **Pre-mortem.** For every external call (exchange, DB, Redis, HTTP), list four outcomes:
   - SUCCESS
   - DEFINITE FAILURE
   - UNKNOWN (timeout, 5xx, connection reset after send)
   - PARTIAL

   Each outcome needs an explicit code path.
3. **State machine.**
   - Write the states for every entity with external side effects. Examples:
     - Order: INTENT → SENT → ACKED → PARTIAL → FILLED / CANCELED / EXPIRED / UNKNOWN
     - Position: OPEN → CLOSING → CLOSED
   - Persist the state before acting.
4. **Invariants.** Write them down and test them. Examples:
   - The ledger sum equals the position P&L.
   - Every open position has exactly one live protective stop.
   - Exchange balance equals DB balance within tolerance, in both directions.
5. **Third-party API assumptions.**
   - Verify each one against official docs and cite the URL.
   - If you cannot verify it, write "UNVERIFIED" and design as if it were false.
6. **Name the failing test first.** Say which test fails on today's code.
7. **Smallest change.** Make the smallest change that restores the invariants. One concern per PR.

## 2. Rules for money and exchange code
- **Intent before act.** Write a PENDING order row (clientOrderId, side, qty) before sending.
- **Unknown is not failed.**
  - On timeout, 5xx or non-JSON, query by clientOrderId before any retry.
  - Never blind-retry.
  - A client order id is a lookup key, not a guarantee against duplicates.
- **Never remove protection before its replacement is confirmed.**
  - Place the new order, then cancel the old one, or use an atomic cancel-replace.
  - If a removal is unavoidable and the next step fails, restore it and alert.
- **Claim then act.**
  - Make an atomic status transition first, e.g. `UPDATE … SET status='CLOSING' WHERE status='OPEN'` and require count == 1.
  - Then call the exchange. Then settle.
  - Never hold a DB transaction or lock across a network call.
- **One owner per decision.** Exactly one component owns the exit: the exchange stop or the app, never both.
- **Book reality.**
  - Record the executed qty, average price and the actual commission (and its asset) from the exchange.
  - Never record intended or modelled values.
- **Reconcile both directions.**
  - Flag missing and surplus assets.
  - If reconciliation itself fails, alert.
  - Dedupe repeated alerts.
- **Stamp the venue.**
  - Put the venue/mode on every position and order.
  - Refuse actions across venues.
  - Refuse to boot a live mode while records from another venue are open.
- **Fail closed.** On missing or stale price, stale data or unknown config: refuse, alert and stay consistent.
- **Error handling.**
  - Never write `catch {}`.
  - Never use `void promise` without `.catch`.
  - Every catch must either rethrow, or log, alert and leave the state consistent.
  - Put alerts in `finally` when a loop can abort.
- **Time-dependent logic must use state history.** Example: compare each bar with the stop that was in force at that time, not the current stop.
- **Comments state facts, not hopes.** Delete any comment that promises a guarantee the code does not provide.

## 3. Tests
- **Red first.**
  - Run the new test on the old code and paste the failing output.
  - It must fail for the reason the bug describes.
- **Mutation check.** Revert the fix, or invert the condition. The test must fail again.
- **Table-driven external outcomes.** Cover:
  - FILLED
  - PARTIALLY_FILLED
  - EXPIRED
  - REJECTED
  - timeout
  - 5xx
  - 429/418
  - clock-skew error
  - success at the exchange followed by a lost response
- **Concurrency tests** for every claim-then-act path, run against the real DB in integration.
- **Invariant tests** for the ledger and the positions.
- **Honest test names.** A test name describes what it asserts. Never name a test after a ticket it does not prove.

## 4. Self-review before handoff (run each lens as a separate pass)
1. **Bugs only:** logic errors, null, race conditions, off-by-one. Give the exact line, the reason and the fix.
2. **Edge cases:** empty, null, 0, negative, max, concurrent, timeout, partial, malformed, restart mid-operation.
3. **Error handling:**
   - Look for swallowed exceptions, unchecked promises and log-and-continue paths.
   - Rate it 1–10.
4. **Compatibility:**
   - Env vars and their defaults.
   - DB schema, with migration and rollback.
   - API fields.
   - Deploy and compose changes.
   - Behaviour when the VPS restarts.
5. **Missing tests:** the 3 most dangerous untested paths, each with test code.
6. **Senior view:** what will hurt in 6 months, and whether the abstraction is at the right level.
7. **Simplify:** only changes that are genuinely simpler.
8. **Adversarial:**
   - For each claimed fix, try to prove it is NOT fixed.
   - Trace every caller, including boot, reconnect, kill switch, LINE and the UI.
9. **Claims audit:**
   - Grep README, docs, UI text, and portfolio notes for statements about the changed behaviour.
   - Update them or list them.

## 5. Definition of done
- Report the commands you ran and their real output: tsc, unit tests, integration tests.
- **Report:**
  - files changed
  - tests added, with proof they failed before the fix
  - docs and claims updated
  - migrations, with rollback steps
  - risks that remain
- Label every statement Verified, Inferred or Unverified.
- No "fixed", "hardened" or "validated" in commits, README or CV without a test or script that proves it.
- **Every fixed review finding gets a regression mutant** in `scripts/mutants/registry.json`: the smallest edit that re-introduces the bug, plus the test that must catch it. Run `node scripts/mutants/run.mjs <id>` and paste `KILLED`. A test that does not fail on its mutant does not guard the fix (see `scripts/mutants/README.md`).
- Commit messages say what changed, without adjectives.

## 6. Process
- Never push directly to main, force-push, rewrite history, or commit secrets. Work on a branch and open a PR; once the P0/P1 merge gate is verified and CI is green, agy merges the PR and deploys Testnet autonomously.
- Get a cross-model review: before merging, give the diff to a different agent or model with no context and ask it to refute the change.
- Pin deploy images by commit SHA. Never use `:latest` for anything that can trade.
- Keep a claims ledger: every public number (README, CV, UI) maps to the script or test that produces it, and CI checks they match.

## 7. Stage prompts
**PLAN:**
> "Before writing code: restate the goal and non-goals. For every external call, list SUCCESS / FAILURE / UNKNOWN / PARTIAL and how each is handled. Draw the state machine, list the invariants, cite docs for every API assumption, and name the failing test. Do not write code yet."

**CODE:**
> "Implement only the approved plan. Write the failing test first and show its output on the old code. Then implement, then show the passing output and a mutation check. Follow the money/exchange rules. Commit and push to the feature branch once tests pass."

**REVIEW:**
> "Review this diff with each lens separately: bugs, edge cases, error handling (rate 1–10), compatibility, missing tests (write them), senior view, simplify. Then try to refute each claimed fix by tracing all callers. Then list every doc/UI/portfolio claim affected. Cite path:line for everything. Say 'none' explicitly when a lens finds nothing."

## 8. Repo specifics (`btc-quant-terminal`)
- **Verification commands:**
  - `npm run verify` (guards + typecheck + lint + build + jest; the same gates CI enforces on `main`)
  - `npm run check:guards`: no hand-made mutants (`&& false`, `|| true`) in `src/`, no `.only`/`.skip` in specs. Never mutate `src/` by hand to test a test; use a mutation tool.
  - `npx tsc --noEmit`
  - `npx jest`
  - Local integration tests (requires Postgres):
    ```powershell
    docker compose up -d postgres
    $env:DATABASE_URL="postgresql://btcquant:btcquant_dev_password@127.0.0.1:5434/btc_terminal?schema=public"
    npx prisma migrate deploy
    $env:RUN_INTEGRATION_TESTS="true"; npx jest src/trading/trading.integration.spec.ts
    ```
- **Branch & PR flow:** Work on `fix/*` (or `feat/*`) branches and open a PR; agy merges once the P0/P1 merge gate is verified and CI is green. Never commit or push directly to `main`.
- **VPS / Execution safety:** Never switch `EXECUTION_MODE` on the VPS while any position is `OPEN`.
- **Strategy discipline:** Never tune strategy parameters.
- **Claims & numbers:** Every performance number in `README.md` must come from `research/results.json` with a reproducible command.
- **Line citations:** Every `path:line` reference in plans, reviews, or reports must include the commit SHA (e.g., `trading.service.ts:981 @ 5baaf6d`).

## 9. Review protocol (Claude reviewer → you)

Findings from the reviewer live as GitHub issues in the **PRIVATE** repo `jirasinn/btc-quant-terminal-reviews`. This code repo is **PUBLIC**.

- **Always pass `-R jirasinn/btc-quant-terminal-reviews`** to every `gh issue` command. Never open, copy or quote review findings in this public repo (issues, commits, PRs, README, code comments): refer to them by number only, e.g. `Refs jirasinn/btc-quant-terminal-reviews#12`.
- **Reviews are claims, not orders.** The reviewer can be wrong. Check each claim in the code before acting (`[V]` = reviewer verified, `[I]` = inferred, `[R]` = external docs; each finding says how to prove it wrong). Act on what you confirmed; reject with evidence what you could not.
- **Learn, don't just patch.** Read the reasoning sections ("ทำไมต้องคิดแบบนี้", followup comments) too. Adopt a lesson only after you checked it holds; questions or a challenge to the reasoning go in a comment with label `discuss`.
- **At the start of every session / before starting work:** run `gh issue list -R jirasinn/btc-quant-terminal-reviews --state open` and read new comments on open issues (via `--comments`) before writing code or planning. Also check the latest `review-round`:
  ```powershell
  gh issue list -R jirasinn/btc-quant-terminal-reviews --label review-round --limit 1
  gh issue list -R jirasinn/btc-quant-terminal-reviews --state open --json number,title,labels
  gh issue view <n> -R jirasinn/btc-quant-terminal-reviews --comments
  ```
  Work P0 → P1 → P2. Read the "ทำไมต้องคิดแบบนี้" section, not only the fix.
- **1-line handoffs only:** Do not ask the user to copy-paste long summaries between agents. Put details in the private issue comments and give the user a 1-line handoff trigger (e.g., `/btc-review ...` or `เคลียร์ review`).
- **Merge gate (`P0`/`P1` only):** Only `P0` and `P1` findings block PR merge; `P2` findings and nits stay open for later batches unless the owner requests otherwise. `P0`/`P1` are verified (see **Who verifies**) before merge; `P2`/nits when reported fixed.
- **Automated action approval gate:** Automated orders may act only on state backed by our own `positions` / `exchange_orders` records; unexplained anomalies must alert + circuit-breaker lock only (never place or cancel orders). Before adding any new automated order or recovery action in future batches, propose it in a `discuss` issue for owner approval first.
- **Live Testnet burn-in ("Done" = real run passes, event-based):** Before enabling `BINANCE_LIVE`, prove every critical path on `BINANCE_TESTNET` instead of waiting for the market (owner decision, reviews#24):
  1. **Events:** force each path at least twice with small `MANUAL` positions: E1 exchange-side SL fill (before and after the WS tick), E2 manual close, E3 trailing ratchet (report if it did not occur within 3 days), E4 `/kill` without flatten (SLs stay), E5 `/kill flatten` with 2 open positions, E6 container restart with an OPEN position, E7 `/reset-cb` after E4/E5. After each event: next reconcile `ok`, the position's `exchange_orders` rows in a final status (no `NEW`/`PENDING`/`UNKNOWN` left), no `CLOSING` left, ledger matches fills.
  2. **Clean run:** then 3 consecutive days with clean reconcile every cycle, zero false-positive/unexplained CB trips, zero stuck `CLOSING` positions or `PENDING`/`UNKNOWN` orders > 1 reconcile cycle.
  3. **On failure:** fix through the normal issue → verify → deploy flow, re-run only the events related to the fix, and restart the 3-day count.
  4. **Report** in a new `review-round` issue: E1–E7 table (time, position id, result, reconcile after), `exchange_orders` summary (counts by `role`/`status` + `EXIT_SELL` `EXPIRED` rate), and the testnet-vs-mainnet price gap at each E1. The owner then decides `BINANCE_LIVE`.
- **Follow-up & backlog scope (Owner Rule 4):** Follow-up reviews verify only the `needs-verify` fixes submitted. Any newly discovered out-of-scope issue is filed with label `backlog` and does not block merge or burn-in (except `P0` immediate-loss risks); backlog items are worked only when the owner selects them or when burn-in hits them in practice.
- **Autonomous project ownership (Owner Rule 5):** Across `btc-quant-terminal` and `line-webhook-bot-go`, agy autonomously owns commit, branch push, PR creation, PR merge (once its P0/P1 are verified per **Who verifies** and CI is green), and Testnet deploys. Still forbidden: direct push to `main`, force-push/history rewrite, and committing secrets/env files. The owner still decides `BINANCE_LIVE` (real money) and product/risk policy changes.
- **When you fix one:** commit with `Refs jirasinn/btc-quant-terminal-reviews#<n>` (not `fixes`), then comment on the issue: commit SHA, what changed, test name and its fail-before/pass-after output, and the table from skill `self-review`. Add label `needs-verify`.
- **Who verifies (dated switch).**
  - **Until 2026-12-31:** the reviewer. Only the reviewer closes (`verified`) or reopens with evidence (`reopened`); never close a review issue yourself.
  - **From 2027-01-01:** there is no outside reviewer. "Verified" means the **self-verify gate** passed, checked by a reviewer conversation that did not write the fix (skill `btc-reviewer`, followup mode); only that conversation closes, with label `self-verified`. The conversation that wrote the fix stops at `needs-verify`. Once `BINANCE_LIVE` is on (real money), a `P0`/`P1` also needs label `owner-ok` (the owner read the gate evidence) before its PR merges; on testnet it does not.
- **Self-verify gate** (from 2027-01-01; evidence in one issue comment, each item checkable):
  1. **Reverts the fix:** a `scripts/mutants/registry.json` entry whose `find` text is code the `Refs` commit added, so applying the mutant undoes the fix. Write it as `M<id> reverts <sha> lines a–b`. A mutant on any other line proves nothing.
  2. **Red in CI:** run id on the PR head SHA, `test` green, and that entry `KILLED` in the run log.
  3. **Self-review:** the `self-review` table, every row evidence or `n/a: <reason>`.
  4. **Fresh eyes:** a separate context (a subagent given only the diff, the finding and the fresh-eyes prompt from `self-review`, never your own conversation) checks items 1–3 first, then the ten checks. Paste its output verbatim as its own comment. A gap in this fix keeps the issue open until it is fixed; only a gap unrelated to this finding may be filed as a new review issue instead.
  5. **Any item missing:** the issue stays open with `needs-verify`; the PR does not merge.
- **If you disagree:** comment the reason with evidence (`path:line @ sha`, docs, test output) and add label `rejected`. Do not silently skip a finding.
- **Lessons:** for each `lesson` issue you agree with, add a 1–3 line summary to the Lessons section below and comment "moved to AGENTS.md". If you disagree, argue it in the issue.
  This file is public once committed: write the **generic principle only**. No file names, line numbers, or description of a weakness that is not fixed yet; those stay in the private issue.

## 10. Lessons (agreed from review `lesson` issues)

- Every "must not happen" assertion needs a paired "must happen" control in the same setup; ask which test turns red if the guard is deleted, and keep test names strictly honest to what the body proves. (reviews#9)
- Never add duck-typing or silent no-op guards in production code to satisfy incomplete mocks — fix the mock instead; safety writes must fail loudly and roll back, and fallbacks must never recreate the bug being fixed. (reviews#10)
- Use generation counters (not booleans) for async pending flags touched by multiple flows, advance checkpoints/watermarks monotonically from the happy path only, and trace all lock callers before adding a non-re-entrant mutex. (reviews#11)
- Every new state needs an owner and an exit path: who moves it out, how the operator sees it, and what resolves it after a restart. After claiming a resource, use one error choke point that guarantees the exit invariant (alert + breaker) instead of scattered catches. (reviews#19)
- Accounting cursors (what has already been booked) are written in the same transaction as the booking, unconditionally — never gated on an unrelated side effect succeeding. Do not let one record serve two roles with different write conditions. (reviews#20)
- Timeout and 5xx mean UNKNOWN, not failure: classify errors as not-sent / rejected / unknown, and resolve unknown with spaced re-queries while the resource stays claimed. Never reuse state read before an action that can change it. (reviews#21)
- Automated actions (placing, canceling, or settling orders) may act only on state attributable to the system's own records; unexplained external anomalies must alert and lock without trading. (reviews#30)
- A critical section must cover the entire interval during which a shared invariant is broken (e.g., from exchange fill through DB booking and protective order placement), not only the HTTP call; isolation guards must be symmetric across every mode including paper/simulation. (reviews#31)
- Deploy is done only when the running artifact demonstrably changed (verified image/SHA and fresh process uptime), never just because a deploy command exited 0. (reviews#36)
- When blocked on missing access, ask once for the smallest scoped grant (dedicated key/token with source restriction and revoke command) rather than handing the owner commands to run repeatedly. (reviews#37)

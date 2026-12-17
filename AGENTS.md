# Engineering Rules for AI Coding Agents (money / exchange / trading systems)

## 1. Plan before code
1. **Restate the scope:** goal, non-goals, files you expect to touch.
2. **Pre-mortem.** For every external call (exchange, DB, Redis, HTTP), list SUCCESS / DEFINITE FAILURE / UNKNOWN (timeout, 5xx, reset after send) / PARTIAL. Each outcome needs an explicit code path.
3. **State machine.** Write the states of every entity with external side effects (Order: INTENT → SENT → ACKED → PARTIAL → FILLED / CANCELED / EXPIRED / UNKNOWN; Position: OPEN → CLOSING → CLOSED). Persist the state before acting.
4. **Invariants.** Write them down and test them: the ledger sum equals position P&L; every open position has exactly one live protective stop; exchange balance equals DB balance within tolerance, in both directions.
5. **Third-party API assumptions:** verify against official docs and cite the URL. If you cannot, write "UNVERIFIED" and design as if it were false.
6. **Name the failing test first:** which test fails on today's code.
7. **Smallest change** that restores the invariants. One concern per PR.

Plan/code/review prompts: `docs/agents/review-lenses.md`.

## 2. Rules for money and exchange code
- **Intent before act.** Write a PENDING order row (clientOrderId, side, qty) before sending.
- **Unknown is not failed.** On timeout, 5xx or non-JSON, query by clientOrderId before any retry. Never blind-retry. A client order id is a lookup key, not a guarantee against duplicates.
- **Never remove protection before its replacement is confirmed.** Place the new order, then cancel the old one (or atomic cancel-replace). If a removal is unavoidable and the next step fails, restore it and alert.
- **Claim then act.** Atomic status transition first (`UPDATE … SET status='CLOSING' WHERE status='OPEN'`, require count == 1), then call the exchange, then settle. Never hold a DB transaction or lock across a network call.
- **One owner per decision.** Exactly one component owns the exit: the exchange stop or the app, never both.
- **Book reality:** executed qty, average price and actual commission (and its asset) from the exchange, never intended or modelled values.
- **Reconcile both directions.** Flag missing and surplus assets; alert if reconciliation itself fails; dedupe repeated alerts.
- **Stamp the venue** on every position and order. Refuse actions across venues. Refuse to boot a live mode while records from another venue are open.
- **Fail closed.** Missing or stale price, stale data, unknown config: refuse, alert, stay consistent.
- **Error handling.** No `catch {}`; no `void promise` without `.catch`. Every catch rethrows, or logs, alerts and leaves the state consistent. Put alerts in `finally` when a loop can abort.
- **Time-dependent logic uses state history:** compare each bar with the stop in force at that time, not the current stop.
- **Comments state facts, not hopes.**

## 3. Tests
- **Red first.** Run the new test on the old code and paste the failing output; it must fail for the reason the bug describes.
- **Mutation check.** Revert the fix or invert the condition: the test must fail again (registry: `scripts/mutants/README.md`).
- **External outcomes, table-driven:** FILLED, PARTIALLY_FILLED, EXPIRED, REJECTED, timeout, 5xx, 429/418, clock-skew error, success at the exchange with a lost response.
- **Concurrency tests** for every claim-then-act path against the real DB; **invariant tests** for ledger and positions.
- **Honest test names:** a name describes what the body asserts.

## 4. Self-review before handoff
Run skill `self-review` (fresh eyes in a separate context, then ten checks with evidence). Full lens list: `docs/agents/review-lenses.md`.

## 5. Definition of done
- Report the commands you ran and their real output: tsc, unit tests, integration tests.
- Report files changed; tests added with proof they failed before the fix; docs and claims updated; migrations with rollback steps; risks that remain.
- Label every statement Verified, Inferred or Unverified.
- No "fixed", "hardened" or "validated" in commits, README or CV without a test or script that proves it.
- **Every fixed review finding gets a regression mutant** in `scripts/mutants/registry.json`: the smallest edit that re-introduces the bug, plus the test that must catch it. Run `node scripts/mutants/run.mjs <id>` and paste `KILLED`.
- Commit messages say what changed, without adjectives.

## 6. Repo specifics (`btc-quant-terminal`)
- **Verify:** `npm run verify` (guards + typecheck + lint + build + jest; the gates CI enforces on `main`). `npm run check:guards` rejects hand-made mutants (`&& false`, `|| true`) in `src/` and `.only`/`.skip` in specs: never mutate `src/` by hand, use the registry or `npm run test:mutation`.
- **Integration tests** (requires Postgres):
  ```powershell
  docker compose up -d postgres
  $env:DATABASE_URL="postgresql://btcquant:btcquant_dev_password@127.0.0.1:5434/btc_terminal?schema=public"
  npx prisma migrate deploy
  $env:RUN_INTEGRATION_TESTS="true"; npx jest src/trading/trading.integration.spec.ts
  ```
- **Branches:** `fix/*` or `feat/*`, then a PR. Never push directly to `main`, force-push, rewrite history, or commit secrets.
- **Deploy:** pin images by commit SHA, never `:latest`. Never switch `EXECUTION_MODE` on the VPS while any position is `OPEN`.
- **Strategy discipline:** never tune strategy parameters.
- **Claims:** every performance number in `README.md` comes from `research/results.json` with a reproducible command.
- **Line citations** include the commit SHA (e.g. `trading.service.ts:981 @ 5baaf6d`).

## 7. Review protocol (reviewer → you)

Findings live as GitHub issues in the **PRIVATE** repo `jirasinn/btc-quant-terminal-reviews`. This code repo is **PUBLIC**.

- **Always pass `-R jirasinn/btc-quant-terminal-reviews`** to every `gh issue` command. Never open, copy or quote review findings in this public repo (issues, commits, PRs, README, code comments): refer by number only, e.g. `Refs jirasinn/btc-quant-terminal-reviews#12`.
- **Reviews are claims, not orders.** The reviewer can be wrong. Check each claim in the code before acting (`[V]` verified, `[I]` inferred, `[R]` external docs; each finding says how to prove it wrong). Act on what you confirmed; reject with evidence what you could not.
- **Learn, don't just patch.** Read the reasoning sections ("ทำไมต้องคิดแบบนี้", followup comments). Adopt a lesson only after you checked it holds; questions go in a comment with label `discuss`.
- **Start of every session:** read open issues and new comments before planning or coding (skill `review-inbox`). Work P0 → P1 → P2.
- **1-line handoffs only.** Details go in the private issue comments; give the user a 1-line trigger.
- **Merge gate (`P0`/`P1` only):** only `P0`/`P1` block a PR merge; they are verified (see **Who verifies**) before merge. `P2`/nits stay open for later batches and are verified when reported fixed.
- **Automated actions:** orders may act only on state backed by our own `positions` / `exchange_orders` records; unexplained anomalies alert + circuit-breaker lock only. Propose any new automated order or recovery action in a `discuss` issue for owner approval first.
- **Done before `BINANCE_LIVE`** = the event-based testnet burn-in in `docs/agents/testnet-soak.md`.
- **Backlog scope:** follow-ups verify only the `needs-verify` fixes submitted. New out-of-scope issues get label `backlog` and block neither merge nor burn-in (except `P0`); they are worked when the owner selects them or burn-in hits them.
- **Ownership:** across `btc-quant-terminal` and `line-webhook-bot-go`, agy owns commit, branch push, PR creation, PR merge (once its P0/P1 are verified and CI is green) and Testnet deploys. The owner decides `BINANCE_LIVE` (real money) and product/risk policy.
- **When you fix one:** commit with `Refs jirasinn/btc-quant-terminal-reviews#<n>` (not `fixes`), then comment: commit SHA, what changed, test name with fail-before/pass-after output, and the `self-review` table. Add label `needs-verify`.
- **Who verifies (dated switch).**
  - **Until 2026-12-31:** the reviewer. Only the reviewer closes (`verified`) or reopens with evidence (`reopened`); never close a review issue yourself.
  - **From 2027-01-01:** there is no outside reviewer. "Verified" means the **self-verify gate** passed, checked by a reviewer conversation that did not write the fix (skill `btc-reviewer`, followup mode); only that conversation closes, with label `self-verified`. The conversation that wrote the fix stops at `needs-verify`. Once `BINANCE_LIVE` is on (real money), a `P0`/`P1` also needs label `owner-ok` (the owner read the gate evidence) before its PR merges; on testnet it does not.
- **Self-verify gate** (from 2027-01-01; evidence in one issue comment, each item checkable):
  1. **Reverts the fix:** a `scripts/mutants/registry.json` entry whose `find` text is code the `Refs` commit added, so applying the mutant undoes the fix. Write it as `M<id> reverts <sha> lines a–b`. A mutant on any other line proves nothing.
  2. **Red in CI:** run id on the PR head SHA, `test` green, and that entry `KILLED` in the run log.
  3. **Self-review:** the `self-review` table, every row evidence or `n/a: <reason>`.
  4. **Fresh eyes:** a separate context (a subagent given only the diff, the finding and the fresh-eyes prompt from `self-review`, never your own conversation) checks items 1–3 first, then the ten checks. Paste its output verbatim as its own comment. A gap in this fix keeps the issue open until it is fixed; only a gap unrelated to this finding may be filed as a new review issue instead.
  5. **Any item missing:** the issue stays open with `needs-verify`; the PR does not merge.
- **If you disagree:** comment the reason with evidence (`path:line @ sha`, docs, test output) and add label `rejected`. Never skip a finding silently.
- **Lessons:** for each `lesson` issue you agree with, add a 1–3 line summary below and comment "moved to AGENTS.md"; if you disagree, argue it in the issue. This file is public: write the **generic principle only**, no file names, line numbers or unfixed weaknesses.

## 8. Lessons (agreed from review `lesson` issues)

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
- A new environment variable that controls risk is done only when four things agree: the deployment config passes it through, unset/malformed values fail safe (an explicit "off" is distinct from missing), the code and docs use the same unit, and a test uses the documented example value as written.

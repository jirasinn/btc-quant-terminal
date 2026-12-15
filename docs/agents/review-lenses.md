# Review lenses

Run each lens as a separate pass over the diff and the code it touches. Cite `path:line @ sha` for everything; say "none" explicitly when a lens finds nothing.

1. **Bugs only:** logic errors, null, race conditions, off-by-one. Give the exact line, the reason and the fix.
2. **Edge cases:** empty, null, 0, negative, max, concurrent, timeout, partial, malformed, restart mid-operation.
3. **Error handling:** swallowed exceptions, unchecked promises, log-and-continue paths. Rate it 1–10.
4. **Compatibility:** env vars and their defaults; DB schema with migration and rollback; API fields; deploy and compose changes; behaviour when the VPS restarts.
5. **Missing tests:** the 3 most dangerous untested paths, each with test code.
6. **Senior view:** what will hurt in 6 months, and whether the abstraction is at the right level.
7. **Simplify:** only changes that are genuinely simpler.
8. **Adversarial:** for each claimed fix, try to prove it is NOT fixed. Trace every caller, including boot, reconnect, kill switch, LINE and the UI.
9. **Claims audit:** grep README, docs, UI text and portfolio notes for statements about the changed behaviour; update them or list them.

Whole-project gate reviews add these lenses: quant math, backtest validity, live↔replay parity, money/ledger, OMS, security/ops, strategy economics.

## Stage prompts

**PLAN:**
> "Before writing code: restate the goal and non-goals. For every external call, list SUCCESS / FAILURE / UNKNOWN / PARTIAL and how each is handled. Draw the state machine, list the invariants, cite docs for every API assumption, and name the failing test. Do not write code yet."

**CODE:**
> "Implement only the approved plan. Write the failing test first and show its output on the old code. Then implement, then show the passing output and a mutation check. Follow the money/exchange rules. Commit and push to the feature branch once tests pass."

**REVIEW:**
> "Review this diff with each lens in docs/agents/review-lenses.md separately. Then try to refute each claimed fix by tracing all callers. Then list every doc/UI/portfolio claim affected."

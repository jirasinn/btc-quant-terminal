# Regression mutants

`registry.json` lists one entry per fixed review finding. Each entry re-introduces the **shape of the bug** (not a random change) and names the test that must catch it.

```json
{
  "id": "M6a",
  "finding": "reviews#6",
  "description": "what the bug was, in one line",
  "file": "src/trading/trading.service.ts",
  "find": "exact source text, must occur exactly once (LF line endings)",
  "replace": "the buggy version",
  "spec": "src/trading/trading.spec.ts",
  "tests": ["substring of the test name that must fail"]
}
```

Run: `node scripts/mutants/run.mjs` (all) or `node scripts/mutants/run.mjs M6a reviews#3` (some).

The runner copies the repo to a temp dir (never edits `src/`), checks the clean baseline passes, applies each mutant, checks it still compiles, runs the named tests with `--no-cache`, and restores the file.

| Result | Meaning | What to do |
|---|---|---|
| `KILLED` | the test failed on the bug | done |
| `SURVIVED` | the bug is back and the tests still pass | the guard is gone: fix the test |
| `STALE` | `find` no longer matches exactly once (code was refactored) | re-anchor `find` to the new code; keep the same bug shape |
| `INVALID` | baseline fails, the mutant does not compile, no test matched, or jest crashed | fix the entry; a crash is not a kill |

Rules:
- Pick the mutant a real regression would look like: a removed `await`, a swallowed error (`.catch(() => undefined)`), `>=` → `>`, a dropped clause, a fallback to the old behaviour.
- One finding can have several entries (one per invariant).
- Never write a mutant into `src/` by hand to "check a test": CI's `check:guards` rejects leftovers like `&& false`. Use this runner.
- CI runs the registry inside the required `test` job: on a PR that changes `scripts/mutants/`, every entry; on a PR that changes `src/`, the entries whose `file` or `spec` changed (`--files=`), so a refactor that makes its own anchor STALE goes red there: re-anchor it in the same PR. The full registry runs nightly (`.github/workflows/mutants.yml`), which catches a change in one file that weakens a guard on another.

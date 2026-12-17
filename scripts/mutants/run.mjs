#!/usr/bin/env node
// Regression-mutant registry runner.
//
// Each entry in registry.json reintroduces the *shape* of a bug that a review finding fixed
// (reviews#N). The runner applies it to a temporary copy of the repo (src/ is never touched),
// runs the named test(s), and requires them to FAIL. A mutant that survives means the test
// that was supposed to guard that finding no longer does: the fix can regress silently.
//
// Usage:
//   node scripts/mutants/run.mjs                 # all entries
//   node scripts/mutants/run.mjs reviews#3 M6a   # only entries whose id or finding matches
//   node scripts/mutants/run.mjs --files=src/a.ts,src/a.spec.ts   # quick local check: only entries whose file or spec is listed (not a gate)
//
// Exit 1 when any mutant SURVIVES, is STALE (its `find` text no longer occurs exactly once,
// so it must be re-anchored), or is INVALID (does not compile, or the clean baseline fails).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const registry = JSON.parse(readFileSync(join(ROOT, 'scripts/mutants/registry.json'), 'utf8'));
const args = process.argv.slice(2);
// --files=a.ts,b.spec.ts: only entries whose mutated file or guarding spec is in the list (local quick check).
const filesArg = args.find((a) => a.startsWith('--files='));
const changed = filesArg ? new Set(filesArg.slice('--files='.length).split(',').filter(Boolean)) : null;
const filters = args.filter((a) => !a.startsWith('--files='));
const entries = registry.filter(
  (m) =>
    (filters.length === 0 || filters.some((f) => m.id === f || m.finding === f)) &&
    (!changed || changed.has(m.file) || changed.has(m.spec)),
);
if (entries.length === 0) {
  if (changed) {
    console.log('no registry entry covers the changed files: nothing to run');
    process.exit(0);
  }
  console.error(`no registry entries match ${filters.join(' ')}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'btc-mutants-'));
// public/: the dashboard specs read index.html / terminal.js, and reviews#81 mutants edit them
for (const item of ['src', 'public', 'jest.config.js', 'tsconfig.json', 'package.json']) {
  cpSync(join(ROOT, item), join(work, item), { recursive: true });
}
symlinkSync(join(ROOT, 'node_modules'), join(work, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

const jestBin = join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CRLF = '\r\n';
const LF = '\n';

/** Runs one spec (optionally filtered to test names). --no-cache: a stale ts-jest cache can hide a mutant. */
function runTests(spec, tests) {
  // --outputFile: app logs on stdout can contain '{', so stdout is not a reliable JSON source.
  const outFile = join(work, 'jest-result.json');
  rmSync(outFile, { force: true });
  const args = [jestBin, '--no-cache', '--ci', '--runInBand', '--json', `--outputFile=${outFile}`, spec];
  if (tests?.length) args.push('-t', tests.map(escapeRe).join('|'));
  const r = spawnSync(process.execPath, args, { cwd: work, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let json = null;
  try {
    json = JSON.parse(readFileSync(outFile, 'utf8'));
  } catch {
    /* unparsable output: reported as a crash */
  }
  if (!json) return { ok: false, failed: -1, ran: 0, crash: (r.stderr || r.stdout).slice(-800) };
  return { ok: json.success, failed: json.numFailedTests, ran: json.numPassedTests + json.numFailedTests };
}

function compiles() {
  const r = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', 'tsconfig.json'], { cwd: work, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout + r.stderr).slice(-600) };
}

const results = [];
const baselines = new Map();
try {
  for (const m of entries) {
    const key = `${m.spec}::${(m.tests ?? []).join('|')}`;
    if (!baselines.has(key)) baselines.set(key, runTests(m.spec, m.tests));
    const base = baselines.get(key);
    if (!base.ok || base.ran === 0) {
      const why = base.ran === 0 ? 'no test matched (check `tests` names)' : 'clean baseline fails';
      results.push({ m, status: 'INVALID', why });
      continue;
    }

    const file = join(work, m.file);
    const original = readFileSync(file, 'utf8');
    // Registry text uses LF; checkouts may be CRLF (Windows autocrlf) or LF (CI).
    const eol = original.includes(CRLF) ? CRLF : LF;
    const find = m.find.split(LF).join(eol);
    const replace = m.replace.split(LF).join(eol);
    const count = original.split(find).length - 1;
    if (count !== 1) {
      results.push({ m, status: 'STALE', why: `find text occurs ${count}x (must be exactly 1): re-anchor this entry` });
      continue;
    }
    writeFileSync(file, original.replace(find, () => replace));
    try {
      const tsc = compiles();
      if (!tsc.ok) {
        results.push({ m, status: 'INVALID', why: `mutant does not compile:\n${tsc.out}` });
        continue;
      }
      const r = runTests(m.spec, m.tests);
      if (r.failed === -1) results.push({ m, status: 'INVALID', why: `jest crashed:\n${r.crash}` });
      else if (r.ran === 0) results.push({ m, status: 'INVALID', why: 'no test ran against the mutant' });
      else if (r.failed > 0) results.push({ m, status: 'KILLED', why: `${r.failed}/${r.ran} test(s) failed` });
      else results.push({ m, status: 'SURVIVED', why: `all ${r.ran} test(s) still pass: the guard for ${m.finding} is gone` });
    } finally {
      writeFileSync(file, original);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

for (const { m, status, why } of results) {
  console.log(`${status.padEnd(8)} ${m.id.padEnd(6)} ${m.finding.padEnd(11)} ${m.description}\n         ${why}`);
}
const bad = results.filter((r) => r.status !== 'KILLED');
console.log(`\n${results.length - bad.length}/${results.length} killed`);
process.exit(bad.length ? 1 : 0);

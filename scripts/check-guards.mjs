#!/usr/bin/env node
// Static guard: fails CI when a safety check has been switched off by hand or a test run
// has been narrowed. Catches leftover manual mutants (e.g. `cond && false`) and focused or
// skipped tests that would let the rest of the suite pass without running.
// Usage: node scripts/check-guards.mjs   (exit 1 on any hit)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = join(ROOT, 'src');

/** Patterns that must never appear in production code (non-spec .ts under src/). */
const PROD_RULES = [
  { re: /&&\s*false\b/, why: 'condition forced false (manual mutant?)' },
  { re: /\|\|\s*true\b/, why: 'condition forced true (manual mutant?)' },
  { re: /\bif\s*\(\s*(false|true|0|1)\s*\)/, why: 'constant if-condition' },
  { re: /\bwhile\s*\(\s*false\s*\)/, why: 'dead loop' },
  { re: /^\s*\/\/\s*(return|throw|await)\b.*;\s*$/, why: 'commented-out return/throw/await' },
];

/** Patterns that must never appear in test files. */
const SPEC_RULES = [
  { re: /\b(describe|it|test)\.only\s*\(/, why: 'focused test: the rest of the suite is skipped' },
  { re: /\bf(it|describe)\s*\(/, why: 'focused test (fit/fdescribe)' },
  { re: /\b(it|test)\.skip\s*\(/, why: 'skipped test' },
  { re: /\bx(it|describe|test)\s*\(/, why: 'skipped test (xit/xdescribe)' },
  { re: /\bdescribe\.skip\s*\(/, why: 'skipped suite (conditional describeIfDb is allowed)' },
];

/** Escape hatch for a deliberate, reviewed exception: put this on the same line. */
const ALLOW = 'guard-allow:';

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const hits = [];
for (const file of walk(SRC)) {
  const isSpec = file.endsWith('.spec.ts');
  const rules = isSpec ? SPEC_RULES : PROD_RULES;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (line.includes(ALLOW)) return;
    for (const { re, why } of rules) {
      if (re.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1}  ${why}\n    ${line.trim()}`);
    }
  });
}

if (hits.length) {
  console.error(`check-guards: ${hits.length} hit(s)\n`);
  console.error(hits.join('\n'));
  console.error(`\nIf a hit is deliberate, add "// ${ALLOW} <reason>" on that line and get it reviewed.`);
  process.exit(1);
}
console.log('check-guards: ok');

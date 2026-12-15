// Stryker mutation testing: an AUDIT tool for test strength, not a CI gate.
// It mutates a copy in .stryker-tmp/ (src/ is never touched) and reports which mutants the
// tests fail to catch. Run it on the code you changed before calling a fix done:
//   npx stryker run --mutate "src/trading/trading.service.ts:2150-2190"
//   npx stryker run --mutate "src/trading/quant.util.ts"          (~45 min on 6 cores)
// Read the score honestly: only KILLED counts as caught. A score made of Timeouts means the
// setup is broken, not that the tests are good (first untuned run: 90.95% with 0 killed).
// For fixed review findings, pin the exact bug shape in scripts/mutants/registry.json instead.
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'jest',
  jest: {
    // Inline config: ts-jest without type-checking per run (tsc runs in CI). Type-checking a
    // 5k-line spec for every mutant made runs exceed the timeout.
    config: {
      moduleFileExtensions: ['js', 'json', 'ts'],
      rootDir: 'src',
      testRegex: '.*\.spec\.ts$',
      transform: { '^.+\.(t|j)s$': ['ts-jest', { isolatedModules: true }] },
      testEnvironment: 'node',
    },
    enableFindRelatedTests: true,
  },
  coverageAnalysis: 'perTest',
  mutate: ['src/trading/quant.util.ts'],
  ignorePatterns: ['dist', 'research', 'public', 'reports', '.stryker-tmp'],
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  timeoutMS: 60000,
  concurrency: 6,
  thresholds: { high: 80, low: 60, break: null },
};

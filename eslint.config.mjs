// Safety-only lint: async mistakes that silently drop errors or reorder money operations.
// Kept deliberately small so it stays green and is never ignored.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'public/**', 'research/**', 'prisma/**', 'scripts/**', '*.js', '*.mjs'] },
  {
    files: ['src/**/*.ts'],
    extends: [tseslint.configs.base],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // An un-awaited promise loses its rejection: a failed SL placement or ledger write would go unnoticed.
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }],
      // Passing an async fn where a sync callback is expected (forEach, event handlers) drops errors and ordering.
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: true, attributes: false } }],
      '@typescript-eslint/await-thenable': 'error',
    },
  },
);

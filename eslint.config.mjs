// Shared flat ESLint config for the workspace (api + web).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/*.config.{js,cjs,mjs,ts}',
      '**/prisma/**',
      'design/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.node, ...globals.jest },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Browser SPA — React hooks correctness.
    files: ['packages/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    /**
     * API PRODUCTION CODE MAY NOT *VALUE*-IMPORT `@idlezero/contracts` — the same failure class, one package over.
     *
     * The api's build emits the sibling packages' sources into its OWN dist and the runtime image copies only
     * `packages/api`; `/app/node_modules/@idlezero/contracts` is a symlink to a `packages/contracts` that is not
     * there. A TYPE import is erased and harmless — which is why this held for months: ten `.spec.js` files in
     * the dist required it and none of them is ever loaded in production. The first production value import
     * (2026-09-24, the billing-period rule) passed every test, passed `verify.sh`, BUILT a clean image, and then
     * crash-looped on boot with MODULE_NOT_FOUND.
     *
     * Neither `verify.sh` nor the test suites can catch this — they run from the workspace, where the symlink
     * resolves. `docker compose build` cannot either: it compiles, it does not boot. A lint rule can, statically,
     * by making the form impossible. The repo's own pattern for a runtime cross-package import is a RELATIVE path
     * into the sibling's source (`secrets/vault-secrets.ts` → `../../../vault-boot/src/index`), which ships
     * self-contained.
     */
    files: ['packages/api/src/**/*.ts'],
    ignores: ['packages/api/src/**/*.spec.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@idlezero/contracts',
              allowTypeImports: true,
              message:
                "a VALUE import of @idlezero/contracts is not resolvable in the api's runtime image — import the file by relative path (e.g. '../../../contracts/src/billing-interval'), the way vault-secrets.ts imports vault-boot. `import type` is fine.",
            },
          ],
        },
      ],
    },
  },
  {
    /**
     * WEB TESTS MUST IMPORT THEIR VITEST GLOBALS — the gate for a failure that hid for two weeks.
     *
     * Three test files under `packages/web/src` used `describe`/`it`/`expect` without importing them. That
     * type-checks locally, where dev dependencies are installed, and FAILS inside the web image builder, whose
     * install resolves types differently. So `docker compose build web` was broken from 2026-07-28 to 2026-08-09 and
     * nothing said so: `verify.sh` was green every run, because it type-checks in the environment that works.
     *
     * `verify.sh` can never catch this — it would have to reproduce the image builder's install to see it. A lint
     * rule can, cheaply, by making the implicit form impossible in the first place. The blast radius of missing it
     * is not a red test: it is that NO UI CHANGE REACHES THE RUNNING APP, silently.
     *
     * Scoped to `packages/web` because that is where the image build breaks; the api's Jest globals are a different
     * toolchain with a different build.
     */
    files: ['packages/web/**/*.{test,spec}.{ts,tsx}'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...['describe', 'it', 'test', 'expect', 'vi', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach'].map(
          (name) => ({
            name,
            message: `import { ${name} } from 'vitest' — relying on the global type-checks locally and breaks the web image build`,
          }),
        ),
      ],
    },
  },
);

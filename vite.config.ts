import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { defineConfig } from 'vite-plus'

const generatedFiles = [
  '**/dist/**',
  '**/.next/**',
  '**/next-env.d.ts',
  '**/worker-configuration.d.ts',
  // Written by the code mode tests and fixture script, which must reproduce them byte for byte.
  'packages/logfire-ai-sdk-code-mode/fixtures/signatures/**',
]

// Browser fixtures type their virtual recorder module through a sibling
// ambient declaration that a check of only the staged files would not load.
function withFixtureDeclarations(files: readonly string[]): string[] {
  const declarations = files.map((file) => join(dirname(file), 'recorder.d.ts')).filter((file) => existsSync(file))
  return [...new Set([...files, ...declarations])]
}

const generatedAndExternalFiles = ['node_modules/**', '.pnpm-store/**', 'pnpm-lock.yaml', '*.tgz', '**/.turbo/**', ...generatedFiles]

export default defineConfig({
  fmt: {
    ignorePatterns: ['CHANGELOG.md', '.changeset/*.md', ...generatedAndExternalFiles],
    overrides: [
      {
        files: ['examples/cf-worker/**', 'examples/cf-producer-worker/**', 'examples/cf-tail-worker/**'],
        options: {
          printWidth: 140,
          semi: true,
          singleQuote: true,
          useTabs: true,
        },
      },
    ],
    printWidth: 140,
    semi: false,
    singleQuote: true,
    sortPackageJson: false,
    trailingComma: 'es5',
  },
  lint: {
    categories: {
      correctness: 'error',
      pedantic: 'error',
      perf: 'error',
      suspicious: 'error',
    },
    env: {
      browser: true,
      builtin: true,
      es2024: true,
      node: true,
    },
    ignorePatterns: [
      'coverage/**',
      '.changeset/**',
      // Imported BSD-licensed vendored source; keep lint out of the provenance-preserving copy.
      'packages/otel-cf-workers/src/vendor/**',
      // Scoped package lint runs from packages/otel-cf-workers, so this package-local
      // copy is required in addition to the monorepo-root path above.
      'src/vendor/**',
      // Existing upstream DO storage tests cover runtime behavior but rely on experimental
      // Cloudflare storage types that drift under type-aware lint.
      'packages/otel-cf-workers/test/instrumentation/do-storage.test.ts',
      // Scoped package lint runs from packages/otel-cf-workers, so this package-local
      // copy is required in addition to the monorepo-root path above.
      'test/instrumentation/do-storage.test.ts',
      // The previous root lint only covered packages. Keep examples/scripts as
      // follow-up work because several are Next, Wrangler, or Deno projects
      // with their own runtime-specific globals and generated files.
      'examples/**',
      'scripts/**',
      // Plain scripts that stand in for bundles after source map injection, served verbatim.
      'packages/logfire-browser/test-fixtures/debug-ids/public/**',
      ...generatedAndExternalFiles,
    ],
    options: {
      reportUnusedDisableDirectives: 'error',
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: [
          'packages/otel-cf-workers/src/context.ts',
          'packages/otel-cf-workers/src/wrap.ts',
          'packages/otel-cf-workers/src/instrumentation/analytics-engine.ts',
          'packages/otel-cf-workers/src/instrumentation/cache.ts',
          'packages/otel-cf-workers/src/instrumentation/d1.ts',
          'packages/otel-cf-workers/src/instrumentation/do-storage.ts',
          'packages/otel-cf-workers/src/instrumentation/kv.ts',
          'packages/otel-cf-workers/src/instrumentation/*.ts',
        ],
        rules: {
          'no-useless-assignment': 'off',
          'no-underscore-dangle': 'off',
          'prefer-rest-params': 'off',
          'typescript/ban-types': 'off',
          'typescript/explicit-module-boundary-types': 'off',
          'typescript/no-dynamic-delete': 'off',
          'typescript/no-explicit-any': 'off',
          'typescript/no-base-to-string': 'off',
          'typescript/no-confusing-void-expression': 'off',
          'typescript/no-this-alias': 'off',
          'typescript/no-unnecessary-condition': 'off',
          'typescript/no-unsafe-argument': 'off',
          'typescript/no-unsafe-assignment': 'off',
          'typescript/no-unsafe-call': 'off',
          'typescript/no-unsafe-function-type': 'off',
          'typescript/no-unsafe-member-access': 'off',
          'typescript/no-unsafe-return': 'off',
          'typescript/prefer-nullish-coalescing': 'off',
          'typescript/promise-function-async': 'off',
          'typescript/restrict-plus-operands': 'off',
          'typescript/restrict-template-expressions': 'off',
          'typescript/strict-boolean-expressions': 'off',
          'typescript/strict-void-return': 'off',
          'typescript/unbound-method': 'off',
        },
      },
      {
        // Test servers and fixture readers build a few small objects once; the spread is clearer than mutation.
        files: ['**/browser-tests/**', '**/test-fixtures/**'],
        rules: {
          'oxc/no-map-spread': 'off',
        },
      },
      {
        files: ['packages/otel-cf-workers/src/sdk.ts', 'packages/otel-cf-workers/src/span.ts', 'packages/otel-cf-workers/src/tracer.ts'],
        rules: {
          'no-underscore-dangle': 'off',
        },
      },
    ],
    plugins: ['typescript', 'import', 'node', 'vitest', 'oxc', 'promise'],
    rules: {
      // Project-specific options for category-enabled rules.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // `import/no-cycle` currently reports 15 cycles across package barrels,
      // eval serialization, and Node SDK config/bootstrap modules. Keep it as
      // an audited follow-up rather than enabling a permanently failing rule.
      'new-cap': ['error', { capIsNew: false, newIsCap: true, properties: true }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-redeclare': ['error', { builtinGlobals: false }],
      'no-unneeded-ternary': ['error', { defaultAssignment: false }],
      'no-use-before-define': ['error', { classes: false, functions: false, variables: false }],
      'prefer-const': ['error', { destructuring: 'all' }],
      'typescript/restrict-plus-operands': [
        'error',
        {
          allowAny: false,
          allowBoolean: false,
          allowNullish: false,
          allowNumberAndString: false,
          allowRegExp: false,
        },
      ],
      'typescript/restrict-template-expressions': [
        'error',
        {
          allowAny: false,
          allowBoolean: false,
          allowNever: false,
          allowNullish: false,
          allowNumber: false,
          allowRegExp: false,
        },
      ],
      'typescript/return-await': ['error', 'error-handling-correctness-only'],
      'use-isnan': ['error', { enforceForIndexOf: true, enforceForSwitchCase: true }],
      'valid-typeof': ['error', { requireStringLiterals: true }],

      // Selected high-signal rules from categories that remain too broad for
      // this package's public API style.
      curly: 'error',
      'default-case': 'error',
      'default-case-last': 'error',
      'default-param-last': 'error',
      'guard-for-in': 'error',
      'import/consistent-type-specifier-style': 'error',
      'import/first': 'error',
      'import/no-duplicates': 'error',
      'no-empty-function': 'error',
      'no-extra-label': 'error',
      'no-label-var': 'error',
      'no-labels': 'error',
      'no-lone-blocks': 'error',
      'no-multi-assign': 'error',
      'no-multi-str': 'error',
      'no-new-func': 'error',
      'no-return-assign': 'error',
      'no-script-url': 'error',
      'no-template-curly-in-string': 'error',
      'no-useless-computed-key': 'error',
      'no-void': 'error',
      'object-shorthand': 'error',
      'operator-assignment': 'error',
      'prefer-promise-reject-errors': 'error',
      'prefer-exponentiation-operator': 'error',
      'prefer-numeric-literals': 'error',
      'prefer-object-has-own': 'error',
      'prefer-object-spread': 'error',
      'prefer-rest-params': 'error',
      'prefer-spread': 'error',
      'typescript/array-type': 'error',
      'typescript/consistent-generic-constructors': 'error',
      'typescript/consistent-indexed-object-style': 'error',
      'typescript/consistent-type-assertions': 'error',
      'typescript/consistent-type-exports': 'error',
      'typescript/consistent-type-imports': 'error',
      'typescript/dot-notation': 'error',
      'typescript/explicit-module-boundary-types': 'error',
      'typescript/no-dynamic-delete': 'error',
      'typescript/no-empty-object-type': 'error',
      'typescript/no-explicit-any': 'error',
      'typescript/no-non-null-assertion': 'error',
      'typescript/no-require-imports': 'error',
      'typescript/prefer-function-type': 'error',
      'typescript/prefer-readonly': 'error',
      'typescript/prefer-return-this-type': 'error',
      'typescript/prefer-string-starts-ends-with': 'error',
      'typescript/promise-function-async': 'error',
      'typescript/unified-signatures': 'error',
      'no-useless-assignment': 'error',
      'typescript/no-unnecessary-condition': 'error',
      'typescript/prefer-optional-chain': 'error',

      // Policy exceptions and noisy rules that do not fit this package API.
      'import/max-dependencies': 'off',
      'jest/no-conditional-in-test': 'off',
      'max-classes-per-file': 'off',
      'max-depth': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'no-else-return': 'off',
      'no-inline-comments': 'off',
      'no-negated-condition': 'off',
      'no-shadow': 'off',
      'no-underscore-dangle': ['error', { allow: ['_resetRegistry', '_spanName'] }],
      'no-unsafe-optional-chaining': 'off',
      'no-warning-comments': 'off',
      'require-await': 'off',
      'typescript/no-deprecated': 'off',
      'typescript/no-unsafe-type-assertion': 'off',
      'typescript/prefer-readonly-parameter-types': 'off',
      'typescript/require-array-sort-compare': 'off',
      // Both flag ordinary `.then()` chains that adapt callback APIs, which this code does on purpose.
      'promise/always-return': 'off',
      'promise/no-promise-in-callback': 'off',
      'vitest/no-conditional-in-test': 'off',
    },
  },
  run: {
    cache: {
      scripts: false,
      tasks: true,
    },
  },
  staged: {
    '*.{js,ts,tsx,mjs,mts,json,md,yaml,yml}': (files) =>
      `vp check --fix ${withFixtureDeclarations(files)
        .map((file) => JSON.stringify(file))
        .join(' ')}`,
  },
})

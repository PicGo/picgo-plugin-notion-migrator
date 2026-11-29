import path from 'node:path'
import { fileURLToPath } from 'node:url'

import stylistic from '@stylistic/eslint-plugin'
import { defineConfig } from 'eslint/config'
import love from 'eslint-config-love'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig([
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    ...love,
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      ...love.languageOptions,
      parserOptions: {
        ...love.languageOptions?.parserOptions,
        tsconfigRootDir: __dirname,
      },
    },
    plugins: {
      ...love.plugins,
      '@stylistic': stylistic,
    },
    rules: {
      ...love.rules,
      'no-console': 'off',
      semi: 'off',
      '@stylistic/indent': ['error', 2],
      '@stylistic/semi': ['error', 'never'],
      'no-unexpected-multiline': 'error',

      '@typescript-eslint/strict-boolean-expressions': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/require-await': 'off',
      'no-prototype-builtins': 'off',
      'no-throw-literal': 'error',
      'no-unused-expressions': 'error',
      'no-redeclare': 'error',
      curly: 'error',
      eqeqeq: 'error',

      // Same relaxations as other PicGo plugins (see picgo-plugin-pic-migrater).
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-type-assertion': 'off',
      '@typescript-eslint/no-unnecessary-condition': 'off',
      '@typescript-eslint/no-magic-numbers': 'off',
      '@typescript-eslint/consistent-indexed-object-style': 'off',
      '@typescript-eslint/init-declarations': 'off',
      '@typescript-eslint/prefer-destructuring': 'off',
      '@typescript-eslint/class-methods-use-this': 'off',
      '@typescript-eslint/prefer-regexp-exec': 'off',
      'eslint-comments/require-description': 'off',
      'no-await-in-loop': 'off',
      'no-param-reassign': 'off',
      'prefer-destructuring': 'off',
      'no-negated-condition': 'off',
      'arrow-body-style': 'off',
      'promise/avoid-new': 'off',

      // Sequential, rate-limited API work reads better with counters and plain regexes.
      'no-plusplus': 'off',
      complexity: 'off',
      'max-lines': 'off',
      'max-depth': 'off',
      'max-nested-callbacks': 'off',
      'prefer-named-capture-group': 'off',
      'require-unicode-regexp': 'off',
      // Flags sequential awaits that share a variable; false positives for our single-runner state.
      'require-atomic-updates': 'off',
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-empty-function': 'off',
    },
  },
])

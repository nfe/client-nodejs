import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import globals from 'globals';

export default defineConfig([
  globalIgnores([
    'dist/',
    '**/*.js',
    '**/*.cjs',
    '**/*.mjs',
    'src/generated/', // Don't lint auto-generated code
  ]),
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      // TypeScript specific rules
      // The base rule flags parameter names in type signatures and constructor
      // parameter properties; the typescript-eslint version replaces it.
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',

      // General rules
      'no-console': 'off', // Allow console for SDK
      'prefer-const': 'error',
      'no-var': 'error',
    },
  },
]);

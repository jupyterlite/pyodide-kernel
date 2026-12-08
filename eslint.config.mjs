import js from '@eslint/js';
import jupyterPlugin from '@jupyter/eslint-plugin';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettierRecommended from 'eslint-plugin-prettier/recommended';

export default defineConfig([
  globalIgnores([
    '**/__tests__/',
    '**/_output/',
    '**/_pypi.ts',
    '**/*.d.ts',
    '**/lib/',
    '**/build/',
    '**/coverage',
    '**/dist/',
    '**/docs/',
    '**/node_modules/',
    'jupyterlite_pyodide_kernel/',
    // Lint TypeScript only: build outputs contain large JavaScript bundles.
    '**/*.{js,cjs,mjs}',
  ]),
  jupyterPlugin.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    extends: [
      js.configs.recommended,
      tsPlugin.configs['flat/recommended'],
      prettierRecommended,
    ],
    languageOptions: {
      parserOptions: {
        project: 'tsconfigbase.json',
        tsconfigRootDir: import.meta.dirname,
        sourceType: 'module',
      },
    },
    rules: {
      // The base URL locates static assets and service worker endpoints of the
      // page, which do not follow the server settings.
      'jupyter/no-pageconfig-base-url': 'off',
      '@typescript-eslint/naming-convention': [
        'error',
        {
          selector: 'interface',
          format: ['PascalCase'],
          custom: {
            regex: '^I[A-Z]',
            match: true,
          },
        },
      ],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          args: 'none',
          caughtErrors: 'none',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-namespace': 'off',
      '@typescript-eslint/no-use-before-define': 'off',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'separate-type-imports',
        },
      ],
      quotes: [
        'error',
        'single',
        {
          avoidEscape: true,
          allowTemplateLiterals: false,
        },
      ],
      curly: ['error', 'all'],
      eqeqeq: 'error',
      'prefer-arrow-callback': 'error',
    },
  },
  {
    // This schema validates the piplite index. It is not a settings schema.
    files: ['packages/pyodide-kernel/schema/piplite.v0.schema.json'],
    rules: {
      'jupyter/no-schema-enum': 'off',
    },
  },
]);

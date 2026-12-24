// ESLint looks for mistakes; formatting is left alone and types are tsc's job
// (npm run typecheck). The set is eslint:recommended plus a few rules that
// each caught, or would have caught, a real problem in this codebase.

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  // licensing/ is a separate TypeScript package with its own checks.
  { ignores: ['licensing/**', 'node_modules/**', 'pr-qa-artifacts/**'] },

  js.configs.recommended,

  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: globals.node,
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    rules: {
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'all' }],
      'no-shadow': 'error',
      'no-throw-literal': 'error',
      'prefer-promise-reject-errors': 'error',
      'no-promise-executor-return': 'error',
      'no-return-assign': 'error',
      'no-template-curly-in-string': 'off', // journeys use literal "${NAME}" placeholders
      'no-constant-condition': ['error', { checkLoops: false }],
      // A new Error that replaces a caught one must keep it as `cause`.
      'preserve-caught-error': 'error',
    },
  },

  {
    // The MCP server speaks JSON-RPC on stdout, so a stray console.log in the
    // engine corrupts the protocol. Anything for a human goes to stderr.
    files: ['src/**/*.js', 'bin/**/*.js'],
    rules: {
      'no-console': ['error', { allow: ['error', 'warn'] }],
    },
  },
];

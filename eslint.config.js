import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['e2e/.data/', 'test-results/', 'playwright-report/', 'web/vendor/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module' },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'prefer-const': 'error',
    },
  },
  { files: ['web/**/*.js'], languageOptions: { globals: globals.browser } },
  { files: ['web/js/*-worklet.js'], languageOptions: { globals: globals.audioWorklet } },
  { files: ['web/**/*.test.js', 'e2e/**/*.{js,mjs}', '*.config.js'], languageOptions: { globals: globals.node } },
  // Browser tests also hold code that runs inside the page.
  { files: ['e2e/**/*.{js,mjs}'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
]

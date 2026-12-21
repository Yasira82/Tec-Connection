import { defineConfig } from 'vitest/config';
import path             from 'path';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    include:     ['src/**/*.{test,spec}.{ts,tsx}'],
    exclude:     ['node_modules', 'e2e', '.next'],
    // Coverage gate (Template v2) — opt-in: `npm run test:coverage`.
    // Requires devDep `@vitest/coverage-v8`. Raise thresholds as the new app
    // gains tests; 60% is the platform floor (C-41 Phase-0 gate).
    coverage: {
      provider:  'v8',
      reporter:  ['text', 'json-summary'],
      // Below the platform floor ON PURPOSE, and only as a ratchet (owner decision,
      // 21 Dec 2026): coverage was never measured here before the template sync
      // (no coverage-v8 on main), and the first run was 50.07 / 40.96 / 40.46 /
      // 56.05 (stmts / branches / funcs / lines), mostly the chat UI (Messages.tsx,
      // useMessages.ts, the stories screens). The gate is set at that baseline so a
      // drop fails, and each later tests PR raises it, back up to 60/50/60/60.
      thresholds: { lines: 56, functions: 40, statements: 50, branches: 40 },
      exclude:   ['**/*.test.*', '**/*.spec.*', 'src/lib/i18n/**', 'e2e/**'],
    },
  },
  // Compile JSX the way Next does — the AUTOMATIC runtime, which needs no
  // `import React`. esbuild's default is the classic runtime, so a component
  // rendered in a test threw "React is not defined" while the identical file
  // worked in the app. Matching production here is better than adding an import
  // to every component to satisfy the test runner.
  esbuild: { jsx: 'automatic' },

  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      // See test/server-only-stub.ts — the guard stays in the source; only the
      // resolution is stubbed, because Vitest has no bundler to enforce it.
      'server-only': path.resolve(__dirname, 'test/server-only-stub.ts'),
    },
  },
});

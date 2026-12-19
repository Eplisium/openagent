import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.{js,jsx}'],
    exclude: ['node_modules', 'dist', 'coverage', 'tests/ui/**'],
    // Sandbox OPENAGENT_HOME so tests never touch the real ~/.openagent
    // (saved MCP servers, OAuth tokens, settings, trusted folders).
    setupFiles: ['./tests/helpers/isolate-home.js'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});

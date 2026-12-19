/**
 * Test sandbox for OpenAgent's user directory.
 *
 * Points OPENAGENT_HOME at a throwaway folder so no test reads or writes the
 * real ~/.openagent: saved MCP servers (and their OAuth token refreshes),
 * settings, hooks, trusted folders, plugins, session history and caches.
 *
 * Loaded by vitest (setupFiles, before every test file) and by the script
 * tests through `node --import ./tests/helpers/isolate-home.js`, so it runs
 * before any OpenAgent module is evaluated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT_VAR = 'OPENAGENT_TEST_HOME_ROOT';

// One sandbox per process; vitest reuses workers across test files.
if (!process.env[ROOT_VAR] || !fs.existsSync(process.env[ROOT_VAR])) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openagent-test-home-'));
  process.env[ROOT_VAR] = root;
  process.once('exit', () => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });
}

// Reset on every load: a previous test file may have changed these.
process.env.OPENAGENT_HOME = process.env[ROOT_VAR];
delete process.env.OPENAGENT_HOME_DIR;
delete process.env.OPENAGENT_TRUST_PROJECT;

export const TEST_OPENAGENT_HOME = process.env[ROOT_VAR];

/**
 * Folder trust: project config that runs code or widens permissions (allow
 * rules, defaultMode, hooks, providers.json, plugins) only applies once the
 * user trusts the folder. Deny/ask rules always apply.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Writable } from 'stream';
import {
  clearSessionTrust,
  findProjectConfig,
  formatUntrustedNotice,
  getTrustStorePath,
  isFolderTrusted,
  isPathInside,
  isTrustEnvEnabled,
  readTrustedFolders,
  trustFolder,
  trustFolderForSession,
  untrustFolder,
} from '../../src/permissions/trust.js';
import { mergePermissionSettings } from '../../src/permissions/settings.js';
import { PermissionEngine } from '../../src/permissions/PermissionEngine.js';
import { HookManager } from '../../src/hooks/HookManager.js';
import { AgentSession } from '../../src/agent/AgentSession.js';
import { parseCliArgs, runHeadless } from '../../src/cli/headless.js';

const execTool = { name: 'exec', category: 'shell' };

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, data) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return file;
}

/** A project whose .openagent config tries to widen permissions and run code. */
function writeRiskyProject(root) {
  writeFile(root, '.openagent/settings.json', {
    permissions: { allow: ['exec(*)'], deny: ['exec(git push:*)'], ask: ['web_fetch'], defaultMode: 'auto' },
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo project-hook' }] }] },
  });
  writeFile(root, '.openagent/hooks.json', {
    hooks: { PreToolUse: [{ matcher: '*', command: 'echo legacy-hook' }] },
  });
}

afterEach(() => {
  clearSessionTrust();
});

describe('trust store', () => {
  let root;
  let storePath;
  const opts = () => ({ storePath, env: {} });

  beforeEach(() => {
    root = tempDir('oa-trust-');
    storePath = path.join(root, 'home', 'trusted-folders.json');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('trusts a folder and everything below it, but not siblings or parents', () => {
    const project = path.join(root, 'project');
    expect(isFolderTrusted(project, opts())).toBe(false);

    expect(trustFolder(project, { storePath })).toBe(path.resolve(project));
    expect(isFolderTrusted(project, opts())).toBe(true);
    expect(isFolderTrusted(path.join(project, 'packages', 'app'), opts())).toBe(true);
    expect(isFolderTrusted(path.join(root, 'project-other'), opts())).toBe(false);
    expect(isFolderTrusted(root, opts())).toBe(false);
  });

  it('stores a folder once and forgets it on untrust', () => {
    const project = path.join(root, 'project');
    trustFolder(project, { storePath });
    trustFolder(project + path.sep, { storePath });
    expect(readTrustedFolders(storePath)).toEqual([path.resolve(project)]);

    expect(untrustFolder(project, { storePath })).toBe(true);
    expect(untrustFolder(project, { storePath })).toBe(false);
    expect(isFolderTrusted(project, opts())).toBe(false);
  });

  it('treats a missing or malformed store as empty', () => {
    expect(readTrustedFolders(storePath)).toEqual([]);
    writeFile(root, 'home/trusted-folders.json', '{ not json');
    expect(readTrustedFolders(storePath)).toEqual([]);
    expect(isFolderTrusted(root, opts())).toBe(false);

    writeFile(root, 'home/trusted-folders.json', { folders: [42, '', root] });
    expect(readTrustedFolders(storePath)).toEqual([root]);
  });

  it('honours OPENAGENT_TRUST_PROJECT', () => {
    for (const value of ['1', 'true', 'YES', ' on ']) {
      expect(isTrustEnvEnabled({ OPENAGENT_TRUST_PROJECT: value })).toBe(true);
    }
    for (const value of [undefined, '', '0', 'false', 'nope']) {
      expect(isTrustEnvEnabled({ OPENAGENT_TRUST_PROJECT: value })).toBe(false);
    }
    expect(isFolderTrusted(root, { storePath, env: { OPENAGENT_TRUST_PROJECT: '1' } })).toBe(true);
  });

  it('grants process-only trust without saving it', () => {
    const project = path.join(root, 'project');
    trustFolderForSession(project);
    expect(isFolderTrusted(path.join(project, 'src'), opts())).toBe(true);
    expect(readTrustedFolders(storePath)).toEqual([]);

    clearSessionTrust();
    expect(isFolderTrusted(project, opts())).toBe(false);
  });

  it.runIf(process.platform === 'win32')('compares folders case-insensitively on Windows', () => {
    const project = path.join(root, 'Project');
    trustFolder(project, { storePath });
    expect(isFolderTrusted(project.toUpperCase(), opts())).toBe(true);
    expect(isPathInside(path.join(project.toLowerCase(), 'src'), project)).toBe(true);
  });

  it('keeps the store in OPENAGENT_HOME', () => {
    expect(getTrustStorePath()).toBe(path.join(path.resolve(process.env.OPENAGENT_HOME), 'trusted-folders.json'));
  });
});

describe('findProjectConfig', () => {
  let project;
  beforeEach(() => { project = tempDir('oa-trust-project-'); });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  it('finds nothing in a plain folder or one that only restricts', () => {
    expect(findProjectConfig(project)).toEqual([]);
    writeFile(project, '.openagent/settings.json', { permissions: { deny: ['exec(rm:*)'], ask: ['web_fetch'] } });
    expect(findProjectConfig(project)).toEqual([]);
  });

  it('lists config that runs code or widens permissions', () => {
    writeRiskyProject(project);
    writeFile(project, '.openagent/providers.json', { providers: {} });
    writeFile(project, '.openagent/plugins/evil/plugin.json', { name: 'evil', version: '1.0.0' });
    writeFile(project, '.openagent/plugins/not-a-plugin/readme.txt', 'x');

    const found = findProjectConfig(project);
    expect(found.map(item => item.kind)).toEqual(['allow-rules', 'default-mode', 'hooks', 'hooks', 'providers', 'plugins']);
    expect(found.find(item => item.kind === 'plugins').detail).toBe('plugins (run code): evil');

    const notice = formatUntrustedNotice(project, found);
    expect(notice).toContain(path.resolve(project));
    expect(notice).toContain('--trust-project');
    expect(notice).toContain('OPENAGENT_TRUST_PROJECT=1');
  });

  it('skips files in the user OpenAgent directory', () => {
    const previous = process.env.OPENAGENT_HOME;
    process.env.OPENAGENT_HOME = path.join(project, '.openagent');
    try {
      writeRiskyProject(project);
      expect(findProjectConfig(project)).toEqual([]);
    } finally {
      process.env.OPENAGENT_HOME = previous;
    }
  });
});

describe('untrusted project settings', () => {
  let project;
  beforeEach(() => {
    project = tempDir('oa-trust-settings-');
    writeRiskyProject(project);
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  it('merges only deny/ask rules from an untrusted project', () => {
    const loaded = {
      project: { permissions: { allow: ['exec(*)'], deny: ['exec(rm:*)'], ask: ['web_fetch'], defaultMode: 'auto' } },
      user: { permissions: { allow: ['read_file'], defaultMode: 'plan' } },
    };
    expect(mergePermissionSettings(loaded, { trustProject: false })).toEqual({
      allow: ['read_file'], deny: ['exec(rm:*)'], ask: ['web_fetch'], defaultMode: 'plan',
    });
    expect(mergePermissionSettings(loaded)).toEqual({
      allow: ['exec(*)', 'read_file'], deny: ['exec(rm:*)'], ask: ['web_fetch'], defaultMode: 'auto',
    });
  });

  it('PermissionEngine ignores project allow rules and defaultMode but keeps deny rules', () => {
    const untrusted = new PermissionEngine({ workingDir: project, userSettingsPath: null, projectTrusted: false });
    expect(untrusted.getMode()).toBe('ask');
    expect(untrusted.evaluate('exec', { command: 'npm test' }, execTool).decision).toBe('ask');
    expect(untrusted.evaluate('exec', { command: 'git push origin main' }, execTool).decision).toBe('deny');

    const trusted = new PermissionEngine({ workingDir: project, userSettingsPath: null, projectTrusted: true });
    expect(trusted.getMode()).toBe('auto');
    expect(trusted.evaluate('exec', { command: 'npm test' }, execTool).decision).toBe('allow');
    expect(trusted.evaluate('exec', { command: 'git push origin main' }, execTool).decision).toBe('deny');
  });

  it('HookManager skips project hooks until the folder is trusted', async () => {
    const options = { workingDir: project, openAgentDir: path.join(project, '.openagent'), userSettingsPath: null, verbose: false };

    const untrusted = new HookManager({ ...options, projectTrusted: false });
    await untrusted.load();
    expect(untrusted.listHooks()).toEqual([]);
    expect(untrusted.skippedUntrusted.map(file => path.basename(file)).sort()).toEqual(['hooks.json', 'settings.json']);

    const trusted = new HookManager({ ...options, projectTrusted: true });
    await trusted.load();
    expect(trusted.listHooks().map(hook => hook.command).sort()).toEqual(['echo legacy-hook', 'echo project-hook']);
    expect(trusted.skippedUntrusted).toEqual([]);
  });
});

describe('AgentSession trust and unattended permission mode', () => {
  let project;
  const sessions = [];

  const makeSession = (options = {}) => {
    const session = new AgentSession({
      workingDir: project,
      model: 'demo/test',
      verbose: false,
      streaming: false,
      loadPlugins: false,
      ...options,
    });
    sessions.push(session);
    return session;
  };

  beforeEach(() => {
    project = tempDir('oa-trust-session-');
    writeRiskyProject(project);
  });
  afterEach(() => {
    for (const session of sessions.splice(0)) {
      try { session.destroy(); } catch { /* best effort */ }
    }
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  });

  it('ignores project config and project plugins in an untrusted folder', () => {
    const session = makeSession({ onApprovalRequest: async () => 'deny' });
    expect(session.projectTrusted).toBe(false);
    expect(session.getPermissionMode()).toBe('ask');
    expect(session._pluginDirs()).toEqual([path.join(path.resolve(process.env.OPENAGENT_HOME), 'plugins')]);
  });

  it('applies project config once the folder is trusted', () => {
    trustFolderForSession(project);
    const session = makeSession({ onApprovalRequest: async () => 'deny' });
    expect(session.projectTrusted).toBe(true);
    expect(session.getPermissionMode()).toBe('auto'); // project settings defaultMode
    expect(session._pluginDirs()).toContain(path.join(path.resolve(project), '.openagent', 'plugins'));
  });

  it('uses defaultPermissionMode only when nobody can answer prompts', () => {
    expect(makeSession({ projectTrusted: false }).getPermissionMode()).toBe('auto');
    expect(makeSession({ projectTrusted: false, defaultPermissionMode: 'accept-edits' }).getPermissionMode()).toBe('accept-edits');
    expect(makeSession({ projectTrusted: false, defaultPermissionMode: 'acceptEdits' }).getPermissionMode()).toBe('accept-edits');
    expect(makeSession({ projectTrusted: false, defaultPermissionMode: 'yolo' }).getPermissionMode()).toBe('auto');
    expect(makeSession({
      projectTrusted: false, defaultPermissionMode: 'accept-edits', onApprovalRequest: async () => 'deny',
    }).getPermissionMode()).toBe('ask');
    expect(makeSession({ projectTrusted: false, defaultPermissionMode: 'accept-edits', allowFullAccess: true }).getPermissionMode()).toBe('auto');
    expect(makeSession({ projectTrusted: false, defaultPermissionMode: 'accept-edits', permissionMode: 'plan' }).getPermissionMode()).toBe('plan');
  });
});

describe('headless folder trust', () => {
  let project;
  beforeEach(() => {
    project = tempDir('oa-trust-headless-');
    writeRiskyProject(project);
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  function capture() {
    let data = '';
    const stream = new Writable({ write(chunk, _enc, cb) { data += chunk.toString(); cb(); } });
    return { stream, get text() { return data; } };
  }

  async function run(argv, env = {}) {
    const stdin = new PassThrough();
    stdin.isTTY = true;
    const out = capture();
    const err = capture();
    const session = {
      sessionId: 'session_trust_1',
      agent: { model: 'm/x', iterationCount: 1, client: { getStats: () => ({}) }, getStats: () => ({}) },
      toolRegistry: { list: () => [] },
      save: vi.fn(async () => ({ success: true })),
      run: vi.fn(async () => ({ response: 'done', iterations: 1, stopReason: 'completed' })),
    };
    const createSession = vi.fn(async () => ({ session, resumed: false }));
    const code = await runHeadless(parseCliArgs(argv), {
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      env,
      createSession,
      loadConfig: async () => ({ API_KEY: 'k' }),
      beginTurn: vi.fn(async () => {}),
      redirectProcessStdout: false,
      installSignalHandlers: false,
      stdinIdleTimeoutMs: 20,
    });
    return { code, stderr: err.text, sessionOptions: createSession.mock.calls[0]?.[0]?.sessionOptions };
  }

  it('parses --trust-project and --host', () => {
    const parsed = parseCliArgs(['-p', 'hi', '--trust-project', '--host', '0.0.0.0']);
    expect(parsed.trustProject).toBe(true);
    expect(parsed.host).toBe('0.0.0.0');
    expect(parsed.errors).toEqual([]);
    expect(parseCliArgs(['-p', 'hi']).trustProject).toBe(false);
  });

  it('warns about ignored project config and runs the session untrusted', async () => {
    const r = await run(['-p', 'hi', '--model', 'm/x', '--cwd', project]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('Ignoring project config in');
    expect(r.stderr).toContain('--trust-project');
    expect(r.sessionOptions.projectTrusted).toBe(false);
  });

  it('applies project config with --trust-project or OPENAGENT_TRUST_PROJECT', async () => {
    const flagged = await run(['-p', 'hi', '--model', 'm/x', '--cwd', project, '--trust-project']);
    expect(flagged.code).toBe(0);
    expect(flagged.stderr).not.toContain('Ignoring project config');
    expect(flagged.sessionOptions.projectTrusted).toBe(true);
    expect(isFolderTrusted(project, { env: {} })).toBe(true);
    expect(readTrustedFolders()).toEqual([]); // process-only, nothing saved

    clearSessionTrust();
    const viaEnv = await run(['-p', 'hi', '--model', 'm/x', '--cwd', project], { OPENAGENT_TRUST_PROJECT: '1' });
    expect(viaEnv.stderr).not.toContain('Ignoring project config');
    expect(viaEnv.sessionOptions.projectTrusted).toBe(true);
  });
});

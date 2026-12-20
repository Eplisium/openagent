/**
 * Browser and checkpoint tools: registered by AgentSession, deferred behind
 * tool_search, classified correctly, and functional without Playwright.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { AgentSession } from '../../src/agent/AgentSession.js';
import { createBrowserTools } from '../../src/tools/browserTools.js';
import { createCheckpointTools } from '../../src/tools/checkpointTools.js';
import { ToolRegistry } from '../../src/tools/ToolRegistry.js';
import { classifyTool } from '../../src/permissions/classify.js';

const sessions = [];

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSession(workingDir) {
  const session = new AgentSession({
    workingDir,
    model: 'demo/test',
    verbose: false,
    streaming: false,
    loadPlugins: false,
  });
  sessions.push(session);
  return session;
}

afterEach(() => {
  while (sessions.length) {
    try { sessions.pop().cleanup(); } catch { /* best-effort */ }
  }
});

describe('browserTools', () => {
  it('defines 11 browser_* tools that all expose execute()', () => {
    const tools = createBrowserTools();
    expect(tools).toHaveLength(11);
    for (const tool of tools) {
      expect(tool.name.startsWith('browser_')).toBe(true);
      expect(typeof tool.execute).toBe('function');
      expect(tool.category).toBe('browser');
    }
  });

  it('degrades with a helpful error when Playwright is not installed', async () => {
    const tools = createBrowserTools();
    const launch = tools.find(t => t.name === 'browser_launch');
    const result = await launch.execute({ url: 'https://example.com' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Playwright/);
  });

  it('is classified as execute (network-capable) and is not core', () => {
    const registry = new ToolRegistry();
    registry.registerAll(createBrowserTools());
    expect(registry.getPermissionClass('browser_launch', {})).toBe('execute');
    expect(registry.isCoreTool('browser_launch')).toBe(false);
  });
});

describe('checkpointTools', () => {
  let repo;

  beforeEach(() => {
    repo = tempDir('oa-checkpoint-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  });

  it('defines 7 checkpoint_* tools that register with ToolRegistry', () => {
    const registry = new ToolRegistry();
    const tools = createCheckpointTools({ workingDir: repo });
    expect(tools).toHaveLength(7);
    expect(() => registry.registerAll(tools)).not.toThrow();
    for (const tool of tools) {
      expect(tool.name.startsWith('checkpoint_')).toBe(true);
      expect(tool.category).toBe('checkpoint');
    }
  });

  it('classifies restore/delete as destructive and list/status/diff/is_git as read', () => {
    expect(classifyTool('checkpoint_restore', { category: 'checkpoint' })).toBe('destructive');
    expect(classifyTool('checkpoint_delete', { category: 'checkpoint' })).toBe('destructive');
    for (const name of ['checkpoint_list', 'checkpoint_status', 'checkpoint_diff', 'checkpoint_is_git']) {
      expect(classifyTool(name, { category: 'checkpoint' })).toBe('read');
    }
    expect(classifyTool('checkpoint_save', { category: 'checkpoint' })).toBe('write');
  });

  it('saves, lists, diffs and restores a checkpoint in a real git repo', async () => {
    const registry = new ToolRegistry();
    registry.registerAll(createCheckpointTools({ workingDir: repo }));

    expect((await registry.execute('checkpoint_is_git', {})).isGitRepo).toBe(true);

    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    const saved = await registry.execute('checkpoint_save', { name: 'before-change' });
    expect(saved.success).toBe(true);
    const id = saved.checkpoint.id;

    const listed = await registry.execute('checkpoint_list', {});
    expect(listed.success).toBe(true);
    expect(listed.checkpoints.map(c => c.id)).toContain(id);

    fs.writeFileSync(path.join(repo, 'a.txt'), 'three\n');
    const diff = await registry.execute('checkpoint_diff', { id });
    expect(diff.success).toBe(true);

    const restored = await registry.execute('checkpoint_restore', { id });
    expect(restored.success).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('two\n');

    const deleted = await registry.execute('checkpoint_delete', { id });
    expect(deleted.success).toBe(true);
  });
});

describe('AgentSession wiring', () => {
  it('registers browser and checkpoint tools as deferred (non-core) tools', () => {
    const dir = tempDir('oa-wired-');
    const session = makeSession(dir);
    const registry = session.toolRegistry;

    expect(registry.get('browser_launch')).toBeTruthy();
    expect(registry.get('checkpoint_save')).toBeTruthy();
    expect(registry.isCoreTool('browser_launch')).toBe(false);
    expect(registry.isCoreTool('checkpoint_save')).toBe(false);

    const deferredNames = registry.getDeferredTools().map(t => t.name);
    expect(deferredNames).toContain('browser_launch');
    expect(deferredNames).toContain('checkpoint_save');

    // The tool_search catalog (installed when session definitions are built)
    // should list both categories.
    const search = registry.getSessionToolDefinitions().find(d => d.name === 'tool_search');
    expect(search).toBeTruthy();
    expect(search.description).toContain('browser:');
    expect(search.description).toContain('checkpoint:');
  });
});

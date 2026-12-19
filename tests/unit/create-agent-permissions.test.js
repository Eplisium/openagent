/**
 * Integration tests: programmatic entry points attach a PermissionEngine.
 *
 * createAgent() (src/index.js) and createDefaultRegistry() (src/tools/index.js)
 * used to build a ToolRegistry with only coarse boolean permissions and no
 * PermissionEngine, so guard-rules hard denies never ran for programmatic
 * users. These tests assert the engine is attached and hard denies fire.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgent } from '../../src/index.js';
import { createDefaultRegistry } from '../../src/tools/index.js';
import { PermissionEngine } from '../../src/permissions/PermissionEngine.js';
import { ToolErrorType } from '../../src/errors.js';

// Built at runtime so nothing mistakes these strings for commands to execute.
const RM_RF_ROOT = ['rm', '-rf', '/'].join(' ');
const WIN_SYSTEM_PATH = 'C:\\Windows\\System32\\oa-test-should-never-exist.txt';

let tmpDir;
let agent;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openagent-create-agent-'));
});

afterEach(() => {
  // createAgent() builds a real OpenRouterClient (with a cache-cleanup timer).
  agent?.client?.destroy?.();
  agent = null;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

describe('createAgent() permission engine', () => {
  it('attaches a PermissionEngine to the returned agent tool registry', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir });
    expect(agent.tools.permissionEngine).toBeInstanceOf(PermissionEngine);
    expect(agent.tools.permissionEngine.workingDir).toBe(tmpDir);
  });

  it('defaults to accept-edits mode without full access', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir });
    expect(agent.tools.permissionEngine.getMode()).toBe('accept-edits');
  });

  it('uses auto mode when allowFullAccess is set', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir, allowFullAccess: true });
    expect(agent.tools.permissionEngine.getMode()).toBe('auto');
  });

  it('honours an explicit permissionMode option', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir, permissionMode: 'plan' });
    expect(agent.tools.permissionEngine.getMode()).toBe('plan');
  });

  it('refuses a hard-denied exec command with PERMISSION_DENIED', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir });
    const result = await agent.tools.execute('exec', { command: RM_RF_ROOT });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.rule).toBe('guard-rules');
    expect(result.permission?.decision).toBe('deny');
  });

  it('refuses a hard-denied exec command even with allowFullAccess (auto mode)', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir, allowFullAccess: true });
    const result = await agent.tools.execute('exec', { command: RM_RF_ROOT });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.rule).toBe('guard-rules');
  });

  it('refuses a write to a protected system path with PERMISSION_DENIED', async () => {
    agent = await createAgent({ model: 'test/model', workingDir: tmpDir });
    const result = await agent.tools.execute('write_file', { path: WIN_SYSTEM_PATH, content: 'x' });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.rule).toBe('guard-rules');
    expect(fs.existsSync(WIN_SYSTEM_PATH)).toBe(false);
  });

  it('respects allowedTools / disallowedTools rules', async () => {
    agent = await createAgent({
      model: 'test/model',
      workingDir: tmpDir,
      permissionMode: 'auto',
      disallowedTools: ['write_file'],
    });
    const result = await agent.tools.execute('write_file', { path: path.join(tmpDir, 'blocked.txt'), content: 'x' });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.decision).toBe('deny');
    expect(fs.existsSync(path.join(tmpDir, 'blocked.txt'))).toBe(false);
  });

  it('passes an onApprovalRequest handler through to the engine', async () => {
    const asked = [];
    agent = await createAgent({
      model: 'test/model',
      workingDir: tmpDir,
      permissionMode: 'ask',
      onApprovalRequest: async (req) => { asked.push(req.toolName); return 'allow'; },
    });
    expect(agent.tools.permissionEngine.onApprovalRequest).toBeTypeOf('function');
    const result = await agent.tools.execute('exec', { command: 'echo hello' });
    expect(asked).toContain('exec');
    expect(result.success).toBe(true);
  });
});

describe('createDefaultRegistry() permission engine', () => {
  it('attaches a PermissionEngine by default', () => {
    const registry = createDefaultRegistry({ workingDir: tmpDir });
    expect(registry.permissionEngine).toBeInstanceOf(PermissionEngine);
    expect(registry.permissionEngine.getMode()).toBe('accept-edits');
  });

  it('uses auto mode when allowFullAccess is set', () => {
    const registry = createDefaultRegistry({ workingDir: tmpDir, allowFullAccess: true });
    expect(registry.permissionEngine.getMode()).toBe('auto');
  });

  it('refuses a hard-denied exec command with PERMISSION_DENIED', async () => {
    const registry = createDefaultRegistry({ workingDir: tmpDir });
    const result = await registry.execute('exec', { command: RM_RF_ROOT });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.rule).toBe('guard-rules');
  });

  it('denies nested system-path edits (multi_edit) through the guard rule', async () => {
    const registry = createDefaultRegistry({ workingDir: tmpDir });
    const result = await registry.execute('multi_edit', {
      edits: [{ path: WIN_SYSTEM_PATH, find: 'a', replace: 'b' }],
    });
    expect(result.success).toBe(false);
    expect(result.errorType).toBe(ToolErrorType.PERMISSION_DENIED);
    expect(result.permission?.rule).toBe('guard-rules');
    expect(fs.existsSync(WIN_SYSTEM_PATH)).toBe(false);
  });

  it('accepts an explicit permissionEngine option', () => {
    const engine = new PermissionEngine({
      mode: 'plan',
      loadSettings: false,
      projectSettingsPath: null,
      userSettingsPath: null,
    });
    const registry = createDefaultRegistry({ workingDir: tmpDir, permissionEngine: engine });
    expect(registry.permissionEngine).toBe(engine);
    expect(registry.permissionEngine.getMode()).toBe('plan');
  });

  it('allows opting out with permissionEngine: null or skipPermissionEngine', () => {
    expect(createDefaultRegistry({ workingDir: tmpDir, permissionEngine: null }).permissionEngine).toBeNull();
    expect(createDefaultRegistry({ workingDir: tmpDir, skipPermissionEngine: true }).permissionEngine).toBeNull();
  });
});

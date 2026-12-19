/**
 * Unit tests for guard-rules hard-deny path hardening.
 *
 * checkHardDeny() must inspect path-like arguments nested inside arrays and
 * objects (edits: [{ path }], changes: [{ file_path }], files: [...]) — not
 * just the six top-level path keys it used to read.
 */

import { describe, it, expect } from 'vitest';
import { checkHardDeny } from '../../src/tools/guard-rules.js';
import { PermissionEngine } from '../../src/permissions/PermissionEngine.js';

const WIN_SYSTEM_PATH = 'C:\\Windows\\System32\\drivers\\etc\\hosts';
// Built at runtime so nothing mistakes this string for a command to execute.
const RM_RF_ROOT = ['rm', '-rf', '/'].join(' ');

describe('checkHardDeny — top-level arguments (existing behaviour)', () => {
  it('denies a write-class call targeting a protected system path', () => {
    const result = checkHardDeny('write_file', { path: WIN_SYSTEM_PATH }, { permissionClass: 'write' });
    expect(result.denied).toBe(true);
    expect(result.reason).toContain('protected system path');
    expect(result.reason).toContain(WIN_SYSTEM_PATH);
  });

  it('allows a write-class call to a normal path', () => {
    const result = checkHardDeny('write_file', { path: 'src/index.js' }, { permissionClass: 'write' });
    expect(result.denied).toBe(false);
  });

  it('does not deny a read-class call that reads a system path', () => {
    const result = checkHardDeny('read_file', { path: WIN_SYSTEM_PATH }, { permissionClass: 'read' });
    expect(result.denied).toBe(false);
  });

  it('denies catastrophic shell commands regardless of class', () => {
    const result = checkHardDeny('exec', { command: RM_RF_ROOT }, { permissionClass: 'execute' });
    expect(result.denied).toBe(true);
    expect(result.reason).toContain('hard-deny guard rule');
  });

  it('does not deny an ordinary shell command', () => {
    const result = checkHardDeny('exec', { command: 'npm test' }, { permissionClass: 'execute' });
    expect(result.denied).toBe(false);
  });
});

describe('checkHardDeny — nested path arguments', () => {
  it('denies nested edits:[{path}] targeting a protected system path for a write-class call', () => {
    const result = checkHardDeny(
      'multi_edit',
      { edits: [{ path: WIN_SYSTEM_PATH, find: 'a', replace: 'b' }] },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(true);
    expect(result.reason).toContain(WIN_SYSTEM_PATH);
  });

  it('allows a normal nested path', () => {
    const result = checkHardDeny(
      'multi_edit',
      { edits: [{ path: 'src/a.js', find: 'a', replace: 'b' }] },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(false);
  });

  it('does not deny a read-class call with a nested system path', () => {
    const result = checkHardDeny(
      'multi_edit',
      { edits: [{ path: WIN_SYSTEM_PATH }] },
      { permissionClass: 'read' }
    );
    expect(result.denied).toBe(false);
  });

  it('denies when any entry in a nested edits array targets a protected path', () => {
    const result = checkHardDeny(
      'multi_edit',
      { edits: [{ path: 'src/ok.js' }, { path: WIN_SYSTEM_PATH }] },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(true);
  });

  it('treats bare string elements under paths/files arrays as paths', () => {
    expect(checkHardDeny('bulk_write', { files: [WIN_SYSTEM_PATH] }, { permissionClass: 'write' }).denied).toBe(true);
    expect(checkHardDeny('bulk_write', { paths: ['src/ok.js', WIN_SYSTEM_PATH] }, { permissionClass: 'write' }).denied).toBe(true);
    expect(checkHardDeny('bulk_write', { files: ['src/ok.js'] }, { permissionClass: 'write' }).denied).toBe(false);
  });

  it('finds file_path inside nested objects such as changes:[{file_path}]', () => {
    const result = checkHardDeny(
      'apply_changes',
      { changes: [{ file_path: WIN_SYSTEM_PATH, content: 'x' }] },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(true);
  });

  it('finds path-like keys nested up to depth 4', () => {
    const result = checkHardDeny(
      'nested_tool',
      { a: { b: { c: { path: WIN_SYSTEM_PATH } } } },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(true);
  });

  it('handles cyclic argument objects without throwing or hanging', () => {
    const cyclic = { path: 'src/ok.js' };
    cyclic.self = cyclic;
    expect(() => checkHardDeny('write_file', cyclic, { permissionClass: 'write' })).not.toThrow();
    expect(checkHardDeny('write_file', cyclic, { permissionClass: 'write' }).denied).toBe(false);
  });

  it('deduplicates repeated paths in the denial reason', () => {
    const result = checkHardDeny(
      'multi_edit',
      { edits: [{ path: WIN_SYSTEM_PATH }, { path: WIN_SYSTEM_PATH }] },
      { permissionClass: 'write' }
    );
    expect(result.denied).toBe(true);
    expect(result.reason.split(WIN_SYSTEM_PATH).length - 1).toBe(1);
  });
});

describe('checkHardDeny through PermissionEngine', () => {
  const makeEngine = () => new PermissionEngine({
    mode: 'auto',
    loadSettings: false,
    projectSettingsPath: null,
    userSettingsPath: null,
  });

  const multiEditTool = { name: 'multi_edit', category: 'file', permission: 'write' };
  const readTool = { name: 'read_file', category: 'file', permission: 'read' };

  it('denies nested system-path edits via the guard rule even in auto mode', () => {
    const evaluation = makeEngine().evaluate('multi_edit', { edits: [{ path: WIN_SYSTEM_PATH }] }, multiEditTool);
    expect(evaluation.decision).toBe('deny');
    expect(evaluation.rule).toBe('guard-rules');
    expect(evaluation.source).toBe('guard');
  });

  it('allows nested normal-path edits in auto mode', () => {
    const evaluation = makeEngine().evaluate('multi_edit', { edits: [{ path: 'src/a.js' }] }, multiEditTool);
    expect(evaluation.decision).toBe('allow');
  });

  it('allows read-class access to system paths', () => {
    const evaluation = makeEngine().evaluate('read_file', { path: WIN_SYSTEM_PATH }, readTool);
    expect(evaluation.decision).toBe('allow');
  });
});

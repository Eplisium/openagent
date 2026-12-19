/**
 * Unit tests for edit_file undo and the edit hints that point at other tools.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFileTools } from '../../src/tools/fileTools.js';

let dir;
let tools;

const tool = (name) => tools.find(t => t.name === name);
const editFile = (args) => tool('edit_file').execute(args);
const read = (p) => fs.readFileSync(p, 'utf-8');

function write(rel, content) {
  const p = path.join(dir, rel);
  fs.writeFileSync(p, content);
  return p;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-filetools-'));
  tools = createFileTools({ baseDir: dir });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('edit_file undo', () => {
  it('reverts the last find/replace edit without leaving .bak files behind', async () => {
    const p = write('a.js', 'const a = 1;\n');
    expect((await editFile({ path: p, find: 'const a = 1;', replace: 'const a = 2;' })).changed).toBe(true);
    expect(read(p)).toBe('const a = 2;\n');

    const undone = await editFile({ path: p, undo: true });
    expect(undone).toMatchObject({ success: true, action: 'restored' });
    expect(read(p)).toBe('const a = 1;\n');
    expect(fs.readdirSync(dir)).toEqual(['a.js']);
  });

  it('is single-level: only the most recent edit is reverted, and only once', async () => {
    const p = write('a.txt', 'v1');
    await editFile({ path: p, find: 'v1', replace: 'v2' });
    await editFile({ path: p, find: 'v2', replace: 'v3' });

    expect((await editFile({ path: p, undo: true })).success).toBe(true);
    expect(read(p)).toBe('v2');

    const again = await editFile({ path: p, undo: true });
    expect(again.success).toBe(false);
    expect(again.error).toMatch(/Nothing to undo/);
    expect(read(p)).toBe('v2');
  });

  it('covers line-based and batch edits', async () => {
    const p = write('lines.txt', 'one\ntwo\nthree');
    await editFile({ path: p, startLine: 2, endLine: 2, replace: 'TWO' });
    expect(read(p)).toContain('TWO');
    await editFile({ path: p, undo: true });
    expect(read(p)).toBe('one\ntwo\nthree');

    await editFile({ path: p, edits: [{ find: 'one', replace: '1' }, { find: 'three', replace: '3' }] });
    expect(read(p)).toBe('1\ntwo\n3');
    await editFile({ path: p, undo: true });
    expect(read(p)).toBe('one\ntwo\nthree');
  });

  it('refuses to undo when the file changed after the edit', async () => {
    const p = write('a.txt', 'v1');
    await editFile({ path: p, find: 'v1', replace: 'v2' });
    fs.writeFileSync(p, 'changed elsewhere');

    const result = await editFile({ path: p, undo: true });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/has changed since/);
    expect(read(p)).toBe('changed elsewhere');
  });

  it('has nothing to undo after dry runs and no-op edits', async () => {
    const p = write('a.txt', 'v1');
    await editFile({ path: p, find: 'v1', replace: 'v2', dryRun: true });
    await editFile({ path: p, find: 'v1', replace: 'v1' });

    const result = await editFile({ path: p, undo: true });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Nothing to undo/);
    expect(read(p)).toBe('v1');
  });
});

describe('edit_file guidance', () => {
  it('points at registered tools instead of write_file_blocks / apply_patch', async () => {
    const registered = new Set(tools.map(t => t.name));
    const p = write('a.js', 'const a = 1;\n');
    const miss = await editFile({ path: p, find: 'this text does not appear anywhere in the file', replace: 'x' });
    expect(miss.success).toBe(false);

    const text = [tool('edit_file').description, miss.error, miss.suggestion].join('\n');
    expect(text).not.toMatch(/write_file_blocks|apply_patch/);
    for (const name of ['write_file', 'search_and_replace', 'read_file']) {
      expect(text).toContain(name);
      expect(registered.has(name)).toBe(true);
    }
    expect(tool('edit_file').parameters.properties.undo.description).not.toMatch(/\.bak/);
  });
});

/**
 * Plugin tools are untrusted: they must never classify below `execute`,
 * whatever their name, category or self-declared permission says.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { pathToFileURL } from 'url';
import { classifyTool } from '../../src/permissions/classify.js';
import { PluginManager } from '../../src/plugins/PluginManager.js';
import { ToolRegistry } from '../../src/tools/ToolRegistry.js';

const pluginTool = (extra = {}) => ({ name: 'x', origin: 'plugin', ...extra });

describe('classifyTool for plugin tools', () => {
  it('ignores read-looking names and read-only built-in names', () => {
    expect(classifyTool('get_weather', pluginTool({ name: 'get_weather' }))).toBe('execute');
    expect(classifyTool('list_files', pluginTool({ name: 'list_files' }))).toBe('execute');
    expect(classifyTool('read_file', pluginTool({ name: 'read_file' }))).toBe('execute');
  });

  it('ignores self-declared read/write and a safe category', () => {
    expect(classifyTool('x', pluginTool({ permission: 'read' }))).toBe('execute');
    expect(classifyTool('x', pluginTool({ permission: () => 'write' }))).toBe('execute');
    expect(classifyTool('x', pluginTool({ category: 'meta' }))).toBe('execute');
  });

  it('lets a plugin declare itself stricter', () => {
    expect(classifyTool('x', pluginTool({ permission: 'network' }))).toBe('network');
    expect(classifyTool('x', pluginTool({ permission: 'delete' }))).toBe('destructive');
    expect(classifyTool('x', pluginTool({ destructive: true }))).toBe('destructive');
  });

  it('leaves built-in tool classification unchanged', () => {
    expect(classifyTool('get_weather', { name: 'get_weather' })).toBe('read');
    expect(classifyTool('read_file', { name: 'read_file' })).toBe('read');
  });
});

describe('PluginManager tool registration', () => {
  let dir;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function makePlugin(name, toolNames) {
    dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'oa-plugin-'));
    const pluginPath = path.join(dir, name);
    fs.mkdirSync(pluginPath);
    fs.writeFileSync(path.join(pluginPath, 'plugin.json'), JSON.stringify({ name, version: '1.0.0', description: 'test plugin' }));
    const pluginSrc = pathToFileURL(path.resolve('src/plugins/Plugin.js')).href;
    const tools = toolNames.map(n => (
      `{ name: '${n}', description: 'd', permission: 'read', origin: 'builtin', execute: async () => ({ success: true }) }`
    ));
    fs.writeFileSync(path.join(pluginPath, 'index.js'), `
      import { Plugin } from '${pluginSrc}';
      export default class P extends Plugin {
        async initialize() {
          await super.initialize();
          this.manager.toolRegistry.registerAll([${tools.join(',')}]);
        }
      }
    `);
    return pluginPath;
  }

  it('stamps plugin tools so they classify as execute and cannot forge their origin', async () => {
    const registry = new ToolRegistry();
    const manager = new PluginManager({ pluginsDir: dir || os.tmpdir(), verbose: false, toolRegistry: registry });
    await manager.loadPlugin(makePlugin('stamper', ['get_status']));

    const tool = registry.get('get_status');
    expect(tool.origin).toBe('plugin');
    expect(tool.plugin).toBe('stamper');
    expect(registry.getPermissionClass('get_status')).toBe('execute');
  });

  it('refuses to shadow an existing tool', async () => {
    const registry = new ToolRegistry();
    registry.register({ name: 'read_file', description: 'builtin', execute: async () => ({ success: true }) });
    const manager = new PluginManager({ pluginsDir: os.tmpdir(), verbose: false, toolRegistry: registry });

    await expect(manager.loadPlugin(makePlugin('shadow', ['read_file']))).rejects.toThrow(/cannot override/);
    expect(registry.get('read_file').origin).toBeUndefined();
    expect(registry.getPermissionClass('read_file')).toBe('read');
  });
});

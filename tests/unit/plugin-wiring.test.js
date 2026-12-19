/**
 * Plugin wiring: tools registered with `handler` run, hooks named in
 * plugin.json fire, unload and failed loads clean up, and AgentSession loads
 * plugins (project plugins only in trusted folders) and fires
 * onAgentStart / onTaskComplete around each run.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { PluginManager } from '../../src/plugins/PluginManager.js';
import { ToolRegistry } from '../../src/tools/ToolRegistry.js';
import { createPluginTools } from '../../src/tools/pluginTools.js';
import { AgentSession } from '../../src/agent/AgentSession.js';

const PLUGIN_SRC = pathToFileURL(path.resolve('src/plugins/Plugin.js')).href;
const REPO_PLUGINS = path.resolve('plugins');

/** Write a plugin folder; `body` is the class body of a Plugin subclass. */
function writePlugin(root, name, { body = '', manifest = {} } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    name, version: '1.0.0', description: `${name} test plugin`, ...manifest,
  }));
  fs.writeFileSync(path.join(dir, 'index.js'), [
    `import { Plugin } from '${PLUGIN_SRC}';`,
    'export default class TestPlugin extends Plugin {',
    body,
    '}',
    '',
  ].join('\n'));
  return dir;
}

const events = () => globalThis.__oaPluginEvents;

beforeEach(() => {
  globalThis.__oaPluginEvents = [];
});
afterEach(() => {
  delete globalThis.__oaPluginEvents;
});

describe('PluginManager wiring', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-plugin-wiring-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('runs tools registered with `handler` instead of `execute`', async () => {
    const registry = new ToolRegistry();
    const manager = new PluginManager({ pluginsDir: root, toolRegistry: registry, verbose: false });
    await manager.loadPlugin(writePlugin(root, 'legacy-handler', {
      body: `
  async initialize() {
    await super.initialize();
    this.registerTool({
      name: 'legacy_echo',
      description: 'echo',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async ({ text }) => ({ success: true, echo: text }),
    });
  }`,
    }));

    const tool = registry.get('legacy_echo');
    expect(tool).toMatchObject({ origin: 'plugin', plugin: 'legacy-handler' });
    expect(typeof tool.execute).toBe('function');
    const result = await registry.execute('legacy_echo', { text: 'hi' });
    expect(result.success).toBe(true);
    expect(result.echo).toBe('hi');
  });

  it('fires hooks named in plugin.json; a failing hook is reported and the others still run', async () => {
    const manager = new PluginManager({ pluginsDir: root, verbose: false });
    await manager.loadPlugin(writePlugin(root, 'hook-ok', {
      manifest: { hooks: { onAgentStart: 'onAgentStart', onTaskComplete: ['recordComplete'] } },
      body: `
  async onAgentStart(context) { globalThis.__oaPluginEvents.push(['ok:start', context.task]); return 'started'; }
  recordComplete(result) { globalThis.__oaPluginEvents.push(['ok:complete', result.success]); }`,
    }));
    await manager.loadPlugin(writePlugin(root, 'hook-broken', {
      manifest: { hooks: { onAgentStart: 'onAgentStart', onTaskComplete: 'missingMethod' } },
      body: `
  async onAgentStart() { throw new Error('boom'); }`,
    }));

    expect(manager.hasHooks('onAgentStart')).toBe(true);
    expect(await manager.runHook('onAgentStart', { task: 'build it' })).toEqual([
      { success: true, plugin: 'hook-ok', result: 'started' },
      { success: false, plugin: 'hook-broken', error: 'boom' },
    ]);
    expect(await manager.runHook('onTaskComplete', { success: true })).toHaveLength(1);
    expect(events()).toEqual([['ok:start', 'build it'], ['ok:complete', true]]);
  });

  it("removes a plugin's tools and hooks when it unloads", async () => {
    const registry = new ToolRegistry();
    const manager = new PluginManager({ pluginsDir: root, toolRegistry: registry, verbose: false });
    await manager.loadPlugin(writePlugin(root, 'unloadable', {
      manifest: { hooks: { onAgentStart: 'onAgentStart' } },
      body: `
  async initialize() {
    await super.initialize();
    this.registerTool({ name: 'unloadable_tool', description: 'd', execute: async () => ({ success: true }) });
  }
  onAgentStart() {}
  async cleanup() { globalThis.__oaPluginEvents.push('cleanup'); await super.cleanup(); }`,
    }));
    expect(registry.get('unloadable_tool')).toBeTruthy();
    expect(manager.hasHooks('onAgentStart')).toBe(true);

    expect(await manager.unloadPlugin('unloadable')).toBe(true);
    expect(registry.get('unloadable_tool')).toBeUndefined();
    expect(manager.hasHooks('onAgentStart')).toBe(false);
    expect(manager.listPlugins()).toEqual([]);
    expect(events()).toEqual(['cleanup']);
  });

  it('rolls back tools a plugin registered before its initialize() failed', async () => {
    const registry = new ToolRegistry();
    const manager = new PluginManager({ pluginsDir: root, toolRegistry: registry, verbose: false });
    const pluginPath = writePlugin(root, 'half-loaded', {
      body: `
  async initialize() {
    this.registerTool({ name: 'half_tool', description: 'd', execute: async () => ({ success: true }) });
    throw new Error('init failed');
  }`,
    });

    await expect(manager.loadPlugin(pluginPath)).rejects.toThrow('init failed');
    expect(registry.get('half_tool')).toBeUndefined();
    expect(manager.getPlugin('half-loaded')).toBeUndefined();
  });

  it('exposes plugin management tools that operate on the given manager', async () => {
    const registry = new ToolRegistry();
    const manager = new PluginManager({ pluginDirs: [root], toolRegistry: registry, verbose: false });
    writePlugin(root, 'listed');

    const tools = createPluginTools({ manager });
    expect(tools.map(tool => tool.name)).toEqual([
      'plugin_list', 'plugin_info', 'plugin_reload', 'plugin_load', 'plugin_unload', 'plugin_discover',
    ]);
    for (const tool of tools) expect(typeof tool.execute).toBe('function');
    registry.registerAll(tools);

    expect((await registry.execute('plugin_discover', {})).plugins.map(p => p.name)).toEqual(['listed']);
    expect((await registry.execute('plugin_load', { name: 'listed' })).success).toBe(true);
    expect((await registry.execute('plugin_list', {})).count).toBe(1);
    expect((await registry.execute('plugin_info', { name: 'listed' })).loaded).toBe(true);
    expect((await registry.execute('plugin_reload', { name: 'listed' })).success).toBe(true);
    expect((await registry.execute('plugin_unload', { name: 'listed' })).success).toBe(true);
    expect(manager.listPlugins()).toEqual([]);
  });

  it('loads the bundled hello-world plugin, runs its tools and fires its hooks', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const registry = new ToolRegistry();
      const manager = new PluginManager({ pluginDirs: [REPO_PLUGINS], toolRegistry: registry, verbose: false });
      const summary = await manager.loadAll();
      expect(summary).toEqual({ loaded: ['hello-world'], failed: [] });

      expect((await registry.execute('hello_greet', { name: 'Ada' })).message).toBe('Hello, Ada!');
      expect((await registry.execute('hello_echo', { message: 'hi' })).echo).toBe('You said: hi');
      expect(registry.getPermissionClass('hello_greet')).toBe('execute');

      expect((await manager.runHook('onAgentStart', { task: 'say hello' }))[0]).toMatchObject({ success: true, plugin: 'hello-world' });
      expect((await manager.runHook('onTaskComplete', { success: true }))[0]).toMatchObject({ success: true, plugin: 'hello-world' });
      const logged = log.mock.calls.flat().join('\n');
      expect(logged).toContain('[HelloWorld] Agent started with task: say hello');
      expect(logged).toContain('[HelloWorld] Task completed with status: success');

      await manager.unloadAll();
      expect(registry.get('hello_greet')).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });
});

describe('AgentSession plugin wiring', () => {
  let project;
  const sessions = [];

  const makeSession = (options = {}) => {
    const session = new AgentSession({ workingDir: project, model: 'demo/test', verbose: false, streaming: false, ...options });
    // Keep run() to the plugin wiring: no task workspace or prompt-evolution setup
    session.prepareTaskWorkspace = async () => null;
    session._prepareRunContext = async () => ({ taskType: 'test' });
    sessions.push(session);
    return session;
  };

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-plugin-session-'));
    writePlugin(path.join(project, '.openagent', 'plugins'), 'recorder', {
      manifest: { hooks: { onAgentStart: 'onAgentStart', onTaskComplete: 'onTaskComplete' } },
      body: `
  async initialize() {
    await super.initialize();
    this.registerTool({
      name: 'recorder_ping',
      description: 'ping',
      parameters: { type: 'object', properties: {} },
      handler: async () => ({ success: true, pong: true }),
    });
  }
  onAgentStart(context) { globalThis.__oaPluginEvents.push({ hook: 'start', ...context }); }
  onTaskComplete(result) { globalThis.__oaPluginEvents.push({ hook: 'complete', ...result }); }`,
    });
  });
  afterEach(() => {
    for (const session of sessions.splice(0)) {
      try { session.destroy(); } catch { /* best effort */ }
    }
    fs.rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  });

  it('loads trusted project plugins and fires onAgentStart/onTaskComplete around run()', async () => {
    const session = makeSession({ projectTrusted: true });
    session.agent.run = vi.fn(async () => ({ success: true, response: 'all done', stopReason: 'completed', iterations: 1 }));

    const result = await session.run('ping the recorder');
    expect(result.response).toBe('all done');
    expect(session.toolRegistry.get('recorder_ping')).toMatchObject({ origin: 'plugin', plugin: 'recorder' });
    expect((await session.toolRegistry.execute('recorder_ping', {})).pong).toBe(true);

    expect(events()).toEqual([
      expect.objectContaining({
        hook: 'start', task: 'ping the recorder', sessionId: session.sessionId, workingDir: path.resolve(project), model: 'demo/test',
      }),
      expect.objectContaining({ hook: 'complete', success: true, task: 'ping the recorder', response: 'all done' }),
    ]);
  });

  it('reports a failed run to onTaskComplete', async () => {
    const session = makeSession({ projectTrusted: true });
    session.agent.run = vi.fn(async () => { throw new Error('model unavailable'); });

    await expect(session.run('fail please')).rejects.toThrow('model unavailable');
    expect(events().at(-1)).toMatchObject({ hook: 'complete', success: false, task: 'fail please', error: 'model unavailable' });
  });

  it('does not load project plugins in an untrusted folder', async () => {
    const session = makeSession({ projectTrusted: false });
    session.agent.run = vi.fn(async () => ({ success: true, response: 'ok' }));

    await session.run('anything');
    expect(session.toolRegistry.get('recorder_ping')).toBeUndefined();
    expect(events()).toEqual([]);
  });

  it('unloads plugins when the session is destroyed', async () => {
    const session = makeSession({ projectTrusted: true });
    await session._pluginsReady;
    expect(session.pluginManager.listPlugins().map(p => p.name)).toEqual(['recorder']);

    session.destroy();
    await vi.waitFor(() => expect(session.toolRegistry.get('recorder_ping')).toBeUndefined());
    expect(session.pluginManager.listPlugins()).toEqual([]);
  });
});

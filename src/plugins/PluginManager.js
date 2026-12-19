/**
 * 📦 Plugin Manager
 * Central plugin manager for OpenAgent
 *
 * A plugin is a folder with a plugin.json manifest and an ES module whose
 * default export is the plugin class (usually extending ./Plugin.js).
 * Plugins are untrusted code: their tools are stamped `origin: 'plugin'` so the
 * permission engine never classifies them below `execute`, and they cannot
 * replace tools they don't own.
 *
 * Hooks fired by AgentSession:
 *   onAgentStart({ task, sessionId, workingDir, model })            before each run
 *   onTaskComplete({ success, task, sessionId, response?, error? }) after each run
 */

import fs from '../utils/fs-compat.js';
import path from 'path';
import { pathToFileURL } from 'url';
import { validateManifest } from './PluginManifest.js';
import { logger } from '../logger.js';

/** A hook callback that runs longer than this is abandoned so it can't stall a run. */
const HOOK_TIMEOUT_MS = 30000;

/**
 * Central plugin manager for OpenAgent
 * Handles plugin discovery, loading, unloading, and hook execution
 */
export class PluginManager {
  /**
   * @param {Object} options - Configuration options
   * @param {string} [options.pluginsDir] - Directory containing plugins
   * @param {string[]} [options.pluginDirs] - Directories to search, in order (a later one wins a name clash)
   * @param {boolean} [options.verbose=true] - Enable verbose logging
   * @param {Object} [options.toolRegistry] - ToolRegistry that plugin tools register into
   * @param {Object} [options.pluginConfigs] - Per-plugin config, { [pluginName]: { key: value } }
   */
  constructor(options = {}) {
    const dirs = Array.isArray(options.pluginDirs) && options.pluginDirs.length > 0
      ? options.pluginDirs
      : [options.pluginsDir || path.join(process.cwd(), 'plugins')];
    this.pluginDirs = [...new Set(dirs.map(dir => path.resolve(dir)))];
    this.pluginsDir = this.pluginDirs[0];
    this._toolRegistry = options.toolRegistry || null;
    this.verbose = options.verbose !== false;
    this.loadedPlugins = new Map(); // name -> Plugin instance
    this.hooks = new Map(); // hookName -> [callback]
    this.pluginInfo = new Map(); // name -> plugin metadata
    this.pluginConfigs = new Map(Object.entries(options.pluginConfigs || {})); // read by Plugin.getConfig
    this._pluginTools = new Map(); // name -> Set of tool names it registered
    this._reloads = 0;
  }

  /**
   * Log a message if verbose mode is enabled
   * @param {string} message - Message to log
   * @private
   */
  _log(message) {
    if (this.verbose) {
      logger.info(`[PluginManager] ${message}`);
    }
  }

  /**
   * Manager view handed to one plugin. Its `toolRegistry` stamps every tool as
   * plugin-originated (so permissions treat it as untrusted code, see
   * permissions/classify.js) and refuses to shadow tools owned by anyone else.
   * @param {string} pluginName
   * @returns {PluginManager}
   * @private
   */
  _scopedFor(pluginName) {
    const registry = this._toolRegistry;
    const owned = this._pluginTools.get(pluginName) || new Set();
    this._pluginTools.set(pluginName, owned);
    const scoped = Object.create(this);
    scoped.toolRegistry = registry && {
      register(tool) {
        const existing = registry.get(tool?.name);
        if (existing && !(existing.origin === 'plugin' && existing.plugin === pluginName)) {
          throw new Error(`Plugin '${pluginName}' cannot override existing tool '${tool.name}'`);
        }
        // `handler` is accepted as an alias of `execute` (the original plugin examples used it).
        const execute = typeof tool?.execute === 'function' ? tool.execute : tool?.handler;
        registry.register({ ...tool, execute, origin: 'plugin', plugin: pluginName });
        owned.add(tool.name);
        return this;
      },
      registerAll(tools) {
        tools.forEach(tool => this.register(tool));
        return this;
      },
      get: name => registry.get(name),
    };
    return scoped;
  }

  /**
   * Discover all plugins in the plugin directories
   * @returns {Promise<Array<{name: string, path: string, manifest: object}>>}
   */
  async discoverPlugins() {
    const byName = new Map();

    for (const dir of this.pluginDirs) {
      if (!await fs.pathExists(dir)) continue;

      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const pluginPath = path.join(dir, entry.name);
        const manifestPath = path.join(pluginPath, 'plugin.json');

        // Check if plugin has a manifest
        if (!await fs.pathExists(manifestPath)) {
          this._log(`Skipping ${entry.name}: no plugin.json found`);
          continue;
        }

        try {
          const manifest = await fs.readJson(manifestPath);
          const validation = validateManifest(manifest);

          if (!validation.valid) {
            this._log(`Skipping ${entry.name}: invalid manifest - ${validation.errors.join(', ')}`);
            continue;
          }

          byName.set(manifest.name, {
            name: manifest.name,
            path: pluginPath,
            manifest,
          });
        } catch (error) {
          this._log(`Error loading plugin ${entry.name}: ${error.message}`);
        }
      }
    }

    return [...byName.values()];
  }

  /**
   * Load a single plugin from a path
   * @param {string} pluginPath - Path to the plugin directory
   * @param {{fresh?: boolean}} [options] - fresh: bypass the ESM cache (reload edited code)
   * @returns {Promise<Plugin|null>}
   */
  async loadPlugin(pluginPath, { fresh = false } = {}) {
    const manifestPath = path.join(pluginPath, 'plugin.json');

    if (!await fs.pathExists(manifestPath)) {
      throw new Error(`No plugin.json found at ${manifestPath}`);
    }

    // Read and validate manifest
    const manifest = await fs.readJson(manifestPath);
    const validation = validateManifest(manifest);

    if (!validation.valid) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join(', ')}`);
    }
    if (this.loadedPlugins.has(manifest.name)) {
      throw new Error(`Plugin '${manifest.name}' is already loaded`);
    }

    // Check for dependencies
    if (manifest.dependencies && manifest.dependencies.length > 0) {
      for (const dep of manifest.dependencies) {
        if (!this.loadedPlugins.has(dep)) {
          throw new Error(`Missing dependency: ${dep}`);
        }
      }
    }

    // Load the main plugin file
    const mainFile = manifest.main || 'index.js';
    const mainPath = path.resolve(pluginPath, mainFile);

    if (!await fs.pathExists(mainPath)) {
      throw new Error(`Main file not found: ${mainPath}`);
    }

    // Import the plugin module
    let pluginModule;
    try {
      const url = pathToFileURL(mainPath);
      if (fresh) url.search = `?reload=${++this._reloads}`;
      pluginModule = await import(url.href);
    } catch (error) {
      throw new Error(`Failed to load plugin: ${error.message}`);
    }

    // Create plugin instance
    const PluginClass = pluginModule.default || pluginModule;
    if (typeof PluginClass !== 'function') {
      throw new Error(`Plugin '${manifest.name}' must export its plugin class as the default export`);
    }
    // Construct, initialize and bind hooks; undo partial registration on failure
    let plugin;
    try {
      plugin = new PluginClass(manifest, {
        pluginPath,
        manager: this._scopedFor(manifest.name),
      });
      if (typeof plugin.initialize === 'function') {
        await plugin.initialize();
      }
      this._bindHooks(manifest.name, plugin);
    } catch (error) {
      this._removeHooks(manifest.name);
      this._unregisterTools(manifest.name);
      throw error;
    }

    const toolCount = this._pluginTools.get(manifest.name)?.size || 0;
    if (toolCount > 0) {
      this._log(`Registered ${toolCount} tool(s) from ${manifest.name}`);
    }

    // Store plugin
    this.loadedPlugins.set(manifest.name, plugin);
    this.pluginInfo.set(manifest.name, {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      path: pluginPath,
      manifest,
    });

    this._log(`Loaded plugin: ${manifest.name} v${manifest.version}`);

    return plugin;
  }

  /**
   * Register a plugin's hooks. Manifests name methods ("onAgentStart": "onAgentStart");
   * code may also assign functions or arrays of either to `plugin.hooks`.
   * @private
   */
  _bindHooks(pluginName, plugin) {
    const declared = plugin.hooks && typeof plugin.hooks === 'object' ? plugin.hooks : {};
    for (const [hookName, spec] of Object.entries(declared)) {
      for (const handler of [].concat(spec)) {
        const fn = typeof handler === 'string' ? plugin[handler] : handler;
        if (typeof fn !== 'function') {
          this._log(`Skipping hook ${hookName} of ${pluginName}: ${String(handler)} is not a function`);
          continue;
        }
        const callback = fn.bind(plugin);
        callback.pluginName = pluginName;
        this.registerHook(hookName, callback);
      }
    }
  }

  /** @private */
  _removeHooks(pluginName) {
    for (const [hookName, callbacks] of this.hooks.entries()) {
      this.hooks.set(hookName, callbacks.filter(cb => cb.pluginName !== pluginName));
    }
  }

  /** @private */
  _unregisterTools(pluginName) {
    const registry = this._toolRegistry;
    for (const toolName of this._pluginTools.get(pluginName) || []) {
      const tool = registry?.get(toolName);
      if (tool?.origin === 'plugin' && tool.plugin === pluginName) registry.unregister?.(toolName);
    }
    this._pluginTools.delete(pluginName);
  }

  /**
   * Unload a plugin by name
   * @param {string} name - Plugin name
   * @returns {Promise<boolean>}
   */
  async unloadPlugin(name) {
    const plugin = this.loadedPlugins.get(name);
    if (!plugin) {
      return false;
    }

    try {
      // Call plugin cleanup
      if (typeof plugin.cleanup === 'function') {
        await plugin.cleanup();
      }
    } finally {
      // Remove the plugin's hooks and tools even if its cleanup failed
      this._removeHooks(name);
      this._unregisterTools(name);
      this.loadedPlugins.delete(name);
      this.pluginInfo.delete(name);
    }

    this._log(`Unloaded plugin: ${name}`);
    return true;
  }

  /**
   * Unload every loaded plugin (session shutdown).
   * @returns {Promise<void>}
   */
  async unloadAll() {
    for (const name of [...this.loadedPlugins.keys()].reverse()) {
      try {
        await this.unloadPlugin(name);
      } catch (error) {
        this._log(`Failed to unload ${name}: ${error.message}`);
      }
    }
  }

  /**
   * Load all discovered plugins
   * @returns {Promise<{loaded: string[], failed: Array<{name: string, error: string}>}>}
   */
  async loadAll() {
    const plugins = await this.discoverPlugins();
    const summary = { loaded: [], failed: [] };

    // Build dependency graph and sort
    const sorted = this._resolveDependencies(plugins);

    for (const pluginInfo of sorted) {
      if (this.loadedPlugins.has(pluginInfo.name)) continue;
      try {
        await this.loadPlugin(pluginInfo.path);
        summary.loaded.push(pluginInfo.name);
      } catch (error) {
        summary.failed.push({ name: pluginInfo.name, error: error.message });
        this._log(`Failed to load ${pluginInfo.name}: ${error.message}`);
      }
    }
    return summary;
  }

  /**
   * Resolve plugin loading order based on dependencies
   * @param {Array} plugins - Array of plugin info objects
   * @returns {Array} Sorted array
   * @private
   */
  _resolveDependencies(plugins) {
    const loaded = new Set();
    const result = [];
    
    const addPlugin = (plugin) => {
      if (loaded.has(plugin.name)) return;
      loaded.add(plugin.name);
      
      // Load dependencies first
      if (plugin.manifest.dependencies) {
        for (const depName of plugin.manifest.dependencies) {
          const dep = plugins.find(p => p.name === depName);
          if (dep) addPlugin(dep);
        }
      }
      
      result.push(plugin);
    };
    
    for (const plugin of plugins) {
      addPlugin(plugin);
    }
    
    return result;
  }

  /**
   * Get a loaded plugin by name
   * @param {string} name - Plugin name
   * @returns {Plugin|undefined}
   */
  getPlugin(name) {
    return this.loadedPlugins.get(name);
  }

  /**
   * List all loaded plugins
   * @returns {Array<{name: string, version: string, description: string, path: string}>}
   */
  listPlugins() {
    return Array.from(this.pluginInfo.values()).map(info => ({
      name: info.name,
      version: info.version,
      description: info.description,
      path: info.path,
    }));
  }

  /**
   * Register a hook callback
   * @param {string} hookName - Name of the hook
   * @param {Function} callback - Callback function
   */
  registerHook(hookName, callback) {
    if (!this.hooks.has(hookName)) {
      this.hooks.set(hookName, []);
    }
    this.hooks.get(hookName).push(callback);
  }

  /**
   * @param {string} hookName
   * @returns {boolean} true if any plugin listens to the hook
   */
  hasHooks(hookName) {
    return (this.hooks.get(hookName) || []).length > 0;
  }

  /**
   * Run all callbacks for a specific hook. A failing or hanging callback is
   * reported in the results and never stops the others.
   * @param {string} hookName - Name of the hook
   * @param {...any} args - Arguments to pass to callbacks
   * @returns {Promise<Array<{success: boolean, plugin?: string, result?: any, error?: string}>>}
   */
  async runHook(hookName, ...args) {
    const callbacks = [...(this.hooks.get(hookName) || [])];
    const results = [];

    for (const callback of callbacks) {
      let timer;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${HOOK_TIMEOUT_MS / 1000}s`)), HOOK_TIMEOUT_MS);
          timer.unref?.();
        });
        const result = await Promise.race([Promise.resolve().then(() => callback(...args)), timeout]);
        results.push({ success: true, plugin: callback.pluginName, result });
      } catch (error) {
        results.push({ success: false, plugin: callback.pluginName, error: error?.message || String(error) });
      } finally {
        clearTimeout(timer);
      }
    }

    return results;
  }

  /**
   * Reload a plugin (unload and load again, picking up edited code)
   * @param {string} name - Plugin name
   * @returns {Promise<boolean>}
   */
  async reloadPlugin(name) {
    const info = this.pluginInfo.get(name);
    if (!info) {
      return false;
    }

    await this.unloadPlugin(name);
    await this.loadPlugin(info.path, { fresh: true });
    return true;
  }
}

export default PluginManager;

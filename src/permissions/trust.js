/**
 * Folder trust.
 *
 * A repository can ship OpenAgent config that runs code or widens permissions:
 * settings.json allow rules / defaultMode / hooks, the legacy .openagent/hooks.json,
 * providers.json (which can point a provider, and its API key, at another URL)
 * and project plugins. That config only takes effect once the user trusts the
 * folder; deny/ask rules always apply because they only make things stricter.
 *
 * Trusted folders live in <OPENAGENT_HOME | ~/.openagent>/trusted-folders.json
 * as { "folders": [...] }. Trusting a folder also trusts everything below it.
 * A folder can also be trusted for the current process only (--trust-project,
 * or OPENAGENT_TRUST_PROJECT=1 for CI).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getUserOpenAgentDir, OPENAGENT_HOME_DIRNAME } from '../paths.js';

export const TRUST_STORE_FILE = 'trusted-folders.json';
export const TRUST_ENV_VAR = 'OPENAGENT_TRUST_PROJECT';

/** Folders trusted for this process only. */
const sessionGrants = new Set();

export function getTrustStorePath() {
  return path.join(getUserOpenAgentDir(), TRUST_STORE_FILE);
}

function normalizeFolder(dir) {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `child` is `parent` or lies inside it. */
export function isPathInside(child, parent) {
  const rel = path.relative(normalizeFolder(parent), normalizeFolder(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * True for files inside the project folder that are not part of the user's own
 * OpenAgent directory (OPENAGENT_HOME may point inside a project).
 */
export function isProjectScopedPath(filePath, workingDir) {
  return isPathInside(filePath, workingDir) && !isPathInside(filePath, getUserOpenAgentDir());
}

export function isTrustEnvEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env?.[TRUST_ENV_VAR] ?? '').trim());
}

/** Trusted folders from the store (missing or malformed store → none). */
export function readTrustedFolders(storePath = getTrustStorePath()) {
  try {
    const data = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    const list = Array.isArray(data) ? data : data?.folders;
    return Array.isArray(list) ? list.filter(f => typeof f === 'string' && f.trim()) : [];
  } catch {
    return [];
  }
}

/**
 * Is project config in `dir` allowed to take effect?
 * @param {string} dir
 * @param {{storePath?: string, env?: object}} [options]
 */
export function isFolderTrusted(dir, { storePath, env = process.env } = {}) {
  const target = path.resolve(dir || process.cwd());
  if (isTrustEnvEnabled(env)) return true;
  // The home folder's .openagent is the user's own config, not a project's.
  if (normalizeFolder(target) === normalizeFolder(os.homedir())) return true;
  for (const granted of sessionGrants) {
    if (isPathInside(target, granted)) return true;
  }
  return readTrustedFolders(storePath).some(folder => isPathInside(target, folder));
}

/** Trust `dir` for the rest of this process without saving it. */
export function trustFolderForSession(dir) {
  sessionGrants.add(path.resolve(dir || process.cwd()));
}

/** Forget process-only grants (tests). */
export function clearSessionTrust() {
  sessionGrants.clear();
}

/**
 * Remember `dir` as trusted.
 * @returns {string} the folder that was stored
 */
export function trustFolder(dir, { storePath = getTrustStorePath() } = {}) {
  const resolved = path.resolve(dir || process.cwd());
  const folders = readTrustedFolders(storePath);
  if (!folders.some(folder => normalizeFolder(folder) === normalizeFolder(resolved))) {
    folders.push(resolved);
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify({ folders }, null, 2) + '\n', 'utf-8');
  }
  return resolved;
}

/**
 * Forget a stored folder (exact match only; parents stay trusted).
 * @returns {boolean} true if the store changed
 */
export function untrustFolder(dir, { storePath = getTrustStorePath() } = {}) {
  const target = normalizeFolder(dir || process.cwd());
  sessionGrants.forEach(granted => { if (normalizeFolder(granted) === target) sessionGrants.delete(granted); });
  const folders = readTrustedFolders(storePath);
  const kept = folders.filter(folder => normalizeFolder(folder) !== target);
  if (kept.length === folders.length) return false;
  fs.writeFileSync(storePath, JSON.stringify({ folders: kept }, null, 2) + '\n', 'utf-8');
  return true;
}

function readJsonQuietly(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf-8');
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

/**
 * Project config in `workingDir` that is ignored until the folder is trusted.
 * @param {string} workingDir
 * @param {{openAgentDir?: string}} [options] - session state dir (holds the legacy hooks.json)
 * @returns {Array<{kind: string, file: string, detail: string}>}
 */
export function findProjectConfig(workingDir, { openAgentDir } = {}) {
  const root = path.resolve(workingDir || process.cwd());
  const dotDir = path.join(root, OPENAGENT_HOME_DIRNAME);
  const found = [];
  const add = (kind, file, detail) => {
    if (isProjectScopedPath(file, root)) found.push({ kind, file, detail });
  };

  const settingsFile = path.join(dotDir, 'settings.json');
  const settings = readJsonQuietly(settingsFile);
  const perms = settings?.permissions && typeof settings.permissions === 'object' ? settings.permissions : {};
  if (Array.isArray(perms.allow) && perms.allow.length > 0) {
    add('allow-rules', settingsFile, `allow rules: ${perms.allow.join(', ')}`);
  }
  if (typeof perms.defaultMode === 'string' && perms.defaultMode.trim()) {
    add('default-mode', settingsFile, `default permission mode "${perms.defaultMode}"`);
  }
  if (settings?.hooks && typeof settings.hooks === 'object' && Object.keys(settings.hooks).length > 0) {
    add('hooks', settingsFile, `hook commands for ${Object.keys(settings.hooks).join(', ')}`);
  }

  const legacyHooks = path.join(openAgentDir ? path.resolve(openAgentDir) : dotDir, 'hooks.json');
  if (fs.existsSync(legacyHooks)) add('hooks', legacyHooks, 'hook commands (hooks.json)');

  const providersFile = path.join(dotDir, 'providers.json');
  if (fs.existsSync(providersFile)) add('providers', providersFile, 'custom provider endpoints (providers.json)');

  const pluginsDir = path.join(dotDir, 'plugins');
  let plugins = [];
  try {
    plugins = fs.readdirSync(pluginsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(pluginsDir, entry.name, 'plugin.json')))
      .map(entry => entry.name);
  } catch { /* no project plugins */ }
  if (plugins.length > 0) add('plugins', pluginsDir, `plugins (run code): ${plugins.join(', ')}`);

  return found;
}

/** One-line explanation for non-interactive runs that skipped project config. */
export function formatUntrustedNotice(workingDir, found) {
  const kinds = [...new Set(found.map(item => item.detail.split(':')[0]))].join('; ');
  return `Ignoring project config in ${path.resolve(workingDir)} because the folder is not trusted (${kinds}). `
    + `Use --trust-project or ${TRUST_ENV_VAR}=1 to apply it.`;
}

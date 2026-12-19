/**
 * 🎛️ OpenRouter Configuration v4.0
 * Centralized configuration for all API interactions
 *
 * Enhanced with:
 * - Dynamic model selection from OpenRouter API
 * - No hardcoded models - everything comes from API
 * - Performance presets
 * - Budget controls
 * - Retry configuration
 * - Provider preferences for latency optimization
 * - Fallback model routing
 */

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';
import os from 'os';
import { normalizeOptionalLimit, normalizePositiveInt } from './utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables
dotenv.config({ path: path.join(__dirname, '../.env') });

/**
 * ⚙️ Default Configuration
 * All model settings are now dynamic from OpenRouter API
 */
export const CONFIG = {
  // API Settings
  // OpenRouter endpoint (default provider). Other providers live in src/providers/registry.js;
  // see docs/PROVIDERS.md for model-id routing (`ollama/llama3.2`, `anthropic-direct/claude-...`).
  BASE_URL: (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
  // Provider used for model ids without a recognised provider prefix
  DEFAULT_PROVIDER: (process.env.OPENAGENT_DEFAULT_PROVIDER || 'openrouter').toLowerCase(),
  API_KEY: process.env.OPENROUTER_API_KEY || '',

  // Agent Identity
  AGENT_NAME: process.env.AGENT_NAME || 'OpenAgent',
  AGENT_TAGLINE: 'AI agent for your terminal',
  
  // App Attribution Headers
  HEADERS: {
    'HTTP-Referer': process.env.SITE_URL || 'https://localhost',
    'X-OpenRouter-Title': process.env.SITE_NAME || 'OpenAgent',
  },
  
  // Fallback model for routing (must be set via env or explicitly)
  FALLBACK_MODEL: process.env.FALLBACK_MODEL || null,
  
  // Request Settings
  MAX_RETRIES: parseInt(process.env.MAX_RETRIES, 10) || 3,
  TIMEOUT_MS: parseInt(process.env.TIMEOUT_MS, 10) || 120000, // 2 minutes (reduced from 5min — most responses come in <30s)
  STREAMING_ENABLED: process.env.STREAMING_ENABLED !== 'false',
  
  // Cost Control
  MAX_COST_PER_REQUEST_USD: parseFloat(process.env.MAX_COST_PER_REQUEST_USD) || 1.00,
  BUDGET_WARNING_THRESHOLD: parseFloat(process.env.BUDGET_WARNING_THRESHOLD) || 10.00,
  DAILY_BUDGET_USD: parseFloat(process.env.DAILY_BUDGET_USD) || 50.00,
  
  // Generation Parameters
  DEFAULT_PARAMS: {
    temperature: 0.7,
    max_tokens: 32768,
    top_p: 0.9,
    frequency_penalty: 0,
    presence_penalty: 0,
  },
  
  // Agent-specific params (lower temp for more deterministic tool use)
  AGENT_PARAMS: {
    temperature: 0.3,
    max_tokens: 32768,
    top_p: 0.95,
  },
  
  // Retry Configuration
  RETRY_DELAY_MS: 1000,
  RETRY_BACKOFF_MULTIPLIER: 2,
  
  // Streaming
  STREAM_KEEP_ALIVE: true,
  STREAM_CONNECT_TIMEOUT_MS: parseInt(process.env.STREAM_CONNECT_TIMEOUT_MS, 10) || 45000, // no response headers
  STREAM_IDLE_TIMEOUT_MS: parseInt(process.env.STREAM_IDLE_TIMEOUT_MS, 10) || 60000, // no bytes (keepalive comments count)
  STREAM_MAX_RETRIES: process.env.STREAM_MAX_RETRIES !== undefined && Number.isFinite(parseInt(process.env.STREAM_MAX_RETRIES, 10))
    ? Math.max(0, parseInt(process.env.STREAM_MAX_RETRIES, 10))
    : 2,
  
  // Context Management
  MAX_CONTEXT_TOKENS: parseInt(process.env.MAX_CONTEXT_TOKENS, 10) || 800000,
  COMPACT_THRESHOLD: parseFloat(process.env.COMPACT_THRESHOLD) || 0.7,
  AGENT_MAX_ITERATIONS: normalizeOptionalLimit(process.env.AGENT_MAX_ITERATIONS, 50),
  AGENT_MAX_RUNTIME_MS: normalizeOptionalLimit(process.env.AGENT_MAX_RUNTIME_MS, 30 * 60 * 1000), // 30 min
  AGENT_MAX_TOOL_CALLS: normalizeOptionalLimit(process.env.AGENT_MAX_TOOL_CALLS, null),
  AGENT_MAX_STALL_ITERATIONS: normalizePositiveInt(process.env.AGENT_MAX_STALL_ITERATIONS, 6),
  AGENT_MAX_FILE_STALL: normalizePositiveInt(process.env.AGENT_MAX_FILE_STALL, 4), // Same-file read/edit cycles
  
  // Tool Settings
  TOOL_TIMEOUT_MS: parseInt(process.env.TOOL_TIMEOUT_MS, 10) || 90000, // 90s — builds and large file operations need more headroom
  MAX_TOOL_RESULT_CHARS: parseInt(process.env.MAX_TOOL_RESULT_CHARS, 10) || 80000,

  // Workspace Settings
  OPENAGENT_HOME: process.env.OPENAGENT_HOME || null,
  
  // Performance
  MIN_REQUEST_INTERVAL_MS: parseInt(process.env.MIN_REQUEST_INTERVAL_MS, 10) || 50, // Reduced from 100ms
  CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS, 10) || 10 * 60 * 1000, // 10 minutes (increased — cache hits save full API roundtrip)
  // Provider prompt caching: adds Anthropic cache_control breakpoints (other providers cache stable prefixes automatically)
  PROMPT_CACHING_ENABLED: process.env.PROMPT_CACHING_ENABLED !== 'false',
  
  // Logging
  LOG_LEVEL: process.env.LOG_LEVEL || 'info',

  // Circuit Breaker
  CIRCUIT_BREAKER_THRESHOLD: normalizePositiveInt(process.env.CIRCUIT_BREAKER_THRESHOLD, 2),

  // ═══════════════════════════════════════════════════════════════
  // 📁 File Tool Limits
  // ═══════════════════════════════════════════════════════════════
  FILE_READ_MAX_LINES: 500,
  FILE_READ_MAX_CHARS: 50000,
  SEARCH_RESULTS_MAX_CHARS: 80000,
  SEARCH_MAX_MATCHES_PER_FILE: 3,
  DIFF_MAX_DIFFERENCES: 100,

  // ═══════════════════════════════════════════════════════════════
  // 🖥️ Shell Tool Limits
  // ═══════════════════════════════════════════════════════════════
  EXEC_MAX_BUFFER_BYTES: 10 * 1024 * 1024, // 10MB
  EXEC_DEFAULT_TIMEOUT_MS: 45000,
  BG_PROCESS_OUTPUT_LIMIT: 30000, // Reduced from 50K — less memory per background process
  BG_PROCESS_OUTPUT_TRIM: 15000, // Reduced from 25K

  // ═══════════════════════════════════════════════════════════════
  // 🤖 Agent Behavior
  // ═══════════════════════════════════════════════════════════════
  AGENT_DEFAULT_MAX_RETRIES: 3,
  AGENT_DEFAULT_RETRY_DELAY_MS: 1000,
  AGENT_DEFAULT_RETRY_BACKOFF: 2,
  SINGLE_TOOL_STALL_THRESHOLD: 4,
  IMAGE_TOKEN_COST: 85,
  MESSAGE_OVERHEAD_TOKENS: 4,
  TRUNCATE_TEXT_DEFAULT_MAX: 160,
  COMPACTION_PRIOR_USER_MESSAGES: 3,
  COMPACTION_RECENT_HISTORY: 6,
  HISTORY_DISPLAY_LIMIT: 10,
  CONTEXT_WARNING_PERCENT: 60,
  CONTEXT_WARNING_UPPER_PERCENT: 70,
  RETRY_MAX_TOKENS_INITIAL: 16384,
  RETRY_MAX_TOKENS_SECOND: 8192,
  RETRY_MAX_TOKENS_FINAL: 4096,
  AGENT_TOOL_TEMPERATURE: 0.3,

  // ═══════════════════════════════════════════════════════════════
  // 🌐 Web Tool Settings
  // ═══════════════════════════════════════════════════════════════
  WEB_SEARCH_CACHE_TTL_MS: 5 * 60 * 1000, // 5 minutes
  WEB_SEARCH_CACHE_MAX_SIZE: 100,
  WEB_FETCH_TIMEOUT_MS: 15000,
  WEB_READ_TIMEOUT_MS: 20000,
  WEB_FETCH_URL_TIMEOUT_MS: 30000,
  WEB_READ_DEFAULT_MAX_CHARS: 15000,
  WEB_FETCH_DATA_MAX_CHARS: 10000,
  SEARX_TIMEOUT_MS: 10000,
  JINA_API_KEY: process.env.JINA_API_KEY || '',
  FIRECRAWL_API_KEY: process.env.FIRECRAWL_API_KEY || '',
  SERPER_TIMEOUT_MS: 10000,
  BRAVE_TIMEOUT_MS: 10000,

  // ═══════════════════════════════════════════════════════════════
  // 📋 Task Manager
  // ═══════════════════════════════════════════════════════════════
  TASK_MAX_SESSIONS: 50,
  TASK_DESCRIPTION_MAX_LENGTH: 500,

  // ═══════════════════════════════════════════════════════════════
  // 🔌 OpenRouter Client
  // ═══════════════════════════════════════════════════════════════
  CLIENT_CACHE_MAX_SIZE: 200, // Reduced from 500 — agent sessions rarely repeat identical requests; saves memory
  CLIENT_REQUEST_HISTORY_MAX: 50, // Reduced from 100 — further memory optimization
  CLIENT_REQUEST_HISTORY_TRIM: 25, // Reduced from 50
  CLIENT_RATE_LIMIT_DEFAULT_WAIT_MS: 1000,
  CLIENT_RATE_LIMIT_MAX_WAIT_MS: 10000,

  // ═══════════════════════════════════════════════════════════════
  // 🚀 Gateway Daemon
  // ═══════════════════════════════════════════════════════════════
  GATEWAY_PORT: parseInt(process.env.GATEWAY_PORT, 10) || 3000,
  GATEWAY_HOST: process.env.GATEWAY_HOST || '127.0.0.1', // other addresses need GATEWAY_AUTH_TOKEN
  GATEWAY_MAX_SESSIONS: parseInt(process.env.GATEWAY_MAX_SESSIONS, 10) || 10,
  GATEWAY_SESSION_TIMEOUT_MS: parseInt(process.env.GATEWAY_SESSION_TIMEOUT_MS, 10) || 30 * 60 * 1000,
  GATEWAY_AUTH_TOKEN: process.env.GATEWAY_AUTH_TOKEN || null,
  GATEWAY_CHANNELS: process.env.GATEWAY_CHANNELS || 'http',
};

/**
 * 🔌 Available Plugins
 */
export const PLUGINS = {
  WEB_SEARCH: { id: 'web', enabled: true },
  FILE_PARSER: { id: 'file-parser', enabled: true },
  RESPONSE_HEALING: { id: 'response-healing', enabled: true },
  CODE_INTERPRETER: { id: 'code-interpreter', enabled: false },
};

/**
 * 🎨 UI Configuration
 */
export const UI = {
  COLORS: {
    primary: '#00D9FF',
    secondary: '#FF006E',
    success: '#38B000',
    warning: '#FFBE0B',
    error: '#FF006E',
    info: '#3A86FF',
    muted: '#6C757D',
  },
  SPINNER_STYLE: 'dots',
};

// ═══════════════════════════════════════════════════════════════
// 🌐 Cross-Platform Configuration Paths
// ═══════════════════════════════════════════════════════════════

import { Platform } from './utils/platform.js';

/**
 * Get the OpenAgent configuration directory for the current platform
 * - Windows: %USERPROFILE%\\.openagent\\ or %APPDATA%\\openagent\\
 * - macOS: ~/.openagent/ or ~/Library/Application Support/openagent/
 * - Linux: ~/.openagent/ or $XDG_CONFIG_HOME/openagent/
 * @param {Object} options - Configuration options
 * @returns {string}
 */
export function getConfigDir(options = {}) {
  const home = os.homedir();
  
  // Allow override via OPENAGENT_HOME environment variable
  if (process.env.OPENAGENT_HOME && !options.ignoreEnv) {
    return path.resolve(process.env.OPENAGENT_HOME);
  }
  
  // Legacy: use ~/.openagent/ for backward compatibility
  const useLegacy = options.legacy !== false;
  
  if (Platform.isWindows) {
    // Windows: prefer %USERPROFILE%\\.openagent\\ (legacy)
    // Fallback to %APPDATA%\\openagent\\ (XDG-like)
    if (useLegacy) {
      return path.join(home, '.openagent');
    }
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'openagent');
  } else if (Platform.isMac) {
    // macOS: prefer ~/.openagent/ (legacy)
    // Fallback to ~/Library/Application Support/openagent/
    if (useLegacy) {
      return path.join(home, '.openagent');
    }
    return path.join(home, 'Library', 'Application Support', 'openagent');
  } else {
    // Linux: prefer ~/.openagent/ (legacy)
    // Fallback to $XDG_CONFIG_HOME/openagent/
    if (useLegacy) {
      return path.join(home, '.openagent');
    }
    const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return path.join(xdgConfigHome, 'openagent');
  }
}

/**
 * Get the data directory for OpenAgent
 * @param {Object} options - Configuration options
 * @returns {string}
 */
export function getDataDir(options = {}) {
  const configDir = getConfigDir(options);
  return path.join(configDir, 'data');
}

/**
 * Get the cache directory for OpenAgent
 * @param {Object} options - Configuration options
 * @returns {string}
 */
export function getCacheDir(_options = {}) {
  if (Platform.isWindows) {
    const temp = process.env.TEMP || process.env.TMP || 'C:\\Temp';
    return path.join(temp, 'openagent-cache');
  }
  
  // Unix: use /tmp or /var/tmp
  const tmpDir = process.env.TMPDIR || '/tmp';
  return path.join(tmpDir, 'openagent-cache');
}

/**
 * Get the sessions directory for OpenAgent
 * @param {Object} options - Configuration options
 * @returns {string}
 */
export function getSessionsDir(options = {}) {
  const configDir = getConfigDir(options);
  return path.join(configDir, 'sessions');
}

/**
 * Ensure all configuration directories exist
 * @returns {Promise<void>}
 */
export async function ensureConfigDirs() {
  const fs = await import('fs/promises');
  const dirs = [
    getConfigDir(),
    getDataDir(),
    getCacheDir(),
    getSessionsDir(),
  ];
  
  for (const dir of dirs) {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
}

export default { CONFIG, PLUGINS, UI };

/**
 * Validate critical configuration values at startup.
 * Returns an array of warning strings (empty if all OK).
 */
export function validateConfig(cfg = CONFIG) {
  const warnings = [];
  if (!cfg.API_KEY && (cfg.DEFAULT_PROVIDER || 'openrouter') === 'openrouter') warnings.push('OPENROUTER_API_KEY is not set');
  if (cfg.MAX_RETRIES < 0 || cfg.MAX_RETRIES > 10) warnings.push(`MAX_RETRIES (${cfg.MAX_RETRIES}) is outside recommended range 0-10`);
  if (cfg.TIMEOUT_MS < 5000) warnings.push(`TIMEOUT_MS (${cfg.TIMEOUT_MS}) is very low — requests may fail`);
  if (cfg.MAX_CONTEXT_TOKENS < 1000) warnings.push(`MAX_CONTEXT_TOKENS (${cfg.MAX_CONTEXT_TOKENS}) seems too low`);
  if (cfg.COMPACT_THRESHOLD < 0.3 || cfg.COMPACT_THRESHOLD > 0.95) warnings.push(`COMPACT_THRESHOLD (${cfg.COMPACT_THRESHOLD}) is outside recommended range 0.3-0.95`);
  if (cfg.DAILY_BUDGET_USD < 0) warnings.push(`DAILY_BUDGET_USD (${cfg.DAILY_BUDGET_USD}) cannot be negative`);
  if (cfg.MAX_COST_PER_REQUEST_USD < 0) warnings.push(`MAX_COST_PER_REQUEST_USD (${cfg.MAX_COST_PER_REQUEST_USD}) cannot be negative`);
  if (cfg.GATEWAY_PORT < 1 || cfg.GATEWAY_PORT > 65535) warnings.push(`GATEWAY_PORT (${cfg.GATEWAY_PORT}) is not a valid port number`);
  return warnings;
}

/**
 * 🚀 Gateway Daemon — Headless server mode for OpenAgent
 * 
 * Runs OpenAgent as an always-on service that accepts tasks from multiple
 * channels (HTTP API, Discord, Slack, Telegram, etc.) and routes them
 * to AgentSession instances via the ChannelRouter.
 * 
 * Usage:
 *   openagent --daemon
 *   openagent --daemon --port 3000
 *   openagent --daemon --channels http,discord
 *
 * Defaults are local-only: the HTTP channel binds 127.0.0.1, and binding any
 * other address requires GATEWAY_AUTH_TOKEN. Nobody can answer approval
 * prompts for daemon sessions, so they run in accept-edits unless a permission
 * mode (or full access) is chosen; anything that would need approval is denied.
 */

import chalk from '../utils/chalk-compat.js';
import { SessionPool } from './SessionPool.js';
import { ChannelRouter } from './ChannelRouter.js';
import { HttpChannel } from './channels/HttpChannel.js';
import { DEFAULT_GATEWAY_HOST, assertSafeBinding } from './security.js';
// CONFIG not needed — all config comes from options

export const DAEMON_DEFAULT_PERMISSION_MODE = 'accept-edits';

export class GatewayDaemon {
  /**
   * @param {object} options
   * @param {number} options.port - HTTP port (default: GATEWAY_PORT or 3000)
   * @param {string} options.host - Bind address (default: GATEWAY_HOST or 127.0.0.1)
   * @param {number} options.maxSessions - Max concurrent sessions
   * @param {number} options.sessionTimeoutMs - Session idle timeout
   * @param {string} options.authToken - Bearer token for HTTP API auth (required off-loopback)
   * @param {string[]|string} options.corsOrigins - Browser origins allowed to call the API (GATEWAY_CORS_ORIGINS)
   * @param {string[]} options.channels - Channel names to enable (default: ['http'])
   * @param {object} options.sessionDefaults - Default options for new sessions
   */
  constructor(options = {}) {
    const channels = options.channels || (process.env.GATEWAY_CHANNELS || 'http').split(',').map(s => s.trim()).filter(Boolean);
    const usesStdio = channels.includes('stdio');
    this.options = {
      port: options.port || parseInt(process.env.GATEWAY_PORT, 10) || 3000,
      host: options.host || process.env.GATEWAY_HOST || DEFAULT_GATEWAY_HOST,
      maxSessions: options.maxSessions || parseInt(process.env.GATEWAY_MAX_SESSIONS, 10) || 10,
      sessionTimeoutMs: options.sessionTimeoutMs || parseInt(process.env.GATEWAY_SESSION_TIMEOUT_MS, 10) || 30 * 60 * 1000,
      authToken: options.authToken || process.env.GATEWAY_AUTH_TOKEN || null,
      corsOrigins: options.corsOrigins ?? process.env.GATEWAY_CORS_ORIGINS ?? '',
      channels,
      sessionDefaults: {
        defaultPermissionMode: DAEMON_DEFAULT_PERMISSION_MODE,
        // stdout carries the stdio channel's JSON lines; keep session chatter off it
        ...(usesStdio && { verbose: false }),
        ...options.sessionDefaults,
      },
    };
    // Logs go to stderr when stdout is a protocol stream
    this._log = usesStdio ? console.error : console.log;

    this.sessionPool = new SessionPool({
      maxSessions: this.options.maxSessions,
      sessionTimeoutMs: this.options.sessionTimeoutMs,
      sessionDefaults: this.options.sessionDefaults,
    });

    this.router = new ChannelRouter({
      sessionPool: this.sessionPool,
      sessionDefaults: this.options.sessionDefaults,
    });

    this._running = false;
    this._shutdownHandler = null;
  }

  /**
   * Throw when the configuration would expose the agent without authentication.
   */
  assertSafeConfig() {
    const { channels, host, authToken } = this.options;
    if (channels.includes('http')) {
      assertSafeBinding({ host, token: authToken, name: 'gateway', tokenEnv: 'GATEWAY_AUTH_TOKEN' });
    }
  }

  /**
   * Start the gateway daemon
   */
  async start() {
    this.assertSafeConfig();
    const log = this._log;
    const sessionDefaults = this.options.sessionDefaults;
    const mode = sessionDefaults.permissionMode
      || (sessionDefaults.allowFullAccess ? 'auto' : `${sessionDefaults.defaultPermissionMode} (unless settings.json sets defaultMode)`);

    log(chalk.cyan.bold('\n🚀 OpenAgent Gateway Daemon'));
    if (this.options.channels.includes('http')) {
      log(chalk.dim(`   Listening: ${this.options.host}:${this.options.port}`));
    }
    log(chalk.dim(`   Max Sessions: ${this.options.maxSessions}`));
    log(chalk.dim(`   Session Timeout: ${this.options.sessionTimeoutMs / 1000}s`));
    log(chalk.dim(`   Channels: ${this.options.channels.join(', ')}`));
    log(chalk.dim(`   Permission mode: ${mode}`));
    if (sessionDefaults.workingDir) {
      log(chalk.dim(`   Working dir: ${sessionDefaults.workingDir}`));
    }
    if (this.options.authToken) {
      log(chalk.dim('   Auth: Bearer token enabled'));
    }
    log('');

    // Register channels
    for (const channelName of this.options.channels) {
      await this._registerChannel(channelName);
    }

    // Wire up router events for logging
    this.router.on('session_created', ({ sessionKey }) => {
      log(chalk.green(`[Gateway] Session created: ${sessionKey}`));
    });
    this.router.on('task_start', ({ sessionKey, content }) => {
      const preview = String(content ?? '').replace(/\s+/g, ' ').slice(0, 60);
      log(chalk.blue(`[Gateway] Task started: ${sessionKey} — "${preview}${preview.length >= 60 ? '...' : ''}"`));
    });
    this.router.on('task_end', ({ sessionKey, success }) => {
      const icon = success ? chalk.green('✓') : chalk.red('✗');
      log(`${icon} [Gateway] Task ended: ${sessionKey}`);
    });
    this.router.on('channel_error', ({ name, error }) => {
      console.error(chalk.red(`[Gateway] Channel error [${name}]: ${error}`));
    });

    // Start the router (starts all channels)
    await this.router.start();
    this._running = true;

    // Register graceful shutdown
    this._shutdownHandler = () => this.stop();
    process.on('SIGINT', this._shutdownHandler);
    process.on('SIGTERM', this._shutdownHandler);

    log(chalk.green.bold('\n✅ Gateway is running. Press Ctrl+C to stop.\n'));

    // Print status periodically
    this._statusTimer = setInterval(() => {
      const status = this.router.getStatus();
      const active = status.sessions.activeSessions;
      if (active > 0) {
        log(chalk.dim(`[Gateway] Active sessions: ${active}/${status.sessions.maxSessions}`));
      }
    }, 30000);
    if (this._statusTimer.unref) this._statusTimer.unref();
  }

  /**
   * Stop the gateway daemon
   */
  async stop() {
    if (!this._running) return;
    this._running = false;

    this._log(chalk.yellow('\n🛑 Shutting down gateway...'));

    if (this._statusTimer) {
      clearInterval(this._statusTimer);
    }

    if (this._shutdownHandler) {
      process.off('SIGINT', this._shutdownHandler);
      process.off('SIGTERM', this._shutdownHandler);
    }

    await this.router.stop();
    this._log(chalk.green('✅ Gateway stopped.\n'));
  }

  /**
   * Register a channel by name
   * @private
   */
  async _registerChannel(channelName) {
    switch (channelName) {
      case 'http': {
        const httpChannel = new HttpChannel({
          port: this.options.port,
          host: this.options.host,
          authToken: this.options.authToken,
          corsOrigins: this.options.corsOrigins,
          log: this._log,
        });
        this.router.registerChannel(httpChannel);
        break;
      }

      case 'stdio': {
        // Dynamic import to avoid circular deps
        const { StdioChannel } = await import('./channels/StdioChannel.js');
        this.router.registerChannel(new StdioChannel());
        break;
      }

      // Future channels:
      // case 'discord': {
      //   const { DiscordChannel } = await import('./channels/DiscordChannel.js');
      //   this.router.registerChannel(new DiscordChannel(this.options.discord || {}));
      //   break;
      // }
      // case 'slack': { ... }
      // case 'telegram': { ... }

      default:
        console.warn(chalk.yellow(`[Gateway] Unknown channel: ${channelName} (skipping)`));
    }
  }

  /**
   * Get daemon status
   */
  getStatus() {
    return {
      running: this._running,
      options: {
        host: this.options.host,
        port: this.options.port,
        maxSessions: this.options.maxSessions,
        channels: this.options.channels,
      },
      router: this.router.getStatus(),
    };
  }
}

export default GatewayDaemon;

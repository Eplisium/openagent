/**
 * 📱 Companion Server — WebSocket server for companion apps
 * 
 * Provides real-time bidirectional communication between OpenAgent and
 * companion apps (desktop menu bar, mobile apps, browser extensions).
 * 
 * Protocol: CompanionProtocol (state sync, control plane, file watching)
 *
 * Listens on 127.0.0.1 by default. Other addresses need a token
 * (OPENAGENT_COMPANION_TOKEN; clients send "Authorization: Bearer <token>" or
 * ?token=). Browsers ignore CORS for WebSockets, so handshakes carrying an
 * Origin are refused unless it is listed in OPENAGENT_COMPANION_ORIGINS.
 */

import http from 'http';
import { EventEmitter } from 'events';
import { WsSink } from './WsSink.js';
import {
  DEFAULT_GATEWAY_HOST, assertSafeBinding, bearerTokenMatches, isOriginAllowed, normalizeOrigins, secretMatches,
} from './security.js';

// Try to import ws — it's an optional dependency
let WebSocketServer = null;
try {
  const ws = await import('ws');
  WebSocketServer = ws.WebSocketServer;
} catch {
  // ws not installed — companion server won't work
}

export class CompanionServer extends EventEmitter {
  /**
   * @param {object} options
   * @param {number} options.port - WebSocket port (default: 3200)
   * @param {string} [options.host] - Bind address (default: 127.0.0.1)
   * @param {string} [options.authToken] - Required for non-loopback hosts (OPENAGENT_COMPANION_TOKEN)
   * @param {string[]|string} [options.allowedOrigins] - Browser origins allowed to connect (OPENAGENT_COMPANION_ORIGINS)
   * @param {import('../agent/AgentSession.js').AgentSession} options.session - Session to attach
   */
  constructor(options = {}) {
    super();
    this.port = options.port || 3200;
    this.host = options.host || DEFAULT_GATEWAY_HOST;
    this.authToken = options.authToken || process.env.OPENAGENT_COMPANION_TOKEN || null;
    this.allowedOrigins = normalizeOrigins(options.allowedOrigins ?? process.env.OPENAGENT_COMPANION_ORIGINS ?? '');
    this.session = options.session || null;
    this.server = null;
    this.wss = null;
    this.wsSink = new WsSink();
    this._running = false;
    this._stateInterval = null;
    this.lastModel = null;
    this.lastDuration = null;
    this.lastToolCount = 0;
    this._activeToolStarts = new Map();
    this._restoreAgentEvents = null;
  }

  /**
   * Start the companion server
   */
  async start() {
    assertSafeBinding({ host: this.host, token: this.authToken, name: 'companion server', tokenEnv: 'OPENAGENT_COMPANION_TOKEN' });
    if (!WebSocketServer) {
      throw new Error('Companion server requires the "ws" package. Install with: npm install ws');
    }

    return new Promise((resolve, reject) => {
      this.server = http.createServer();
      this.wss = new WebSocketServer({
        server: this.server,
        verifyClient: ({ origin, req }) => this._verifyClient(origin, req),
      });

      this.wss.on('connection', (ws, req) => {
        this._handleConnection(ws, req);
      });

      this.server.listen(this.port, this.host, () => {
        this._running = true;
        console.log(`[Companion] Server started on ${this.host}:${this.port}`);
        resolve();
      });

      this.server.on('error', reject);
    });
  }

  /**
   * Accept a WebSocket handshake? Refuses browser pages from other origins
   * and, when a token is configured, clients that don't present it.
   * @private
   */
  _verifyClient(origin, req) {
    if (origin && !isOriginAllowed(origin, this.allowedOrigins)) return false;
    if (!this.authToken) return true;
    const url = new URL(req?.url || '/', 'http://localhost');
    return bearerTokenMatches(req?.headers?.authorization, this.authToken)
      || secretMatches(url.searchParams.get('token'), this.authToken);
  }

  /**
   * Stop the companion server
   */
  async stop() {
    this._running = false;

    if (this._stateInterval) {
      clearInterval(this._stateInterval);
      this._stateInterval = null;
    }

    await this.wsSink.close();
    this._restoreAgentEvents?.();
    this._restoreAgentEvents = null;

    if (this.wss) {
      this.wss.close();
    }

    if (this.server) {
      return new Promise((resolve) => {
        this.server.close(() => resolve());
      });
    }
  }

  /**
   * Attach a session to the companion server
   * @param {import('../agent/AgentSession.js').AgentSession} session
   */
  attachSession(session) {
    this._restoreAgentEvents?.();
    this._restoreAgentEvents = null;
    this.session = session;

    // Wire agent callbacks to companion
    if (session.agent) {
      const agent = session.agent;

      // Override callbacks to also emit to companion
      const origOnToolStart = agent.onToolStart;
      const origOnToolEnd = agent.onToolEnd;
      const origOnResponse = agent.onResponse;
      const origOnContentDelta = agent.onContentDelta;

      agent.onToolStart = (tool, args) => {
        if (origOnToolStart) origOnToolStart(tool, args);
        this.lastToolCount++;
        this._activeToolStarts.set(tool, Date.now());
        this.wsSink.writeEvent('tool_start', { tool, args });
        this.wsSink.writeEvent('tool_progress', { tool, status: 'started', args });
      };

      agent.onToolEnd = (tool, result) => {
        if (origOnToolEnd) origOnToolEnd(tool, result);
        const startedAt = this._activeToolStarts.get(tool);
        this._activeToolStarts.delete(tool);
        this.lastDuration = startedAt ? Date.now() - startedAt : this.lastDuration;
        this.wsSink.writeEvent('tool_end', { tool, result, success: !result?.error });
        this.wsSink.writeEvent('tool_progress', { tool, status: result?.error ? 'failed' : 'completed', result });
      };

      agent.onResponse = (response) => {
        if (origOnResponse) origOnResponse(response);
        this.lastModel = agent.model || this.lastModel;
        this.wsSink.write('response', { type: 'response', content: response });
      };

      this._restoreAgentEvents = () => {
        if (agent.onToolStart === this._restoreAgentEvents?.wrappedOnToolStart) agent.onToolStart = origOnToolStart;
        if (agent.onToolEnd === this._restoreAgentEvents?.wrappedOnToolEnd) agent.onToolEnd = origOnToolEnd;
        if (agent.onResponse === this._restoreAgentEvents?.wrappedOnResponse) agent.onResponse = origOnResponse;
        if (agent.onContentDelta === this._restoreAgentEvents?.wrappedOnContentDelta) agent.onContentDelta = origOnContentDelta;
      };
      this._restoreAgentEvents.wrappedOnToolStart = agent.onToolStart;
      this._restoreAgentEvents.wrappedOnToolEnd = agent.onToolEnd;
      this._restoreAgentEvents.wrappedOnResponse = agent.onResponse;
      this._restoreAgentEvents.wrappedOnContentDelta = agent.onContentDelta;
    }

    // Start periodic state sync
    if (this._stateInterval) clearInterval(this._stateInterval);
    this._stateInterval = setInterval(() => {
      this._broadcastState();
    }, 5000);
    if (this._stateInterval.unref) this._stateInterval.unref();
  }

  /**
   * Handle a new WebSocket connection
   * @private
   */
  _handleConnection(ws, req) {
    const url = new URL(req.url || '/', 'http://localhost');
    const format = url.searchParams.get('format') === 'html' ? 'html' : 'ansi';
    this.wsSink.addClient(ws, { format });

    const clientIp = req.socket.remoteAddress;
    console.log(`[Companion] Client connected: ${clientIp}`);

    // Send initial state
    this._sendState(ws);

    // Handle incoming control messages
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        this._handleControlMessage(msg, ws);
      } catch {
        // Invalid JSON — ignore
      }
    });

    ws.on('close', () => {
      console.log(`[Companion] Client disconnected: ${clientIp}`);
    });

    this.emit('client_connected', { ip: clientIp });
  }

  /**
   * Handle a control message from a companion client
   * @private
   */
  _handleControlMessage(msg, ws) {
    if (!this.session) return;

    switch (msg.type) {
      case 'pause':
        if (this.session.agent) this.session.agent.abort();
        if (this.session.subagentManager) this.session.subagentManager.abort();
        this.wsSink.writeEvent('state', { status: 'paused' });
        break;

      case 'inject':
        if (msg.data?.message && this.session.agent) {
          // Queue a message for the agent
          this.emit('inject_message', { message: msg.data.message });
        }
        break;

      case 'change_model':
        if (msg.data?.model) {
          this.emit('change_model', { model: msg.data.model });
        }
        break;

      case 'watch_file':
        if (msg.data?.path) {
          this.emit('watch_file', { path: msg.data.path });
        }
        break;

      case 'unwatch_file':
        if (msg.data?.path) {
          this.emit('unwatch_file', { path: msg.data.path });
        }
        break;

      case 'get_state':
        this._sendState(ws);
        break;

      default:
        this.emit('control', msg);
    }
  }

  /**
   * Send current state to a specific client
   * @private
   */
  _sendState(ws) {
    const state = this._getState();
    try {
      ws.send(JSON.stringify({ type: 'state', data: state, timestamp: new Date().toISOString() }));
    } catch { /* ignore */ }
  }

  /**
   * Broadcast state to all clients
   * @private
   */
  _broadcastState() {
    const state = this._getState();
    this.wsSink.writeEvent('state', state);
  }

  /**
   * Get current session state
   * @private
   */
  _getState() {
    if (!this.session) {
      return { status: 'no_session' };
    }

    const agent = this.session.agent;
    const contextStats = agent?.getContextStats?.();
    return {
      sessionId: this.session.sessionId,
      status: agent?.state || 'unknown',
      model: agent?.model || 'unknown',
      lastModel: this.lastModel || agent?.model || 'unknown',
      lastDuration: this.lastDuration,
      lastToolCount: this.lastToolCount,
      workingDir: this.session.workingDir,
      contextPercent: contextStats?.percent ?? agent?.getContextUsagePercent?.() ?? 0,
      stats: agent?.stats || {},
      connectedClients: this.wsSink.clientCount,
    };
  }

  /**
   * Get server status
   */
  getStatus() {
    return {
      running: this._running,
      host: this.host,
      port: this.port,
      clients: this.wsSink.clientCount,
      sessionAttached: Boolean(this.session),
    };
  }
}

export default CompanionServer;

/**
 * Gateway exposure: loopback by default, a token for anything else, no
 * requests from foreign browser origins or rebinding hosts, SSE events only
 * for the subscribed session, one task at a time per session, and busy
 * sessions are never evicted.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  assertSafeBinding,
  bearerTokenMatches,
  hostnameOf,
  isLoopbackHost,
  isOriginAllowed,
  normalizeOrigins,
  secretMatches,
} from '../../src/gateway/security.js';
import { HttpChannel, ALL_SESSIONS } from '../../src/gateway/channels/HttpChannel.js';
import { GatewayDaemon, DAEMON_DEFAULT_PERMISSION_MODE } from '../../src/gateway/GatewayDaemon.js';
import { ChannelRouter } from '../../src/gateway/ChannelRouter.js';
import { SessionPool } from '../../src/gateway/SessionPool.js';
import { CompanionServer } from '../../src/gateway/CompanionServer.js';

/** Clear env vars for the duration of each test in the current describe block. */
function isolateEnv(keys) {
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe('security helpers', () => {
  it('recognises loopback hosts only', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.5', 'example.com', '127.0.0.1.evil.com', '', undefined]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  it('takes the hostname from a Host header', () => {
    expect(hostnameOf('localhost:3000')).toBe('localhost');
    expect(hostnameOf('[::1]:3000')).toBe('[::1]');
    expect(hostnameOf('Evil.Example.com')).toBe('evil.example.com');
  });

  it('normalizes allow-listed origins and matches them exactly', () => {
    const allowed = normalizeOrigins(' https://App.example.com/ ,http://localhost:5173,,https://app.example.com');
    expect(allowed).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(isOriginAllowed('https://app.example.com', allowed)).toBe(true);
    expect(isOriginAllowed('https://app.example.com.evil.test', allowed)).toBe(false);
    expect(isOriginAllowed('null', allowed)).toBe(false);
    expect(isOriginAllowed('https://anything.test', normalizeOrigins(['*']))).toBe(true);
    expect(normalizeOrigins(undefined)).toEqual([]);
  });

  it('compares secrets and bearer tokens', () => {
    expect(secretMatches('s3cret', 's3cret')).toBe(true);
    expect(secretMatches('s3cre', 's3cret')).toBe(false);
    expect(secretMatches(undefined, 's3cret')).toBe(false);
    expect(secretMatches('', '')).toBe(false);
    expect(bearerTokenMatches('Bearer s3cret', 's3cret')).toBe(true);
    expect(bearerTokenMatches('bearer   s3cret', 's3cret')).toBe(true);
    expect(bearerTokenMatches('Basic s3cret', 's3cret')).toBe(false);
    expect(bearerTokenMatches(undefined, 's3cret')).toBe(false);
  });

  it('refuses non-loopback bindings without a token', () => {
    const check = (host, token) => () => assertSafeBinding({ host, token, name: 'gateway', tokenEnv: 'GATEWAY_AUTH_TOKEN' });
    expect(check('0.0.0.0', null)).toThrow(/Refusing to start the gateway on 0\.0\.0\.0.*Set GATEWAY_AUTH_TOKEN/);
    expect(check('192.168.1.5', '')).toThrow(/Refusing/);
    expect(check('0.0.0.0', 'token')).not.toThrow();
    expect(check('127.0.0.1', null)).not.toThrow();
    expect(check('localhost', null)).not.toThrow();
  });
});

describe('HttpChannel', () => {
  const make = (config = {}) => {
    const channel = new HttpChannel({ log: () => {}, ...config });
    const messages = [];
    channel.onMessage(message => messages.push(message));
    return { channel, messages };
  };

  const postTask = (channel, body, headers = {}) => channel.app.request('/api/task', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  it('binds to 127.0.0.1 by default', () => {
    expect(make().channel.host).toBe('127.0.0.1');
  });

  it('refuses browser origins that are not allow-listed, including preflight-free text/plain posts', async () => {
    const { channel, messages } = make();
    const res = await postTask(channel, { message: 'delete everything' }, { origin: 'https://evil.example.com' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Origin not allowed' });

    const plain = await postTask(channel, { message: 'x' }, { origin: 'https://evil.example.com', 'content-type': 'text/plain' });
    expect(plain.status).toBe(403);
    expect(messages).toEqual([]);
  });

  it('serves allow-listed origins with CORS headers', async () => {
    const { channel } = make({ corsOrigins: 'https://app.example.com' });
    const res = await channel.app.request('/api/health', { headers: { origin: 'https://app.example.com' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const preflight = await channel.app.request('/api/task', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('refuses foreign Host names on an unauthenticated loopback server (DNS rebinding)', async () => {
    const { channel } = make();
    expect((await channel.app.request('http://evil.example.com:3000/api/health')).status).toBe(403);
    expect((await channel.app.request('http://localhost:3000/api/health')).status).toBe(200);
    expect((await channel.app.request('http://127.0.0.1:3000/api/health')).status).toBe(200);
  });

  it('requires the bearer token when one is configured', async () => {
    const { channel } = make({ authToken: 'tok-123' });
    const health = (headers, url = '/api/health') => channel.app.request(url, { headers });
    expect((await health({})).status).toBe(401);
    expect((await health({ authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await health({ authorization: 'Bearer tok-123' })).status).toBe(200);
    // Token-protected servers may sit behind a proxy with any Host name
    expect((await health({ authorization: 'Bearer tok-123' }, 'http://agent.internal/api/health')).status).toBe(200);
  });

  it('validates the task body', async () => {
    const { channel, messages } = make();
    expect((await postTask(channel, 'not json')).status).toBe(400);
    expect((await postTask(channel, {})).status).toBe(400);
    expect((await postTask(channel, { message: '   ' })).status).toBe(400);
    expect((await postTask(channel, { message: 42 })).status).toBe(400);
    for (const sessionId of ['   ', ALL_SESSIONS, 7, 'x'.repeat(201)]) {
      expect((await postTask(channel, { message: 'hi', sessionId })).status).toBe(400);
    }
    expect(messages).toEqual([]);
  });

  it('accepts a task under an unguessable session id unless the client names one', async () => {
    const { channel, messages } = make();
    const first = await (await postTask(channel, { message: 'hello', model: 'm/x' })).json();
    expect(first.accepted).toBe(true);
    expect(first.sessionId).toMatch(/^http-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(messages[0]).toEqual({
      channelName: 'http', targetId: first.sessionId, content: 'hello', metadata: { model: 'm/x', source: 'http-api' },
    });

    expect((await (await postTask(channel, { message: 'again', sessionId: 'my-session' })).json()).sessionId).toBe('my-session');
    expect((await (await postTask(channel, { message: 'new', sessionId: '' })).json()).sessionId).toMatch(/^http-/);
  });

  it("streams a session's events only to its subscribers and to sessionId=* clients", async () => {
    const { channel } = make();
    const client = (id, targetId) => {
      const written = [];
      const entry = {
        id, targetId, format: 'structured', pendingBytes: 0, droppedContentDeltas: 0, writeChain: Promise.resolve(), heartbeatTimer: null,
        stream: { writeSSE: async payload => { written.push(JSON.parse(payload.data)); }, write: async () => {} },
        written,
      };
      channel.sseClients.set(id, entry);
      return entry;
    };
    const own = client('sse-1', 'http-abc');
    const other = client('sse-2', 'http-xyz');
    const unscoped = client('sse-3', null);
    const firehose = client('sse-4', ALL_SESSIONS);

    await channel.sendMessage('http-abc', 'secret result');
    expect(own.written.map(e => e.content)).toEqual(['secret result']);
    expect(firehose.written.map(e => e.content)).toEqual(['secret result']);
    expect(other.written).toEqual([]);
    expect(unscoped.written).toEqual([]);

    // Events that aren't tied to a session still reach everyone
    expect(channel._clientMatchesTarget(unscoped, null)).toBe(true);
    expect(channel._clientMatchesTarget(other, null)).toBe(true);
  });
});

describe('GatewayDaemon defaults', () => {
  isolateEnv([
    'GATEWAY_HOST', 'GATEWAY_PORT', 'GATEWAY_AUTH_TOKEN', 'GATEWAY_CORS_ORIGINS', 'GATEWAY_CHANNELS',
    'GATEWAY_MAX_SESSIONS', 'GATEWAY_SESSION_TIMEOUT_MS',
  ]);

  it('listens on loopback and runs sessions in accept-edits by default', () => {
    const daemon = new GatewayDaemon();
    expect(DAEMON_DEFAULT_PERMISSION_MODE).toBe('accept-edits');
    expect(daemon.options).toMatchObject({ host: '127.0.0.1', port: 3000, channels: ['http'], authToken: null });
    expect(daemon.options.sessionDefaults.defaultPermissionMode).toBe('accept-edits');
    expect(daemon.router.sessionDefaults).toBe(daemon.options.sessionDefaults);
    expect(() => daemon.assertSafeConfig()).not.toThrow();
  });

  it('refuses to expose the HTTP channel without a token', async () => {
    const daemon = new GatewayDaemon({ host: '0.0.0.0' });
    expect(() => daemon.assertSafeConfig()).toThrow(/GATEWAY_AUTH_TOKEN/);
    await expect(daemon.start()).rejects.toThrow(/Refusing to start the gateway on 0\.0\.0\.0/);
    expect(daemon.getStatus().running).toBe(false);

    expect(() => new GatewayDaemon({ host: '0.0.0.0', authToken: 'tok' }).assertSafeConfig()).not.toThrow();
    expect(() => new GatewayDaemon({ host: '0.0.0.0', channels: ['stdio'] }).assertSafeConfig()).not.toThrow();
  });

  it('reads host, token and origins from the environment', () => {
    process.env.GATEWAY_HOST = '0.0.0.0';
    process.env.GATEWAY_AUTH_TOKEN = 'env-token';
    process.env.GATEWAY_CORS_ORIGINS = 'https://app.example.com';
    const daemon = new GatewayDaemon();
    expect(daemon.options).toMatchObject({ host: '0.0.0.0', authToken: 'env-token', corsOrigins: 'https://app.example.com' });
    expect(() => daemon.assertSafeConfig()).not.toThrow();
  });

  it('keeps stdout clean for the stdio channel and lets callers override session defaults', () => {
    const daemon = new GatewayDaemon({ channels: ['stdio'], sessionDefaults: { defaultPermissionMode: 'plan', workingDir: 'w' } });
    expect(daemon.options.sessionDefaults).toEqual({ defaultPermissionMode: 'plan', verbose: false, workingDir: 'w' });
    expect(daemon._log).toBe(console.error);
  });
});

class FakeAdapter extends EventEmitter {
  constructor(name = 'fake') {
    super();
    this.name = name;
    this.sent = [];
    this.events = [];
  }
  onMessage(handler) { this.on('message', handler); }
  receive(targetId, content, metadata = {}) { this.emit('message', { channelName: this.name, targetId, content, metadata }); }
  async start() {}
  async stop() {}
  async sendMessage(targetId, content, metadata) { this.sent.push({ targetId, content, metadata }); }
  async sendEvent(targetId, type, data) { this.events.push({ targetId, type, data }); }
  getInfo() { return { name: this.name }; }
}

/** Session pool stand-in that records calls; sessions run `run(content)`. */
function fakePool(run = async content => ({ response: `echo: ${content}` })) {
  const sessions = new Map();
  return {
    calls: [],
    busy: new Map(),
    fail: null,
    async getOrCreate(key, options, flags) {
      this.calls.push({ key, options, flags });
      if (this.fail) throw new Error(this.fail);
      let session = sessions.get(key);
      const created = !session;
      if (!session) {
        session = { sessionId: `s-${key}`, agent: {}, run: vi.fn(run) };
        sessions.set(key, session);
      }
      if (flags?.busy) this.busy.set(key, true);
      return { session, created };
    },
    setBusy(key, busy) { this.busy.set(key, busy); },
    start() {},
    async stop() {},
    getStats() { return {}; },
  };
}

function makeRouter(pool, options = {}) {
  const router = new ChannelRouter({ sessionPool: pool, ...options });
  const adapter = new FakeAdapter();
  router.registerChannel(adapter);
  return { router, adapter };
}

describe('ChannelRouter', () => {
  it('runs a task in a busy-marked session and replies through the same channel', async () => {
    const pool = fakePool();
    const { router, adapter } = makeRouter(pool, { sessionDefaults: { workingDir: 'w', defaultPermissionMode: 'accept-edits' } });
    const starts = [];
    router.on('task_start', event => starts.push(event));
    const ended = new Promise((resolve) => { router.once('task_end', resolve); });

    adapter.receive('t1', 'hello there', { model: ' m/x ' });
    expect(await ended).toMatchObject({ sessionKey: 'fake:t1', success: true });

    expect(starts).toEqual([{ sessionKey: 'fake:t1', channelName: 'fake', targetId: 't1', content: 'hello there' }]);
    expect(pool.calls[0]).toEqual({
      key: 'fake:t1',
      options: { workingDir: 'w', defaultPermissionMode: 'accept-edits', model: 'm/x', channelContext: { type: 'fake', id: 't1' } },
      flags: { busy: true },
    });
    expect(pool.busy.get('fake:t1')).toBe(false);
    expect(adapter.sent).toEqual([expect.objectContaining({ targetId: 't1', content: 'echo: hello there' })]);
  });

  it('runs one task at a time per conversation, in arrival order', async () => {
    let active = 0;
    let maxActive = 0;
    const order = [];
    const pool = fakePool(async (content) => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      order.push(content);
      active--;
      return { response: content };
    });
    const { router, adapter } = makeRouter(pool);
    let ends = 0;
    const done = new Promise((resolve) => { router.on('task_end', () => { if (++ends === 3) resolve(); }); });

    adapter.receive('t1', 'one');
    adapter.receive('t1', 'two');
    adapter.receive('t1', 'three');
    await done;
    expect(order).toEqual(['one', 'two', 'three']);
    expect(maxActive).toBe(1);
  });

  it('does not hold up other conversations', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const pool = fakePool(async (content) => {
      if (content === 'slow') await gate;
      return { response: content };
    });
    const { router, adapter } = makeRouter(pool);
    const ends = [];
    router.on('task_end', event => ends.push(event.sessionKey));

    adapter.receive('a', 'slow');
    adapter.receive('b', 'fast');
    await vi.waitFor(() => expect(ends).toEqual(['fake:b']));
    release();
    await vi.waitFor(() => expect(ends).toEqual(['fake:b', 'fake:a']));
  });

  it('reports a session that cannot start back to the client', async () => {
    const pool = fakePool();
    pool.fail = 'All 10 sessions are busy; try again when a task finishes';
    const { router, adapter } = makeRouter(pool);
    const ended = new Promise((resolve) => { router.once('task_end', resolve); });

    adapter.receive('t1', 'hi');
    expect(await ended).toMatchObject({ success: false, error: pool.fail });
    expect(adapter.sent).toEqual([expect.objectContaining({ content: `Error: ${pool.fail}` })]);
    expect(pool.busy.has('fake:t1')).toBe(false);
  });

  it('turns a failing channel into a channel_error instead of an unhandled rejection', async () => {
    const pool = fakePool();
    const { router, adapter } = makeRouter(pool);
    adapter.sendMessage = async () => { throw new Error('socket closed'); };
    const failed = new Promise((resolve) => { router.once('channel_error', resolve); });

    adapter.receive('t1', 'hi');
    expect(await failed).toEqual({ name: 'fake', error: 'socket closed' });
    await vi.waitFor(() => expect(pool.busy.get('fake:t1')).toBe(false));
  });
});

describe('SessionPool', () => {
  const fakeSession = () => ({ agent: { abort: vi.fn() }, subagentManager: { abort: vi.fn() }, destroy: vi.fn() });
  const seed = (pool, entries) => {
    for (const [key, extra] of Object.entries(entries)) {
      pool.sessions.set(key, { session: fakeSession(), lastUsed: 0, created: 0, ...extra });
    }
  };

  it('refuses a new session when every session is busy', async () => {
    const pool = new SessionPool({ maxSessions: 2 });
    seed(pool, { a: { busy: true, lastUsed: 1 }, b: { busy: true, lastUsed: 2 } });
    await expect(pool.getOrCreate('c')).rejects.toThrow(/All 2 sessions are busy/);
    expect(pool.keys()).toEqual(['a', 'b']);
  });

  it('evicts the least recently used idle session and destroys it', () => {
    const pool = new SessionPool({ maxSessions: 2 });
    seed(pool, { a: { busy: true, lastUsed: 1 }, b: { lastUsed: 5 }, c: { lastUsed: 3 } });
    const evicted = pool.sessions.get('c').session;

    expect(pool._evictLRU()).toBe(true);
    expect(pool.keys()).toEqual(['a', 'b']);
    expect(evicted.agent.abort).toHaveBeenCalled();
    expect(evicted.subagentManager.abort).toHaveBeenCalled();
    expect(evicted.destroy).toHaveBeenCalled();
  });

  it('times out idle sessions but never busy ones', () => {
    const pool = new SessionPool({ sessionTimeoutMs: 1000 });
    const old = Date.now() - 5000;
    seed(pool, { idle: { lastUsed: old }, working: { lastUsed: old, busy: true }, fresh: { lastUsed: Date.now() } });
    pool._cleanup();
    expect(pool.keys().sort()).toEqual(['fresh', 'working']);
  });

  it('marks a session busy when it is acquired for a task', async () => {
    const pool = new SessionPool();
    seed(pool, { a: {} });
    const { session, created } = await pool.getOrCreate('a', {}, { busy: true });
    expect(created).toBe(false);
    expect(session).toBe(pool.sessions.get('a').session);
    expect(pool.sessions.get('a').busy).toBe(true);

    pool.setBusy('a', false);
    expect(pool.sessions.get('a').busy).toBe(false);
  });

  it('destroys every session on stop', async () => {
    const pool = new SessionPool();
    seed(pool, { a: {}, b: { busy: true } });
    const sessions = [...pool.sessions.values()].map(entry => entry.session);
    await pool.stop();
    expect(pool.keys()).toEqual([]);
    for (const session of sessions) expect(session.destroy).toHaveBeenCalled();
  });
});

describe('CompanionServer exposure', () => {
  isolateEnv(['OPENAGENT_COMPANION_TOKEN', 'OPENAGENT_COMPANION_ORIGINS']);
  const req = (url = '/', headers = {}) => ({ url, headers });

  it('binds to loopback by default and refuses other hosts without a token', async () => {
    expect(new CompanionServer().host).toBe('127.0.0.1');
    await expect(new CompanionServer({ host: '0.0.0.0' }).start()).rejects.toThrow(/OPENAGENT_COMPANION_TOKEN/);
  });

  it('accepts only allow-listed browser origins', () => {
    const companion = new CompanionServer({ allowedOrigins: 'https://app.example.com' });
    expect(companion._verifyClient(undefined, req())).toBe(true); // not a browser
    expect(companion._verifyClient('https://app.example.com', req())).toBe(true);
    expect(companion._verifyClient('https://evil.example.com', req())).toBe(false);
    expect(new CompanionServer()._verifyClient('https://evil.example.com', req())).toBe(false);
  });

  it('requires the token from clients when one is set', () => {
    const companion = new CompanionServer({ authToken: 'tok' });
    expect(companion._verifyClient(undefined, req())).toBe(false);
    expect(companion._verifyClient(undefined, req('/', { authorization: 'Bearer tok' }))).toBe(true);
    expect(companion._verifyClient(undefined, req('/?token=tok&format=html'))).toBe(true);
    expect(companion._verifyClient(undefined, req('/?token=nope'))).toBe(false);
  });

  it('reads the token and origins from the environment', () => {
    process.env.OPENAGENT_COMPANION_TOKEN = 'env-tok';
    process.env.OPENAGENT_COMPANION_ORIGINS = 'https://a.example.com, https://b.example.com/';
    const companion = new CompanionServer();
    expect(companion.authToken).toBe('env-tok');
    expect(companion.allowedOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
  });
});

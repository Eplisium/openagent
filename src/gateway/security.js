/**
 * Network exposure checks shared by the gateway HTTP channel and the companion server.
 *
 * Both servers can drive an agent that edits files and runs commands, so they
 * listen on loopback by default, require a token for any other address, and
 * refuse browser origins that weren't allow-listed (a web page can reach a
 * localhost server; DNS rebinding can even make it look same-origin).
 */

import { timingSafeEqual } from 'node:crypto';

export const DEFAULT_GATEWAY_HOST = '127.0.0.1';

/** True for bind addresses / host names that only this machine can reach. */
export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return value === 'localhost' || value === '::1' || /^127(\.\d{1,3}){3}$/.test(value);
}

/** "localhost:3000" → "localhost", "[::1]:3000" → "[::1]". */
export function hostnameOf(hostHeader) {
  const value = String(hostHeader || '').trim().toLowerCase();
  if (value.startsWith('[')) return value.slice(0, value.indexOf(']') + 1);
  return value.split(':')[0];
}

/** Allow-listed browser origins from an array or a comma-separated string. */
export function normalizeOrigins(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(list.map(origin => String(origin).trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean))];
}

/** Exact-match check against normalizeOrigins() output ('*' allows any origin). */
export function isOriginAllowed(origin, allowed = []) {
  const normalized = String(origin || '').trim().replace(/\/+$/, '').toLowerCase();
  return allowed.includes('*') || allowed.includes(normalized);
}

/** Constant-time comparison of a presented secret with the expected one. */
export function secretMatches(presented, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(presented ?? ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when an Authorization header carries `Bearer <token>`. */
export function bearerTokenMatches(authHeader, token) {
  const match = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim());
  return Boolean(match) && secretMatches(match[1], token);
}

/**
 * Throw when a server would be reachable from other machines without a token.
 * @param {{host: string, token?: string|null, name: string, tokenEnv: string}} options
 */
export function assertSafeBinding({ host, token, name, tokenEnv }) {
  if (!token && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing to start the ${name} on ${host} without authentication: anyone who can reach it could drive the agent on this machine. `
      + `Set ${tokenEnv}, or use --host 127.0.0.1 for local-only access.`
    );
  }
}

// Read-only access for TRMNL, whose servers fetch URLs but can't log in.
//
// A GET or HEAD for /trmnl/<TRMNL_TOKEN>/<path> is served as /<path>, as if
// logged in, so TRMNL can poll any page or file: /trmnl/<token>/now?embed,
// /trmnl/<token>/graphs/weight.svg, and so on. A public proxy (a Tailscale
// Funnel node) can then expose /trmnl/ alone. The token is the only
// protection, so it must be long and random; everything else under /trmnl/,
// including a wrong token or another method, gets a 404.
import crypto from 'crypto';
import { CONSOLE_PATH } from './web-console.js';

export const TRMNL_TOKEN_ENV = 'TRMNL_TOKEN';
export const TRMNL_PREFIX = '/trmnl';

// Shorter tokens are refused, so a placeholder like "changeme" never works.
export const MIN_TOKEN_LENGTH = 24;

// Never reachable this way: the web console, and logging in or out.
const BLOCKED_PREFIXES = [CONSOLE_PATH, '/auth'];

/** The configured token, or '' when it's missing or too short to be safe. */
export function configuredToken(env = process.env) {
  const token = (env[TRMNL_TOKEN_ENV] || '').trim();
  return token.length >= MIN_TOKEN_LENGTH ? token : '';
}

/** True when the token from the URL matches the configured one. */
export function trmnlTokenMatches(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  // Compare digests: timingSafeEqual needs equal lengths, and a length
  // mismatch then takes the same time as any other miss.
  const digest = (value) => crypto.createHash('sha256').update(value, 'utf8').digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

/**
 * Decide a request under /trmnl/.
 * @param {string} method
 * @param {string} url - the URL below /trmnl, e.g. "/<token>/now?embed"
 * @param {string} expectedToken - configuredToken(), '' when unset
 * @returns {string|null} the URL to serve instead, or null for a 404
 */
export function trmnlTarget(method, url, expectedToken) {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const match = /^\/([^/?#]+)(\/[^?#]*)?(\?.*)?$/.exec(url || '');
  if (!match) return null;
  const [, token, rest = '/', query = ''] = match;
  if (!trmnlTokenMatches(token, expectedToken)) return null;

  let pathname;
  try {
    pathname = new URL(rest, 'http://x').pathname; // resolves ./ and ../
  } catch {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return null;
  }
  if (BLOCKED_PREFIXES.some((prefix) => decoded === prefix || decoded.startsWith(`${prefix}/`))) {
    return null;
  }
  return pathname + query;
}

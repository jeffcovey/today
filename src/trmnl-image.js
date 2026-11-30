// A PNG of a vault page for a TRMNL e-ink display.
//
// TRMNL's servers fetch images from the public internet and refuse private
// addresses, so they can't load the tailnet-only web UI. Instead,
// bin/trmnl-render (a scheduler job) screenshots the page at the panel's size
// into .data/trmnl/, and the web server serves that one file, without a login,
// at /trmnl/<TRMNL_IMAGE_TOKEN>/now.png. A public proxy (a Tailscale Funnel
// node) can then expose /trmnl/ alone. The token in the path is the only
// protection, so it should be long and random, and the route answers 404 to
// anything else so it doesn't confirm that it exists.
import crypto from 'crypto';
import path from 'path';

export const TRMNL_TOKEN_ENV = 'TRMNL_IMAGE_TOKEN';
export const TRMNL_ROUTE = '/trmnl/:token/now.png';
export const TRMNL_IMAGE_FILE = 'now.png';

// Shorter tokens are refused, so a placeholder like "changeme" never works.
export const MIN_TOKEN_LENGTH = 24;

/** Where the rendered image lives, under the project root. */
export function trmnlImagePath(projectRoot) {
  return path.join(projectRoot, '.data', 'trmnl', TRMNL_IMAGE_FILE);
}

/** The configured token, or '' when it's missing or too short to be safe. */
export function configuredToken(env = process.env) {
  const token = (env[TRMNL_TOKEN_ENV] || '').trim();
  return token.length >= MIN_TOKEN_LENGTH ? token : '';
}

/** True when the token from the URL matches the configured one. */
export function trmnlTokenMatches(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  // timingSafeEqual needs equal byte lengths; compare digests so it always
  // has them and a length mismatch takes the same time as any other miss.
  const digest = (value) => crypto.createHash('sha256').update(value, 'utf8').digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

/**
 * What to render: the page, the panel size, and the zoom. The defaults suit
 * the 800×480 TRMNL OG; TRMNL_IMAGE_* in .env override them (1872×1404 for
 * the TRMNL X).
 */
export function renderSettings(env = process.env) {
  const int = (value, fallback) => {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const page = (env.TRMNL_IMAGE_PAGE || 'now').replace(/^\/+/, '');
  return {
    page,
    width: int(env.TRMNL_IMAGE_WIDTH, 800),
    height: int(env.TRMNL_IMAGE_HEIGHT, 480),
    zoom: int(env.TRMNL_IMAGE_ZOOM, 150)
  };
}

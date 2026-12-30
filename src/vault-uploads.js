/**
 * One-time addresses that a file can be sent to, for the MCP tool
 * save_vault_file (src/mcp-tools/vault-files.js).
 *
 * A model can't type out a photo's bytes in a tool call. So the tool gives out
 * an address on the web server, and the client sends the file there itself:
 * from its shell with `curl --upload-file`, or on the page that the address
 * shows in a browser, for clients whose shell can't reach this server.
 *
 * The address needs no login, as its token is random, works for half an hour
 * and only until the file is saved. It is made for one path, size and SHA-256,
 * all three given over the authorized MCP connection, so whoever else gets hold
 * of it can send that very file and nothing else. The bytes wait outside the
 * vault until they are checked, so no half a file is ever seen there.
 *
 * The addresses are below /mcp, so whatever makes that public takes them along.
 * They are held in memory: a restart forgets them.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPublicBaseUrl } from './config.js';

export const UPLOAD_PATH = '/mcp/upload';
export const UPLOAD_MINUTES = 30;
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STAGING_DIR = path.join(PROJECT_ROOT, '.data', 'vault-uploads');

const offers = new Map();

function currentOffer(token, now = Date.now()) {
  for (const [key, { expires }] of offers) if (expires <= now) offers.delete(key);
  return offers.get(token);
}

/**
 * Expect a file.
 * @param {{rel: string, size: number, sha256: string, save: (staged: string) => Promise<{ok: boolean, message: string}>}} offer
 *   `save` is called with the file that came, once its size and SHA-256 are
 *   right, and moves or copies it to where it belongs.
 * @returns {string} The path of its address.
 */
export function offerUpload({ rel, size, sha256, save }) {
  const token = crypto.randomBytes(32).toString('base64url');
  currentOffer(token);
  offers.set(token, { rel, size, sha256, save, expires: Date.now() + UPLOAD_MINUTES * 60 * 1000, busy: false });
  return `${UPLOAD_PATH}/${token}`;
}

/**
 * Where the client that sent these headers can reach this server, from the
 * outside if a proxy is in between.
 * @returns {string|null} Such as "https://today.example.com".
 */
export function serverBaseUrl(headers = {}, configured = getPublicBaseUrl) {
  const first = name => String(headers[name] ?? '').split(',')[0].trim();
  const host = first('x-forwarded-host') || first('host');
  const isLocal = /^(localhost|127\.[\d.]+|\[::1\])(:\d+)?$/i.test(host);
  // A proxy that keeps the name to itself makes every request look local.
  if (isLocal || !/^([\w.-]+|\[[\da-f:]+\])(:\d+)?$/i.test(host)) return configured() || (isLocal ? `http://${host}` : null);
  if (configured()?.endsWith(`//${host}`)) return configured();
  const protocol = first('x-forwarded-proto') || (/:\d+$/.test(host) ? 'http' : 'https');
  return `${protocol === 'http' ? 'http' : 'https'}://${host}`;
}

const escapeHtml = text => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

/** The page for sending the file from a browser. */
function uploadPage({ rel, size }, nonce) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Send a file to Today</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; }
body { font: 1.125rem/1.5 system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; overflow-wrap: anywhere; }
input, button { font: inherit; max-width: 100%; margin: 0.5rem 0; }
</style>
</head>
<body>
<h1>Send a file to Today</h1>
<p>It will be saved in the vault as <strong>${escapeHtml(rel)}</strong>. Only the file that this address was made for is taken: ${size} bytes.</p>
<form>
<p><label for="file">File</label><br><input type="file" id="file" required></p>
<p><button>Send</button></p>
</form>
<p id="status" role="status"></p>
<script nonce="${nonce}">
const [form, status, button] = ['form', '#status', 'button'].map(name => document.querySelector(name));
form.addEventListener('submit', async event => {
  event.preventDefault();
  const [file] = document.querySelector('#file').files;
  if (!file || button.disabled) return;
  button.disabled = true;
  status.textContent = 'Sending…';
  try {
    const response = await fetch(location.href, { method: 'PUT', body: file });
    status.textContent = await response.text();
    if (response.ok) return;
  } catch {
    status.textContent = 'The file could not be sent. Try again.';
  }
  button.disabled = false;
});
</script>
</body>
</html>
`;
}

/**
 * Take in the body of a request and have it saved.
 * @returns {Promise<{status: number, message: string}>}
 */
async function receive(req, offer, stagingDir) {
  const { size, sha256 } = offer;
  const wrongSize = received => ({ status: 400, message: `That is ${received} bytes, but the file was said to have ${size}. Nothing was saved.` });
  const announced = req.headers['content-length'];
  if (announced !== undefined && Number(announced) !== size) return wrongSize(announced);

  await fs.promises.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const staged = path.join(stagingDir, crypto.randomUUID());
  try {
    const hash = crypto.createHash('sha256');
    let received = 0;
    const handle = await fs.promises.open(staged, 'wx');
    try {
      // Kept open when this stops early, so that the answer can still be sent.
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > size) return wrongSize(`more than ${size}`);
        hash.update(chunk);
        await handle.appendFile(chunk);
      }
    } finally {
      await handle.close();
    }
    if (received !== size) return wrongSize(received);
    if (hash.digest('hex') !== sha256) return { status: 400, message: 'The bytes don\'t match the SHA-256 that was given: another file, or one that was changed on the way. Nothing was saved.' };
    const { ok, message } = await offer.save(staged);
    return { status: ok ? 200 : 409, message };
  } finally {
    await fs.promises.rm(staged, { force: true });
  }
}

/** What a server that was stopped in the middle left behind. Another one may be at work in the same folder. */
function removeLeftovers(stagingDir) {
  let names = [];
  try {
    names = fs.readdirSync(stagingDir);
  } catch {
    // Nothing was ever sent.
  }
  for (const name of names) {
    const file = path.join(stagingDir, name);
    const changed = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (changed < Date.now() - UPLOAD_MINUTES * 60 * 1000) fs.rmSync(file, { recursive: true, force: true });
  }
}

/**
 * Serve the addresses. Before anything that reads request bodies, which would
 * take a JSON file for its own.
 * @param {object} options
 * @param {() => boolean} options.isOpen Whether MCP clients may write now.
 * @param {(req) => boolean} options.originMatchesHost
 * @param {() => string|null} [options.configuredUrl] This server's public address, if it is set.
 */
export function attachVaultUploads(app, { isOpen, originMatchesHost, configuredUrl = getPublicBaseUrl, stagingDir = STAGING_DIR }) {
  removeLeftovers(stagingDir);

  app.all(`${UPLOAD_PATH}/:token`, async (req, res) => {
    const answer = (status, message) => {
      if (!req.complete) res.set('Connection', 'close');
      res.status(status).type('text/plain').send(`${message}\n`);
    };
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
    const { token } = req.params;
    const offer = isOpen() ? currentOffer(token) : null;
    if (!offer) return answer(404, 'This address isn\'t in use: it works once, for half an hour. save_vault_file gives a new one.');

    if (req.method === 'GET' || req.method === 'HEAD') {
      const nonce = crypto.randomBytes(16).toString('base64');
      res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
      return res.type('html').send(uploadPage(offer, nonce));
    }
    if (req.method !== 'PUT') return answer(405, 'Send the file with PUT.');
    // A shell sends no Origin; a browser does, and then only this server's own page may send.
    const { origin } = req.headers;
    if (origin !== undefined && !originMatchesHost(req) && origin !== serverBaseUrl(req.headers, configuredUrl)) return answer(403, 'Forbidden');
    if (offer.busy) return answer(409, 'The file is being sent already.');

    offer.busy = true;
    try {
      const { status, message } = await receive(req, offer, stagingDir);
      if (status === 200) offers.delete(token);
      answer(status, message);
    } catch (error) {
      // The request itself broke off, so nobody is there to answer.
      if (req.destroyed && !req.complete) return;
      console.error('Could not take in a file for the vault:', error.code || error.message);
      answer(error.code === 'ENOSPC' ? 507 : 500, error.code === 'ENOSPC' ? 'The server\'s disk is full. Nothing was saved.' : 'The file could not be saved.');
    } finally {
      offer.busy = false;
    }
  });
}

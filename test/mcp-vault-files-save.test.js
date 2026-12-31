/**
 * save_vault_file and the addresses that it gives out: the tool is called
 * directly on a temporary vault, and files are sent over HTTP. The whole way
 * through the real web server is in web-mcp.test.js.
 */

import { jest } from '@jest/globals';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import puppeteer from 'puppeteer';
import { tools } from '../src/mcp-tools/vault-files.js';
import { riskOfNewText } from '../src/vault-text-risks.js';
import { rawFileHeaders } from '../src/raw-vault-file.js';
import { attachVaultUploads, serverBaseUrl, UPLOAD_MINUTES } from '../src/vault-uploads.js';
import { originMatchesHost } from '../src/web-console.js';

jest.setTimeout(30_000);

const save = tools.find(tool => tool.name === 'save_vault_file').handler;
const textOf = result => result.content.map(c => c.text).join('\n');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// Every byte there is, so that nothing on the way takes it for text.
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 7) % 256))]);

let root;
let vault;
let staging;
let httpServer;
let baseUrl;
let isOpen;

const at = rel => path.join(vault, rel);
const ctx = () => ({ vaultPath: vault, projectRoot: root, policy: { writeLogDir: 'logs/mcp-writes' }, baseUrl });
const facts = (bytes, rest) => ({ size: bytes.length, sha256: sha256(bytes), ...rest });
const ask = args => save(args, ctx());
async function addressFor(rel, bytes = PHOTO) {
  return JSON.parse((await ask(facts(bytes, { path: rel }))).content[1].text).send_to;
}
async function send(address, body = PHOTO, options = {}) {
  const response = await fetch(address, { method: 'PUT', body, ...options });
  return { status: response.status, text: await response.text() };
}
const everyFile = () => fs.readdirSync(vault, { recursive: true }).filter(rel => fs.statSync(at(rel)).isFile() && !rel.startsWith('logs')).sort();
const log = () => fs.readdirSync(at('logs/mcp-writes')).map(name => fs.readFileSync(at(`logs/mcp-writes/${name}`), 'utf8')).join('');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'today-save-'));
  vault = path.join(root, 'vault');
  staging = path.join(root, 'staging');
  fs.mkdirSync(path.join(vault, 'archive'), { recursive: true });
  isOpen = true;
  const app = express();
  attachVaultUploads(app, { isOpen: () => isOpen, originMatchesHost, stagingDir: staging });
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  await new Promise(resolve => { httpServer = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});
afterEach(async () => {
  httpServer.closeAllConnections();
  await new Promise(resolve => httpServer.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a file that is sent', () => {
  test('lands in the vault byte for byte, in folders that are made for it', async () => {
    const asked = await ask(facts(PHOTO, { path: 'archive/house/2026/water-bill.jpeg' }));
    expect(asked.content[0].text).toMatch(/^Nothing is saved yet/);
    expect(asked.content[0].text).toMatch(/curl .*--upload-file/);
    expect(everyFile()).toEqual([]);
    const { status, text } = await send(JSON.parse(asked.content[1].text).send_to);
    expect([status, text]).toEqual([200, 'Saved archive/house/2026/water-bill.jpeg (68 KB).\n']);
    expect(fs.readFileSync(at('archive/house/2026/water-bill.jpeg')).equals(PHOTO)).toBe(true);
    expect(everyFile()).toEqual(['archive/house/2026/water-bill.jpeg']);
    expect(fs.readdirSync(staging)).toEqual([]);
    expect(fs.statSync(at('archive/house/2026/water-bill.jpeg')).mode & 0o200).toBe(0o200);
  });

  test.each(['data.json', 'page.html', 'picture.svg', 'letter.docx', 'song.mp3', 'things.zip', 'noending', 'run.sh', 'settings.toml', 'empty.bin'])('may be of any type: %s', async name => {
    const bytes = Buffer.from(name === 'empty.bin' ? '' : '{"not": json');
    // As curl and as a browser would name its type: neither a parser's business.
    const { status } = await send(await addressFor(name, bytes), bytes, { headers: { 'Content-Type': name === 'data.json' ? 'application/json' : 'application/x-www-form-urlencoded' } });
    expect(status).toBe(200);
    expect(fs.readFileSync(at(name)).equals(bytes)).toBe(true);
  });

  test('is taken once', async () => {
    const address = await addressFor('a.jpg');
    expect((await send(address)).status).toBe(200);
    fs.rmSync(at('a.jpg'));
    expect((await send(address)).status).toBe(404);
    expect(everyFile()).toEqual([]);
  });

  test('has to be the very one, and can be sent again if it was not', async () => {
    const address = await addressFor('a.jpg');
    const other = Buffer.from(PHOTO);
    other[500] ^= 1;
    expect((await send(address, other)).text).toMatch(/don't match the SHA-256/);
    expect(await send(address, PHOTO.subarray(1))).toEqual({ status: 400, text: 'That is 70002 bytes, but the file was said to have 70003. Nothing was saved.\n' });
    expect(everyFile()).toEqual([]);
    expect(fs.readdirSync(staging)).toEqual([]);
    expect((await send(address)).status).toBe(200);
  });

  test('is cut off at the size it was said to have, where no length comes with it', async () => {
    const address = await addressFor('a.jpg');
    const answer = await new Promise((resolve, reject) => {
      const request = http.request(address, { method: 'PUT' }, response => { response.resume(); resolve(response.statusCode); });
      request.on('error', reject);
      request.write(PHOTO);
      request.write('more');
      setTimeout(() => request.end(), 300);
    });
    expect(answer).toBe(400);
    expect(everyFile()).toEqual([]);
  });

  test('that breaks off leaves nothing behind', async () => {
    const address = await addressFor('a.jpg');
    await new Promise(resolve => {
      const request = http.request(address, { method: 'PUT', headers: { 'Content-Length': PHOTO.length } });
      request.on('error', resolve);
      request.write(PHOTO.subarray(0, 1000));
      setTimeout(() => request.destroy(new Error('gone')), 200);
    });
    await new Promise(resolve => { setTimeout(resolve, 200); });
    expect(everyFile()).toEqual([]);
    expect(fs.readdirSync(staging)).toEqual([]);
    expect((await send(address)).status).toBe(200);
  });

  test('never replaces one that got there first', async () => {
    const address = await addressFor('a.jpg');
    fs.writeFileSync(at('a.jpg'), 'first');
    const { status, text } = await send(address);
    expect(status).toBe(409);
    expect(text).toMatch(/already exists, with other content.*Nothing was changed/);
    expect(fs.readFileSync(at('a.jpg'), 'utf8')).toBe('first');
    fs.writeFileSync(at('a.jpg'), PHOTO);
    expect((await send(address)).text).toMatch(/already exists with exactly this content/);
  });

  test('is in the write log, and the address is not', async () => {
    const asked = await ask(facts(PHOTO, { path: 'a.jpg' }));
    const address = JSON.parse(asked.content[1].text).send_to;
    expect(asked.logged).toMatch(/Gave out an address to send a\.jpg to/);
    expect(asked.logged).not.toContain(address.slice(-20));
    await send(address);
    expect(log()).toMatch(/`save_vault_file` \(write\) ok: Saved a\.jpg/);
    expect(log()).toContain(sha256(PHOTO));
    expect(log()).not.toContain(address.slice(-20));
  });

  test('can be Markdown, held to what create_vault_file allows', async () => {
    const [note, script] = [Buffer.from('# Roses\n'), Buffer.from('# Roses\n\n<script>alert(1)</script>\n')];
    expect((await send(await addressFor('note.md', note), note)).status).toBe(200);
    expect((await send(await addressFor('script.md', script), script)).text).toMatch(/may not add or change an HTML tag/);
    expect((await send(await addressFor('photo.md'))).text).toMatch(/has to be UTF-8/);
    expect(everyFile()).toEqual(['note.md']);
  });

  test('as a text in the inbox is held to the same, as it ends up in Markdown', async () => {
    const script = Buffer.from('Progress\n\n```dataviewjs\nx\n```\n');
    expect((await send(await addressFor('inbox/note.txt', script), script)).text).toMatch(/dataviewjs/);
    expect(textOf(await ask({ path: 'inbox/note.txt', text: '-> chef: do it' }))).toMatch(/roles read/);
    expect((await send(await addressFor('archive/note.txt', script), script)).status).toBe(200);
    expect(everyFile()).toEqual(['archive/note.txt']);
  });
});

describe('an address', () => {
  test('stops working after its time, or when MCP clients may not write', async () => {
    const address = await addressFor('a.jpg');
    isOpen = false;
    expect((await send(address)).status).toBe(404);
    isOpen = true;
    const now = Date.now;
    try {
      Date.now = () => now() + UPLOAD_MINUTES * 60 * 1000 + 1;
      expect((await send(address)).status).toBe(404);
    } finally {
      Date.now = now;
    }
    expect((await send(address)).status).toBe(404);
    expect(everyFile()).toEqual([]);
  });

  test('takes files only by PUT, and from no other site', async () => {
    const address = await addressFor('a.jpg');
    expect((await send(address, PHOTO, { method: 'POST' })).status).toBe(405);
    expect((await send(address, PHOTO, { headers: { Origin: 'https://other.example' } })).status).toBe(403);
    expect((await send(address, PHOTO, { headers: { Origin: 'null' } })).status).toBe(403);
    // Behind a proxy that keeps its name to itself, or tells it in another header.
    const proxied = { 'X-Forwarded-Host': 'today.example', 'X-Forwarded-Proto': 'https' };
    expect((await send(address, PHOTO, { headers: { ...proxied, Origin: 'https://other.example' } })).status).toBe(403);
    expect(everyFile()).toEqual([]);
    expect((await send(address, PHOTO, { headers: { ...proxied, Origin: 'https://today.example' } })).status).toBe(200);
    expect((await send(await addressFor('b.jpg'), PHOTO, { headers: { Origin: baseUrl } })).status).toBe(200);
  });

  test('shows a page to send the file from, which saves nothing by itself', async () => {
    const address = await addressFor('archive/a & b.jpg');
    const response = await fetch(address);
    const html = await response.text();
    expect(html).toContain('<strong>archive/a &#38; b.jpg</strong>');
    expect(html).toContain('type="file"');
    const nonce = /<script nonce="([^"]+)">/.exec(html)[1];
    expect(response.headers.get('content-security-policy')).toContain(`script-src 'nonce-${nonce}'`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(everyFile()).toEqual([]);
    expect((await fetch(`${address}x`)).status).toBe(404);
  });

  test('takes the file from its page in a browser', async () => {
    fs.writeFileSync(path.join(root, 'photo.jpg'), PHOTO);
    fs.writeFileSync(path.join(root, 'other.jpg'), 'other');
    const address = await addressFor('archive/photo.jpg');
    const browser = await puppeteer.launch({ headless: 'shell', args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.goto(address);
      const sendFrom = async (name, wanted) => {
        await (await page.$('#file')).uploadFile(path.join(root, name));
        await page.click('button');
        await page.waitForFunction(text => document.querySelector('#status').textContent.includes(text), { timeout: 10_000 }, wanted);
      };
      await sendFrom('other.jpg', 'That is 5 bytes');
      expect(everyFile()).toEqual([]);
      await sendFrom('photo.jpg', 'Saved archive/photo.jpg');
      expect(fs.readFileSync(at('archive/photo.jpg')).equals(PHOTO)).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('clears away what a stopped server left behind, but not what another is taking in', async () => {
    fs.mkdirSync(staging, { recursive: true });
    for (const name of ['old', 'new']) fs.writeFileSync(path.join(staging, name), 'x');
    fs.utimesSync(path.join(staging, 'old'), new Date(0), new Date(0));
    attachVaultUploads(express(), { isOpen: () => true, originMatchesHost, stagingDir: staging });
    expect(fs.readdirSync(staging)).toEqual(['new']);
  });

  test('is where the client reaches the server', () => {
    const none = () => null;
    expect(serverBaseUrl({ host: '127.0.0.1:3000' }, none)).toBe('http://127.0.0.1:3000');
    expect(serverBaseUrl({ host: '127.0.0.1:3000' }, () => 'https://today.example')).toBe('https://today.example');
    expect(serverBaseUrl({ host: 'box.example', 'x-forwarded-proto': 'https' }, () => 'https://today.example')).toBe('https://box.example');
    expect(serverBaseUrl({ host: 'box.example' }, none)).toBe('https://box.example');
    expect(serverBaseUrl({ host: 'box:3000' }, none)).toBe('http://box:3000');
    expect(serverBaseUrl({ host: 'localhost:3000', 'x-forwarded-host': 'box.example, inner', 'x-forwarded-proto': 'https' }, none)).toBe('https://box.example');
    expect(serverBaseUrl({ host: 'x\'; echo ' }, none)).toBe(null);
    expect(serverBaseUrl(undefined, none)).toBe(null);
  });
});

describe('save_vault_file', () => {
  test.each([
    ['../a.jpg', /"\.\."/],
    ['.obsidian/a.jpg', /Hidden/],
    ['out/a.jpg', /outside the vault/],
    ['logs/mcp-writes/a.jpg', /log of MCP writes/],
    ['a\nb.jpg', /can't be used as a new name/],
    ['a\\b.jpg', /can't be used as a new name/],
    ['it\'s.jpg', /can't be used as a new name/],
    // Which obsidian-sync-conflict-cleanup would rename to a.md.
    ['a.!sync', /can't be used as a new name/],
    ['scripts/widget.js', /whose files Today runs/],
    ['Scripts/user-scripts/run', /whose files Today runs/],
    ['tools/run', /whose files Today runs/],
    ['today/neomuttrc', /settings that Today acts on/],
    ['today/email-rules.toml', /settings that Today acts on/],
    ['email-rules.toml', /settings that Today acts on/],
    ['node_modules/a/index.js', /what the scripts that Today runs load/],
    ['package.json', /what the scripts that Today runs load/],
    ['package 2.json', /for a copy that iCloud made/],
    ['archive/scan 1.jpg', /such as "scan-1\.jpg"/],
    ['email-rules.sync-conflict-20260102-030405-ABCDEF7.toml', /name of a sync conflict/],
    [`${'folder/'.repeat(80)}a.jpg`, /path is too long/],
    ['', /path is required/],
  ])('%j is refused before anything is sent', async (given, message) => {
    fs.mkdirSync(path.join(root, 'beside'));
    fs.symlinkSync(path.join(root, 'beside'), at('out'));
    fs.mkdirSync(at('scripts'));
    fs.symlinkSync(at('scripts'), at('tools'));
    for (const how of [facts(PHOTO), { text: 'x' }]) {
      const result = await ask({ path: given, ...how });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(message);
    }
    expect(everyFile()).toEqual([]);
  });

  test('doesn\'t make Today\'s config file where that is in the vault', async () => {
    const before = process.env.TODAY_CONFIG;
    // A link leads to the vault, and the folder isn't there yet.
    fs.symlinkSync(vault, path.join(root, 'linked'));
    process.env.TODAY_CONFIG = path.join(root, 'linked/settings/today.toml');
    try {
      expect(textOf(await ask({ path: 'settings/today.toml', text: 'x' }))).toMatch(/settings that Today acts on/);
    } finally {
      if (before === undefined) delete process.env.TODAY_CONFIG;
      else process.env.TODAY_CONFIG = before;
    }
    expect((await ask({ path: 'archive/package.json', text: '{}' })).isError).toBeUndefined();
    expect((await ask({ path: 'archive/bill 2026.svg', text: '<svg/>' })).isError).toBeUndefined();
    expect((await ask({ path: 'archive.sync-conflict-20260102-030405-ABCDEF7.d/a.jpg', text: 'x' })).isError).toBeUndefined();
  });

  test('checks the place again when the file comes', async () => {
    const address = await addressFor('later/a.jpg');
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), at('later'));
    const { status, text } = await send(address);
    expect(status).toBe(409);
    expect(text).toMatch(/outside the vault/);
    expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });

  test('needs a size and a SHA-256, or a text', async () => {
    expect(textOf(await ask({ path: 'a.jpg' }))).toMatch(/size is required/);
    expect(textOf(await ask({ path: 'a.jpg', size: 1.5, sha256: sha256('') }))).toMatch(/size is required/);
    expect(textOf(await ask({ path: 'a.jpg', size: 3, sha256: 'abc' }))).toMatch(/sha256 is required/);
    expect(textOf(await ask({ path: 'a.jpg', size: Number.MAX_SAFE_INTEGER, sha256: sha256('') }))).toMatch(/disk has no room/);
    expect(textOf(await save(facts(PHOTO, { path: 'a.jpg' }), { ...ctx(), baseUrl: null }))).toMatch(/connected in another way/);
  });

  test('a text is saved at once, and not over another file', async () => {
    const csv = 'plant,price\n"Rose, red",12.50';
    expect((await ask({ path: 'list.csv', text: csv })).content[0].text).toBe('Saved list.csv.');
    expect(fs.readFileSync(at('list.csv'), 'utf8')).toBe(csv);
    expect(textOf(await ask({ path: 'list.csv', text: csv }))).toMatch(/exactly this content/);
    expect(textOf(await ask({ path: 'list.csv', text: 'other' }))).toMatch(/already exists, with other content/);
    expect(textOf(await ask(facts(PHOTO, { path: 'list.csv' })))).toMatch(/already exists, with other content/);
    expect(textOf(await ask({ path: 'x.md', text: '<script>x</script>' }))).toMatch(/HTML tag/);
    expect(fs.readFileSync(at('list.csv'), 'utf8')).toBe(csv);
    expect(everyFile()).toEqual(['list.csv']);
  });
});

test('a text that takes long to check, or is too long for it, doesn\'t disturb the server, and isn\'t taken', async () => {
  const slow = Buffer.from('<!-- ROLE:a:START -->'.repeat(100_000));
  let turns = 0;
  const timer = setInterval(() => { turns++; }, 10);
  try {
    expect(await riskOfNewText(slow, { timeoutMs: 500 })).toMatch(/couldn't be checked/);
    // Longer than a string can be.
    const file = path.join(root, 'long.md');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 600_000_000);
    const fd = fs.openSync(file);
    expect(await riskOfNewText(fd)).toMatch(/couldn't be checked/);
    fs.closeSync(fd);
  } finally {
    clearInterval(timer);
  }
  expect(turns).toBeGreaterThan(20);
});

test('a text that can\'t be read, or whose check doesn\'t start, isn\'t taken', async () => {
  // A folder opens, but gives nothing to read.
  const fd = fs.openSync(vault);
  expect(await riskOfNewText(fd)).toMatch(/couldn't be checked/);
  fs.closeSync(fd);
  const { execPath } = process;
  process.execPath = path.join(root, 'nothing');
  try {
    expect(await riskOfNewText(Buffer.from('a'))).toMatch(/didn't start/);
  } finally {
    process.execPath = execPath;
  }
});

test('the web view opens a raw file without its scripts, but a PDF as it is', () => {
  for (const name of ['a.html', 'a.svg', 'a.xml', 'a', 'a.jpg']) {
    const policy = rawFileHeaders(name)['Content-Security-Policy'];
    expect(policy).toMatch(/^sandbox /);
    expect(policy).not.toMatch(/allow-scripts|escape/);
  }
  expect(rawFileHeaders('a.PDF')).toEqual({ 'X-Content-Type-Options': 'nosniff' });
});

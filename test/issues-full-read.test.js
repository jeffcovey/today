import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns } from '../src/plugin-schemas.js';

// The GitHub and Sentry readers against stand-ins for `gh` and Sentry's API.
// Each stand-in answers from issues.json, and narrows its answer to recently
// changed issues only when it is asked to.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 60 * 60 * 1000;
const original = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
if (args[0] === 'issue') {
  const { issues, down } = JSON.parse(fs.readFileSync(__dirname + '/issues.json', 'utf8'));
  if (down) process.exit(1);
  const since = args.includes('--search') ? new Date(option('--search').split('updated:>')[1]) : new Date(0);
  const found = issues
    .filter(i => option('--state') === 'all' || i.open)
    .filter(i => new Date(i.changed) > since)
    .slice(0, Number(option('--limit')));
  if (args.includes('--json')) {
    console.log(JSON.stringify(found.map(i => ({
      number: i.id, title: i.title, state: i.open ? 'OPEN' : 'CLOSED', createdAt: '2026-01-01T00:00:00Z',
      url: 'https://example.test/' + i.id, body: '', labels: [], assignees: [], updatedAt: i.changed
    }))));
  } else {
    for (const i of found) console.log(i.id);
  }
}
`;

const FAKE_SENTRY = `
import fs from 'fs';
globalThis.fetch = async address => {
  const { issues, down } = JSON.parse(fs.readFileSync(new URL('./issues.json', import.meta.url), 'utf8'));
  if (down) return new Response('down', { status: 503 });
  const params = new URL(address).searchParams;
  if (params.get('query') !== 'is:unresolved') throw new Error('Unexpected query ' + params.get('query'));
  const since = new Date(params.get('start') || 0);
  const found = issues.filter(i => i.open && new Date(i.changed) >= since).slice(0, Number(params.get('limit')));
  return new Response(JSON.stringify(found.map(i => ({
    id: String(i.id), title: i.title, status: 'unresolved', firstSeen: '2026-01-01T00:00:00Z', lastSeen: i.changed
  }))));
};
`;

let dir;
let db;
let issues;

const issue = (id, daysAgo, rest = {}) =>
  ({ id, title: `Issue ${id}`, open: true, changed: new Date(Date.now() - daysAgo * 24 * HOUR).toISOString(), ...rest });

function sync(name, { down = false, ...config } = {}) {
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify({ issues, down }));
  const plugin = { name, type: 'issues', _path: path.join(repoRoot, 'plugins', name), commands: { read: './read.js' } };
  const settings = { repository: 'owner/repo', organization: 'example', auth_token: 'not-a-real-token', ...config };
  return syncPluginSource(plugin, 'test', settings, { db, vaultPath: 'vault' }, { _caller: 'test' });
}

const stored = () => Object.fromEntries(db.prepare('SELECT title, state FROM issues ORDER BY id').all().map(r => [r.title, r.state]));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issues-full-read-'));
  fs.writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  // Older readers counted the stored issues with it
  fs.writeFileSync(path.join(dir, 'sqlite3'), '#!/bin/sh\necho 3\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'sentry.mjs'), FAKE_SENTRY);
  process.env.PATH = `${dir}${path.delimiter}${original.PATH}`;
  process.env.NODE_OPTIONS = `--import ${pathToFileURL(path.join(dir, 'sentry.mjs')).href}`;
  db = new Database(path.join(dir, 'test.db'));
  db.exec(`CREATE TABLE issues (${getSqlColumns('issues')})`);
  db.exec(`CREATE TABLE sync_metadata (
    source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT,
    last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);
  issues = [issue(1, 0), issue(2, 40), issue(3, 80)];
});

afterEach(() => {
  process.env.PATH = original.PATH;
  if (original.NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = original.NODE_OPTIONS;
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each(['github-issues', 'sentry-issues'])('%s', name => {
  beforeEach(async () => {
    expect((await sync(name)).success).toBe(true);
    expect(stored()).toEqual({ 'Issue 1': 'open', 'Issue 2': 'open', 'Issue 3': 'open' });
  });

  test('a change to one issue leaves the quiet ones stored', async () => {
    issues[0].title = 'Issue 1, renamed';
    expect((await sync(name)).success).toBe(true);
    expect(stored()).toEqual({ 'Issue 1, renamed': 'open', 'Issue 2': 'open', 'Issue 3': 'open' });
  });

  test('an issue that closes goes, and the others stay', async () => {
    issues[1].open = false;
    issues[1].changed = new Date().toISOString();
    expect((await sync(name)).success).toBe(true);
    expect(stored()).toEqual({ 'Issue 1': 'open', 'Issue 3': 'open' });
  });

  test('a failed read deletes nothing', async () => {
    expect((await sync(name, { down: true })).success).toBe(false);
    expect(Object.keys(stored())).toHaveLength(3);
  });
});

test('github-issues with include_closed keeps a closed issue, as closed', async () => {
  await sync('github-issues', { include_closed: true });
  issues[2].open = false;
  issues[2].changed = new Date().toISOString();
  await sync('github-issues', { include_closed: true });
  expect(stored()).toEqual({ 'Issue 1': 'open', 'Issue 2': 'open', 'Issue 3': 'closed' });
});

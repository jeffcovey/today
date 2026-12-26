import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns } from '../src/plugin-schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reader = pathToFileURL(path.resolve(__dirname, '../plugins/front-conversations/read.js')).href;

const SOURCE = 'front-conversations/test';
const ME = { id: 'tea_me', email: 'me@example.test' };
const OTHER = { id: 'tea_other', email: 'other@example.test' };
const DAY = 24 * 60 * 60;

// Stands in for Front's API, answering from front.json. As in Front, `after:`
// goes by the last message, which closing or reassigning doesn't change. Front
// doesn't send that time; here it is messaged_at.
const FAKE_FRONT = `#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
const dir = import.meta.dirname;
process.env.PROJECT_ROOT = dir;
const front = JSON.parse(fs.readFileSync(path.join(dir, 'front.json'), 'utf8'));
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = async (address) => {
  const url = new URL(address);
  fs.appendFileSync(path.join(dir, 'requests.log'), url.pathname + '\\n');
  if (front.down) return reply({ _error: { status: 503 } }, 503);
  if (front.malformed) return reply({});
  if (url.pathname === '/teammates') return reply({ _results: front.teammates });
  const messages = url.pathname.match(/^\\/conversations\\/(cnv_[^/]+)\\/messages$/);
  if (messages) {
    if (front.messagesDown) return reply({ _error: { status: 429 } }, 429);
    return reply({ _results: [{ text: 'First message of ' + messages[1] }] });
  }
  const search = url.pathname.match(/^\\/conversations\\/search\\/(.+)$/);
  const inbox = url.pathname.match(/^\\/inboxes\\/(.+)\\/conversations$/);
  const terms = search ? decodeURIComponent(search[1]).split(' ') : [];
  const matches = front.conversations.filter(c => (!inbox || c.inboxes.includes(inbox[1])) && terms.every(term => {
    const [name, value] = term.split(':');
    if (name === 'is') return value === 'open' && c.status !== 'archived' && c.status !== 'deleted';
    if (name === 'assignee') return c.assignee?.id === value;
    if (name === 'after') return c.messaged_at > Number(value);
    throw new Error('Unexpected search term ' + term);
  }));
  const start = Number(url.searchParams.get('page_token') || 0);
  const end = start + Math.min(front.pageSize, Number(url.searchParams.get('limit')));
  const next = end < matches.length ? url.origin + url.pathname + '?limit=' + url.searchParams.get('limit') + '&page_token=' + end : null;
  return reply({ _results: matches.slice(start, end), _pagination: { next } });
};
await import(${JSON.stringify(reader)});
`;

describe('front-conversations sync', () => {
  let dir, db, front;

  const conversation = (id, { ageDays = 0, ...rest } = {}) => {
    const at = Math.floor(Date.now() / 1000) - ageDays * DAY - 60;
    return {
      id, subject: `Subject ${id}`, status: 'assigned', assignee: ME, inboxes: ['inb_a'],
      created_at: at, messaged_at: at, ...rest
    };
  };
  const sync = (config = {}) => {
    fs.writeFileSync(path.join(dir, 'front.json'), JSON.stringify(front));
    fs.writeFileSync(path.join(dir, 'requests.log'), '');
    return syncPluginSource(
      { name: 'front-conversations', type: 'issues', _path: dir, commands: { read: './reader.js' } },
      'test', { api_token: 'not-a-real-token', assignee: ME.email, ...config },
      { db, vaultPath: 'vault' }, { _caller: 'test' }
    );
  };
  const rows = () => Object.fromEntries(
    db.prepare('SELECT id, state FROM issues WHERE source = ? ORDER BY id').all(SOURCE)
      .map(row => [row.id.slice(SOURCE.length + 1), row.state])
  );
  const bodies = () => db.prepare('SELECT body FROM issues ORDER BY id').all().map(row => row.body);
  const messageRequests = () => fs.readFileSync(path.join(dir, 'requests.log'), 'utf8')
    .split('\n').filter(line => line.endsWith('/messages'));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-sync-'));
    fs.mkdirSync(path.join(dir, '.data'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, 'reader.js'), FAKE_FRONT);
    fs.chmodSync(path.join(dir, 'reader.js'), 0o755);
    db = new Database(path.join(dir, '.data', 'today.db'));
    db.exec(`CREATE TABLE issues (${getSqlColumns('issues')})`);
    db.exec('CREATE TABLE sync_metadata (source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT, last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)');
    front = { pageSize: 50, teammates: [ME, OTHER], conversations: [] };
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ['is archived', { status: 'archived' }],
    ['is trashed', { status: 'deleted' }],
    ['moves to another assignee', { assignee: OTHER }],
    ['loses its assignee', { status: 'unassigned', assignee: null }]
  ])('the only open conversation goes when it %s between syncs', async (_what, change) => {
    front.conversations = [conversation('cnv_1')];
    expect((await sync()).success).toBe(true);
    expect(rows()).toEqual({ cnv_1: 'open' });

    Object.assign(front.conversations[0], change);
    expect((await sync()).success).toBe(true);
    expect(rows()).toEqual({});
  });

  test('a conversation closing leaves the others, however long they have been quiet', async () => {
    front.conversations = [conversation('cnv_1'), conversation('cnv_2'), conversation('cnv_quiet', { ageDays: 30 })];
    await sync();
    front.conversations[0].status = 'archived';
    await sync();
    expect(rows()).toEqual({ cnv_2: 'open', cnv_quiet: 'open' });
  });

  test('a quiet conversation shows up when it is reopened or assigned', async () => {
    front.conversations = [
      conversation('cnv_reopened', { ageDays: 30, status: 'archived' }),
      conversation('cnv_given', { ageDays: 30, assignee: OTHER })
    ];
    await sync();
    expect(rows()).toEqual({});
    // A sync time, so the next read isn't the first
    db.prepare("UPDATE sync_metadata SET last_synced_at = datetime('now')").run();

    front.conversations[0].status = 'assigned';
    front.conversations[1].assignee = ME;
    await sync();
    expect(rows()).toEqual({ cnv_given: 'open', cnv_reopened: 'open' });
  });

  test.each(['down', 'malformed'])('a failed read (%s) keeps the stored conversations', async (failure) => {
    front.conversations = [conversation('cnv_1')];
    await sync();
    for (const config of [{}, { assignee: '' }]) {
      front[failure] = true;
      expect((await sync(config)).success).toBe(false);
      expect(rows()).toEqual({ cnv_1: 'open' });
    }
  });

  test('reads every page, and says so when the limit leaves some out', async () => {
    front.pageSize = 2;
    front.conversations = [1, 2, 3, 4, 5].map(n => conversation(`cnv_${n}`));
    const all = await sync();
    expect(Object.keys(rows())).toHaveLength(5);
    expect(all.message).not.toMatch(/Warnings/);

    const some = await sync({ limit: 3 });
    expect(rows()).toEqual({ cnv_1: 'open', cnv_2: 'open', cnv_3: 'open' });
    expect(some.message).toMatch(/more matching conversations than the 3 synced \(limit: 3\)/);
  });

  test('reads up to the limit, however many pages that takes', async () => {
    front.pageSize = 1;
    front.conversations = Array.from({ length: 12 }, (_, n) => conversation(`cnv_${n}`));
    const result = await sync({ limit: 12 });
    expect(Object.keys(rows())).toHaveLength(12);
    expect(result.message).not.toMatch(/Warnings/);
  });

  test('the limit keeps the first ones Front lists, however old they are', async () => {
    front.pageSize = 2;
    front.conversations = [conversation('cnv_old', { ageDays: 30 }), conversation('cnv_1'), conversation('cnv_2'), conversation('cnv_3')];
    await sync({ limit: 3 });
    expect(rows()).toEqual({ cnv_1: 'open', cnv_2: 'open', cnv_old: 'open' });
  });

  test('a busy inbox leaves room for the conversations of another', async () => {
    front.conversations = [
      conversation('cnv_1', { ageDays: 1 }), conversation('cnv_2', { ageDays: 2 }), conversation('cnv_3', { ageDays: 3 }),
      conversation('cnv_b', { ageDays: 30, inboxes: ['inb_b'] })
    ];
    await sync({ assignee: '', include_archived: true, inbox_ids: 'inb_a,inb_b', limit: 2 });
    expect(rows()).toEqual({ cnv_1: 'open', cnv_b: 'open' });
  });

  test('fetches a first message once, and again only until it is stored', async () => {
    front.conversations = [conversation('cnv_1')];
    front.messagesDown = true;
    const first = await sync();
    expect(first.message).toMatch(/Couldn't read the first message of 1 conversation/);
    expect(bodies()).toEqual([null]);

    front.messagesDown = false;
    await sync();
    expect(bodies()).toEqual(['First message of cnv_1']);

    front.messagesDown = true;
    await sync();
    expect(messageRequests()).toEqual([]);
    expect(bodies()).toEqual(['First message of cnv_1']);
  });

  test('include_archived keeps closed conversations, as closed', async () => {
    const config = { assignee: '', include_archived: true, inbox_ids: 'inb_a, inb_b' };
    front.conversations = [
      conversation('cnv_1', { ageDays: 30, inboxes: ['inb_a', 'inb_b'] }),
      conversation('cnv_2', { inboxes: ['inb_b'] }),
      conversation('cnv_elsewhere', { inboxes: ['inb_c'] })
    ];
    await sync(config);
    expect(rows()).toEqual({ cnv_1: 'open', cnv_2: 'open' });

    front.conversations[0].status = 'archived';
    front.conversations[1].status = 'deleted';
    await sync(config);
    expect(rows()).toEqual({ cnv_1: 'closed', cnv_2: 'closed' });
  });
});

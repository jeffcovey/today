import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns, getTableName } from '../src/plugin-schemas.js';

// What changed since the last sync must be found whatever zone the reader's
// process is in. The stored sync time is UTC with no zone written on it.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const originalTZ = process.env.TZ;

let root;
let db;

const file = name => path.join(root, name);
const fromRepo = name => path.relative(repoRoot, file(name));

function sync(name, type, config) {
  const plugin = { name, type, _path: path.join(repoRoot, 'plugins', name), commands: { read: './read.js' } };
  return syncPluginSource(plugin, 'local', config, { db, vaultPath: root }, { _caller: 'test' });
}

const lastSynced = name =>
  db.prepare('SELECT last_synced_at FROM sync_metadata WHERE source = ?').get(`${name}/local`).last_synced_at;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'last-sync-time-'));
  db = new Database(file('test.db'));
  for (const type of ['time-logs', 'diary']) db.exec(`CREATE TABLE ${getTableName(type)} (${getSqlColumns(type)})`);
  db.exec(`CREATE TABLE sync_metadata (
    source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT,
    last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);
});

afterEach(() => {
  if (originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = originalTZ;
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the time log', () => {
  const line = (hour, description) => `2026-12-01T${hour}:00:00-05:00|2026-12-01T${hour}:30:00-05:00|${description}\n`;
  const descriptions = () => db.prepare('SELECT description FROM time_logs ORDER BY start_time').all().map(r => r.description);
  const write = (...lines) => fs.writeFileSync(file('time/2026-12.md'), lines.join(''));
  const syncLog = () => sync('markdown-time-tracking', 'time-logs', { directory: fromRepo('time'), days_to_sync: 36500 });
  const lastSyncWas = when => db.prepare("UPDATE sync_metadata SET last_synced_at = datetime('now', ?)").run(when);

  beforeEach(() => fs.mkdirSync(file('time')));

  test.each(['America/New_York', 'UTC', 'Asia/Tokyo'])('is read again only if it changed after the last sync, in %s', async zone => {
    process.env.TZ = zone; // the reader inherits it
    write(line('09', 'First'));
    expect((await syncLog()).success).toBe(true);

    // The file system says when a file changed, and no test can set that back:
    // move the sync instead
    lastSyncWas('+1 minute');
    write(line('09', 'Not looked at'));
    await syncLog();
    expect(descriptions()).toEqual(['First']);

    lastSyncWas('-1 minute');
    write(line('09', 'First'), line('10', 'Second'));
    await syncLog();
    expect(descriptions()).toEqual(['First', 'Second']);
  });

  test('is read when an edit from another device arrives after a later sync', async () => {
    write(line('09', 'First'));
    await syncLog();
    lastSyncWas('-1 minute');

    // Written beside the old file with the time of the edit, then moved over
    // it, as file sync tools that keep that time do
    const arriving = file('time/.arriving.tmp');
    fs.writeFileSync(arriving, line('09', 'First') + line('10', 'Edited elsewhere'));
    fs.utimesSync(arriving, new Date(), new Date(Date.now() - 60 * 60000));
    fs.renameSync(arriving, file('time/2026-12.md'));
    await syncLog();
    expect(descriptions()).toEqual(['First', 'Edited elsewhere']);
  });
});

describe('the Day One journal', () => {
  const entry = (uuid, text, modifiedDate = '2026-12-01T12:00:00Z') => ({ uuid, text, creationDate: '2026-12-01T12:00:00Z', modifiedDate });
  const write = (...entries) => fs.writeFileSync(file('Journal.json'), JSON.stringify({ metadata: { version: '1.0' }, entries }));
  const texts = () => db.prepare('SELECT text FROM diary ORDER BY id').all().map(r => r.text);
  const syncJournal = () => sync('dayone-diary', 'diary', { journal_file: fromRepo('Journal.json') });

  beforeEach(async () => {
    write(entry('a', 'One'), entry('b', 'Two'), entry('c', 'Three'));
    await syncJournal();
    expect(texts()).toEqual(['One', 'Two', 'Three']);
    expect(lastSynced('dayone-diary')).toBeTruthy();
  });

  test('a changed entry leaves the others stored', async () => {
    write(entry('a', 'One'), entry('b', 'Two, edited', new Date(Date.now() + 60000).toISOString()), entry('c', 'Three'));
    await syncJournal();
    expect(texts()).toEqual(['One', 'Two, edited', 'Three']);
  });

  test('a change made before the last sync but exported after it is read, and so is a deletion', async () => {
    write(entry('a', 'One, edited', '2026-12-02T12:00:00Z'), entry('c', 'Three'));
    await syncJournal();
    expect(texts()).toEqual(['One, edited', 'Three']);
  });

  test('a missing or truncated export deletes nothing', async () => {
    write(entry('a', 'One, edited'), entry('b', 'Two'), entry('c', 'Three'));
    const whole = fs.readFileSync(file('Journal.json'), 'utf8');
    fs.writeFileSync(file('Journal.json'), whole.slice(0, whole.indexOf('Two')));
    expect((await syncJournal()).success).toBe(false);
    expect(texts()).toEqual(['One', 'Two', 'Three']);

    // Cut off between two entries, it can be repaired
    fs.writeFileSync(file('Journal.json'), whole.slice(0, whole.indexOf('{"uuid":"b"')));
    const repaired = await syncJournal();
    expect(repaired.success).toBe(true);
    expect(repaired.message).toContain('is cut off, so only its first entries were read (1)');
    expect(texts()).toEqual(['One, edited', 'Two', 'Three']);

    fs.rmSync(file('Journal.json'));
    const result = await syncJournal();
    expect(result.message).toContain('Journal file not found');
    expect(texts()).toEqual(['One, edited', 'Two', 'Three']);
  });

  test.each(['{}', 'null', '{"entries":null}'])('a file with no list of entries is an error: %s', async json => {
    fs.writeFileSync(file('Journal.json'), json);
    expect((await syncJournal()).success).toBe(false);
    expect(texts()).toEqual(['One', 'Two', 'Three']);
  });
});

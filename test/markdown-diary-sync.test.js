import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns } from '../src/plugin-schemas.js';

// What the diary table holds after a sync is what the files hold, however and
// whenever they were changed.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 24 * 60 * 60 * 1000;

let root;
let db;

const file = date => path.join(root, 'diary', `${date}.md`);
const write = (date, texts, { frontMatter = date, changedDaysAgo = 0 } = {}) => {
  const blocks = texts.map((text, i) => `### 0${i + 1}:00\n\n${text}\n`).join('\n');
  fs.writeFileSync(file(date), `---\ndate: ${frontMatter}\n---\n\n## Progress\n\n${blocks}`);
  fs.utimesSync(file(date), new Date(), new Date(Date.now() - changedDaysAgo * DAY));
};
const sync = ({ readOnly = true } = {}) => syncPluginSource(
  { name: 'markdown-diary', type: 'diary', _path: path.join(repoRoot, 'plugins/markdown-diary'), commands: { read: './read.js' } },
  'local', { diary_directory: path.relative(repoRoot, path.join(root, 'diary')) },
  { db, vaultPath: root }, { _caller: 'test', skipWriteHooks: readOnly }
);
const texts = () => db.prepare('SELECT text FROM diary ORDER BY id').all().map(r => r.text);

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-diary-sync-'));
  fs.mkdirSync(path.join(root, 'diary'));
  db = new Database(path.join(root, 'test.db'));
  db.exec(`CREATE TABLE diary (${getSqlColumns('diary')})`);
  db.exec(`CREATE TABLE sync_metadata (
    source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT,
    last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);
  write('2026-01-05', ['Monday one', 'Monday two'], { changedDaysAgo: 5 });
  write('2026-01-06', ['Tuesday'], { changedDaysAgo: 5 });
  expect((await sync()).success).toBe(true);
  expect(texts()).toEqual(['Monday one', 'Monday two', 'Tuesday']);
});

afterEach(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('an edit made before midnight, after the last sync of the day, is read the next day', async () => {
  db.prepare("UPDATE sync_metadata SET last_synced_at = datetime('now', '-3 days')").run();
  write('2026-01-06', ['Tuesday', 'Tuesday, late'], { changedDaysAgo: 2 });
  await sync();
  expect(texts()).toEqual(['Monday one', 'Monday two', 'Tuesday', 'Tuesday, late']);
});

test('a file that arrives from another device with an old change time is read', async () => {
  write('2026-01-07', ['Wednesday'], { changedDaysAgo: 4 });
  await sync();
  expect(texts()).toEqual(['Monday one', 'Monday two', 'Tuesday', 'Wednesday']);
});

test('an entry or a file that is deleted goes', async () => {
  write('2026-01-05', ['Monday two']);
  fs.rmSync(file('2026-01-06'));
  await sync();
  expect(texts()).toEqual(['Monday two']);
});

test('a file that cannot be read deletes nothing, and the sync says so', async () => {
  write('2026-01-05', ['Monday one, edited', 'Monday two']);
  write('2026-01-06', ['Tuesday'], { frontMatter: 'someday' });
  const result = await sync();
  expect(result.success).toBe(true);
  expect(result.message).toContain('Invalid date in 2026-01-06');
  expect(texts()).toEqual(['Monday one, edited', 'Monday two', 'Tuesday']);
});

test.each([true, false])('a missing diary folder deletes nothing (read-only: %s)', async readOnly => {
  fs.rmSync(path.join(root, 'diary'), { recursive: true });
  const result = await sync({ readOnly });
  expect(result.message).toContain('No diary entries found');
  expect(texts()).toHaveLength(3);
});

test('a folder that never existed is created by the first writable sync, even after a read-only one', async () => {
  fs.rmSync(path.join(root, 'diary'), { recursive: true });
  db.exec('DELETE FROM diary; DELETE FROM sync_metadata');
  await sync();
  expect(fs.existsSync(path.join(root, 'diary'))).toBe(false);
  expect((await sync({ readOnly: false })).success).toBe(true);
  expect(fs.readdirSync(path.join(root, 'diary'))).toHaveLength(1);
});

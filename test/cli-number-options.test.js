import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { getSqlColumns, getTableName } from '../src/plugin-schemas.js';

// Options that take a number, run through the real commands against a temporary
// .data/today.db with no plugin enabled. Each number here is one that parseInt
// misreads when commander hands it the option's default as the base.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A zone where it is never the same day as in UTC, the zone the commands' own
// process runs in, so a day not taken from the configured zone fails here.
const TZ = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago';
const localDay = offset => {
  const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: TZ })}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
const range = n => Array.from({ length: n }, (_, i) => i);

let root;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-numbers-'));
  fs.mkdirSync(path.join(root, '.data'));
  fs.writeFileSync(path.join(root, 'config.toml'), `timezone = "${TZ}"\n`);
  const db = new Database(path.join(root, '.data/today.db'));
  for (const type of ['tasks', 'habits', 'contacts']) {
    db.exec(`CREATE TABLE ${getTableName(type)} (${getSqlColumns(type)})`);
  }
  const insert = (table, row) => db.prepare(
    `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`
  ).run(...Object.values(row));

  for (const n of [0, 1, 7, 8, 14, 15]) {
    insert('tasks', { id: `t${n}`, source: 'test/default', title: `Made ${n} days ago`, status: 'open', metadata: JSON.stringify({ created_date: localDay(-n) }) });
  }
  for (const n of range(50)) {
    insert('habits', { id: `h${n}`, source: 'test/default', habit_id: 'stretch', title: 'Stretch', date: localDay(-n), status: 'completed' });
  }
  for (const n of range(110)) {
    insert('contacts', { id: `c${n}`, source: 'test/default', full_name: `Person ${String(n).padStart(3, '0')}` });
  }
  for (const n of [-1, 0, 6, 7, 13, 14, 29, 30]) {
    insert('contacts', { id: `b${n}`, source: 'test/default', full_name: `Birthday in ${n}`, birthday: `1980-${localDay(n).slice(5)}` });
  }
  db.close();
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function run(command, ...args) {
  return spawnSync(process.execPath, [path.join(repoRoot, 'bin', command), ...args], {
    cwd: root,
    env: { ...process.env, TODAY_CONFIG: path.join(root, 'config.toml'), TZ: 'UTC', NO_COLOR: '1', NODE_OPTIONS: '', DOTENV_PUBLIC_KEY: 'none' },
    encoding: 'utf8',
  });
}

function output(command, ...args) {
  const result = run(command, ...args);
  expect({ status: result.status, stderr: result.status === 0 ? '' : result.stderr }).toEqual({ status: 0, stderr: '' });
  return result.stdout;
}

const count = (text, pattern) => (text.match(pattern) || []).length;

test('bin/tasks recent --days', () => {
  const made = text => [...text.matchAll(/Made (\d+) days ago/g)].map(m => Number(m[1]));
  expect(made(output('tasks', 'recent', '--days', '7'))).toEqual([0, 1, 7]);
  expect(made(output('tasks', 'recent', '--days', '14'))).toEqual([0, 1, 7, 8, 14]);
  expect(made(output('tasks', 'recent', '-d', '0'))).toEqual([0]);
  expect(made(output('tasks', 'recent'))).toEqual([0, 1, 7]);
});

test('bin/tasks list and search --limit', () => {
  expect(count(output('tasks', 'list', '--limit', '3'), /Made \d+ days ago/g)).toBe(3);
  expect(count(output('tasks', 'search', 'Made', '-n', '2'), /Made \d+ days ago/g)).toBe(2);
});

test('bin/habits history --days', () => {
  expect(count(output('habits', 'history', 'Stretch', '--days', '30'), /^ +\d{4}-\d\d-\d\d /gm)).toBe(30);
  expect(count(output('habits', 'history', 'Stretch'), /^ +\d{4}-\d\d-\d\d /gm)).toBe(14);
});

test('bin/contacts birthday --days and list --limit', () => {
  const birthdays = text => [...text.matchAll(/Birthday in (-?\d+)/g)].map(m => Number(m[1]));
  expect(birthdays(output('contacts', 'birthday', '--days', '7'))).toEqual([0, 6]);
  expect(birthdays(output('contacts', 'birthday', '--days', '14'))).toEqual([0, 6, 7, 13]);
  expect(birthdays(output('contacts', 'birthday', '--days', '30'))).toEqual([0, 6, 7, 13, 14, 29]);
  expect(count(output('contacts', 'list', '--limit', '50'), /^(Person|Birthday)/gm)).toBe(50);
});

test.each([
  ['tasks', 'recent', '--days', '7d'],
  ['tasks', 'list', '--limit', 'all'],
  ['tasks', 'search', 'Made', '--limit', '0'],
  ['habits', 'history', 'Stretch', '--days', '1.5'],
  ['contacts', 'birthday', '--days', '-3'],
  ['contacts', 'list', '--limit', ''],
  ['track', 'audit', '--days', 'week'],
  ['track', 'fix', '--days', '0'],
])('%s %s refuses what is not a whole number in range', (...args) => {
  const result = run(...args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('It must be a whole number');
});

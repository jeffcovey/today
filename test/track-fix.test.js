import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { getSqlColumns } from '../src/plugin-schemas.js';

// `bin/track fix` against a temporary time log, answering yes to every fix.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const trackBin = path.join(repoRoot, 'bin', 'track');

let root;
let env;
let day;

const logFile = () => path.join(root, 'vault/logs/time-tracking', `${day.slice(0, 7)}.md`);
const entry = (start, end, description) => `${day}T${start}:00Z|${end && `${day}T${end}:00Z`}|${description}`;
const write = (...lines) => fs.writeFileSync(logFile(), lines.map(l => `${l}\n`).join(''));
// Each entry as [description, minutes]
const logged = () => fs.readFileSync(logFile(), 'utf8').trim().split('\n').map(line => {
  const [start, end, description] = line.split('|');
  return [description, (new Date(end) - new Date(start)) / 60000];
});

// The command asks with a new prompt each time, so answer each as it comes.
// `beforeAnswer` runs after a fix is suggested and before it is accepted.
function fix(beforeAnswer = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [trackBin, 'fix'], { cwd: root, env });
    let output = '';
    let answered = 0;
    const read = chunk => {
      output += chunk;
      const asked = output.split('[YES/no/quit]').length - 1;
      for (; answered < asked; answered++) {
        beforeAnswer();
        child.stdin.write('yes\n');
      }
      // The command waits on an open stdin even when it is done
      if (/applied and synced successfully|No fixes were applied/.test(output)) child.stdin.end();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'track-fix-'));
  day = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const dir of ['.data', 'bin', 'vault/logs/time-tracking']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  // The command syncs with `bin/plugins sync` after each fix. Any read syncs
  // the time log too, without the packages that command needs.
  fs.writeFileSync(path.join(root, 'bin/plugins'), `#!/bin/sh\nexec "${process.execPath}" "${trackBin}" today\n`, { mode: 0o755 });
  const relative = dir => path.relative(repoRoot, path.join(root, dir));
  fs.writeFileSync(path.join(root, 'config.toml'), [
    'timezone = "UTC"',
    `vault_path = "${relative('vault')}"`,
    '[plugins.markdown-time-tracking.local]',
    'enabled = true',
    `directory = "${relative('vault/logs/time-tracking')}"`,
    ''
  ].join('\n'));
  env = { ...process.env, TODAY_CONFIG: path.join(root, 'config.toml'), TZ: 'UTC', NO_COLOR: '1' };
  const db = new Database(path.join(root, '.data/today.db'));
  db.exec(`CREATE TABLE time_logs (${getSqlColumns('time-logs')})`);
  db.exec(`CREATE TABLE sync_metadata (
    source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT,
    last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);
  db.close();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('removing a duplicate leaves the later fixes on their own entries', async () => {
  write(
    entry('01:00', '02:00', 'Reading #topic/a'),
    entry('01:01', '01:50', 'Reading #topic/a'),
    entry('02:00', '16:30', 'Forgotten timer #topic/b'),
    entry('03:00', '16:00', 'Second forgotten timer #topic/b'),
    entry('19:00', '19:20', 'Evening walk #topic/c')
  );
  const output = await fix();
  expect(output).toContain('Remove duplicate: "Reading #topic/a"');
  expect(output).toContain('All 3 fixes applied');
  expect(logged()).toEqual([
    ['Reading #topic/a', 60],
    ['Forgotten timer #topic/b', 120],
    ['Second forgotten timer #topic/b', 120],
    ['Evening walk #topic/c', 20]
  ]);
}, 60000);

test('a duplicate with the same start is told apart by its end', async () => {
  write(
    entry('01:00', '15:00', 'Reading #topic/a'),
    entry('01:00', '01:10', 'Reading #topic/a'),
    entry('02:00', '14:00', 'Work #topic/b')
  );
  await fix();
  expect(logged()).toEqual([['Reading #topic/a', 120], ['Work #topic/b', 120]]);
}, 60000);

test('a topic tag added by the sync after a fix does not stop the later ones', async () => {
  write(
    entry('01:00', '02:00', 'Reading'),
    entry('01:01', '01:50', 'Reading'),
    entry('02:00', '16:30', 'Forgotten timer'),
    entry('03:00', '16:00', 'Second forgotten timer'),
    entry('19:00', '19:20', 'Evening walk')
  );
  // Tag every untagged line before each sync, as the auto-tagger would
  const plugins = path.join(root, 'bin/plugins');
  fs.writeFileSync(plugins, fs.readFileSync(plugins, 'utf8').replace('exec',
    `sed -i.bak '/#/!s/$/ #topic\\/x/' "${logFile()}"\nexec`));
  await fix();
  expect(logged()).toEqual([
    ['Reading #topic/x', 60],
    ['Forgotten timer #topic/x', 120],
    ['Second forgotten timer #topic/x', 120],
    ['Evening walk #topic/x', 20]
  ]);
}, 60000);

test('a file changed since the suggestions were made is not written on the wrong line', async () => {
  write(
    entry('02:00', '16:30', 'Forgotten timer #topic/b'),
    entry('19:00', '19:20', 'Evening walk #topic/c')
  );
  // A line removed above the entry, with no sync to notice it
  const changed = `${entry('19:00', '19:20', 'Evening walk #topic/c')}\n`;
  const output = await fix(() => fs.writeFileSync(logFile(), changed));
  expect(output).toContain('file may have changed');
  expect(fs.readFileSync(logFile(), 'utf8')).toBe(changed);
}, 60000);

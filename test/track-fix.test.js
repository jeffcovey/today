import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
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
// `beforeAnswer` runs first, and may return an answer other than yes.
function fix(beforeAnswer = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [trackBin, 'fix'], { cwd: root, env });
    let output = '';
    let answered = 0;
    const read = chunk => {
      output += chunk;
      const asked = output.split('[YES/no/quit]').length - 1;
      for (; answered < asked; answered++) {
        child.stdin.write(`${beforeAnswer() || 'yes'}\n`);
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
  // The command ends with `bin/plugins sync`. Any read syncs the time log too,
  // without the packages that command needs.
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

// Tag every untagged line, as the auto-tagger would
const tagAll = tag => fs.writeFileSync(logFile(), fs.readFileSync(logFile(), 'utf8')
  .split('\n').map(line => (line && !line.includes('#') ? `${line} #topic/${tag}` : line)).join('\n'));
const syncNow = () => spawnSync(process.execPath, [trackBin, 'today'], { cwd: root, env });

test('topic tags added while a question is open do not stop the later fixes', async () => {
  write(entry('02:00', '16:30', 'Alpha'), entry('03:00', '16:00', 'Beta'));
  let answers = 0;
  await fix(() => {
    if (++answers !== 2) return;
    // The vault watcher syncs after the first fix, and its sync adds tags
    tagAll('x');
    syncNow();
  });
  expect(logged()).toEqual([['Alpha #topic/x', 120], ['Beta #topic/x', 120]]);
}, 60000);

test('an entry with a tagged look-alike is left alone once it is tagged too', async () => {
  write(entry('02:00', '16:30', 'Alpha'), entry('03:00', '16:00', 'Beta #topic/a'), entry('03:00', '16:00', 'Beta'));
  let answers = 0;
  const output = await fix(() => {
    if (++answers !== 2) return 'yes';
    tagAll('x');
    syncNow();
    return 'no'; // to the one that had its tag all along
  });
  expect(output).toContain('Entry not found');
  expect(logged()).toEqual([['Alpha #topic/x', 120], ['Beta #topic/a', 780], ['Beta #topic/x', 780]]);
}, 60000);

test('an entry that had its tag all along does not stand in for one that is gone', async () => {
  write(entry('01:00', '15:00', 'Reading'), entry('01:01', '14:00', 'Reading'), entry('01:01', '14:00', 'Reading #topic/a'));
  let answers = 0;
  const output = await fix(() => {
    if (++answers > 1) return 'no';
    // Its look-alike changes too, so the old description of that one is no guide
    write(entry('01:00', '15:00', 'Reading'), entry('01:01', '14:00', 'Reading #topic/b'));
    syncNow();
    return 'yes';
  });
  expect(output).toContain('Entry not found');
  expect(logged()).toEqual([['Reading', 840], ['Reading #topic/b', 779]]);
}, 60000);

test('nor does an entry given tags on top of the one that is gone', async () => {
  write(entry('01:00', '15:00', 'Reading #topic/a'), entry('01:01', '14:00', 'Reading #topic/a'), entry('01:01', '14:00', 'Reading'));
  let answers = 0;
  const output = await fix(() => {
    if (++answers > 1) return 'no';
    write(entry('01:00', '15:00', 'Reading #topic/a'), entry('01:01', '14:00', 'Reading #topic/a #topic/b'));
    syncNow();
    return 'yes';
  });
  expect(output).toContain('Entry not found');
  expect(logged()).toEqual([['Reading #topic/a', 840], ['Reading #topic/a #topic/b', 779]]);
}, 60000);

test('one of two identical entries is not removed once the other is gone', async () => {
  write(entry('01:00', '15:00', 'Reading'), entry('01:00', '15:00', 'Reading'));
  const output = await fix(() => {
    write(entry('01:00', '15:00', 'Reading #topic/a'));
    syncNow();
    return 'yes';
  });
  expect(output).toContain('Entry not found');
  expect(logged()).toEqual([['Reading #topic/a', 840]]);
}, 60000);

test('all spare copies of an entry can be removed in one run', async () => {
  write(...Array(3).fill(entry('01:00', '11:00', 'Reading')));
  await fix();
  expect(logged()).toHaveLength(1);
}, 60000);

test('a fix to a tagged look-alike does not block one to an entry tagged since', async () => {
  write(entry('03:00', '16:00', 'Beta #topic/a'), entry('03:00', '16:00', 'Beta'));
  let answers = 0;
  await fix(() => {
    if (++answers !== 2) return;
    tagAll('a');
    syncNow();
  });
  expect(logged()).toEqual([['Beta #topic/a', 120], ['Beta #topic/a', 120]]);
}, 60000);

test('an unstopped entry suggested for removal is not suggested for stopping too', async () => {
  write(
    entry('01:00', '15:00', 'Work'),
    entry('01:01', '', 'Work #topic/b'),
    entry('01:01', '', 'Work'),
    entry('02:00', '14:00', 'Other #topic/c')
  );
  const output = await fix(() => 'no');
  expect(output).toContain('Remove duplicate: "Work"');
  expect(output.match(/Stop running timer: /g)).toHaveLength(1);
}, 60000);

test('topic tags added by a full sync do not stop the later fixes', async () => {
  write(
    entry('01:00', '02:00', 'Reading'),
    entry('01:01', '01:50', 'Reading'),
    entry('02:00', '16:30', 'Forgotten timer'),
    entry('03:00', '16:00', 'Second forgotten timer'),
    entry('19:00', '19:20', 'Evening walk')
  );
  // Tag every untagged line before a full sync, as the auto-tagger would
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

test('a long duplicate is offered for removal only', async () => {
  write(
    entry('01:00', '15:00', 'Work #topic/b'),
    entry('01:01', '14:00', 'Work #topic/b')
  );
  const output = await fix();
  expect(output).toContain('Generated 2 suggested fixes');
  expect(logged()).toEqual([['Work #topic/b', 120]]);
}, 60000);

test.each([
  ['a correction', [['01:00', '15:30']]],
  ['a removal', [['01:00', '15:00'], ['01:00', '01:10'], ['02:00', '14:00']]]
])('%s is not written to a file that changed while the question was open', async (_what, times) => {
  write(...times.map(([start, end]) => entry(start, end, 'Reading #topic/a')));
  // Another device adds a line at the top, and no sync has noticed
  const changed = `${entry('00:10', '00:20', 'Early call #topic/c')}\n${fs.readFileSync(logFile(), 'utf8')}`;
  let answers = 0;
  let after;
  const output = await fix(() => {
    if (answers++ === 0) fs.writeFileSync(logFile(), changed);
    else after ??= fs.readFileSync(logFile(), 'utf8');
  });
  expect(output).toContain('file may have changed');
  expect(after ?? fs.readFileSync(logFile(), 'utf8')).toBe(changed);
}, 60000);

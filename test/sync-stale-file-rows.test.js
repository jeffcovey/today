import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns } from '../src/plugin-schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Rows of files that are moved, deleted, emptied, or newly excluded must leave
// the cache; they used to survive even full syncs (#621).
describe('stale rows for files no longer in the source (#621)', () => {
  let tmp, vault, db, plugin, cfg, ctx;
  const SOURCE = 'markdown-tasks/local';

  const write = (rel, body) => {
    const file = path.join(vault, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const rel = (vaultRel) => path.relative(repoRoot, path.join(vault, vaultRel));
  const filesInDb = () => [...new Set(
    db.prepare('SELECT metadata FROM tasks WHERE source = ?').all(SOURCE)
      .map(r => path.relative(path.relative(repoRoot, vault), JSON.parse(r.metadata).file_path))
  )].sort();
  const snapshot = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const readWithPrelude = async (prelude, options = {}) => {
    fs.writeFileSync(path.join(tmp, 'reader.js'), `#!/usr/bin/env node
${prelude}
await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, 'plugins/markdown-tasks/read.js')).href)});
`);
    fs.chmodSync(path.join(tmp, 'reader.js'), 0o755);
    return syncPluginSource(
      { ...plugin, _path: tmp, commands: { read: './reader.js' } },
      'local', { ...cfg, include_completed: false }, ctx, { _caller: 'test', ...options }
    );
  };
  // A full read without touching the real vault-changes baseline: the plugin
  // only goes incremental when LAST_SYNC_TIME is set.
  const fullSync = async (config = cfg) => {
    db.prepare('UPDATE sync_metadata SET last_synced_at = NULL').run();
    return syncPluginSource(plugin, 'local', config, ctx, { _caller: 'test' });
  };

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-rows-'));
    vault = path.join(tmp, 'vault');
    write('projects/drink-less.md', '- [ ] Pour it out\n- [ ] Buy seltzer\n');
    write('projects/keep.md', '- [ ] Stay\n');
    write('archive/old.md', '- [ ] Ancient\n');
    write('notes/archive/nested.md', '- [ ] Nested archive\n');
    write('exports/bear/note.md', '- [ ] Bear export\n');
    write('exports/other/note.md', '- [ ] Other export\n');
    write('templates/t.md', '- [ ] Template task\n');

    db = new Database(path.join(tmp, 'test.db'));
    db.exec(`CREATE TABLE tasks (${getSqlColumns('tasks')})`);
    db.exec(`CREATE TABLE sync_metadata (
      source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT,
      last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);

    plugin = {
      name: 'markdown-tasks', type: 'tasks',
      _path: path.join(repoRoot, 'plugins', 'markdown-tasks'),
      commands: { read: './read.js' }
    };
    cfg = { directory: path.relative(repoRoot, vault), exclude_paths: 'templates,.obsidian' };
    ctx = { db, vaultPath: vault };
    await fullSync();
    expect(filesInDb()).toEqual([
      'archive/old.md', 'exports/bear/note.md', 'exports/other/note.md',
      'notes/archive/nested.md', 'projects/drink-less.md', 'projects/keep.md'
    ]);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('full sync drops rows of a moved file', async () => {
    fs.mkdirSync(path.join(vault, 'projects/completed'));
    fs.renameSync(path.join(vault, 'projects/drink-less.md'), path.join(vault, 'projects/completed/drink-less.md'));
    await fullSync();
    expect(filesInDb()).toContain('projects/completed/drink-less.md');
    expect(filesInDb()).not.toContain('projects/drink-less.md');
  });

  test('full sync drops rows of a file emptied of tasks', async () => {
    write('projects/keep.md', 'No tasks here any more\n');
    await fullSync();
    expect(filesInDb()).not.toContain('projects/keep.md');
  });

  test('a full scan with no matches clears cached rows for existing empty files', async () => {
    for (const file of filesInDb()) write(file, 'No tasks here\n');
    const result = await fullSync();
    expect(result.success).toBe(true);
    expect(snapshot()).toEqual([]);
  });

  test('a complete scan preserves the cache when only an empty mount point remains', async () => {
    const before = snapshot();
    fs.rmSync(vault, { recursive: true });
    fs.mkdirSync(vault);
    const result = await fullSync();
    expect(result.success).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  test('an explicit filtered deletion still clears rows when every source file is gone', async () => {
    fs.rmSync(vault, { recursive: true });
    fs.mkdirSync(vault);
    const result = await syncPluginSource(plugin, 'local', cfg, ctx, {
      fileFilter: rel('projects/keep.md'), _caller: 'test'
    });
    expect(result.success).toBe(true);
    expect(filesInDb()).not.toContain('projects/keep.md');
    expect(filesInDb()).toContain('archive/old.md');
  });

  test('grep errors fail the sync and preserve the cache even with partial output', async () => {
    const before = snapshot();
    const result = await readWithPrelude(`
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.execFileSync = () => {
  throw Object.assign(new Error('grep traversal failed'), {
    status: 2, stdout: ${JSON.stringify(path.join(vault, 'projects/keep.md') + '\n')}
  });
};
syncBuiltinESMExports();
`);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Cannot find task files');
    expect(snapshot()).toEqual(before);
  });

  test.each([false, true])('read errors fail the sync and preserve the cache (filtered: %s)', async (filtered) => {
    const before = snapshot();
    const file = path.join(vault, 'projects/keep.md');
    const result = await readWithPrelude(`
import fs from 'node:fs';
const originalRead = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (file === ${JSON.stringify(file)}) throw new Error('read denied');
  return originalRead.call(this, file, ...args);
};
`, filtered ? { fileFilter: rel('projects/keep.md') } : {});
    expect(result.success).toBe(false);
    expect(result.message).toContain('Cannot read task file');
    expect(snapshot()).toEqual(before);
  });

  test.each([false, true])('files deleted before reading are skipped and reconciled (filtered: %s)', async (filtered) => {
    const file = path.join(vault, 'projects/keep.md');
    const result = await readWithPrelude(`
import fs from 'node:fs';
const originalRead = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (file === ${JSON.stringify(file)}) fs.rmSync(file);
  return originalRead.call(this, file, ...args);
};
`, filtered ? { fileFilter: rel('projects/keep.md') } : {});
    expect(result.success).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(filesInDb()).not.toContain('projects/keep.md');
    expect(filesInDb()).toContain('projects/drink-less.md');
    const processed = JSON.parse(db.prepare('SELECT last_sync_files FROM sync_metadata WHERE source = ?').get(SOURCE).last_sync_files);
    expect(processed).not.toContain(rel('projects/keep.md'));
  });

  test.each([false, true])('the cache is preserved if the vault disappears during reading (after a successful read: %s)', async (afterRead) => {
    const before = snapshot();
    const result = await readWithPrelude(`
import fs from 'node:fs';
const originalRead = fs.readFileSync;
let reads = 0;
fs.readFileSync = function(file, ...args) {
  if (typeof file === 'string' && file.startsWith(${JSON.stringify(vault + path.sep)})
      && reads++ >= ${afterRead ? 1 : 0}) {
    fs.rmSync(${JSON.stringify(vault)}, { recursive: true, force: true });
  }
  return originalRead.call(this, file, ...args);
};
`);
    expect(result.success).toBe(false);
    expect(result.message).toContain('Cannot read task file');
    expect(snapshot()).toEqual(before);
  });

  test('full sync drops rows of a newly excluded folder, at any depth', async () => {
    await fullSync({ ...cfg, exclude_paths: 'templates,.obsidian,archive,exports/bear' });
    expect(filesInDb()).toEqual(['exports/other/note.md', 'projects/drink-less.md', 'projects/keep.md']);
  });

  test('a config change forces a full read even when a sync time is recorded', async () => {
    // A recorded sync time would normally make the plugin incremental; the new
    // exclude_paths must reconcile anyway, without clearing sync_metadata.
    db.prepare(`UPDATE sync_metadata SET last_synced_at = datetime('now')`).run();
    await syncPluginSource(plugin, 'local', { ...cfg, exclude_paths: 'templates,archive' }, ctx, { _caller: 'test' });
    expect(filesInDb()).not.toContain('archive/old.md');
    expect(filesInDb()).not.toContain('notes/archive/nested.md');
  });

  test('a filtered sync of an excluded file drops its rows', async () => {
    const config = { ...cfg, exclude_paths: 'templates,archive' };
    const result = await syncPluginSource(plugin, 'local', config, ctx, {
      fileFilter: rel('archive/old.md'), _caller: 'test'
    });
    expect(result.success).toBe(true);
    expect(filesInDb()).not.toContain('archive/old.md');
    expect(filesInDb()).toContain('notes/archive/nested.md');
  });

  test('a filtered sync of an unrelated file drops rows of files gone from disk', async () => {
    fs.rmSync(path.join(vault, 'projects/drink-less.md'));
    write('projects/keep.md', '- [ ] Stay\n- [ ] Also stay\n');
    await syncPluginSource(plugin, 'local', cfg, ctx, { fileFilter: rel('projects/keep.md'), _caller: 'test' });
    expect(filesInDb()).not.toContain('projects/drink-less.md');
    expect(db.prepare('SELECT count(*) AS n FROM tasks WHERE id LIKE ?').get('%keep.md%').n).toBe(2);
  });

  describe('plugin-reported reads', () => {
    let stubDir;
    const stub = (output) => {
      fs.writeFileSync(path.join(stubDir, 'read.js'),
        `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(output))});\n`);
      fs.chmodSync(path.join(stubDir, 'read.js'), 0o755);
      return { ...plugin, _path: stubDir, commands: { read: './read.js' } };
    };
    beforeEach(() => { stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-stub-')); });
    afterEach(() => fs.rmSync(stubDir, { recursive: true, force: true }));

    test('keep rows of unprocessed files that still exist (#508), drop rows of deleted ones', async () => {
      fs.rmSync(path.join(vault, 'archive/old.md'));
      const p = stub({ entries: [], files_processed: [], incremental: true });
      await syncPluginSource(p, 'local', cfg, ctx, { _caller: 'test' });
      expect(filesInDb()).toEqual([
        'exports/bear/note.md', 'exports/other/note.md',
        'notes/archive/nested.md', 'projects/drink-less.md', 'projects/keep.md'
      ]);
    });

    // Entries stored before readers left kept Resilio conflict files out. The
    // file is still there and hasn't changed, so the read doesn't name it.
    test.each([
      ['with nothing new', []],
      ['with a changed file', ['projects/keep.md']],
    ])('an incremental read %s drops rows stored from a Resilio conflict file', async (_, changed) => {
      const conflict = 'projects/keep.sync-conflict-20260102-030405-ABCDEF7.md';
      const lookalike = 'projects/keep.sync-conflict-draft.md';
      const onlyCopy = 'projects/gone.sync-conflict-20260102-030405-ABCDEF7.md';
      const read = files => stub({
        entries: files.map(file => ({ id: `${rel(file)}:1`, title: 'Stay', status: 'open', metadata: JSON.stringify({ file_path: rel(file) }) })),
        files_processed: files.map(rel),
        incremental: true
      });
      for (const file of [conflict, lookalike, onlyCopy]) write(file, '- [ ] Stay\n');
      const insert = db.prepare('INSERT INTO tasks (id, source, title, status, metadata) VALUES (?, ?, ?, ?, ?)');
      for (const file of [conflict, lookalike, onlyCopy]) {
        insert.run(`${SOURCE}:${rel(file)}:1`, SOURCE, 'Stay', 'open', JSON.stringify({ file_path: rel(file) }));
      }
      const before = filesInDb();
      await syncPluginSource(read(changed), 'local', cfg, ctx, { _caller: 'test' });
      expect(filesInDb()).toEqual(before.filter(file => file !== conflict));
      expect(before).toContain(conflict);
      expect(fs.existsSync(path.join(vault, conflict))).toBe(true);
    });

    test('an empty incremental read clears rows of the files it processed', async () => {
      const p = stub({ entries: [], files_processed: [rel('projects/keep.md')], incremental: true });
      await syncPluginSource(p, 'local', cfg, ctx, { _caller: 'test' });
      expect(filesInDb()).not.toContain('projects/keep.md');
      expect(filesInDb()).toContain('projects/drink-less.md');
    });

    test('validation failure preserves the cache before reconciling a moved file', async () => {
      const before = snapshot();
      fs.renameSync(path.join(vault, 'projects/keep.md'), path.join(vault, 'projects/moved.md'));
      const p = stub({
        entries: [{ id: `${rel('projects/moved.md')}:1`, status: 'open' }],
        files_processed: [rel('projects/moved.md')],
        files_complete: true
      });
      const result = await syncPluginSource(p, 'local', cfg, ctx, { _caller: 'test' });
      expect(result.success).toBe(false);
      expect(result.message).toContain('invalid data');
      expect(snapshot()).toEqual(before);
    });

    test('insertion failure rolls back reconciliation and processed-file replacement', async () => {
      const before = snapshot();
      const metadataBefore = db.prepare('SELECT last_synced_at, extra_data FROM sync_metadata WHERE source = ?').get(SOURCE);
      fs.renameSync(path.join(vault, 'projects/keep.md'), path.join(vault, 'projects/moved.md'));
      db.exec(`CREATE TRIGGER reject_task BEFORE INSERT ON tasks
        WHEN NEW.title = 'Reject me'
        BEGIN SELECT RAISE(ABORT, 'insertion failed'); END`);
      const p = stub({
        entries: [
          { id: `${rel('projects/drink-less.md')}:1`, title: 'Replacement', status: 'open' },
          { id: `${rel('projects/moved.md')}:1`, title: 'Reject me', status: 'open' }
        ],
        files_processed: [rel('projects/drink-less.md'), rel('projects/moved.md')],
        files_complete: true
      });
      const outcome = await syncPluginSource(p, 'local', cfg, ctx, { _caller: 'test' })
        .catch(error => error.message);
      expect(outcome).toBe('insertion failed');
      expect(snapshot()).toEqual(before);
      expect(db.prepare('SELECT last_synced_at, extra_data FROM sync_metadata WHERE source = ?').get(SOURCE)).toEqual(metadataBefore);
    });
  });

  test('Unicode paths clear obsolete rows after edits', async () => {
    const file = 'projects/📋.md';
    write(file, '- [ ] First\n- [ ] Second\n');
    await fullSync();
    write(file, '- [ ] Only\n');
    await syncPluginSource(plugin, 'local', cfg, ctx, { fileFilter: rel(file), _caller: 'test' });
    expect(db.prepare('SELECT title FROM tasks WHERE id IN (?, ?)').all(
      `${SOURCE}:${rel(file)}:1`, `${SOURCE}:${rel(file)}:2`
    )).toEqual([{ title: 'Only' }]);
  });

  test('Unicode paths clear rows after emptying', async () => {
    const file = 'projects/📋.md';
    write(file, '- [ ] First\n');
    await fullSync();
    write(file, 'No tasks\n');
    await syncPluginSource(plugin, 'local', cfg, ctx, { fileFilter: rel(file), _caller: 'test' });
    expect(filesInDb()).not.toContain(file);
  });

  test('Unicode paths clear rows after moves', async () => {
    const file = 'projects/📋.md';
    write(file, '- [ ] First\n');
    await fullSync();
    fs.renameSync(path.join(vault, file), path.join(vault, 'projects/moved.md'));
    await fullSync();
    expect(filesInDb()).not.toContain(file);
    expect(filesInDb()).toContain('projects/moved.md');
  });

  test('per-file deletes match the exact path, not a LIKE pattern', async () => {
    write('projects/a_b.md', '- [ ] Underscore\n');
    write('projects/aXb.md', '- [ ] Lookalike\n');
    write('projects/Keep.md', '- [ ] Capitalised\n');
    await fullSync();
    await syncPluginSource(plugin, 'local', cfg, ctx, {
      fileFilter: [rel('projects/a_b.md'), rel('projects/keep.md')].join(','), _caller: 'test'
    });
    expect(filesInDb()).toEqual(expect.arrayContaining(['projects/aXb.md', 'projects/Keep.md']));
  });
});

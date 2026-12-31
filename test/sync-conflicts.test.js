import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { resilioOriginal } from '../src/sync-conflicts.js';
import { VaultFileIndex, queryFiles } from '../src/vault-file-index.js';
import { walkMarkdownFiles } from '../src/plan-utils.js';

// resilio-conflict-cleanup keeps a conflict file that differs from its
// original, so whatever reads notes has to leave it out.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFLICT = 'note.sync-conflict-20260102-030405-ABCDEF7.md';
const NEWER = 'note.sync-conflict-20260103-030405-ABCDEF7.md';
// Ordinary notes whose names only resemble one.
const LOOKALIKES = [
  'about sync-conflict-files.md',
  'note.sync-conflict-draft.md',
  'note sync-conflict-20260102-030405-ABCDEF7.md',
  'note.sync-conflict-20260102-030405.md',
];

describe('resilioOriginal', () => {
  test.each([
    [CONFLICT, 'note.md'],
    [`/vault/notes/${CONFLICT}`, '/vault/notes/note.md'],
    [`/vault/x.sync-conflict-20260102-030405-ABCDEF7.d/${CONFLICT}`, '/vault/x.sync-conflict-20260102-030405-ABCDEF7.d/note.md'],
    ['a.b.sync-conflict-20260102-030405-ABCDEF7.txt', 'a.b.txt'],
    ['note.sync-conflict-20260102-030405-ABCDEF7.sync-conflict-20260103-030405-ABCDEF7.md', 'note.md'],
  ])('%s is another version of %s', (name, original) => {
    expect(resilioOriginal(name)).toBe(original);
  });

  test.each(['note.md', ...LOOKALIKES, 'x.sync-conflict-20260102-030405-ABCDEF7.d/note.md'])('%s is not a conflict file', name => {
    expect(resilioOriginal(name)).toBe(null);
  });
});

describe('kept Resilio conflict files are not read as notes', () => {
  let root;
  let notes;
  const read = (plugin, config, fileFilter = '', { from = repoRoot, lastSyncTime = '' } = {}) => {
    const { status, stdout } = spawnSync(process.execPath, [path.join(from, 'plugins', plugin, 'read.js')], {
      cwd: root,
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'config.toml'),
        PLUGIN_CONFIG: JSON.stringify(config),
        LAST_SYNC_TIME: lastSyncTime,
        READ_ONLY: '',
        FILE_FILTER: fileFilter,
      },
      encoding: 'utf8',
    });
    expect(status).toBe(0);
    return JSON.parse(stdout);
  };
  const files = () => Object.fromEntries(fs.readdirSync(notes).map(name => [name, fs.readFileSync(path.join(notes, name), 'utf8')]));
  const inNotes = name => `vault/notes/${name}`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-conflicts-'));
    notes = path.join(root, 'vault', 'notes');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(root, 'config.toml'), 'timezone = "UTC"\n');
    for (const name of ['note.md', CONFLICT, ...LOOKALIKES]) {
      fs.writeFileSync(path.join(notes, name), '---\nrecurrence: daily\n---\n\n- [ ] Water the plants\n');
    }
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const wanted = ['note.md', ...LOOKALIKES].sort();
  const all = [...wanted, CONFLICT];
  const fromId = entry => path.basename(entry.id.replace(/:\d+$/, ''));
  const fromPath = entry => path.basename(JSON.parse(entry.metadata).file_path);

  describe.each([
    ['markdown-tasks', { directory: 'vault' }, fromId],
    ['markdown-projects', { directory: 'vault/notes' }, fromId],
    ['markdown-routines', { routines_directory: 'vault/notes' }, fromPath],
    ['markdown-recipes', { recipes_directory: 'vault/notes' }, fromId],
  ])('%s', (plugin, config, fileOf) => {
    const filesIn = output => [...new Set(output.entries.map(fileOf))].sort();

    test('a full read', () => {
      const before = files()[CONFLICT];
      expect(filesIn(read(plugin, config))).toEqual(wanted);
      expect(files()[CONFLICT]).toBe(before);
    });

    test('a read of files named to it', () => {
      expect(filesIn(read(plugin, config, all.map(inNotes).join(',')))).toEqual(wanted);
    });

    test('with no original, the newest one is read', () => {
      fs.rmSync(path.join(notes, 'note.md'));
      const left = [...LOOKALIKES, CONFLICT].sort();
      expect(filesIn(read(plugin, config))).toEqual(left);
      expect(filesIn(read(plugin, config, left.map(inNotes).join(',')))).toEqual(left);

      fs.writeFileSync(path.join(notes, NEWER), files()[CONFLICT]);
      const newest = [...LOOKALIKES, NEWER].sort();
      expect(filesIn(read(plugin, config))).toEqual(newest);
      expect(filesIn(read(plugin, config, [...newest, CONFLICT].map(inNotes).join(',')))).toEqual(newest);
    });
  });

  // The conflict file that is read from then on hasn't changed, so a read of
  // changed files has to find it by the name of the one that is gone.
  describe('tasks, once the version that was read is deleted', () => {
    const filesIn = output => output.entries.map(fromId);
    const steps = [['note.md', [NEWER]], [NEWER, [CONFLICT]], [CONFLICT, []]];

    beforeEach(() => {
      for (const name of LOOKALIKES) fs.rmSync(path.join(notes, name));
      fs.writeFileSync(path.join(notes, NEWER), files()[CONFLICT]);
    });

    test('a read that names it', () => {
      for (const [gone, nowRead] of steps) {
        fs.rmSync(path.join(notes, gone));
        expect(filesIn(read('markdown-tasks', { directory: 'vault' }, inNotes(gone)))).toEqual(nowRead);
      }
    });

    test('an incremental read', () => {
      // vault-changes keeps its record in the .data directory of the code that
      // runs, so run a copy.
      const from = path.join(root, 'app');
      fs.cpSync(notes, path.join(root, 'vault', 'other'), { recursive: true });
      for (const dir of ['src', 'plugins/markdown-tasks', '.data']) fs.mkdirSync(path.join(from, dir), { recursive: true });
      for (const name of fs.readdirSync(path.join(repoRoot, 'src')).filter(name => name.endsWith('.js'))) {
        fs.copyFileSync(path.join(repoRoot, 'src', name), path.join(from, 'src', name));
      }
      for (const name of ['package.json', 'plugins/markdown-tasks/read.js']) fs.copyFileSync(path.join(repoRoot, name), path.join(from, name));
      fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(from, 'node_modules'));
      const baseline = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { updateBaseline } from ${JSON.stringify(pathToFileURL(path.join(from, 'src/vault-changes.js')).href)};
        updateBaseline({ directory: ${JSON.stringify(path.join(root, 'vault'))} });
      `], { cwd: from, encoding: 'utf8' });
      expect(baseline.status).toBe(0);

      // Outside the tasks directory, though the record has it.
      fs.rmSync(path.join(root, 'vault', 'other', 'note.md'));
      const readChanges = () => filesIn(read('markdown-tasks', { directory: 'vault/notes/' }, '', { from, lastSyncTime: new Date().toISOString() }));
      expect(readChanges()).toEqual([]);
      for (const [gone, nowRead] of steps) {
        fs.rmSync(path.join(notes, gone));
        expect(readChanges()).toEqual(nowRead);
      }
    });
  });

  test('the cleanup restores the version that was read, so nothing changes with it', () => {
    for (const name of [...LOOKALIKES, 'note.md']) fs.rmSync(path.join(notes, name));
    fs.writeFileSync(path.join(notes, NEWER), '- [ ] Water the garden\n');
    const titles = () => read('markdown-tasks', { directory: 'vault' }).entries.map(entry => entry.title);
    expect(titles()).toEqual(['Water the garden']);
    const { cleaned, kept } = read('resilio-conflict-cleanup', { directory: 'vault' });
    expect({ cleaned, kept }).toEqual({ cleaned: 1, kept: 1 });
    expect(Object.keys(files()).sort()).toEqual(['note.md', CONFLICT]);
    expect(titles()).toEqual(['Water the garden']);
  });

  test('Dataview queries, though the index still has the file for its own page', async () => {
    const vault = path.join(root, 'vault');
    const index = await new VaultFileIndex(vault).get();
    const names = list => list.map(file => path.basename(file.path)).sort();
    expect(names(queryFiles(index, vault, 'notes'))).toEqual(wanted);
    expect(names(queryFiles(index, vault))).toEqual(wanted);
    expect(names(index)).toEqual([...all].sort());
  });

  test('walkMarkdownFiles', () => {
    expect(walkMarkdownFiles(notes).map(file => path.basename(file)).sort()).toEqual(wanted);
  });
});

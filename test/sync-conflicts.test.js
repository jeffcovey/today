import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { resilioOriginal } from '../src/sync-conflicts.js';
import { VaultFileIndex, filesInFolder } from '../src/vault-file-index.js';
import { walkMarkdownFiles } from '../src/plan-utils.js';

// resilio-conflict-cleanup keeps a conflict file that differs from its
// original, so whatever reads notes has to leave it out.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFLICT = 'note.sync-conflict-20260102-030405-ABCDEF7.md';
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
  const read = (plugin, config, fileFilter = '') => {
    const { status, stdout } = spawnSync(process.execPath, [path.join(repoRoot, 'plugins', plugin, 'read.js')], {
      cwd: root,
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'config.toml'),
        PLUGIN_CONFIG: JSON.stringify(config),
        LAST_SYNC_TIME: '',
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

    test('one with no original is the only copy, so it is read', () => {
      fs.rmSync(path.join(notes, 'note.md'));
      const only = [...LOOKALIKES, CONFLICT].sort();
      expect(filesIn(read(plugin, config))).toEqual(only);
      expect(filesIn(read(plugin, config, only.map(inNotes).join(',')))).toEqual(only);
    });
  });

  test('Dataview queries, though the index still has the file for its own page', async () => {
    const vault = path.join(root, 'vault');
    const index = await new VaultFileIndex(vault).get();
    const names = list => list.map(file => path.basename(file.path)).sort();
    expect(names(filesInFolder(index, 'notes', vault))).toEqual(wanted);
    expect(names(index)).toEqual([...all].sort());
  });

  test('walkMarkdownFiles', () => {
    expect(walkMarkdownFiles(notes).map(file => path.basename(file)).sort()).toEqual(wanted);
  });
});

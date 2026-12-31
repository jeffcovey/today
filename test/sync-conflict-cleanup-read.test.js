import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const YEAR = 365 * 24 * 60 * 60;

describe.each([
  ['resilio-conflict-cleanup', 'note.sync-conflict-20260102-030405-ABCDEF7.md', 'No sync-conflict files found'],
  ['obsidian-sync-conflict-cleanup', 'note.!sync', 'No Obsidian Sync conflict files found'],
])('%s read plugin', (plugin, conflict, nothingFound) => {
  const readScript = fileURLToPath(new URL(`../plugins/${plugin}/read.js`, import.meta.url));
  let root;
  const at = name => path.join(root, 'vault', 'notes', name);
  const write = (name, text, age = 0) => {
    fs.writeFileSync(at(name), text);
    const time = Date.now() / 1000 - age;
    fs.utimesSync(at(name), time, time);
  };
  const clean = () => {
    const { status, stdout } = spawnSync(process.execPath, [readScript], {
      env: { ...process.env, PROJECT_ROOT: root, PLUGIN_CONFIG: JSON.stringify({ directory: 'vault' }) },
      encoding: 'utf8',
    });
    expect(status).toBe(0);
    return JSON.parse(stdout);
  };
  const files = () => Object.fromEntries(fs.readdirSync(at('')).map(name => [name, fs.readFileSync(at(name), 'utf8')]));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'conflict-cleanup-'));
    fs.mkdirSync(at(''), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([['is older', YEAR, 0], ['is newer', 0, YEAR]])('keeps a conflict that differs and %s', (_, age, originalAge) => {
    write('note.md', 'edited here', originalAge);
    write(conflict, 'edited there', age);
    expect(clean()).toEqual({
      found: 1, cleaned: 0, kept: 1, actions: [{ action: 'kept', file: conflict }],
      message: `0 cleaned up, 1 not known to be exact copies, so kept: notes/${conflict}`,
    });
    expect(files()).toEqual({ 'note.md': 'edited here', [conflict]: 'edited there' });
  });

  test.each([['older', YEAR], ['newer', 0]])('deletes an exact copy that is %s', (_, age) => {
    write('note.md', 'text', 10);
    write(conflict, 'text', age);
    expect(clean()).toEqual({ found: 1, cleaned: 1, kept: 0, actions: [{ action: 'removed_duplicate', file: conflict }] });
    expect(files()).toEqual({ 'note.md': 'text' });
  });

  test('keeps the file that a link of the plain name leads to', () => {
    write(conflict, 'text');
    fs.symlinkSync(conflict, at('note.md'));
    expect(clean().cleaned).toBe(0);
    expect(files()).toEqual({ 'note.md': 'text', [conflict]: 'text' });
  });

  test('gives a conflict without its original the plain name', () => {
    write(conflict, 'text');
    expect(clean().cleaned).toBe(1);
    expect(files()).toEqual({ 'note.md': 'text' });
    expect(clean()).toEqual({ cleaned: 0, message: nothingFound });
  });
});

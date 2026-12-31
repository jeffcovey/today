import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const readScript = fileURLToPath(new URL('../plugins/icloud-conflict-cleanup/read.js', import.meta.url));
const YEAR = 365 * 24 * 60 * 60;

describe('icloud-conflict-cleanup read plugin', () => {
  let root;
  const at = name => path.join(root, 'vault', name);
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
  const files = (folder = '') => Object.fromEntries(fs.readdirSync(at(folder)).sort().map(name => [name, fs.readFileSync(at(path.join(folder, name)), 'utf8')]));

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'icloud-cleanup-'));
    fs.mkdirSync(at(''));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([['is older', YEAR, 0], ['is newer', 0, YEAR]])('keeps a numbered file that differs and %s', (_, age, originalAge) => {
    fs.mkdirSync(at('scans'));
    write('scans/scan.jpg', 'page one', originalAge);
    write('scans/scan 2.jpg', 'page two', age);
    expect(clean()).toEqual({
      found: 1, cleaned: 0, kept: 1, actions: [{ action: 'kept', file: 'scan 2.jpg' }],
      message: '0 cleaned up, 1 not known to be exact copies, so kept: scans/scan 2.jpg',
    });
    expect(files('scans')).toEqual({ 'scan.jpg': 'page one', 'scan 2.jpg': 'page two' });
  });

  test('deletes an exact copy, older or newer', () => {
    write('note.md', 'text', 10);
    write('note 2.md', 'text', YEAR);
    write('note 3.md', 'text');
    expect(clean().cleaned).toBe(2);
    expect(files()).toEqual({ 'note.md': 'text' });
  });

  test('leaves other names with a number alone', () => {
    for (const name of ['a.tar.gz', 'a 2.tar.gz', 'b.md', 'b 12.md', 'c-2.md']) write(name, 'text');
    expect(clean()).toEqual({ cleaned: 0, message: 'No iCloud duplicate files found' });
  });

  test('keeps the file that a link of the plain name leads to', () => {
    write('scan 2.jpg', 'page two');
    fs.symlinkSync('scan 2.jpg', at('scan.jpg'));
    expect(clean().cleaned).toBe(0);
    expect(files()).toEqual({ 'scan.jpg': 'page two', 'scan 2.jpg': 'page two' });
  });
});

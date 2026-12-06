import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readScript = path.join(repoRoot, 'plugins/now-updates/read.js');

// A sync of now-updates runs bin/today from PROJECT_ROOT. Each test puts a
// stub bin/today there, with a schedule that allows an update at any hour.
describe('now-updates read', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'now-updates-'));
    fs.mkdirSync(path.join(root, 'bin'));
    fs.mkdirSync(path.join(root, 'vault'));
    fs.writeFileSync(path.join(root, 'config.toml'), [
      'timezone = "UTC"',
      'vault_path = "vault"',
      'wake_time = "01:00"',
      'bed_time = "24:00"',
      ''
    ].join('\n'));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function stubToday(script) {
    const stub = path.join(root, 'bin/today');
    fs.writeFileSync(stub, `#!/bin/sh\n${script}\n`);
    fs.chmodSync(stub, 0o755);
  }

  function runReader() {
    const result = spawnSync(process.execPath, [readScript], {
      cwd: root,
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'config.toml'),
        CONTEXT_ONLY: '',
        PLUGIN_CONFIG: JSON.stringify({ instructions: 'Write a short update.', context_profile: 'now' })
      },
      encoding: 'utf8'
    });
    return { status: result.status, stderr: result.stderr, output: JSON.parse(result.stdout) };
  }

  test('writes the update bin/today returns', () => {
    stubToday('echo "All caught up."');
    const result = runReader();

    expect(result.status).toBe(0);
    expect(result.output.metadata.updateGenerated).toBe(true);
    expect(result.output.message).toBeUndefined();
    expect(fs.readFileSync(path.join(root, 'vault/now.md'), 'utf8')).toContain('All caught up.');
  });

  test('says why when bin/today fails, e.g. on a bad context profile', () => {
    stubToday([
      'echo "gathering context" >&2',
      'echo \'ERROR: Unknown context profile "now": add [context_profiles.now] to the config\' >&2',
      'exit 1'
    ].join('\n'));
    const result = runReader();

    expect(result.status).toBe(0);
    expect(result.output.metadata.updateGenerated).toBe(false);
    expect(result.output.metadata.reason).toBe(
      'update failed: ERROR: Unknown context profile "now": add [context_profiles.now] to the config'
    );
    // The sync shows a context plugin's message
    expect(result.output.message).toMatch(/^Update failed: ERROR: Unknown context profile "now"/);
    expect(result.stderr).toContain('now-updates: update failed: ERROR: Unknown context profile "now"');
    expect(fs.existsSync(path.join(root, 'vault/now.md'))).toBe(false);
  });

  test('reports the error, not Node.js\'s closing line, when bin/today crashes', () => {
    stubToday([
      'echo "TypeError: profile is not iterable" >&2',
      'echo "    at main (file:///app/bin/today:12:11)" >&2',
      'echo "" >&2',
      'echo "Node.js v22.0.0" >&2',
      'exit 1'
    ].join('\n'));
    const result = runReader();

    expect(result.output.metadata.reason).toBe('update failed: TypeError: profile is not iterable');
    expect(result.output.message).toBe('Update failed: TypeError: profile is not iterable');
  });

  test('names the exit status when bin/today fails without a message', () => {
    stubToday('exit 3');
    const result = runReader();

    expect(result.output.metadata.reason).toBe('update failed: bin/today exited with status 3');
    expect(result.output.message).toBe('Update failed: bin/today exited with status 3');
  });
});

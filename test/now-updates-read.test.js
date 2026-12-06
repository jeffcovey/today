import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const readScript = path.join(repoRoot, 'plugins', 'now-updates', 'read.js');

describe('now-updates read.js', () => {
  let tempRoot;
  let argsFile;

  // A stand-in bin/today: records its arguments, then runs the given body
  function writeFakeToday(body) {
    const binDir = path.join(tempRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, 'today');
    fs.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n${body}\n`);
    fs.chmodSync(script, 0o755);
  }

  function runRead(pluginConfig = {}) {
    const result = spawnSync('node', [readScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PROJECT_ROOT: tempRoot,
        CONFIG_PATH: path.join(tempRoot, 'config.toml'),
        CONTEXT_ONLY: 'false',
        NOW_UPDATES_GENERATING: '',
        PLUGIN_CONFIG: JSON.stringify({ instructions: 'Say what to do now.', ...pluginConfig }),
      },
    });
    return { ...result, json: JSON.parse(result.stdout.trim().split('\n').pop()) };
  }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'now-updates-read-'));
    argsFile = path.join(tempRoot, 'args.txt');
    // Waking hours all day, so an update is always due on an empty file
    fs.writeFileSync(path.join(tempRoot, 'config.toml'), [
      'timezone = "UTC"',
      'vault_path = "vault"',
      'wake_time = "01:00"',
      'bed_time = "24:00"',
      '',
    ].join('\n'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('passes the model setting to bin/today and writes the update', () => {
    writeFakeToday("echo 'Fake update body'");

    const { status, json } = runRead({ model: 'example-model' });

    expect(status).toBe(0);
    expect(json.metadata.updateGenerated).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').split('\n');
    expect(args[args.indexOf('--model') + 1]).toBe('example-model');
    expect(fs.readFileSync(path.join(tempRoot, 'vault', 'now.md'), 'utf8')).toContain('Fake update body');
  });

  test('passes the lean and model settings to bin/today together', () => {
    writeFakeToday("echo 'Fake update body'");

    const { status, json } = runRead({ model: 'example-model', lean: true });

    expect(status).toBe(0);
    expect(json.metadata.updateGenerated).toBe(true);
    const args = fs.readFileSync(argsFile, 'utf8').split('\n');
    expect(args).toContain('--lean');
    expect(args[args.indexOf('--model') + 1]).toBe('example-model');
  });

  test('records why the update failed instead of dropping the error', () => {
    writeFakeToday("echo 'Error: unknown model example-typo' >&2\nexit 1");

    const { status, json, stderr } = runRead({ model: 'example-typo' });

    expect(status).toBe(0);
    expect(json.metadata.updateGenerated).toBe(false);
    expect(json.metadata.reason).toContain('update failed');
    expect(json.metadata.reason).toContain('unknown model example-typo');
    expect(stderr).toContain('unknown model example-typo');
    // The plugin loader shows only a context plugin's top-level message
    expect(json.message).toContain('unknown model example-typo');
    expect(fs.existsSync(path.join(tempRoot, 'vault', 'now.md'))).toBe(false);
  });

  test('reports an error the claude CLI printed on stdout', () => {
    writeFakeToday("echo 'API Error: model example-typo not found'\nexit 1");

    const { json } = runRead({ model: 'example-typo' });

    expect(json.metadata.reason).toContain('model example-typo not found');
    expect(json.message).toContain('model example-typo not found');
  });

  test('leaves the message unset when the update succeeds', () => {
    writeFakeToday("echo 'Fake update body'");

    expect(runRead().json.message).toBeUndefined();
  });

  test('records when bin/today printed nothing', () => {
    writeFakeToday('exit 0');

    const { json } = runRead();

    expect(json.metadata.updateGenerated).toBe(false);
    expect(json.metadata.reason).toBe('update produced no output');
  });

  test('passes the context profile setting to bin/today with lean and model', () => {
    writeFakeToday("echo 'All caught up.'");

    const { status, json } = runRead({ context_profile: 'now', lean: true, model: 'example-model' });

    expect(status).toBe(0);
    expect(json.metadata.updateGenerated).toBe(true);
    expect(json.message).toBeUndefined();
    const args = fs.readFileSync(argsFile, 'utf8').split('\n');
    expect(args[args.indexOf('--context-profile') + 1]).toBe('now');
    expect(args).toContain('--lean');
    expect(args[args.indexOf('--model') + 1]).toBe('example-model');
    expect(fs.readFileSync(path.join(tempRoot, 'vault', 'now.md'), 'utf8')).toContain('All caught up.');
  });

  test('leaves out --context-profile when none is set', () => {
    writeFakeToday("echo 'Fake update body'");

    runRead();

    expect(fs.readFileSync(argsFile, 'utf8').split('\n')).not.toContain('--context-profile');
  });

  test('says why when bin/today fails, e.g. on a bad context profile', () => {
    writeFakeToday([
      'echo "gathering context" >&2',
      'echo \'ERROR: Unknown context profile "now": add [context_profiles.now] to the config\' >&2',
      'exit 1'
    ].join('\n'));

    const { status, json, stderr } = runRead({ context_profile: 'now' });

    expect(status).toBe(0);
    expect(json.metadata.updateGenerated).toBe(false);
    expect(json.metadata.reason).toBe(
      'update failed: ERROR: Unknown context profile "now": add [context_profiles.now] to the config'
    );
    // The sync shows a context plugin's message
    expect(json.message).toMatch(/^now\.md not updated: update failed: ERROR: Unknown context profile "now"/);
    expect(stderr).toContain('now-updates: update failed: ERROR: Unknown context profile "now"');
    expect(fs.existsSync(path.join(tempRoot, 'vault', 'now.md'))).toBe(false);
  });

  test('reports the error, not Node.js\'s closing line, when bin/today crashes', () => {
    writeFakeToday([
      'echo "TypeError: profile is not iterable" >&2',
      'echo "    at main (file:///app/bin/today:12:11)" >&2',
      'echo "" >&2',
      'echo "Node.js v22.0.0" >&2',
      'exit 1'
    ].join('\n'));

    const { json } = runRead({ context_profile: 'now' });

    expect(json.metadata.reason).toBe('update failed: TypeError: profile is not iterable');
    expect(json.message).toBe('now.md not updated: update failed: TypeError: profile is not iterable');
  });

  test('names the exit status when bin/today fails without a message', () => {
    writeFakeToday('exit 3');

    const { json } = runRead({ context_profile: 'now' });

    expect(json.metadata.reason).toBe('update failed: exit status 3');
    expect(json.message).toBe('now.md not updated: update failed: exit status 3');
  });
});

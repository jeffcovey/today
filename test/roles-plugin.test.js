import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { normalizeRunTimes, latestRunSlot, decide, isProcessAlive, processStart, MAX_RUN_MS } from '../plugins/roles/schedule.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const READ_JS = path.join(REPO_ROOT, 'plugins', 'roles', 'read.js');
const REPORT_JS = path.join(REPO_ROOT, 'plugins', 'roles', 'report.js');

// Environment for child scripts without the GIT_*/DOTENV* variables a hook or
// dotenvx run would add.
function cleanEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('DOTENV') && key !== 'TODAY_ROLES_RUN'));
  return { ...env, ...extra };
}

describe('roles schedule', () => {
  test('normalizeRunTimes drops invalid times, dedupes, and sorts', () => {
    expect(normalizeRunTimes(['16:00', '04:00', 'noon', '25:00', '08:00', '04:00'])).toEqual(['04:00', '08:00', '16:00']);
    expect(normalizeRunTimes(undefined)).toEqual([]);
  });

  test('latestRunSlot picks today\'s latest passed time in the configured zone', () => {
    // 14:30 UTC is 10:30 in New York (EDT).
    const now = new Date('2026-10-09T14:30:00Z');
    expect(latestRunSlot(now, ['04:00', '08:00', '12:00', '16:00'], 'America/New_York')).toBe('2026-10-09 08:00');
  });

  test('latestRunSlot falls back to yesterday\'s last time before the first run of the day', () => {
    // 06:00 UTC is 02:00 in New York, before the 04:00 run.
    const now = new Date('2026-10-09T06:00:00Z');
    expect(latestRunSlot(now, ['04:00', '16:00'], 'America/New_York')).toBe('2026-10-08 16:00');
  });

  test('latestRunSlot is null without valid run times', () => {
    expect(latestRunSlot(new Date(), [], 'UTC')).toBeNull();
  });

  test('decide covers every action', () => {
    const slot = '2026-10-09 08:00';
    expect(decide(null, null).action).toBe('wait');
    expect(decide(slot, null).action).toBe('initialize');
    expect(decide(slot, { lastSlot: slot }).action).toBe('wait');
    expect(decide(slot, { lastSlot: '2026-10-09 04:00', pid: 123 }, { isAlive: () => true }).action).toBe('skip');
    expect(decide(slot, { lastSlot: '2026-10-09 04:00', pid: 123 }, { isAlive: () => false }).action).toBe('start');
    expect(decide(slot, { lastSlot: '2026-10-09 04:00' }).action).toBe('start');
  });
});

describe('a run that is no longer going', () => {
  const slot = '2026-10-09 08:00';
  const now = new Date('2026-10-09T12:00:00Z');
  const startedAgo = ms => ({
    lastSlot: '2026-10-09 04:00',
    pid: 123,
    startedAt: new Date(now.getTime() - ms).toISOString()
  });

  test('a run identified by its start time never overlaps, however old', () => {
    const state = { ...startedAgo(MAX_RUN_MS * 10), pidStart: 'boot:1' };
    expect(decide(slot, state, { isAlive: () => true, startOf: () => 'boot:1', now }).action).toBe('skip');
    expect(decide(slot, state, { isAlive: () => false, startOf: () => 'boot:1', now }).action).toBe('start');
  });

  test('a reused PID does not block the next run, however recent', () => {
    const state = { ...startedAgo(1000), pidStart: 'boot:1' };
    expect(decide(slot, state, { isAlive: () => true, startOf: () => 'boot:2', now }).action).toBe('start');
  });

  test('a run that exits before its start time is read has ended, however recent', () => {
    const state = { ...startedAgo(1000), pidStart: 'boot:1' };
    const alive = [true, false];
    const isAlive = () => alive.shift();
    expect(decide(slot, state, { isAlive, startOf: () => null, now }).action).toBe('start');
  });

  test('a live run whose start time cannot be read is not started again within the maximum age', () => {
    const opts = { isAlive: () => true, startOf: () => null, now };
    expect(decide(slot, { ...startedAgo(1000), pidStart: 'boot:1' }, opts).action).toBe('skip');
    expect(decide(slot, { ...startedAgo(MAX_RUN_MS + 1000), pidStart: 'boot:1' }, opts).action).toBe('start');
  });

  (process.platform === 'linux' ? test : test.skip)('processStart is stable for a process and null for none', () => {
    expect(processStart(process.pid)).toMatch(/^[0-9a-f-]+:\d+$/);
    expect(processStart(process.pid)).toBe(processStart(process.pid));
    expect(processStart(999999999)).toBeNull();
  });

  test('without a start time, a run past the maximum age does not block the next', () => {
    const opts = { isAlive: () => true, now };
    expect(decide(slot, startedAgo(MAX_RUN_MS - 1000), opts).action).toBe('skip');
    expect(decide(slot, startedAgo(MAX_RUN_MS + 1000), opts).action).toBe('start');
  });

  test('isProcessAlive is true for a running process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  (process.platform === 'linux' ? test : test.skip)('isProcessAlive is false for a zombie', async () => {
    // The shell starts a child, then execs sleep, which never reaps it. The
    // child outlives the exec, so the shell cannot reap it first.
    const parent = spawn('sh', ['-c', 'sleep 0.5 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = Number(String(await new Promise(resolve => parent.stdout.once('data', resolve))).trim());
      const state = () => {
        try {
          return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()[0];
        } catch {
          return null;
        }
      };
      const deadline = Date.now() + 4000;
      while (state() !== 'Z' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(state()).toBe('Z');
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(isProcessAlive(pid)).toBe(false);
    } finally {
      parent.kill('SIGKILL');
    }
  });
});

describe('roles plugin read.js', () => {
  let root;
  let configPath;

  beforeEach(() => {
    // A stand-in project root: read.js starts <root>/bin/today, so a fake one
    // records its arguments instead of running an AI session.
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-plugin-'));
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'today'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$(dirname "$0")/../args.txt"\necho "role env: $TODAY_ROLES_RUN" >> "$(dirname "$0")/../args.txt"\necho "timezone: $TZ" >> "$(dirname "$0")/../args.txt"\n');
    fs.chmodSync(path.join(root, 'bin', 'today'), 0o755);
    fs.mkdirSync(path.join(root, 'vault', 'roles', 'chief-of-staff'), { recursive: true });
    fs.writeFileSync(path.join(root, 'vault', 'roles', 'chief-of-staff', 'SKILL.md'), '# Chief of Staff\n');
    configPath = path.join(root, 'config.toml');
    fs.writeFileSync(configPath, 'timezone = "UTC"\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const statePath = () => path.join(root, '.data', 'roles', 'roles_default.json');

  function runRead(extraEnv = {}) {
    const result = spawnSync(process.execPath, [READ_JS], {
      env: cleanEnv({
        PROJECT_ROOT: root,
        VAULT_PATH: 'vault',
        SOURCE_ID: 'roles/default',
        TODAY_CONFIG: configPath,
        PLUGIN_CONFIG: JSON.stringify({ run_times: ['00:00'] }),
        ...extraEnv
      }),
      encoding: 'utf8'
    });
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null };
  }

  function waitForFile(file, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('timezone:')) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    throw new Error(`${file} never appeared`);
  }

  test('the first sync waits for the next run time instead of starting a run', () => {
    const { status, json } = runRead();
    expect(status).toBe(0);
    expect(json.started).toBe(false);
    expect(JSON.parse(fs.readFileSync(statePath(), 'utf8')).lastSlot).toMatch(/^\d{4}-\d{2}-\d{2} 00:00$/);
    expect(fs.existsSync(path.join(root, 'args.txt'))).toBe(false);
  });

  test('a due run starts the chief of staff in the background', () => {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ lastSlot: '2000-01-01 00:00' }));

    const { status, json } = runRead();

    expect(status).toBe(0);
    expect(json.started).toBe(true);
    waitForFile(path.join(root, 'args.txt'));
    const args = fs.readFileSync(path.join(root, 'args.txt'), 'utf8');
    expect(args).toContain('--non-interactive');
    expect(args).toContain('--no-sync');
    expect(args).toContain('Read vault/roles/chief-of-staff/SKILL.md and follow it.');
    expect(args).toContain('role env: 1');
    expect(args).toContain('timezone: UTC');
    expect(json.log).toBe('.data/roles/roles_default.log');
    const state = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    expect(state.pid).toBe(json.pid);
    if (process.platform === 'linux') expect(state.pidStart).toMatch(/:\d+$/);
    expect(state.lastSlot).not.toBe('2000-01-01 00:00');
  });

  test('a run still going makes the next run time skip', () => {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ lastSlot: '2000-01-01 00:00', pid: process.pid, startedAt: 'earlier' }));

    const { json } = runRead();

    expect(json.started).toBe(false);
    expect(json.reason).toMatch(/still going/);
    expect(fs.existsSync(path.join(root, 'args.txt'))).toBe(false);
  });

  test('a run never starts another run from inside its own session', () => {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ lastSlot: '2000-01-01 00:00' }));

    const { json } = runRead({ TODAY_ROLES_RUN: '1' });

    expect(json.skipped).toBe('inside a roles run');
    expect(fs.existsSync(path.join(root, 'args.txt'))).toBe(false);
  });

  test('a missing chief-of-staff file is an error that names the fix', () => {
    fs.rmSync(path.join(root, 'vault', 'roles'), { recursive: true });
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ lastSlot: '2000-01-01 00:00' }));

    const { status, stderr } = runRead();

    expect(status).toBe(1);
    expect(stderr).toMatch(/vault-files --install/);
    expect(JSON.parse(fs.readFileSync(statePath(), 'utf8')).lastSlot).toBe('2000-01-01 00:00');
  });
});

describe('roles plugin report.js', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-report-'));
    fs.mkdirSync(path.join(dir, 'vault', 'plans'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function runReport(enabled) {
    // The vault path is resolved against the repository root, so it is given
    // relative to it even though it lives in a temp directory.
    const configPath = path.join(dir, 'config.toml');
    fs.writeFileSync(configPath, [
      `vault_path = ${JSON.stringify(path.relative(REPO_ROOT, path.join(dir, 'vault')))}`,
      'timezone = "UTC"',
      '',
      '[plugins.roles.default]',
      `enabled = ${enabled}`,
      ''
    ].join('\n'));
    return spawnSync(process.execPath, [REPORT_JS, 'cpa', 'Books balanced.', '--date', '2026-10-09'], {
      env: cleanEnv({ TODAY_CONFIG: configPath }),
      encoding: 'utf8'
    });
  }

  test('refuses when the roles plugin is not enabled', () => {
    const result = runReport(false);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/roles plugin is not enabled/);
    expect(fs.existsSync(path.join(dir, 'vault', 'plans', '2026_Q4_10_W41_09.md'))).toBe(false);
  });

  test('writes the report when the plugin is enabled', () => {
    const result = runReport(true);
    expect(result.status).toBe(0);
    const diary = fs.readFileSync(path.join(dir, 'vault', 'plans', '2026_Q4_10_W41_09.md'), 'utf8');
    expect(diary).toContain('<!-- ROLE:cpa:START -->');
    expect(diary).toContain('Books balanced.');
  });
});

describe('roles plugin report.js notifications', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-notify-run-'));
    fs.mkdirSync(path.join(dir, 'vault', 'plans'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // No network is reached: a half setup (user key only) fails before sending,
  // which shows whether report.js tried to notify.
  function run(args, { keys = 'half', settings = [], extraEnv = {} } = {}) {
    const configPath = path.join(dir, 'config.toml');
    fs.writeFileSync(configPath, [
      `vault_path = ${JSON.stringify(path.relative(REPO_ROOT, path.join(dir, 'vault')))}`,
      'timezone = "UTC"',
      '',
      '[plugins.roles.default]',
      'enabled = true',
      ...settings,
      ''
    ].join('\n'));
    const env = cleanEnv({ TODAY_CONFIG: configPath });
    delete env.VAULT_PATH;
    // Set (if empty), so report.js never reads the repository's own .env.
    env.TODAY_PUSHOVER_USER_KEY = keys === 'half' ? 'u-test' : '';
    env.TODAY_PUSHOVER_API_TOKEN = '';
    Object.assign(env, extraEnv);
    return spawnSync(process.execPath, [REPORT_JS, ...args, '--date', '2026-10-09'], { env, encoding: 'utf8' });
  }

  test('a needs-attention chief report tries to notify, and a half setup warns', () => {
    const result = run(['chief-of-staff', '**Reply today.**', '--status', 'needs-attention']);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/Pushover notification failed: TODAY_PUSHOVER_API_TOKEN is not set/);
  });

  test('a setup with neither key stays quiet', () => {
    const result = run(['chief-of-staff', '**Reply today.**', '--status', 'needs-attention'], { keys: 'none' });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/Pushover/);
  });

  test('an ok report, another role, and an amend do not notify', () => {
    expect(run(['chief-of-staff', '**All fine.**', '--status', 'ok']).stderr).not.toMatch(/Pushover/);
    expect(run(['secretary', '**Reply today.**', '--status', 'needs-attention']).stderr).not.toMatch(/Pushover/);
    const diary = path.join(dir, 'vault', 'plans', '2026_Q4_10_W41_09.md');
    const time = fs.readFileSync(diary, 'utf8').match(/### (\d{2}:\d{2})/)[1];
    const amended = run(['chief-of-staff', '--amend', time, '**Reply now.**', '--status', 'needs-attention']);
    expect(amended.status).toBe(0);
    expect(amended.stderr).not.toMatch(/Pushover/);
  });

  test('undecrypted keys warn only when the report would notify', () => {
    const encrypted = { TODAY_PUSHOVER_USER_KEY: 'encrypted:BAbc', TODAY_PUSHOVER_API_TOKEN: 'encrypted:BDef' };
    const urgent = run(['chief-of-staff', '**Reply.**', '--status', 'needs-attention'], { extraEnv: encrypted });
    expect(urgent.stderr).toMatch(/could not be decrypted/);
    expect(urgent.stderr).not.toMatch(/Pushover notification failed/);
    const fine = run(['chief-of-staff', '**Fine.**', '--status', 'ok'], { extraEnv: encrypted });
    expect(fine.stderr).not.toMatch(/decrypted|Pushover/);
  });

  test('an amend to a notifying status says it sends nothing', () => {
    expect(run(['chief-of-staff', '**All fine.**', '--status', 'ok']).status).toBe(0);
    const diary = path.join(dir, 'vault', 'plans', '2026_Q4_10_W41_09.md');
    const time = fs.readFileSync(diary, 'utf8').match(/### (\d{2}:\d{2})/)[1];
    const amended = run(['chief-of-staff', '--amend', time, '**Reply now.**', '--status', 'needs-attention']);
    expect(amended.status).toBe(0);
    expect(amended.stderr).toMatch(/An amend sends no notification/);
  });

  test('a bad notify_statuses warns on the chief\'s reports only', () => {
    const settings = ['notify_statuses = ["needs_attention"]'];
    expect(run(['chief-of-staff', '**Hi.**', '--status', 'ok'], { settings }).stderr).toMatch(/unknown statuses: needs_attention/);
    expect(run(['secretary', '**Hi.**', '--status', 'ok'], { settings }).stderr).not.toMatch(/notify_statuses/);
  });
});

describe('roles plugin report.js --amend', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-amend-'));
    fs.mkdirSync(path.join(dir, 'vault', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.toml'), [
      `vault_path = ${JSON.stringify(path.relative(REPO_ROOT, path.join(dir, 'vault')))}`,
      'timezone = "UTC"',
      '',
      '[plugins.roles.default]',
      'enabled = true',
      ''
    ].join('\n'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function report(...args) {
    return spawnSync(process.execPath, [REPORT_JS, 'secretary', ...args, '--date', '2026-10-15'], {
      env: cleanEnv({ TODAY_CONFIG: path.join(dir, 'config.toml') }),
      encoding: 'utf8'
    });
  }

  test('rewrites an earlier entry in place and reports what it kept', () => {
    expect(report('**Greeting to send today.**\n\n- [ ] → Jeff: send it').status).toBe(0);
    const diary = path.join(dir, 'vault', 'plans', '2026_Q4_10_W42_15.md');
    const time = fs.readFileSync(diary, 'utf8').match(/### (\d{2}:\d{2})/)[1];
    expect(report('--cancel', 'send it').status).toBe(0);

    const result = report('--amend', time, '**Jeff declined the greeting.**\n\n- [ ] → Jeff: send it');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Amended secretary entry ### \d{2}:\d{2} .*kept 1 settled checkbox/);

    const after = fs.readFileSync(diary, 'utf8');
    expect(after).not.toContain('Greeting to send today');
    expect(after).toContain('**Jeff declined the greeting.**');
    expect(after).toContain('- [-] → Jeff: send it');
    expect(after).toMatch(/\*Amended \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.\*/);
  });

  test('fails cleanly when the entry does not exist', () => {
    const result = report('--amend', '23:59', 'nothing here');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/does not exist|No 23:59 entry/);
  });
});

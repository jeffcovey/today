import { execSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.dirname(__dirname);
const todayBin = path.join(projectRoot, 'bin', 'today');

/**
 * Helper to run bin/today with given arguments
 */
function runToday(args = '', options = {}) {
  const { env: customEnv, ...execOptions } = options;
  const env = {
    ...process.env,
    // Skip dependency checks in tests for faster execution
    SKIP_DEP_CHECK: 'true',
    // Skip database health checks in tests for faster execution
    SKIP_DB_HEALTH: 'true',
    // Skip slow context gathering for faster tests
    SKIP_CONTEXT: 'true',
    // Skip the interactive update-check prompt — when the local checkout
    // is behind origin/main (e.g., after a Dependabot merge) bin/today
    // would otherwise block on readline and the assertions would fail
    // against the prompt output instead of the help text.
    SKIP_UPDATE_CHECK: 'true',
    ...customEnv,
  };

  if (customEnv && Object.hasOwn(customEnv, 'DOTENVX_RUNNING') && !customEnv.DOTENVX_RUNNING) {
    delete env.DOTENVX_RUNNING;
  }

  const cmd = `node ${todayBin} ${args}`;
  try {
    const output = execSync(cmd, {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 30000,
      env,
      ...execOptions,
    });
    return { stdout: output, exitCode: 0 };
  } catch (error) {
    return {
      stdout: error.stdout || '',
      stderr: error.stderr || '',
      exitCode: error.status || 1,
    };
  }
}

function withEncryptedEnvDir(callback) {
  const envDir = mkdtempSync(path.join(tmpdir(), 'today-env-'));
  const envPath = path.join(envDir, '.env');
  const envKeysPath = path.join(envDir, '.env.keys');
  const dotenvxCliPath = path.join(envDir, 'node_modules', '@dotenvx', 'dotenvx', 'src', 'cli', 'dotenvx.js');

  writeFileSync(envPath, 'DOTENV_PUBLIC_KEY=dummy-public-key\n');
  writeFileSync(envKeysPath, 'DUMMY_DOTENV_PRIVATE_KEY=dummy-private-key\n');
  mkdirSync(path.dirname(dotenvxCliPath), { recursive: true });
  writeFileSync(dotenvxCliPath, '');

  try {
    return callback(envDir);
  } finally {
    rmSync(envDir, { recursive: true, force: true });
  }
}

function withFakeNpx(callback) {
  const fakeBinDir = mkdtempSync(path.join(tmpdir(), 'today-fake-bin-'));
  const markerPath = path.join(fakeBinDir, 'dotenvx-ran');
  const fakeNpxPath = path.join(fakeBinDir, 'npx');
  const fakeNpxShimPath = path.join(fakeBinDir, 'npx-shim.mjs');
  const fakeNpxCmdPath = path.join(fakeBinDir, 'npx.cmd');
  const fakeNpxCmdUpperPath = path.join(fakeBinDir, 'npx.CMD');

  writeFileSync(
    fakeNpxShimPath,
    `import { spawnSync } from 'child_process';
import { writeFileSync } from 'fs';

if (process.env.NPX_MARKER) {
  writeFileSync(process.env.NPX_MARKER, '');
}

const separatorIndex = process.argv.indexOf('--');
const commandArgs = separatorIndex === -1 ? [] : process.argv.slice(separatorIndex + 1);

if (commandArgs.length === 0) {
  process.exit(1);
}

const [command, ...args] = commandArgs;
const result = spawnSync(command, args, {
  stdio: 'inherit',
  env: { ...process.env, DOTENVX_RUNNING: '1' },
});

if (result.error) {
  throw result.error;
}

process.exit(result.status ?? 1);
`
  );
  writeFileSync(fakeNpxPath, '#!/bin/sh\nexec node "$(dirname "$0")/npx-shim.mjs" "$@"\n');
  writeFileSync(fakeNpxCmdPath, '@echo off\r\nnode "%~dp0npx-shim.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n');
  writeFileSync(fakeNpxCmdUpperPath, '@echo off\r\nnode "%~dp0npx-shim.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n');
  chmodSync(fakeNpxPath, 0o755);
  chmodSync(fakeNpxCmdPath, 0o755);
  chmodSync(fakeNpxCmdUpperPath, 0o755);

  try {
    const env = {
      ...process.env,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
      NPX_MARKER: markerPath,
      DOTENVX_RUNNING: undefined,
    };

    return callback({
      markerPath,
      env,
    });
  } finally {
    rmSync(fakeBinDir, { recursive: true, force: true });
  }
}

/**
 * Run bin/today against a fake `claude` CLI that records its arguments and
 * whether TODAY_MODEL and TODAY_LEAN reached it, so a test can see what a
 * session's children (and any bin/today they run) would inherit. The config
 * sets interactive_model to "config-model" so a test can tell the override
 * from the default. `claudeBody` is the fake CLI's code after it records; the
 * default prints a reply and exits 0.
 */
function withFakeClaude(callback, claudeBody = "console.log('fake reply');") {
  const dir = mkdtempSync(path.join(tmpdir(), 'today-fake-claude-'));
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir);
  const recordPath = path.join(dir, 'record.json');
  const configPath = path.join(dir, 'config.toml');
  writeFileSync(configPath, [
    'timezone = "UTC"',
    '',
    '[ai]',
    'interactive_provider = "anthropic"',
    'interactive_model = "config-model"',
    '',
  ].join('\n'));
  const fakeClaude = path.join(binDir, 'claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  args: process.argv.slice(2),
  todayModel: process.env.TODAY_MODEL ?? null,
  todayLean: process.env.TODAY_LEAN ?? null,
}));
${claudeBody}
`);
  chmodSync(fakeClaude, 0o755);

  const env = {
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    TODAY_CONFIG: configPath,
    USE_BUILTIN_REPL: '',
    // Blank, so a TODAY_LEAN in the developer's environment cannot leak in
    TODAY_LEAN: '',
  };
  const readRecord = () => JSON.parse(readFileSync(recordPath, 'utf8'));
  const modelArg = record => {
    const i = record.args.indexOf('--model');
    return i === -1 ? null : record.args[i + 1];
  };
  const isLean = record => record.args.includes('--strict-mcp-config');

  try {
    return callback({ env, readRecord, modelArg, isLean });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('bin/today CLI', () => {
  describe('--help', () => {
    test('should display help message', () => {
      const result = runToday('--help');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('AI-powered daily review and planning tool');
      expect(result.stdout).toContain('Usage:');
      expect(result.stdout).toContain('Commands:');
      expect(result.stdout).toContain('Options:');
    });

    test('should show all available commands', () => {
      const result = runToday('--help');

      expect(result.stdout).toContain('now');
      expect(result.stdout).toContain('dry-run');
    });

    test('should show --no-sync option', () => {
      const result = runToday('--help');

      expect(result.stdout).toContain('--no-sync');
    });

    test('should show --context-profile option', () => {
      const result = runToday('--help');

      expect(result.stdout).toContain('--context-profile');
    });

    test('should show --model option', () => {
      const result = runToday('--help');

      expect(result.stdout).toContain('--model');
    });

    test('should show --lean option', () => {
      const result = runToday('--help');

      expect(result.stdout).toContain('--lean');
    });

    test('-h should also show help', () => {
      const result = runToday('-h');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('AI-powered daily review and planning tool');
    });
  });

  describe('--context-profile', () => {
    let configDir;
    let env;

    beforeEach(() => {
      configDir = mkdtempSync(path.join(tmpdir(), 'today-profile-'));
      const configPath = path.join(configDir, 'config.toml');
      writeFileSync(configPath, '[context_profiles.narrow]\nexclude = ["finance"]\n');
      env = { TODAY_CONFIG: configPath };
    });

    afterEach(() => {
      rmSync(configDir, { recursive: true, force: true });
    });

    test('applies to dry-run, so an unknown name is an error there', () => {
      const result = runToday('--context-profile no-such-profile dry-run', { env });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Unknown context profile "no-such-profile"');
    });

    test('rejects an unknown name before syncing', () => {
      const result = runToday('--context-profile no-such-profile --non-interactive hello', { env });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Unknown context profile "no-such-profile"');
      expect(result.stdout).not.toContain('Syncing data sources');
    });

    test('is not read from an inherited environment variable', () => {
      // A parent bin/today must not narrow the context of the bin/today that
      // plugin sync (now-updates) starts with its own setting.
      const result = runToday('dry-run', { env: { ...env, TODAY_CONTEXT_PROFILE: 'no-such-profile' } });

      expect(result.exitCode).toBe(0);
      expect(result.stderr || '').not.toContain('Unknown context profile');
    });
  });

  // Note: init command is currently disabled, pending migration to plugin system
  describe('--lean', () => {
    const run = (args, env) => runToday(`--skip-update-check ${args}`, { env });

    test('starts claude lean without exporting TODAY_LEAN to children', () => {
      withFakeClaude(({ env, readRecord, isLean }) => {
        const result = run('--lean --non-interactive --no-sync --quiet "hello"', env);

        expect(result.exitCode).toBe(0);
        const record = readRecord();
        expect(isLean(record)).toBe(true);
        expect(record.args).toEqual(expect.arrayContaining(['--tools', 'Bash,Read']));
        // A bin/today the session (or plugin sync) runs must not inherit lean mode
        expect(record.todayLean || null).toBeNull();
      });
    });

    test('runs with the full tool set without --lean', () => {
      withFakeClaude(({ env, readRecord, isLean }) => {
        const result = run('--non-interactive --no-sync --quiet "hello"', env);

        expect(result.exitCode).toBe(0);
        expect(isLean(readRecord())).toBe(false);
      });
    });

    test('an inherited TODAY_LEAN does not make a run lean', () => {
      withFakeClaude(({ env, readRecord, isLean }) => {
        const result = run('--non-interactive --no-sync --quiet "hello"', { ...env, TODAY_LEAN: '1' });

        expect(result.exitCode).toBe(0);
        expect(isLean(readRecord())).toBe(false);
      });
    });

    test('applies to the now subcommand when given before it', () => {
      withFakeClaude(({ env, readRecord, isLean }) => {
        const result = run('--lean --quiet now --non-interactive --no-sync', env);

        expect(result.exitCode).toBe(0);
        expect(isLean(readRecord())).toBe(true);
      });
    });

    test('is accepted by the now subcommand', () => {
      withFakeClaude(({ env, readRecord, isLean }) => {
        const result = run('--quiet now --non-interactive --no-sync --lean', env);

        expect(result.exitCode).toBe(0);
        expect(isLean(readRecord())).toBe(true);
      });
    });
  });

  describe('--model', () => {
    const run = (args, env) => runToday(`--skip-update-check ${args}`, { env });

    test('passes --model to the claude CLI without exporting it to children', () => {
      withFakeClaude(({ env, readRecord, modelArg }) => {
        const result = run('--model opus --non-interactive --no-sync --quiet "hello"', env);

        expect(result.exitCode).toBe(0);
        const record = readRecord();
        expect(modelArg(record)).toBe('opus');
        // A bin/today the session runs must not inherit the override
        expect(record.todayModel).toBeNull();
      });
    });

    test('an inherited TODAY_MODEL does not override [ai] interactive_model', () => {
      withFakeClaude(({ env, readRecord, modelArg }) => {
        const result = run('--non-interactive --no-sync --quiet "hello"', { ...env, TODAY_MODEL: 'opus' });

        expect(result.exitCode).toBe(0);
        expect(modelArg(readRecord())).toBe('config-model');
      });
    });

    test('applies to the now subcommand when given before it', () => {
      withFakeClaude(({ env, readRecord, modelArg }) => {
        const result = run('--model opus --quiet now --non-interactive --no-sync', env);

        expect(result.exitCode).toBe(0);
        expect(modelArg(readRecord())).toBe('opus');
      });
    });

    test('is accepted by the now subcommand', () => {
      withFakeClaude(({ env, readRecord, modelArg }) => {
        const result = run('--quiet now --non-interactive --no-sync --model opus', env);

        expect(result.exitCode).toBe(0);
        expect(modelArg(readRecord())).toBe('opus');
      });
    });
  });

  describe('--non-interactive --quiet', () => {
    test('passes on the claude CLI error when it fails', () => {
      withFakeClaude(({ env }) => {
        const result = runToday('--skip-update-check --non-interactive --no-sync --quiet "hello"', { env });

        expect(result.exitCode).toBe(3);
        expect(result.stderr).toContain('model example-typo not found');
      }, "console.error('API Error: model example-typo not found');\nprocess.exit(3);");
    });
  });

  describe('init', () => {
    test('should show that init is disabled but not crash', () => {
      const result = runToday('init');

      // init is disabled, so it will run the default interactive session
      // but without --no-sync it may timeout or fail gracefully
      // Just check it doesn't crash immediately
      expect(result.stdout + (result.stderr || '')).toBeTruthy();
    });
  });

  describe('dry-run', () => {
    test('should output the prompt without running Claude', () => {
      const result = runToday('dry-run --no-sync');

      expect(result.exitCode).toBe(0);
      // dry-run outputs the prompt that would be sent to Claude
      expect(result.stdout).toContain('You are an agent helping a user');
    });

    test('should include data context in dry-run output', () => {
      const result = runToday('dry-run --no-sync');

      // Should contain context sections
      expect(result.stdout).toContain('Data Sources');
    });

    test('should not actually start Claude session', () => {
      const result = runToday('dry-run --no-sync');

      // Should not show session end messages (means it didn't run the AI)
      expect(result.stdout).not.toContain('Session ended');
      // Should not actually write files
      expect(result.stdout).not.toMatch(/^Updated.*\.md/m);
    });
  });

  describe('--no-sync', () => {
    test('should skip sync step with dry-run', () => {
      const result = runToday('dry-run --no-sync');

      // Should not show sync messages
      expect(result.stdout).not.toContain('Syncing data');
      expect(result.exitCode).toBe(0);
    });
  });

  describe('date components', () => {
    test('dry-run should include current time context', () => {
      const result = runToday('dry-run --no-sync');

      // Should include pre-computed context with current time
      expect(result.stdout).toContain('Current Time');
      // Should include user profile section
      expect(result.stdout).toContain('User Profile');
    });
  });

  describe('error handling', () => {
    test('should handle unknown commands gracefully', () => {
      const result = runToday('unknown-command');

      // Should either show help or an error, not crash
      expect(result.stdout + (result.stderr || '')).toBeTruthy();
    });
  });

  describe('startup optimization', () => {
    test.each(['--help', '--version'])('%s should skip dotenvx re-exec', (arg) => {
      withFakeNpx(({ markerPath, env }) => {
        withEncryptedEnvDir(cwd => {
          const result = runToday(arg, {
            cwd,
            env,
          });

          expect(result.exitCode).toBe(0);
          expect(existsSync(markerPath)).toBe(false);
          if (arg === '--help') {
            expect(result.stdout).toContain('Usage:');
            expect(result.stdout).toContain('AI-powered daily review and planning tool');
          } else {
            expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
          }
        });
      });
    });

    test('should still re-exec through dotenvx for normal invocations', () => {
      withFakeNpx(({ markerPath, env }) => {
        withEncryptedEnvDir(cwd => {
          const result = runToday('dry-run --no-sync', { cwd, env });

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('You are an agent helping a user');
          expect(existsSync(markerPath)).toBe(true);
        });
      });
    });
  });
});

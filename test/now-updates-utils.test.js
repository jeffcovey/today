import { describeUpdateFailure, extractMostRecentNowEntry } from '../src/now-updates-utils.js';

describe('extractMostRecentNowEntry', () => {
  test('returns null for empty content', () => {
    expect(extractMostRecentNowEntry('')).toBeNull();
    expect(extractMostRecentNowEntry('   ')).toBeNull();
  });

  test('returns newest update when separated by dividers', () => {
    const content = `## Update: 2026-06-18 12:00

Latest update

---

## Update: 2026-06-18 10:00

Older update`;

    expect(extractMostRecentNowEntry(content)).toContain('Latest update');
    expect(extractMostRecentNowEntry(content)).not.toContain('Older update');
  });

  test('prefers an update section if file has a preamble', () => {
    const content = `# Now

Manual intro text.

---

## Update: 2026-06-18 12:00

Latest update`;

    expect(extractMostRecentNowEntry(content)).toMatch(/^## Update:/);
  });

  test('does not split on inner markdown horizontal rules', () => {
    const content = `## Update: 2026-06-18 12:00

Latest update
---
Still same latest update

---

## Update: 2026-06-18 10:00

Older update`;

    const latest = extractMostRecentNowEntry(content);
    expect(latest).toContain('Still same latest update');
    expect(latest).not.toContain('Older update');
  });
});

describe('describeUpdateFailure', () => {
  test('reports the error line of an uncaught throw, not its last stack frame', () => {
    const stderr = [
      'Error: could not open database',
      '    at openDatabase (file:///app/src/db.js:10:11)',
      '    at async main (file:///app/bin/today:1090:3)',
      '',
    ].join('\n');

    expect(describeUpdateFailure({ status: 1, stderr })).toBe('Error: could not open database');
  });

  test('prefers the error line over a later line that names no error', () => {
    const stderr = 'Error: unknown model example-typo\nRun with --help for usage\n';

    expect(describeUpdateFailure({ status: 1, stderr })).toBe('Error: unknown model example-typo');
  });

  test('takes an error line from stdout when stderr is empty', () => {
    const stdout = 'Some partial text\nAPI Error: model example-typo not found\n\n';

    expect(describeUpdateFailure({ status: 1, stdout, stderr: '' })).toBe('API Error: model example-typo not found');
  });

  test('does not report ordinary stdout text as the reason', () => {
    expect(describeUpdateFailure({ status: 1, stdout: 'Partial update text\n', stderr: '' })).toBe('exit status 1');
  });

  test('prefers an error line on stdout over a stderr line that names no error', () => {
    const error = {
      status: 1,
      stderr: '(node:1) Warning: example\n(Use node --trace-warnings)\n',
      stdout: 'API Error: model example-typo not found\n',
    };

    expect(describeUpdateFailure(error)).toBe('API Error: model example-typo not found');
  });

  test('prefers an error line on stdout over a stderr warning that mentions a failure', () => {
    const error = {
      status: 1,
      stderr: '(node:1) Warning: some option failed to apply\n',
      stdout: 'API Error: model example-typo not found\n',
    };

    expect(describeUpdateFailure(error)).toBe('API Error: model example-typo not found');
  });

  test('prefers an error report on stderr over one on stdout', () => {
    const error = {
      status: 1,
      stderr: 'Error: could not open database\n(node:1) Warning: some option failed to apply\n',
      stdout: 'API Error: model example-typo not found\n',
    };

    expect(describeUpdateFailure(error)).toBe('Error: could not open database');
  });

  test('treats an error subclass as an error report over an earlier Error line', () => {
    const stderr = [
      'Error: cache miss, refetching',
      'TypeError: Cannot read properties of undefined',
      '    at f (file:///app/src/example.js:1:1)',
      '',
    ].join('\n');

    expect(describeUpdateFailure({ status: 1, stderr, stdout: '' })).toBe('TypeError: Cannot read properties of undefined');
  });

  test('prefers an error subclass with a code on stderr over an error report on stdout', () => {
    const error = {
      status: 1,
      stderr: 'TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string\n',
      stdout: 'Error: example\n',
    };

    expect(describeUpdateFailure(error)).toBe('TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string');
  });

  test('takes an error subclass from stdout when stderr names no error report', () => {
    const error = { status: 1, stderr: 'request failed\n', stdout: 'Partial text\nRangeError: Invalid time value\n' };

    expect(describeUpdateFailure(error)).toBe('RangeError: Invalid time value');
  });

  test('falls back to a stderr line that mentions a failure when no line starts like an error report', () => {
    const error = {
      status: 1,
      stderr: 'request failed with status 500\nRun with --help for usage\n',
      stdout: 'Partial update text\n',
    };

    expect(describeUpdateFailure(error)).toBe('request failed with status 500');
  });

  test('does not report update text that mentions a failure as the reason', () => {
    const stdout = '## Plan\n- Retry the failed export\n- Fix the error banner\n- Lunch\n';

    expect(describeUpdateFailure({ status: 1, stdout, stderr: '' })).toBe('exit status 1');
  });

  test('uses the last stderr line when none names an error', () => {
    expect(describeUpdateFailure({ status: 1, stderr: 'first\nmodel not available\n' })).toBe('model not available');
  });

  test('reports its own timeout as a timeout', () => {
    const error = { code: 'ETIMEDOUT', signal: 'SIGTERM', status: null, stderr: 'partial output\n' };

    expect(describeUpdateFailure(error, 180000)).toBe('timed out after 180s');
  });

  test('falls back to the signal or exit status with no stderr', () => {
    expect(describeUpdateFailure({ signal: 'SIGKILL', status: null, stderr: '' })).toBe('killed by SIGKILL');
    expect(describeUpdateFailure({ status: 2, stderr: '' })).toBe('exit status 2');
  });
});

// Cases carried over from now-updates' former plugins/now-updates/failure.js
describe('describeUpdateFailure (now-updates failure cases)', () => {
  const timeoutMs = 180000;

  test('reports a timeout rather than a warning printed before it', () => {
    const err = Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      stderr: 'Warning: email plugin is slow\n'
    });
    expect(describeUpdateFailure(err, timeoutMs)).toBe('timed out after 180s');
  });

  test('reports the error of a stack, not a frame or the Node.js version line', () => {
    const stderr = [
      'file:///app/bin/today:12',
      '    throw new TypeError("profile is not iterable");',
      '    ^',
      '',
      'TypeError: profile is not iterable',
      '    at main (file:///app/bin/today:12:11)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '',
      'Node.js v22.0.0',
      ''
    ].join('\n');
    expect(describeUpdateFailure({ status: 1, stderr }, timeoutMs)).toBe('TypeError: profile is not iterable');
  });

  test('skips a trailing stack frame', () => {
    const stderr = 'Error: config unreadable\n    at load (file:///app/src/config.js:3:9)\n';
    expect(describeUpdateFailure({ status: 1, stderr }, timeoutMs)).toBe('Error: config unreadable');
  });

  test('takes the last ERROR line over later output', () => {
    const stderr = 'ERROR: Unknown context profile "now"\nsee bin/today --help\n';
    expect(describeUpdateFailure({ status: 1, stderr }, timeoutMs)).toBe('ERROR: Unknown context profile "now"');
  });

  test('falls back to the last stderr line', () => {
    expect(describeUpdateFailure({ status: 1, stderr: 'one\ntwo\n' }, timeoutMs)).toBe('two');
  });

  test('uses a stdout error line when stderr is empty', () => {
    const stdout = 'Some update text\nAPI Error: rate limited\n';
    expect(describeUpdateFailure({ status: 1, stderr: '', stdout }, timeoutMs)).toBe('API Error: rate limited');
    expect(describeUpdateFailure({ status: 1, stderr: '', stdout: 'Some update text\n' }, timeoutMs))
      .toBe('exit status 1');
  });

  test('prefers a stdout error line to a stderr line with no error in it', () => {
    const err = { status: 1, stderr: 'Warning: email plugin is slow\n', stdout: 'Update text\nAPI Error: rate limited\n' };
    expect(describeUpdateFailure(err, timeoutMs)).toBe('API Error: rate limited');
  });

  test('prefers a stdout error report to a stderr line that only mentions a failure', () => {
    const err = { status: 1, stderr: 'Failed to load plugin foo: bad toml\n', stdout: 'API Error: rate limited\n' };
    expect(describeUpdateFailure(err, timeoutMs)).toBe('API Error: rate limited');
    expect(describeUpdateFailure({ status: 1, stderr: 'Failed to load plugin foo: bad toml\n', stdout: 'Update text\n' }, timeoutMs))
      .toBe('Failed to load plugin foo: bad toml');
  });

  test('prefers a stderr error report to a later stderr line that mentions an error', () => {
    const stderr = 'TypeError: profile is not iterable\nno errors were logged\n';
    expect(describeUpdateFailure({ status: 1, stderr }, timeoutMs)).toBe('TypeError: profile is not iterable');
  });

  test('still prefers a stderr error report to a stdout error report', () => {
    const err = { status: 1, stderr: 'ERROR: Unknown context profile "now"\n', stdout: 'Error: rate limited\n' };
    expect(describeUpdateFailure(err, timeoutMs)).toBe('ERROR: Unknown context profile "now"');
  });

  test('counts a stdout line only when it starts like an error report', () => {
    const stdout = 'The build failed twice today\nNo errors in the inbox\n';
    expect(describeUpdateFailure({ status: 1, stderr: 'Warning: email plugin is slow\n', stdout }, timeoutMs))
      .toBe('Warning: email plugin is slow');
    expect(describeUpdateFailure({ status: 1, stderr: '', stdout }, timeoutMs)).toBe('exit status 1');
    expect(describeUpdateFailure({ status: 1, stderr: '', stdout: 'ERROR [E42]: quota exceeded\n' }, timeoutMs))
      .toBe('ERROR [E42]: quota exceeded');
  });

  test('says how bin/today ended when it printed nothing', () => {
    expect(describeUpdateFailure({ signal: 'SIGKILL', stderr: '' }, timeoutMs)).toBe('killed by SIGKILL');
    expect(describeUpdateFailure({ status: 3, stderr: '' }, timeoutMs)).toBe('exit status 3');
    expect(describeUpdateFailure(undefined, timeoutMs)).toBe('exit status unknown');
  });

  test('shortens a very long line', () => {
    const detail = describeUpdateFailure({ status: 1, stderr: `Error: ${'x'.repeat(300)}` }, timeoutMs);
    expect(detail).toHaveLength(200);
    expect(detail.endsWith('...')).toBe(true);
  });
});

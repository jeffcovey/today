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

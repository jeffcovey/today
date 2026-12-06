import { describeFailure } from '../plugins/now-updates/failure.js';

describe('now-updates describeFailure', () => {
  const timeoutMs = 180000;

  test('reports a timeout rather than a warning printed before it', () => {
    const err = Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      stderr: 'Warning: email plugin is slow\n'
    });
    expect(describeFailure(err, timeoutMs)).toBe('bin/today timed out after 180s');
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
    expect(describeFailure({ status: 1, stderr }, timeoutMs)).toBe('TypeError: profile is not iterable');
  });

  test('skips a trailing stack frame', () => {
    const stderr = 'Error: config unreadable\n    at load (file:///app/src/config.js:3:9)\n';
    expect(describeFailure({ status: 1, stderr }, timeoutMs)).toBe('Error: config unreadable');
  });

  test('takes the last ERROR line over later output', () => {
    const stderr = 'ERROR: Unknown context profile "now"\nsee bin/today --help\n';
    expect(describeFailure({ status: 1, stderr }, timeoutMs)).toBe('ERROR: Unknown context profile "now"');
  });

  test('falls back to the last stderr line', () => {
    expect(describeFailure({ status: 1, stderr: 'one\ntwo\n' }, timeoutMs)).toBe('two');
  });

  test('uses an error-looking stdout line only when stderr is empty', () => {
    const stdout = 'Some update text\nAPI Error: rate limited\n';
    expect(describeFailure({ status: 1, stderr: '', stdout }, timeoutMs)).toBe('API Error: rate limited');
    expect(describeFailure({ status: 1, stderr: '', stdout: 'Some update text\n' }, timeoutMs))
      .toBe('bin/today exited with status 1');
  });

  test('says how bin/today ended when it printed nothing', () => {
    expect(describeFailure({ signal: 'SIGKILL', stderr: '' }, timeoutMs)).toBe('bin/today was stopped (SIGKILL)');
    expect(describeFailure({ status: 3, stderr: '' }, timeoutMs)).toBe('bin/today exited with status 3');
    expect(describeFailure(undefined, timeoutMs)).toBe('bin/today failed');
  });

  test('shortens a very long line', () => {
    const detail = describeFailure({ status: 1, stderr: `Error: ${'x'.repeat(300)}` }, timeoutMs);
    expect(detail).toHaveLength(200);
    expect(detail.endsWith('...')).toBe(true);
  });
});

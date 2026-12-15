import {
  TASK_STATUSES,
  checkboxForStatus,
  closingDateToken,
  requestedTaskStatus,
  taskStatusOfLine
} from '../src/task-status.js';

describe('taskStatusOfLine', () => {
  test.each([
    ['- [ ] Open task', 'todo'],
    ['- [/] Started task', 'in_progress'],
    ['- [x] Done task ✅ 2026-12-01', 'done'],
    ['- [X] Done task, capital X', 'done'],
    ['- [-] Canceled task ❌ 2026-12-01', 'cancelled'],
    ['  - [/] Indented subtask', 'in_progress'],
    ['> - [-] Task in a callout', 'cancelled']
  ])('%s is %s', (line, status) => {
    expect(taskStatusOfLine(line)).toBe(status);
  });

  test('a plain bullet or other checkbox is not a task line', () => {
    expect(taskStatusOfLine('- Plain bullet')).toBeNull();
    expect(taskStatusOfLine('- [?] Question')).toBeNull();
    expect(taskStatusOfLine(undefined)).toBeNull();
  });
});

describe('requestedTaskStatus', () => {
  test('takes any of the four statuses', () => {
    for (const { value } of TASK_STATUSES) {
      expect(requestedTaskStatus({ status: value })).toBe(value);
    }
  });

  test('status wins over completed', () => {
    expect(requestedTaskStatus({ status: 'in_progress', completed: true })).toBe('in_progress');
  });

  test('callers that only send completed still work', () => {
    expect(requestedTaskStatus({ completed: true })).toBe('done');
    expect(requestedTaskStatus({ completed: 'true' })).toBe('done');
    expect(requestedTaskStatus({ completed: false })).toBe('todo');
    expect(requestedTaskStatus({})).toBe('todo');
  });

  test('a tab that only sends completed: false keeps In Progress and Canceled', () => {
    expect(requestedTaskStatus({ completed: false }, 'in_progress')).toBe('in_progress');
    expect(requestedTaskStatus({ completed: false }, 'cancelled')).toBe('cancelled');
    expect(requestedTaskStatus({ completed: false }, 'done')).toBe('todo');
    expect(requestedTaskStatus({ completed: true }, 'cancelled')).toBe('done');
  });

  test('an unknown status is refused', () => {
    expect(requestedTaskStatus({ status: 'paused' })).toBeNull();
  });
});

describe('checkboxForStatus', () => {
  test('writes the Obsidian Tasks checkbox for each status', () => {
    expect(checkboxForStatus('todo')).toBe('[ ]');
    expect(checkboxForStatus('in_progress')).toBe('[/]');
    expect(checkboxForStatus('done')).toBe('[x]');
    expect(checkboxForStatus('cancelled')).toBe('[-]');
  });

  test('throws on an unknown status', () => {
    expect(() => checkboxForStatus('paused')).toThrow();
  });
});

describe('closingDateToken', () => {
  const today = '2026-12-15';

  test('Completed keeps an existing done date', () => {
    expect(closingDateToken('done', '- [x] Task ✅ 2026-12-01', today)).toBe('✅ 2026-12-01');
  });

  test('Completed adds today when the line has no done date', () => {
    expect(closingDateToken('done', '- [ ] Task', today)).toBe('✅ 2026-12-15');
  });

  test('Canceled keeps an existing cancelled date', () => {
    expect(closingDateToken('cancelled', '- [-] Task ❌ 2025-11-21', today)).toBe('❌ 2025-11-21');
  });

  test('Canceled adds today, not the done date, when moving from Completed', () => {
    expect(closingDateToken('cancelled', '- [x] Task ✅ 2026-12-01', today)).toBe('❌ 2026-12-15');
  });

  test('Todo and In Progress carry no closing date', () => {
    expect(closingDateToken('todo', '- [x] Task ✅ 2026-12-01', today)).toBe('');
    expect(closingDateToken('in_progress', '- [-] Task ❌ 2026-12-01', today)).toBe('');
  });
});

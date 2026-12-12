import Database from 'better-sqlite3';
import {
  completedTasksQuery, completedTasksSection, formatPlanningSection, groundRules, stageTag,
} from '../plugins/markdown-plans/planning-prompt.js';

const backStage = { name: 'Back Stage', tag: '#stage/back-stage' };
const columns = ['title', 'status', 'priority', 'due_date', 'completed_at', 'metadata'];

function fixtureDb(rows) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tasks (id TEXT, title TEXT, status TEXT, priority TEXT, due_date TEXT, completed_at TEXT, metadata TEXT)');
  const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)');
  rows.forEach((r, i) => insert.run(String(i), r.title, r.status, null, r.due_date ?? null, r.completed_at ?? null, null));
  return db;
}

describe('completed tasks query', () => {
  const db = fixtureDb([
    { title: 'File the form', status: 'completed', completed_at: '2026-01-04T23:59:59' },
    { title: 'Water the plants', status: 'completed', completed_at: '2026-01-03T23:59:59' },
    { title: 'Water the plants', status: 'open', due_date: '2026-01-20' },
    { title: 'Long ago', status: 'completed', completed_at: '2025-11-01T23:59:59' },
    { title: 'Still open', status: 'open' },
  ]);
  const run = opts => db.prepare(completedTasksQuery({ table: 'tasks', columns, targetDate: '2026-01-06', ...opts })).all();

  test('lists recent completions that have no open copy, newest first', () => {
    expect(run().map(r => r.title)).toEqual(['File the form']);
  });

  test('a recurring task with an open copy is left out, even when that copy is due later', () => {
    expect(run().some(r => r.title === 'Water the plants')).toBe(false);
  });

  test('respects the window and the limit', () => {
    expect(run({ days: 90 }).map(r => r.title)).toEqual(['File the form', 'Long ago']);
    expect(run({ days: 90, limit: 1 })).toHaveLength(1);
  });

  test('the section says when the list is cut off', () => {
    const rows = run({ days: 90 });
    expect(completedTasksSection([])).toBeNull();
    expect(completedTasksSection(rows, { days: 90, limit: 5 }).name).not.toContain('only the latest');
    expect(completedTasksSection(rows, { days: 90, limit: 2 }).name).toContain('only the latest 2');
  });
});

describe('planning prompt formatting', () => {
  test('stage tags match the form of the day tag', () => {
    expect(stageTag('back-stage')).toBe('#stage/back-stage');
    expect(stageTag('#stage/off-stage')).toBe('#stage/off-stage');
    expect(stageTag(null)).toBe('');
  });

  test('open tasks show their stage as a tag and completed tasks their date', () => {
    const open = formatPlanningSection({
      type: 'tasks', name: 'Tasks', count: 1,
      data: [{ title: 'Sort receipts', priority: 'high', metadata: JSON.stringify({ stage: 'off-stage' }) }],
    }, 'America/New_York');
    expect(open).toContain('- [ ] Sort receipts [high] #stage/off-stage');

    const done = formatPlanningSection(completedTasksSection([
      { title: 'File the form', completed_at: '2026-01-04T23:59:59' },
      { title: 'Undated', completed_at: null },
    ]), 'America/New_York');
    expect(done).toContain('- [x] File the form (done 2026-01-04)');
    expect(done).toMatch(/- \[x\] Undated$/);
  });

  test('ground rules use the plan date and the day stage', () => {
    const rules = groundRules({ planDate: '2026-01-06', stageInfo: backStage });
    expect(rules).toContain('arrives at or leaves a rented room on 2026-01-06');
    expect(rules).toContain('not 2026-01-06');
    expect(rules).toContain('a stage tag other than #stage/back-stage');
    expect(rules).toContain('a deadline on 2026-01-06');
    expect(rules).toContain('fits a Back Stage day');
  });
});

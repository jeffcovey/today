import Database from 'better-sqlite3';
import {
  completedTasksQuery, completedTasksSection, formatPlanningSection, groundRules, stageTag,
} from '../plugins/markdown-plans/planning-prompt.js';

const backStage = { name: 'Back Stage', tag: '#stage/back-stage' };

function fixtureDb(rows) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tasks (id TEXT, title TEXT, status TEXT, priority TEXT, due_date TEXT, completed_at TEXT, metadata TEXT)');
  const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?)');
  rows.forEach((r, i) => insert.run(String(i), r.title, r.status, null, r.due_date ?? null, r.completed_at ?? null, null));
  return db;
}

describe('completed tasks query', () => {
  const db = fixtureDb([
    { title: 'Older one-off', status: 'completed', completed_at: '2026-01-02T23:59:59' },
    { title: 'File the form', status: 'completed', completed_at: '2026-01-04T23:59:59' },
    { title: 'Water the plants', status: 'completed', completed_at: '2025-12-29T23:59:59' },
    { title: 'Water the plants', status: 'completed', completed_at: '2026-01-05T23:59:59' },
    { title: 'Water the plants', status: 'open', due_date: '2026-01-12' },
    { title: 'Back up files', status: 'completed', completed_at: '2026-01-04T23:59:59' },
    { title: 'Back up files', status: 'open' },
    { title: 'At the edge', status: 'completed', completed_at: '2025-12-02T23:59:59' },
    { title: 'Long ago', status: 'completed', completed_at: '2025-11-01T23:59:59' },
    { title: 'Still open', status: 'open' },
  ]);
  const run = opts => db.prepare(completedTasksQuery({ table: 'tasks', targetDate: '2026-01-06', ...opts })).all();

  test('one row per task, latest completion first, ties by title, within 35 days', () => {
    expect(run().map(r => [r.title, r.completed_at.slice(0, 10)])).toEqual([
      ['Water the plants', '2026-01-05'],
      ['Back up files', '2026-01-04'],
      ['File the form', '2026-01-04'],
      ['Older one-off', '2026-01-02'],
      ['At the edge', '2025-12-02'],
    ]);
  });

  test("a recurring task keeps its row and gets its open copy's due date", () => {
    const rows = Object.fromEntries(run().map(r => [r.title, r]));
    expect(rows['Water the plants']).toMatchObject({ open_copies: 1, next_due: '2026-01-12' });
    expect(rows['Back up files']).toMatchObject({ open_copies: 1, next_due: null });
    expect(rows['File the form']).toMatchObject({ open_copies: 0, next_due: null });
  });

  test('respects the window and the limit', () => {
    expect(run({ days: 34 }).map(r => r.title)).not.toContain('At the edge');
    expect(run({ days: 90 }).map(r => r.title)).toContain('Long ago');
    expect(run({ limit: 2 })).toHaveLength(2);
  });

  test('the section says when the list is cut off', () => {
    const rows = run();
    expect(completedTasksSection([])).toBeNull();
    expect(completedTasksSection(rows, { limit: 50 }).name).not.toContain('only the latest');
    expect(completedTasksSection(rows.slice(0, 2), { limit: 2 }).name).toContain('only the latest 2');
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
      { title: 'File the form', completed_at: '2026-01-04T23:59:59', open_copies: 0 },
      { title: 'Water the plants', completed_at: '2026-01-05T23:59:59', open_copies: 1, next_due: '2026-01-12' },
      { title: 'Back up files', completed_at: '2026-01-04T23:59:59', open_copies: 1, next_due: null },
      { title: 'Undated', completed_at: null },
    ]), 'America/New_York');
    expect(done).toContain('- [x] File the form (done 2026-01-04)\n');
    expect(done).toContain('- [x] Water the plants (done 2026-01-05; next copy due 2026-01-12)');
    expect(done).toContain('- [x] Back up files (done 2026-01-04; an open copy has no due date)');
    expect(done).toMatch(/- \[x\] Undated$/);
  });

  test('ground rules use the plan date and the day stage', () => {
    const rules = groundRules({ planDate: '2026-01-06', stageInfo: backStage });
    expect(rules).toContain('arrives at or leaves a rented room on 2026-01-06');
    expect(rules).toContain('not 2026-01-06');
    expect(rules).toContain('a stage tag other than #stage/back-stage');
    expect(rules).toContain('a deadline on 2026-01-06');
    expect(rules).toContain('next copy is due after 2026-01-06');
    expect(rules).toContain('fits a Back Stage day');
  });
});

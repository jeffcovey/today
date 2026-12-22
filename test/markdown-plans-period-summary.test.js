import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import {
  childSummaries, completedTasksInPeriodQuery, diaryInPeriodQuery, formatSummaryContext,
  summaryPrompt, timeByActivityQuery, COMPLETED_TASK_LIMIT,
} from '../plugins/markdown-plans/period-summary.js';

describe('childSummaries', () => {
  let dir;
  const write = (name, frontmatter) => fs.writeFileSync(path.join(dir, name), `---\n${frontmatter}\n---\n# Plan\n`);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'period-summary-'));
    write('2026_Q4_12_W51_00.md', 'week_summary: the week itself');
    write('2026_Q4_12_W51_14.md', 'daily_summary: "Monday: worked on the site."');
    write('2026_Q4_12_W51_15.md', 'daily_summary:');
    write('2026_Q4_12_W51_20.md', 'daily_summary: Sunday rest.');
    write('2026_Q4_12_W50_13.md', 'daily_summary: The Sunday before.');
    write('2026_Q4_12_W52_21.md', 'daily_summary: The Monday after.');
    write('2026_Q4_12_W49_00.md', 'week_summary: Week 49.');
    write('2026_Q4_12_W01_00.md', 'week_summary: Next year\'s week 1, filed under December.');
    write('notes.md', 'daily_summary: not a plan');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a week gets its own daily plans, in order, with blank ones kept as empty', () => {
    const days = childSummaries({ plansDir: dir, planType: 'week', start: '2026-12-14', end: '2026-12-20' });
    expect(days.map(d => [d.start, d.summary])).toEqual([
      ['2026-12-14', 'Monday: worked on the site.'],
      ['2026-12-15', ''],
      ['2026-12-20', 'Sunday rest.'],
    ]);
    expect(days[0].label).toBe('Monday, December 14, 2026');
  });

  test('a month gets the weeks with most of their days in it', () => {
    // W49 runs Nov 30 – Dec 6: six of its seven days are in December.
    const weeks = childSummaries({ plansDir: dir, planType: 'month', start: '2026-12-01', end: '2026-12-31' });
    expect(weeks.map(w => w.summary)).toEqual(['Week 49.', 'the week itself']);
    const november = childSummaries({ plansDir: dir, planType: 'month', start: '2026-11-01', end: '2026-11-30' });
    expect(november).toEqual([]);
  });

  test('a missing directory or a daily plan has no children', () => {
    expect(childSummaries({ plansDir: path.join(dir, 'nope'), planType: 'week', start: '2026-12-14', end: '2026-12-20' })).toEqual([]);
    expect(childSummaries({ plansDir: dir, planType: 'day', start: '2026-12-14', end: '2026-12-14' })).toEqual([]);
  });
});

describe('period queries', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tasks (title TEXT, status TEXT, completed_at TEXT, updated_at TEXT);
    CREATE TABLE time_logs (description TEXT, start_time TEXT, duration_minutes INTEGER);
    CREATE TABLE diary (date TEXT, text TEXT);
  `);
  const task = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)');
  task.run('Clean the vault', 'completed', '2026-12-14T23:59:59', null);
  task.run('Clean the vault', 'completed', '2026-12-15T23:59:59', null);
  task.run('Make up the back room', 'completed', '2026-12-16T10:00:00', null);
  task.run('Before the week', 'completed', '2026-12-13T23:59:59', null);
  task.run('After the week', 'completed', '2026-12-21T00:00:00', null);
  // Only synced during the week: an open task must not count.
  task.run('Contact Vince', 'open', null, '2026-12-16T12:00:00');
  const log = db.prepare('INSERT INTO time_logs VALUES (?, ?, ?)');
  // 8 PM Sunday Eastern is Monday in UTC; it still belongs to Sunday.
  log.run('Zazen #topic/meditation', '2026-12-20T20:00:00-05:00', 45);
  log.run('Zazen #topic/meditation', '2026-12-14T08:00:00-05:00', 30);
  log.run('Hosting #topic/hosting', '2026-12-16T10:00:00-05:00', 120);
  log.run('Hosting #topic/hosting', '2026-12-21T10:00:00-05:00', 600);
  log.run('Running', '2026-12-16T11:00:00-05:00', null);
  const entry = db.prepare('INSERT INTO diary VALUES (?, ?)');
  entry.run('2026-12-15T11:26:00', 'Flashcards.');
  entry.run('2026-12-14T09:52:00', 'Power out again.');
  entry.run('2026-12-22T09:00:00', 'Too late.');

  const range = { start: '2026-12-14', end: '2026-12-20' };

  test('completed tasks are only those completed in the period, most repeated first', () => {
    expect(db.prepare(completedTasksInPeriodQuery(range)).all()).toEqual([
      { title: 'Clean the vault', times: 2 },
      { title: 'Make up the back room', times: 1 },
    ]);
  });

  test('the task query fetches one past the limit so a cut list can say so', () => {
    expect(completedTasksInPeriodQuery({ ...range, limit: 10 })).toMatch(/LIMIT 11$/);
  });

  test('time is grouped by activity on the local date it started', () => {
    expect(db.prepare(timeByActivityQuery(range)).all()).toEqual([
      { description: 'Hosting #topic/hosting', minutes: 120 },
      { description: 'Zazen #topic/meditation', minutes: 75 },
    ]);
  });

  test('diary entries in the period, oldest first', () => {
    expect(db.prepare(diaryInPeriodQuery(range)).all().map(d => d.text)).toEqual(['Power out again.', 'Flashcards.']);
  });
});

describe('formatSummaryContext', () => {
  const children = [
    { label: 'Monday, December 14, 2026', start: '2026-12-14', summary: 'Fixed the site.' },
    { label: 'Tuesday, December 15, 2026', start: '2026-12-15', summary: '' },
  ];

  test('lists the written child summaries and says how many are missing', () => {
    const text = formatSummaryContext({ planType: 'week', children });
    expect(text).toBe('DAILY SUMMARIES (1 of 2 have no summary):\n- Monday, December 14, 2026: Fixed the site.');
  });

  test('tasks show repeats, time is totalled by activity without topic tags', () => {
    const text = formatSummaryContext({
      planType: 'week',
      completedTasks: [{ title: 'Clean the vault', times: 3 }, { title: 'Call Walgreens', times: 1 }],
      timeLogs: [
        { description: '🧹 House Cleaning #topic/home', minutes: 120 },
        { description: '🧹 House Cleaning #topic/home_household', minutes: 30 },
        { description: 'Zazen #topic/meditation', minutes: 45 },
      ],
    });
    expect(text).toContain('- Clean the vault (×3)\n- Call Walgreens');
    expect(text).toContain('TIME TRACKED (3.3h in all):\n- 🧹 House Cleaning: 2.5h\n- Zazen: 0.8h');
  });

  test('a cut task list says only part of it is shown', () => {
    const many = Array.from({ length: COMPLETED_TASK_LIMIT + 1 }, (_, i) => ({ title: `Task ${i}`, times: 1 }));
    const text = formatSummaryContext({ planType: 'week', completedTasks: many });
    expect(text).toContain(`only the ${COMPLETED_TASK_LIMIT} most repeated are listed`);
    expect(text).not.toContain(`Task ${COMPLETED_TASK_LIMIT}\n`);
  });

  test('diary entries are flattened and trimmed', () => {
    const text = formatSummaryContext({ planType: 'week', diary: [{ date: '2026-12-15T11:26:00', text: 'Line one\n\nline two' }] });
    expect(text).toBe('DIARY ENTRIES (for the days with no summary):\n- 2026-12-15: Line one line two');
  });

  test('nothing to go on gives an empty context', () => {
    expect(formatSummaryContext({ planType: 'week', children: [{ label: 'x', start: '2026-12-14', summary: '' }] })).toBe('');
  });
});

describe('summaryPrompt', () => {
  const prompt = summaryPrompt({ planType: 'week', periodDesc: 'the week of December 14 - December 20, 2026', context: 'DAILY SUMMARIES:\n- x' });

  test('asks for a first-person summary grounded in the data', () => {
    expect(prompt).toMatch(/^Write a 4-6 sentence summary of the week of December 14 - December 20, 2026/);
    expect(prompt).toContain('in the first person');
    expect(prompt).toContain('State only facts that appear in the data above');
    expect(prompt).toContain('The daily summaries are the most reliable source');
    expect(prompt).toContain("Don't count tasks");
    expect(prompt).toContain('DAILY SUMMARIES:\n- x');
  });

  test('a month builds on weekly summaries', () => {
    expect(summaryPrompt({ planType: 'month', periodDesc: 'December 2026', context: '' })).toContain('The weekly summaries are the most reliable source');
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import {
  childSummaries, completedTasksInPeriodQuery, diaryForGaps, diaryInPeriodQuery, expectedChildPeriods,
  formatSummaryContext, lastDayCovered, shortestPeriodsFirst, summaryPrompt, timeByActivityQuery, waitingForChildSummaries,
  COMPLETED_TASK_LIMIT,
} from '../plugins/markdown-plans/period-summary.js';

describe('expectedChildPeriods', () => {
  test('a week is its seven days', () => {
    const days = expectedChildPeriods('day', '2030-03-04', '2030-03-10');
    expect(days.map(d => d.start)).toEqual(['2030-03-04', '2030-03-05', '2030-03-06', '2030-03-07', '2030-03-08', '2030-03-09', '2030-03-10']);
    expect(days[0].label).toBe('Monday, March 4, 2030');
  });

  test('a month holds the weeks with four or more of their days in it', () => {
    // March 2030 starts on a Friday: the week of Feb 25 has only 3 days in March.
    const weeks = expectedChildPeriods('week', '2030-03-01', '2030-03-31');
    expect(weeks.map(w => w.start)).toEqual(['2030-03-04', '2030-03-11', '2030-03-18', '2030-03-25']);
    expect(weeks[0].label).toBe('Week of Mar 4 – Mar 10, 2030');
    // December 2026 starts on a Tuesday: the week of Nov 30 has 6 days in December.
    expect(expectedChildPeriods('week', '2026-12-01', '2026-12-31')[0].start).toBe('2026-11-30');
  });

  test('a quarter is its months and a year its quarters', () => {
    expect(expectedChildPeriods('month', '2030-10-01', '2030-12-31').map(m => [m.label, m.end]))
      .toEqual([['October 2030', '2030-10-31'], ['November 2030', '2030-11-30'], ['December 2030', '2030-12-31']]);
    expect(expectedChildPeriods('quarter', '2030-01-01', '2030-12-31').map(q => [q.label, q.start, q.end]))
      .toEqual([['Q1 2030', '2030-01-01', '2030-03-31'], ['Q2 2030', '2030-04-01', '2030-06-30'],
        ['Q3 2030', '2030-07-01', '2030-09-30'], ['Q4 2030', '2030-10-01', '2030-12-31']]);
  });
});

describe('childSummaries', () => {
  let dir;
  const write = (name, frontmatter) => fs.writeFileSync(path.join(dir, name), `---\n${frontmatter}\n---\n# Plan\n`);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'period-summary-'));
    write('2030_Q1_03_W10_00.md', 'week_summary: the week itself');
    write('2030_Q1_03_W10_04.md', 'daily_summary: "Monday: wrote the newsletter."');
    write('2030_Q1_03_W10_05.md', 'daily_summary:');
    write('2030_Q1_03_W10_10.md', 'daily_summary: Sunday rest.');
    write('2030_Q1_03_W09_03.md', 'daily_summary: The Sunday before.');
    write('2030_Q1_03_W11_11.md', 'daily_summary: The Monday after.');
    write('notes.md', 'daily_summary: not a plan');
    // The same week filed under two months, one copy blank.
    write('2030_Q1_03_W13_00.md', 'week_summary: the last week of March');
    write('2030_Q2_04_W13_00.md', 'week_summary:');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('every day of the week, with days that have no plan marked as missing', () => {
    const days = childSummaries({ plansDir: dir, planType: 'week', start: '2030-03-04', end: '2030-03-10' });
    expect(days.map(d => [d.start, d.summary, d.hasPlan])).toEqual([
      ['2030-03-04', 'Monday: wrote the newsletter.', true],
      ['2030-03-05', '', true],
      ['2030-03-06', '', false],
      ['2030-03-07', '', false],
      ['2030-03-08', '', false],
      ['2030-03-09', '', false],
      ['2030-03-10', 'Sunday rest.', true],
    ]);
  });

  test('a month uses the week plans it holds', () => {
    const weeks = childSummaries({ plansDir: dir, planType: 'month', start: '2030-03-01', end: '2030-03-31' });
    expect(weeks.map(w => [w.start, w.summary])).toEqual([
      ['2030-03-04', 'the week itself'], ['2030-03-11', ''], ['2030-03-18', ''], ['2030-03-25', 'the last week of March'],
    ]);
  });

  test('a missing directory leaves every child missing; a daily plan has no children', () => {
    const days = childSummaries({ plansDir: path.join(dir, 'nope'), planType: 'week', start: '2030-03-04', end: '2030-03-10' });
    expect(days).toHaveLength(7);
    expect(days.every(d => !d.hasPlan && d.summary === '')).toBe(true);
    expect(childSummaries({ plansDir: dir, planType: 'day', start: '2030-03-04', end: '2030-03-04' })).toEqual([]);
  });
});

describe('lastDayCovered', () => {
  test('a day or week covers through its own end', () => {
    expect(lastDayCovered('day', '2026-12-31', '2026-12-31')).toBe('2026-12-31');
    expect(lastDayCovered('week', '2026-12-28', '2027-01-03')).toBe('2027-01-03');
  });

  test('a month, quarter or year covers through its last week', () => {
    expect(lastDayCovered('month', '2026-12-01', '2026-12-31')).toBe('2027-01-03');
    expect(lastDayCovered('quarter', '2026-10-01', '2026-12-31')).toBe('2027-01-03');
    expect(lastDayCovered('year', '2026-01-01', '2026-12-31')).toBe('2027-01-03');
    // March 2030 ends on a Sunday, so its last week ends with it.
    expect(lastDayCovered('month', '2030-03-01', '2030-03-31')).toBe('2030-03-31');
  });
});

describe('shortestPeriodsFirst', () => {
  test('weeks before months before quarters before years, whatever the names', () => {
    expect(shortestPeriodsFirst([
      '2030_00.md', '2030_Q1_00.md', '2030_Q1_03_00.md', '2030_Q1_03_W11_00.md', '2030_Q1_03_W10_00.md', 'notes.md',
    ])).toEqual([
      '2030_Q1_03_W10_00.md', '2030_Q1_03_W11_00.md', '2030_Q1_03_00.md', '2030_Q1_00.md', '2030_00.md', 'notes.md',
    ]);
  });
});

describe('waitingForChildSummaries', () => {
  const day = (end, summary, hasPlan = true) => ({ start: end, end, summary, hasPlan });

  test('waits while an existing child plan has a blank summary that may still be written', () => {
    const children = [day('2030-03-09', 'Done.'), day('2030-03-10', '')];
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-11' })).toBe(true);
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-17' })).toBe(true);
  });

  test('stops waiting once every blank child is past the grace period, so the diary can stand in', () => {
    const children = [day('2030-03-09', 'Done.'), day('2030-03-10', '')];
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-18' })).toBe(false);
  });

  test("counts from each blank child's end, so an early blank day doesn't hold the week longer than its own window", () => {
    const children = [day('2030-03-04', ''), day('2030-03-10', 'Done.')];
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-11' })).toBe(true);
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-12' })).toBe(false);
  });

  test("a month waits for a last week that ends after the month does", () => {
    // December 2026 ends Thursday Dec 31; its last week runs Dec 28 – Jan 3.
    const weeks = [{ start: '2026-12-21', end: '2026-12-27', summary: 'Done.', hasPlan: true },
      { start: '2026-12-28', end: '2027-01-03', summary: '', hasPlan: true }];
    expect(waitingForChildSummaries({ children: weeks, childType: 'week', today: '2027-01-08' })).toBe(true);
    expect(waitingForChildSummaries({ children: weeks, childType: 'week', today: '2027-01-11' })).toBe(false);
  });

  test('a quarter waits for a last month whose last week ends after the quarter does', () => {
    const months = [{ start: '2026-11-01', end: '2026-11-30', summary: 'Done.', hasPlan: true },
      { start: '2026-12-01', end: '2026-12-31', summary: '', hasPlan: true }];
    expect(waitingForChildSummaries({ children: months, childType: 'month', today: '2027-01-10' })).toBe(true);
    expect(waitingForChildSummaries({ children: months, childType: 'month', today: '2027-01-11' })).toBe(false);
  });

  test("doesn't wait for children with no plan file, which nothing will summarize", () => {
    const children = [day('2030-03-09', 'Done.'), day('2030-03-10', '', false)];
    expect(waitingForChildSummaries({ children, childType: 'day', today: '2030-03-11' })).toBe(false);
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
  task.run('Water the ferns', 'completed', '2030-03-04T23:59:59', null);
  task.run('Water the ferns', 'completed', '2030-03-05T23:59:59', null);
  task.run('Mail the package', 'completed', '2030-03-06T10:00:00', null);
  task.run('Before the week', 'completed', '2030-03-03T23:59:59', null);
  task.run('After the week', 'completed', '2030-03-11T00:00:00', null);
  // Only synced during the week: an open task must not count.
  task.run('Call Pat', 'open', null, '2030-03-06T12:00:00');
  const log = db.prepare('INSERT INTO time_logs VALUES (?, ?, ?)');
  // 8 PM Sunday Eastern is Monday in UTC; it still belongs to Sunday.
  log.run('Reading #topic/reading', '2030-03-10T20:00:00-05:00', 45);
  log.run('Reading #topic/reading', '2030-03-04T08:00:00-05:00', 30);
  log.run('Gardening #topic/home', '2030-03-06T10:00:00-05:00', 120);
  log.run('Gardening #topic/home', '2030-03-11T10:00:00-05:00', 600);
  log.run('Running', '2030-03-06T11:00:00-05:00', null);
  const entry = db.prepare('INSERT INTO diary VALUES (?, ?)');
  entry.run('2030-03-05T11:00:00', 'Second entry.');
  entry.run('2030-03-04T09:00:00', `First entry. ${'x'.repeat(1000)}`);
  entry.run('2030-03-12T09:00:00', 'Too late.');

  const range = { start: '2030-03-04', end: '2030-03-10' };

  test('completed tasks are only those completed in the period, most repeated first', () => {
    expect(db.prepare(completedTasksInPeriodQuery(range)).all()).toEqual([
      { title: 'Water the ferns', times: 2 },
      { title: 'Mail the package', times: 1 },
    ]);
  });

  test('the task query fetches one past the limit so a cut list can say so', () => {
    expect(completedTasksInPeriodQuery({ ...range, limit: 10 })).toMatch(/LIMIT 11$/);
  });

  test('time is grouped by activity on the local date it started', () => {
    expect(db.prepare(timeByActivityQuery(range)).all()).toEqual([
      { description: 'Gardening #topic/home', minutes: 120 },
      { description: 'Reading #topic/reading', minutes: 75 },
    ]);
  });

  test('diary entries in the period, oldest first, cut short in SQL', () => {
    const rows = db.prepare(diaryInPeriodQuery({ ...range, chars: 20 })).all();
    expect(rows.map(d => d.text)).toEqual(['First entry. xxxxxxx', 'Second entry.']);
  });
});

describe('diaryForGaps', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ date: `2030-03-${String(i + 1).padStart(2, '0')}T09:00:00`, text: `Day ${i + 1}` }));

  test('keeps only entries on days with no summary', () => {
    const { entries, total } = diaryForGaps(rows, [{ start: '2030-03-02', end: '2030-03-03' }, { start: '2030-03-09', end: '2030-03-09' }]);
    expect(entries.map(e => e.text)).toEqual(['Day 2', 'Day 3', 'Day 9']);
    expect(total).toBe(3);
  });

  test('a long list is sampled across the whole period, not cut to the oldest', () => {
    const { entries, total } = diaryForGaps(rows, [{ start: '2030-03-01', end: '2030-03-10' }], 5);
    expect(entries.map(e => e.text)).toEqual(['Day 1', 'Day 3', 'Day 5', 'Day 7', 'Day 9']);
    expect(total).toBe(10);
  });
});

describe('formatSummaryContext', () => {
  const children = [
    { label: 'Monday, March 4, 2030', start: '2030-03-04', summary: 'Wrote the newsletter.' },
    { label: 'Tuesday, March 5, 2030', start: '2030-03-05', summary: '' },
  ];

  test('lists the written child summaries and names the days that have none', () => {
    const text = formatSummaryContext({ planType: 'week', children });
    expect(text).toBe('DAILY SUMMARIES (1 of 2 have none: Tuesday, March 5, 2030):\n- Monday, March 4, 2030: Wrote the newsletter.');
  });

  test('tasks show repeats, time is totalled by activity without topic tags', () => {
    const text = formatSummaryContext({
      planType: 'week',
      completedTasks: [{ title: 'Water the ferns', times: 3 }, { title: 'Mail the package', times: 1 }],
      timeLogs: [
        { description: '🌱 Gardening #topic/home', minutes: 120 },
        { description: '🌱 Gardening #topic/home_household', minutes: 30 },
        { description: 'Reading #topic/reading', minutes: 45 },
      ],
    });
    expect(text).toContain('- Water the ferns (×3)\n- Mail the package');
    expect(text).toContain('TIME TRACKED (3.3h in all):\n- 🌱 Gardening: 2.5h\n- Reading: 0.8h');
  });

  test('a cut task list lists only the limit and says so', () => {
    const many = Array.from({ length: COMPLETED_TASK_LIMIT + 1 }, (_, i) => ({ title: `Task ${i}`, times: 1 }));
    const text = formatSummaryContext({ planType: 'week', completedTasks: many });
    expect(text).toContain(`only the ${COMPLETED_TASK_LIMIT} most repeated are listed`);
    expect(text.split('\n').filter(l => l.startsWith('- Task '))).toHaveLength(COMPLETED_TASK_LIMIT);
    expect(text.endsWith(`- Task ${COMPLETED_TASK_LIMIT - 1}`)).toBe(true);
  });

  test('diary entries are flattened, and a sample says it is one', () => {
    const one = formatSummaryContext({ planType: 'week', diary: [{ date: '2030-03-05T11:00:00', text: 'Line one\n\nline two' }] });
    expect(one).toBe('DIARY ENTRIES (for the days with no summary):\n- 2030-03-05: Line one line two');
    const sampled = formatSummaryContext({ planType: 'week', diary: [{ date: '2030-03-05', text: 'x' }], diaryTotal: 30 });
    expect(sampled).toContain('a sample of 1 of 30 spread across those days');
  });

  test('when no child summaries were written, the context says so', () => {
    const text = formatSummaryContext({
      planType: 'month',
      children: [{ label: 'Week of Mar 4 – Mar 10, 2030', summary: '' }],
      completedTasks: [{ title: 'Mail the package', times: 1 }],
    });
    expect(text.startsWith('WEEKLY SUMMARIES: none were written for this period.\n\nTASKS COMPLETED')).toBe(true);
  });

  test('nothing to go on gives an empty context', () => {
    expect(formatSummaryContext({ planType: 'week', children: [{ label: 'x', start: '2030-03-04', summary: '' }] })).toBe('');
  });
});

describe('summaryPrompt', () => {
  const prompt = summaryPrompt({ planType: 'week', periodDesc: 'the week of March 4 - March 10, 2030', context: 'DAILY SUMMARIES:\n- x' });

  test('asks for a first-person summary grounded in the data', () => {
    expect(prompt).toMatch(/^Write a 4-6 sentence summary of the week of March 4 - March 10, 2030/);
    expect(prompt).toContain('in the first person');
    expect(prompt).toContain('State only facts that appear in the data above');
    expect(prompt).toContain('The daily summaries are the most reliable source');
    expect(prompt).toContain("Don't count tasks");
    expect(prompt).toContain('DAILY SUMMARIES:\n- x');
  });

  test('a month builds on weekly summaries', () => {
    expect(summaryPrompt({ planType: 'month', periodDesc: 'March 2030', context: '' })).toContain('The weekly summaries are the most reliable source');
  });

  test('with no child summaries it says so instead of pointing to them', () => {
    const bare = summaryPrompt({ planType: 'week', periodDesc: 'the week', context: 'TASKS COMPLETED:\n- x', hasChildSummaries: false });
    expect(bare).toContain('There are no daily summaries for this period');
    expect(bare).not.toContain('most reliable source');
  });
});

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// A monthly or quarterly routine gets a habit row every day. On a day it
// isn't due, that row must be 'skipped' so weekly habit stats leave it out
// instead of counting it as a miss.

const pluginPath = path.resolve('plugins/markdown-routines/read.js');

function runRoutine(scheduled, { checkFirst = false, secondScheduled = scheduled } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-'));
  fs.mkdirSync(path.join(root, 'routines'));
  // The plugin counts days in its configured zone: make that UTC, and pick a
  // period that didn't start today, whatever today is there.
  fs.writeFileSync(path.join(root, 'config.toml'), 'timezone = "UTC"\n');
  const recurrence = new Date().getUTCDate() === 15 ? 'monthly on the first day' : 'monthly on the 15th';
  const box = checkFirst ? 'x' : ' ';
  fs.writeFileSync(path.join(root, 'routines', 'review.md'), `---
name: Review
recurrence: ${recurrence}
history:
---

- [${box}] Step one ⏳ ${scheduled}
- [ ] Step two ⏳ ${secondScheduled}
`);
  try {
    const out = execFileSync('node', [pluginPath], {
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'config.toml'),
        PLUGIN_CONFIG: JSON.stringify({ routines_directory: 'routines' }),
        READ_ONLY: 'true',
        FILE_FILTER: ''
      },
      encoding: 'utf8'
    });
    const { entries } = JSON.parse(out);
    return entries.find(e => e.habit_id === 'review');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('markdown-routines: a routine that is not due today', () => {
  test('steps scheduled for a later day, none done: skipped', () => {
    expect(runRoutine('2099-01-01').status).toBe('skipped');
  });

  test('a step already done early: partial, not skipped', () => {
    expect(runRoutine('2099-01-01', { checkFirst: true }).status).toBe('partial');
  });

  test('steps scheduled for today or earlier: still pending', () => {
    expect(runRoutine('2000-01-01').status).toBe('pending');
  });

  test('first step postponed but another open step due: pending', () => {
    expect(runRoutine('2099-01-01', { secondScheduled: '2000-01-01' }).status).toBe('pending');
  });
});

// History is filed under the period a routine was due in, counted once.

function runFile(content, { readOnly = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-'));
  fs.mkdirSync(path.join(root, 'routines'));
  fs.writeFileSync(path.join(root, 'config.toml'), 'timezone = "UTC"\n');
  const file = path.join(root, 'routines', 'review.md');
  fs.writeFileSync(file, content);
  try {
    const out = execFileSync('node', [pluginPath], {
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'config.toml'),
        PLUGIN_CONFIG: JSON.stringify({ routines_directory: 'routines' }),
        READ_ONLY: readOnly ? 'true' : 'false',
        FILE_FILTER: ''
      },
      encoding: 'utf8'
    });
    const entries = JSON.parse(out).entries.filter(e => e.habit_id === 'review');
    return { entries, after: fs.readFileSync(file, 'utf8') };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const todayUTC = new Date().toISOString().slice(0, 10);
// A yearly date that isn't today, so the period didn't start today
const yearly = todayUTC.slice(5) === '01-01' ? 'yearly on July 1' : 'yearly on January 1';
const yearlyDay = yearly.endsWith('July 1') ? '07-01' : '01-01';
// The start of the current yearly period, which is before today
const yearlyStart = `${todayUTC.slice(0, 4)}-${yearlyDay}` < todayUTC
  ? `${todayUTC.slice(0, 4)}-${yearlyDay}`
  : `${Number(todayUTC.slice(0, 4)) - 1}-${yearlyDay}`;

function routine({ recurrence = yearly, history = '', flag = true, box = 'x', scheduled = `2020-${yearlyDay}` } = {}) {
  return `---
name: Review
recurrence: ${recurrence}
history:
${history}${flag ? 'history_dates: due\n' : ''}---

- [${box}] Step one ⏳ ${scheduled}
- [${box}] Step two ⏳ ${scheduled}
`;
}

describe('markdown-routines: history dates', () => {
  test('a reset files the period under the date its steps were due', () => {
    const { entries, after } = runFile(routine());
    expect(after).toMatch(new RegExp(`history:\\n  - date: 2020-${yearlyDay}\\n    completed: 2\\n    total: 2`));
    expect(entries.filter(e => e.date.startsWith('2020')).map(e => e.date)).toEqual([`2020-${yearlyDay}`]);
  });

  test('one entry per period: no copies on the Mondays of a month', () => {
    const { entries } = runFile(routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-03-01\n    completed: 2\n    total: 2\n',
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(entries.filter(e => e.date.startsWith('2020')).map(e => e.date)).toEqual(['2020-03-01']);
  });

  test('a period already done is not counted again on later days', () => {
    // The steps are reset for 2099 and history covers the current period
    const { entries } = runFile(routine({
      history: `  - date: ${yearlyStart}\n    completed: 2\n    total: 2\n`,
      box: ' ',
      scheduled: '2099-01-01'
    }), { readOnly: true });
    expect(entries.find(e => e.date === todayUTC).status).toBe('skipped');
    expect(entries.find(e => e.date === yearlyStart).status).toBe('completed');
  });

  test('old history dates move forward one period, once', () => {
    const old = routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-01-01\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    });
    const first = runFile(old);
    expect(first.after).toContain('  - date: 2020-02-01\n');
    expect(first.after).toContain('history_dates: due');
    const second = runFile(first.after);
    expect(second.after).toContain('  - date: 2020-02-01\n');
  });

  test('read-only: old dates are read as moved, the file is untouched', () => {
    const old = routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-01-01\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    });
    const { entries, after } = runFile(old, { readOnly: true });
    expect(after).toBe(old);
    expect(entries.map(e => e.date)).toContain('2020-02-01');
  });

  test('an entry whose next period has not come is left alone', () => {
    const { after } = runFile(routine({
      history: `  - date: ${yearlyStart}\n    completed: 2\n    total: 2\n`,
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain(`  - date: ${yearlyStart}\n`);
  });

  test('a routine due on consecutive days keeps its dates', () => {
    const { after } = runFile(routine({
      recurrence: 'on weekdays',
      history: '  - date: 2020-01-06\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain('  - date: 2020-01-06\n');
    expect(after).toContain('history_dates: due');
  });

  test('monthly on the last day keeps its dates', () => {
    const { after } = runFile(routine({
      recurrence: 'monthly on the last day',
      history: '  - date: 2020-03-31\n    completed: 2\n    total: 2\n  - date: 2020-02-29\n    completed: 1\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-31'
    }));
    expect(after).toContain('  - date: 2020-03-31\n    completed: 2');
    expect(after).toContain('  - date: 2020-02-29\n    completed: 1');
  });

  test('an entry does not move onto a date a newer entry took', () => {
    // 2020-01-07 is a Tuesday: the newer entry was Thursday's run, filed
    // under Tuesday; the older one was Tuesday's, filed right on its day
    const { after } = runFile(routine({
      recurrence: 'weekly on Tuesday and Thursday',
      history: '  - date: 2020-01-07\n    completed: 2\n    total: 2\n  - date: 2020-01-07\n    completed: 1\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain('  - date: 2020-01-09\n    completed: 2\n    total: 2\n  - date: 2020-01-07\n    completed: 1');
  });

  test('moving dates without a reset keeps the rest of the front matter', () => {
    const old = `---
name: Review
recurrence: monthly on the first day
review-notes: keep me
# a comment
history:
  - date: 2020-01-01
    completed: 2
    total: 2
---

- [ ] Step one ⏳ 2099-01-01
`;
    const { after } = runFile(old);
    expect(after).toBe(old.replace('2020-01-01', '2020-02-01').replace('    total: 2\n---', '    total: 2\nhistory_dates: due\n---'));
  });

  test('the newest entry stays when it was filed on its due date', () => {
    // Tuesday 2020-01-07's run was filed right, by a reset on a due day:
    // its next period is the steps' scheduled date, Thursday the 9th. That
    // day's reset now adds the 9th, with no duplicate.
    const { after } = runFile(routine({
      recurrence: 'weekly on Tuesday and Thursday',
      history: '  - date: 2020-01-07\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2020-01-09'
    }));
    expect(after).toContain('history:\n  - date: 2020-01-09\n    completed: 0\n    total: 2\n  - date: 2020-01-07\n    completed: 2\n');
  });

  test('a date on a continuation line moves too, and the flag is not doubled', () => {
    const old = `---
name: Review
recurrence: monthly on the first day
history_dates: old
history:
  - completed: 2
    date: 2020-01-01
    total: 2
---

- [ ] Step one ⏳ 2099-01-01
`;
    const { after } = runFile(old);
    expect(after).toContain('    date: 2020-02-01\n');
    expect(after.match(/^history_dates:/gm)).toEqual(['history_dates:']);
    expect(after).toContain('history_dates: due');
  });

  test('a history date that is not YYYY-MM-DD is left alone, and rows still come', () => {
    const { entries, after } = runFile(routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-1-5\n    completed: 2\n    total: 2\n  - date: 2020-01-01\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain('  - date: 2020-1-5\n');
    expect(after).toContain('  - date: 2020-02-01\n');
    expect(entries.map(e => e.date)).toContain('2020-02-01');
  });

  test('a trailing comment is kept with the moved date', () => {
    const { entries, after } = runFile(routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-03-01 # late\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain('  - date: 2020-04-01 # late\n');
    expect(entries.map(e => e.date)).toContain('2020-04-01');
  });

  test('an impossible date is left alone', () => {
    const { after } = runFile(routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-02-30\n    completed: 2\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2099-01-01'
    }));
    expect(after).toContain('  - date: 2020-02-30\n');
  });

  test('an entry that stays with a comment still holds its date', () => {
    // The commented entry stays (its next period is the steps' date); the
    // older one would move onto that commented date, so it stays too
    const { entries } = runFile(routine({
      recurrence: 'monthly on the first day',
      history: '  - date: 2020-03-01 # x\n    completed: 2\n    total: 2\n  - date: 2020-02-01\n    completed: 1\n    total: 2\n',
      flag: false,
      box: ' ',
      scheduled: '2020-04-01'
    }), { readOnly: true });
    const feb = entries.find(e => e.date === '2020-02-01');
    expect(feb && feb.status).toBe('partial');
    expect(entries.filter(e => e.date === '2020-03-01')).toEqual([]);
  });
});


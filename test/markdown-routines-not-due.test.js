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

function routine({ recurrence = yearly, history = '', box = 'x', scheduled = `2020-${yearlyDay}` } = {}) {
  return `---
name: Review
recurrence: ${recurrence}
history:
${history}---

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

  test('a routine due on two weekdays files each run under its own day', () => {
    // 2020-01-07 is a Tuesday, 2020-01-09 the Thursday after it
    const { after } = runFile(routine({
      recurrence: 'weekly on Tuesday and Thursday',
      history: '  - date: 2020-01-07\n    completed: 1\n    total: 2\n',
      scheduled: '2020-01-09'
    }));
    expect(after).toContain('history:\n  - date: 2020-01-09\n    completed: 2\n    total: 2\n  - date: 2020-01-07\n    completed: 1\n');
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

  // An earlier version moved old history dates once and marked the file with a
  // `history_dates: due` line. Files may still carry it; it means nothing now.
  const marker = [['without', ''], ['with', 'history_dates: due\n']];

  test.each(marker)('no reset due, %s a leftover history_dates line: the file is untouched', (_, line) => {
    const content = routine({
      recurrence: 'monthly on the first day',
      history: `  - date: 2020-01-01\n    completed: 2\n    total: 2\n${line}`,
      box: ' ',
      scheduled: '2099-01-01'
    });
    const { entries, after } = runFile(content);
    expect(after).toBe(content);
    expect(entries.filter(e => e.date.startsWith('2020')).map(e => e.date)).toEqual(['2020-01-01']);
  });

  test.each(marker)('a reset %s a leftover history_dates line keeps the older dates', (_, line) => {
    const { after } = runFile(routine({
      history: `  - date: 2019-${yearlyDay}\n    completed: 1\n    total: 2\n${line}`
    }));
    expect(after).toContain(
      `history:\n  - date: 2020-${yearlyDay}\n    completed: 2\n    total: 2\n` +
      `  - date: 2019-${yearlyDay}\n    completed: 1\n    total: 2\n${line}---`);
  });
});

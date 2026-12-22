import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// A monthly or quarterly routine gets a habit row every day. On a day it
// isn't due, that row must be 'skipped' so weekly habit stats leave it out
// instead of counting it as a miss.

const pluginPath = path.resolve('plugins/markdown-routines/read.js');

function runRoutine(scheduled, { checkFirst = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routines-'));
  fs.mkdirSync(path.join(root, 'routines'));
  // A period that didn't start today, whatever today is
  const recurrence = new Date().getDate() === 15 ? 'monthly on the first day' : 'monthly on the 15th';
  const box = checkFirst ? 'x' : ' ';
  fs.writeFileSync(path.join(root, 'routines', 'review.md'), `---
name: Review
recurrence: ${recurrence}
history:
---

- [${box}] Step one ⏳ ${scheduled}
- [ ] Step two ⏳ ${scheduled}
`);
  try {
    const out = execFileSync('node', [pluginPath], {
      env: {
        ...process.env,
        PROJECT_ROOT: root,
        CONFIG_PATH: path.join(root, 'none.toml'),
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
});

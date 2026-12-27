import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

// How the Streaks reader turns log entries into a day's status: a miss is
// 'missed', a day that wasn't due (skipped, paused, unscheduled) is
// 'skipped', and a paused habit gets no pending row for today.

const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), '..');
const TZ = 'America/New_York';

const tempRoots = [];
afterAll(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

function dayInt(offsetDays) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return Number(d.toISOString().slice(0, 10).replace(/-/g, ''));
}

function dateStr(int) {
  const s = String(int);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function run(tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'streaks-status-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, 'vault/logs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'vault/logs/iPhone - 20260101T090000.streaks'),
    JSON.stringify({ tasks, categories: [] }),
  );
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'plugins/streaks-habits/read.js')], {
    cwd: root,
    env: { ...process.env, PROJECT_ROOT: root, VAULT_PATH: 'vault', PLUGIN_CONFIG: '{}', TZ },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop()).entries;
}

function statusByDate(entries, title) {
  return Object.fromEntries(entries.filter(e => e.title === title).map(e => [e.date, e.status]));
}

describe('streaks-habits statuses', () => {
  test('a missed day is "missed", a skipped day is "skipped"', () => {
    const [d2, d1] = [dayInt(-2), dayInt(-1)];
    const entries = run([{
      id: 'h1', t: 'Walk', st: 'N', cat: [],
      log: [{ d: d2, t: 5 }, { d: d1, t: 4 }],
    }]);
    expect(statusByDate(entries, 'Walk')).toMatchObject({
      [dateStr(d2)]: 'missed',
      [dateStr(d1)]: 'skipped',
    });
  });

  test('the best entry of the day wins: completed over partial over a miss or skip', () => {
    const [d3, d2, d1] = [dayInt(-3), dayInt(-2), dayInt(-1)];
    const entries = run([{
      id: 'h1', t: 'Sit', st: 'N', cat: [],
      log: [
        { d: d3, t: 4 }, { d: d3, t: 5 },
        { d: d2, t: 5 }, { d: d2, t: 15, p: 600 },
        { d: d1, t: 15, p: 600 }, { d: d1, t: 1 },
      ],
    }]);
    expect(statusByDate(entries, 'Sit')).toMatchObject({
      [dateStr(d3)]: 'missed',
      [dateStr(d2)]: 'partial',
      [dateStr(d1)]: 'completed',
    });
  });

  test('between a miss and a skip on one day, the later log entry wins', () => {
    const [d2, d1] = [dayInt(-2), dayInt(-1)];
    const entries = run([{
      id: 'h1', t: 'Stretch', st: 'N', cat: [],
      // d2: auto-logged miss, then marked skipped. d1: skipped, then marked missed.
      log: [{ d: d2, t: 5 }, { d: d2, t: 4 }, { d: d1, t: 4 }, { d: d1, t: 5 }],
    }]);
    expect(statusByDate(entries, 'Stretch')).toMatchObject({
      [dateStr(d2)]: 'skipped',
      [dateStr(d1)]: 'missed',
    });
  });

  test('a HealthKit sync or unknown entry never replaces a miss or a skip', () => {
    const [d3, d2, d1] = [dayInt(-3), dayInt(-2), dayInt(-1)];
    const entries = run([{
      id: 'h1', t: 'Snacks', st: 'N', n: true, cat: [],
      log: [
        { d: d3, t: 5 }, { d: d3, t: 9 },
        { d: d2, t: 5 }, { d: d2, t: 99 },
        { d: d1, t: 4 }, { d: d1, t: 9 },
      ],
    }]);
    expect(statusByDate(entries, 'Snacks')).toMatchObject({
      [dateStr(d3)]: 'missed',
      [dateStr(d2)]: 'missed',
      [dateStr(d1)]: 'skipped',
    });
  });

  test('a past day with only HealthKit sync or unknown entries gets no row, like a day with none', () => {
    const [d2, d1] = [dayInt(-2), dayInt(-1)];
    const entries = run([{
      id: 'h1', t: 'Steps', st: 'N', cat: [],
      log: [{ d: d2, t: 9, p: 4000 }, { d: d1, t: 99 }],
    }]);
    expect(statusByDate(entries, 'Steps')).toEqual({ [dateStr(dayInt(0))]: 'pending' });
  });

  test('today with only a HealthKit sync or unknown entry is "pending" for an active habit', () => {
    const d0 = dayInt(0);
    const entries = run([
      { id: 'a', t: 'Steps', st: 'N', cat: [], log: [{ d: d0, t: 9, p: 4000 }] },
      { id: 'b', t: 'Water', st: 'N', cat: [], log: [{ d: d0, t: 99 }] },
      { id: 'p', t: 'Languages', st: 'P', cat: [], log: [{ d: d0, t: 9, p: 4000 }] },
    ]);
    expect(statusByDate(entries, 'Steps')).toEqual({ [dateStr(d0)]: 'pending' });
    expect(entries.find(e => e.title === 'Steps').value).toBeNull();
    expect(statusByDate(entries, 'Water')).toEqual({ [dateStr(d0)]: 'pending' });
    expect(statusByDate(entries, 'Languages')).toEqual({});
  });

  test('a paused habit has its paused days as "skipped" and no pending row today', () => {
    const d1 = dayInt(-1);
    const entries = run([
      { id: 'p', t: 'Languages', st: 'P', cat: [], log: [{ d: d1, t: 4 }] },
      { id: 'a', t: 'Piano', st: 'N', cat: [], log: [] },
    ]);
    expect(statusByDate(entries, 'Languages')).toEqual({ [dateStr(d1)]: 'skipped' });
    expect(entries.find(e => e.title === 'Languages').metadata).toContain('"paused":true');
    expect(statusByDate(entries, 'Piano')).toEqual({ [dateStr(dayInt(0))]: 'pending' });
  });

  test('a day with nothing logged ends the streak', () => {
    const done = day => ({ d: dayInt(day), t: 1 });
    const entries = run([
      { id: 'h1', t: 'Gap', st: 'N', cat: [], log: [done(-4), done(-3), done(-1), done(0)] },
      { id: 'h2', t: 'No gap', st: 'N', cat: [], log: [done(-3), done(-2), done(-1), done(0)] },
    ]);
    const streak = title => JSON.parse(entries.find(e => e.title === title).metadata).current_streak;
    expect({ gap: streak('Gap'), noGap: streak('No gap') }).toEqual({ gap: 2, noGap: 4 });
  });
});

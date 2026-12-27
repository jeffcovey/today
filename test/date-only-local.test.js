import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { isOverBefore } from '../src/calendar-dates.js';
import { getSqlColumns, getTableName } from '../src/plugin-schemas.js';

// new Date('2026-12-26') is midnight UTC, still the 25th anywhere west of it, so
// code that then reads or shows it in local time gets the day before. Jest's own
// process may run in UTC, where that never shows, so each case runs in a child
// process whose zone is New York.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'America/New_York';

const tempRoots = [];
function tempRoot({ zone = TZ, config = '', tables = [], rows = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'date-only-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, '.data'));
  fs.writeFileSync(path.join(root, 'config.toml'), `timezone = "${zone}"\n${config}`);
  const db = new Database(path.join(root, '.data/today.db'));
  for (const type of tables) db.exec(`CREATE TABLE ${getTableName(type)} (${getSqlColumns(type)})`);
  for (const [table, row] of rows) {
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
      .run(...Object.values(row));
  }
  db.close();
  return root;
}

afterAll(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

/** Run node and return its stdout. Not spawnSync: one case serves HTTP from here. */
function run(args, { cwd = repoRoot, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, TODAY_CONFIG: path.join(cwd, 'config.toml'), TZ, NO_COLOR: '1', NODE_OPTIONS: '', DOTENV_PUBLIC_KEY: 'none', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`))));
  });
}

const bin = name => path.join(repoRoot, 'bin', name);
const moduleUrl = rel => JSON.stringify(pathToFileURL(path.join(repoRoot, rel)).href);
async function evaluate(source) {
  return JSON.parse(await run(['--input-type=module', '-e', source]));
}

// A zone where it is never the same day as in UTC.
const FAR_ZONE = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Pacific/Pago_Pago';
const farDay = offset => {
  const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: FAR_ZONE })}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

test('parseLocalDate reads a bare date as that day, and anything else as new Date() does', async () => {
  const result = await evaluate(`
    import { parseLocalDate } from ${moduleUrl('src/date-utils.js')};
    console.log(JSON.stringify({
      bare: parseLocalDate('2026-12-26').toDateString(),
      instant: parseLocalDate('2026-12-26T12:00:00Z').toISOString(),
      invalid: String(parseLocalDate('2026-13-01')),
    }));
  `);
  expect(result).toEqual({ bare: 'Sat Dec 26 2026', instant: '2026-12-26T12:00:00.000Z', invalid: 'Invalid Date' });
});

describe('bin/contacts --date', () => {
  let root;
  beforeAll(() => {
    root = tempRoot({
      tables: ['contacts'],
      rows: [['25', 'Born on the 25th'], ['26', 'Born on the 26th']].map(([day, name]) =>
        ['contacts', { id: day, source: 'test/default', full_name: name, birthday: `1980-12-${day}` }]),
    });
  });

  test('finds that day\'s birthdays', async () => {
    const out = await run([bin('contacts'), '--date', '2026-12-26'], { cwd: root });
    expect(out).toContain('Born on the 26th');
    expect(out).not.toContain('Born on the 25th');
  });

  test('the birthdays command finds them too, under that day\'s date', async () => {
    // --date=X, as the top-level --date handler would take "--date X" first
    const out = await run([bin('contacts'), 'birthdays', '--date=2026-12-26'], { cwd: root });
    expect(out).toContain('Birthdays on Sat Dec 26 2026');
    expect(out).toContain('Born on the 26th');
    expect(out).not.toContain('Born on the 25th');
    expect(await run([bin('contacts'), 'birthdays', '--date=2026-12-27'], { cwd: root }))
      .toContain('No birthdays on Sun Dec 27 2026');
  });
});

test('bin/projects counts the days since a review in the configured zone', async () => {
  const root = tempRoot({
    zone: FAR_ZONE,
    tables: ['projects'],
    rows: [['projects', { id: 'p1', source: 'test/default', title: 'Paint the fence', status: 'active', review_frequency: 'daily', last_reviewed: farDay(-2) }]],
  });
  expect(await run([bin('projects'), 'show', 'Paint'], { cwd: root })).toContain('(2 days since last review)');
});

test('bin/calendar asks a calendar for today, and for each day being synced', async () => {
  const root = tempRoot({
    zone: FAR_ZONE,
    tables: ['events', 'time-logs'],
    config: '[plugins.google-calendar.spare]\nenabled = true\ncalendar_id = "spare"\n',
  });
  // An empty time log, which the sync reads first
  fs.mkdirSync(path.join(root, 'time'));
  fs.appendFileSync(path.join(root, 'config.toml'),
    `[plugins.markdown-time-tracking.local]\nenabled = true\ndirectory = "${path.relative(repoRoot, path.join(root, 'time'))}"\n`);
  const db = new Database(path.join(root, '.data/today.db'));
  db.exec(`CREATE TABLE sync_metadata (source TEXT PRIMARY KEY, last_synced_at TEXT, last_sync_files TEXT,
    entries_count INTEGER, extra_data TEXT, sync_locked_at TEXT, sync_locked_by TEXT)`);
  db.close();
  // The commands run plugins/ from the working directory: note each day asked for.
  fs.mkdirSync(path.join(root, 'plugins/google-calendar'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins/google-calendar/read.js'),
    'require("fs").appendFileSync("asked", process.argv[2].split("=")[1] + "\\n"); console.log(JSON.stringify({ entries: [] }));');
  const asked = () => fs.readFileSync(path.join(root, 'asked'), 'utf8').trim().split('\n');

  await run([bin('calendar'), 'show', 'spare'], { cwd: root });
  expect(asked()).toEqual([farDay(0)]);

  fs.rmSync(path.join(root, 'asked'));
  await run([bin('calendar'), 'sync-tracking', 'spare', '2'], { cwd: root });
  expect(asked()).toEqual([farDay(-2), farDay(-1), farDay(0)]);
});

test('bin/calendar show refuses a date that is not on the calendar', async () => {
  const root = tempRoot({ tables: ['events'], config: '[plugins.google-calendar.spare]\nenabled = true\ncalendar_id = "spare"\n' });
  await expect(run([bin('calendar'), 'show', 'spare', '2026-13-01'], { cwd: root })).rejects.toThrow('"2026-13-01" is not a date');
});

test('cleanup only takes events that ended before the cutoff day began', () => {
  const over = (start, end) => isOverBefore({ start_date: start, end_date: end }, '2026-12-27', TZ);
  expect(over('2026-12-26', '2026-12-27')).toBe(true);
  expect(over('2026-12-26', '2027-01-03')).toBe(false);
  expect(over('2026-12-27', '2026-12-28')).toBe(false);
  expect(over('2026-12-27T03:00:00Z', '2026-12-27T05:00:00Z')).toBe(true); // to midnight
  expect(over('2026-12-27T03:00:00Z', '2026-12-27T06:00:00Z')).toBe(false); // past midnight
  expect(over('2026-12-27T05:00:00Z', '2026-12-27T05:00:00Z')).toBe(false);
});

test('public-calendars --date returns that day\'s events', async () => {
  const event = (title, start, end) => ['BEGIN:VEVENT', `UID:${title}`, `SUMMARY:${title}`, start, end, 'END:VEVENT'].join('\r\n');
  const allDay = (title, start, end) => event(title, `DTSTART;VALUE=DATE:${start}`, `DTEND;VALUE=DATE:${end}`);
  const timed = (title, start, end) => event(title, `DTSTART:${start}`, `DTEND:${end}`);
  const ical = [
    'BEGIN:VCALENDAR',
    allDay('All day 25', '20261225', '20261226'),
    allDay('All day 26', '20261226', '20261227'),
    allDay('All day 27', '20261227', '20261228'),
    allDay('All day 25 to 28', '20261225', '20261229'),
    timed('Evening 25', '20261226T000000Z', '20261226T010000Z'),
    timed('Evening 26', '20261227T000000Z', '20261227T010000Z'),
    timed('Evening 27', '20261228T000000Z', '20261228T010000Z'),
    event('2 AM 26 New York', 'DTSTART;TZID=America/New_York:20261226T020000', 'DTEND;TZID=America/New_York:20261226T030000'),
    event('2 AM 27 New York', 'DTSTART;TZID=America/New_York:20261227T020000', 'DTEND;TZID=America/New_York:20261227T030000'),
    event('11 PM 26 Los Angeles', 'DTSTART;TZID=America/Los_Angeles:20261226T230000', 'DTEND;TZID=America/Los_Angeles:20261226T233000'),
    event('2 AM 26 no zone', 'DTSTART:20261226T020000', 'DTEND:20261226T030000'),
    'END:VCALENDAR',
  ].join('\r\n');
  const server = http.createServer((req, res) => res.end(ical));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    // The process runs in another zone than the configured one, which decides
    const out = await run([path.join(repoRoot, 'plugins/public-calendars/read.js'), '--date=2026-12-26'], {
      cwd: tempRoot(),
      env: { TZ: 'UTC', PLUGIN_CONFIG: JSON.stringify({ name: 'Test', url: `http://127.0.0.1:${server.address().port}/` }) },
    });
    expect(JSON.parse(out).entries.map(e => e.title)).toEqual(['All day 26', 'All day 25 to 28', 'Evening 26', '2 AM 26 New York', '2 AM 26 no zone']);
  } finally {
    server.close();
  }
});

test('trusted-housesitters shows a sit\'s own dates and month', async () => {
  const root = tempRoot();
  const year = new Date().getFullYear() + 1;
  fs.mkdirSync(path.join(root, '.data/trusted-housesitters'));
  fs.writeFileSync(path.join(root, '.data/trusted-housesitters/listings.json'), JSON.stringify([{
    id: 'l1', title: 'Sit in Lisbon', url: 'https://example.invalid/l1', date_added: '2026-10-01',
    start_date: `${year}-05-01`, end_date: `${year}-05-10`, duration_days: 9,
    city: 'Lisbon', state: null, country: 'Portugal', animals: {},
  }]));
  await run([path.join(repoRoot, 'plugins/trusted-housesitters/read.js')], {
    cwd: root,
    env: { PROJECT_ROOT: root, VAULT_PATH: 'vault', PLUGIN_CONFIG: '{}', CONTEXT_ONLY: 'true' },
  });
  const page = fs.readFileSync(path.join(root, 'vault/trusted-housesitters/by-month.md'), 'utf8');
  expect(page).toContain(`May ${year}`);
  expect(page).not.toContain(`April ${year}`);
  expect(page).toContain(`**Dates:** May 1, ${year} - May 10, ${year}`);
});

test('a task due today is not overdue, and a period starting on its scheduled day is not new', async () => {
  const vault = path.join(tempRoot(), 'vault');
  fs.mkdirSync(vault);
  const day = offset => {
    const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: TZ })}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  fs.writeFileSync(path.join(vault, 'tasks.md'), `- [ ] Yesterday 📅 ${day(-1)}\n- [ ] Today 📅 ${day(0)}\n`);
  const result = await evaluate(`
    import { getTaskStatistics } from ${moduleUrl('src/plan-utils.js')};
    import { isNewPeriod } from ${moduleUrl('src/recurrence-parser.js')};
    const today = new Date('2025-12-10T12:00:00');
    console.log(JSON.stringify({
      overdue: getTaskStatistics(${JSON.stringify(vault)}).overdue,
      sameDay: isNewPeriod('daily', '2025-12-10', today),
      dayAfter: isNewPeriod('daily', '2025-12-09', today),
    }));
  `);
  expect(result).toEqual({ overdue: 1, sameDay: false, dayAfter: true });
});

test('a new weekly plan is dated Monday to Sunday, whatever the day is in UTC', async () => {
  const root = tempRoot({ zone: FAR_ZONE });
  fs.cpSync(path.join(repoRoot, 'plugins/markdown-plans/vault/plans/templates'), path.join(root, 'vault/plans/templates'), { recursive: true });
  await run([path.join(repoRoot, 'plugins/markdown-plans/read.js')], {
    cwd: root,
    env: { TZ: FAR_ZONE, PROJECT_ROOT: root, VAULT_PATH: 'vault', PLUGIN_CONFIG: '{}' },
  });
  const plans = path.join(root, 'vault/plans');
  const file = fs.readdirSync(plans).find(name => /_W\d+_00\.md$/.test(name));
  const [, start] = fs.readFileSync(path.join(plans, file), 'utf8').match(/^start_date: "?([\d-]{10})/m);
  const [, end] = fs.readFileSync(path.join(plans, file), 'utf8').match(/^end_date: "?([\d-]{10})/m);
  const weekday = date => new Date(`${date}T12:00:00Z`).getUTCDay();
  expect({ start: weekday(start), end: weekday(end) }).toEqual({ start: 1, end: 0 });
});

describe('plans widget, given the YYYY-MM-DD text the web view passes', () => {
  // Every piece of text the widget draws, in order.
  const draw = (input, page = {}, pages = []) => evaluate(`
    import fs from 'fs';
    const source = fs.readFileSync(${JSON.stringify(path.join(repoRoot, 'plugins/markdown-plans/vault/scripts/plans-widget.js'))}, 'utf8');
    const drawn = [];
    const list = items => Object.assign([...items], { where: f => list(items.filter(f)), sort: () => list(items) });
    const dv = {
      current: () => (${JSON.stringify(page)}),
      page: () => undefined,
      pages: () => list(${JSON.stringify(pages)}.map(p => ({ ...p, file: { ...p.file, tasks: list(p.file.tasks || []) } }))),
      paragraph: text => drawn.push(text),
      el: (tag, text, opts) => { if (text) drawn.push(opts?.attr?.href ? text + ' > ' + opts.attr.href : text); return {}; },
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('dv', 'input', source)(dv, ${JSON.stringify(input)});
    console.log(JSON.stringify(drawn));
  `);

  test('daily links run Monday to Sunday of that week', async () => {
    const drawn = await draw({ type: 'daily-links', startDate: '2026-12-21', weekNum: 52 });
    expect(drawn).toHaveLength(7);
    expect(drawn[0]).toBe('Monday Dec 21 > plans/2026_Q4_12_W52_21');
    expect(drawn[6]).toBe('Sunday Dec 27 > plans/2026_Q4_12_W52_27');
  });

  test('projects cover tasks done Monday to Sunday', async () => {
    const task = date => ({ completed: true, text: `Done ${date} ✅ ${date}` });
    const project = { file: { name: 'fence', path: 'projects/fence.md', tasks: [task('2026-12-20'), task('2026-12-21'), task('2026-12-27'), task('2026-12-28')] } };
    const drawn = await draw({ type: 'projects', startDate: '2026-12-21' }, {}, [project]);
    expect(drawn.filter(text => text.startsWith('Done'))).toEqual(['Done 2026-12-21', 'Done 2026-12-27']);
  });

  test('weekly and monthly summaries show the plan\'s own dates and month', async () => {
    const week = { file: { name: '2026_Q4_12_W52_00', path: 'plans/2026_Q4_12_W52_00.md' }, week_number: 52, start_date: '2026-12-21', end_date: '2026-12-27' };
    expect(await draw({ type: 'weekly-summaries' }, { start_date: '2026-12-01', end_date: '2026-12-31' }, [week]))
      .toContain(' (Dec 21 - Dec 27)');

    const month = { file: { name: '2026_Q4_12_00', path: 'plans/2026_Q4_12_00.md' }, start_date: '2026-12-01', end_date: '2026-12-31' };
    const drawn = await draw({ type: 'monthly-summaries' }, { start_date: '2026-10-01', end_date: '2026-12-31' }, [month]);
    expect(drawn).toContain('December > plans/2026_Q4_12_00.md');
    expect(drawn).toContain(' (Dec 1 - Dec 31)');
  });
});

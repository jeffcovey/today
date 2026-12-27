import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { getSqlColumns, getTableName } from '../src/plugin-schemas.js';
import { planTimeTrackingSync } from '../src/time-tracking-calendar.js';

// bin/calendar sync-time-tracking, against a stand-in calendar kept in a file.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'America/New_York';

describe('planTimeTrackingSync', () => {
  const plan = (entries, events) => {
    const { toAdd, toRemove, kept, invalid } = planTimeTrackingSync({
      entries: entries.map(([start_time, end_time, description, id = 'time/2026-12.md:3']) => ({ id, start_time, end_time, description })),
      events: events.map(([id, start_date, end_date, title]) => ({ id, start_date, end_date, title })),
      from: new Date('2026-12-24T05:00:00Z'), // midnight in New York
      now: new Date('2026-12-26T22:00:00Z'),
      timezone: TZ,
    });
    return { add: toAdd.map(e => e.description), remove: toRemove.map(e => e.id), kept: kept.map(e => e.id), invalid: invalid.map(e => e.description) };
  };
  const nothing = { add: [], remove: [], kept: [], invalid: [] };

  test('an entry and its event match though one is in local time and one in UTC', () => {
    expect(plan(
      [['2026-12-25T10:00:00-05:00', '2026-12-25T11:00:00-05:00', 'Sample'], ['2026-12-25T12:00:00', '2026-12-25T12:30:00', 'No zone']],
      [['a', '2026-12-25T15:00:00Z', '2026-12-25T16:00:00Z', '⏱️ Sample'], ['b', '2026-12-25T17:00:00Z', '2026-12-25T17:30:00Z', '⏱️ No zone']],
    )).toEqual(nothing);
  });

  test('a changed entry gets a new event, and its old one goes', () => {
    expect(plan(
      [['2026-12-25T10:00:00-05:00', '2026-12-25T11:30:00-05:00', 'Sample']],
      [['a', '2026-12-25T15:00:00Z', '2026-12-25T16:00:00Z', '⏱️ Sample']],
    )).toEqual({ add: ['Sample'], remove: ['a'], kept: [], invalid: [] });
  });

  test('events starting outside the range are left alone, though a day\'s read returns them', () => {
    expect(plan([], [
      ['over midnight', '2026-12-24T04:00:00Z', '2026-12-24T06:00:00Z', '⏱️ Late one'],
      ['later today', '2026-12-26T23:00:00Z', '2026-12-26T23:30:00Z', '⏱️ Not yet'],
    ])).toEqual(nothing);
  });

  test('events it did not make are left alone', () => {
    expect(plan([], [
      ['a', '2026-12-25T15:00:00Z', '2026-12-25T16:00:00Z', 'Lunch'],
      ['b', '2026-12-25', '2026-12-26', '⏱️ All day'],
    ])).toEqual(nothing);
  });

  test('one event is kept per entry, and an event read on two days counts once', () => {
    const event = id => [id, '2026-12-25T04:00:00Z', '2026-12-25T06:00:00Z', '⏱️ Sample'];
    const entry = ['2026-12-24T23:00:00-05:00', '2026-12-25T01:00:00-05:00', 'Sample'];
    expect(plan([entry, entry], [event('a'), event('a')])).toEqual(nothing);
    expect(plan([entry], [event('a'), event('b')])).toEqual({ add: [], remove: ['b'], kept: [], invalid: [] });
  });

  describe('an unmatched event', () => {
    const old = ['old', '2026-12-25T15:00:00Z', '2026-12-25T16:00:00Z', '⏱️ Sample'];
    const earlier = ['earlier', '2026-12-25T12:00:00Z', '2026-12-25T13:00:00Z', '⏱️ Deleted'];

    test('stays while an entry has times that can\'t be used', () => {
      for (const [start, end] of [
        ['2026-12-25T10:00:00-05:00', '2026-12-25T09:00:00-05:00'], // ends before it starts
        ['2026-12-25T1O:00:00-05:00', '2026-12-25T11:00:00-05:00'],
        ['10:00:00-05:00', '2026-12-25T11:00:00-05:00'],
        ['2026-12-25T10:00:00-05:00', 'soon'],
        ['2026-12-23T23:48:00-05:00', 'soon'], // the evening before the range
        ['2027-12-25T10:00:00-05:00', '2027-12-25T11:00:00-05:00'], // still to come
        ['2026-06-25T10:00:00-05:00', '2026-12-25T11:00:00-05:00'], // over a day long
        ['2026-12-25T10:00:00-05:00', '2027-12-25T11:00:00-05:00'],
        ['garbled', null],
      ]) {
        expect(plan([[start, end, 'Renamed']], [old])).toEqual({ add: [], remove: [], kept: ['old'], invalid: ['Renamed'] });
      }
    });

    test('stays when it isn\'t over by the start of an unfinished entry', () => {
      for (const start of ['2026-12-25T09:45:00-05:00', '2026-12-25T10:00:00-05:00', '2026-12-25T10:15:00-05:00']) {
        expect(plan([[start, null, 'Renamed']], [old, earlier])).toEqual({ add: [], remove: ['earlier'], kept: ['old'], invalid: [] });
      }
    });

    test('stays when it overlaps an entry that starts before the range', () => {
      const early = ['early', '2026-12-24T05:12:00Z', '2026-12-24T06:00:00Z', '⏱️ Late one'];
      expect(plan([['2026-12-23T23:48:00-05:00', '2026-12-24T01:00:00-05:00', 'Late one']], [early, old]))
        .toEqual({ add: [], remove: ['old'], kept: ['early'], invalid: [] });
    });

    test('goes whatever is wrong with entries from before the range', () => {
      expect(plan([
        ['2026-06-01T10:00:00-05:00', null, 'Never finished'],
        ['2026-06-01T10:00:00-05:00', '2026-06-01T09:00:00-05:00', 'Backwards'],
        ['2026-06-01T9:00:00-05:00', null, 'Unreadable', 'time/2026-06.md:12'],
        ['2026-12-23T10:00:00-05:00', '2026-12-23T11:00:00-05:00', 'Sample'],
      ], [old])).toEqual({ add: [], remove: ['old'], kept: [], invalid: [] });
    });
  });
});

describe('bin/calendar sync-time-tracking', () => {
  let root;
  const file = name => path.join(root, name);
  // Hours before the tests began, to the second. The time log writes New York's
  // offset.
  const begun = Math.floor(Date.now() / 1000) * 1000;
  const at = hours => new Date(begun - hours * 3600000);
  const local = date => new Date(date.getTime() - 5 * 3600000).toISOString().slice(0, 19) + '-05:00';
  const utc = date => date.toISOString().slice(0, 19) + 'Z';
  const calendar = () => JSON.parse(fs.readFileSync(file('calendar.json'), 'utf8'));
  const titles = () => calendar().map(e => e.title).sort();

  function setup({ entries, events = [] }) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracking-calendar-'));
    fs.mkdirSync(file('.data'));
    fs.writeFileSync(file('config.toml'), `timezone = "${TZ}"\n[plugins.google-calendar.spare]\nenabled = true\ncalendar_id = "spare"\n`);
    const db = new Database(file('.data/today.db'));
    db.exec(`CREATE TABLE ${getTableName('time-logs')} (${getSqlColumns('time-logs')})`);
    db.exec(`CREATE TABLE sync_metadata (source TEXT PRIMARY KEY, last_synced_at TEXT, last_sync_files TEXT,
      entries_count INTEGER, extra_data TEXT, sync_locked_at TEXT, sync_locked_by TEXT)`);
    entries.forEach(([start, end, description], i) => db.prepare(
      'INSERT INTO time_logs (id, source, start_time, end_time, description) VALUES (?, ?, ?, ?, ?)'
    ).run(`t${i}`, 'test/default', local(at(start)), local(at(end)), description));
    db.close();
    fs.writeFileSync(file('calendar.json'), JSON.stringify(
      events.map(([id, start, end, title]) => ({ id, title, start_date: utc(at(start)), end_date: utc(at(end)) }))));

    // The command runs plugins/ from the working directory. Every read returns
    // the whole calendar, as if each event touched each day.
    fs.mkdirSync(file('plugins/google-calendar'), { recursive: true });
    fs.writeFileSync(file('plugins/google-calendar/read.js'), `
      const fs = require('fs');
      console.log(fs.existsSync('fail-read')
        ? JSON.stringify({ entries: [], error: 'calendar is down' })
        : JSON.stringify({ entries: JSON.parse(fs.readFileSync('calendar.json', 'utf8')) }));
    `);
    fs.writeFileSync(file('plugins/google-calendar/write.js'), `
      const fs = require('fs');
      const { action, event } = JSON.parse(fs.readFileSync(0, 'utf8'));
      let events = JSON.parse(fs.readFileSync('calendar.json', 'utf8'));
      const refused = fs.existsSync('refuse') && fs.readFileSync('refuse', 'utf8');
      if (refused && (event.title || '').includes(refused)) {
        console.log(JSON.stringify({ success: false, error: 'quota' }));
      } else {
        const toUtc = value => new Date(value).toISOString().slice(0, 19) + 'Z';
        if (action === 'delete') events = events.filter(e => e.id !== event.id);
        else events.push({ id: 'new' + events.length, title: event.title, start_date: toUtc(event.start_date), end_date: toUtc(event.end_date) });
        fs.writeFileSync('calendar.json', JSON.stringify(events));
        fs.appendFileSync('writes', action + '\\n');
        console.log(JSON.stringify({ success: true }));
      }
    `);
  }

  function sync() {
    return spawnSync(process.execPath, [path.join(repoRoot, 'bin/calendar'), 'sync-time-tracking', 'spare', '2'], {
      cwd: root,
      env: { ...process.env, TODAY_CONFIG: file('config.toml'), TZ: 'UTC', NODE_OPTIONS: '', DOTENV_PUBLIC_KEY: 'none' },
      encoding: 'utf8',
    });
  }

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('a second run changes nothing', () => {
    setup({ entries: [[5, 4, 'Sample'], [3, 2, 'It\'s "quoted" \\d']] });
    expect(sync().status).toBe(0);
    expect(titles()).toEqual(['⏱️ It\'s "quoted" \\d', '⏱️ Sample']);

    fs.rmSync(file('writes'));
    const again = sync();
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('Already in sync');
    expect(fs.existsSync(file('writes'))).toBe(false);
  });

  test('an event from early on the first day stays', () => {
    // Just inside the first day, so more than 48 hours ago at any time of day
    // but the first minutes after midnight, where it is about 48
    const midnight = new Date(`${new Date(begun).toLocaleDateString('en-CA', { timeZone: TZ })}T05:00:00Z`);
    const start = (begun - midnight.getTime()) / 3600000 + 48 - 1 / 60;
    setup({ entries: [[start, start - 0.01, 'Early']], events: [['a', start, start - 0.01, '⏱️ Early']] });
    expect(sync().status).toBe(0);
    expect(calendar().map(e => e.id)).toEqual(['a']);
  });

  test('when an event can\'t be added, none is removed, and the next run finishes', () => {
    setup({
      entries: [[5, 4, 'First'], [3, 1, 'Moved']],
      events: [['old', 3, 2, '⏱️ Moved']],
    });
    fs.writeFileSync(file('refuse'), 'Moved');
    const failed = sync();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('Added 1 of 2, and removed nothing');
    expect(titles()).toEqual(['⏱️ First', '⏱️ Moved']);

    fs.rmSync(file('refuse'));
    expect(sync().status).toBe(0);
    expect(titles()).toEqual(['⏱️ First', '⏱️ Moved']);
    expect(calendar().some(e => e.id === 'old')).toBe(false);
  });

  test('an entry with unusable times holds up removals, not additions, until it is corrected', () => {
    setup({
      entries: [[6, 7, 'Mistyped'], [3, 1, 'Moved']],
      events: [['typo', 6, 5, '⏱️ Before'], ['old', 3, 2, '⏱️ Moved']],
    });
    const result = sync();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Skipped "Mistyped"');
    expect(result.stderr).toContain('Added 1, removed 0. Correct the skipped entries');
    expect(titles()).toEqual(['⏱️ Before', '⏱️ Moved', '⏱️ Moved']);

    const db = new Database(file('.data/today.db'));
    db.prepare("UPDATE time_logs SET end_time = ? WHERE description = 'Mistyped'").run(local(at(5)));
    db.close();
    expect(sync().status).toBe(0);
    expect(titles()).toEqual(['⏱️ Mistyped', '⏱️ Moved']);
  });

  test('a time log with nothing in it doesn\'t clear the calendar', () => {
    setup({ entries: [], events: [['a', 5, 4, '⏱️ Sample']] });
    const result = sync();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The time log has no entries at all');
    expect(fs.existsSync(file('writes'))).toBe(false);
  });

  test('when the calendar can\'t be read, nothing is changed', () => {
    setup({ entries: [[5, 4, 'Sample']], events: [['a', 5, 4, '⏱️ Sample']] });
    fs.writeFileSync(file('fail-read'), '');
    const result = sync();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('calendar is down');
    expect(fs.existsSync(file('writes'))).toBe(false);
  });

  describe('with the real time log reader', () => {
    // The reader takes its directory from the repository's root
    const useReader = () => fs.appendFileSync(file('config.toml'),
      `[plugins.markdown-time-tracking.local]\nenabled = true\ndirectory = "${path.relative(repoRoot, file('time'))}"\n`);
    const logFile = () => file(`time/${local(at(5)).slice(0, 7)}.md`);
    const line = (start, end, description) => `${local(at(start))}|${local(at(end))}|${description}\n`;
    const writeLog = (...lines) => {
      fs.mkdirSync(file('time'), { recursive: true });
      fs.writeFileSync(logFile(), lines.join(''));
    };

    test('it is read afresh first', () => {
      setup({ entries: [], events: [['a', 5, 4, '⏱️ Sample']] });
      useReader();
      writeLog(line(5, 4, 'Sample'), line(3, 2, 'New'));
      expect(sync().status).toBe(0);
      expect(titles()).toEqual(['⏱️ New', '⏱️ Sample']);
      expect(calendar().map(e => e.id)).toContain('a');
    });

    test('nothing is changed when it can\'t be read, even just after a good read', () => {
      setup({ entries: [], events: [['a', 5, 4, '⏱️ Sample']] });
      useReader();
      writeLog(line(5, 4, 'Sample'));
      expect(sync().status).toBe(0);

      // A folder with the month's name, which the reader can't open as a file
      fs.rmSync(logFile());
      fs.mkdirSync(logFile());
      const result = sync();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Could not read the time log (markdown-time-tracking/local)');
      expect(fs.existsSync(file('writes'))).toBe(false);
    });

    test('nothing is changed when its folder is missing', () => {
      setup({ entries: [[5, 4, 'Sample']], events: [['a', 5, 4, '⏱️ Sample'], ['b', 3, 2, '⏱️ Not stored here']] });
      useReader();
      const result = sync();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Could not read the time log (markdown-time-tracking/local)');
      expect(fs.existsSync(file('writes'))).toBe(false);
    });

    test('an entry deleted from it loses its event, though no other is in the range', () => {
      setup({ entries: [], events: [['a', 5, 4, '⏱️ Started by mistake']] });
      useReader();
      writeLog(line(480, 479, 'Weeks ago'));
      expect(sync().status).toBe(0);
      expect(calendar()).toEqual([]);
    });

    test('a skipped entry is named by its file and line', () => {
      setup({ entries: [] });
      useReader();
      writeLog(line(5, 4, 'Sample'), line(3, 4, 'Backwards'));
      expect(sync().stderr).toContain(`Skipped "Backwards" (${path.basename(logFile())} line 2)`);
    });
  });
});

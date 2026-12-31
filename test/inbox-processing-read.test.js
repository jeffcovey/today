import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { parse as parseToml } from 'smol-toml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const readScript = path.join(repoRoot, 'plugins', 'inbox-processing', 'read.js');

// ISO timestamp (no millis) offset from now by the given number of seconds.
function isoAgo(seconds) {
  return new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Runs read.js with a config whose time zone is UTC (unless `timezone` says
// otherwise), so monthly logs are named by the UTC month of a session's start.
function runReadPlugin(projectRoot, pluginConfig = {}, { env = {}, timezone = 'UTC' } = {}) {
  const configPath = path.join(projectRoot, 'config.toml');
  fs.writeFileSync(configPath, `timezone = "${timezone}"\n`);
  const result = spawnSync('node', [readScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PROJECT_ROOT: projectRoot,
      VAULT_PATH: path.join(projectRoot, 'vault'),
      TODAY_CONFIG: configPath,
      SOURCE_ID: 'inbox-processing/test',
      PLUGIN_CONFIG: JSON.stringify({
        inbox_directory: 'vault/inbox',
        ...pluginConfig
      }),
      ...env
    }
  });
  const output = (result.stdout || '').trim();
  return JSON.parse(output.split('\n').pop());
}

describe('inbox-processing time-tracking marker cleanup', () => {
  let tempRoot;
  let inboxDir;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-processing-read-'));
    inboxDir = path.join(tempRoot, 'vault', 'inbox');
    fs.mkdirSync(inboxDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  let counter = 0;
  function marker(action, timestamp, description) {
    const name = `time-tracking-${Date.now()}-${counter++}.txt`;
    fs.writeFileSync(path.join(inboxDir, name), `${action}\n${timestamp}\n${description}\n`);
    return name;
  }

  // Time-tracking marker files still sitting at the top of the inbox (not trashed).
  function remainingMarkers() {
    return fs.readdirSync(inboxDir).filter(f => f.startsWith('time-tracking-'));
  }

  const logDir = () => path.join(tempRoot, 'vault', 'logs', 'time-tracking');

  // Every logged line, across all monthly files: a session is filed under the
  // month it starts in, which near a month boundary is not the current one.
  function readLogLines() {
    if (!fs.existsSync(logDir())) return [];
    return fs.readdirSync(logDir())
      .filter(f => /^\d{4}-\d{2}\.md$/.test(f))
      .sort()
      .flatMap(f => fs.readFileSync(path.join(logDir(), f), 'utf-8').split('\n').filter(Boolean));
  }

  test('collapses same-second multi-device duplicate Starts and pairs one session', () => {
    const ts = isoAgo(600); // 10 min ago
    marker('Start', ts, 'Accounting');
    marker('Start', ts, 'Accounting');
    marker('Start', ts, 'Accounting');
    marker('Stop', isoAgo(0), 'Accounting');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(remainingMarkers()).toHaveLength(0); // all four files trashed, none orphaned
    expect(readLogLines()).toHaveLength(1);
  });

  test('collapses Starts fired seconds apart, keeping the earliest start time', () => {
    const early = isoAgo(617);
    const late = isoAgo(600); // 17s later
    marker('Start', late, 'Accounting');
    marker('Start', early, 'Accounting');
    marker('Stop', isoAgo(0), 'Accounting');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(remainingMarkers()).toHaveLength(0);
    const lines = readLogLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].split('|')[0]).toBe(early); // earliest start wins
  });

  test('does NOT merge different activities within the window', () => {
    const t = isoAgo(600);
    marker('Start', t, 'Accounting');
    marker('Start', isoAgo(595), 'Email'); // 5s later, different description
    marker('Stop', isoAgo(60), 'Accounting');
    marker('Stop', isoAgo(0), 'Email');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(2); // two distinct sessions, not collapsed
    expect(remainingMarkers()).toHaveLength(0);
    expect(readLogLines()).toHaveLength(2);
  });

  test('ages out an unpaired Start older than the cutoff', () => {
    marker('Start', isoAgo(72 * 3600), 'Reading'); // 72h ago, no Stop

    const result = runReadPlugin(tempRoot, { max_unpaired_start_age_hours: 48 });

    expect(result.timeTrackingSessions).toBe(0);
    expect(remainingMarkers()).toHaveLength(0); // aged out and trashed
  });

  test('keeps a recent unpaired Start for a future Stop', () => {
    marker('Start', isoAgo(3600), 'Reading'); // 1h ago, no Stop

    const result = runReadPlugin(tempRoot, { max_unpaired_start_age_hours: 48 });

    expect(result.timeTrackingSessions).toBe(0);
    expect(remainingMarkers()).toHaveLength(1); // still waiting for its Stop
  });

  // File each line under the (UTC) month its session starts in.
  function writeLog(lines) {
    fs.mkdirSync(logDir(), { recursive: true });
    for (const line of lines) {
      fs.appendFileSync(path.join(logDir(), `${line.slice(0, 7)}.md`), line + '\n');
    }
  }

  test('switching to a new activity ends the previous one at the switch', () => {
    const music = isoAgo(3600);
    const admin = isoAgo(2400);
    const stop = isoAgo(600);
    marker('Start', music, 'Making music');
    marker('Start', admin, 'Personal Admin');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(2);
    expect(readLogLines()).toEqual([
      `${music}|${admin}|Making music`,
      `${admin}|${stop}|Personal Admin`
    ]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a chain of switches logs each activity and keeps the last one running', () => {
    const a = isoAgo(3000);
    const b = isoAgo(2700);
    const c = isoAgo(2400);
    marker('Start', a, 'Accounting');
    marker('Start', b, 'Sysadmin');
    marker('Start', c, 'Personal Admin');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(2);
    expect(readLogLines()).toEqual([`${a}|${b}|Accounting`, `${b}|${c}|Sysadmin`]);
    expect(remainingMarkers()).toHaveLength(1); // Personal Admin awaits its Stop
  });

  test('the same activity started again (past the dedup window) keeps the earlier start', () => {
    const first = isoAgo(1800);
    marker('Start', first, 'Health & Fitness');
    marker('Start', isoAgo(1751), 'Health & Fitness'); // 49s later, another device
    const stop = isoAgo(600);
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${first}|${stop}|Health & Fitness`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a session logged in an earlier run ends a leftover Start', () => {
    const cleaning = isoAgo(7200);
    const exStart = isoAgo(5400);
    const exEnd = isoAgo(4800);
    writeLog([`${exStart}|${exEnd}|Exercise #topic/fitness`]);
    marker('Start', cleaning, 'House Cleaning');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([
      `${cleaning}|${exStart}|House Cleaning`,
      `${exStart}|${exEnd}|Exercise #topic/fitness`
    ]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a leftover Start just before a logged session of the same activity fills the gap', () => {
    const zStart = isoAgo(3000);
    const zEnd = isoAgo(600);
    writeLog([`${zStart}|${zEnd}|Zazen #topic/meditation_mindfulness`]);
    const early = isoAgo(3240); // 4 min earlier, on the other device
    marker('Start', early, 'Zazen');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()[0]).toBe(`${early}|${zStart}|Zazen`);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('the same activity started again after other logged work is a new session', () => {
    const first = isoAgo(7200);
    const exStart = isoAgo(6000);
    const exEnd = isoAgo(5400);
    writeLog([`${exStart}|${exEnd}|Exercise`]);
    marker('Start', first, 'Content');
    const again = isoAgo(4800);
    marker('Start', again, 'Content');
    const stop = isoAgo(3600);
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(2);
    expect(readLogLines()).toEqual([
      `${first}|${exStart}|Content`,
      `${exStart}|${exEnd}|Exercise`,
      `${again}|${stop}|Content`
    ]);
  });

  test('a Start inside a logged session is dropped', () => {
    const start = isoAgo(3600);
    const end = isoAgo(600);
    writeLog([`${start}|${end}|Accounting`]);
    marker('Start', isoAgo(3500), 'Accounting');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toHaveLength(1);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('does not end an activity implicitly past max_implicit_session_hours', () => {
    marker('Start', isoAgo(10 * 3600), 'Reading');
    const next = isoAgo(3600);
    marker('Start', next, 'Exercise'); // 9h later

    const result = runReadPlugin(tempRoot, { max_implicit_session_hours: 4 });

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toHaveLength(0);
    expect(remainingMarkers()).toHaveLength(2); // Reading left to age out
  });

  test('a spare Stop does not end a Start left from the evening before', () => {
    const work = [isoAgo(3 * 3600), isoAgo(2 * 3600)];
    writeLog([`${isoAgo(15 * 3600)}|${isoAgo(14 * 3600)}|Exercise`, `${work.join('|')}|Work`]);
    marker('Start', isoAgo(25 * 3600), 'Evening routine');
    marker('Stop', isoAgo(600), '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toHaveLength(2);
    expect(remainingMarkers()).toHaveLength(1); // the Start, left to age out
    expect(result.message).toContain('ignored Stop at');
    expect(result.message).toContain('"Evening routine"');
  });

  test('a leftover Start does not take the Stop of an activity started later', () => {
    writeLog([`${isoAgo(5 * 3600)}|${isoAgo(4 * 3600)}|Exercise`]);
    marker('Start', isoAgo(15 * 3600), 'Evening routine');
    const start = isoAgo(3600);
    const stop = isoAgo(600);
    marker('Start', start, 'Work');
    marker('Stop', stop, '');

    runReadPlugin(tempRoot);

    expect(readLogLines()).toHaveLength(2);
    expect(readLogLines()).toContain(`${start}|${stop}|Work`);
  });

  test('a Stop ends a long session when nothing else was logged since its Start', () => {
    const start = isoAgo(9 * 3600);
    const stop = isoAgo(600);
    writeLog([`${isoAgo(11 * 3600)}|${isoAgo(10 * 3600)}|Packing`]);
    marker('Start', start, 'Travel');
    marker('Stop', stop, '');

    runReadPlugin(tempRoot);

    expect(readLogLines()).toContain(`${start}|${stop}|Travel`);
  });

  test('a Stop that names the activity ends it, however late', () => {
    const start = isoAgo(9 * 3600);
    const stop = isoAgo(600);
    writeLog([`${isoAgo(7200)}|${isoAgo(6600)}|Phone call`]);
    marker('Start', start, 'Travel #topic/travel');
    marker('Stop', stop, 'Travel');

    runReadPlugin(tempRoot);

    expect(readLogLines()).toContain(`${start}|${stop}|Travel #topic/travel`);
  });

  test('a Stop that names the activity ends it after a spare one was ignored', () => {
    const start = isoAgo(9 * 3600);
    const spare = [isoAgo(3600), isoAgo(1800)];
    const stop = isoAgo(600);
    writeLog([`${isoAgo(7200)}|${isoAgo(6600)}|Phone call`]);
    marker('Start', start, 'Travel');
    for (const time of spare) marker('Stop', time, '');
    marker('Stop', stop, 'Travel');

    const result = runReadPlugin(tempRoot);

    expect(readLogLines()).toContain(`${start}|${stop}|Travel`);
    for (const time of spare) expect(result.message).toContain(time);
  });

  test('a Stop soon after a repeat Start ends the activity', () => {
    const start = isoAgo(5 * 3600);
    const stop = isoAgo(600);
    writeLog([`${isoAgo(3000)}|${isoAgo(2400)}|Phone call`]);
    marker('Start', start, 'Writing');
    marker('Start', isoAgo(4500), 'Writing');
    marker('Stop', stop, '');

    runReadPlugin(tempRoot);

    expect(readLogLines()).toContain(`${start}|${stop}|Writing`);
  });

  test('a Stop ends a shorter session even with another logged inside it', () => {
    const start = isoAgo(3 * 3600);
    const stop = isoAgo(600);
    writeLog([`${isoAgo(7200)}|${isoAgo(6600)}|Phone call`]);
    marker('Start', start, 'Cleaning');
    // Its Stop comes in the same run, so nothing has ended it before
    marker('Stop', stop, '');

    runReadPlugin(tempRoot);

    expect(readLogLines()).toContain(`${start}|${stop}|Cleaning`);
  });

  test('max_implicit_session_hours = 0 keeps the old Start/Stop-only pairing', () => {
    marker('Start', isoAgo(3600), 'Making music');
    marker('Start', isoAgo(2400), 'Personal Admin');
    marker('Stop', isoAgo(600), '');

    const result = runReadPlugin(tempRoot, { max_implicit_session_hours: 0 });

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()[0]).toMatch(/\|Personal Admin$/);
    expect(remainingMarkers()).toHaveLength(1);
  });

  test('a switch split across two runs still logs the second activity', () => {
    const accounting = isoAgo(600);
    const email = isoAgo(595); // 5s later, a different activity
    marker('Start', accounting, 'Accounting');
    marker('Start', email, 'Email');
    expect(runReadPlugin(tempRoot).timeTrackingSessions).toBe(1);

    const stop = isoAgo(60);
    marker('Stop', stop, '');
    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([
      `${accounting}|${email}|Accounting`,
      `${email}|${stop}|Email`
    ]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a Start and Stop of another activity inside a logged session are logged', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    const notes = isoAgo(6000);
    const stop = isoAgo(5400);
    marker('Start', notes, 'Notes');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toContain(`${notes}|${stop}|Notes`);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a late copy of a logged session does not lend its Stop to a Start inside it', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(6600), 'Notes'); // late-synced
    marker('Start', isoAgo(7155), 'Meeting'); // second device, 45s late
    marker('Stop', isoAgo(3555), '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`]);
    expect(remainingMarkers()).toHaveLength(1); // Notes waits for its own Stop
  });

  test('a repeat Start inside a logged session does not take the Stop of a later activity', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const emailStart = isoAgo(3300);
    const stop = isoAgo(2400);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(5400), 'Meeting'); // repeat tap, mid-session
    marker('Start', emailStart, 'Email');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${emailStart}|${stop}|Email`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a repeat Start inside a logged session does not take the Stop of a later session of that activity', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const againStart = isoAgo(3000);
    const stop = isoAgo(2400);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(5400), 'Meeting'); // repeat tap, mid-session
    marker('Start', againStart, 'Meeting'); // a new session after the logged one
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${againStart}|${stop}|Meeting`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a repeat Start inside a logged session does not take the Stop of another activity started inside it', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const notesStart = isoAgo(4800);
    const stop = isoAgo(2700);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(5400), 'Meeting'); // repeat tap, mid-session
    marker('Start', notesStart, 'Notes'); // late-synced
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${notesStart}|${stop}|Notes`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a copy Start does not take the Stop of an activity started after the session ended', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const notesStart = isoAgo(3580);
    const stop = isoAgo(3540); // on the session's end shifted by the copy's lateness
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(7140), 'Meeting'); // copy, 60s late
    marker('Start', notesStart, 'Notes');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${notesStart}|${stop}|Notes`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a copy Start does not take a Stop off the session\'s end from an activity started before it', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const notesStart = isoAgo(7180);
    const stop = isoAgo(3680); // within the copy's tolerance, but not on the session's end
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', notesStart, 'Notes'); // late-synced
    marker('Start', isoAgo(7140), 'Meeting'); // copy, 60s late
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${notesStart}|${stop}|Notes`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a repeat Start inside a logged session does not take the shifted-end Stop of an activity started inside it', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const notesStart = isoAgo(4200);
    const stop = isoAgo(1810); // near the session's end shifted by the repeat's lateness
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(5400), 'Meeting'); // repeat tap, mid-session
    marker('Start', notesStart, 'Notes'); // late-synced
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${notesStart}|${stop}|Notes`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a Start more than 2 minutes into a logged session is a repeat tap and takes no Stop', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    const notesStart = isoAgo(6600);
    const stop = isoAgo(3470); // the session's end shifted by the repeat's lateness
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', notesStart, 'Notes'); // late-synced
    marker('Start', isoAgo(7070), 'Meeting'); // 2m10s late: a repeat tap, not a copy
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`, `${notesStart}|${stop}|Notes`]);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('a logged session\'s leftover Stop does not end a Start inside that session', () => {
    const meetingStart = isoAgo(7200);
    const meetingEnd = isoAgo(3600);
    writeLog([`${meetingStart}|${meetingEnd}|Meeting`]);
    marker('Start', isoAgo(6600), 'Notes');
    marker('Stop', meetingEnd, ''); // left behind by an interrupted run

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toEqual([`${meetingStart}|${meetingEnd}|Meeting`]);
    expect(remainingMarkers()).toHaveLength(1);
  });

  test('an unpaired Start inside a logged session of another activity waits for a Stop', () => {
    writeLog([`${isoAgo(7200)}|${isoAgo(3600)}|Meeting`]);
    marker('Start', isoAgo(6000), 'Notes');
    marker('Start', isoAgo(1800), 'Email');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(readLogLines()).toHaveLength(1);
    expect(remainingMarkers()).toHaveLength(2); // Notes kept, not guessed; Email running
  });

  test('a repeat Start stands in when the earlier one is past max_implicit_session_hours', () => {
    marker('Start', isoAgo(5 * 3600 + 600), 'Writing');
    const again = isoAgo(2 * 3600 + 600);
    marker('Start', again, 'Writing');
    const email = isoAgo(600);
    marker('Start', email, 'Email');

    const result = runReadPlugin(tempRoot, { max_implicit_session_hours: 4 });

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()).toEqual([`${again}|${email}|Writing`]);
    expect(remainingMarkers()).toHaveLength(1); // Email awaits its Stop
  });

  test('a repeat Start of a still-running activity stays in the inbox', () => {
    marker('Start', isoAgo(1800), 'Writing');
    marker('Start', isoAgo(1751), 'Writing');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(remainingMarkers()).toHaveLength(2);
  });

  test('a number after # is part of the activity name, not a tag', () => {
    const first = isoAgo(3600);
    const second = isoAgo(2400);
    const stop = isoAgo(600);
    marker('Start', first, 'Bug #12');
    marker('Start', second, 'Bug #13');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(2);
    expect(readLogLines()).toEqual([`${first}|${second}|Bug #12`, `${second}|${stop}|Bug #13`]);
  });

  test('writes the log where markdown-time-tracking reads it by default', () => {
    // markdown-time-tracking syncs this log into the database; its default
    // directory is relative to the project root, whatever the vault path is.
    const manifest = parseToml(fs.readFileSync(
      path.join(repoRoot, 'plugins', 'markdown-time-tracking', 'plugin.toml'), 'utf-8'));
    const readerDir = path.join(tempRoot, manifest.settings.directory.default);
    const notesVault = path.join(tempRoot, 'notes');
    fs.mkdirSync(path.join(notesVault, 'inbox'), { recursive: true });
    const start = '2026-03-10T10:00:00Z';
    const stop = '2026-03-10T10:30:00Z';
    for (const [action, ts] of [['Start', start], ['Stop', stop]]) {
      fs.writeFileSync(path.join(notesVault, 'inbox', `time-tracking-${action}.txt`), `${action}\n${ts}\nReading\n`);
    }

    runReadPlugin(tempRoot, { inbox_directory: 'notes/inbox' }, { env: { VAULT_PATH: notesVault } });

    expect(fs.readFileSync(path.join(readerDir, '2026-03.md'), 'utf-8'))
      .toBe(`${start}|${stop}|Reading\n`);
  });

  test('an invalid configured time zone falls back to UTC instead of failing the run', () => {
    const start = '2026-03-10T10:00:00Z';
    const stop = '2026-03-10T10:30:00Z';
    marker('Start', start, 'Reading');
    marker('Stop', stop, '');

    const result = runReadPlugin(tempRoot, {}, { timezone: 'US/Eastern Standard' });

    expect(result.timeTrackingSessions).toBe(1);
    expect(fs.readFileSync(path.join(logDir(), '2026-03.md'), 'utf-8')).toBe(`${start}|${stop}|Reading\n`);
    expect(remainingMarkers()).toHaveLength(0);
  });

  test('files a session under its month in the configured time zone', () => {
    const start = '2026-11-30T23:30:00-05:00'; // already December in UTC
    const stop = '2026-11-30T23:50:00-05:00';
    marker('Start', start, 'Reading');
    marker('Stop', stop, '');

    runReadPlugin(tempRoot, {}, { env: { TZ: 'UTC' }, timezone: 'America/New_York' });

    expect(fs.readdirSync(logDir())).toEqual(['2026-11.md']);
  });

  test('reads logged sessions from the configured time zone\'s month', () => {
    fs.mkdirSync(logDir(), { recursive: true });
    const exStart = '2026-11-30T23:30:00-05:00';
    fs.writeFileSync(path.join(logDir(), '2026-11.md'), `${exStart}|2026-11-30T23:50:00-05:00|Exercise\n`);
    const cleaning = '2026-11-30T23:00:00-05:00';
    marker('Start', cleaning, 'House Cleaning');

    const result = runReadPlugin(tempRoot, {}, { env: { TZ: 'UTC' }, timezone: 'America/New_York' });

    expect(result.timeTrackingSessions).toBe(1);
    expect(readLogLines()[0]).toBe(`${cleaning}|${exStart}|House Cleaning`);
  });

  test('trashes an orphaned Stop with no matching Start', () => {
    marker('Stop', isoAgo(0), 'Reading');

    const result = runReadPlugin(tempRoot);

    expect(result.timeTrackingSessions).toBe(0);
    expect(remainingMarkers()).toHaveLength(0);
  });
});

describe('inbox-processing task-only files', () => {
  let tempRoot;
  let inboxDir;
  let tasksDir;
  const lines = name => fs.readFileSync(path.join(tasksDir, name), 'utf8').split('\n').filter(l => l.trim());

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-processing-tasks-'));
    inboxDir = path.join(tempRoot, 'vault', 'inbox');
    tasksDir = path.join(tempRoot, 'vault', 'tasks');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(tasksDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('inserts each task at its sorted place when the task files are split', () => {
    fs.writeFileSync(path.join(tasksDir, 'tasks.md'), '- [ ] Alpha\n- [ ] Charlie\n');
    fs.writeFileSync(path.join(tasksDir, 'tasks-1.md'), '- [ ] Mike\n- [ ] Zulu\n');
    fs.writeFileSync(path.join(inboxDir, 'new-tasks.md'), '- [ ] Bravo\n- [ ] November\n- [ ] Alpha\n');

    runReadPlugin(tempRoot, { tasks_file: 'vault/tasks/tasks.md' });

    expect(lines('tasks.md')).toEqual(['- [ ] Alpha', '- [ ] Bravo', '- [ ] Charlie']);
    expect(lines('tasks-1.md')).toEqual(['- [ ] Mike', '- [ ] November', '- [ ] Zulu']);
    expect(fs.existsSync(path.join(inboxDir, 'new-tasks.md'))).toBe(false);
  });

  test('still appends to a single tasks.md', () => {
    fs.writeFileSync(path.join(tasksDir, 'tasks.md'), '- [ ] Zulu\n');
    fs.writeFileSync(path.join(inboxDir, 'new-tasks.md'), '- [ ] Alpha\n');

    runReadPlugin(tempRoot, { tasks_file: 'vault/tasks/tasks.md' });

    expect(lines('tasks.md')).toEqual(['- [ ] Zulu', '- [ ] Alpha']);
  });
});

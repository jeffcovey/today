/**
 * Finding a page's Claude Code session on claude.ai from the session records
 * Claude Code writes, so the AI panel can link to it.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claudeConfigEnvArgs, claudeSessionsDir, findRemoteSessionUrl, pageSessionName, recordProcessRunning
} from '../src/claude-page-session.js';

let dir;
const alive = new Set();
const isAlive = (record) => alive.has(record.pid);

function record(pid, fields) {
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, ...fields }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-'));
  alive.clear();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pageSessionName', () => {
  test('keeps the name the launch has always used', () => {
    expect(pageSessionName('plans/2026_Q4_12_W50_07.md')).toBe('page-plans-2026_Q4_12_W50-be973779');
  });

  test('falls back to doc for a path with nothing readable', () => {
    expect(pageSessionName('/')).toMatch(/^page-doc-[0-9a-f]{8}$/);
  });
});

describe('claudeSessionsDir', () => {
  test('follows CLAUDE_CONFIG_DIR', () => {
    expect(claudeSessionsDir({ CLAUDE_CONFIG_DIR: '/x/claude' })).toBe(path.join('/x/claude', 'sessions'));
  });
});

describe('claudeConfigEnvArgs', () => {
  const resolvedIn = (childEnv, args) => execFileSync('env', [...args, process.execPath, '--input-type=module', '-e',
    `import { claudeSessionsDir } from ${JSON.stringify(new URL('../src/claude-page-session.js', import.meta.url).href)};
     process.stdout.write(claudeSessionsDir());`], { env: childEnv, encoding: 'utf8' });

  test('gives a session started elsewhere the folder this server reads', () => {
    // The tmux server's environment may name another folder, or none.
    const other = { PATH: process.env.PATH, HOME: '/elsewhere', CLAUDE_CONFIG_DIR: '/elsewhere/claude' };
    const set = { CLAUDE_CONFIG_DIR: '/x/claude' };
    expect(resolvedIn(other, claudeConfigEnvArgs(set))).toBe(claudeSessionsDir(set));
    expect(resolvedIn(other, claudeConfigEnvArgs({}))).toBe(claudeSessionsDir({}));
  });

  test('the launch passes them to the page session', () => {
    const source = fs.readFileSync(new URL('../src/web-server.js', import.meta.url), 'utf8');
    const route = source.slice(source.indexOf("app.post('/api/claude-session/launch'"), source.indexOf("app.get('/api/claude-session/remote'"));
    expect(route).toMatch(/const envArgs = claudeConfigEnvArgs\(\)/);
    expect(route).toMatch(/todayCommand = `env \$\{envArgs\} bin\/today/);
  });
});

describe('recordProcessRunning', () => {
  const gone = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
  const notOurs = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
  const ok = () => {};
  const noPs = () => null;

  test('an exited process is not running', () => {
    expect(recordProcessRunning({ pid: 5, procStart: '51' }, { kill: gone, procStart: () => '51', startTime: noPs })).toBe(false);
  });

  test("another user's process with that pid is not running", () => {
    expect(recordProcessRunning({ pid: 5, procStart: '51' }, { kill: notOurs, procStart: () => '51', startTime: noPs })).toBe(false);
  });

  test('a later process given the same pid does not count (with /proc)', () => {
    expect(recordProcessRunning({ pid: 5, procStart: '51' }, { kill: ok, procStart: () => '9000', startTime: noPs })).toBe(false);
    expect(recordProcessRunning({ pid: 5 }, { kill: ok, procStart: () => '51', startTime: noPs })).toBe(false);
    expect(recordProcessRunning({ pid: 5, procStart: '51' }, { kill: ok, procStart: () => '51', startTime: noPs })).toBe(true);
  });

  test('a later process given the same pid does not count (without /proc)', () => {
    const none = () => null;
    const startedAt = Date.parse('2026-12-01T10:00:00Z');
    const at = (iso) => () => Date.parse(iso);
    expect(recordProcessRunning({ pid: 5, startedAt }, { kill: ok, procStart: none, startTime: at('2026-12-01T10:00:00Z') })).toBe(true);
    expect(recordProcessRunning({ pid: 5, startedAt }, { kill: ok, procStart: none, startTime: at('2026-12-01T11:00:00Z') })).toBe(false);
    expect(recordProcessRunning({ pid: 5, startedAt }, { kill: ok, procStart: none, startTime: noPs })).toBe(false);
    expect(recordProcessRunning({ pid: 5 }, { kill: ok, procStart: none, startTime: at('2026-12-01T10:00:00Z') })).toBe(false);
  });

  test('this test process, recorded as Claude records itself, is running', () => {
    expect(recordProcessRunning(liveRecord())).toBe(true);
    expect(recordProcessRunning({ ...liveRecord(), procStart: '1', startedAt: 0 })).toBe(false);
  });
});

// A record for this process with the fields Claude Code writes about itself.
function liveRecord() {
  let procStart;
  try {
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    // No /proc: startedAt decides.
  }
  return { pid: process.pid, procStart, startedAt: Date.now() };
}

describe('findRemoteSessionUrl', () => {
  const tmux = 'page-plans-2026_Q4_12_W50-be973779';

  test('links a live session in that tmux session with Remote Control on', () => {
    record(101, { tmux: `${tmux}:@11.%11`, bridgeSessionId: 'session_014BLmueFXYNo3qV8HD56BQE' });
    alive.add(101);
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive }))
      .toBe('https://claude.ai/code/session_014BLmueFXYNo3qV8HD56BQE');
  });

  test('ignores a record whose process has exited', () => {
    record(102, { tmux: `${tmux}:@1.%1`, bridgeSessionId: 'session_abc' });
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBeNull();
  });

  test('is null without Remote Control', () => {
    record(103, { tmux: `${tmux}:@1.%1` });
    alive.add(103);
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBeNull();
  });

  test('does not match another page whose name starts the same', () => {
    record(104, { tmux: `${tmux}x:@1.%1`, bridgeSessionId: 'session_other' });
    alive.add(104);
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBeNull();
  });

  test('rejects an id that is not a claude.ai session id', () => {
    record(105, { tmux: `${tmux}:@1.%1`, bridgeSessionId: 'session_x/../../evil' });
    alive.add(105);
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBeNull();
  });

  test('prefers the most recently updated of several', () => {
    record(106, { tmux: `${tmux}:@1.%1`, bridgeSessionId: 'session_old', updatedAt: 1 });
    record(107, { tmux: `${tmux}:@2.%2`, bridgeSessionId: 'session_new', updatedAt: 2 });
    alive.add(106).add(107);
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBe('https://claude.ai/code/session_new');
  });

  test('skips files that are not session records', () => {
    fs.writeFileSync(path.join(dir, '108.json'), '{not json');
    fs.writeFileSync(path.join(dir, '108.abc.key'), 'secret');
    expect(findRemoteSessionUrl(tmux, { sessionsDir: dir, isAlive })).toBeNull();
  });

  test('is null when the directory is missing', () => {
    expect(findRemoteSessionUrl(tmux, { sessionsDir: path.join(dir, 'nope'), isAlive })).toBeNull();
  });
});

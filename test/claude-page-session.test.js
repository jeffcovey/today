/**
 * Finding a page's Claude Code session on claude.ai from the session records
 * Claude Code writes, so the AI panel can link to it.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeSessionsDir, findRemoteSessionUrl, pageSessionName } from '../src/claude-page-session.js';

let dir;
const alive = new Set();
const isAlive = (pid) => alive.has(pid);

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

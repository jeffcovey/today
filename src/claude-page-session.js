/**
 * The AI panel's Claude Code sessions: one tmux session per vault page, and
 * the claude.ai link to that session when it has Remote Control on.
 *
 * Claude Code keeps a small JSON record for each running session in
 * <config dir>/sessions/<pid>.json. It names the tmux pane the session runs
 * in ("tmux": "<session>:@<window>.%<pane>") and, while Remote Control is on,
 * the session's id on claude.ai ("bridgeSessionId": "session_…"). Records
 * outlive their process, so a record only counts while its pid is alive.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REMOTE_SESSION_BASE_URL = 'https://claude.ai/code/';

const BRIDGE_ID = /^session_[A-Za-z0-9]+$/;

/**
 * The tmux session name for a page. A readable prefix plus an 8-character
 * hash, so paths that share a prefix or differ only in depth never collide.
 */
export function pageSessionName(urlPath) {
  const hash = crypto.createHash('sha256').update(urlPath).digest('hex').slice(0, 8);
  const baseName = urlPath
    .replace(/^\/+/, '')
    .replace(/\.[^./]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 20);
  return `page-${baseName || 'doc'}-${hash}`;
}

export function claudeSessionsDir(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * The claude.ai URL of the live Claude Code session running in the given
 * tmux session with Remote Control on, or null. When several match, the most
 * recently updated wins.
 */
export function findRemoteSessionUrl(tmuxSession, { sessionsDir = claudeSessionsDir(), isAlive = pidAlive } = {}) {
  let names;
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!record || typeof record.tmux !== 'string' || !record.tmux.startsWith(`${tmuxSession}:`)) continue;
    if (typeof record.bridgeSessionId !== 'string' || !BRIDGE_ID.test(record.bridgeSessionId)) continue;
    if (!Number.isInteger(record.pid) || !isAlive(record.pid)) continue;
    const updated = Number(record.updatedAt) || 0;
    if (!best || updated > best.updated) best = { id: record.bridgeSessionId, updated };
  }
  return best ? REMOTE_SESSION_BASE_URL + best.id : null;
}

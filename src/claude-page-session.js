/**
 * The AI panel's Claude Code sessions: one tmux session per vault page, and
 * the claude.ai link to that session when it has Remote Control on.
 *
 * Claude Code keeps a small JSON record for each running session in
 * <config dir>/sessions/<pid>.json. It names the tmux pane the session runs
 * in ("tmux": "<session>:@<window>.%<pane>") and, while Remote Control is on,
 * the session's id on claude.ai ("bridgeSessionId": "session_…"). Records
 * outlive their process, and after a reboot or a pid wraparound their pid can
 * belong to another process, so a record only counts while its pid is alive
 * and that process started no later than the record says Claude did.
 */

import { execFileSync } from 'node:child_process';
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

/**
 * Words for `env` that give Claude Code, started in a page's tmux session,
 * the config folder this server reads (claudeSessionsDir). A detached tmux
 * session takes its environment from the tmux server, not from this process,
 * so without them the two can look in different folders. With no
 * CLAUDE_CONFIG_DIR here, Claude must use <home>/.claude, so the variable is
 * cleared and HOME set to this server's home.
 */
export function claudeConfigEnvArgs(env = process.env) {
  return env.CLAUDE_CONFIG_DIR
    ? [`CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR}`]
    : ['-u', 'CLAUDE_CONFIG_DIR', `HOME=${os.homedir()}`];
}

// The kernel's start time for a pid (field 22 of /proc/<pid>/stat, in clock
// ticks since boot), which Claude Code records as procStart; null without /proc.
function linuxProcStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) may hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

// When a pid's process started, in ms, from ps; null when ps cannot say.
function psStartTime(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { ...process.env, LC_ALL: 'C' }
    }).trim();
    const ms = Date.parse(out);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote a session record is still running: its pid
 * is alive and ours to signal (EPERM means another user's process, so not
 * Claude Code run by this server), and it is the same process, not a later
 * one given the same pid. With /proc that is an exact match on procStart;
 * elsewhere the process must have started by the record's startedAt. When
 * it cannot tell, it says no, so the panel shows no link rather than a dead one.
 */
export function recordProcessRunning(record, {
  kill = (pid) => process.kill(pid, 0),
  procStart = linuxProcStart,
  startTime = psStartTime
} = {}) {
  const pid = record.pid;
  try {
    kill(pid);
  } catch {
    return false;
  }
  const kernelStart = procStart(pid);
  if (kernelStart !== null) return typeof record.procStart === 'string' && record.procStart === kernelStart;
  const startedAt = Number(record.startedAt);
  const started = startTime(pid);
  // ps reports whole seconds.
  return Number.isFinite(startedAt) && started !== null && started <= startedAt + 1000;
}

/**
 * The claude.ai URL of the live Claude Code session running in the given
 * tmux session with Remote Control on, or null. When several match, the most
 * recently updated wins.
 */
export function findRemoteSessionUrl(tmuxSession, { sessionsDir = claudeSessionsDir(), isAlive = recordProcessRunning } = {}) {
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
    if (!Number.isInteger(record.pid) || !isAlive(record)) continue;
    const updated = Number(record.updatedAt) || 0;
    if (!best || updated > best.updated) best = { id: record.bridgeSessionId, updated };
  }
  return best ? REMOTE_SESSION_BASE_URL + best.id : null;
}

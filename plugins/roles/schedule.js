/**
 * When the roles plugin should start a chief-of-staff run, and whether one is
 * still going. Run times are wall-clock "HH:MM" strings in the user's time
 * zone; a run "slot" is identified as "YYYY-MM-DD HH:MM", which sorts in time
 * order as a plain string.
 */

import fs from 'fs';

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function toMinutes(time) {
  const [, hours, minutes] = time.match(TIME_RE);
  return Number(hours) * 60 + Number(minutes);
}

/** Valid run times, deduplicated and sorted; invalid entries are dropped. */
export function normalizeRunTimes(runTimes) {
  const valid = (Array.isArray(runTimes) ? runTimes : [])
    .map(t => String(t).trim())
    .filter(t => TIME_RE.test(t));
  return [...new Set(valid)].sort((a, b) => toMinutes(a) - toMinutes(b));
}

/** The local date (YYYY-MM-DD) and minutes past midnight of `date` in `timeZone`. */
export function localParts(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date).map(p => [p.type, p.value])
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute)
  };
}

/**
 * The most recent run slot at or before `now`: today's latest passed run
 * time, or yesterday's last one if none has passed yet today. Null when there
 * are no valid run times.
 */
export function latestRunSlot(now, runTimes, timeZone) {
  const times = normalizeRunTimes(runTimes);
  if (times.length === 0) {
    return null;
  }
  const { date, minutes } = localParts(now, timeZone);
  const passed = times.filter(t => toMinutes(t) <= minutes);
  if (passed.length > 0) {
    return `${date} ${passed[passed.length - 1]}`;
  }
  const yesterday = localParts(new Date(now.getTime() - 24 * 60 * 60 * 1000), timeZone).date;
  return `${yesterday} ${times[times.length - 1]}`;
}

/**
 * Used only where a run cannot be identified by its process start time (no
 * /proc, a state file from before start times were saved, or a start time that
 * could not be read while the run was alive): a run older than this no longer
 * holds up the next one, since its PID may have been reused.
 */
export const MAX_RUN_MS = 60 * 60 * 1000;

/** The fields of /proc/<pid>/stat from the state on, or null without /proc (macOS). */
function procStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // "pid (comm) state ..."; comm may itself contain spaces or parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return null;
  }
}

/**
 * Whether a PID is a zombie: exited, but not reaped by its parent. A detached
 * run stays one when the container's PID 1 does not reap orphans.
 */
function isZombie(pid) {
  return procStat(pid)?.[0] === 'Z';
}

/**
 * When this process started, as a string that a later process with the same
 * PID will not share, or null where it cannot be read.
 */
export function processStart(pid) {
  const ticks = procStat(pid)?.[19]; // field 22, starttime: ticks since boot
  if (!ticks) {
    return null;
  }
  try {
    return `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } catch {
    return null;
  }
}

/** Whether a process with this PID is still running. A zombie is not. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    return error.code === 'EPERM' && !isZombie(pid);
  }
}

/** Whether the saved run started too long ago to still be going. */
function isExpired(state, now) {
  // An unreadable startedAt gives NaN, which never counts as expired.
  return now.getTime() - Date.parse(state.startedAt) > MAX_RUN_MS;
}

/** Whether the saved run is still going, however long it has taken. */
function isGoing(state, { isAlive, startOf, now }) {
  if (!state.pid || !isAlive(state.pid)) {
    return false;
  }
  if (state.pidStart) {
    const start = startOf(state.pid);
    if (start !== null) {
      return start === state.pidStart;
    }
    // The start time was readable when the run began. Unreadable now, either
    // the process ended after the liveness check or the read failed (say, too
    // many open files); only a second liveness check tells which.
    if (!isAlive(state.pid)) {
      return false;
    }
  }
  return !isExpired(state, now);
}

/**
 * Decide what this sync should do, given the latest run slot and the saved
 * state ({ lastSlot, pid, pidStart, startedAt }, or null before the first sync).
 * Returns { action, reason } where action is one of:
 *   'initialize' - first sync: remember the slot, wait for the next run time
 *   'wait'       - nothing due
 *   'skip'       - due, but the previous run is still going
 *   'start'      - start a run now
 */
export function decide(slot, state, { isAlive = isProcessAlive, startOf = processStart, now = new Date() } = {}) {
  if (!slot) {
    return { action: 'wait', reason: 'no valid run_times configured' };
  }
  if (!state || !state.lastSlot) {
    return { action: 'initialize', reason: 'first sync: waiting for the next run time' };
  }
  if (state.lastSlot >= slot) {
    return { action: 'wait', reason: `not due (last run slot ${state.lastSlot})` };
  }
  if (isGoing(state, { isAlive, startOf, now })) {
    return { action: 'skip', reason: `the run started ${state.startedAt} is still going; skipped ${slot}` };
  }
  return { action: 'start', reason: `run due for ${slot}` };
}

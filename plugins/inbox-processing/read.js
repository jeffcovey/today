#!/usr/bin/env node

/**
 * Inbox Processing Plugin
 *
 * Processes files in the inbox directory and routes them:
 * - Progress notes → diary file
 * - Concern notes → diary file
 * - Task-only files → tasks.md
 * - Unrecognized files → left in inbox for user review
 *
 * Processed files are moved to .trash and cleaned up after retention period.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { format } from 'date-fns';
import { TZDate } from '@date-fns/tz';
import { writeFileAtomic, writeFileAtomicCAS } from '../../src/fs-atomic.js';
import { hasNumberedSiblings, planSortedInsert } from '../../src/task-files.js';
import { getConfiguredTimezone } from '../../src/date-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = process.env.PROJECT_ROOT || path.resolve(__dirname, '../..');

const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const inboxDirectory = config.inbox_directory || `${process.env.VAULT_PATH}/inbox`;
const diaryDirectory = config.diary_directory || `${process.env.VAULT_PATH}/diary`;
const tasksFile = config.tasks_file || `${process.env.VAULT_PATH}/tasks/tasks.md`;
const trashRetentionDays = parseInt(config.trash_retention_days || '7', 10);
// Multi-device sync sometimes fires the same Start/Stop within a few seconds;
// collapse those, and age out Starts that never got a Stop. Both are tunable
// (use ?? so an explicit 0 is honored — 0 disables the respective behavior).
const dedupWindowSeconds = Number(config.dedup_window_seconds ?? 30);
const maxUnpairedStartAgeHours = Number(config.max_unpaired_start_age_hours ?? 48);
// Starting a new activity ends the one before it, as long as that makes a
// session no longer than this. 0 turns implicit endings off.
const maxImplicitSessionHours = Number(config.max_implicit_session_hours ?? 4);
// A second device's copy of a Start syncs within a minute or so of the
// original. A Start of a logged activity later than this into its session is
// a repeat tap, not a copy, and never takes a Stop.
const maxCopyLatenessMs = 2 * 60 * 1000;

// Resolve paths relative to project root
const inboxDir = path.join(PROJECT_ROOT, inboxDirectory);
const diaryDir = path.join(PROJECT_ROOT, diaryDirectory);
const tasksPath = path.join(PROJECT_ROOT, tasksFile);
const trashDir = path.join(inboxDir, '.trash');
// The time-tracking log, one file per month of the configured time zone. It
// stays where the markdown-time-tracking plugin reads it by default (its
// `directory` setting, relative to the project root), so the sessions logged
// here reach the database; move both together or neither.
const timeLogDir = path.join(PROJECT_ROOT, 'vault', 'logs', 'time-tracking');
const timezone = validTimezone(getConfiguredTimezone());

/**
 * The configured time zone, or UTC (with a warning) if it isn't one, so a
 * typo in the config doesn't stop the whole inbox from being processed.
 */
function validTimezone(tz) {
  try {
    if (!isNaN(new TZDate(Date.now(), tz).getTime())) return tz;
  } catch {
    // Fall through to UTC.
  }
  console.error(`Warning: Invalid timezone "${tz}", falling back to UTC`);
  return 'UTC';
}

/**
 * The monthly time-tracking log that holds a session starting at `date`.
 */
function timeLogFileFor(date) {
  return path.join(timeLogDir, `${format(new TZDate(date, timezone), 'yyyy-MM')}.md`);
}

/**
 * Get today's date in YYYY-MM-DD format
 */
function getTodayDate() {
  return format(new Date(), 'yyyy-MM-dd');
}

/**
 * Safely read a file with retry logic for locked files
 */
function safeReadFile(filePath, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch (error) {
      if (error.code === 'EDEADLK' || error.message.includes('Resource deadlock')) {
        if (attempt < maxRetries) {
          // Wait a bit before retrying
          const delay = attempt * 1000; // 1s, 2s, 3s
          const start = Date.now();
          while (Date.now() - start < delay) {
            // Simple busy wait
          }
          continue;
        } else {
          return null; // Skip locked files
        }
      }
      throw error; // Re-throw other errors
    }
  }
  return null;
}

/**
 * Move file to dated trash folder
 */
function moveToTrash(filePath) {
  const todayStr = getTodayDate();
  const todayTrashDir = path.join(trashDir, todayStr);
  fs.mkdirSync(todayTrashDir, { recursive: true });

  const basename = path.basename(filePath);
  const trashPath = path.join(todayTrashDir, basename);

  fs.renameSync(filePath, trashPath);
}

/**
 * Clean up old trash folders beyond retention period
 */
function cleanupTrash() {
  if (!fs.existsSync(trashDir)) {
    return { deleted: 0 };
  }

  const now = new Date();
  const cutoffMs = trashRetentionDays * 24 * 60 * 60 * 1000;
  let deleted = 0;

  const entries = fs.readdirSync(trashDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    // Parse date from folder name (YYYY-MM-DD)
    const folderDate = new Date(entry.name);
    if (isNaN(folderDate.getTime())) continue;

    const ageMs = now.getTime() - folderDate.getTime();
    if (ageMs > cutoffMs) {
      const folderPath = path.join(trashDir, entry.name);
      // Delete folder and contents
      fs.rmSync(folderPath, { recursive: true, force: true });
      deleted++;
    }
  }

  return { deleted };
}

/**
 * Parse date from note content (e.g., "December 17, 2025 14:30" or "December 17, 2025")
 */
function parseDateFromContent(content) {
  // Try with time first
  let dateMatch = content.match(/^([A-Za-z]+ \d+, \d+)(?: (\d+:\d+))?/m);
  if (!dateMatch) return null;

  const dateStr = dateMatch[1];
  const timeStr = dateMatch[2] || null;
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return null;

  return {
    date,
    dateStr,
    timestamp: timeStr,
    formatted: format(date, 'yyyy-MM-dd')
  };
}

/**
 * Get or create diary file for a specific date
 */
function getDiaryFile(dateStr) {
  const filePath = path.join(diaryDir, `${dateStr}.md`);

  if (!fs.existsSync(diaryDir)) {
    fs.mkdirSync(diaryDir, { recursive: true });
  }

  if (!fs.existsSync(filePath)) {
    // Create new diary file with front matter
    const content = `---
date: ${dateStr}
---

`;
    writeFileAtomic(filePath, content);
  }

  return filePath;
}

/**
 * Apply a modification to a section in a diary file.
 * CAS-protected against concurrent writes from other instances (e.g., local +
 * remote deployments) — returns {written, conflict} so callers can react.
 */
function modifyDiarySection(filePath, sectionName, modifyFn) {
  const originalContent = fs.readFileSync(filePath, 'utf-8');
  let fileContent = originalContent;

  const sectionHeader = `## ${sectionName}`;

  // Add section if it doesn't exist
  if (!fileContent.includes(sectionHeader)) {
    fileContent = fileContent.trimEnd() + `\n\n${sectionHeader}\n`;
  }

  // Find the section boundaries
  const insertPoint = fileContent.indexOf(sectionHeader) + sectionHeader.length;
  const beforeSection = fileContent.slice(0, insertPoint);
  const afterSection = fileContent.slice(insertPoint);

  // Find the end of the section (next ## or end of file)
  const nextSectionMatch = afterSection.match(/\n## /);
  const sectionEnd = nextSectionMatch ? nextSectionMatch.index : afterSection.length;

  const sectionContent = afterSection.slice(0, sectionEnd);
  const restContent = afterSection.slice(sectionEnd);

  // Apply the modification
  const newSectionContent = modifyFn(sectionContent);
  fileContent = beforeSection + newSectionContent + restContent;

  const { conflict } = writeFileAtomicCAS(filePath, fileContent, originalContent);
  return { written: !conflict, conflict };
}

/**
 * Add entry to diary file under a specific section
 */
function addToDiary(dateStr, sectionName, timestamp, content) {
  const filePath = getDiaryFile(dateStr);
  const newEntry = `\n\n### ${timestamp}\n${content}`;

  const result = modifyDiarySection(filePath, sectionName, (sectionContent) => {
    return sectionContent.trimEnd() + newEntry + '\n';
  });

  return { filePath, ...result };
}

/**
 * Add bullet items to diary file under a specific section (no timestamps)
 */
function addBulletsToDiary(dateStr, sectionName, bullets) {
  const filePath = getDiaryFile(dateStr);
  const bulletText = bullets.map(b => `- ${b}`).join('\n');

  const result = modifyDiarySection(filePath, sectionName, (sectionContent) => {
    return sectionContent.trimEnd() + '\n' + bulletText + '\n';
  });

  return { filePath, ...result };
}

/**
 * Process a gratitude note - add bullets to diary file
 */
function processGratitudeNote(filePath, content, basename) {
  const parsed = parseDateFromContent(content);

  if (!parsed) {
    return { action: 'skipped', reason: 'missing date', file: basename };
  }

  // Extract gratitude items - look for content after "I'm grateful for..."
  const lines = content.split('\n');
  const bullets = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // Skip header, date line, and "I'm grateful for..." prompt
    if (trimmed.startsWith('#') ||
        trimmed.match(/^[A-Za-z]+ \d+, \d+/) ||
        trimmed.toLowerCase().includes("i'm grateful for") ||
        !trimmed) {
      continue;
    }
    bullets.push(trimmed);
  }

  if (bullets.length === 0) {
    return { action: 'skipped', reason: 'no gratitude items found', file: basename };
  }

  // Add to diary under "I'm grateful for..." section
  const { filePath: diaryFile, conflict } = addBulletsToDiary(parsed.formatted, "I'm grateful for...", bullets);

  if (conflict) {
    return {
      action: 'deferred',
      type: 'gratitude',
      reason: 'concurrent update to diary file',
      destination: path.basename(diaryFile),
      file: basename
    };
  }

  // Move to trash
  moveToTrash(filePath);

  return {
    action: 'processed',
    type: 'gratitude',
    items: bullets.length,
    destination: path.basename(diaryFile),
    file: basename
  };
}

/**
 * Process a progress note - add to diary file
 */
function processProgressNote(filePath, content, basename) {
  const parsed = parseDateFromContent(content);

  if (!parsed) {
    return { action: 'skipped', reason: 'missing date', file: basename };
  }

  // Extract content (skip title line and date line)
  const lines = content.split('\n');
  const cleanedLines = lines.slice(1).filter(line => {
    // Skip the date line and empty lines at the start
    return !line.match(/^[A-Za-z]+ \d+, \d+ \d+:\d+/) && line.trim();
  });
  const cleanedContent = cleanedLines.join('\n').trim();

  // Add to diary
  const { filePath: diaryFile, conflict } = addToDiary(parsed.formatted, 'Progress', parsed.timestamp, cleanedContent);

  if (conflict) {
    return {
      action: 'deferred',
      type: 'progress',
      reason: 'concurrent update to diary file',
      destination: path.basename(diaryFile),
      file: basename
    };
  }

  // Move to trash
  moveToTrash(filePath);

  return {
    action: 'processed',
    type: 'progress',
    destination: path.basename(diaryFile),
    file: basename
  };
}

/**
 * Process a concern note - add to diary file
 */
function processConcernNote(filePath, content, basename) {
  const parsed = parseDateFromContent(content);

  if (!parsed) {
    return { action: 'skipped', reason: 'missing date', file: basename };
  }

  // Extract content (skip title line and date line)
  const lines = content.split('\n');
  const cleanedLines = lines.slice(1).filter(line => {
    // Skip the date line and empty lines at the start
    return !line.match(/^[A-Za-z]+ \d+, \d+ \d+:\d+/) && line.trim();
  });
  const cleanedContent = cleanedLines.join('\n').trim();

  // Add to diary
  const { filePath: diaryFile, conflict } = addToDiary(parsed.formatted, 'Concern', parsed.timestamp, cleanedContent);

  if (conflict) {
    return {
      action: 'deferred',
      type: 'concern',
      reason: 'concurrent update to diary file',
      destination: path.basename(diaryFile),
      file: basename
    };
  }

  // Move to trash
  moveToTrash(filePath);

  return {
    action: 'processed',
    type: 'concern',
    destination: path.basename(diaryFile),
    file: basename
  };
}

/**
 * Process a task-only file - insert into the task files (sorted) or append to tasks.md
 */
function processTaskOnlyFile(filePath, content, basename) {
  // Ensure tasks directory exists
  const tasksDir = path.dirname(tasksPath);
  if (!fs.existsSync(tasksDir)) {
    fs.mkdirSync(tasksDir, { recursive: true });
  }

  if (fs.existsSync(tasksPath) && hasNumberedSiblings(tasksPath)) {
    // Alphabetized task files: each task goes to its sorted place. Lines
    // already present are skipped, so a retry after a conflict can't duplicate.
    const plan = planSortedInsert(tasksPath, content.split('\n'), { skipExisting: true });
    for (const file of plan) {
      const { conflict } = writeFileAtomicCAS(file.path, file.lines.join('\n') + '\n', file.original ?? '');
      if (conflict) {
        return {
          action: 'deferred',
          type: 'tasks',
          reason: 'concurrent update to tasks file',
          file: basename
        };
      }
    }
  } else if (fs.existsSync(tasksPath)) {
    const existing = fs.readFileSync(tasksPath, 'utf-8');
    if (existing.includes('# Archive')) {
      const parts = existing.split('# Archive');
      const newContent = `${parts[0].trimEnd()}\n\n${content}\n\n# Archive${parts[1] || ''}`;
      const { conflict } = writeFileAtomicCAS(tasksPath, newContent, existing);
      if (conflict) {
        // Bail out without moving the source file to trash so the next sync retries.
        return {
          action: 'deferred',
          type: 'tasks',
          reason: 'concurrent update to tasks file',
          file: basename
        };
      }
    } else {
      // Short append (<PIPE_BUF on POSIX) is atomic at the syscall level, so
      // concurrent appends can't tear bytes; leave as appendFileSync.
      fs.appendFileSync(tasksPath, `\n${content}\n`);
    }
  } else {
    writeFileAtomic(tasksPath, content);
  }

  const taskCount = (content.match(/^-\s*\[[x ]\]/gm) || []).length;

  // Move to trash
  moveToTrash(filePath);

  return {
    action: 'processed',
    type: 'tasks',
    taskCount,
    file: basename
  };
}


/**
 * Add sessions to time tracking log and sort
 */
function addSessionsToTimeLog(sessions) {
  for (const session of sessions) {
    const logFile = timeLogFileFor(new Date(session.startTime));

    // Ensure directory exists
    const logDir = path.dirname(logFile);
    fs.mkdirSync(logDir, { recursive: true });

    // Format new entry
    const entry = `${session.startTime}|${session.endTime}|${session.description}`;

    // Read existing content or create new
    const fileExists = fs.existsSync(logFile);
    let content = '';
    if (fileExists) {
      content = fs.readFileSync(logFile, 'utf-8');
    }

    const entries = content ? content.trim().split('\n').filter(line => line.trim()) : [];

    // Check if this session already exists (same start and end times within 1 minute)
    const sessionExists = entries.some(existingEntry => {
      const [existingStart, existingEnd] = existingEntry.split('|');
      const startDiff = Math.abs(new Date(session.startTime) - new Date(existingStart));
      const endDiff = Math.abs(new Date(session.endTime) - new Date(existingEnd));
      return startDiff < 60000 && endDiff < 60000; // Within 1 minute
    });

    if (!sessionExists) {
      // Add new entry
      entries.push(entry);

      // Sort entries by start time
      entries.sort((a, b) => {
        const timeA = a.split('|')[0];
        const timeB = b.split('|')[0];
        return new Date(timeA) - new Date(timeB);
      });

      // Write sorted content back. CAS so a concurrent writer doesn't lose
      // either side's session. On conflict we drop this session; the next
      // sync will pick it back up.
      const newContent = entries.join('\n') + '\n';
      if (!fileExists) {
        writeFileAtomic(logFile, newContent);
      } else {
        const { conflict } = writeFileAtomicCAS(logFile, newContent, content);
        if (conflict) {
          return { conflict: true };
        }
      }
    }
  }
  return { conflict: false };
}

/**
 * Compare activity names, ignoring #tags (added to the log after the fact)
 * and surrounding whitespace. A tag starts with a letter, so "Bug #12" and
 * "Bug #13" stay different activities.
 */
function sameActivity(a, b) {
  const normalize = text => (text || '').replace(/#[A-Za-z][\w/-]*/g, '').replace(/\s+/g, ' ').trim();
  return normalize(a) === normalize(b);
}

/**
 * Read logged sessions from the monthly logs covering the given times (and
 * the current month), sorted by start. The months a day either side are read
 * too, so a session filed under a neighbouring month is still seen.
 */
function readLoggedSessions(times) {
  const dayMs = 24 * 60 * 60 * 1000;
  const logFiles = new Set();
  for (const time of [...times, new Date()]) {
    for (const offset of [-dayMs, 0, dayMs]) {
      logFiles.add(timeLogFileFor(new Date(time.getTime() + offset)));
    }
  }

  const sessions = [];
  for (const logFile of logFiles) {
    if (!fs.existsSync(logFile)) continue;
    for (const line of fs.readFileSync(logFile, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      const [startTimestamp, endTimestamp, description] = line.split('|');
      const start = new Date(startTimestamp);
      const end = new Date(endTimestamp);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;
      sessions.push({ start, end, startTimestamp, description: description || '' });
    }
  }
  return sessions.sort((x, y) => x.start - y.start);
}

/**
 * Process time tracking markers - collect, collapse duplicates, create sessions
 */
function processTimeTrackingMarkers(files) {
  const markers = [];

  // Collect all time tracking markers
  for (const filename of files) {
    if (filename.startsWith('time-tracking-')) {
      const filePath = path.join(inboxDir, filename);

      const content = safeReadFile(filePath);

      if (!content) {
        continue; // Skip locked files
      }

      try {
        const lines = content.trim().split('\n');

        const action = lines[0];
        const timestamp = lines[1];
        const description = lines[2] || '';

        const parsedTime = new Date(timestamp);
        if (isNaN(parsedTime.getTime())) {
          continue; // Skip invalid timestamps
        }

        markers.push({
          filePath,
          action,
          timestamp,
          description,
          parsedTime
        });
      } catch (error) {
        continue; // Skip problematic files
      }
    }
  }

  if (markers.length === 0) {
    return { processed: 0, sessions: 0 };
  }

  // Sort by timestamp
  markers.sort((a, b) => a.parsedTime - b.parsedTime);

  // Collapse near-duplicate markers. The Apple-Shortcuts workflow sometimes
  // fires the same Start/Stop from multiple devices within a few seconds. Group
  // by action AND description (so distinct activities are never merged), keep
  // one representative (earliest Start / latest Stop), and remember the dropped
  // copies so they get trashed instead of orphaning in the inbox.
  const collapsedMarkers = [];
  const duplicateMarkerFiles = [];

  for (const marker of markers) {
    const existing = collapsedMarkers.find(m =>
      m.action === marker.action &&
      m.description === marker.description &&
      Math.abs(m.parsedTime - marker.parsedTime) / 1000 <= dedupWindowSeconds
    );

    if (!existing) {
      collapsedMarkers.push({ ...marker });
      continue;
    }

    // Duplicate of an already-seen marker. Keep the better timestamp/file
    // (earliest for Start, latest for Stop) and trash the other copy.
    const preferNew =
      (marker.action === 'Start' && marker.parsedTime < existing.parsedTime) ||
      (marker.action === 'Stop' && marker.parsedTime > existing.parsedTime);

    if (preferNew) {
      duplicateMarkerFiles.push(existing.filePath);
      existing.filePath = marker.filePath;
      existing.timestamp = marker.timestamp;
      existing.parsedTime = marker.parsedTime;
    } else {
      duplicateMarkerFiles.push(marker.filePath);
    }
  }

  // Sort collapsed markers by timestamp
  collapsedMarkers.sort((a, b) => a.parsedTime - b.parsedTime);

  const usedMarkers = new Set(); // Markers to trash at the end of this run

  // Collapsed-away duplicate copies are redundant; trash them with the rest.
  for (const filePath of duplicateMarkerFiles) {
    usedMarkers.add(filePath);
  }

  // Sessions already in the log: earlier runs paired them, and their marker
  // files are gone. They bound how long an unpaired Start can have run.
  const loggedSessions = readLoggedSessions(collapsedMarkers.map(m => m.parsedTime));

  // A Start that repeats a logged session's start (a late copy from another
  // device), or falls inside one, of the same activity can't be a new
  // activity: drop it. A Start of a different activity is kept.
  const droppedCopies = [];
  for (const marker of collapsedMarkers) {
    if (marker.action !== 'Start') continue;
    const session = loggedSessions.find(session =>
      sameActivity(marker.description, session.description) && (
        Math.abs(marker.parsedTime - session.start) / 1000 <= dedupWindowSeconds ||
        (marker.parsedTime >= session.start && marker.parsedTime < session.end)
      )
    );
    if (!session) continue;
    usedMarkers.add(marker.filePath);
    droppedCopies.push({ marker, session });
  }

  // The copy's own Stop, as late as its Start (give or take the dedup
  // window), goes with it, so it can't end another activity. Only a Start
  // within maxCopyLatenessMs of the session's start is a copy; a later one
  // is a repeat tap, which has no Stop of its own and takes none. Any other
  // unused Start since the session began, before or after the copy, may own
  // a Stop instead:
  // - one that began after the session ended is a new activity, and the
  //   Stops after it are left for the pairing below;
  // - one inside the session lets the copy take a Stop only if it repeats
  //   the session's end: within the dedup window of that end, or of that end
  //   shifted by as much as the copy's Start was late.
  for (const { marker, session } of droppedCopies) {
    const lateMs = marker.parsedTime - session.start;
    if (Math.abs(lateMs) > maxCopyLatenessMs) continue;
    const windowMs = dedupWindowSeconds * 1000;
    const toleranceMs = Math.abs(lateMs) + windowMs;
    const otherStartsBefore = stop => collapsedMarkers.filter(other =>
      other !== marker && other.action === 'Start' && !usedMarkers.has(other.filePath) &&
      other.parsedTime >= session.start && other.parsedTime < stop.parsedTime);
    const repeatsEnd = stop =>
      Math.abs(stop.parsedTime - session.end) <= windowMs ||
      Math.abs(stop.parsedTime - (session.end.getTime() + lateMs)) <= windowMs;
    const ownStop = stop => {
      const others = otherStartsBefore(stop);
      if (others.length === 0) return true;
      return others.every(other => other.parsedTime < session.end) && repeatsEnd(stop);
    };
    const copyStop = collapsedMarkers
      .filter(stop => stop.action === 'Stop' && !usedMarkers.has(stop.filePath) &&
        stop.parsedTime > marker.parsedTime &&
        Math.abs(stop.parsedTime - session.end) <= toleranceMs &&
        ownStop(stop))
      .sort((x, y) => Math.abs(x.parsedTime - session.end) - Math.abs(y.parsedTime - session.end))[0];
    if (copyStop) usedMarkers.add(copyStop.filePath);
  }

  // Pair markers chronologically, one timer at a time. A Stop ends the open
  // Start. A Start for a different activity also ends it: switching timers in
  // the Shortcut sends no Stop for the one being left, so without this the
  // earlier Start never pairs and its time is lost.
  const sessions = [];
  const ignoredStops = [];
  let open = null;

  // Repeat Starts of the open activity (see isRepeatStart), kept until the
  // open Start is settled: if it is too long ago for an implicit ending, the
  // earliest repeat that fits stands in for it.
  let repeats = [];

  // End the open Start at `until` (a marker time, or Infinity when no later
  // marker exists), or earlier if a logged session began first.
  function closeOpen(until, untilTimestamp) {
    const nextLogged = loggedSessions.find(session => session.start > open.parsedTime);
    let end = until;
    let endTimestamp = untilTimestamp;
    if (nextLogged && nextLogged.start < until) {
      end = nextLogged.start;
      endTimestamp = nextLogged.startTimestamp;
    }
    if (end === Infinity) return; // Still running: wait for a Stop or a switch.

    // A Start inside a logged session of another activity is ambiguous (a
    // late sync, or an overlap): only an explicit Stop ends it.
    const insideLogged = loggedSessions.some(session =>
      open.parsedTime >= session.start && open.parsedTime < session.end);

    const candidates = [open, ...repeats];
    const start = maxImplicitSessionHours > 0 && !insideLogged && candidates.find(candidate =>
      end - candidate.parsedTime <= maxImplicitSessionHours * 60 * 60 * 1000);
    if (start) {
      sessions.push({
        startTime: start.timestamp,
        endTime: endTimestamp,
        description: start.description
      });
      // The Starts before it are the same activity, now ended by this
      // session; the ones after it repeat it.
      for (const candidate of candidates) usedMarkers.add(candidate.filePath);
    }
    // Too long to trust (or implicit endings are off): leave the Starts for
    // the unpaired-Start aging below.
    open = null;
    repeats = [];
  }

  // A later Start of the open activity only repeats it if nothing else ran
  // in between and the open one could still be running.
  function isRepeatStart(earlier, later) {
    return maxImplicitSessionHours > 0 &&
      sameActivity(earlier.description, later.description) &&
      later.parsedTime - earlier.parsedTime <= maxImplicitSessionHours * 60 * 60 * 1000 &&
      !loggedSessions.some(session =>
        session.start > earlier.parsedTime && session.start < later.parsedTime);
  }

  for (const marker of collapsedMarkers) {
    if (usedMarkers.has(marker.filePath)) continue;

    if (marker.action === 'Start') {
      if (open && isRepeatStart(open, marker)) {
        // The same activity started again (often a second device, past the
        // dedup window): the earlier Start stands, if it can be paired.
        repeats.push(marker);
        continue;
      }
      if (open) closeOpen(marker.parsedTime, marker.timestamp);
      open = marker;
    } else if (marker.action === 'Stop' && open) {
      // A Stop at the end of a logged session that the open Start falls
      // inside is that session's own Stop, left by an earlier run: it is
      // already logged and doesn't end the open Start.
      const loggedStop = loggedSessions.some(session =>
        open.parsedTime >= session.start && open.parsedTime < session.end &&
        Math.abs(marker.parsedTime - session.end) / 1000 <= dedupWindowSeconds);
      if (loggedStop) {
        usedMarkers.add(marker.filePath);
        continue;
      }
      // Nor does a Stop long after the open Start end it, once other sessions
      // have been logged since. The Start was never stopped (say, the last one
      // of an evening), and the Stop is a spare: a second tap or copy, whose
      // own session is already logged. A Stop that names the open activity
      // (the Shortcut's don't) is its own.
      const lastStart = repeats.at(-1) ?? open;
      const isSpareStop = maxImplicitSessionHours > 0 &&
        !(marker.description && sameActivity(marker.description, open.description)) &&
        marker.parsedTime - lastStart.parsedTime > maxImplicitSessionHours * 60 * 60 * 1000 &&
        loggedSessions.some(session =>
          session.start > open.parsedTime && session.start < marker.parsedTime);
      if (isSpareStop) {
        ignoredStops.push(`${marker.timestamp} (too long after "${open.description}" started at ${open.timestamp})`);
        closeOpen(marker.parsedTime, marker.timestamp);
        continue;
      }
      sessions.push({
        startTime: open.timestamp,
        endTime: marker.timestamp,
        description: open.description
      });
      usedMarkers.add(open.filePath);
      for (const repeat of repeats) usedMarkers.add(repeat.filePath);
      usedMarkers.add(marker.filePath);
      open = null;
      repeats = [];
    }
  }
  // The last Start may already be bounded by a session logged in an earlier run.
  if (open) closeOpen(Infinity, null);

  // Add sessions to time tracking log
  if (sessions.length > 0) {
    const { conflict } = addSessionsToTimeLog(sessions);
    if (conflict) {
      return { processed: 0, sessions: 0, conflict: true };
    }
  }

  // Mark orphaned Stop markers for cleanup (Stop markers that couldn't be paired)
  for (const marker of collapsedMarkers) {
    if (marker.action === 'Stop' && !usedMarkers.has(marker.filePath)) {
      // This Stop marker couldn't be paired with a Start marker
      // It's likely from a session that was already processed in a previous run
      usedMarkers.add(marker.filePath); // Track as processed for deletion
    }
  }

  // Age out unpaired Start markers that are too old to ever pair. A Start that
  // has sat in the inbox past the cutoff is unrecoverable — the activity is long
  // over and no Stop is coming — so stop preserving it forever.
  if (maxUnpairedStartAgeHours > 0) {
    const maxAgeMs = maxUnpairedStartAgeHours * 60 * 60 * 1000;
    const nowMs = Date.now();
    for (const marker of collapsedMarkers) {
      if (marker.action === 'Start' && !usedMarkers.has(marker.filePath) &&
          nowMs - marker.parsedTime.getTime() > maxAgeMs) {
        usedMarkers.add(marker.filePath);
      }
    }
  }

  // Trash markers used in complete sessions, collapsed duplicates, orphaned
  // Stops, and aged-out unpaired Starts. Recent unpaired Starts stay in the
  // inbox to await a future Stop.
  for (const marker of markers) {
    if (usedMarkers.has(marker.filePath)) {
      moveToTrash(marker.filePath);
    }
  }

  return {
    processed: usedMarkers.size, // Only count markers that were used in complete sessions
    sessions: sessions.length,
    ignoredStops
  };
}

/**
 * Route a single inbox file based on content
 */
function processInboxFile(filePath) {
  const content = safeReadFile(filePath);

  if (!content) {
    // File is locked, skip it
    return { action: 'skipped', reason: 'file locked', file: path.basename(filePath) };
  }

  const lines = content.split('\n');
  const firstLine = lines[0] || '';
  const title = firstLine.replace(/^#\s*/, '').replace(/^-\s*\[\s*\]\s*/, '');
  const basename = path.basename(filePath);

  // Progress notes
  if (title === 'Progress') {
    return processProgressNote(filePath, content, basename);
  }

  // Concern notes
  if (title === 'Concerns' || basename.includes('concerns')) {
    return processConcernNote(filePath, content, basename);
  }

  // Gratitude notes
  if (title === 'Gratitude' || basename.includes('gratitude')) {
    return processGratitudeNote(filePath, content, basename);
  }

  // Task files (only checkboxes)
  if (/^-\s*\[[x ]\]/m.test(content)) {
    const taskOnly = lines.every(line =>
      !line.trim() || /^-\s*\[[x ]\]/.test(line)
    );

    if (taskOnly) {
      return processTaskOnlyFile(filePath, content, basename);
    }
  }

  // Unrecognized: leave in inbox for user review
  return { action: 'unrecognized', file: basename };
}

/**
 * Process all files in inbox
 */
function processInbox() {
  // Ensure inbox directory exists
  if (!fs.existsSync(inboxDir)) {
    fs.mkdirSync(inboxDir, { recursive: true });
    return { processed: 0, results: [], message: 'Inbox directory created' };
  }

  // Clean up old trash first
  const trashCleanup = cleanupTrash();

  const files = fs.readdirSync(inboxDir).filter(f => f.endsWith('.md') || f.endsWith('.txt'));

  if (files.length === 0) {
    let message = 'No files in inbox';
    if (trashCleanup.deleted > 0) {
      message += `, cleaned ${trashCleanup.deleted} old trash folder(s)`;
    }
    return { processed: 0, results: [], trashCleaned: trashCleanup.deleted, message };
  }

  // Process time tracking markers first
  const timeTrackingResult = processTimeTrackingMarkers(files);

  const results = [];

  // Process remaining files (non-time-tracking)
  const nonTimeTrackingFiles = files.filter(f => !f.startsWith('time-tracking-'));

  for (const filename of nonTimeTrackingFiles) {
    const filePath = path.join(inboxDir, filename);
    try {
      const result = processInboxFile(filePath);
      results.push(result);
    } catch (error) {
      results.push({ action: 'error', file: filename, error: error.message });
    }
  }

  const processed = results.filter(r => r.action === 'processed').length + timeTrackingResult.processed;
  const unrecognized = results.filter(r => r.action === 'unrecognized').length;
  const skipped = results.filter(r => r.action === 'skipped').length;
  const errors = results.filter(r => r.action === 'error').length;

  let message = `Processed ${processed}`;
  if (unrecognized) message += `, ${unrecognized} unrecognized`;
  if (skipped) message += `, ${skipped} skipped`;
  if (errors) message += `, ${errors} errors`;
  if (timeTrackingResult.sessions > 0) message += `, ${timeTrackingResult.sessions} time sessions created`;
  if (timeTrackingResult.ignoredStops?.length) message += `, ignored Stop at ${timeTrackingResult.ignoredStops.join(', ')}`;
  if (trashCleanup.deleted > 0) message += `, cleaned ${trashCleanup.deleted} old trash folder(s)`;

  return {
    processed,
    unrecognized,
    skipped,
    errors,
    timeTrackingSessions: timeTrackingResult.sessions,
    trashCleaned: trashCleanup.deleted,
    total: files.length,
    results,
    message
  };
}

// Main execution
const result = processInbox();
console.log(JSON.stringify(result));

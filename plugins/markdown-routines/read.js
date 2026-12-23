#!/usr/bin/env node

/**
 * markdown-routines plugin
 *
 * Syncs routines from vault/routines/*.md files to the habits table.
 * Each routine file contains:
 * - YAML front matter with name, recurrence, estimated_minutes, history
 * - Markdown tasks with scheduled dates (⏳ YYYY-MM-DD)
 *
 * On sync:
 * - If scheduled date is in the past and we're in a new period:
 *   - Record completion stats to history, under the date the steps were due
 *   - Reset all tasks to unchecked
 *   - Update scheduled dates to the next due date
 * - Output entries for the habits table: today's, and one per history entry
 *   on its due date
 *
 * A file without `history_dates: due` has history from before due dates were
 * used; the first sync moves it forward one period (historyNeedsShift).
 */

import fs from 'fs';
import path from 'path';
import { parseRecurrence, getCurrentPeriodStart, getNextPeriodStart, formatDate } from '../../src/recurrence-parser.js';
import { TZDate } from '@date-fns/tz';
import { writeFileAtomic, writeFileAtomicCAS } from '../../src/fs-atomic.js';
import { normalizeRoutineTime } from '../../src/routine-collapse.js';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();

const routinesDirectory = config.routines_directory || `${process.env.VAULT_PATH}/routines`;
const historyLimit = config.history_limit || 30;
const fileFilter = process.env.FILE_FILTER || '';
// READ_ONLY=true (an MCP server's pre-read sync): report the routines as the
// files stand. No period reset, no new directory or sample routine.
const readOnly = process.env.READ_ONLY === 'true';

// Get timezone from global config
const globalConfigPath = process.env.CONFIG_PATH || path.join(projectRoot, 'config.toml');
let configuredTimezone = 'America/New_York'; // Default
try {
  const tomlContent = fs.readFileSync(globalConfigPath, 'utf8');
  const tzMatch = tomlContent.match(/^timezone\s*=\s*"([^"]+)"/m);
  if (tzMatch) {
    configuredTimezone = tzMatch[1];
  }
} catch {
  // Use default
}

const routinesDir = path.join(projectRoot, routinesDirectory);

// Get today's date in the configured timezone
function getToday() {
  const now = new TZDate(new Date(), configuredTimezone);
  // Create a date-only representation (midnight in the configured timezone)
  return new TZDate(now.getFullYear(), now.getMonth(), now.getDate(), configuredTimezone);
}

// Get today's date string in YYYY-MM-DD format
function getTodayStr() {
  const now = new TZDate(new Date(), configuredTimezone);
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Parse YAML front matter from markdown
function parseFrontMatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    return { frontMatter: {}, body: content };
  }

  const yaml = match[1];
  const body = content.slice(match[0].length).trim();

  // Simple YAML parser for our needs
  const frontMatter = {};
  let currentKey = null;
  let currentArray = null;
  let inArray = false;

  for (const line of yaml.split('\n')) {
    // Array item
    if (line.match(/^\s+-\s/)) {
      if (inArray && currentArray !== null) {
        // Parse array item as object or string
        const itemContent = line.replace(/^\s+-\s*/, '');
        if (itemContent.includes(':')) {
          // Object item - parse key-value pairs
          const obj = {};
          // Handle inline object: "- date: 2025-12-15"
          const inlineMatch = itemContent.match(/^(\w+):\s*(.*)$/);
          if (inlineMatch) {
            obj[inlineMatch[1]] = parseValue(inlineMatch[2]);
          }
          currentArray.push(obj);
        } else {
          currentArray.push(parseValue(itemContent));
        }
      }
      continue;
    }

    // Continuation of array object (indented key: value)
    if (line.match(/^\s{4,}\w+:/) && inArray && currentArray?.length > 0) {
      const match = line.match(/^\s+(\w+):\s*(.*)$/);
      if (match) {
        const lastItem = currentArray[currentArray.length - 1];
        if (typeof lastItem === 'object') {
          lastItem[match[1]] = parseValue(match[2]);
        }
      }
      continue;
    }

    // Top-level key
    const keyMatch = line.match(/^(\w+):\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      const value = keyMatch[2].trim();

      if (value === '') {
        // Could be array or nested object - check next line
        frontMatter[currentKey] = [];
        currentArray = frontMatter[currentKey];
        inArray = true;
      } else {
        frontMatter[currentKey] = parseValue(value);
        inArray = false;
        currentArray = null;
      }
    }
  }

  return { frontMatter, body };
}

// Parse a YAML value
function parseValue(str) {
  if (str === 'true') return true;
  if (str === 'false') return false;
  if (str === 'null' || str === '') return null;
  if (str === '[]') return [];  // Empty array
  if (/^-?\d+$/.test(str)) return parseInt(str, 10);
  if (/^-?\d*\.\d+$/.test(str)) return parseFloat(str);
  // Remove quotes
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    return str.slice(1, -1);
  }
  return str;
}

// Serialize front matter back to YAML
function serializeFrontMatter(fm) {
  const lines = ['---'];

  for (const [key, value] of Object.entries(fm)) {
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) {
        if (typeof item === 'object' && item !== null) {
          // Object array item
          const keys = Object.keys(item);
          if (keys.length > 0) {
            lines.push(`  - ${keys[0]}: ${serializeValue(item[keys[0]])}`);
            for (let i = 1; i < keys.length; i++) {
              lines.push(`    ${keys[i]}: ${serializeValue(item[keys[i]])}`);
            }
          }
        } else {
          lines.push(`  - ${serializeValue(item)}`);
        }
      }
    } else {
      lines.push(`${key}: ${serializeValue(value)}`);
    }
  }

  lines.push('---');
  return lines.join('\n');
}

// Serialize a value for YAML
function serializeValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    // Quote if contains special chars
    if (value.includes(':') || value.includes('#') || value.includes('\n')) {
      return `"${value.replace(/"/g, '\\"')}"`;
    }
    return value;
  }
  return String(value);
}

// Find all tasks in markdown body and extract scheduled dates
function findTasks(body) {
  const tasks = [];
  const lines = body.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Match tasks: - [ ] or - [x]
    const taskMatch = line.match(/^(\s*-\s*\[)([ xX])(\].*)$/);
    if (taskMatch) {
      const isCompleted = taskMatch[2].toLowerCase() === 'x';
      // Extract scheduled date: ⏳ YYYY-MM-DD
      const dateMatch = line.match(/⏳\s*(\d{4}-\d{2}-\d{2})/);
      const scheduledDate = dateMatch ? dateMatch[1] : null;

      tasks.push({
        lineIndex: i,
        line: line,
        isCompleted,
        scheduledDate,
        prefix: taskMatch[1],
        checkbox: taskMatch[2],
        suffix: taskMatch[3]
      });
    }
  }

  return tasks;
}

// Reset all tasks to unchecked and update scheduled dates
function resetTasks(body, tasks, newDate) {
  const lines = body.split('\n');
  const newDateStr = formatDate(newDate);

  for (const task of tasks) {
    let line = lines[task.lineIndex];

    // Reset checkbox to unchecked
    line = line.replace(/^(\s*-\s*\[)[ xX](\].*)$/, '$1 $2');

    // Update or add scheduled date
    if (task.scheduledDate) {
      line = line.replace(/⏳\s*\d{4}-\d{2}-\d{2}/, `⏳ ${newDateStr}`);
    } else {
      // Add scheduled date before any existing emoji dates or at end
      const emojiDatePos = line.search(/[➕✅🛫⏳]\s*\d{4}-\d{2}-\d{2}/);
      if (emojiDatePos > -1) {
        line = line.slice(0, emojiDatePos) + `⏳ ${newDateStr} ` + line.slice(emojiDatePos);
      } else {
        line = line + ` ⏳ ${newDateStr}`;
      }
    }

    lines[task.lineIndex] = line;
  }

  return lines.join('\n');
}

// Calculate streak from history (consecutive 100% completions)
function calculateStreak(history, todayStr) {
  if (!history || history.length === 0) return 0;

  // Sort by date descending
  const sorted = [...history].sort((a, b) => b.date.localeCompare(a.date));

  let streak = 0;

  for (const entry of sorted) {
    // Skip future dates
    if (entry.date > todayStr) continue;

    // Check if 100% completed
    if (entry.completed === entry.total) {
      streak++;
    } else {
      // Streak broken
      break;
    }
  }

  return streak;
}

// History dates used to name the period before the one a non-daily routine
// was due in: the Dec 1 monthly review was filed under Nov 1. They now name
// the period it was due in, and `history_dates: due` marks a file whose
// history has been moved forward. A routine due on two consecutive days
// (on weekdays, on weekends, ...) was filed under the right date on some days
// and not others, so its history is left as it is.
function historyNeedsShift(parsed) {
  if (parsed.type === 'daily') return false;
  // The last day of the month was its own period start already: the old
  // day-before lookup gave back the due date.
  if (parsed.type === 'monthly' && parsed.lastDay) return false;
  if (parsed.type === 'weekly') {
    const days = new Set(parsed.days);
    for (const d of days) {
      if (days.has((d + 1) % 7)) return false;
    }
  }
  return true;
}

function shiftHistoryToDueDates(history, parsed, todayStr, nextStepDate) {
  // Newest first, as the history is kept. An entry stays where it is if:
  // - its next period hasn't come yet (written by hand for its own period);
  // - its next period is on or after the steps' scheduled date: a one-early
  //   entry's next period is a due date already past, so this one was filed
  //   right, by a reset that fell on a due day;
  // - a newer entry already took that date, the same case further back.
  const taken = new Set();
  return history.map(h => {
    if (!h || typeof h.date !== 'string') return h;
    // The parser keeps trailing spaces and comments: read the date before
    // them. One that isn't a real YYYY-MM-DD date is left as it is.
    const token = h.date.trim().replace(/\s+#.*$/, '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(token)) return h;
    const date = new TZDate(token + 'T00:00:00', configuredTimezone);
    if (Number.isNaN(date.getTime()) || formatDate(date) !== token) return h;
    const due = formatDate(getNextPeriodStart(parsed, getCurrentPeriodStart(parsed, date)));
    const stays = due > todayStr || (nextStepDate && due >= nextStepDate) || taken.has(due);
    const moved = stays ? h : { ...h, date: due };
    taken.add(stays ? token : due);
    return moved;
  });
}

// Write moved history dates and `history_dates: due` into the front matter
// as it stands, so a file not due for a reset keeps everything the simple
// parser doesn't model (comments, other keys).
function markHistoryDue(content, history) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return content;
  const lines = match[1].split('\n').filter(line => !/^history_dates:/.test(line));
  let inHistory = false;
  let i = 0;
  let entry = null;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (/^history:/.test(line)) { inHistory = true; continue; }
    if (inHistory && /^[^\s#]/.test(line)) inHistory = false;
    if (!inHistory) continue;
    // Each item line starts one parsed history entry, in order; its date is
    // on that line or a continuation line
    if (/^\s+-\s/.test(line)) entry = history[i++];
    const date = line.match(/^(\s+(?:-\s+)?date:\s*)(\S+)(.*)$/);
    // Replace only the date itself, and only with a moved (clean) date
    if (date && entry && typeof entry.date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(entry.date) && entry.date !== date[2]) {
      lines[n] = date[1] + entry.date + date[3];
    }
  }
  lines.push('history_dates: due');
  return '---\n' + lines.join('\n') + '\n---' + content.slice(match[0].length);
}

// Process a single routine file
function processRoutine(filePath, today) {
  const content = fs.readFileSync(filePath, 'utf8');
  const { frontMatter, body } = parseFrontMatter(content);

  const routineId = path.basename(filePath, '.md');
  const name = frontMatter.name || routineId;
  const recurrence = frontMatter.recurrence || 'daily';
  const estimatedMinutes = frontMatter.estimated_minutes || null;
  const startTime = normalizeRoutineTime(frontMatter.start_time);
  const endTime = normalizeRoutineTime(frontMatter.end_time);
  const vaultBase = path.resolve(projectRoot, process.env.VAULT_PATH || 'vault');
  const fileRelToVault = path.relative(vaultBase, path.resolve(projectRoot, filePath)).split(path.sep).join('/');
  const parsed = parseRecurrence(recurrence);
  let history = frontMatter.history || [];

  // Find all tasks
  const tasks = findTasks(body);
  const totalTasks = tasks.length;

  const migrateHistory = frontMatter.history_dates !== 'due';
  if (migrateHistory && historyNeedsShift(parsed)) {
    // The same step date the reset reads
    const stepDate = tasks.find(t => t.scheduledDate)?.scheduledDate || null;
    history = shiftHistoryToDueDates(history, parsed, getTodayStr(), stepDate);
  }

  if (totalTasks === 0) {
    return {
      entry: null,
      modified: false,
      error: `No tasks found in ${routineId}`
    };
  }

  // Get scheduled date from first task that has one
  const scheduledDate = tasks.find(t => t.scheduledDate)?.scheduledDate;
  const todayStr = getTodayStr();

  let modified = false;
  let newBody = body;
  let newHistory = [...history];

  // Determine if the current period starts today (e.g. daily, weekday on a weekday)
  // vs. started in the past (e.g. monthly on the 1st when today is the 15th).
  // This controls both the scheduled date and reset condition:
  //
  // Period starts today (daily-like):
  //   ⏳ = today, reset fires tomorrow via scheduledDate < todayStr
  //   History records scheduledDate directly (the day work was done)
  //
  // Period started in past (weekly/monthly/quarterly/yearly):
  //   ⏳ = next period start, reset fires that day via scheduledDate <= todayStr
  //   History records the start of the period the steps were due in
  const currentPeriodStart = getCurrentPeriodStart(parsed, today);
  const currentPeriodStr = formatDate(currentPeriodStart);
  const periodStartsToday = currentPeriodStr === todayStr;

  const needsReset = !readOnly && scheduledDate && (
    periodStartsToday
      ? scheduledDate < todayStr      // yesterday < today
      : scheduledDate <= todayStr     // next period start has arrived
  );

  if (needsReset) {
    // Count completed tasks
    const completedTasks = tasks.filter(t => t.isCompleted).length;

    // Record history under the period the steps were due in: the one their
    // scheduled date falls in (the monthly review due Dec 1 is filed under
    // Dec 1, though the reset runs on Dec 2)
    const scheduledDateObj = new TZDate(scheduledDate + 'T00:00:00', configuredTimezone);
    const historyDate = formatDate(getCurrentPeriodStart(parsed, scheduledDateObj));

    newHistory.unshift({
      date: historyDate,
      completed: completedTasks,
      total: totalTasks
    });

    // Trim history
    if (newHistory.length > historyLimit) {
      newHistory = newHistory.slice(0, historyLimit);
    }

    // Schedule for today if period starts today, otherwise next period
    const newDate = periodStartsToday ? currentPeriodStart : getNextPeriodStart(parsed, today);

    // Reset tasks and update dates
    newBody = resetTasks(body, tasks, newDate);
    modified = true;
  }

  // Record that the history is in due dates. A reset rewrites the front
  // matter anyway; otherwise edit the dates and the flag into it in place.
  if (!modified && !readOnly && migrateHistory) {
    writeFileAtomicCAS(filePath, markHistoryDue(content, history), content);
  }
  if (modified) {
    const newFrontMatter = {
      ...frontMatter,
      history: newHistory,
      history_dates: 'due'
    };
    const newContent = serializeFrontMatter(newFrontMatter) + '\n\n' + newBody;
    // CAS against the snapshot read at the top of processRoutine. A concurrent
    // edit (e.g. user-edited the routine in Obsidian while another instance
    // was rolling the period) aborts this write and lets the next sync redo
    // the work against fresh state.
    writeFileAtomicCAS(filePath, newContent, content);
  }

  // Re-read tasks after potential reset
  const currentTasks = modified ? findTasks(newBody) : tasks;
  const currentCompleted = currentTasks.filter(t => t.isCompleted).length;
  const currentTotal = currentTasks.length;

  // Determine status
  let status = 'pending';
  if (currentCompleted === currentTotal) {
    status = 'completed';
  } else if (currentCompleted > 0) {
    status = 'partial';
  }

  // Not due today: every open step is scheduled for a later day and none is
  // done yet (e.g. a monthly review on the 20th, its steps set for the 1st).
  // Report 'skipped' so weekly habit stats don't count it. A period already
  // done is counted once, by its history entry on the day it was due.
  const todayValue = currentCompleted;
  const todayTotal = currentTotal;
  let todayStatus = status;
  if (!periodStartsToday) {
    const openDates = currentTasks
      .filter(t => !t.isCompleted)
      .map(t => t.scheduledDate);
    const allOpenLater = openDates.length > 0 && openDates.every(d => d && d > todayStr);
    if (currentCompleted === 0 && allOpenLater) {
      todayStatus = 'skipped';
    }
  }

  // Calculate streak
  const streak = calculateStreak(newHistory, todayStr);

  // Build entry for habits table (today)
  const entry = {
    id: `markdown-routines/${routineId}:${todayStr}`,
    habit_id: routineId,
    title: name,
    date: todayStr,
    status: todayStatus,
    goal_type: 'achieve',
    value: todayValue,
    category: 'routine',
    metadata: JSON.stringify({
      target_type: 'steps',
      target_value: todayTotal,
      current_streak: streak,
      estimated_minutes: estimatedMinutes,
      completion_pct: Math.round((todayValue / todayTotal) * 100),
      recurrence: recurrence,
      file_path: fileRelToVault,
      start_time: startTime,
      end_time: endTime
    })
  };

  // Build historical entries from history array: one per period, on the day
  // it was due, so a weekly plan counts a monthly review only in its week.
  const historyEntries = [];
  const emittedDates = new Set([todayStr]); // track to avoid duplicates

  for (const h of newHistory.slice(0, historyLimit)) {
    let hStatus = 'pending';
    if (h.completed === h.total) {
      hStatus = 'completed';
    } else if (h.completed > 0) {
      hStatus = 'partial';
    }
    const hMeta = JSON.stringify({
      target_value: h.total,
      completion_pct: h.total > 0 ? Math.round((h.completed / h.total) * 100) : 0,
      recurrence: recurrence
    });

    const dateStr = h.date;
    if (emittedDates.has(dateStr)) continue;
    emittedDates.add(dateStr);
    historyEntries.push({
      id: `markdown-routines/${routineId}:${dateStr}`,
      habit_id: routineId,
      title: name,
      date: dateStr,
      status: hStatus,
      goal_type: 'achieve',
      value: h.completed,
      category: 'routine',
      metadata: hMeta
    });
  }

  return {
    entry,
    historyEntries,
    modified,
    history: newHistory
  };
}

// Sample morning routine template
function getSampleMorningRoutine(todayStr) {
  return `---
name: Morning Routine
recurrence: daily
estimated_minutes: 30
history: []
---

## Start the Day

- [ ] Review calendar - Check today's schedule ⏳ ${todayStr}
- [ ] Check messages - Email, chat, notifications ⏳ ${todayStr}
- [ ] Set top 3 priorities - Focus your day ⏳ ${todayStr}

## Self-Care

- [ ] Drink water - Hydrate first thing ⏳ ${todayStr}
- [ ] Light exercise or stretching ⏳ ${todayStr}
- [ ] Mindfulness moment - Breathe or journal ⏳ ${todayStr}
`;
}

// Main
const entries = [];
const errors = [];
const processed = [];
let createdSample = null;

// Create routines directory if it doesn't exist
if (!readOnly && !fs.existsSync(routinesDir)) {
  fs.mkdirSync(routinesDir, { recursive: true });
}

// Parse file filter (comma-separated list of relative paths from project root)
const filterFiles = fileFilter
  ? fileFilter.split(',').map(f => path.join(projectRoot, f.trim()))
  : null;

// Find .md files in routines directory
let files;
let isIncremental = false;

if (filterFiles) {
  // Only process filtered files that exist and are within routines directory
  files = filterFiles.filter(f => fs.existsSync(f) && f.endsWith('.md') &&
    (f === routinesDir || f.startsWith(routinesDir + path.sep)));
  isIncremental = true;
} else if (!fs.existsSync(routinesDir)) {
  files = []; // read-only, so the directory wasn't created above
} else {
  files = fs.readdirSync(routinesDir)
    .filter(f => f.endsWith('.md'))
    .map(f => path.join(routinesDir, f));
}

// Create sample routine if none exist (only on full scan)
if (!readOnly && !isIncremental && files.length === 0) {
  const todayStr = formatDate(getToday());
  const samplePath = path.join(routinesDir, 'morning.md');
  writeFileAtomic(samplePath, getSampleMorningRoutine(todayStr));
  files = [samplePath];
  // Store relative path from project root for user display
  createdSample = path.join(routinesDirectory, 'morning.md');
}

const today = getToday();

for (const file of files) {
  try {
    const result = processRoutine(file, today);

    if (result.entry) {
      entries.push(result.entry);
      if (result.historyEntries) {
        entries.push(...result.historyEntries);
      }
      processed.push({
        routine: path.basename(file, '.md'),
        modified: result.modified,
        status: result.entry.status
      });
    }

    if (result.error) {
      errors.push(result.error);
    }
  } catch (error) {
    errors.push(`Error processing ${path.basename(file)}: ${error.message}`);
  }
}

// Output
const output = {
  entries: entries,
  metadata: {
    routines_count: files.length,
    entries_count: entries.length,
    processed: processed,
    incremental: isIncremental,
    created_sample: createdSample || undefined,
    errors: errors.length > 0 ? errors : undefined
  }
};

if (isIncremental) {
  output.files_processed = files.map(f => path.relative(projectRoot, f));
}

console.log(JSON.stringify(output));

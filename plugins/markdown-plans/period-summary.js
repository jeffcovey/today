// Building blocks for the AI summary of a past week, month, quarter or year,
// kept out of read.js (which runs on import) so they can be tested.
//
// A period's summary is built from the summaries one level down (a week from
// its daily plans, a month from its weeks, and so on), the tasks completed in
// the period and the time tracked, never from a sample of raw rows. Anything
// the prompt doesn't state is something the model would have to invent.

import fs from 'fs';
import path from 'path';
import { parsePlanFilename, readSummary, SUMMARY_FIELDS } from '../../src/plan-summaries.js';

/** The plan type whose summaries make up each longer period's summary. */
export const CHILD_TYPE = { week: 'day', month: 'week', quarter: 'month', year: 'quarter' };

/** How long each period's summary should be, in sentences. */
export const SENTENCE_COUNT = { week: '4-6', month: '5-7', quarter: '6-8', year: '6-8' };

/** Most distinct completed-task titles listed in the prompt. */
export const COMPLETED_TASK_LIMIT = 150;

/** Most time-tracking activities listed in the prompt. */
export const TIME_ACTIVITY_LIMIT = 15;

const dayNumber = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;

/** Whether more than half of a period's days fall inside [start, end]. */
function mostlyInside(period, start, end) {
  const length = dayNumber(period.end) - dayNumber(period.start) + 1;
  const overlapStart = Math.max(dayNumber(period.start), dayNumber(start));
  const overlapEnd = Math.min(dayNumber(period.end), dayNumber(end));
  return (overlapEnd - overlapStart + 1) * 2 > length;
}

/**
 * The summaries of the plans one level below a period, in date order.
 * A child is included when most of its days fall inside [start, end], so a
 * week that straddles two months belongs to the month holding four or more
 * of its days (the ISO rule, and where week plans are filed).
 *
 * @param {object} opts
 * @param {string} opts.plansDir - Absolute plans directory.
 * @param {string} opts.planType - 'week' | 'month' | 'quarter' | 'year'.
 * @param {string} opts.start - YYYY-MM-DD, first day of the period.
 * @param {string} opts.end - YYYY-MM-DD, last day of the period.
 * @returns {Array<{label: string, start: string, end: string, summary: string}>}
 *   summary is '' for a child plan with no summary yet.
 */
export function childSummaries({ plansDir, planType, start, end }) {
  const childType = CHILD_TYPE[planType];
  if (!childType) return [];
  let filenames;
  try {
    filenames = fs.readdirSync(plansDir);
  } catch {
    return [];
  }

  const field = SUMMARY_FIELDS[childType];
  const children = [];
  for (const filename of filenames) {
    const period = parsePlanFilename(filename);
    if (!period || period.type !== childType) continue;
    if (!mostlyInside(period, start, end)) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(plansDir, filename), 'utf-8');
    } catch {
      continue;
    }
    children.push({ label: period.label, start: period.start, end: period.end, summary: readSummary(content, field) });
  }
  return children.sort((a, b) => a.start.localeCompare(b.start));
}

/**
 * One row per task title completed in [start, end], with how many times it
 * was completed. completed_at is stored as local wall time, so its first ten
 * characters are the local date; DATE() would shift offset-bearing values to
 * UTC. Most-repeated first, then by title.
 */
export function completedTasksInPeriodQuery({ table = 'tasks', start, end, limit = COMPLETED_TASK_LIMIT }) {
  return `SELECT title, COUNT(*) AS times FROM ${table}`
    + ` WHERE status = 'completed' AND completed_at IS NOT NULL`
    + ` AND substr(completed_at, 1, 10) >= '${start}' AND substr(completed_at, 1, 10) <= '${end}'`
    + ` GROUP BY title ORDER BY COUNT(*) DESC, title LIMIT ${limit + 1}`;
}

/** Minutes tracked per activity in [start, end], largest first. */
export function timeByActivityQuery({ table = 'time_logs', start, end }) {
  return `SELECT description, SUM(duration_minutes) AS minutes FROM ${table}`
    + ` WHERE duration_minutes IS NOT NULL`
    + ` AND substr(start_time, 1, 10) >= '${start}' AND substr(start_time, 1, 10) <= '${end}'`
    + ` GROUP BY description ORDER BY SUM(duration_minutes) DESC`;
}

/** Diary entries written in [start, end], oldest first. */
export function diaryInPeriodQuery({ table = 'diary', start, end }) {
  return `SELECT date, text FROM ${table}`
    + ` WHERE substr(date, 1, 10) >= '${start}' AND substr(date, 1, 10) <= '${end}'`
    + ` ORDER BY date`;
}

const hours = (minutes) => `${Math.round(minutes / 6) / 10}h`;

/** Strip the #topic/... tags from a time-log description. */
const activityName = (description) => (description || 'Untitled').replace(/\s*#\S+/g, '').trim() || 'Untitled';

/**
 * Format the data sections of the prompt. Returns '' when there is nothing
 * to summarize.
 *
 * @param {object} data
 * @param {string} data.planType
 * @param {Array} data.children - from childSummaries().
 * @param {Array<{title, times}>} data.completedTasks - from completedTasksInPeriodQuery().
 * @param {Array<{description, minutes}>} data.timeLogs - from timeByActivityQuery().
 * @param {Array<{date, text}>} data.diary - entries for the days whose child has no summary.
 */
export function formatSummaryContext({ planType, children = [], completedTasks = [], timeLogs = [], diary = [] }) {
  const sections = [];
  const childType = CHILD_TYPE[planType];
  const childNoun = { day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY', quarter: 'QUARTERLY' }[childType];

  const written = children.filter((c) => c.summary);
  if (written.length) {
    const missing = children.length - written.length;
    const note = missing ? ` (${missing} of ${children.length} have no summary)` : '';
    sections.push(`${childNoun} SUMMARIES${note}:\n`
      + written.map((c) => `- ${c.label}: ${c.summary}`).join('\n'));
  }

  if (diary.length) {
    sections.push('DIARY ENTRIES (for the days with no summary):\n'
      + diary.map((d) => `- ${String(d.date).slice(0, 10)}: ${String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, 400)}`).join('\n'));
  }

  if (completedTasks.length) {
    const shown = completedTasks.slice(0, COMPLETED_TASK_LIMIT);
    const more = completedTasks.length > COMPLETED_TASK_LIMIT ? `; only the ${COMPLETED_TASK_LIMIT} most repeated are listed` : '';
    sections.push(`TASKS COMPLETED (${shown.length}${more ? '+' : ''} distinct tasks; routine checklist items included${more}):\n`
      + shown.map((t) => `- ${t.title}${t.times > 1 ? ` (×${t.times})` : ''}`).join('\n'));
  }

  if (timeLogs.length) {
    const byActivity = new Map();
    for (const row of timeLogs) {
      const name = activityName(row.description);
      byActivity.set(name, (byActivity.get(name) || 0) + (Number(row.minutes) || 0));
    }
    const sorted = [...byActivity.entries()].sort((a, b) => b[1] - a[1]);
    const total = sorted.reduce((sum, [, m]) => sum + m, 0);
    sections.push(`TIME TRACKED (${hours(total)} in all):\n`
      + sorted.slice(0, TIME_ACTIVITY_LIMIT).map(([name, m]) => `- ${name}: ${hours(m)}`).join('\n'));
  }

  return sections.join('\n\n');
}

/** The prompt for a period's summary, given its formatted context. */
export function summaryPrompt({ planType, periodDesc, context }) {
  const sentences = SENTENCE_COUNT[planType] || '4-6';
  const childNoun = { day: 'daily', week: 'weekly', month: 'monthly', quarter: 'quarterly' }[CHILD_TYPE[planType]];
  return `Write a ${sentences} sentence summary of ${periodDesc}, looking back on it, in the first person as the person who lived it ("I ...").

DATA FOR THIS PERIOD:
${context}

Rules:
- State only facts that appear in the data above. Never add a person, place, event, number or accomplishment the data doesn't state. If something isn't in the data, leave it out rather than guess.
- The ${childNoun} summaries are the most reliable source: build the summary mainly from them, and use the task and time lists to fill in what they don't mention.
- Don't count tasks or quote a task total; the list includes routine checklist items.
- Name people only as the data names them.
- Cover the main accomplishments, events and problems of the period, and its overall character, in plain, specific language.

Write ONLY the summary, nothing else.`;
}

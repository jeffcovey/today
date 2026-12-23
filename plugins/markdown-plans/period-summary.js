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

/** Most diary entries listed in the prompt, and the characters kept of each. */
export const DIARY_ENTRY_LIMIT = 60;
export const DIARY_ENTRY_CHARS = 400;

/**
 * How many days after its last day a blank summary may still be filled in.
 * Daily summaries are generated for each of the past 7 days, and each longer
 * period waits on its children the same way, so a period's summary can
 * change until 7 days after the last day it covers (see lastDayCovered()).
 */
export const CHILD_SUMMARY_GRACE_DAYS = 7;

const CHILD_NOUN = { day: 'daily', week: 'weekly', month: 'monthly', quarter: 'quarterly' };
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const dayNumber = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;
const isoFromDayNumber = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const addDays = (iso, days) => isoFromDayNumber(dayNumber(iso) + days);
const lastOfMonth = (y, m) => isoFromDayNumber(Date.UTC(y, m, 0) / 86400000); // m is 1-based
const pad = (n) => String(n).padStart(2, '0');
const shortDate = (iso) => `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1].slice(0, 3)} ${Number(iso.slice(8, 10))}`;

/** Whether more than half of a period's days fall inside [start, end]. */
function mostlyInside(period, start, end) {
  const length = dayNumber(period.end) - dayNumber(period.start) + 1;
  const overlapStart = Math.max(dayNumber(period.start), dayNumber(start));
  const overlapEnd = Math.min(dayNumber(period.end), dayNumber(end));
  return (overlapEnd - overlapStart + 1) * 2 > length;
}

/**
 * Every child period a period is made of, whether or not it has a plan
 * file, in date order. A child belongs to the period holding most of its
 * days, so a week that straddles two months belongs to the month holding
 * four or more of its days (the ISO rule, and where week plans are filed).
 */
export function expectedChildPeriods(childType, start, end) {
  const periods = [];
  if (childType === 'day') {
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const date = new Date(`${d}T00:00:00Z`);
      const weekday = date.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      periods.push({ start: d, end: d, label: `${weekday}, ${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}` });
    }
  } else if (childType === 'week') {
    const startWeekday = (new Date(`${start}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    for (let monday = addDays(start, -startWeekday); monday <= end; monday = addDays(monday, 7)) {
      const sunday = addDays(monday, 6);
      periods.push({ start: monday, end: sunday, label: `Week of ${shortDate(monday)} – ${shortDate(sunday)}, ${sunday.slice(0, 4)}` });
    }
  } else if (childType === 'month' || childType === 'quarter') {
    const step = childType === 'month' ? 1 : 3;
    let [y, m] = [Number(start.slice(0, 4)), Number(start.slice(5, 7))];
    if (step === 3) m = Math.floor((m - 1) / 3) * 3 + 1;
    while (`${y}-${pad(m)}-01` <= end) {
      const first = `${y}-${pad(m)}-01`;
      const last = lastOfMonth(y, m + step - 1);
      const label = step === 1 ? `${MONTH_NAMES[m - 1]} ${y}` : `Q${(m + 2) / 3} ${y}`;
      periods.push({ start: first, end: last, label });
      m += step;
      if (m > 12) { m -= 12; y++; }
    }
  }
  return periods.filter((p) => mostlyInside(p, start, end));
}

/**
 * The summaries of the periods one level below a period, in date order,
 * one per expected child period whether or not it has a plan file.
 *
 * @param {object} opts
 * @param {string} opts.plansDir - Absolute plans directory.
 * @param {string} opts.planType - 'week' | 'month' | 'quarter' | 'year'.
 * @param {string} opts.start - YYYY-MM-DD, first day of the period.
 * @param {string} opts.end - YYYY-MM-DD, last day of the period.
 * @returns {Array<{label: string, start: string, end: string, summary: string, hasPlan: boolean}>}
 *   summary is '' for a child with no plan file or no summary yet.
 */
export function childSummaries({ plansDir, planType, start, end }) {
  const childType = CHILD_TYPE[planType];
  if (!childType) return [];

  const field = SUMMARY_FIELDS[childType];
  const plans = new Map();
  let filenames = [];
  try {
    filenames = fs.readdirSync(plansDir);
  } catch {
    // No plans directory: every child is missing.
  }
  for (const filename of filenames) {
    const period = parsePlanFilename(filename);
    if (!period || period.type !== childType) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(plansDir, filename), 'utf-8');
    } catch {
      continue;
    }
    // Two files can cover the same period (a week filed under two months):
    // keep one that has a summary.
    const summary = readSummary(content, field);
    if (plans.get(period.start)?.summary && !summary) continue;
    plans.set(period.start, { label: period.label, summary });
  }

  return expectedChildPeriods(childType, start, end).map((p) => {
    const plan = plans.get(p.start);
    return plan
      ? { ...p, label: plan.label, summary: plan.summary, hasPlan: true }
      : { ...p, summary: '', hasPlan: false };
  });
}

/**
 * The last day whose daily summary feeds a period's summary. A day or week
 * covers through its own end; a month also covers the rest of its last week,
 * which can run up to 3 days into the next month; a quarter or year covers
 * whatever its last month does.
 */
export function lastDayCovered(type, start, end) {
  const childType = CHILD_TYPE[type];
  if (!childType || childType === 'day') return end;
  const last = expectedChildPeriods(childType, start, end).at(-1);
  return last ? lastDayCovered(childType, last.start, last.end) : end;
}

/**
 * Whether a period's summary should wait for its children: some child plan
 * exists with a blank summary that may still be filled in, because the last
 * day that child covers is within the last `graceDays` days. Counting from
 * what each child covers, not from the parent's end, keeps a month from
 * being written while its last week still waits, and a quarter from being
 * written while its last month does.
 *
 * @param {object} opts
 * @param {Array} opts.children - from childSummaries().
 * @param {string} opts.childType - CHILD_TYPE of the parent.
 * @param {string} opts.today - YYYY-MM-DD.
 */
export function waitingForChildSummaries({ children, childType, today, graceDays = CHILD_SUMMARY_GRACE_DAYS }) {
  return children.some((c) => c.hasPlan && !c.summary
    && dayNumber(today) - dayNumber(lastDayCovered(childType, c.start, c.end)) <= graceDays);
}

const PERIOD_RANK = { day: 0, week: 1, month: 2, quarter: 3, year: 4 };

/**
 * Plan filenames sorted shortest period first (days, weeks, months, quarters,
 * years), then by name. Summaries are built from the ones below them, so a
 * week must be written before its month and a month before its quarter;
 * alphabetical order puts `2026_Q4_12_00.md` before its weeks.
 * Files that aren't plans go last.
 */
export function shortestPeriodsFirst(filenames) {
  const rank = (f) => PERIOD_RANK[parsePlanFilename(f)?.type] ?? 5;
  return [...filenames].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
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

/** Diary entries written in [start, end], oldest first, each cut to DIARY_ENTRY_CHARS. */
export function diaryInPeriodQuery({ table = 'diary', start, end, chars = DIARY_ENTRY_CHARS }) {
  return `SELECT date, substr(text, 1, ${chars}) AS text FROM ${table}`
    + ` WHERE substr(date, 1, 10) >= '${start}' AND substr(date, 1, 10) <= '${end}'`
    + ` ORDER BY date`;
}

/**
 * The diary entries that stand in for children with no summary, at most
 * `limit` of them, spread evenly across those days rather than the oldest.
 * @returns {{entries: Array<{date, text}>, total: number}}
 */
export function diaryForGaps(rows, gaps, limit = DIARY_ENTRY_LIMIT) {
  const matching = rows.filter((row) => {
    const day = String(row.date).slice(0, 10);
    return gaps.some((g) => day >= g.start && day <= g.end);
  });
  if (matching.length <= limit) return { entries: matching, total: matching.length };
  const entries = [];
  for (let i = 0; i < limit; i++) entries.push(matching[Math.floor(i * matching.length / limit)]);
  return { entries, total: matching.length };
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
 * @param {number} [data.diaryTotal] - how many such entries there were before sampling.
 */
export function formatSummaryContext({ planType, children = [], completedTasks = [], timeLogs = [], diary = [], diaryTotal = diary.length }) {
  const sections = [];
  const heading = `${(CHILD_NOUN[CHILD_TYPE[planType]] || '').toUpperCase()} SUMMARIES`;

  const written = children.filter((c) => c.summary);
  const missing = children.filter((c) => !c.summary);
  if (written.length) {
    const note = missing.length ? ` (${missing.length} of ${children.length} have none: ${missing.map((c) => c.label).join('; ')})` : '';
    sections.push(`${heading}${note}:\n`
      + written.map((c) => `- ${c.label}: ${c.summary}`).join('\n'));
  }

  const body = [];
  if (diary.length) {
    const sampled = diaryTotal > diary.length ? `, a sample of ${diary.length} of ${diaryTotal} spread across those days` : '';
    body.push(`DIARY ENTRIES (for the days with no summary${sampled}):\n`
      + diary.map((d) => `- ${String(d.date).slice(0, 10)}: ${String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, DIARY_ENTRY_CHARS)}`).join('\n'));
  }

  if (completedTasks.length) {
    const shown = completedTasks.slice(0, COMPLETED_TASK_LIMIT);
    const more = completedTasks.length > COMPLETED_TASK_LIMIT ? `; only the ${COMPLETED_TASK_LIMIT} most repeated are listed` : '';
    body.push(`TASKS COMPLETED (${shown.length}${more ? '+' : ''} distinct tasks; routine checklist items included${more}):\n`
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
    body.push(`TIME TRACKED (${hours(total)} in all):\n`
      + sorted.slice(0, TIME_ACTIVITY_LIMIT).map(([name, m]) => `- ${name}: ${hours(m)}`).join('\n'));
  }

  if (!written.length && !body.length) return '';
  if (!written.length && children.length) sections.push(`${heading}: none were written for this period.`);
  return [...sections, ...body].join('\n\n');
}

/**
 * The prompt for a period's summary, given its formatted context.
 * @param {boolean} [opts.hasChildSummaries=true] - whether the context holds any child summaries.
 */
export function summaryPrompt({ planType, periodDesc, context, hasChildSummaries = true }) {
  const sentences = SENTENCE_COUNT[planType] || '4-6';
  const childNoun = CHILD_NOUN[CHILD_TYPE[planType]];
  const sourceRule = hasChildSummaries
    ? `- The ${childNoun} summaries are the most reliable source: build the summary mainly from them, and use the other lists to fill in what they don't mention.`
    : `- There are no ${childNoun} summaries for this period, only the lists above. Describe only what they show; don't build a story around a task title or a time total.`;
  return `Write a ${sentences} sentence summary of ${periodDesc}, looking back on it, in the first person as the person who lived it ("I ...").

DATA FOR THIS PERIOD:
${context}

Rules:
- State only facts that appear in the data above. Never add a person, place, event, number or accomplishment the data doesn't state. If something isn't in the data, leave it out rather than guess.
${sourceRule}
- Don't count tasks or quote a task total; the list includes routine checklist items.
- Name people only as the data names them.
- Cover the main accomplishments, events and problems of the period, and its overall character, in plain, specific language.

Write ONLY the summary, nothing else.`;
}

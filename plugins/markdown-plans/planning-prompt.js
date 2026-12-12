// Pieces of the tomorrow-suggestions prompt, kept out of read.js (which runs
// on import) so they can be tested.

export const COMPLETED_DAYS = 35;
export const COMPLETED_LIMIT = 50;

/** A task's stage in the same form as the day's tag, e.g. "#stage/back-stage". */
export function stageTag(stage) {
  if (!stage) return '';
  const value = String(stage);
  return value.startsWith('#') ? value : `#stage/${value}`;
}

/**
 * Tasks completed in the last COMPLETED_DAYS days that have no open copy
 * anywhere, newest first. A recurring task's finished copies are left out
 * while its next copy is open, so a still-open goal never looks done.
 */
export function completedTasksQuery({ table, columns, targetDate, days = COMPLETED_DAYS, limit = COMPLETED_LIMIT }) {
  const cols = columns.map(c => `t.${c}`).join(', ');
  return `SELECT ${cols} FROM ${table} t WHERE t.status = 'completed'`
    + ` AND date(t.completed_at) >= date('${targetDate}', '-${days} days')`
    + ` AND NOT EXISTS (SELECT 1 FROM ${table} o WHERE o.status != 'completed' AND o.title = t.title)`
    + ` ORDER BY t.completed_at DESC, t.title LIMIT ${limit}`;
}

/** The prompt section for completed tasks, or null when there are none. */
export function completedTasksSection(rows, { days = COMPLETED_DAYS, limit = COMPLETED_LIMIT } = {}) {
  if (!rows.length) return null;
  const partial = rows.length >= limit ? `; only the latest ${limit} are shown` : '';
  return {
    type: 'tasks-completed',
    name: `Recently Completed Tasks (last ${days} days, none with an open copy${partial})`,
    count: rows.length,
    data: rows,
  };
}

/** One line for a recently completed task. */
export function formatCompletedTask(row) {
  const done = row.completed_at ? ` (done ${String(row.completed_at).slice(0, 10)})` : '';
  return `- [x] ${row.title}${done}`;
}

/**
 * Format planning data section for AI prompt
 */
export function formatPlanningSection(section, timezone) {
  const lines = [`### ${section.name} (${section.count})`];

  for (const row of section.data) {
    if (section.type === 'events') {
      // Treat as all-day when: no start_date, all_day flag set, or start_date is
      // a bare date string (YYYY-MM-DD) with no time component — parsing those as
      // Date objects yields UTC midnight, which renders as the previous evening in
      // negative-offset timezones.
      const isAllDay = !row.start_date || row.all_day || !row.start_date.includes('T');
      const time = isAllDay
        ? 'all-day'
        : new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone }).format(new Date(row.start_date));
      const calendar = row.calendar_name ? ` [${row.calendar_name}]` : '';
      lines.push(`- ${time}: ${row.title}${row.location ? ` @ ${row.location}` : ''}${calendar}`);
    } else if (section.type === 'tasks') {
      const due = row.due_date ? ` (due: ${row.due_date})` : '';
      const priority = row.priority ? ` [${row.priority}]` : '';
      // Same form as the day's stage tag, so the prompt can compare them.
      let stage = '';
      if (row.metadata) {
        try {
          const meta = JSON.parse(row.metadata);
          if (meta.stage) stage = ` ${stageTag(meta.stage)}`;
        } catch { /* ignore */ }
      }
      lines.push(`- [ ] ${row.title}${priority}${due}${stage}`);
    } else if (section.type === 'tasks-completed') {
      lines.push(formatCompletedTask(row));
    } else if (section.type === 'issues') {
      const source = row.source ? row.source.split('/')[0] : 'unknown';
      lines.push(`- [${source}] ${row.title}`);
    } else if (section.type === 'habits') {
      const category = row.category ? `[${row.category}] ` : '';
      lines.push(`- ${category}${row.title}`);
    } else {
      lines.push(`- ${JSON.stringify(row)}`);
    }
  }

  return lines.join('\n');
}

/** Rules that keep the suggestions to facts in the data, the plan date, and the day's stage. */
export function groundRules({ planDate, stageInfo }) {
  return `   Ground rules:
   - State only facts that appear in the data above. Don't infer a room's condition, a guest's movements or a deadline that the data doesn't state.
   - Decide who arrives at or leaves a rented room on ${planDate} from the booking's arrival and checkout dates, compared with ${planDate}, not from a calendar event's title. Any "today" in the context means the day it was generated, not ${planDate}.
   - Weekly, monthly and quarterly goals are not tasks. Before suggesting one, look for its task in the lists above:
     - If it's under Recently Completed Tasks, it's done (tasks with an open copy are left out of that list): don't suggest it.
     - If its open task has a stage tag other than ${stageInfo.tag}, leave it for a day of that stage. The only exception is a deadline on ${planDate} that would be missed by waiting; an overdue task can wait for its stage. A task with no stage tag can go on any day.
     - If neither list has a matching task, you can't tell whether it's done. Suggest it only if it fits a ${stageInfo.name} day, and phrase it as checking on the goal, not as doing it.`;
}

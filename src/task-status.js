// Task status for the Edit Task page (issue #800). An Obsidian
// Tasks line carries its status in the checkbox:
//
//   - [ ] Todo
//   - [/] In Progress
//   - [x] Completed  (with a ✅ done date)
//   - [-] Canceled   (with a ❌ cancelled date)
//
// Pure string work so the rules can be unit tested without the web server.

export const TASK_STATUSES = [
  { value: 'todo', box: ' ', label: 'Todo', icon: 'fa-regular fa-square' },
  { value: 'in_progress', box: '/', label: 'In Progress', icon: 'fas fa-hourglass-half' },
  { value: 'done', box: 'x', label: 'Completed', icon: 'fas fa-check' },
  { value: 'cancelled', box: '-', label: 'Canceled', icon: 'fas fa-ban' },
];

const BY_VALUE = new Map(TASK_STATUSES.map(s => [s.value, s]));

// Any task line the page can edit, including one inside a blockquote or callout
export const EDITABLE_TASK_LINE = /^(?:\s*>)*\s*- \[([ xX/-])\]/;

const DONE_DATE = /✅\s*(\d{4}-\d{2}-\d{2})/;
const CANCELLED_DATE = /❌\s*(\d{4}-\d{2}-\d{2})/;

/**
 * The status of a task line, or null when the line isn't a task line.
 * @param {string} line
 * @returns {'todo'|'in_progress'|'done'|'cancelled'|null}
 */
export function taskStatusOfLine(line) {
  const match = String(line ?? '').match(EDITABLE_TASK_LINE);
  if (!match) return null;
  const box = match[1].toLowerCase();
  return TASK_STATUSES.find(s => s.box === box).value;
}

/**
 * The status an edit asks for. `status` wins when given. Older callers (an
 * Edit Task tab loaded before the picker existed) send only `completed`:
 * true means Completed, and false unticks a Completed task but leaves an
 * In Progress or Canceled one as it is, since that tab couldn't show those.
 * @param {{status?: string, completed?: boolean|string}} request
 * @param {string|null} currentStatus - the line's status now
 * @returns {string|null} a status value, or null when `status` isn't one
 */
export function requestedTaskStatus({ status, completed } = {}, currentStatus = null) {
  if (status !== undefined && status !== null && status !== '') {
    return BY_VALUE.has(status) ? status : null;
  }
  if (completed === true || completed === 'true') return 'done';
  return currentStatus === 'in_progress' || currentStatus === 'cancelled' ? currentStatus : 'todo';
}

/** The checkbox for a status, such as "[x]". */
export function checkboxForStatus(status) {
  const entry = BY_VALUE.get(status);
  if (!entry) throw new Error(`Unknown task status: ${status}`);
  return `[${entry.box}]`;
}

/**
 * The closing date a line should carry for a status: ✅ for Completed and
 * ❌ for Canceled, keeping the date already on the line and otherwise using
 * today. Todo and In Progress carry neither, so leaving Completed or Canceled
 * drops that date.
 * @returns {string} the token, such as "✅ 2026-12-15", or ''
 */
export function closingDateToken(status, originalLine, today) {
  if (status === 'done') {
    const existing = String(originalLine ?? '').match(DONE_DATE);
    return `✅ ${existing ? existing[1] : today}`;
  }
  if (status === 'cancelled') {
    const existing = String(originalLine ?? '').match(CANCELLED_DATE);
    return `❌ ${existing ? existing[1] : today}`;
  }
  return '';
}

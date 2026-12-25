/**
 * add_duet_note: lets Claude Duet, the user's assistant outside Today, keep
 * the day's plan current while the user talks to it somewhere else.
 *
 * A note is a "### HH:MM" entry in the plan's "Claude Duet" block, which has
 * the same markers and the same writer as a role's report
 * (plugins/roles/block-writer.js), so the chief of staff, the planning
 * context and the web view already know how to read it.
 *
 * Notes are the assistant's words, never the user's. Roles act on the user's
 * "-> role:" reply lines wherever they stand in the plan, and the web view
 * runs some code it finds in Markdown, so a note may hold neither.
 */

import path from 'path';
import { getAbsoluteVaultPath } from '../config.js';
import { getConfiguredTimezone } from '../date-utils.js';
import { jsonResult, errorResult } from '../mcp-safeguards.js';
import { DUET_BLOCK } from '../diary-role-blocks.js';
import { appendRoleReport, rolesPluginEnabled, MAX_REPORT_LENGTH } from '../../plugins/roles/block-writer.js';
import { minimalDailyPlan, rolePlanFile } from '../../plugins/roles/plan-file.js';

/** A line without the quote, list and emphasis marks in front of it. */
function bareLine(line) {
  return line.replace(/^(?:\s|>|[-*+]\s|\d+[.)]\s|[*_~]+(?=\S))+/, '');
}

/**
 * Why a note can't be written, or null. Empty text, the length limit and
 * ROLE:/TODAY: markers are left to appendRoleReport.
 */
export function noteProblem(text) {
  if (text.includes('$=')) {
    return 'A note may not contain "$=", which the web view runs as code';
  }
  // Not only at the start of a line: the web view finds query blocks anywhere.
  if (text.includes('```') || /^(?:\s|>|[-*+]\s|\d+[.)]\s)*~~~/m.test(text)) {
    return 'A note may not have code blocks';
  }
  if (text.includes('<!--')) {
    return 'A note may not contain HTML comments, which can hide the rest of the plan';
  }
  for (const line of text.split('\n')) {
    const bare = bareLine(line);
    if (/^(?:->|→|-&gt;|&rarr;)/.test(bare)) {
      return 'A note may not have a line that starts with an arrow: roles read "-> role:" as the user\'s own word. ' +
        'Pass on something the user wrote to a role with reply_to_role instead';
    }
    if (/^\[(?:[^\]\w]|[xX])\](?:\s|$)/.test(bare)) {
      return 'A note may not have checkboxes. Add a task with create_task instead';
    }
    if (/^#{1,6}(?:\s|$)/.test(bare)) {
      return 'A note may not have headings, which would split the entry';
    }
    if (/^<(?:[!?/]|[a-z][a-z0-9-]*(?:[\s/>]|$))/i.test(bare)) {
      return 'A note may not start a line with an HTML tag. Write it in Markdown';
    }
  }
  return null;
}

async function addDuetNote(args, ctx) {
  const enabled = ctx.rolesEnabled || rolesPluginEnabled;
  if (!enabled()) return errorResult('The roles plugin is not enabled, so nothing reads notes in the plan. Nothing was written.');

  if (typeof args.text !== 'string') return errorResult('text is required: the note to add');
  const text = args.text.replace(/\r\n?/g, '\n').trim();
  const problem = noteProblem(text);
  if (problem) return errorResult(`${problem}. Nothing was written.`);

  // One reading of the clock, so a note at midnight can't get one day's file
  // and the other day's time.
  const tz = getConfiguredTimezone();
  const now = ctx.now ? ctx.now() : new Date();
  const date = now.toLocaleDateString('en-CA', { timeZone: tz });
  const time = now.toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' });

  const vaultPath = getAbsoluteVaultPath();
  const file = rolePlanFile(vaultPath, date);
  const written = appendRoleReport(file, DUET_BLOCK, text, {
    time,
    initialContent: minimalDailyPlan(date),
    skipRepeat: true,
  });
  if (!written.ok) return errorResult(`${written.error}. Nothing was written.`);

  return jsonResult({
    date,
    time: written.repeated ? null : time,
    file: path.relative(vaultPath, file),
    written: !written.repeated,
    created_plan: written.createdFile,
    user_timezone: tz,
  }, written.repeated
    ? 'The latest Claude Duet note in today\'s plan already says exactly this, so nothing was added.'
    : `Added a note to the Claude Duet block in today's plan at ${time}. The chief of staff reads it on its next run.`);
}

export const tools = [
  {
    name: 'add_duet_note',
    kind: 'write',
    pluginType: 'utility',
    description: 'Add a timestamped note to the "Claude Duet" block in today\'s daily plan. Use it whenever something the user\'s ' +
      'chief of staff should know is decided, done or changed in a conversation outside Today: one short note per change, at any time of day. ' +
      'Notes are read as the assistant\'s account, not as the user\'s own words, so say where each fact comes from ' +
      '("Jo said in chat that...", "the airline\'s email says..."). Earlier notes can\'t be changed: to correct one, add a new note that says so. ' +
      `Plain Markdown, up to ${MAX_REPORT_LENGTH} characters, lead with the point. No headings, checkboxes, code blocks, HTML, or lines ` +
      'that start with an arrow. To-dos go in with create_task, and a message the user wrote to a role goes through reply_to_role.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note, in Markdown. The time is added for you.' },
      },
      required: ['text'],
    },
    handler: addDuetNote,
  },
];

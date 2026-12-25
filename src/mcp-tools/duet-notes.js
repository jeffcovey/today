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
import { jsonResult, errorResult } from '../mcp-safeguards.js';
import { DUET_BLOCK } from '../diary-role-blocks.js';
import { appendRoleReport, localTime, rolesPluginEnabled, MAX_REPORT_LENGTH } from '../../plugins/roles/block-writer.js';
import { minimalDailyPlan, rolePlanFile, rolesTimezone, todayDateString } from '../../plugins/roles/plan-file.js';

/** The same note again within this time is a retry, not news. */
const RETRY_MINUTES = 10;

// An arrow before the line's first letter or digit: "->" with any dash, or a
// character from Unicode's arrow blocks (not the ones around them: ⭐, ➕).
const LEADING_ARROW = /^[^\p{L}\p{N}]*?(?:[=\p{Dash}]>|[\u2190-\u21ff\u2794\u2798-\u27af\u27b1-\u27be\u27f0-\u27ff\u2900-\u297f\u2b00-\u2b11\u2b30-\u2b4f\u2b5a-\u2bb8\u{1f800}-\u{1f8ff}])/u;

/** What a reader sees of the text: no invisible characters, no backslash escapes. */
function asRead(text) {
  return text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/** A line without the list and emphasis marks in front of it. */
function bareLine(line) {
  return line.replace(/^(?:\s|[-*+]\s|\d+[.)]\s|[*_~]+(?=\S))+/, '');
}

/**
 * Why a note can't be written, or null. Empty text is left to
 * appendRoleReport. The checks refuse rather than escape: the plan is
 * read raw by roles, as Markdown by Obsidian and as HTML by the web view, and
 * the web view neither sanitizes tags nor leaves queries unrun.
 */
export function noteProblem(text) {
  const read = asRead(text);
  if (/\$=|=this\./.test(read)) {
    return 'A note may not contain "$=" or "=this.", which the web view runs as queries';
  }
  if (read.includes('%%')) {
    return 'A note may not contain "%%", which hides the text after it in Obsidian';
  }
  // Anywhere, as the web view finds query blocks in the middle of a line too.
  if (/```|~~~/.test(read)) {
    return 'A note may not have code blocks';
  }
  // Any "<", since the web view removes some text, such as #topic/ tags, before
  // it looks for HTML: "< #topic/x b>" must not become a tag on the way.
  if (/<(?!https?:\/\/|mailto:)/i.test(read)) {
    return 'A note may not have "<", which can start an HTML tag or comment, except in a link like <https://...>. Write it in words';
  }
  if (/&(?:#\w+|[a-z][a-z0-9]*);/i.test(read)) {
    return 'A note may not have HTML character references. Type the character itself';
  }
  if (/(?:[(<[]|\]:)\s*<?(?:javascript|vbscript|data):(?=\S)/i.test(read)) {
    return 'A note may not have script or data links';
  }
  for (const line of read.split('\n')) {
    const bare = bareLine(line);
    if (bare.startsWith('>')) {
      return 'A note may not have quotes or callouts (lines that start with ">"), which the planning context leaves out. Quote inside a sentence instead';
    }
    if (LEADING_ARROW.test(bare)) {
      return 'A note may not have a line that starts with an arrow: roles read "-> role:" as the user\'s own word. ' +
        'Pass on something the user wrote to a role with reply_to_role instead';
    }
    if (/^\[(?:[^\]\w]|[xX])\](?:\s|$)/.test(bare)) {
      return 'A note may not have checkboxes. Add a task with create_task instead';
    }
    if (/^(?:#{1,6}(?:\s|$)|=+\s*$|-+\s*$)/.test(bare) || /^\s*([*_-])\s*(?:\1\s*){2,}$/.test(line)) {
      return 'A note may not have headings or rules (a line of only "-", "=", "*" or "_"), which would split the entry';
    }
    if (/^\s*\*\*Status:\*\*/i.test(line)) {
      return 'A note may not have a "**Status:**" line, which is how a role sets its status';
    }
  }
  return null;
}

async function addDuetNote(args, ctx) {
  const enabled = ctx.rolesEnabled || rolesPluginEnabled;
  if (!enabled()) return errorResult('The roles plugin is not enabled, so nothing reads notes in the plan. Nothing was written.');

  if (typeof args.text !== 'string') return errorResult('text is required: the note to add');
  const text = args.text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n').trim();
  // Before the checks, so none of them sees more than a note's worth of text.
  if (text.length > MAX_REPORT_LENGTH) {
    return errorResult(`The note is ${text.length} characters; the limit is ${MAX_REPORT_LENGTH}. Nothing was written.`);
  }
  const problem = noteProblem(text);
  if (problem) return errorResult(`${problem}. Nothing was written.`);

  // One reading of the clock, so a note at midnight can't get one day's file
  // and the other day's time.
  const now = ctx.now ? ctx.now() : new Date();
  const date = todayDateString(now);
  const time = localTime(now);

  const vaultPath = getAbsoluteVaultPath();
  const file = rolePlanFile(vaultPath, date);
  const written = appendRoleReport(file, DUET_BLOCK, text, {
    time,
    initialContent: minimalDailyPlan(date),
    skipRepeatMinutes: RETRY_MINUTES,
  });
  if (!written.ok) return errorResult(`${written.error}. Nothing was written.`);

  return jsonResult({
    date,
    time: written.repeated ? null : time,
    file: path.relative(vaultPath, file),
    written: !written.repeated,
    created_plan: written.createdFile,
    user_timezone: rolesTimezone(),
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
      `Plain Markdown, up to ${MAX_REPORT_LENGTH} characters, lead with the point. No headings, checkboxes, code blocks, HTML or "<" signs, "%%", ` +
      'lines that start with ">" (quote inside a sentence), or lines that start with an arrow. ' +
      'To-dos go in with create_task, and a message the user wrote to a role goes through reply_to_role.',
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

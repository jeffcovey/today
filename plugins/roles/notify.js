/**
 * Pushes the chief of staff's report to the user's phone when it has
 * something for them, with a link to the day's plan.
 *
 * Only the chief notifies, and only for the statuses in the plugin's
 * `notify_statuses` setting (by default needs-attention and blocked): the
 * chief runs several times a day, and an "OK, nothing new" ping each time
 * would teach the user to ignore them. Other roles report into the chief,
 * so their news reaches the user through the chief's entry.
 */

import fs from 'fs';
import path from 'path';
import { getAbsoluteVaultPath, getFullConfig, getPublicBaseUrl } from '../../src/config.js';
import { getDailyPlanRelativePath } from '../../src/plan-utils.js';
import { getPushoverSettings, sendPushover } from '../../src/pushover.js';
import { rolePlanDirectory } from './plan-file.js';

export const DEFAULT_NOTIFY_STATUSES = ['needs-attention', 'blocked'];

const STATUS_TITLES = {
  ok: 'OK',
  blocked: 'Blocked',
  'needs-attention': 'Needs attention',
  quiet: 'Quiet'
};

// The enabled source: one with `enabled = true`. A source without it (a stale
// or half-written one) is skipped, so its settings never apply.
function rolesSettings(config) {
  const sources = Object.values(config.plugins?.roles || {});
  return sources.find((source) => source?.enabled === true) || {};
}

const SMALL_WORDS = new Set(['of', 'and', 'the', 'for', 'to', 'in', 'on', 'a']);

/** "chief-of-staff" → "Chief of Staff": the role name in title case, small words kept lower case. */
export function roleDisplayName(role) {
  return role
    .split('-')
    .map((word, i) => (i > 0 && SMALL_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

export function chiefRoleName(config = getFullConfig()) {
  return rolesSettings(config).chief_role || 'chief-of-staff';
}

export function notifyStatuses(config = getFullConfig()) {
  const configured = rolesSettings(config).notify_statuses;
  return Array.isArray(configured) ? configured : DEFAULT_NOTIFY_STATUSES;
}

/** Whether this report should reach the user's phone. */
export function shouldNotify(role, status, config = getFullConfig()) {
  if (role !== chiefRoleName(config)) return false;
  if (!status) return false;
  return notifyStatuses(config).includes(status);
}

function plainLine(raw) {
  const line = raw.trim();
  // A line that is only a thematic break is markup, not text.
  if (/^([-*_])(\s*\1){2,}$/.test(line)) return '';
  return line
    // Line prefixes: quote and callout markers, headings, list items, checkboxes.
    .replace(/^(>\s*)+/, '')
    .replace(/^\[![^\]]*\][-+]?\s*/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '')
    .replace(/^\[[ xX-]\]\s+/, '')
    // Links keep their text: [text](url), [[Page|Alias]], [[Page]].
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[[^\]|]*\|([^\]]+)\]\]/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    // Emphasis and code marks go.
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|[^\w*])[*_](?=\S)([^*_]+?)[*_](?=$|[^\w*])/g, '$1$2')
    .trim();
}

// A whole or empty HTML comment: <!-- ... --> or CommonMark's <!-->.
const CLOSED_COMMENT = /<!--(?:>|[\s\S]*?-->)/g;

// Remove closed comments from one line, outside inline code spans: a marker
// inside backticks is text.
function stripInlineComments(line) {
  return line
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith('`') && part.endsWith('`') && part.length > 1 ? part : part.replace(CLOSED_COMMENT, '')))
    .join('');
}

/**
 * The report's lines with HTML comments taken out, read line by line the way
 * CommonMark does: a comment that starts a line and does not close on it is
 * an HTML block, and its lines are skipped up to the one with "-->"; a
 * comment within a line is removed only when it closes on that line; and
 * nothing inside a code span or fenced code block counts.
 */
function linesWithoutComments(text) {
  const out = [];
  let inComment = false;
  let fence = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inComment) {
      const close = line.indexOf('-->');
      if (close === -1) continue;
      inComment = false;
      out.push(stripInlineComments(line.slice(close + 3)));
      continue;
    }
    const fenceMark = line.match(/^(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMark && fenceMark[1][0] === fence[0] && fenceMark[1].length >= fence.length) fence = null;
      continue;
    }
    if (fenceMark) {
      fence = fenceMark[1];
      continue;
    }
    const stripped = stripInlineComments(line);
    if (/^<!--/.test(stripped)) {
      inComment = true;
      continue;
    }
    out.push(stripped);
  }
  return out;
}

/**
 * The notification text: the entry's first line that still has text once its
 * markdown is stripped. REPORTING.md puts the bold headline, the single most
 * important thing, first; a line of nothing but markup (a bare callout title,
 * a rule, a comment) is skipped. Markdown is stripped, since Pushover shows
 * it literally.
 */
export function reportHeadline(text) {
  const plain = linesWithoutComments(text).map(plainLine).find(Boolean) || '';
  // Cut by code point, not UTF-16 unit, so an emoji is never split in half.
  return Array.from(plain).slice(0, 1000).join('');
}

/**
 * Whether a send that did not go out should pass without a warning: Pushover
 * turned off, or never set up (neither key). A half setup (one key set) or a
 * failed send warns, so a misconfiguration is not silent.
 */
export function pushoverUnconfigured(settings = getPushoverSettings()) {
  return !settings.enabled || (!settings.userKey && !settings.apiToken);
}

// The web view's own test before it serves a file: a path relative to the
// vault that does not start with "..".
function insideVault(relative) {
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * The web view's URL for a date's plan, or null when there is no public URL
 * or the web view would refuse the path. The plans directory is placed
 * relative to the vault as written; only when that falls outside the vault
 * are real paths compared, for a vault reached through a symlink with
 * plans_directory given as the real path. The web view joins the URL path to
 * its vault path, which follows the symlink, so it serves that plan too.
 */
export function planUrl(dateStr, { base = getPublicBaseUrl(), vaultPath = getAbsoluteVaultPath(), config = getFullConfig() } = {}) {
  if (!base) return null;
  const directory = rolePlanDirectory(vaultPath, config);
  let relativeDirectory = path.relative(vaultPath, directory);
  if (!insideVault(relativeDirectory)) {
    const realVault = realPath(vaultPath);
    const realDirectory = realPath(directory);
    if (!realVault || !realDirectory) return null;
    relativeDirectory = path.relative(realVault, realDirectory);
    if (!insideVault(relativeDirectory)) return null;
  }
  const relative = getDailyPlanRelativePath(dateStr, relativeDirectory.split(path.sep).join('/') || '.');
  return `${base}/${relative.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * Send the notification if this report warrants one. Never throws: a failed
 * notification must not fail the report, which is already written.
 */
export async function notifyRoleReport({ role, status, text, date }, options = {}) {
  const { config = getFullConfig(), send = sendPushover, urlOptions } = options;
  if (!shouldNotify(role, status, config)) return { sent: false, reason: 'not a notifying report' };

  try {
    const message = reportHeadline(text);
    if (!message) return { sent: false, reason: 'no message' };
    const url = planUrl(date, { config, ...urlOptions });
    return await send({
      title: `${roleDisplayName(role)}: ${STATUS_TITLES[status] || status}`,
      message,
      ...(url ? { url, urlTitle: `Open the plan for ${date}` } : {})
    });
  } catch (error) {
    return { sent: false, reason: error.message };
  }
}

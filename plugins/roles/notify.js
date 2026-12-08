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
import { sendPushover } from '../../src/pushover.js';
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

/**
 * The notification text: the entry's bold headline, which REPORTING.md says
 * is the single most important thing. Falls back to the first non-empty line.
 * Markdown is stripped, since Pushover shows it literally.
 */
export function reportHeadline(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const bold = lines.find((line) => /^\*\*.+\*\*$/.test(line));
  const line = bold || lines[0] || '';
  const plain = line
    // Line prefixes: quote and callout markers, headings, list items, checkboxes.
    .replace(/^(>\s*)+/, '')
    .replace(/^\[![^\]]*\][-+]?\s*/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '')
    .replace(/^\[[ xX-]\]\s+/, '')
    // Inline markup: links keep their text; emphasis and code marks go.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|[^\w*])[*_](?=\S)([^*_]+?)[*_](?=$|[^\w*])/g, '$1$2')
    .trim();
  // Cut by code point, not UTF-16 unit, so an emoji is never split in half.
  return Array.from(plain).slice(0, 1000).join('');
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

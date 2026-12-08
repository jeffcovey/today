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
import { marked } from 'marked';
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

// Block tokens that hold no headline text: rules, HTML (comments included),
// code, tables, link definitions, blank space.
const SKIPPED_BLOCKS = new Set(['space', 'hr', 'html', 'code', 'table', 'def']);

// The text a reader sees in inline tokens: comments and checkboxes go, code
// spans, links and emphasis keep their text.
function inlineText(tokens = []) {
  return tokens.map((token) => {
    if (token.type === 'br') return '\n';
    // <br> in any spelling breaks the line, as on the page; other tags and
    // comments show nothing.
    if (token.type === 'html') return /^<\/?br\b[^>]*>$/i.test(token.text.trim()) ? '\n' : '';
    if (token.type === 'checkbox') return '';
    if (token.tokens) return inlineText(token.tokens);
    // Code spans are literal; plain text shows its entities decoded.
    return token.type === 'text' ? decodeEntities(token.text || '') : token.text || '';
  }).join('');
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', copy: '\u00a9',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d'
};

// The entities a report is likely to hold, as the browser shows them. marked
// already decodes numeric ones; an unknown name is left as written.
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    // Entity names are case-sensitive: &Lt; is not &lt;.
    return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : whole;
  });
}

// Obsidian syntax marked does not know: a callout's "[!type]-" title marker,
// and wikilinks, which keep their alias or page name.
function obsidianPlain(line) {
  return line
    .replace(/^\[![^\]]*\][-+]?\s*/, '')
    .replace(/\[\[[^\]|]*\|([^\]]+)\]\]/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .trim();
}

// The first line of text in these block tokens, in reading order, or ''.
function firstTextLine(tokens = []) {
  for (const token of tokens) {
    if (SKIPPED_BLOCKS.has(token.type)) continue;
    if (token.type === 'list') {
      for (const [i, item] of token.items.entries()) {
        const line = firstTextLine(item.tokens);
        if (!line) continue;
        // An ordered list's number is part of what the reader sees ("2026.").
        const start = token.start === '' || token.start == null ? 1 : Number(token.start);
        return token.ordered ? `${start + i}. ${line}` : line;
      }
      continue;
    }
    if (token.type === 'blockquote') {
      const line = firstTextLine(token.tokens);
      if (line) return line;
      continue;
    }
    // Paragraphs, headings and list-item text.
    const text = token.tokens ? inlineText(token.tokens) : token.text || '';
    const line = text.split('\n').map(obsidianPlain).find(Boolean);
    if (line) return line;
  }
  return '';
}

/**
 * The notification text: the first line of text the plan shows for this
 * entry. REPORTING.md puts the bold headline, the single most important
 * thing, first. The report is parsed with marked, the parser the web view
 * renders plans with, so comments, code, rules and callout titles are read
 * exactly as the page reads them, and only their text is kept: Pushover shows
 * markdown literally.
 */
export function reportHeadline(text) {
  let line = '';
  try {
    // Trimmed, as formatRoleEntry stores it, so the page and this read the same text.
    line = firstTextLine(marked.lexer(text.trim()));
  } catch {
    line = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  }
  // Cut by code point, not UTF-16 unit, so an emoji is never split in half.
  return Array.from(line).slice(0, 1000).join('');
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
    // A report the page shows no text for (all comments, say) still notifies:
    // a needs-attention report must never be dropped for want of a headline.
    const message = reportHeadline(text) || 'New report: open the plan to read it.';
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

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
import { fileURLToPath } from 'url';
import { marked } from 'marked';
import * as cheerio from 'cheerio';
import { getAbsoluteVaultPath, getFullConfig, getPublicBaseUrl } from '../../src/config.js';
import { getDailyPlanRelativePath } from '../../src/plan-utils.js';
import { getPushoverSettings, sendPushover } from '../../src/pushover.js';
import { replaceTagsWithEmojis } from '../../src/tag-emoji-mappings.js';
import { rolePlanDirectory } from './plan-file.js';
import { ROLE_STATUSES } from './block-writer.js';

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

/**
 * What is wrong with the notify_statuses setting, or null. A typo would
 * otherwise turn notifications off without a word.
 */
export function notifyStatusesProblem(config = getFullConfig()) {
  const configured = rolesSettings(config).notify_statuses;
  if (configured === undefined) return null;
  if (!Array.isArray(configured)) return `notify_statuses is not a list, so the default (${DEFAULT_NOTIFY_STATUSES.join(', ')}) is used`;
  const unknown = configured.filter((status) => !ROLE_STATUSES.includes(status));
  return unknown.length ? `notify_statuses has unknown statuses: ${unknown.join(', ')} (known: ${ROLE_STATUSES.join(', ')})` : null;
}

/** Whether this report should reach the user's phone. */
export function shouldNotify(role, status, config = getFullConfig()) {
  if (role !== chiefRoleName(config)) return false;
  if (!status) return false;
  return notifyStatuses(config).includes(status);
}

// Block tokens that never supply the headline: rules, code, tables, link
// definitions, blank space, and raw HTML blocks. Reports are markdown the
// chief writes; rendering arbitrary raw HTML faithfully is out of scope, and a
// report with no other text still notifies, with the generic message.
const SKIPPED_BLOCKS = new Set(['space', 'hr', 'html', 'code', 'table', 'def', 'checkbox']);

// The text a reader sees in inline tokens: render them with marked, as the
// page does, and read the HTML as a browser would (cheerio), so entities,
// <br> in any form, comments and tags come out exactly as the page shows
// them. Line breaks are kept as newlines.
function inlineText(tokens = []) {
  return htmlText(marked.Parser.parseInline(tokens));
}

const HIDDEN_ELEMENTS = 'script, style, template, noscript, title, iframe, object, [hidden]';

const BLOCK_ELEMENTS = 'address, article, aside, blockquote, details, dd, div, dl, dt, fieldset, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, tr, ul';

function htmlText(html) {
  // Loaded as a fragment with no wrapper, so a stray closing tag in the
  // report cannot end it early. Content the page never shows is removed.
  const $ = cheerio.load(html, null, false);
  $(HIDDEN_ELEMENTS).remove();
  $('[style]').filter((_, el) => /display\s*:\s*none/i.test($(el).attr('style'))).remove();
  $('br').replaceWith('\n');
  // Block elements sit on their own lines; table cells are spaced apart.
  $(BLOCK_ELEMENTS).before('\n').after('\n');
  $('td, th').after(' ');
  return $.root().text();
}

// Wikilinks and embeds as the web view's convertWikiLinks turns them into
// markdown before rendering: an embed becomes an image (no text), and a link
// shows its alias, or else the last part of its path without the #section.
function convertWikiLinks(markdown) {
  return markdown
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (match, target, alt) => `![${alt || target.split('/').pop()}](#)`)
    .replace(/\[\[([^\]|#]+)(#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (match, link, section, text) => `[${text || link.split('/').pop()}](#)`);
}

// The callout types the web view turns into a titled callout. Only these, and
// only on a blockquote's first line; any other "[!x]" shows as written.
const CALLOUT = /^\[!(note|info|todo|abstract|summary|tldr|success|check|done|tip|hint|important|question|help|faq|warning|caution|attention|failure|fail|missing|danger|error|bug|example|quote|cite)\]([-+]?)\s*(.*)$/i;

// A callout's heading as the page shows it: the rest of its first paragraph
// (the title, or lines the paragraph runs on to), or else its type
// ("Warning"). The heading comes first, and the body of a collapsed one is
// hidden, so the heading is what the reader sees first.
function calloutHeading(lines) {
  const match = lines[0].trim().match(CALLOUT);
  if (!match) return null;
  const type = match[1].toLowerCase();
  return [match[3], ...lines.slice(1)].map((l) => l.trim()).find(Boolean)
    || type.charAt(0).toUpperCase() + type.slice(1);
}

// The first line of text in these block tokens, in reading order, or ''.
function firstTextLine(tokens = [], { inCallout = false } = {}) {
  for (const [index, token] of tokens.entries()) {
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
      const line = firstTextLine(token.tokens, { inCallout: true });
      if (line) return line;
      continue;
    }
    // Paragraphs, headings and list-item text.
    const text = token.tokens ? inlineText(token.tokens) : token.text || '';
    const lines = text.split('\n');
    // The page makes a callout only of a blockquote that opens with a paragraph.
    const heading = inCallout && index === 0 && token.type === 'paragraph' ? calloutHeading(lines) : null;
    if (heading) return heading;
    const line = lines.map((l) => l.trim()).find(Boolean);
    if (line) return line;
  }
  return '';
}

/**
 * The notification text: the first line of text the plan shows for this
 * entry. REPORTING.md puts the bold headline, the single most important
 * thing, first. The report is parsed with marked, the parser the web view
 * renders plans with, and only text is kept: Pushover shows markdown
 * literally. Tags, wikilinks and callout headings are read as the page shows
 * them; code blocks, tables and rules never supply the headline. Raw HTML
 * blocks, including a line that starts with a comment, are skipped even where
 * the page shows their text: reports are markdown, and rendering raw HTML
 * faithfully is out of scope.
 */
export function reportHeadline(text) {
  let line = '';
  try {
    // Trimmed, as formatRoleEntry stores it, so the page and this read the same text.
    // Tags, then wikilinks, in the web view's order before it renders.
    line = firstTextLine(marked.lexer(convertWikiLinks(replaceTagsWithEmojis(text.trim()))));
  } catch {
    line = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  }
  return cutHeadline(line);
}

// Pushover rejects a message over 1024 characters, so a headline is held to
// HEADLINE_LIMIT code points. It is cut between graphemes, so no emoji (a
// flag, a skin tone, a family) is split, and a cut one ends with "…".
export const HEADLINE_LIMIT = 1000;

function cutHeadline(line) {
  if (Array.from(line).length <= HEADLINE_LIMIT) return line;
  let kept = '';
  let length = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)) {
    const size = Array.from(segment).length;
    if (length + size > HEADLINE_LIMIT - 1) break;
    kept += segment;
    length += size;
  }
  return `${kept.trimEnd()}…`;
}

const PUSHOVER_KEYS = ['TODAY_PUSHOVER_USER_KEY', 'TODAY_PUSHOVER_API_TOKEN'];
const ENV_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');

/**
 * bin/today and the scheduler run under `dotenvx run`, which puts the
 * TODAY_PUSHOVER_* keys in the environment. Run any other way (by hand, or
 * from a shell not started through bin/today), this reads them from the
 * encrypted .env, as src/inbox-api.js does, so a set-up user is not taken for
 * one who never set Pushover up. Only the two Pushover keys are taken, and
 * only when neither is in the environment (an empty one counts as set): .env
 * is read into a separate object, so nothing else in it (VAULT_PATH,
 * TODAY_CONFIG…) changes this run. A key that cannot be decrypted (no
 * .env.keys or DOTENV_PRIVATE_KEY here) is left out. Returns a problem to
 * warn about, or null.
 */
export async function loadPushoverKeys({ envPath = ENV_PATH, env = process.env } = {}) {
  const undecryptedMessage = (where) => `the Pushover keys in ${where} could not be decrypted here (no .env.keys or DOTENV_PRIVATE_KEY); run through bin/today`;
  // `dotenvx run` that could not decrypt leaves the ciphertext in the
  // environment: never send it as a key.
  const leftEncrypted = PUSHOVER_KEYS.filter((key) => String(env[key] || '').startsWith('encrypted:'));
  if (leftEncrypted.length) {
    for (const key of leftEncrypted) delete env[key];
    return undecryptedMessage('the environment');
  }
  if (PUSHOVER_KEYS.some((key) => key in env) || !fs.existsSync(envPath)) return null;
  // dotenvx looks for the private key in the object it fills, so a
  // DOTENV_PRIVATE_KEY* from the environment is passed through; the keys file
  // beside .env is named outright.
  const fromFile = Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('DOTENV_PRIVATE_KEY')));
  try {
    const dotenvx = await import('@dotenvx/dotenvx');
    dotenvx.default.config({
      path: envPath, quiet: true, processEnv: fromFile,
      envKeysFile: path.join(path.dirname(envPath), '.env.keys'),
      ignore: ['MISSING_PRIVATE_KEY', 'DECRYPTION_FAILED']
    });
  } catch {
    return `could not read the Pushover keys from ${path.basename(envPath)}`;
  }
  let undecrypted = false;
  for (const key of PUSHOVER_KEYS) {
    const value = fromFile[key];
    if (!value) continue;
    if (value.startsWith('encrypted:')) undecrypted = true;
    else env[key] = value;
  }
  return undecrypted ? undecryptedMessage(path.basename(envPath)) : null;
}

/**
 * Whether this report would send a push: a notifying report of the chief's,
 * with Pushover not turned off. Never throws.
 */
export function wouldNotify(role, status, config = getFullConfig()) {
  try {
    return shouldNotify(role, status, config) && getPushoverSettings().enabled;
  } catch {
    return false;
  }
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
    // A report with no headline line (no text, or text only in raw HTML
    // blocks, which are skipped) still notifies:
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

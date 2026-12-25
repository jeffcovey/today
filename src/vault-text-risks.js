/**
 * What a tool may not add to a vault file on behalf of a remote client.
 *
 * The web view runs some of what it finds in Markdown (dataviewjs blocks,
 * inline `$=` queries, task queries "by function") and doesn't sanitize HTML,
 * and roles take "-> role:" lines and their own blocks in plans as orders.
 * People put such things in their vault by hand, so a file may hold them, and
 * an edit may work around them or take them out whole. It may not add or
 * change one. Links need no check: the web view's link renderers keep an
 * address or title inside its attribute and don't link to scripts.
 */

import { parseFrontmatter } from './frontmatter.js';
import { replaceTagsWithEmojis } from './tag-emoji-mappings.js';

// After "<", a comparison may follow: a digit, or a space and then a word. Not
// a space and then a tag or emoji, since the web view takes some of those out.
// Tags that only format, and only without attributes.
const PLAIN_TAG = '\\/?(?:b|br|code|del|details|em|hr|i|ins|kbd|li|mark|ol|p|small|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul)\\s*\\/?>';
const PLAIN_COMMENT = '!-- (?!\\s*(?:ROLE|TODAY):)(?:[^<>-]|-(?!-))*? -->';
const HTML_START = `<(?!https?:\\/\\/|mailto:|=?\\s*(?:[\\d$]|$)|=?\\s+[\\p{L}("\'-]|${PLAIN_TAG}|${PLAIN_COMMENT})`;
// An element that holds code or raw text runs to its closing tag; any other
// HTML runs to the next blank line, where Markdown takes over again. The whole
// stretch is one item, so no part of it can be rewritten.
const HTML = new RegExp(`${HTML_START}(?:(script|style|pre|textarea|svg|iframe)\\b[\\s\\S]*?(?:<\\/\\1\\s*>|$(?![\\s\\S]))|[\\s\\S]*?(?=\\n[^\\S\\n]*\\n|$(?![\\s\\S])))`, 'giu');

const KINDS = [
  { what: 'an HTML tag, comment marker or "<" that could start one', pattern: HTML },
  { what: 'a dataviewjs block, which the web view runs as code', pattern: /```\s*dataviewjs[\s\S]*?(?:```|$(?![\s\S]))/gi },
  { what: 'an inline query ("$=" or "=this."), which the web view runs', pattern: /\$=[^`]*`?|=this\.[\w.]*/g },
  { what: 'a task query "by function", which the web view runs as code', pattern: /^(?:[^\S\n]|>|&gt;)*(?:filter|sort|group)\s+by\s+function\b.*$/gim },
  { what: 'a line that starts with "-> name:", which roles read as the user\'s own reply', pattern: /^(?:[^\S\n]|[>*+-])*?(?:->|→)[^\S\n]*[a-z0-9][a-z0-9-]*[^\S\n]*:.*$/gim },
];

/**
 * The forms in which the web view looks for code: the text itself, the text
 * once it has taken #topic/ and #stage/ tags out, and the front matter's
 * values, which it prints unescaped with their YAML escapes resolved.
 */
function viewsOf(text) {
  const values = [];
  const seen = new Set(); // YAML aliases can repeat a value, or put it inside itself.
  const collect = value => {
    if (typeof value === 'string') values.push(value);
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      values.push(key);
      collect(item);
    }
  };
  collect(parseFrontmatter(text).properties);
  return [text, replaceTagsWithEmojis(text), values.join('\n\n'), replaceTagsWithEmojis(values.join('\n\n'))];
}

/** The first item of `after` that `before` doesn't have as often. */
function firstAdded(before, after) {
  const left = new Map();
  for (const item of before || []) left.set(item, (left.get(item) || 0) + 1);
  for (const item of after || []) {
    const count = left.get(item) || 0;
    if (count === 0) return item;
    left.set(item, count - 1);
  }
  return null;
}

/** Every role block as it stands, markers and heading included. */
function roleBlocks(text) {
  return (text.match(/<!--\s*ROLE:([a-z0-9-]+):START\s*-->[\s\S]*?<!--\s*ROLE:\1:END\s*-->/gi) || []).join('\n');
}

/** Why changing `before` into `after` isn't allowed, or null. */
export function addedRisk(before, after) {
  if (roleBlocks(before) !== roleBlocks(after)) {
    return 'Role blocks can\'t be changed this way: roles write their own, and the user\'s replies go in with reply_to_role';
  }
  const beforeViews = viewsOf(before);
  const afterViews = viewsOf(after);
  for (const { what, pattern } of KINDS) {
    for (const [index, view] of afterViews.entries()) {
      const added = firstAdded(beforeViews[index].match(pattern), view.match(pattern));
      if (added === null) continue;
      const shown = added.trim().replace(/\s+/g, ' ');
      return `The new text may not add or change ${what}: ${shown.length > 60 ? `${shown.slice(0, 60)}…` : shown}`;
    }
  }
  return null;
}

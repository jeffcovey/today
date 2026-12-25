/**
 * What a tool may not add to a vault file on behalf of a remote client.
 *
 * The web view runs some of what it finds in Markdown (dataviewjs blocks,
 * inline `$=` queries, task queries "by function") and doesn't sanitize HTML,
 * and roles take "-> role:" lines and their own blocks in plans as orders.
 * People put such things in their vault by hand, so a file may hold them, and
 * an edit may move past or remove them. It may not add or change one.
 */

import { extractRoleBlocks } from './diary-role-blocks.js';

// Tags that only format, and only without attributes.
const PLAIN_TAG = '\\/?(?:b|br|code|del|details|em|hr|i|ins|kbd|li|mark|ol|p|s|small|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul)\\s*\\/?>';
const PLAIN_COMMENT = '!-- (?!\\s*(?:ROLE|TODAY):)(?:[^<>-]|-(?!-))*? -->';
const HTML = new RegExp(`<(?!https?:\\/\\/|mailto:|[\\s\\d]|=(?!this\\.)|$|${PLAIN_TAG}|${PLAIN_COMMENT})[^>]*>?`, 'gi');

const KINDS = [
  { what: 'an HTML tag, comment marker or "<" that could start one', find: text => text.match(HTML) },
  { what: 'a dataviewjs block, which the web view runs as code', find: text => text.match(/```\s*dataviewjs[\s\S]*?(?:```|$)/gi) },
  { what: 'an inline query ("$=" or "=this."), which the web view runs', find: text => text.match(/\$=[^`\n]*|=this\.[\w.]*/g) },
  { what: 'a task query "by function", which the web view runs as code', find: text => text.match(/^.*\bby\s+function\b.*$/gim) },
  { what: 'a link with a script or a stray quote in it', find: riskyLinks },
  { what: 'a line that starts with "-> name:", which roles read as the user\'s own reply', find: text => text.match(/^[ \t>*+-]*?(?:->|→)[ \t]*[a-z0-9][a-z0-9-]*\s*:.*$/gim) },
];

function riskyLinks(text) {
  return (text.match(/\]\([^)\n]*\)?/g) || []).filter(link =>
    /^\]\(\s*<?\s*(?:javascript|vbscript|data):/i.test(link) ||
    (link.includes('"') && !/^\]\([^\s"]*(?:\s+"[^"=]*")?\)$/.test(link)));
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

/** Why changing `before` into `after` isn't allowed, or null. */
export function addedRisk(before, after) {
  const blocks = text => JSON.stringify(extractRoleBlocks(text).blocks);
  if (blocks(before) !== blocks(after)) {
    return 'Role blocks can\'t be changed this way: roles write their own, and the user\'s replies go in with reply_to_role';
  }
  for (const { what, find } of KINDS) {
    const added = firstAdded(find(before), find(after));
    if (added !== null) {
      const shown = added.trim().replace(/\s+/g, ' ');
      return `The new text may not add ${what}: ${shown.length > 60 ? `${shown.slice(0, 60)}…` : shown}`;
    }
  }
  return null;
}

/**
 * What a tool may not add to a vault file on behalf of a remote client.
 *
 * The web view runs some of what it finds in Markdown (dataviewjs blocks,
 * inline `$=` queries, task queries "by function") and doesn't sanitize HTML,
 * and roles take "-> role:" lines and their own blocks in plans as orders.
 * People put such things in their vault by hand, so a file may hold them, and
 * an edit may work around them or take them out whole. It may not add or
 * change one. [Text](address) links need no check: the web view's link
 * renderers keep an address or title inside its attribute and don't link to
 * scripts. An address in <...> can't be added, nor HTML to a task, even as
 * code, because task lists show a task's text without reading it as Markdown.
 */

import { marked } from 'marked';
import { parseFrontmatter } from './frontmatter.js';
import { replaceTagsWithEmojis } from './tag-emoji-mappings.js';

// Tags that only format, and only without attributes.
const PLAIN_TAG = '\\/?(?:b|br|code|del|details|em|hr|i|ins|kbd|li|mark|ol|p|small|strong|sub|summary|sup|table|tbody|td|th|thead|tr|u|ul)\\s*\\/?>';
// Not the markers that plugins look for, such as TODAY:x:START or /TODAY_FOCUS.
const PLAIN_COMMENT = '!-- (?!\\s*(?:\\/|(?:ROLE|TODAY):|\\w*_|\\w+:(?:START|END)\\b))(?:[^<>-]|-(?!-))*? -->';
// <https://...> is a link to Markdown, but a tag named "https:" with whatever
// attributes follow to anything that reads the text as HTML, as task lists do.
// It is an item of its own, wrapped lines included, so the text around an old
// one can change.
const ADDRESS = '(?:https?:|mailto:|[\\w.+-]+@)(?:[^<>\\n]|\\n(?![^\\S\\n]*\\n))*>?';
// "<" with a space or digit after it is a comparison: nothing the web view
// takes out of a line, such as a tag or a date, takes a space along.
const HTML_START = `<(?!${ADDRESS}|[\\s\\d$]|=[\\s\\d]|$|${PLAIN_TAG}|${PLAIN_COMMENT})`;
// A comment runs to its end, and an element that holds code or raw text to its
// closing tag; any other HTML runs to the next blank line, where Markdown takes over again. The whole
// stretch is one item, so no part of it can be rewritten.
const HTML = new RegExp(`${HTML_START}(?:(script|style|pre|textarea|svg|iframe)\\b[\\s\\S]*?(?:<\\/\\1\\s*>|$(?![\\s\\S]))|!--[\\s\\S]*?(?:-->|$(?![\\s\\S]))|[\\s\\S]*?(?=\\n[^\\S\\n]*\\n|$(?![\\s\\S])))`, 'giu');

// Line breaks to some readers and spaces to others, so a line could look
// harmless here and run on elsewhere.
const ODD_BREAKS = /\r(?!\n)|[\v\f\u0085\u2028\u2029]/g;

const BRACKETED = new RegExp(`<${ADDRESS}`, 'giu');

const KINDS = [
  { what: 'an HTML tag, comment marker or "<" that could start one', pattern: HTML },
  { what: 'an address in <...> (write it without them)', pattern: BRACKETED },
  { what: 'a task with HTML in it, even as code, since task lists don\'t read Markdown', find: tasksWithHtml },
  { what: 'a dataviewjs block, which the web view runs as code', pattern: /```\s*dataviewjs[\s\S]*?(?:```|$(?![\s\S]))/gi },
  { what: 'an inline query ("$=" or "=this."), which the web view runs', pattern: /(?:`[^\S\n]*)?\$=[^`]*`?|=this\.[\w.]*/g },
  { what: 'a task query "by function", which the web view runs as code', pattern: /^(?:[^\S\n]|>|&gt;)*(?:filter|sort|group)\s+by\s+function\b.*$/gim },
  { what: 'a line that starts with "-> name:", which roles read as the user\'s own reply', find: replyLines },
];

/** The HTML and addresses in task lines. An empty task may take the next line. */
function tasksWithHtml(text) {
  const lines = text.split('\n');
  return lines.flatMap((line, index) => {
    const task = /^[\s>]*[-*+]\s+\[[^\]]\](.*)$/.exec(line)?.[1];
    if (task === undefined) return [];
    const shown = task.trim() ? task : lines[index + 1] || '';
    return [...(shown.match(HTML) || []), ...(shown.match(BRACKETED) || [])];
  });
}

// Roles read plans as text, so the name may be in bold, or a title like "Chief
// of Staff". A sentence or a clock time after an arrow is neither.
const REPLY = /^(?:\s|[>*+-]|\d+[.)])*?(?:->|→)\s*[*_`]*(?!\d+:)(?:[\p{L}\d][\p{L}\d-]*|\p{Lu}[\p{L}-]*(?: (?:of|the|and|\p{Lu}[\p{L}-]*)){1,4})[*_`]*\s*:/u;

function replyLines(text) {
  return text.split('\n').filter(line => REPLY.test(line.replace(/\p{Cf}/gu, '')));
}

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
  // Every kind of line break as \n, which also keeps the line patterns quick.
  return [text, replaceTagsWithEmojis(text), values.join('\n\n'), replaceTagsWithEmojis(values.join('\n\n'))]
    .map(view => view.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n'));
}

/**
 * The HTML that Markdown would let through. A "<" that was safe in a code
 * span or block comes alive when an edit takes the backticks around it away.
 */
function liveHtml(text) {
  const found = [];
  marked.walkTokens(marked.lexer(text), token => {
    if (token.type === 'html') found.push(...(token.raw.trim().match(HTML) || []));
  });
  return found;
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
  if (firstAdded(before.match(ODD_BREAKS), after.match(ODD_BREAKS)) !== null) {
    return 'The new text may not add form feeds or other unusual line breaks, which not every reader takes for one';
  }
  const beforeViews = viewsOf(before);
  const afterViews = viewsOf(after);
  for (const { what, pattern, find = text => text.match(pattern) } of KINDS) {
    for (const [index, view] of afterViews.entries()) {
      const added = firstAdded(find(beforeViews[index]), find(view));
      if (added === null) continue;
      const shown = added.trim().replace(/\s+/g, ' ');
      return `The new text may not add or change ${what}: ${shown.length > 60 ? `${shown.slice(0, 60)}…` : shown}`;
    }
  }
  // Without a risky "<" there is no HTML to bring to life. The front matter
  // comes off first, then the tags, in the web view's own order.
  if (afterViews.some(view => view.match(HTML))) {
    const bodies = [before, after].map(text => parseFrontmatter(text).contentWithoutFrontmatter);
    for (const view of [body => body, replaceTagsWithEmojis]) {
      const added = firstAdded(...bodies.map(body => liveHtml(view(body))));
      if (added !== null) return `The edit would turn text shown as code into HTML: ${added.slice(0, 60)}`;
    }
  }
  return null;
}

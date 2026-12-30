/**
 * What a tool may not add to a vault file on behalf of a remote client.
 *
 * The web view runs some of what it finds in Markdown (dataviewjs blocks,
 * inline `$=` queries, task queries "by function") and doesn't sanitize HTML,
 * and roles take "-> role:" lines and their own blocks in plans as orders.
 * People put such things in their vault by hand, so a file may hold them, and
 * an edit may work around them or take them out whole. It may not add or
 * change one.
 *
 * - [Text](address) links need no check: the web view's link renderers keep an
 *   address or title inside its attribute and don't link to scripts.
 * - HTML can't be added even as code, nor an address in <...>: task lists show
 *   a task's text without reading it as Markdown. So the only HTML that an edit
 *   to the Markdown around it could bring to life is HTML the vault's owner put
 *   there, which the web view would run anywhere else on the page too. That is
 *   not checked. It can't take in text that a client wrote, because the web
 *   view shows a tag that isn't finished as text.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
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
const ADDRESS = '(?:https?:|mailto:|[\\w.+-]+@)(?:[^<>\\n]|\\n(?![ \\t]*\\n))*>?';
// "<" with a space or digit after it is a comparison: nothing the web view
// takes out of a line, such as a tag or a date, takes a space along.
const HTML_START = `<(?!${ADDRESS}|[\\s\\d$]|=[\\s\\d]|$|${PLAIN_TAG}|${PLAIN_COMMENT})`;
// A comment with no tag in it runs to its end, and an element that holds code
// or raw text to its closing tag; any other HTML runs to the next blank line,
// where Markdown takes over again. The whole stretch is one item, so no part of
// it can be rewritten.
const HTML = new RegExp(`${HTML_START}(?:(script|style|pre|textarea|svg|iframe)\\b[\\s\\S]*?(?:<\\/\\1\\s*>|$(?![\\s\\S]))|!--[^<>]*-->|[\\s\\S]*?(?=\\n[ \\t]*\\n|$(?![\\s\\S])))`, 'giu');

// Line breaks to some readers and spaces to others, so a line could look
// harmless here and run on elsewhere.
const ODD_BREAKS = /\r(?!\n)|[\v\f\u0085\u2028\u2029]/g;

const KINDS = [
  { what: 'an HTML tag, comment marker or "<" that could start one', pattern: HTML },
  { what: 'an address in <...> (write it without them)', pattern: new RegExp(`<${ADDRESS}`, 'giu') },
  { what: 'the word "dataviewjs", which marks code that the web view runs', pattern: /dataviewjs/gi },
  { what: 'an inline query ("$="), which the web view runs', pattern: /(?:`[^\S\n]*)?\$=[^`]*`?/g },
  { what: 'a line with "=this.", which the web view fills in before it looks for code', pattern: /^.*=this\..*$/gm },
  { what: 'a task query "by function", which the web view runs as code', pattern: /^(?:[^\S\n]|>|&gt;)*(?:filter|sort|group)\s+by\s+function\b.*$/gim },
  { what: '"{{", which the web view fills in with parts of the page', pattern: /\{\\?\{/g },
  { what: 'a "{data-file" mark, which the web view puts on tasks itself', pattern: /\{[\\\s]*data[\\\s-]*file/gi },
  { what: 'a line that starts with "-> name:", or the text under one, which roles read as the user\'s own reply', find: replies },
];

// Roles read plans as text, so the name may be in bold, or a title like "Chief
// of Staff". A sentence or a clock time after an arrow is neither.
const REPLY = /^(?:\s|[>*+-]|\d+[.)])*?(?:->|→)\s*[*_`]*(?!\d+:|[\p{L}\d+.-]+:\/\/)(?:[\p{L}\d][\p{L}\d-]*|\p{Lu}[\p{L}-]*(?: (?:of|the|and|\p{Lu}[\p{L}-]*)){1,4})[*_`]*\s*:/u;

/** Each reply with what is under it: it runs to the next reply, role block or entry ("### 14:30"). */
function replies(text) {
  const found = [];
  let open = false;
  for (const line of text.split('\n')) {
    if (REPLY.test(line.replace(/\p{Cf}/gu, ''))) {
      found.push([line]);
      open = true;
    } else if (/^(?:### \d{1,2}:\d{2}(?::\d{2})?\s*$|<!--\s*ROLE:)/.test(line)) {
      open = false;
    } else if (open) {
      found.at(-1).push(line);
    }
  }
  return found.map(lines => lines.join('\n').trimEnd());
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
 * What decides which text of a file with dataviewjs code is run: every line
 * with a code fence, and the code itself, also as it stands once the web view
 * has taken the dataview blocks out.
 */
function scripts(text) {
  if (!/dataviewjs/i.test(text)) return null;
  const code = /```dataviewjs[\s\S]*?```/gi;
  return JSON.stringify([
    text.match(/^.*```.*$/gm),
    text.match(code),
    text.replace(/```dataview\n[\s\S]*?```/g, '\n').match(code),
  ]);
}

// Text that can't become code or HTML, whatever it is put next to.
const PLAIN_VALUE = /^(?!.*\bfunction\b)[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\u200d\s_.,:;/@#&%!?+*|[\]’–—-]*$/isu;

/** Every text in the front matter, by where it is. */
function propertyTexts(text) {
  const texts = new Map();
  const seen = new Set();
  const collect = (value, at) => {
    if (typeof value === 'string') texts.set(at, value);
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const [key, item] of Object.entries(value)) collect(item, `${at}\n${key}`);
  };
  collect(parseFrontmatter(text).properties, '');
  return texts;
}

/** A changed property that isn't plain text, in a file that shows its properties with "=this.". */
function riskyProperty(before, after) {
  if (!/=this\./.test(after) && !/=this\./.test(replaceTagsWithEmojis(after))) return null;
  const old = propertyTexts(before);
  for (const [at, value] of propertyTexts(after)) {
    if (old.get(at) !== value && !PLAIN_VALUE.test(value)) return value;
  }
  return null;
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
  const property = riskyProperty(before, after);
  if (property !== null) {
    return `This file shows its properties with "=this.", so a new value may only have letters, digits and plain punctuation, no quotes, brackets like ( or < and no "function": ${property.slice(0, 60)}`;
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
  if (afterViews.some((view, index) => scripts(view) !== null && scripts(view) !== scripts(beforeViews[index]))) {
    return 'This file has dataviewjs code, which the web view runs, so no code block in it can be added or changed';
  }
  return null;
}

const CHECK = fileURLToPath(new URL('./vault-text-risks-check.js', import.meta.url));
const CHECK_TIMEOUT_MS = 30 * 1000;
const CHECK_MEMORY_MB = 1024;

/**
 * `addedRisk` for a new file, however large. A program of its own looks at it, as
 * some texts would keep the server busy for minutes and others would end it: one
 * that is too much for the program is refused, and nothing else notices.
 * @param {Buffer|number} source Its bytes, or the descriptor of an open file at its start.
 * @returns {Promise<string|null>}
 */
export function riskOfNewText(source, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const isOpenFile = typeof source === 'number';
  const size = isOpenFile ? fs.fstatSync(source).size : source.length;
  return new Promise(resolve => {
    const check = spawn(process.execPath, [`--max-old-space-size=${CHECK_MEMORY_MB}`, CHECK], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: [isOpenFile ? source : 'pipe', 'pipe', 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    let answer = '';
    check.once('error', () => resolve('The program that checks a text for scripts and the like didn\'t start'));
    check.once('close', code => {
      const checked = code === 0 ? JSON.parse(answer) : null;
      // Not all of it, if reading it failed.
      resolve(checked?.size === size ? checked.risk : 'This text couldn\'t be checked for scripts and the like; it may be too long');
    });
    // Without a start there may be none of these.
    check.stdout?.setEncoding('utf8').on('data', chunk => { answer += chunk; });
    if (!isOpenFile) check.stdin?.on('error', () => { /* It ended early, as its exit code shows. */ }).end(source);
  });
}

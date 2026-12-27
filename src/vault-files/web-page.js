/** The text of a page in HTML, such as a chapter of an e-book, laid out in lines as a browser would. */

import { loadPackage } from './packages.js';

const BLOCKS = new Set(('address article aside blockquote caption center dd details dialog dir div dl dt fieldset figcaption figure footer form '
  + 'h1 h2 h3 h4 h5 h6 header hr legend li main menu nav ol p pre section summary table text tr ul').split(' '));
const CELLS = new Set(['td', 'th']);
// The head holds a title that the page has again, and none of the others show anything. The last three are a drawing's.
const UNSEEN = new Set(['head', 'script', 'style', 'template', 'iframe', 'title', 'desc', 'metadata']);
const BROWSER_EXTENSIONS = new Set(['', 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1998/Math/MathML']);
const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

/** @returns {Promise<string>} One line for each block and row, with a tab between cells. */
export async function pageText(markup) {
  const { load } = await loadPackage('cheerio');
  // <a/> is a whole element in an e-book, and only the start of one in a browser.
  // What is in CDATA is text in one, and a comment in the other.
  const text = markup.replace(/^\ufeff/, '').replace(/<!\[CDATA\[([^]*?)\]\]>/g, (_all, inside) => inside.replace(/&/g, '&amp;').replace(/</g, '&lt;'));
  const page = load(text.replace(/<([a-z][\w:-]*)((?:\s(?:[^<>"']|"[^"<]*"|'[^'<]*')*)?)\/>/gi, (all, name, attributes) => (VOID.test(name) ? all : `<${name}${attributes}></${name}>`)), { scriptingEnabled: false });

  const out = [];
  let last = '';
  let breaks = false; // Whether a new line starts before what comes next.
  let pre = 0;
  let height; // Of the last text in a drawing.
  const put = text => {
    if (breaks && out.length > 0) out.push('\n');
    breaks = false;
    out.push(text);
    last = text.at(-1) ?? '\n';
  };
  const say = text => {
    const plain = pre > 0 ? text : text.replace(/[ \t\r\n\f]+/g, ' ');
    const kept = pre === 0 && (breaks || out.length === 0 || /\s/.test(last)) ? plain.replace(/^ /, '') : plain;
    if (kept) put(kept);
  };
  // The start of a block in a cell stays in the row.
  const endLine = () => { if (!/[\t\n]/.test(last)) breaks = true; };

  const enter = node => {
    if (node.name === 'br') {
      if (breaks) put('');
      breaks = last !== '\t';
    } else if (CELLS.has(node.name)) {
      let before = node.prev;
      while (before && !CELLS.has(before.name)) before = before.prev;
      if (before) {
        breaks = false;
        if (last === ' ') out.push(out.pop().slice(0, -1));
        put('\t');
      } else if (breaks) {
        // The first may be empty, and the next one leaves out what breaks are in it.
        put('');
      }
    } else if (BLOCKS.has(node.name)) {
      endLine();
    } else if (node.name === 'tspan') {
      // A drawing has no line breaks, only text further down. With x alone it is
      // further along, and with dy alone a letter is raised or lowered.
      const { x, y = height, dy } = node.attribs;
      if (y !== height || (x !== undefined && parseFloat(dy))) endLine();
      else if (x !== undefined) say(' ');
    }
    if (node.name === 'text' || node.name === 'tspan') height = node.attribs.y ?? height;
    if (node.name === 'pre') pre++;
  };
  const leave = node => {
    if (node.name === 'pre') pre--;
    if (node.name === 'tr' || node.name === 'table') breaks = true;
    else if (BLOCKS.has(node.name)) endLine();
  };

  const hasText = top => {
    for (const nodes = [top]; nodes.length > 0;) {
      const node = nodes.pop();
      if (node.type === 'text' && node.data.trim()) return true;
      if (!UNSEEN.has(node.name)) for (const child of node.children ?? []) nodes.push(child);
    }
    return false;
  };
  // Some drawings ask for a program's own extension. A browser has only those for pages and formulas.
  const isShown = child => {
    const needs = child.attribs?.requiredExtensions ?? child.attribs?.requiredextensions ?? '';
    return child.type === 'tag' && needs.split(/\s+/).every(need => BROWSER_EXTENSIONS.has(need)) && hasText(child);
  };

  // By hand rather than by recursion, as old pages can be thousands of elements deep.
  const todo = [{ node: page.root()[0] }];
  while (todo.length > 0) {
    const { node, isDone } = todo.pop();
    if (isDone) {
      leave(node);
    } else if (node.type === 'text') {
      say(node.data);
    } else if (node.children && !UNSEEN.has(node.name)) {
      enter(node);
      todo.push({ node, isDone: true });
      // Of a drawing's switch only one shows, and the others say the same for other readers.
      const children = node.name === 'switch' ? node.children.filter(isShown).slice(0, 1) : node.children;
      for (let i = children.length - 1; i >= 0; i--) todo.push({ node: children[i] });
    }
  }
  return out.join('');
}

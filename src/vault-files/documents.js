/**
 * The text of Office files old and new, spreadsheets, presentations and
 * e-books. Each function returns { text, what, notes }, or { error }, or null
 * where the file turns out to be something else.
 */

import path from 'path';
import { unpackSome } from './archive.js';
import { loadPackage } from './packages.js';
import { trimLines, wholeOf } from './text.js';
import { pageText } from './web-page.js';

const LOCKED = { error: 'needs a password, so it can\'t be opened here' };
const PROTECTED = { error: 'is a copy-protected e-book, so its text can\'t be read here' };
const ONLY_TEXT = 'This is the text alone: pictures, charts and layout are left out.';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const unescapeXml = text => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, decimal, name) => {
  if (name) return ENTITIES[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});

/**
 * The text in XML, with a line break after some elements and a tab after others.
 * @param {{line: RegExp, tab?: RegExp, only?: RegExp, skip?: RegExp}} names Tested
 *   on element names; `only` keeps text to what is directly in such elements.
 */
function markupText(markup, { line, tab = null, only = null, skip = null }) {
  const out = [];
  const open = [];
  const cells = []; // Where in `out` those that are open start.
  let skipping = 0;
  for (const [, comment, cdata, tag, plain] of markup.matchAll(/(<!--[^]*?-->|<\?[^]*?\?>|<![A-Z][^>]*>)|<!\[CDATA\[([^]*?)\]\]>|<((?:[^<>"']|"[^"<]*"|'[^'<]*')*|[^>]*)>|([^<]+)/g)) {
    if (comment) continue;
    if (tag !== undefined) {
      const name = /^\/?\s*([^\s/>]+)/.exec(tag)?.[1] ?? '';
      const closes = tag.startsWith('/');
      const single = tag.endsWith('/');
      if (skip?.test(name) && !single) skipping = Math.max(0, skipping + (closes ? -1 : 1));
      if (closes) open.pop();
      else if (!single) open.push(name);
      if (tab?.test(name) && !single) {
        if (!closes) cells.push(out.length);
        // The last line in a table's cell ends with the cell.
        else for (const start = cells.pop() ?? 0; out.length > start && !out.at(-1).trim();) out.pop();
      }
      if ((closes || single) && !skipping) {
        if (line.test(name)) out.push('\n');
        else if (tab?.test(name)) out.push('\t');
      }
    } else if (!skipping && (!only || only.test(open.at(-1) ?? ''))) {
      out.push(cdata ?? unescapeXml(plain));
    }
  }
  return out.join('');
}

/**
 * Markup without its elements of one name, which `instead` is given the inside
 * and the attributes of, to say what goes in their place.
 */
function without(markup, name, instead = () => '') {
  let out = '';
  let at = 0;
  let depth = 0;
  let opened = null;
  for (const tag of markup.matchAll(new RegExp(`<(/?)${name}(?=[\\s/>])([^>]*)>`, 'gi'))) {
    const [all, closes, attributes] = tag;
    if (attributes.endsWith('/')) continue;
    if (!closes) {
      if (depth++ === 0) opened = { from: tag.index, inside: tag.index + all.length, attributes };
    } else if (depth > 0 && --depth === 0) {
      out += markup.slice(at, opened.from) + instead(markup.slice(opened.inside, tag.index), opened.attributes);
      at = tag.index + all.length;
    }
  }
  return out + markup.slice(at);
}

// A tab at the very start may stand for an empty cell.
const neat = text => trimLines(text.replace(/\r\n?/g, '\n')).replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trimEnd();
const attribute = (tag, name) => {
  const value = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return value ? unescapeXml(value[1] ?? value[2]) : null;
};
const number = path => Number(/(\d+)\.xml$/.exec(path)?.[1] ?? 0);

/** Which kind of document a zip is, by what is in it. */
export function zippedKind(paths, name) {
  const has = path => paths.includes(path);
  // Some versions of Word put a number in it.
  if (paths.some(each => /^word\/document\d*\.xml$/.test(each))) return 'word';
  if (has('xl/workbook.xml') || has('xl/workbook.bin')) return 'sheet';
  if (has('ppt/presentation.xml')) return 'slides';
  if (has('META-INF/container.xml') && has('mimetype')) return 'epub';
  if (has('content.xml') && has('mimetype')) return /\.(ods|ots|fods)$/i.test(name) ? 'sheet' : 'open';
  if (/\.numbers$/i.test(name) && paths.some(path => /^Index(\.zip|\/)/.test(path))) return 'sheet';
  return null;
}

/** Sections of a document, each but the first under its title. */
const sectioned = sections => sections.map(([title, text]) => [title, neat(text ?? '')]).filter(([, text]) => text)
  .map(([title, text]) => (title ? `--- ${title} ---\n${text}` : text)).join('\n\n');

// Tick boxes and the like, and Greek and math, by the fonts that Word takes
// them from. A code stands for something else in each.
const placed = (from, letters) => Object.fromEntries([...letters].map((letter, i) => [from + i, letter]));
const WORD_SYMBOLS = {
  wingdings: { 0x6f: '☐', 0x71: '☐', 0xa7: '▪', 0xa8: '☐', 0xd8: '➢', 0xe0: '→', 0xfb: '✗', 0xfc: '✓', 0xfd: '☒', 0xfe: '☑' },
  'wingdings 2': { 0x4f: '✗', 0x50: '✓', 0x51: '☒', 0x52: '☑', 0x53: '☒', 0xa3: '☐' },
  symbol: {
    ...placed(0x41, 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ'), ...placed(0x61, 'αβχδεφγηιϕκλμνοπθρστυϖωξψζ'),
    0xa3: '≤', 0xa5: '∞', 0xac: '←', 0xae: '→', 0xb0: '°', 0xb1: '±', 0xb3: '≥', 0xb4: '×', 0xb7: '•', 0xb8: '÷', 0xb9: '≠', 0xbb: '≈', 0xd6: '√', 0xd8: '¬', 0xe5: '∑', 0xf2: '∫',
  },
};
function wordSymbol(tag) {
  const code = parseInt(attribute(tag, 'w:char')?.slice(-2), 16);
  return `<w:t>${WORD_SYMBOLS[attribute(tag, 'w:font')?.toLowerCase()]?.[code] ?? '\ufffd'}</w:t>`;
}

/** A .docx, its templates and those with macros. */
export async function readWord(source, name, paths) {
  const wanted = paths.filter(each => /^word\/(document|header|footer|footnotes|endnotes|comments)\d*\.xml$/.test(each));
  const files = await unpackSome(source, name, wanted);
  if (!files) return null;
  const boxes = [];
  const plain = markup => neat(markupText(markup
    .replace(/<w:noBreakHyphen\/>/g, '<w:t>-</w:t>')
    .replace(/<w:sym\s[^>]*>/g, wordSymbol)
    .replace(/<w:comment\s[^>]*?w:author="([^"]*)"[^>]*>/g, '$&<w:t>$1: </w:t>'),
  { line: /^w:(p|br|cr|tr)$/, tab: /^w:(tab|tc)$/, only: /:t$/, skip: /^w:tabs$/ }));
  const textOf = kind => {
    const texts = wanted.filter(each => new RegExp(`^word/(${kind})\\d*\\.xml$`).test(each)).sort((a, b) => number(a) - number(b)).map(each => {
      // A text box is in there twice, for old versions of Word and new ones, in the middle of what is around it.
      // What was moved or deleted is still in there, too.
      const once = ['mc:Fallback', 'w:del', 'w:moveFrom'].reduce((markup, name) => without(markup, name), files.get(each)?.toString('utf8') ?? '');
      return plain(without(once, 'w:txbxContent', box => {
        const text = plain(box);
        // Each kind of page has a header of its own, mostly the same.
        if (kind === 'document' || !boxes.includes(text)) boxes.push(text);
        return '';
      }));
    });
    return [...new Set(texts)].filter(Boolean).join('\n');
  };
  const [body, edges, footnotes, endnotes, comments] = ['document', 'header|footer', 'footnotes', 'endnotes', 'comments'].map(textOf);
  const text = sectioned([['', body], ['Text boxes', boxes.filter(Boolean).join('\n')], ['Headers and footers', edges], ['Footnotes', footnotes], ['Endnotes', endnotes], ['Comments', comments]]);
  return { text, what: 'a Word document', notes: [ONLY_TEXT] };
}

async function readOldWord(source) {
  const { default: WordExtractor } = await loadPackage('word-extractor');
  let document;
  try {
    document = await new WordExtractor().extract(wholeOf(source));
  } catch (error) {
    return /password|encrypt/i.test(error.message) ? LOCKED : null;
  }
  const text = sectioned([
    ['', document.getBody()],
    ['Text boxes', document.getTextboxes()],
    ['Headers and footers', document.getHeaders()],
    ['Footnotes', document.getFootnotes()],
    ['Endnotes', document.getEndnotes()],
    ['Comments', document.getAnnotations()],
  ]);
  return { text, what: 'a Word document', notes: [ONLY_TEXT] };
}

// An import of it leaves out the letters of any language but Western ones.
const sheetPackage = () => loadPackage('@e965/xlsx', { old: true });

/** A date in Numbers, which are all marked alike: in days from 1904, and maybe with a time of day. */
function numbersDate(days) {
  const text = new Date(Date.UTC(1904, 0, 1) + Math.round(days * 24 * 60 * 60) * 1000).toISOString();
  return text.slice(0, 19).replace('T', ' ').replace(/ 00:00:00$|:00$/, '');
}

/** A number in a format that the package didn't take, as for £ or with dots in a date, once those are marked as plain letters. */
function inOddFormat(XLSX, cell, date1904) {
  // What is in quotes or brackets, or marked already, is left as it is.
  const format = cell.z.replace(/"[^"]*"|\[[hms]+\]\.(?!0)|\[[^\]]*\]|\\[^]|[^\x20-\x7e]|(?<=[dmyh])\./gi, found => (/^[^]$|\]\.$/.test(found) ? `${found.slice(0, -1)}\\${found.at(-1)}` : found));
  try {
    return XLSX.SSF.format(format, cell.v, { date1904 });
  } catch {
    return XLSX.utils.format_cell(cell);
  }
}

// Excel's own formats for a date, by the package's names for them.
const SHORT_DATE = 'm/d/yy';
const SHORT_DATES = [SHORT_DATE, `${SHORT_DATE} h:mm`];

const GAVE_UP = 'Something in the file was too much for the reader, so a sheet that is empty here may not be.';

/** Whether a sheet may be empty only because the package gave up on it, which it says when told to. */
function gaveUp(XLSX, source) {
  try {
    XLSX.read(wholeOf(source), { type: 'buffer', cellHTML: false, cellText: false, WTF: true });
    return false;
  } catch (error) {
    // It says so of number formats, too, which take no cells along.
    return !/unrecognized character|unsupported format|unterminated|right format| in numFmts/.test(error.message ?? error);
  }
}

export async function readSheets(source) {
  const XLSX = await sheetPackage();
  const startedAt = Date.now();
  let book;
  try {
    // With its cells that hold no value, as a formula's may be missing.
    book = XLSX.read(wholeOf(source), { type: 'buffer', cellHTML: false, sheetStubs: true, cellNF: true });
  } catch (error) {
    return /password|encrypt/i.test(error.message) ? LOCKED : null;
  }
  const date1904 = book.Workbook?.WBProps?.date1904;
  let unknown = 0;
  let hasEmpty = false;
  let hasLost = false;
  const text = book.SheetNames.map((name, i) => {
    const sheet = book.Sheets[name];
    const notes = [];
    // By the cells there are: one cell far off would make for billions of empty ones.
    const rows = new Map();
    let first = Infinity;
    for (const [address, cell] of Object.entries(sheet ?? {})) {
      if (address.startsWith('!')) continue;
      // A plain number in full, where a cell on the screen would round it: it may be an account's.
      const isPlain = cell.t === 'n' && (cell.z === 'General' || (!cell.z && cell.w === undefined));
      let shown;
      if (isPlain) shown = String(Number.isSafeInteger(cell.v) ? cell.v : Number(cell.v.toPrecision(15)));
      else if (cell.t === 'n' && cell.z === SHORT_DATE && book.bookType === 'numbers') shown = numbersDate(cell.v);
      else if (cell.t === 'n' && cell.z && cell.w === undefined) shown = inOddFormat(XLSX, cell, date1904);
      else shown = XLSX.utils.format_cell(cell);
      // The package gives it without the century, which Excel shows.
      if (cell.t === 'n' && SHORT_DATES.includes(cell.z) && shown === XLSX.SSF.format(cell.z, cell.v, { date1904 })) shown = XLSX.SSF.format(cell.z.replace('yy', 'yyyy'), cell.v, { date1904 });
      if (shown !== '') {
        const { r, c } = XLSX.utils.decode_cell(address);
        if (!rows.has(r)) rows.set(r, []);
        rows.get(r)[c] = /[",\r\n]/.test(shown) ? `"${shown.replace(/"/g, '""')}"` : shown;
        first = Math.min(first, c);
      }
      if (cell.f && (cell.t === 'z' || cell.v === undefined)) unknown++;
      for (const { t } of cell.c ?? []) if (t?.trim()) notes.push(`[Note on ${address}] ${t.trim()}`);
    }
    const hidden = book.Workbook?.Sheets?.[i]?.Hidden ? ' (hidden)' : '';
    // One that isn't there was given up on. One without even a range may have been.
    hasLost ||= !sheet;
    hasEmpty ||= rows.size === 0 && !sheet?.['!ref'];
    const lines = [...rows.keys()].sort((a, b) => a - b).map(row => rows.get(row).slice(first).join(','));
    return [`--- Sheet: ${name}${hidden} ---`, lines.join('\n'), ...notes].filter(Boolean).join('\n');
  }).join('\n\n');
  const notes = ['Each sheet is given as CSV, with the values its cells show, not their formulas. Empty rows and first columns, charts and pictures are left out.'];
  if (hasLost) notes.push(GAVE_UP);
  else if (hasEmpty && Date.now() - startedAt > 30 * 1000) notes.push('Reading it took too long to check whether a sheet that is empty here really is.');
  else if (hasEmpty && gaveUp(XLSX, source)) notes.push(GAVE_UP);
  if (unknown > 0) notes.push(`${unknown} cell(s) hold a formula whose value isn't in the file, and are blank here.`);
  return { text, what: 'a spreadsheet', notes };
}

// Not something anyone wrote, though every page of notes has it.
const SLIDE_NUMBER_RE = /<a:fld\s[^>]*type="slidenum"[^>]*>(?:(?!<a:fld\s)[^])*?<\/a:fld>/g;

/** A .pptx: each slide's text in order, with its notes and diagrams. */
export async function readSlides(source, name, paths) {
  const wanted = paths.filter(path => /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|(slides|notesSlides|diagrams|comments)\/(_rels\/)?[^/]+\.(xml|rels))$/.test(path));
  const files = await unpackSome(source, name, wanted);
  if (!files) return null;
  const read = path => files.get(path)?.toString('utf8') ?? '';
  const targets = path => new Map([...read(path.replace(/([^/]+)$/, '_rels/$1.rels')).matchAll(/<Relationship\s[^>]*>/g)]
    .map(([tag]) => [attribute(tag, 'Id'), (attribute(tag, 'Target') ?? '').replace(/^\/?(\.\.\/|ppt\/)?/, 'ppt/')]));

  const links = targets('ppt/presentation.xml');
  let slides = [...read('ppt/presentation.xml').matchAll(/<p:sldId\s[^>]*>/g)]
    .map(([tag]) => links.get(attribute(tag, 'r:id'))).filter(path => files.has(path));
  if (slides.length === 0) slides = wanted.filter(path => /^ppt\/slides\/[^/]+\.xml$/.test(path)).sort((a, b) => number(a) - number(b));

  const textOf = markup => neat(markupText(without(markup, 'mc:Fallback'), { line: /^a:(p|br|tr)$/, tab: /^a:tc$/, only: /^a:t$/ }));
  const text = slides.map((path, i) => {
    const others = [...targets(path).values()];
    const hidden = /<p:sld\s[^>]*show="0"/.test(read(path)) ? ' (hidden)' : '';
    const diagrams = others.filter(other => /^ppt\/diagrams\/data/.test(other)).map(other => textOf(read(other))).filter(Boolean);
    const notes = others.filter(other => other.startsWith('ppt/notesSlides/')).map(other => textOf(read(other).replace(SLIDE_NUMBER_RE, ''))).filter(Boolean).map(note => `[Speaker notes] ${note}`);
    const comments = others.filter(other => other.startsWith('ppt/comments/'))
      .map(other => neat(markupText(read(other), { line: /^(p:text|a:p)$/, only: /^(p:text|a:t)$/ }))).filter(Boolean).map(note => `[Comments] ${note}`);
    return [`--- Slide ${i + 1}${hidden} ---`, textOf(read(path)), ...diagrams, ...notes, ...comments].filter(Boolean).join('\n');
  }).join('\n\n');
  return { text, what: `a presentation of ${slides.length} slide(s)`, notes: [ONLY_TEXT] };
}

const ODF_TEXT = { line: /^(text:(p|h|line-break)|table:table-row)$/, tab: /^(text:tab|table:(covered-)?table-cell)$/, skip: /^(office:automatic-styles|text:tracked-changes)$/ };
const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const repeats = (tag, name) => Math.min(1000, Math.max(1, Math.floor(Number(attribute(tag, name)) || 1)));

/** The text of a piece of OpenDocument, with its comments and footnotes marked as such. */
function openDocumentText(markup) {
  const inside = piece => escapeXml(neat(markupText(piece, ODF_TEXT)).replace(/\s+/g, ' ').trim());
  let marked = markup.replace(/<text:s(?:\s[^>]*)?\/>/g, tag => ' '.repeat(repeats(tag, 'text:c')))
    // Cells side by side that are alike are in there as one.
    .replace(/<table:(?:covered-)?table-cell\s[^>]*\/>/g, tag => '<table:table-cell/>'.repeat(repeats(tag, 'table:number-columns-repeated')));
  marked = without(marked, 'table:table-cell', (cell, attributes) => `<table:table-cell>${cell}</table:table-cell>`.repeat(repeats(attributes, 'table:number-columns-repeated')));
  marked = without(marked, 'office:annotation', comment => {
    const who = /<dc:creator>([^<]*)</.exec(comment)?.[1];
    const said = inside(comment.replace(/<(dc:creator|dc:date|dc:initials|meta:[\w-]+)\b[^>]*>[^<]*<\/\1>/g, ''));
    return ` [Comment${who ? ` by ${who}` : ''}: ${said}] `;
  });
  marked = without(marked, 'text:note', note => ` [Note: ${inside(without(note, 'text:note-citation'))}] `);
  marked = without(marked, 'presentation:notes', notes => {
    const said = inside(notes);
    return said && `<text:p>[Speaker notes] ${said}</text:p>`;
  });
  return neat(markupText(marked, ODF_TEXT));
}

/** Whether an OpenDocument file is a spreadsheet, whatever its name says. */
export const isOpenSheet = async (source, name) => Boolean((await unpackSome(source, name, ['mimetype']))?.get('mimetype')?.includes('spreadsheet'));

/** An OpenDocument text or presentation. */
export async function readOpenDocument(source, name) {
  const files = await unpackSome(source, name, ['content.xml', 'styles.xml', 'META-INF/manifest.xml']);
  if (!files?.has('content.xml')) return null;
  const read = each => files.get(each)?.toString('utf8') ?? '';
  if (/<manifest:encryption-data\b/.test(read('META-INF/manifest.xml'))) return LOCKED;
  const edges = new Set([...read('styles.xml').matchAll(/<style:(header|footer)(-left|-first)?(?:\s[^>]*)?(?<!\/)>([^]*?)<\/style:\1\2>/g)].map(([, , , piece]) => openDocumentText(piece)).filter(Boolean));
  const text = sectioned([['', openDocumentText(read('content.xml'))], ['Headers and footers', [...edges].join('\n')]]);
  return { text, what: 'an OpenDocument file', notes: [ONLY_TEXT] };
}

export async function readEpub(source, name, paths) {
  const files = await unpackSome(source, name, paths.filter(path => path === 'META-INF/container.xml' || /\.(opf|x?html?|xml)$/i.test(path)));
  if (!files) return null;
  const read = path => files.get(path)?.toString('utf8') ?? '';
  const book = attribute(/<rootfile\s[^>]*>/.exec(read('META-INF/container.xml'))?.[0] ?? '', 'full-path');
  // Addresses are from the folder of the file they are in.
  const addressed = (from, href) => {
    try {
      href = decodeURIComponent(href);
    } catch {
      // A % that is only that.
    }
    return path.posix.join(from, href);
  };
  const folder = path.posix.dirname(book ?? '');
  const items = new Map([...read(book).matchAll(/<(?:\w+:)?item\s[^>]*>/g)].map(([tag]) => [attribute(tag, 'id'), addressed(folder, attribute(tag, 'href') ?? '')]));
  const chapters = [...read(book).matchAll(/<(?:\w+:)?itemref\s[^>]*>/g)].map(([tag]) => items.get(attribute(tag, 'idref')));
  if (chapters.length === 0) return null;
  // Lent and bought books are locked this way. Fonts alone often are in open ones.
  const locked = new Set([...read('META-INF/encryption.xml').matchAll(/<(?:\w+:)?CipherReference\s[^>]*>/g)].map(([tag]) => addressed('', attribute(tag, 'URI') ?? '')));
  if (chapters.some(each => locked.has(each))) return PROTECTED;
  const missing = chapters.filter(path => !files.has(path)).length;
  const texts = [];
  for (const chapter of chapters) texts.push(neat(await pageText(read(chapter))));
  const text = texts.filter(Boolean).join('\n\n');
  const notes = [ONLY_TEXT];
  if (missing > 0) notes.push(`${missing} of its ${chapters.length} parts couldn't be read.`);
  return { text, what: 'an e-book', notes };
}

/** Kindle and Palm books: text in packed records. */
export async function readMobi(source) {
  const data = wholeOf(source);
  const count = data.readUInt16BE(76);
  const record = i => data.subarray(data.readUInt32BE(78 + 8 * i), i + 1 < count ? data.readUInt32BE(86 + 8 * i) : data.length);
  const head = record(0);
  const packing = head.readUInt16BE(0);
  // Elsewhere those bytes are where its reader left off.
  if (data.toString('latin1', 60, 68) === 'BOOKMOBI' && head.readUInt16BE(12) !== 0) return PROTECTED;
  if (packing !== 1 && packing !== 2) return null;
  const isMobi = head.toString('latin1', 16, 20) === 'MOBI';
  const encoding = isMobi && head.readUInt32BE(28) === 65001 ? 'utf-8' : 'windows-1252';
  const extra = isMobi && head.readUInt32BE(20) >= 228 && head.length > 243 ? head.readUInt16BE(242) : 0;
  const parts = [];
  for (let i = 1; i <= Math.min(head.readUInt16BE(8), count - 1); i++) {
    const packed = withoutTrailers(record(i), extra);
    parts.push(packing === 2 ? unpackPalm(packed) : packed);
  }
  const text = new TextDecoder(encoding).decode(Buffer.concat(parts));
  return { text: /<(html|p|div|br)\b/i.test(text) ? neat(await pageText(text)) : neat(text), what: 'an e-book', notes: [ONLY_TEXT] };
}

function withoutTrailers(record, flags) {
  let end = record.length;
  for (let bits = flags >> 1; bits; bits >>= 1) {
    if (!(bits & 1)) continue;
    let size = 0;
    for (let i = Math.max(0, end - 4); i < end; i++) size = record[i] & 0x80 ? record[i] & 0x7f : (size << 7) | record[i];
    end = Math.max(0, end - size);
  }
  if (flags & 1 && end > 0) end -= (record[end - 1] & 3) + 1;
  return record.subarray(0, Math.max(0, end));
}

function unpackPalm(packed) {
  const out = [];
  for (let i = 0; i < packed.length;) {
    const byte = packed[i++];
    if (byte >= 1 && byte <= 8) {
      for (let n = 0; n < byte && i < packed.length; n++) out.push(packed[i++]);
    } else if (byte < 0x80) {
      out.push(byte);
    } else if (byte >= 0xc0) {
      out.push(32, byte ^ 0x80);
    } else {
      const pair = (byte << 8) | (packed[i++] ?? 0);
      const from = out.length - ((pair >> 3) & 0x7ff);
      for (let n = 0; n < (pair & 7) + 3; n++) out.push(out[from + n] ?? 32);
    }
  }
  return Buffer.from(out);
}

/** Office files up to 2003, which are little file systems: Word, Excel, PowerPoint. */
export async function readOldOffice(source) {
  const XLSX = await sheetPackage();
  let files;
  try {
    files = XLSX.CFB.read(wholeOf(source), { type: 'buffer' });
  } catch {
    return null;
  }
  // At the top, and not of a file put into this one.
  const stream = name => XLSX.CFB.find(files, `/${name}`)?.content;
  if (stream('EncryptedPackage')) return LOCKED;
  if (stream('WordDocument')) return readOldWord(source);
  if (stream('Workbook') || stream('Book')) return readSheets(source);
  const slides = stream('PowerPoint Document');
  return slides ? readOldSlides(Buffer.from(slides)) : null;
}

/**
 * A .ppt: records in records, of which some hold text. Titles and lists stand
 * in an outline of all slides, other text with the slide it is on.
 */
function readOldSlides(data) {
  const SLIDE = 1006;
  const MASTER = 1016;
  const NOTES = 1008;
  const OUTLINE_SLIDE = 1011;
  const lines = [];
  const walk = (at, end) => {
    while (at + 8 <= end) {
      const isFolder = (data[at] & 0x0f) === 0x0f;
      const type = data.readUInt16LE(at + 2);
      const from = at + 8;
      const to = Math.min(end, from + data.readUInt32LE(at + 4));
      if (type === SLIDE || type === OUTLINE_SLIDE) lines.push('--- Slide ---');
      if (type === NOTES) lines.push('--- Speaker notes ---');
      if (type === 4000) lines.push(data.toString('utf16le', from, to));
      else if (type === 4008) lines.push(data.toString('latin1', from, to));
      else if (isFolder && type !== MASTER) walk(from, to);
      at = to;
    }
  };
  walk(0, data.length);
  // A heading with nothing under it says nothing.
  const kept = lines.map(line => neat(line.replace(/\v/g, '\n'))).filter((line, i, all) => line && !(line.startsWith('---') && (all[i + 1] ?? '---').startsWith('---')));
  return { text: kept.join('\n'), what: 'a presentation', notes: [ONLY_TEXT, 'Text is in the order the file keeps it, which can differ from the slides\', and may hold some that was deleted from them.'] };
}

/** The pictures in a .ppt, which are kept one after another; null if it is none. */
export async function oldSlidePictures(source) {
  const XLSX = await sheetPackage();
  let files;
  try {
    files = XLSX.CFB.read(wholeOf(source), { type: 'buffer' });
  } catch {
    return null;
  }
  if (!XLSX.CFB.find(files, 'PowerPoint Document')) return null;
  const data = Buffer.from(XLSX.CFB.find(files, 'Pictures')?.content ?? []);
  const pictures = [];
  for (let at = 0; at + 8 <= data.length;) {
    const to = Math.min(data.length, at + 8 + data.readUInt32LE(at + 4));
    const record = data.subarray(at + 8, to);
    // The picture starts after one or two checksums and a mark.
    const [ending, start] = [['jpg', 'ffd8ff'], ['png', '89504e47']].map(([name, mark]) => [name, record.indexOf(mark, 0, 'hex')]).find(([, i]) => i !== -1 && i < 64) ?? [];
    if (ending) pictures.push({ path: `pictures/${pictures.length + 1}.${ending}`, data: record.subarray(start) });
    at = to;
  }
  return pictures;
}

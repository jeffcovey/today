/**
 * The text of Office files old and new, spreadsheets, presentations and
 * e-books. Each function returns { text, what, notes }, or { error }, or null
 * where the file turns out to be something else.
 */

import { unpackSome } from './archive.js';
import { loadPackage } from './packages.js';
import { wholeOf } from './text.js';

const LOCKED = { error: 'needs a password, so it can\'t be opened here' };
const ONLY_TEXT = 'This is the text alone: pictures, charts and layout are left out.';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: '\u00a0' };
const unescapeXml = text => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, decimal, name) => {
  if (name) return ENTITIES[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(decimal);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
});

/**
 * The text in XML or XHTML, with a line break after some elements and a tab
 * after others.
 * @param {{line: RegExp, tab?: RegExp, only?: RegExp, skip?: RegExp}} names Tested
 *   on element names; `only` keeps text to what is directly in such elements.
 */
export function markupText(markup, { line, tab = null, only = null, skip = null }) {
  let out = '';
  const open = [];
  let skipping = 0;
  for (const [, comment, cdata, tag, plain] of markup.matchAll(/(<!--[^]*?-->|<\?[^]*?\?>|<![A-Z][^>]*>)|<!\[CDATA\[([^]*?)\]\]>|<([^>]*)>|([^<]+)/g)) {
    if (comment) continue;
    if (tag !== undefined) {
      const name = /^\/?\s*([^\s/>]+)/.exec(tag)?.[1] ?? '';
      const closes = tag.startsWith('/');
      const single = tag.endsWith('/') || /^(br|hr|img|meta|link|input)$/i.test(name);
      if (skip?.test(name) && !single) skipping = Math.max(0, skipping + (closes ? -1 : 1));
      if (closes) open.pop();
      else if (!single) open.push(name);
      if (closes || single) {
        if (line.test(name)) out += '\n';
        else if (tab?.test(name)) out += '\t';
      }
    } else if (!skipping && (!only || only.test(open.at(-1) ?? ''))) {
      out += cdata ?? unescapeXml(plain);
    }
  }
  return out;
}

const neat = text => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
const attribute = (tag, name) => {
  const value = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return value ? unescapeXml(value[1] ?? value[2]) : null;
};
const number = path => Number(/(\d+)\.xml$/.exec(path)?.[1] ?? 0);

/** Which kind of document a zip is, by what is in it. */
export function zippedKind(paths, name) {
  const has = path => paths.includes(path);
  if (has('word/document.xml')) return 'word';
  if (has('xl/workbook.xml') || has('xl/workbook.bin')) return 'sheet';
  if (has('ppt/presentation.xml')) return 'slides';
  if (has('META-INF/container.xml') && has('mimetype')) return 'epub';
  if (has('content.xml') && has('mimetype')) return /\.(ods|ots|fods)$/i.test(name) ? 'sheet' : 'open';
  if (/\.numbers$/i.test(name) && paths.some(path => /^Index(\.zip|\/)/.test(path))) return 'sheet';
  return null;
}

export async function readWord(source) {
  const { default: WordExtractor } = await loadPackage('word-extractor');
  let document;
  try {
    document = await new WordExtractor().extract(wholeOf(source));
  } catch (error) {
    return /password|encrypt/i.test(error.message) ? LOCKED : null;
  }
  const sections = [
    ['', document.getBody()],
    ['Text boxes', document.getTextboxes()],
    ['Headers and footers', document.getHeaders()],
    ['Footnotes', document.getFootnotes()],
    ['Endnotes', document.getEndnotes()],
    ['Comments', document.getAnnotations()],
  ];
  const text = sections.map(([title, part]) => [title, neat(part ?? '')]).filter(([, part]) => part)
    .map(([title, part]) => (title ? `--- ${title} ---\n${part}` : part)).join('\n\n');
  return { text, what: 'a Word document', notes: [ONLY_TEXT] };
}

export async function readSheets(source) {
  const XLSX = await loadPackage('@e965/xlsx').then(loaded => loaded.default ?? loaded);
  let book;
  try {
    book = XLSX.read(wholeOf(source), { type: 'buffer', cellHTML: false });
  } catch (error) {
    return /password|encrypt/i.test(error.message) ? LOCKED : null;
  }
  let unknown = 0;
  const text = book.SheetNames.map((name, i) => {
    const sheet = book.Sheets[name];
    const notes = [];
    // By the cells there are: one cell far off would make for billions of empty ones.
    const rows = new Map();
    let first = Infinity;
    for (const [address, cell] of Object.entries(sheet ?? {})) {
      if (address.startsWith('!')) continue;
      const shown = XLSX.utils.format_cell(cell);
      if (shown !== '') {
        const { r, c } = XLSX.utils.decode_cell(address);
        if (!rows.has(r)) rows.set(r, []);
        rows.get(r)[c] = /[",\r\n]/.test(shown) ? `"${shown.replace(/"/g, '""')}"` : shown;
        first = Math.min(first, c);
      }
      if (cell.f && cell.v === undefined) unknown++;
      for (const { t } of cell.c ?? []) if (t?.trim()) notes.push(`[Note on ${address}] ${t.trim()}`);
    }
    const hidden = book.Workbook?.Sheets?.[i]?.Hidden ? ' (hidden)' : '';
    const lines = [...rows.keys()].sort((a, b) => a - b).map(row => rows.get(row).slice(first).join(','));
    return [`--- Sheet: ${name}${hidden} ---`, lines.join('\n'), ...notes].filter(Boolean).join('\n');
  }).join('\n\n');
  const notes = ['Each sheet is given as CSV, with the values its cells show, not their formulas; charts and pictures are left out.'];
  if (unknown > 0) notes.push(`${unknown} cell(s) hold a formula whose value isn't in the file, and are blank here.`);
  return { text, what: 'a spreadsheet', notes };
}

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

  const said = path => neat(markupText(read(path), { line: /^a:(p|br)$/, tab: /^a:tc$/, only: /^a:t$/ }));
  const text = slides.map((path, i) => {
    const others = [...targets(path).values()];
    const hidden = /<p:sld\s[^>]*show="0"/.test(read(path)) ? ' (hidden)' : '';
    const diagrams = others.filter(other => /^ppt\/diagrams\/data/.test(other)).map(said).filter(Boolean);
    const notes = others.filter(other => other.startsWith('ppt/notesSlides/')).map(said).filter(Boolean).map(note => `[Speaker notes] ${note}`);
    const comments = others.filter(other => other.startsWith('ppt/comments/'))
      .map(other => neat(markupText(read(other), { line: /^(p:text|a:p)$/, only: /^(p:text|a:t)$/ }))).filter(Boolean).map(note => `[Comments] ${note}`);
    return [`--- Slide ${i + 1}${hidden} ---`, said(path), ...diagrams, ...notes, ...comments].filter(Boolean).join('\n');
  }).join('\n\n');
  return { text, what: `a presentation of ${slides.length} slide(s)`, notes: [ONLY_TEXT] };
}

/** An OpenDocument text or presentation. */
export async function readOpenDocument(source, name) {
  const files = await unpackSome(source, name, ['content.xml']);
  if (!files?.has('content.xml')) return null;
  const text = neat(markupText(files.get('content.xml').toString('utf8'), { line: /^(text:(p|h|line-break)|table:table-row)$/, tab: /^(text:tab|table:table-cell)$/, skip: /^(office:automatic-styles|text:tracked-changes)$/ }));
  return { text, what: 'an OpenDocument file', notes: [ONLY_TEXT] };
}

const HTML_TEXT = { line: /^(p|div|br|h[1-6]|li|tr|blockquote|pre|section|dt|dd|title|hr)$/i, tab: /^(td|th)$/i, skip: /^(script|style)$/i };

export async function readEpub(source, name, paths) {
  const files = await unpackSome(source, name, paths.filter(path => path === 'META-INF/container.xml' || /\.(opf|x?html?|xml)$/i.test(path)));
  if (!files) return null;
  const read = path => files.get(path)?.toString('utf8') ?? '';
  const book = attribute(/<rootfile\s[^>]*>/.exec(read('META-INF/container.xml'))?.[0] ?? '', 'full-path');
  const folder = book?.includes('/') ? book.slice(0, book.lastIndexOf('/') + 1) : '';
  const items = new Map([...read(book).matchAll(/<(?:\w+:)?item\s[^>]*>/g)].map(([tag]) => [attribute(tag, 'id'), folder + decodeURIComponent(attribute(tag, 'href') ?? '')]));
  const chapters = [...read(book).matchAll(/<(?:\w+:)?itemref\s[^>]*>/g)].map(([tag]) => items.get(attribute(tag, 'idref')));
  if (chapters.length === 0) return null;
  const missing = chapters.filter(path => !files.has(path)).length;
  const text = chapters.map(path => neat(markupText(read(path), HTML_TEXT))).filter(Boolean).join('\n\n');
  const notes = [ONLY_TEXT];
  if (missing > 0) notes.push(`${missing} of its ${chapters.length} parts couldn't be read.`);
  return { text, what: 'an e-book', notes };
}

/** Kindle and Palm books: text in packed records. */
export function readMobi(source) {
  const data = wholeOf(source);
  const count = data.readUInt16BE(76);
  const record = i => data.subarray(data.readUInt32BE(78 + 8 * i), i + 1 < count ? data.readUInt32BE(86 + 8 * i) : data.length);
  const head = record(0);
  const packing = head.readUInt16BE(0);
  if (head.readUInt16BE(12) !== 0) return { error: 'is a copy-protected e-book, so its text can\'t be read here' };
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
  return { text: /<(html|p|div|br)\b/i.test(text) ? neat(markupText(text, HTML_TEXT)) : neat(text), what: 'an e-book', notes: [ONLY_TEXT] };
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
  const XLSX = await loadPackage('@e965/xlsx').then(loaded => loaded.default ?? loaded);
  let files;
  try {
    files = XLSX.CFB.read(wholeOf(source), { type: 'buffer' });
  } catch {
    return null;
  }
  const stream = name => XLSX.CFB.find(files, name)?.content;
  if (stream('EncryptedPackage')) return LOCKED;
  if (stream('WordDocument')) return readWord(source);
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
  const XLSX = await loadPackage('@e965/xlsx').then(loaded => loaded.default ?? loaded);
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

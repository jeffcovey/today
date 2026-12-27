/**
 * Reads one file for read_vault_file, or lists an archive for
 * list_vault_files, in its own process: a file from anywhere may be broken,
 * huge or hostile, and reading it takes seconds of work that would hold up
 * everything else the server does.
 *
 * Usage: node src/vault-files/worker.js '<options as JSON>' < file
 * Started by runReader in mcp-tools/_vault-file-reader.js, with the file as its
 * standard input and none of the server's environment. Writes a JSON object to
 * each line of standard output, a document's pages as they are read, so that a
 * page that never ends doesn't take the ones before it along:
 *
 *   text:    { lead, text, done }
 *   pages:   { name, format, pages }, then for each page { reading }, its number,
 *            and { part: { page, text, cut, failed, problems, image } }, then
 *            { reading: null } and { attachments, done }
 *   picture: { name, format, width, height, animated, others, images, done }
 *   archive: { name, listing: { type, entries, hidden, links }, done }
 *   any:     { name, error, done }, a sentence without a subject ("needs a password")
 *   and `damaged` with the last, if it came out of an archive that is
 *
 * where `name` says which file it is, in an archive or not, and each image is
 * { data, mimeType, width, height }, data in base64; `cut` is how much of the
 * page's text is given when that isn't all. A see-through picture has two
 * `images`, on white and on black.
 */

import fs from 'fs';
import zlib from 'zlib';
import { checkArchive, listArchive, MAX_UNPACKED, setDamaged, tooLargeText, unpack, wasDamaged } from './archive.js';
import { isOpenSheet, oldSlidePictures, readEpub, readMobi, readOldOffice, readOpenDocument, readSheets, readSlides, readWord, zippedKind } from './documents.js';
import { fileKind, HEAD_BYTES } from './kind.js';
import { MissingPackageError } from './packages.js';
import { openPdf } from './pdf.js';
import { openTiff, readPicture } from './pictures.js';
import { bufferSource, fileSource, plainName, READ_MAX_BYTES, readTextPart, sizeText, wholeOf, wideEncoding, wordsIn } from './text.js';

const options = JSON.parse(process.argv[2]);
const startedAt = Date.now();
const MAX_DEPTH = 20;

// Where memory runs out, this process goes first, and not the server.
try {
  fs.writeFileSync('/proc/self/oom_score_adj', '1000');
} catch {
  // Only Linux has it.
}

const send = message => new Promise(resolve => { process.stdout.write(`${JSON.stringify(message)}\n`, resolve); });

// Packages report what they can't read with console.log. Standard output is ours.
const problems = new Set();
for (const method of ['log', 'info', 'warn', 'error']) {
  console[method] = (...args) => {
    const line = args.join(' ').replace(/^Warning: /, '');
    // Not gaps: mistakes in a font's hinting, and a damaged index rebuilt.
    if (!/^(TT: |Indexing all PDF objects)/.test(line)) problems.add(line.slice(0, 200));
  };
}

const kindOf = (source, names) => fileKind(source.read(0, HEAD_BYTES), names);
// A file here is { source, name, names }: what to call it, and what its own names
// say it is, which for a.txt.gz is a.txt once it is unpacked.
const isHidden = path => path.split('/').some(part => part.startsWith('.') || part === '__MACOSX');

/** What a .gz or the like holds, under its name without that ending. */
async function unpackSingle({ source, name, names }) {
  const inside = names.map(each => each.replace(/\.t(gz|bz2?|xz|zst)$/i, '.tar').replace(/\.(gz|bz2|xz|zst|br|z)$/i, ''));
  if (names.some(each => /\.br$/i.test(each))) {
    try {
      return { source: bufferSource(zlib.brotliDecompressSync(wholeOf(source), { maxOutputLength: MAX_UNPACKED })), name, names: inside };
    } catch (error) {
      return { error: error.code === 'ERR_BUFFER_TOO_LARGE' ? tooLargeText : 'can\'t be unpacked; it may be damaged' };
    }
  }
  const result = await unpack(source, names[0]);
  return result.error ? result : { source: result.source, name, names: inside };
}

/** The archive a file is, with what is in it; null if it is none. */
async function openArchive({ source, names }) {
  const { kind } = kindOf(source, names);
  if (kind === 'old office') {
    const pictures = await oldSlidePictures(source);
    return pictures && { type: 'presentation', entries: pictures.map(({ path, data }) => ({ path, size: data.length, data })) };
  }
  // Not worth asking 7-Zip about: it would take some for archives.
  if (['text', 'pdf', 'picture', 'tiff', 'mobi', 'sound or video'].includes(kind)) return null;
  return listArchive(source, names[0]);
}

const plainPath = path => path.split('/').map(plainName).join('/');
const partsOf = path => path.split('/');

/**
 * What a path leads to in an archive: a file, with the rest of the path if it
 * goes on inside it, or a folder.
 */
function findEntry(entries, inner) {
  // The last first: a tar can hold a file again after it changed.
  const files = entries.filter(entry => !entry.isFolder).reverse();
  const folders = new Set(entries.flatMap(({ path, isFolder }) => partsOf(path).map((_, i, all) => all.slice(0, i + 1).join('/')).slice(0, isFolder ? undefined : -1)));
  for (const plain of [path => path, plainPath]) {
    const asked = plain(inner);
    // The longest, for an archive in an archive.
    const entry = files.filter(({ path }) => asked === plain(path) || asked.startsWith(`${plain(path)}/`)).sort((a, b) => b.path.length - a.path.length)[0];
    if (entry) return { entry, rest: partsOf(inner).slice(partsOf(entry.path).length).join('/') };
    const folder = [...folders].find(path => plain(path) === asked);
    if (folder) return { folder };
  }
  return {};
}

/** Follow a path that goes on inside an archive, and in archives in it. */
async function follow(file, inner, forListing) {
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (!inner && !forListing) return file;
    if (kindOf(file.source, file.names).kind === 'packed') {
      const single = await unpackSingle(file);
      if (single.error) return { ...file, error: single.error };
      file = { ...single, unpacked: true };
      continue;
    }
    const archive = await openArchive(file);
    if (!archive) return { ...file, error: file.unpacked ? 'is one compressed file, not a folder; read_vault_file reads what is in it' : 'is not a folder, nor an archive that can be opened here' };
    if (archive.locked) return { ...file, error: 'needs a password, so it can\'t be opened here' };
    if (!inner) return { ...file, archive, inner: '' };
    const { entry, folder, rest } = findEntry(archive.entries, inner);
    if (isHidden(entry?.path ?? folder ?? inner)) return { ...file, error: 'has hidden files and folders, which can\'t be used' };
    if (!entry) {
      if (folder && forListing) return { ...file, archive, inner: folder };
      return { ...file, error: folder ? `has a folder ${inner}, not a file; list_vault_files shows what is in it` : `has no ${inner} in it. list_vault_files shows what is` };
    }
    const result = entry.data ? { source: bufferSource(entry.data) } : await unpack(file.source, file.names[0], entry, { entries: archive.entries });
    const name = `${file.name}/${entry.path}`;
    if (result.error) return { name, error: result.error };
    file = { source: result.source, name, names: [name] };
    inner = rest;
  }
  return { ...file, error: 'is in too many archives inside one another' };
}

function listing({ name, archive, inner }) {
  if (archive.damaged) setDamaged();
  const files = archive.entries.filter(({ path }) => !inner || path.startsWith(`${inner}/`));
  const visible = files.filter(({ path }) => !isHidden(path));
  const strip = inner ? inner.length + 1 : 0;
  const shown = new Map();
  for (const { path, isFolder, size, modified } of visible) {
    const below = path.slice(strip).split('/');
    if (options.recursive) {
      if (!isFolder) shown.set(path, { path, size, modified });
    } else if (below.length > 1) {
      const folder = path.slice(0, strip + below[0].length);
      if (!shown.has(folder)) shown.set(folder, { path: folder, isFolder: true, modified: null });
    } else {
      shown.set(path, { path, isFolder: Boolean(isFolder), size, modified });
    }
  }
  return { name, listing: { type: archive.type, inner, entries: [...shown.values()], hidden: files.filter(entry => !entry.isFolder).length - visible.filter(entry => !entry.isFolder).length } };
}

const { fromLine, fromCharacter, fromPage } = options;

/** Text made from a file, by the line like any other. */
function say({ name }, { text, what, notes = [], error, inside = [] }) {
  if (error) return { error };
  if (inside.length > 0) {
    notes = [...notes, `It has ${inside.length} picture(s) or other file(s) inside, which can be read the same way, such as "${name}/${inside[0]}"; list_vault_files with this file as the folder shows them all.`];
  }
  if (!text.trim()) {
    if (inside.length === 0) return { error: `is ${what} with no text in it` };
    [text, what] = [inside.join('\n'), `${what} with no text in it, so here are the files inside`];
  }
  return readTextPart(bufferSource(Buffer.from(text)), { name, what, notes, encoding: 'utf-8', fromLine, fromCharacter });
}

async function readZip(file) {
  const { source, names } = file;
  const archive = await listArchive(source, names[0]);
  if (!archive) return null;
  if (archive.locked) return { error: 'needs a password, so it can\'t be opened here' };
  if (archive.damaged) setDamaged();
  const paths = archive.entries.filter(entry => !entry.isFolder).map(entry => entry.given);
  let kind = zippedKind(paths, names[0]);
  if (paths.includes('encrypted-package') || (kind && archive.entries.some(entry => entry.encrypted))) return { error: 'needs a password, so it can\'t be opened here' };
  if (kind === 'open' && await isOpenSheet(source, names[0])) kind = 'sheet';
  if (kind === 'sheet') {
    // What reads these unpacks them by itself, and looks at neither.
    if (archive.entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0) > MAX_UNPACKED) return { error: tooLargeText };
    await checkArchive(source, names[0]);
  }
  const read = {
    word: () => readWord(source, names[0], paths),
    sheet: () => readSheets(source),
    slides: () => readSlides(source, names[0], paths),
    epub: () => readEpub(source, names[0], paths),
    open: () => readOpenDocument(source, names[0]),
  }[kind];
  const document = await read?.();
  if (!document) return describeArchive(file, archive, kind ? ['It looks like a document, but couldn\'t be read as one.'] : []);
  const media = paths.filter(path => /(^|\/)(media|embeddings|pictures|images?)\/[^/]+$/i.test(path));
  return say(file, { ...document, inside: media });
}

/** An archive read as a file: what is in it, a line for each. */
function describeArchive(file, archive, notes = []) {
  if (archive.damaged) setDamaged();
  const { name } = file;
  // Once each, as a tar can hold one again after it changed.
  const files = [...new Map(archive.entries.filter(entry => !entry.isFolder).map(entry => [entry.path, entry])).values()];
  const visible = files.filter(({ path }) => !isHidden(path));
  if (visible.length === 0) return { error: `is an archive (${archive.type}) with ${files.length === 0 ? 'nothing' : 'only hidden files'} in it` };
  const text = visible.map(({ path, size }) => `${path}${size === null ? '' : `  (${sizeText(size)})`}`).join('\n');
  notes = [...notes, `These are the names of the ${visible.length} file(s) in it. Read one with its path after this one's, as in "${name}/${visible[0].path}".`];
  if (visible.length < files.length) notes.push(`Not listed: ${files.length - visible.length} hidden.`);
  return say(file, { text, what: `an archive (${archive.type})`, notes });
}

async function readPages(file, opened) {
  if (opened.error) return opened;
  const { count, format } = opened;
  if (fromPage > count) return { error: `has ${count} page${count === 1 ? '' : 's'}, so there is no page ${fromPage}` };
  await send({ name: file.name, format, pages: count });
  let sent = 0;
  let textBytes = 0;
  let imageChars = 0;
  for (let number = fromPage; number <= count; number++) {
    if (sent > 0 && Date.now() - startedAt > options.softMs) break;
    await send({ reading: number });
    let part;
    try {
      part = await opened.readPage(number);
    } catch (error) {
      if (error instanceof MissingPackageError && sent === 0) {
        // No page is to blame, and the next would do no better.
        await send({ reading: null });
        throw error;
      }
      part = { page: number, text: '', failed: true };
    }
    const bytes = Buffer.byteLength(part.text);
    const chars = part.image?.data.length ?? 0;
    // The first page always goes out, and is made to fit by itself.
    if (sent > 0 && (textBytes + bytes > READ_MAX_BYTES || imageChars + chars > options.maxImageChars)) break;
    part.problems = [...part.problems ?? [], ...problems];
    problems.clear();
    await send({ part });
    sent++;
    textBytes += bytes;
    imageChars += chars;
  }
  await send({ reading: null });
  return { attachments: await opened.countAttachments?.() ?? 0 };
}

// Spreadsheets with nothing in them to tell them by.
const OLD_SHEET_RE = /\.(dbf|wk[s1-4]|wq[12]|wb[1-3]|qpw|xlr|wdb|slk)$/i;

async function read(file) {
  const { source, name, names } = file;
  if (source.size === 0) return readTextPart(source, { name, fromLine, fromCharacter });
  const { kind, format } = kindOf(source, names);

  if (kind === 'text') {
    const text = readTextPart(source, { name, isMarkdown: names.some(each => each.endsWith('.md')), keepKeys: names.every(each => each.endsWith('.md')), fromLine, fromCharacter });
    if (text) return text;
  }
  if (kind === 'picture') return readPicture(source, format, options.maxImageChars);
  if (kind === 'pdf') {
    const opened = await openPdf(source, options);
    // A text can start with the very letters that a PDF does.
    const text = opened.error && !names.some(each => /\.pdf$/i.test(each)) && readTextPart(source, { name, fromLine, fromCharacter });
    return text || readPages(file, opened);
  }
  if (kind === 'tiff') return readPages(file, await openTiff(source, options.maxImageChars));
  if (kind === 'sound or video') return { error: `(${sizeText(source.size)}) is sound or video, and a tool can hand over only text and pictures` };
  if (kind === 'packed') {
    const single = await unpackSingle(file);
    if (single.error) return single;
    if (file.unpacked > MAX_DEPTH) return { error: 'is packed too many times over' };
    return read({ ...single, unpacked: (file.unpacked ?? 0) + 1 });
  }
  if (kind === 'zip') {
    const zip = await readZip(file);
    return zip ?? { error: 'can\'t be opened as an archive; it may be damaged, or cut short' };
  }
  if (kind === 'mobi') {
    const book = await readMobi(source);
    if (book) return say(file, book);
  }
  if (kind === 'old office') {
    const document = await readOldOffice(source);
    if (document) {
      const pictures = await oldSlidePictures(source) ?? [];
      return say(file, { ...document, inside: pictures.map(({ path }) => path) });
    }
  }
  if (names.some(each => OLD_SHEET_RE.test(each))) {
    const sheets = await readSheets(source);
    if (sheets) return say(file, sheets);
  }

  // Nothing knows it by its first bytes, so ask what else might.
  if (kind !== 'old office') {
    const archive = await listArchive(source, names[0]);
    if (archive?.locked) return { error: 'needs a password, so it can\'t be opened here' };
    if (archive && archive.entries.length > 0) return describeArchive(file, archive);
    const picture = await readPicture(source, 'little-known', options.maxImageChars);
    if (!picture.error) return picture;
  }
  const encoding = wideEncoding(source);
  if (encoding) return readTextPart(source, { name, encoding, notes: ['It doesn\'t say how its letters are stored, and was read as UTF-16.'], fromLine, fromCharacter });
  const words = wordsIn(source);
  if (words) {
    return say(file, {
      text: words,
      what: 'a file of a kind that can\'t be opened here',
      notes: ['This is the readable text found in it, in the order it is stored; some of it may be missing, broken up, or not part of what the file shows.'],
    });
  }
  return { error: `(${sizeText(source.size)}) is of a kind that can't be opened here, and no readable text was found in it` };
}

let file = { name: options.names[0] };
let result;
try {
  file = await follow({ source: fileSource(0), name: options.names[0], names: options.names }, options.inner ?? '', options.list === true);
  if (file.error) result = { error: file.error };
  else result = options.list ? listing(file) : await read(file);
} catch (error) {
  result = { error: error instanceof MissingPackageError ? 'can\'t be read until Today\'s packages are installed (npm install)' : 'can\'t be read; it may be damaged' };
}
await send({ name: file.name, ...result, damaged: wasDamaged(), done: true });
process.exit(0);

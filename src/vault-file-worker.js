/**
 * Reads one PDF or picture for read_vault_file, in its own process: a file
 * from anywhere may be broken, huge or hostile, and reading it takes seconds
 * of work that would hold up everything else the server does.
 *
 * Usage: node src/vault-file-worker.js '<options as JSON>' < file
 * Started by readMedia in mcp-tools/_vault-file-media.js, with the file as
 * its standard input and none of the server's environment. Writes a JSON
 * object to each line of standard output, a PDF's pages as they are read, so
 * that a page that never ends doesn't take the ones before it along:
 *
 *   PDF:     { pages }, then for each page { reading }, its number, and
 *            { part: { page, text, cut, failed, problems, image } }, then
 *            { reading: null } and { attachments, done }
 *   picture: { width, height, animated, background, image, done }
 *   either:  { error, done }, a sentence without a subject ("needs a password")
 *
 * where `image` is { data, mimeType, width, height }, data in base64; `cut` is
 * how much of the page's text is given when that isn't all of it; and
 * `background` is { color, hides } for a see-through picture: what was put
 * behind it, and whether that hides some of it.
 */

import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { cutToBytes } from './cut-text.js';

// Long edge, in pixels. A letter page is still easy to read at this size, and
// clients refuse larger pictures in a long conversation.
const MAX_EDGE = 2000;
const JPEG_QUALITIES = [80, 65, 50];
// A page with less text than this may be a scan with only a stamp or a page
// number as text, so it is shown as a picture as well.
const LITTLE_TEXT = 200;
const ALMOST_NO_TEXT = 20;

const options = JSON.parse(process.argv[2]);
const startedAt = Date.now();
const send = message => new Promise(resolve => { process.stdout.write(`${JSON.stringify(message)}\n`, resolve); });

// pdf.js reports what it can't draw with console.log. Standard output is ours.
const problems = new Set();
for (const method of ['log', 'info', 'warn', 'error']) {
  console[method] = (...args) => {
    const line = args.join(' ').replace(/^Warning: /, '');
    // Not gaps: mistakes in a font's hinting, and a damaged index rebuilt.
    if (!/^(TT: |Indexing all PDF objects)/.test(line)) problems.add(line.slice(0, 200));
  };
}

/** A canvas as a picture of at most maxChars of base64, smaller if it must be. */
function encode(canvas, maxChars, { lossless = false } = {}) {
  const { width, height } = canvas;
  const picture = (buffer, mimeType) => {
    const data = buffer.toString('base64');
    return data.length <= maxChars ? { data, mimeType, width, height } : null;
  };
  if (lossless) {
    const png = picture(canvas.toBuffer('image/png'), 'image/png');
    if (png) return png;
  }
  for (const quality of JPEG_QUALITIES) {
    const jpeg = picture(canvas.toBuffer('image/jpeg', quality), 'image/jpeg');
    if (jpeg) return jpeg;
  }
  if (Math.max(width, height) < 200) return null;
  return encode(drawn(canvas, 0.7), maxChars);
}

function drawn(source, scale, background = 'white') {
  const canvas = createCanvas(Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale)));
  const context = canvas.getContext('2d');
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Each with the contrast below which something on it counts as lost. Pictures
// are made for white more than for the others, pale colors and all.
const BACKGROUNDS = [['white', 1.07], ['black', 1.5], ['#777777', 1.5]];
const LOST_SHARE = 0.005;

const luminance = (r, g, b) => {
  const [lr, lg, lb] = [r, g, b].map(v => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
};
const LEVELS = [1, 0, luminance(119, 119, 119)];

/**
 * For a see-through picture, white if that hides next to nothing, or else the
 * background that hides least; null for any other picture.
 */
function backgroundFor(image) {
  const small = drawn(image, Math.min(1, 400 / Math.max(image.width, image.height)), null);
  const { data } = small.getContext('2d').getImageData(0, 0, small.width, small.height);
  const lost = BACKGROUNDS.map(() => 0);
  let seen = 0;
  let seeThrough = false;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha < 250) seeThrough = true;
    if (alpha === 0) continue;
    seen += alpha;
    const own = luminance(data[i], data[i + 1], data[i + 2]);
    BACKGROUNDS.forEach(([, least], n) => {
      const contrast = (Math.max(own, LEVELS[n]) + 0.05) / (Math.min(own, LEVELS[n]) + 0.05);
      if (contrast < least) lost[n] += alpha;
    });
  }
  if (!seeThrough) return null;
  const shares = lost.map(amount => (amount / (seen || 1) < LOST_SHARE ? 0 : amount));
  const best = shares.indexOf(Math.min(...shares));
  return { color: BACKGROUNDS[best][0], hides: shares[best] > 0 };
}

function isAnimated(data) {
  const at = (from, to) => data.subarray(from, to).toString('latin1');
  if (at(0, 4) === 'GIF8') {
    const first = data.indexOf('21f904', 0, 'hex');
    return first !== -1 && data.indexOf('21f904', first + 3, 'hex') !== -1;
  }
  if (at(0, 4) === 'RIFF') return at(12, 16) === 'VP8X' && (data[20] & 2) !== 0;
  if (at(1, 4) === 'PNG') {
    // An animation says so before the picture's own data.
    const control = data.indexOf('acTL');
    return control !== -1 && control < data.indexOf('IDAT');
  }
  return at(4, 12) === 'ftypavis';
}

async function readPicture(data) {
  let image;
  try {
    image = await loadImage(data);
  } catch {
    return { error: 'can\'t be opened as a picture; it may be damaged' };
  }
  const { width, height } = image;
  if (!width || !height) return { error: 'can\'t be opened as a picture; it may be damaged' };
  const isJpeg = data[0] === 0xff && data[1] === 0xd8;
  const background = isJpeg ? null : backgroundFor(image);
  const canvas = drawn(image, Math.min(1, MAX_EDGE / Math.max(width, height)), background?.color);
  return { width, height, animated: isAnimated(data), background, image: encode(canvas, options.maxImageChars, { lossless: !isJpeg }) };
}

/** What was typed into a page's form and written on it as notes, which its text leaves out. */
function annotationText(annotations) {
  const lines = [];
  for (const note of annotations) {
    if (note.subtype === 'Widget') {
      const name = note.alternativeText || note.fieldName || 'field';
      let value = note.fieldValue;
      if (note.radioButton) {
        if (!value || value !== note.buttonValue) continue;
      } else if (note.checkBox) {
        value = value && value !== 'Off' ? 'checked' : 'not checked';
      }
      if (Array.isArray(value)) value = value.join(', ');
      if (typeof value === 'string' && value.trim()) lines.push(`[Form field] ${name}: ${value.trim()}`);
    } else if (note.subtype !== 'Popup' && note.contentsObj?.str?.trim()) {
      lines.push(`[Note on the page] ${note.contentsObj.str.trim()}`);
    }
  }
  return lines.join('\n');
}

async function readPdf(data) {
  let reader;
  try {
    reader = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    return { error: 'can\'t be read until Today\'s packages are installed (npm install)' };
  }
  const { getDocument, OPS } = reader;
  const assets = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  let pdf;
  try {
    pdf = await getDocument({
      data: new Uint8Array(data),
      cMapUrl: `${assets}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${assets}/standard_fonts/`,
      wasmUrl: `${assets}/wasm/`,
      iccUrl: `${assets}/iccs/`,
      useSystemFonts: false,
    }).promise;
  } catch (error) {
    if (error.name === 'PasswordException') return { error: 'needs a password, so it can\'t be opened here' };
    return { error: 'can\'t be opened as a PDF; it may be damaged' };
  }

  const pages = pdf.numPages;
  const from = options.fromPage;
  if (from > pages) return { error: `has ${pages} page${pages === 1 ? '' : 's'}, so there is no page ${from}` };
  await send({ pages });
  let sent = 0;
  let textBytes = 0;
  let imageChars = 0;

  for (let number = from; number <= pages; number++) {
    if (sent > 0 && Date.now() - startedAt > options.softMs) break;
    await send({ reading: number });
    let part;
    try {
      part = await readPage(pdf, number, OPS);
    } catch {
      part = { page: number, text: '', failed: true };
    }
    const bytes = Buffer.byteLength(part.text);
    const chars = part.image?.data.length ?? 0;
    // The first page always goes out, and is made to fit by itself.
    if (sent > 0 && (textBytes + bytes > options.maxTextBytes || imageChars + chars > options.maxImageChars)) break;
    part.problems = [...problems];
    problems.clear();
    await send({ part });
    sent++;
    textBytes += bytes;
    imageChars += chars;
  }
  await send({ reading: null });
  const attachments = (await pdf.getAttachments().catch(() => null))?.size ?? 0;
  return { attachments };
}

async function readPage(pdf, number, OPS) {
  const page = await pdf.getPage(number);
  const { items } = await page.getTextContent();
  const plain = items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('').replace(/[ \t]+$/gm, '').trim();
  const letters = plain.replace(/\s/g, '').length;
  const text = [plain, annotationText(await page.getAnnotations())].filter(Boolean).join('\n\n');

  // Reading on in the page a call starts with, which was too long for one part.
  const skip = number === options.fromPage ? options.fromCharacter - 1 : 0;
  const part = { page: number, text: cutToBytes(text.slice(skip), options.maxTextBytes) };
  if (skip + part.text.length < text.length) part.cut = part.text.length;
  if (options.asImages || letters < ALMOST_NO_TEXT || (letters < LITTLE_TEXT && await hasPicture(page, OPS))) {
    part.image = await renderPage(pdf, page).catch(() => null);
    part.failed = !part.image;
  }
  page.cleanup();
  return part;
}

async function hasPicture(page, OPS) {
  const paints = new Set(Object.keys(OPS).filter(name => /^paint.*Image/.test(name)).map(name => OPS[name]));
  const { fnArray } = await page.getOperatorList();
  return fnArray.some(op => paints.has(op));
}

async function renderPage(pdf, page) {
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: MAX_EDGE / Math.max(width, height) });
  const { canvas, context } = pdf.canvasFactory.create(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
  await page.render({ canvas: null, canvasContext: context, viewport }).promise;
  return encode(canvas, options.maxImageChars);
}

let result;
try {
  const data = fs.readFileSync(0);
  result = options.kind === 'pdf' ? await readPdf(data) : await readPicture(data);
} catch {
  result = { error: 'can\'t be read; it may be damaged' };
}
await send({ ...result, done: true });
process.exit(0);

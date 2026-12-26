/**
 * PDFs and pictures for read_vault_file. MCP clients take text and pictures
 * from a tool, not whole files, so a PDF goes out as each page's text, and as
 * a picture of the page where there is no text to speak of (a scan).
 */

import { isUtf8 } from 'buffer';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { errorResult } from '../mcp-safeguards.js';
import { clampInt } from './_shared.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vault-file-worker.js');

// All pictures in one reply, in base64 characters. Claude Desktop refuses
// results over 1 MB, and the text needs its share.
export const MAX_IMAGE_CHARS = 800 * 1000;
// A PDF stops taking on more pages after the first limit; the second is for a
// single page that never ends. Clients give a tool call a few minutes.
const SOFT_MS = 20 * 1000;
export const HARD_MS = 90 * 1000;

const PICTURES = [
  ['JPEG', head => head.startsWith('\xff\xd8\xff')],
  ['PNG', head => head.startsWith('\x89PNG\r\n')],
  ['GIF', head => /^GIF8[79]a/.test(head)],
  ['WebP', head => head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'],
  ['AVIF', head => head.slice(4, 8) === 'ftyp' && /^avi[fs]/.test(head.slice(8, 12))],
  ['BMP', head => head.startsWith('BM') && head.slice(6, 10) === '\0\0\0\0'],
];

// Some PDFs have something else first: a byte order mark, a content type, or
// the 128 bytes an old Mac put there, of which the first is zero.
const PDF_RE = /^(?:\xef\xbb\xbf|application\/pdf|\0[^]{127})?\s*%PDF-/;
// Or a few lines, as text that quotes a PDF does, too.
const PDF_LINE_RE = /[\r\n]%PDF-\d\.\d\s*[\r\n]/;

/** What a file is, by its first bytes, whatever its name says. */
export function mediaKind(headBytes) {
  const head = headBytes.toString('latin1');
  const picture = PICTURES.find(([, matches]) => matches(head));
  if (picture) return { kind: 'image', format: picture[0] };
  const start = head.slice(0, 1024);
  // An ar archive has a line of its own before each file in it.
  const afterLines = PDF_LINE_RE.test(start) && !startsAsUtf8(headBytes) && !head.startsWith('!<arch>');
  return PDF_RE.test(start) || afterLines ? { kind: 'pdf' } : null;
}

/** Whether a file's first bytes are UTF-8, but for a last character that is cut off. */
export const startsAsUtf8 = head => [0, 1, 2, 3].some(cut => isUtf8(head.subarray(0, Math.max(0, head.length - cut))));

/**
 * Read an open file in a child process.
 * @returns {Promise<object>} What vault-file-worker.js writes, as one object
 *   with a PDF's pages in `parts`. If it was stopped or crashed, `error` says
 *   so, beside what it had read by then.
 */
export function readMedia(fd, options, { workerPath = WORKER, hardMs = HARD_MS } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [workerPath, JSON.stringify(options)], {
      // None of this process's secrets: the file may come from anyone.
      env: { PATH: process.env.PATH ?? '' },
      stdio: [fd, 'pipe', 'pipe'],
    });
    const out = [];
    let errors = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
    }, hardMs);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(0, 5000); });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ error: 'can\'t be read, as its reader didn\'t start' });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const result = {};
      try {
        for (const line of Buffer.concat(out).toString('utf8').split('\n')) {
          const { part, ...rest } = JSON.parse(line);
          Object.assign(result, rest);
          if (part) (result.parts ??= []).push(part);
        }
      } catch {
        // The last line: empty, or never finished.
      }
      if (result.done) return resolve(result);
      if (late) result.error = `took longer than ${Math.round(hardMs / 1000)} seconds to read, so reading was stopped`;
      else if (/ERR_MODULE_NOT_FOUND|Cannot find native binding/.test(errors)) result.error = 'can\'t be read until Today\'s packages are installed (npm install)';
      else result.error = 'can\'t be read; it may be damaged, or too large for the memory there is';
      resolve(result);
    });
  });
}

const imageBlock = image => ({ type: 'image', data: image.data, mimeType: image.mimeType });

export async function readPicture(rel, format, fd, run = readMedia) {
  const picture = await run(fd, { kind: 'image', maxImageChars: MAX_IMAGE_CHARS });
  if (picture.error || !picture.images.every(Boolean)) return errorResult(`${rel} ${picture.error || 'can\'t be made small enough to show'}`);
  const { width, height, animated, images } = picture;
  const image = images.reduce((a, b) => (b.width < a.width ? b : a));
  const notes = [`${rel}, a ${format} picture of ${width} × ${height} pixels.`];
  if (image.width !== width) notes.push(`It is shown at ${images.length > 1 ? 'as little as ' : ''}${image.width} × ${image.height}, so fine detail may be lost.`);
  if (animated) notes.push('It is animated; only one frame is shown.');
  if (images.length > 1) notes.push('It is see-through, so it is shown twice: on white, then on black.');
  return { content: [{ type: 'text', text: notes.join(' ') }, ...images.map(imageBlock)] };
}

const listOf = numbers => (numbers.length === 1 ? `Page ${numbers[0]}` : `Pages ${numbers.join(', ')}`);

export async function readPdf(rel, args, fd, maxTextBytes, run = readMedia) {
  const asImages = args.as_images === true;
  const fromPage = clampInt(args.from_page, 1, 1, Number.MAX_SAFE_INTEGER);
  const fromCharacter = clampInt(args.from_character, 1, 1, Number.MAX_SAFE_INTEGER);
  const pdf = await run(fd, { kind: 'pdf', fromPage, fromCharacter, asImages, maxTextBytes, maxImageChars: MAX_IMAGE_CHARS, softMs: SOFT_MS });
  const parts = pdf.parts ?? [];
  if (parts.length === 0) {
    const next = pdf.reading && fromPage < pdf.pages ? `. That was page ${fromPage} of ${pdf.pages}; from_page ${fromPage + 1} starts after it` : '';
    return errorResult(`${rel} ${pdf.error}${next}`);
  }
  if (fromCharacter > 1 && parts[0].text === '' && !parts[0].failed) return errorResult(`Page ${fromPage} of ${rel} has no character ${fromCharacter}`);
  const to = fromPage + parts.length - 1;
  const pagesWhere = test => parts.filter(test).map(part => part.page);
  const notes = [`${rel}, a PDF: pages ${fromPage} to ${to} of ${pdf.pages}.`];
  if (fromCharacter > 1) notes.push(`Page ${fromPage} starts at character ${fromCharacter}.`);
  if (pdf.error && pdf.reading) {
    notes.push(`Page ${to + 1} is missing: it ${pdf.error}.`);
    if (to + 1 < pdf.pages) notes.push(`There is more after it: read on with from_page ${to + 2}.`);
  } else if (to < pdf.pages) {
    notes.push(`There is more: read on with from_page ${to + 1}.`);
  }
  if (pdf.error && !pdf.reading) notes.push('The reader stopped before it could look for files attached inside the PDF.');
  const pictured = pagesWhere(part => part.image);
  if (pictured.length > 0 && !asImages) notes.push(`${listOf(pictured)}: little or no text in the file, as in a scan, so shown as a picture.`);
  if (pictured.length < parts.length && !asImages) {
    notes.push('The rest is the text alone: pictures, handwriting and layout are left out, and a table\'s cells may be out of order. Pass as_images true to see the pages.');
  }
  const failed = pagesWhere(part => part.failed);
  if (failed.length > 0) notes.push(`${listOf(failed)} couldn't be read in full.`);
  for (const { page, cut } of parts.filter(part => part.cut)) {
    const next = (page === fromPage ? fromCharacter : 1) + cut;
    notes.push(`The text of page ${page} is longer than ${maxTextBytes / 1024} KB and is cut: read on with from_page ${page} and from_character ${next}.`);
  }
  const problems = [...new Set(parts.flatMap(part => part.problems ?? []))];
  if (problems.length > 0) {
    notes.push(`${listOf(pagesWhere(part => part.problems?.length))}: something may be missing; the PDF reader said: ${problems.slice(0, 3).join('; ')}.`);
  }
  if (pdf.attachments > 0) notes.push(`The PDF has ${pdf.attachments} file(s) attached inside it, which can't be read here.`);

  const content = [{ type: 'text', text: notes.join(' ') }];
  for (const part of parts) {
    content.push({ type: 'text', text: `--- Page ${part.page} ---\n${part.text}` });
    if (part.image) content.push(imageBlock(part.image));
  }
  return { content };
}

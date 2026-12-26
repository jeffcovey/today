/**
 * PDFs and pictures for read_vault_file. MCP clients take text and pictures
 * from a tool, not whole files, so a PDF goes out as each page's text, and as
 * a picture of the page where there is no text to speak of (a scan).
 */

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
  ['GIF', head => head.startsWith('GIF8')],
  ['WebP', head => head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'],
  ['AVIF', head => head.slice(4, 8) === 'ftyp' && /^avi[fs]/.test(head.slice(8, 12))],
  ['BMP', head => head.startsWith('BM') && head.slice(6, 10) === '\0\0\0\0'],
];

/** What a file is, by its first bytes, whatever its name says. */
export function mediaKind(headBytes) {
  const head = headBytes.toString('latin1');
  if (head.slice(0, 1024).includes('%PDF-')) return { kind: 'pdf' };
  const picture = PICTURES.find(([, matches]) => matches(head));
  return picture ? { kind: 'image', format: picture[0] } : null;
}

/**
 * Read an open file in a child process.
 * @returns {Promise<object>} What vault-file-worker.js writes, or { error }.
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
      if (late) return resolve({ error: `took longer than ${Math.round(hardMs / 1000)} seconds to read, so reading was stopped` });
      if (/ERR_MODULE_NOT_FOUND|Cannot find native binding/.test(errors)) {
        return resolve({ error: 'can\'t be read until Today\'s packages are installed (npm install)' });
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
      } catch {
        resolve({ error: 'can\'t be read; it may be damaged, or too large for the memory there is' });
      }
    });
  });
}

const imageBlock = image => ({ type: 'image', data: image.data, mimeType: image.mimeType });

export async function readPicture(rel, format, fd, run = readMedia) {
  const picture = await run(fd, { kind: 'image', maxImageChars: MAX_IMAGE_CHARS });
  if (picture.error || !picture.image) return errorResult(`${rel} ${picture.error || 'can\'t be made small enough to show'}`);
  const { width, height, frames, image } = picture;
  const notes = [`${rel}, a ${format} picture of ${width} × ${height} pixels.`];
  if (image.width !== width) notes.push(`It is shown at ${image.width} × ${image.height}, so fine detail may be lost.`);
  if (frames > 1) notes.push('It is animated; only the first frame is shown.');
  return { content: [{ type: 'text', text: notes.join(' ') }, imageBlock(image)] };
}

const listOf = numbers => (numbers.length === 1 ? `Page ${numbers[0]}` : `Pages ${numbers.join(', ')}`);

export async function readPdf(rel, args, fd, maxTextBytes, run = readMedia) {
  const asImages = args.as_images === true;
  const fromPage = clampInt(args.from_page, 1, 1, Number.MAX_SAFE_INTEGER);
  const pdf = await run(fd, { kind: 'pdf', fromPage, asImages, maxTextBytes, maxImageChars: MAX_IMAGE_CHARS, softMs: SOFT_MS });
  if (pdf.error) {
    const more = /^took longer/.test(pdf.error) ? '. Another from_page may work' : '';
    return errorResult(`${rel} ${pdf.error}${more}`);
  }
  const pagesWhere = test => pdf.parts.filter(test).map(part => part.page);
  const notes = [`${rel}, a PDF: pages ${pdf.from} to ${pdf.to} of ${pdf.pages}.`];
  if (pdf.to < pdf.pages) notes.push(`There is more: read on with from_page ${pdf.to + 1}.`);
  const pictured = pagesWhere(part => part.image);
  if (pictured.length > 0 && !asImages) notes.push(`${listOf(pictured)}: little or no text in the file, as in a scan, so shown as a picture.`);
  if (pictured.length < pdf.parts.length) {
    notes.push('The rest is the text alone: pictures, handwriting and layout are left out, and a table\'s cells may be out of order. Pass as_images true to see the pages.');
  }
  const failed = pagesWhere(part => part.failed);
  if (failed.length > 0) notes.push(`${listOf(failed)} couldn't be read in full.`);
  const cut = pagesWhere(part => part.cut);
  if (cut.length > 0) notes.push(`${listOf(cut)}: the text is longer than ${maxTextBytes / 1024} KB and is cut.`);
  if (pdf.problems.length > 0) notes.push(`Something on these pages may be missing; the PDF reader said: ${pdf.problems.slice(0, 3).join('; ')}.`);
  if (pdf.attachments > 0) notes.push(`The PDF has ${pdf.attachments} file(s) attached inside it, which can't be read here.`);

  const content = [{ type: 'text', text: notes.join(' ') }];
  for (const part of pdf.parts) {
    content.push({ type: 'text', text: `--- Page ${part.page} ---\n${part.text}` });
    if (part.image) content.push(imageBlock(part.image));
  }
  return { content };
}

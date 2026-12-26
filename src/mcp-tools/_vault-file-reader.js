/**
 * The far end of read_vault_file and list_vault_files, for what takes more than
 * reading a small text file: starts src/vault-files/worker.js, and puts what it
 * says into a reply. MCP clients take text and pictures from a tool, not whole
 * files, so a PDF goes out as each page's text, and as a picture of the page
 * where there is no text to speak of (a scan).
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { getConfiguredTimezone } from '../date-utils.js';
import { errorResult } from '../mcp-safeguards.js';
import { READ_MAX_BYTES } from '../vault-files/text.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vault-files', 'worker.js');

// All pictures in one reply, in base64 characters. Claude Desktop refuses
// results over 1 MB, and the text needs its share.
export const MAX_IMAGE_CHARS = 800 * 1000;
// A document stops taking on more pages after the first limit; the second is
// for a single page that never ends. Clients give a tool call a few minutes.
const SOFT_MS = 20 * 1000;
export const HARD_MS = 90 * 1000;

/**
 * Read an open file in a child process.
 * @param {number} fd
 * @param {object} options `names`, the file's own and that of the link to it;
 *   `inner`, a path that goes on inside it; `list` and `recursive` for what is
 *   in it, or fromLine, fromCharacter, fromPage and asImages.
 * @returns {Promise<object>} What the worker writes, as one object with a
 *   document's pages in `parts`. If it was stopped or crashed, `error` says so,
 *   beside what it had read by then.
 */
export function runReader(fd, options, { workerPath = WORKER, hardMs = HARD_MS } = {}) {
  const asked = { fromLine: 1, fromCharacter: 1, fromPage: 1, maxImageChars: MAX_IMAGE_CHARS, softMs: SOFT_MS, ...options };
  return new Promise(resolve => {
    const child = spawn(process.execPath, [workerPath, JSON.stringify(asked)], {
      // None of this process's secrets: the file may come from anyone. Some
      // archives have times that are shown in the zone that is set.
      env: { PATH: process.env.PATH ?? '', TZ: getConfiguredTimezone() },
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

export const DAMAGED = 'The archive is damaged, so some of this may be wrong or missing.';

/** What the reader said about a file, as a tool's reply. */
export function readerReply(result, { rel, fromPage, fromCharacter, asImages }) {
  const { damaged, ...sound } = result;
  if (damaged) {
    const reply = readerReply(sound, { rel, fromPage, fromCharacter, asImages });
    reply.content[0].text += `${sound.error && !sound.pages ? '.' : ''} ${DAMAGED}`;
    return reply;
  }
  const name = result.name ?? rel;
  if (result.pages) return pagesReply(name, result, { fromPage, fromCharacter, asImages });
  if (result.error) return errorResult(`${name} ${result.error}`);
  if (result.images) return pictureReply(name, result);
  return { content: [{ type: 'text', text: result.lead }, { type: 'text', text: result.text }] };
}

function pictureReply(name, { format, width, height, animated, others, images }) {
  const image = images.reduce((a, b) => (b.width < a.width ? b : a));
  const notes = [`${name}, a ${format === 'little-known' ? '' : `${format} `}picture of ${width} × ${height} pixels.`];
  if (image.width !== width) notes.push(`It is shown at ${images.length > 1 ? 'as little as ' : ''}${image.width} × ${image.height}, so fine detail may be lost.`);
  if (animated) notes.push('It is animated; only one frame is shown.');
  if (others > 0) notes.push(`The file holds ${others} more picture(s), which aren't shown.`);
  if (images.length > 1) notes.push('It is see-through, so it is shown twice: on white, then on black.');
  return { content: [{ type: 'text', text: notes.join(' ') }, ...images.map(imageBlock)] };
}

const listOf = numbers => (numbers.length === 1 ? `Page ${numbers[0]}` : `Pages ${numbers.join(', ')}`);

function pagesReply(name, result, { fromPage, fromCharacter, asImages }) {
  const { format, pages, parts = [], error, reading, attachments } = result;
  if (parts.length === 0) {
    const next = reading && fromPage < pages ? `. That was page ${fromPage} of ${pages}; from_page ${fromPage + 1} starts after it` : '';
    return errorResult(`${name} ${error}${next}`);
  }
  if (fromCharacter > 1 && parts[0].text === '' && !parts[0].failed) return errorResult(`Page ${fromPage} of ${name} has no character ${fromCharacter}`);
  const to = fromPage + parts.length - 1;
  const pagesWhere = test => parts.filter(test).map(part => part.page);
  const notes = [`${name}, a ${format}: pages ${fromPage} to ${to} of ${pages}.`];
  if (fromCharacter > 1) notes.push(`Page ${fromPage} starts at character ${fromCharacter}.`);
  if (error && reading) {
    notes.push(`Page ${to + 1} is missing: it ${error}.`);
    if (to + 1 < pages) notes.push(`There is more after it: read on with from_page ${to + 2}.`);
  } else if (to < pages) {
    notes.push(`There is more: read on with from_page ${to + 1}.`);
  }
  if (error && !reading) notes.push('The reader stopped before it could look for files attached inside it.');
  if (format === 'PDF' && !asImages) {
    const pictured = pagesWhere(part => part.image);
    if (pictured.length > 0) notes.push(`${listOf(pictured)}: little or no text in the file, as in a scan, so shown as a picture.`);
    if (pictured.length < parts.length) {
      notes.push('The rest is the text alone: pictures, handwriting and layout are left out, and a table\'s cells may be out of order. Pass as_images true to see the pages.');
    }
  }
  const failed = pagesWhere(part => part.failed);
  if (failed.length > 0) notes.push(`${listOf(failed)} couldn't be read in full.`);
  for (const { page, cut } of parts.filter(part => part.cut)) {
    const next = (page === fromPage ? fromCharacter : 1) + cut;
    notes.push(`The text of page ${page} is longer than ${READ_MAX_BYTES / 1024} KB and is cut: read on with from_page ${page} and from_character ${next}.`);
  }
  const problems = [...new Set(parts.flatMap(part => part.problems ?? []))];
  if (problems.length > 0) {
    notes.push(`${listOf(pagesWhere(part => part.problems?.length))}: something may be missing; the reader said: ${problems.slice(0, 3).join('; ')}.`);
  }
  if (attachments > 0) notes.push(`The PDF has ${attachments} file(s) attached inside it, which can't be read here.`);

  const content = [{ type: 'text', text: notes.join(' ') }];
  for (const part of parts) {
    content.push({ type: 'text', text: `--- Page ${part.page} ---\n${part.text}` });
    if (part.image) content.push(imageBlock(part.image));
  }
  return { content };
}

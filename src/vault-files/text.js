/**
 * Text files of any size for read_vault_file, a part at a time. The file is
 * read in pieces, so only the part that goes out is ever in memory.
 *
 * A source is { size, read(position, length) }: an open file, or bytes that
 * were unpacked from one.
 */

import fs from 'fs';

/** The most text in one reply; MCP clients take about 150,000 characters. */
export const READ_MAX_BYTES = 100 * 1024;
const PIECE_BYTES = 1024 * 1024;
const UTF16_RE = /^(fffe|feff)/;
// PEM and OpenPGP, SSH2, and PuTTY keys.
const PRIVATE_KEY_RE = /---- ?BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)? ?----|(?:^|\n)PuTTY-User-Key-File-\d/;

export function fileSource(fd) {
  const { size } = fs.fstatSync(fd);
  return {
    size,
    read(position, length) {
      const buffer = Buffer.allocUnsafe(Math.max(0, Math.min(length, size - position)));
      let filled = 0;
      while (filled < buffer.length) {
        const count = fs.readSync(fd, buffer, filled, Math.min(buffer.length - filled, 2 ** 30), position + filled);
        if (count === 0) break;
        filled += count;
      }
      return buffer.subarray(0, filled);
    },
  };
}

export const bufferSource = buffer => ({ size: buffer.length, read: (position, length) => buffer.subarray(position, position + length) });
export const wholeOf = source => source.read(0, source.size);

/** The start of `text`, up to so many bytes of UTF-8, without half a character at its end. */
export function cutToBytes(text, maxBytes) {
  // More characters than bytes never fit, and the rest can be very long.
  const bytes = Buffer.from(text.slice(0, maxBytes)).subarray(0, maxBytes);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: true });
}

/** Text without the spaces and tabs at the ends of its lines. */
export const trimLines = text => text.split('\n').map(line => {
  // Not by a pattern, which takes ages for a very long run of spaces.
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return line.slice(0, end);
}).join('\n');

/** A name with the differences left out that a caller can't be expected to send back. */
export const plainName = name => name.normalize('NFKC').replace(/[\u2018\u2019]/g, '\'').replace(/\s+/g, ' ').trim();

export const sizeText = bytes => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function* pieces(source) {
  for (let at = 0; at < source.size; at += PIECE_BYTES) yield source.read(at, PIECE_BYTES);
}

function* decoded(source, encoding) {
  const decoder = new TextDecoder(encoding, { ignoreBOM: !encoding.startsWith('utf-16') });
  for (const piece of pieces(source)) yield decoder.decode(piece, { stream: true });
  yield decoder.decode();
}

function countControls(bytes) {
  let count = 0;
  for (const byte of bytes) if (byte < 32 && (byte < 7 || byte > 13) && byte !== 27) count++;
  return count;
}

// Few text files have any; a stray one, as from a log cut off by a crash, is no reason to refuse.
const tooMany = (controls, size) => controls > Math.max(2, size / 100);

/** Whether a file's first bytes can't be the start of a text file. */
export const looksBinary = head => !UTF16_RE.test(head.toString('hex', 0, 2)) && tooMany(countControls(head), head.length);

/**
 * How to read a source as text, or null if it isn't text. `note` says what may
 * be wrong, as old files may not be UTF-8, and nothing in them says what they are.
 */
export function textEncoding(source, { isMarkdown = false } = {}) {
  const bom = source.read(0, 2).toString('hex');
  if (UTF16_RE.test(bom)) return { encoding: bom === 'fffe' ? 'utf-16le' : 'utf-16be' };
  const strict = new TextDecoder('utf-8', { fatal: true });
  let valid = true;
  let controls = 0;
  for (const piece of pieces(source)) {
    controls += countControls(piece);
    try {
      if (valid) strict.decode(piece, { stream: true });
    } catch {
      valid = false;
    }
  }
  try {
    if (valid) strict.decode();
  } catch {
    valid = false;
  }
  if (tooMany(controls, source.size) && !(isMarkdown && valid)) return null;
  if (valid) return { encoding: 'utf-8' };

  // Letters that are right in UTF-8 are no accident, so a wrong byte among them is.
  let balance = 0;
  for (const text of decoded(source, 'utf-8')) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 127) balance += code === 0xfffd ? -1 : 1;
    }
  }
  if (balance >= 0) return { encoding: 'utf-8', note: 'Some bytes in it aren\'t UTF-8 and are shown as \uFFFD.' };
  return { encoding: 'windows-1252', note: 'It isn\'t UTF-8 and was read as windows-1252, so some characters may be wrong.' };
}

/**
 * The lines of a source from a line and character on, as many as fit.
 * @param {object} options `name` to call it by, `what` it is if not a plain
 *   text file, `notes` to add, `keepKeys` to give out private keys, and
 *   `encoding`, if known.
 * @returns {{lead, text} | {error} | null} null if it isn't text; `error` is a
 *   sentence without a subject.
 */
export function readTextPart(source, { name, what = '', notes = [], isMarkdown = false, keepKeys = isMarkdown, encoding = null, fromLine = 1, fromCharacter = 1 }) {
  const how = encoding ? { encoding } : textEncoding(source, { isMarkdown });
  if (!how) return null;

  let line = 1;
  let column = 0; // Characters of this line gone by.
  let firstLength = 0; // Of the line that was asked for.
  const taken = [];
  let bytes = 0;
  let pending = '';
  let full = false;
  let cut = null;
  let tail = '';

  const take = segment => {
    if (!full && line >= fromLine) {
      pending += line === fromLine ? segment.slice(Math.max(0, fromCharacter - 1 - column)) : segment;
      if (pending.length > READ_MAX_BYTES || Buffer.byteLength(pending) > READ_MAX_BYTES) {
        full = true;
        if (taken.length === 0) cut = cutToBytes(pending, READ_MAX_BYTES);
      }
    }
    column += segment.length;
  };
  const endLine = () => {
    if (line === fromLine) firstLength = column;
    if (full || line < fromLine) return;
    bytes += Buffer.byteLength(pending) + 1;
    if (taken.length > 0 && bytes > READ_MAX_BYTES) full = true;
    else taken.push(pending);
    pending = '';
  };

  for (const text of decoded(source, how.encoding)) {
    if (!keepKeys && PRIVATE_KEY_RE.test(tail + text)) return { error: 'holds a private key, so it isn\'t read out here' };
    tail = (tail + text).slice(-100);
    let at = 0;
    for (let next = text.indexOf('\n'); next !== -1; next = text.indexOf('\n', at)) {
      take(text.slice(at, next));
      endLine();
      line++;
      column = 0;
      at = next + 1;
    }
    take(text.slice(at));
  }
  endLine();

  if (fromLine > line) return { error: `has ${line} lines, so there is no line ${fromLine}` };
  if (fromCharacter > Math.max(1, firstLength)) return { error: `has a line ${fromLine} of ${firstLength} characters, so there is no character ${fromCharacter}` };
  const end = cut === null ? fromLine + taken.length - 1 : fromLine;
  const said = [`${name}${what && `, ${what}`}, lines ${fromLine} to ${end} of ${line}.`];
  if (how.note) said.push(how.note);
  if (fromCharacter > 1) said.push(`Line ${fromLine} starts at character ${fromCharacter}.`);
  if (cut !== null) {
    said.push(`Line ${fromLine} is longer than ${READ_MAX_BYTES / 1024} KB and is cut. There is more: read on with from_line ${fromLine} and from_character ${fromCharacter + cut.length}.`);
  } else if (end < line) {
    said.push(`There is more: read on with from_line ${end + 1}.`);
  }
  return { lead: [...said, ...notes].join(' '), text: cut ?? taken.join('\n') };
}

/** The encoding of a text in letters of two bytes that doesn't say so at its start, or null. */
export function wideEncoding(source) {
  const head = source.read(0, 4096);
  const pairs = head.length >> 1;
  // Of most letters one byte is zero, always the same one.
  const zeros = [0, 0];
  for (let i = 0; i < pairs * 2; i++) if (head[i] === 0) zeros[i % 2]++;
  if (pairs < 4 || source.size % 2 !== 0) return null;
  const encoding = zeros[1] > zeros[0] ? 'utf-16le' : 'utf-16be';
  if (Math.max(...zeros) < pairs * 0.7 || Math.min(...zeros) > 0) return null;
  // The rest of it may be something else.
  let wrong = 0;
  for (const text of decoded(source, encoding)) wrong += text.match(/[\0-\x06\x0e-\x1a\x1c-\x1f\x7f-\x9f\ufffd]/g)?.length ?? 0;
  return tooMany(wrong, source.size / 2) ? null : encoding;
}

/**
 * The readable text in a file of a kind that nothing here knows, as whole
 * words among its other bytes, in one-byte letters or two. Null if there is
 * next to none.
 */
export function wordsIn(source) {
  const kept = [];
  let length = 0;
  const keep = run => {
    // Chance makes short runs of letters and signs, but hardly words.
    if (!/[A-Za-z]{4}/.test(run) || !/[aeiouy]/i.test(run)) return;
    const letters = run.match(/[\p{L}\p{N} .,;:'"()/@-]/gu)?.length ?? 0;
    if (letters < run.length * 0.8) return;
    kept.push(run.trim());
    length += run.length;
  };
  const oneByte = /[\t\x20-\x7e\xa0-\xff]{6,}/g;
  const twoByte = /(?:[\t\x20-\x7e\xa0-\xff]\0){6,}/g;
  for (const piece of pieces(source)) {
    // A run on the edge of two pieces comes in two parts.
    const text = piece.toString('latin1');
    const found = [
      ...text.matchAll(oneByte),
      ...[...text.matchAll(twoByte)].map(match => Object.assign([match[0].replace(/\0/g, '')], { index: match.index })),
    ].sort((a, b) => a.index - b.index);
    for (const [run] of found) keep(run);
  }
  return length >= 40 && length > source.size / 500 ? kept.join('\n') : null;
}

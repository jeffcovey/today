/** What a file is, by its first bytes rather than its name. */

import { SINGLE_FILE_RE } from './archive.js';
import { looksBinary } from './text.js';
import { isUtf8 } from 'buffer';

export const HEAD_BYTES = 8192;

const PICTURES = [
  ['JPEG', head => head.startsWith('\xff\xd8\xff')],
  ['PNG', head => head.startsWith('\x89PNG\r\n')],
  ['GIF', head => /^GIF8[79]a/.test(head)],
  ['WebP', head => head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'],
  ['AVIF', head => /^[^]{4}ftypavi[fs]/.test(head)],
  ['HEIC', head => /^[^]{4}ftyp(he(ic|ix|im|is|vc|vx)|mif1|msf1)/.test(head)],
  ['BMP', head => head.startsWith('BM') && head.slice(6, 10) === '\0\0\0\0'],
];

// MCP clients take text and pictures from a tool, and nothing that sounds or moves.
const SOUND_OR_VIDEO = [
  /^(ID3|OggS|fLaC|MThd|FLV\x01|\.RMF|\x1aE\xdf\xa3|0&\xb2u\x8ef\xcf\x11|FORM[^]{4}AIF|\0\0\x01[\xb3\xba]|#!AMR)/,
  /^RIFF[^]{4}(WAVE|AVI |RMID)/,
  // Not a Canon camera's raw photo, which starts like a film, nor a tar whose first name reads like one.
  /^(?![^]{257}ustar)[^]{4}(ftyp(?!crx )|moov|mdat|wide|free)/,
  // An MPEG audio frame: twelve set bits, then a layer, bit rate and sample rate that exist.
  /^\xff[\xe2-\xe7\xf2-\xf7\xfa-\xff][\x10-\xeb]/,
  // An AAC one, and the packets of a broadcast.
  /^\xff[\xf0\xf1\xf8\xf9]/,
  /^G[^]{187}G[^]{187}G/,
  /^[^]{4}G[^]{191}G[^]{191}G/,
];

// Some PDFs have something else first: a byte order mark, a content type, or
// the 128 bytes an old Mac put there, of which the first is zero.
const PDF_RE = /^(?:\xef\xbb\xbf|application\/pdf|\0[^]{127})?\s*%PDF-/;
// Or a few lines, but text that quotes a PDF does, too, so there the name decides.
const PDF_LINE_RE = /[\r\n]%PDF-\d\.\d\s*[\r\n]/;

// The last character may be cut off, where the start of a file ends.
const startsAsUtf8 = head => [0, 1, 2, 3].some(cut => isUtf8(head.subarray(0, Math.max(0, head.length - cut))));

/**
 * @param {Buffer} bytes The first HEAD_BYTES of the file.
 * @param {string[]} names Its name, and that of the link to it, if it has one.
 * @returns {{kind: string, format?: string}} `text` if it may be text, `unknown`
 *   if it can't be and nothing here knows it.
 */
export function fileKind(bytes, names) {
  const isBinary = looksBinary(bytes);
  // A note may start with the very bytes it is about, or have control characters that came along with a copied text.
  if (names.some(name => name.endsWith('.md')) && (!isBinary || startsAsUtf8(bytes))) return { kind: 'text' };
  const head = bytes.toString('latin1');
  const picture = PICTURES.find(([, matches]) => matches(head));
  // GIF and BMP start with letters, as a text can, too.
  if (picture && (isBinary || !startsAsUtf8(bytes))) return { kind: 'picture', format: picture[0] };
  const start = head.slice(0, 1024);
  if (PDF_RE.test(start) || (names.some(name => /\.pdf$/i.test(name)) && PDF_LINE_RE.test(start))) return { kind: 'pdf' };
  if (/^(II\*\0|MM\0\*)/.test(head)) return { kind: 'tiff' };
  if (/^PK(\x03\x04|\x05\x06|\x07\x08)/.test(head)) return { kind: 'zip' };
  // A short one may have nothing in it that no text has.
  if ((isBinary || !startsAsUtf8(bytes)) && SINGLE_FILE_RE.test(head)) return { kind: 'packed' };
  // Brotli starts with nothing that tells it.
  if (names.some(name => /\.br$/i.test(name)) && !startsAsUtf8(bytes)) return { kind: 'packed' };
  if (!isBinary) return { kind: 'text' };
  if (head.startsWith('\xd0\xcf\x11\xe0')) return { kind: 'old office' };
  if (/^(BOOKMOBI|TEXtREAd)$/.test(head.slice(60, 68))) return { kind: 'mobi' };
  if (SOUND_OR_VIDEO.some(pattern => pattern.test(head))) return { kind: 'sound or video' };
  return { kind: 'unknown' };
}

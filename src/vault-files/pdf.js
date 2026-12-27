/** PDFs: each page's text, and a picture of a page with little or none. */

import path from 'path';
import { createRequire } from 'module';
import { loadPackage } from './packages.js';
import { canvasPackage, encode, MAX_EDGE } from './pictures.js';
import { cutToBytes, READ_MAX_BYTES, trimLines } from './text.js';

// A page with less text than this may be a scan with only a stamp or a page
// number as text, so it is shown as a picture as well.
const LITTLE_TEXT = 200;
const ALMOST_NO_TEXT = 20;
// A PDF annotation's flags, by the PDF standard.
const HIDDEN = 2;
const NO_VIEW = 32;

/** What was typed into a page's form and written on it as notes, which its text leaves out. */
function annotationText(annotations) {
  const lines = [];
  for (const note of annotations) {
    // Not what a reader of the page wouldn't see.
    if (note.annotationFlags & (HIDDEN | NO_VIEW)) continue;
    if (note.subtype === 'Widget') {
      const name = note.alternativeText || note.fieldName || 'field';
      let value = note.fieldValue;
      if (note.radioButton) {
        if (!value || value !== note.buttonValue) continue;
      } else if (note.checkBox) {
        value = value && value !== 'Off' ? 'checked' : 'not checked';
      }
      if (Array.isArray(value)) value = value.join(', ');
      if (note.password && value) value = '(a password, not read out)';
      if (typeof value === 'string' && value.trim()) lines.push(`[Form field] ${name}: ${value.trim()}`);
      continue;
    }
    if (note.subtype === 'FileAttachment') lines.push(`[File attached to the page, which can't be read here] ${note.file?.filename ?? ''}`.trim());
    if (!['Popup', 'Link'].includes(note.subtype) && note.contentsObj?.str?.trim()) lines.push(`[Note on the page] ${note.contentsObj.str.trim()}`);
  }
  return lines.join('\n');
}

/** @returns {Promise<{format, count, readPage, countAttachments} | {error}>} */
export async function openPdf(source, { fromPage, fromCharacter, asImages, maxImageChars }) {
  const { getDocument, OPS, PDFDataRangeTransport } = await loadPackage('pdfjs-dist/legacy/build/pdf.mjs');
  const assets = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

  // Read as pdf.js asks, so a large file needn't fit in memory.
  class Range extends PDFDataRangeTransport {
    requestDataRange(begin, end) {
      queueMicrotask(() => this.onDataRange(begin, new Uint8Array(source.read(begin, end - begin))));
    }
  }
  let pdf;
  try {
    pdf = await getDocument({
      range: new Range(source.size, null),
      disableAutoFetch: true,
      disableStream: true,
      rangeChunkSize: 512 * 1024,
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

  async function hasPicture(page) {
    const paints = new Set(Object.keys(OPS).filter(name => /^paint.*Image/.test(name)).map(name => OPS[name]));
    const { fnArray } = await page.getOperatorList();
    return fnArray.some(op => paints.has(op));
  }

  async function renderPage(page) {
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: MAX_EDGE / Math.max(width, height) });
    const { canvas, context } = pdf.canvasFactory.create(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
    await page.render({ canvas: null, canvasContext: context, viewport }).promise;
    return encode(canvas, maxImageChars);
  }

  return {
    format: 'PDF',
    count: pdf.numPages,
    countAttachments: async () => (await pdf.getAttachments().catch(() => null))?.size ?? 0,
    async readPage(number) {
      const page = await pdf.getPage(number);
      // Without it, the page is shown as a picture.
      const { items } = await page.getTextContent().catch(() => ({ items: [] }));
      const plain = trimLines(items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('')).trim();
      const letters = plain.replace(/\s/g, '').length;
      const annotations = await page.getAnnotations().catch(() => null);
      const text = [plain, annotations && annotationText(annotations)].filter(Boolean).join('\n\n');

      // Reading on in the page a call starts with, which was too long for one part.
      const skip = number === fromPage ? fromCharacter - 1 : 0;
      const part = { page: number, text: cutToBytes(text.slice(skip), READ_MAX_BYTES) };
      if (skip + part.text.length < text.length) part.cut = part.text.length;
      if (asImages || letters < ALMOST_NO_TEXT || (letters < LITTLE_TEXT && await hasPicture(page).catch(() => true))) {
        part.image = await renderPage(page).catch(() => null);
        // Without that package no picture can be made, whatever the PDF is like.
        if (!part.image && !text) await canvasPackage();
        part.failed = !part.image;
      }
      if (!annotations) part.failed = true;
      page.cleanup();
      return part;
    },
  };
}

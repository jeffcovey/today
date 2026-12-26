/** Pictures of any format, as PNG or JPEG of a size that MCP clients take. */

import { createRequire } from 'module';
import { loadPackage } from './packages.js';
import { wholeOf } from './text.js';

// Long edge, in pixels. A letter page is still easy to read at this size, and
// clients refuse larger pictures in a long conversation.
export const MAX_EDGE = 2000;
const JPEG_QUALITIES = [80, 65, 50];

const canvasPackage = () => loadPackage('@napi-rs/canvas');

/** A canvas as a picture of at most maxChars of base64, smaller if it must be. */
export async function encode(canvas, maxChars, { lossless = false } = {}) {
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
  return encode(await drawn(canvas, 0.7), maxChars);
}

async function drawn(source, scale, background = 'white') {
  const { createCanvas } = await canvasPackage();
  const canvas = createCanvas(Math.max(1, Math.round(source.width * scale)), Math.max(1, Math.round(source.height * scale)));
  const context = canvas.getContext('2d');
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function isSeeThrough(image) {
  const small = await drawn(image, Math.min(1, 400 / Math.max(image.width, image.height)), null);
  const { data } = small.getContext('2d').getImageData(0, 0, small.width, small.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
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

/** Plain pixels as something that can be drawn. */
async function canvasOf({ data, width, height }) {
  const { createCanvas, ImageData } = await canvasPackage();
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height), 0, 0);
  return canvas;
}

async function load(data, format) {
  const { loadImage } = await canvasPackage();
  if (format !== 'HEIC') {
    try {
      return { image: await loadImage(data) };
    } catch {
      if (format !== 'AVIF') return {};
    }
  }
  const { default: heic } = await loadPackage('heic-decode');
  try {
    const all = await heic.all({ buffer: data });
    return { image: await canvasOf(await all[0].decode()), others: all.length - 1 };
  } catch {
    // An AVIF can go by HEIC's general name.
    return { image: await loadImage(data).catch(() => null) };
  }
}

const DAMAGED = { error: 'can\'t be opened as a picture; it may be damaged' };

/** @returns {Promise<{format, width, height, animated, others, images} | {error}>} */
export async function readPicture(source, format, maxImageChars) {
  const data = wholeOf(source);
  const { image, others = 0 } = await load(data, format);
  if (!image?.width || !image.height) return DAMAGED;
  const { width, height } = image;
  const isJpeg = format === 'JPEG';
  const isPhoto = isJpeg || format === 'HEIC';
  // Whatever one background hides shows on the other.
  const backgrounds = !isJpeg && await isSeeThrough(image) ? ['white', 'black'] : ['white'];
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  const maxChars = Math.floor(maxImageChars / backgrounds.length);
  const images = [];
  for (const color of backgrounds) images.push(await encode(await drawn(image, scale, color), maxChars, { lossless: !isPhoto }));
  if (!images.every(Boolean)) return { error: 'can\'t be made small enough to show' };
  return { format, width, height, animated: isAnimated(data), others, images };
}

/** A TIFF, which can hold many pages, as a scanner or a fax makes them. */
export async function openTiff(source, maxImageChars) {
  await loadPackage('utif2');
  // It looks for its helper the old way, which an import doesn't give it.
  const UTIF = createRequire(import.meta.url)('utif2');
  const data = wholeOf(source);
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.length);
  let pages;
  try {
    pages = UTIF.decode(buffer).filter(page => page.t256 && page.t257);
  } catch {
    return DAMAGED;
  }
  if (pages.length === 0) return DAMAGED;
  return {
    format: 'TIFF',
    count: pages.length,
    async readPage(number) {
      const page = pages[number - 1];
      UTIF.decodeImage(buffer, page);
      const { width, height } = page;
      const canvas = await canvasOf({ data: UTIF.toRGBA8(page), width, height });
      const image = await encode(await drawn(canvas, Math.min(1, MAX_EDGE / Math.max(width, height))), maxImageChars);
      delete page.data;
      return { page: number, text: '', image, failed: !image };
    },
  };
}

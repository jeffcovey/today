/** Pictures of any format, as PNG or JPEG of a size that MCP clients take. */

import { loadPackage } from './packages.js';
import { wholeOf } from './text.js';

// Long edge, in pixels. A letter page is still easy to read at this size, and
// clients refuse larger pictures in a long conversation.
export const MAX_EDGE = 2000;
const JPEG_QUALITIES = [80, 65, 50];

export const canvasPackage = () => loadPackage('@napi-rs/canvas');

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
  // It knows most names of the format, but not these two.
  if (/^he(im|is)$/.test(data.toString('latin1', 8, 12))) data = Buffer.concat([data.subarray(0, 8), Buffer.from('heic'), data.subarray(12)]);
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

// Which utif2 reads. Of any other it makes a black page, and doesn't say so.
const TIFF_PACKINGS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 32767, 32773, 32809, 32946, 34316, 34676, 34713, 34892]);

/** A picture whose dots were not square, as a fax's aren't, in its true shape. */
async function squared(canvas, across, down) {
  if (!across || !down) return canvas;
  // Each is a fraction.
  const ratio = (across[0] / across[1]) / (down[0] / down[1]);
  if (!(ratio > 0.2 && ratio < 5) || Math.abs(ratio - 1) < 0.01) return canvas;
  const { createCanvas } = await canvasPackage();
  const shaped = createCanvas(Math.round(canvas.width / Math.min(1, ratio)), Math.round(canvas.height * Math.max(1, ratio)));
  shaped.getContext('2d').drawImage(canvas, 0, 0, shaped.width, shaped.height);
  return shaped;
}

/** A picture the right way up, by the number a scanner or camera leaves in it. */
function turned(canvas, orientation, { createCanvas }) {
  const { width: w, height: h } = canvas;
  const how = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
  }[orientation];
  if (!how) return canvas;
  const right = orientation > 4 ? createCanvas(h, w) : createCanvas(w, h);
  const context = right.getContext('2d');
  context.setTransform(...how);
  context.drawImage(canvas, 0, 0);
  return right;
}

/** A TIFF, which can hold many pages, as a scanner or a fax makes them. */
export async function openTiff(source, maxImageChars) {
  // It looks for its helper the old way, which an import doesn't give it.
  const UTIF = await loadPackage('utif2', { old: true });
  // It asks a browser's window for help with colors meant for print, and does without if there is none in it.
  globalThis.window ??= {};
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
      const packing = page.t259?.[0] ?? 1;
      if (!TIFF_PACKINGS.has(packing)) return { page: number, text: '', image: null, failed: true, problems: [`it is compressed in a way (${packing}) that can't be read here`] };
      UTIF.decodeImage(buffer, page);
      const { width, height } = page;
      const plain = await canvasOf({ data: UTIF.toRGBA8(page), width, height });
      const canvas = turned(await squared(plain, page.t282?.[0], page.t283?.[0]), page.t274?.[0], await canvasPackage());
      const image = await encode(await drawn(canvas, Math.min(1, MAX_EDGE / Math.max(canvas.width, canvas.height))), maxImageChars);
      delete page.data;
      return { page: number, text: '', image, failed: !image };
    },
  };
}

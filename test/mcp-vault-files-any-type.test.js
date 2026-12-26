/**
 * list_vault_files, and read_vault_file on files that aren't Markdown, called
 * directly on a temporary vault. PDFs and pictures go through the real worker.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { tools, READ_MAX_BYTES } from '../src/mcp-tools/vault-files.js';
import { readMedia, readPdf, MAX_IMAGE_CHARS } from '../src/mcp-tools/_vault-file-media.js';
import { clearConfigCache } from '../src/config.js';

const byName = Object.fromEntries(tools.map(t => [t.name, t]));
const textOf = result => result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
const picturesOf = result => result.content.filter(c => c.type === 'image');
const sizeOf = async picture => {
  const { width, height } = await loadImage(Buffer.from(picture.data, 'base64'));
  return [width, height];
};

let root;
let vault;
const read = args => byName.read_vault_file.handler(args, { vaultPath: vault, projectRoot: root });
const list = async args => {
  const result = await byName.list_vault_files.handler(args, { vaultPath: vault, projectRoot: root });
  if (result.isError) return { error: textOf(result) };
  return { lead: result.content[0].text, entries: JSON.parse(result.content[1].text) };
};
const paths = async args => (await list(args)).entries.map(e => e.path);
const put = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), data);
};

/** A PDF with one page per item: { text, picture, field }. */
function pdfOf(pages, { trailer = '' } = {}) {
  const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const add = body => objects.push(body);
  const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const kids = [];
  const fields = [];
  for (const { text = '', picture = false, field = null } of pages) {
    const image = add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8', 'abcdefghijkl'));
    const lines = text.split('\n').map((line, i) => `BT /F1 8 Tf 72 ${730 - 9 * i} Td (${line}) Tj ET`).join('\n');
    const content = add(stream('', `${lines}\n${picture ? 'q 400 0 0 400 72 72 cm /Im1 Do Q' : ''}`));
    const annots = field ? add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (${field[0]}) /V (${field[1]}) /Rect [72 600 300 620] >>`) : null;
    if (annots) fields.push(annots);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${content} 0 R ${annots ? `/Annots [${annots} 0 R]` : ''} `
      + `/Resources << /Font << /F1 3 0 R >> /XObject << /Im1 ${image} 0 R >> >> >>`));
  }
  const refs = numbers => numbers.map(n => `${n} 0 R`).join(' ');
  objects[0] = `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${refs(fields)}] >> >>`;
  objects[1] = `<< /Type /Pages /Kids [${refs(kids)}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const LETTER = `Dear reader,\n${'This page has quite a few words on it. '.repeat(2)}\n${'And it goes on for a while longer.\n'.repeat(8)}`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'today-any-type-'));
  vault = path.join(root, 'vault');
  fs.mkdirSync(vault);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('list_vault_files', () => {
  test('shows files of every type and folders, and says what it leaves out', async () => {
    put('inbox/bill.pdf', Buffer.alloc(3000));
    put('inbox/note.md', 'x');
    put('inbox/photos/a.jpg', 'x');
    put('inbox/.secret', 'x');
    fs.symlinkSync(root, path.join(vault, 'inbox/up'));
    fs.symlinkSync(path.join(vault, 'nowhere'), path.join(vault, 'inbox/dangling'));
    fs.symlinkSync(path.join(vault, 'inbox/.secret'), path.join(vault, 'inbox/plain'));
    fs.symlinkSync(path.join(vault, 'inbox/photos'), path.join(vault, 'inbox/album'));
    const { lead, entries } = await list({ folder: 'inbox' });
    expect(entries.map(({ path: p, type, size }) => [p, type, size])).toEqual([
      ['inbox/album', 'folder', undefined], ['inbox/bill.pdf', 'file', '3 KB'], ['inbox/note.md', 'file', '1 B'], ['inbox/photos', 'folder', undefined],
    ]);
    expect(lead).toMatch(/^4 files and folders in inbox\. Not listed: 1 hidden .*Not listed: 3 link/);
  });

  test('takes the top of the vault in any form', async () => {
    put('a.txt', 'x');
    for (const folder of [undefined, '', '.', '/', 'vault', 'vault/']) expect(await paths({ folder })).toEqual(['a.txt']);
  });

  test('goes through the folders below when asked, without following links round', async () => {
    put('a/1.pdf', 'x');
    put('a/b/2.PDF', 'x');
    put('a/b/3.csv', 'x');
    put('a/.git/4.pdf', 'x');
    fs.symlinkSync(path.join(vault, 'a'), path.join(vault, 'a/b/loop'));
    expect(await paths({ recursive: true })).toEqual(['a/1.pdf', 'a/b/2.PDF', 'a/b/3.csv', 'a/b/loop']);
    expect(await paths({ recursive: true, name: '.pdf' })).toEqual(['a/1.pdf', 'a/b/2.PDF']);
  });

  test('puts the last changed first when asked, with times in the user\'s zone', async () => {
    for (const [name, time] of [['old.pdf', 1000], ['new.pdf', 3000], ['middle.pdf', 2000]]) {
      put(name, 'x');
      fs.utimesSync(path.join(vault, name), time, time);
    }
    const { entries } = await list({ sort: 'newest' });
    expect(entries.map(e => e.path)).toEqual(['new.pdf', 'middle.pdf', 'old.pdf']);
    expect(entries[0].modified).toMatch(/^19(69|70)-\d\d-\d\dT\d\d:50:00([+-]\d\d:\d\d|Z)$/);
    expect(await paths({ sort: 'newest', limit: 1, offset: 1 })).toEqual(['middle.pdf']);
  });

  test('pages through a long folder', async () => {
    for (let i = 0; i < 5; i++) put(`${i}.txt`, 'x');
    const first = await list({ limit: 2 });
    expect(first.lead).toMatch(/^5 files.*This is 1 to 2\. There is more: go on with offset 2\./);
    const last = await list({ limit: 2, offset: 4 });
    expect(last.entries.map(e => e.path)).toEqual(['4.txt']);
    expect(last.lead).not.toMatch(/more/);
    expect((await list({ offset: 9 })).lead).toMatch(/nothing from offset 9/);
  });

  test('stays inside the vault and out of hidden folders', async () => {
    put('.obsidian/x.json', '{}');
    put('a.txt', 'x');
    fs.symlinkSync(root, path.join(vault, 'up'));
    for (const [folder, message] of [['..', /"\.\."/], ['a/../..', /"\.\."/], ['up', /outside the vault/], ['.obsidian', /Hidden/], ['a.txt', /not a folder/], ['none', /no folder none/], [root, /relative/]]) {
      expect((await list({ folder })).error).toMatch(message);
    }
  });
});

describe('text files', () => {
  test('any text can be read, whatever its name', async () => {
    put('data.csv', 'name,amount\nWater,12.50\n');
    put('Makefile', 'all:\n');
    put('empty.txt', '');
    expect((await read({ path: 'data.csv' })).content.map(c => c.text)).toEqual(['data.csv, lines 1 to 3 of 3.', 'name,amount\nWater,12.50\n']);
    expect(textOf(await read({ path: 'Makefile' }))).toContain('all:');
    expect((await read({ path: 'empty.txt' })).content[1].text).toBe('');
  });

  test('older encodings are read, and a guess is owned up to', async () => {
    put('latin.txt', Buffer.from('caf\xe9 \x80 5\n', 'latin1'));
    put('wide.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('café\n', 'utf16le')]));
    const latin = await read({ path: 'latin.txt' });
    expect(latin.content[0].text).toMatch(/isn't UTF-8.*windows-1252/);
    expect(latin.content[1].text).toBe('café € 5\n');
    expect((await read({ path: 'wide.txt' })).content[1].text).toBe('café\n');
  });

  test('a file it can\'t read says so, and gives none of it', async () => {
    put('song.mp3', Buffer.concat([Buffer.from('ID3 lyrics'), Buffer.alloc(100)]));
    put('late.bin', Buffer.concat([Buffer.alloc(20000, 'lyrics '), Buffer.alloc(100)]));
    put('noise.bin', Buffer.from(Array.from({ length: 5000 }, (_, i) => 1 + (i * 7919) % 255)));
    for (const given of ['song.mp3', 'late.bin', 'noise.bin']) {
      const result = await read({ path: given });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/can't be read here\. Nothing of it was read/);
      expect(textOf(result)).not.toContain('lyrics');
    }
    fs.mkdirSync(path.join(vault, 'folder'));
    expect(textOf(await read({ path: 'folder' }))).toMatch(/is a folder/);
  });

  test('a private key isn\'t read out', async () => {
    // In two halves, so that no scan of this repository takes it for a key.
    put('server.txt', `notes\n-----BEGIN RSA ${'PRIVATE'} KEY-----\nabc\n`);
    const result = await read({ path: 'server.txt' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/private key/);
    expect(textOf(result)).not.toContain('abc');
  });

  test('today\'s own settings stay closed while profile_fields limits what is shared', async () => {
    const before = process.env.TODAY_CONFIG;
    try {
      put('today.toml', '[profile]\nname = "Sam"\n');
      process.env.TODAY_CONFIG = path.join(vault, 'today.toml');
      clearConfigCache();
      expect(textOf(await read({ path: 'today.toml' }))).toContain('Sam');
      put('today.toml', '[mcp]\nprofile_fields = ["location"]\n[profile]\nname = "Sam"\n');
      fs.symlinkSync(path.join(vault, 'today.toml'), path.join(vault, 'alias.txt'));
      clearConfigCache();
      for (const given of ['today.toml', 'alias.txt']) {
        expect(textOf(await read({ path: given }))).toMatch(/profile_fields limits/);
        expect(textOf(await read({ path: given }))).not.toContain('Sam');
      }
    } finally {
      process.env.TODAY_CONFIG = before;
      clearConfigCache();
    }
  });
});

describe('names a caller sends back a little differently', () => {
  test('are found when just one file fits', async () => {
    put('inbox/Screenshot at 2.50.10\u202fPM.txt', 'shot');
    put('Re\u0301sume\u0301/Sam\u2019s.txt', 'cv');
    expect(textOf(await read({ path: 'inbox/Screenshot at 2.50.10 PM.txt' }))).toContain('shot');
    expect(textOf(await read({ path: 'R\u00e9sum\u00e9/Sam\'s.txt' }))).toContain('cv');
    expect(await paths({ folder: 'R\u00e9sum\u00e9' })).toHaveLength(1);
    expect(await paths({ name: '10 pm', folder: 'inbox' })).toHaveLength(1);
  });

  test('are not guessed at', async () => {
    put('a\u00a0b.txt', 'one');
    put('a\u202fb.txt', 'two');
    put('.a.txt', 'hidden');
    expect(textOf(await read({ path: 'a b.txt' }))).toMatch(/no a b\.txt in the vault/);
    expect(textOf(await read({ path: 'A.txt' }))).toMatch(/no A\.txt/);
    fs.symlinkSync(root, path.join(vault, 'up\u00a0there'));
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
    expect(textOf(await read({ path: 'up there/outside.txt' }))).toMatch(/outside the vault/);
  });
});

describe('PDFs', () => {
  test('come as the text of each page', async () => {
    put('inbox/bill.pdf', pdfOf([{ text: `Amount due: 84.10\n${LETTER}` }, { text: `Second page\n${LETTER}` }]));
    const result = await read({ path: 'inbox/bill.pdf' });
    expect(result.isError).toBeUndefined();
    expect(picturesOf(result)).toHaveLength(0);
    const [lead, first, second] = result.content.map(c => c.text);
    expect(lead).toMatch(/^inbox\/bill\.pdf, a PDF: pages 1 to 2 of 2\. The rest is the text alone.*as_images/);
    expect(first).toMatch(/^--- Page 1 ---\nAmount due: 84\.10\nDear reader,\n/);
    expect(second).toContain('Second page');
  });

  test('a page without text comes as a picture', async () => {
    put('scan.pdf', pdfOf([{ picture: true }, { text: LETTER, picture: true }, { text: 'Scanned with a phone, page 3', picture: true }]));
    const result = await read({ path: 'scan.pdf' });
    expect(result.content[0].text).toMatch(/Pages 1, 3: little or no text/);
    expect(result.content.map(c => c.type)).toEqual(['text', 'text', 'image', 'text', 'text', 'image']);
    expect(textOf(result)).toContain('Scanned with a phone');
    const [picture] = picturesOf(result);
    expect(picture.mimeType).toBe('image/jpeg');
    expect(await sizeOf(picture)).toEqual([1545, 2000]);
    // Not a blank page: the scan itself is on it.
    const canvas = createCanvas(1545, 2000);
    const context = canvas.getContext('2d');
    context.drawImage(await loadImage(Buffer.from(picture.data, 'base64')), 0, 0);
    expect([...context.getImageData(500, 1500, 1, 1).data.slice(0, 3)].every(v => v < 160)).toBe(true);
  });

  test('every page comes as a picture on request', async () => {
    put('table.pdf', pdfOf([{ text: LETTER }]));
    const result = await read({ path: 'table.pdf', as_images: true });
    expect(picturesOf(result)).toHaveLength(1);
    expect(textOf(result)).toContain('Dear reader');
    expect(result.content[0].text).not.toMatch(/text alone|little or no text/);
  });

  test('what was typed into a form is there', async () => {
    put('form.pdf', pdfOf([{ text: LETTER, field: ['Full name', 'Sam Sample'] }]));
    expect(textOf(await read({ path: 'form.pdf' }))).toContain('[Form field] Full name: Sam Sample');
  });

  test('a long one comes in parts, by text and by pictures', async () => {
    const page = `${'words '.repeat(16)}\n`.repeat(60);
    put('long.pdf', pdfOf(Array.from({ length: 40 }, (_, i) => ({ text: `Page number ${i + 1}\n${page}` }))));
    const first = await read({ path: 'long.pdf' });
    const next = Number(/There is more: read on with from_page (\d+)\./.exec(first.content[0].text)[1]);
    expect(next).toBeGreaterThan(2);
    expect(Buffer.byteLength(textOf(first))).toBeLessThan(READ_MAX_BYTES + 5000);
    expect(textOf(await read({ path: 'long.pdf', from_page: next }))).toContain(`Page number ${next}\n`);
    const last = await read({ path: 'long.pdf', from_page: 40 });
    expect(last.content[0].text).toMatch(/pages 40 to 40 of 40/);
    expect(last.content[0].text).not.toMatch(/There is more/);
    expect(textOf(await read({ path: 'long.pdf', from_page: 41 }))).toMatch(/has 40 pages, so there is no page 41/);

    put('scans.pdf', pdfOf([{ picture: true }, { picture: true }, { picture: true }]));
    const fd = fs.openSync(path.join(vault, 'scans.pdf'), 'r');
    try {
      const whole = await readMedia(fd, { kind: 'pdf', fromPage: 1, maxTextBytes: 1000, maxImageChars: MAX_IMAGE_CHARS, softMs: 60000 });
      const one = whole.parts[0].image.data.length;
      const again = fs.openSync(path.join(vault, 'scans.pdf'), 'r');
      const small = await readMedia(again, { kind: 'pdf', fromPage: 1, maxTextBytes: 1000, maxImageChars: Math.round(one * 2.5), softMs: 60000 });
      fs.closeSync(again);
      expect([whole.to, small.to]).toEqual([3, 2]);
      const tiny = fs.openSync(path.join(vault, 'scans.pdf'), 'r');
      const squeezed = await readMedia(tiny, { kind: 'pdf', fromPage: 1, maxTextBytes: 1000, maxImageChars: Math.round(one / 4), softMs: 60000 });
      fs.closeSync(tiny);
      expect(squeezed.parts[0].image.data.length).toBeLessThanOrEqual(Math.round(one / 4));
    } finally {
      fs.closeSync(fd);
    }
  });

  test('one that can\'t be opened says why', async () => {
    put('broken.pdf', '%PDF-1.4\nnot really\n');
    expect(textOf(await read({ path: 'broken.pdf' }))).toMatch(/broken\.pdf can't be opened as a PDF/);
    put('locked.pdf', pdfOf([{ text: LETTER }], {
      trailer: `/ID [<00> <00>] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >>`,
    }));
    const locked = await read({ path: 'locked.pdf' });
    expect(locked.isError).toBe(true);
    expect(textOf(locked)).toMatch(/needs a password/);
  });

  test('gaps in what was read are named', async () => {
    const run = async () => ({
      pages: 9, from: 1, to: 2, attachments: 1, problems: ['Unable to decode image'],
      parts: [{ page: 1, text: 'x', cut: true }, { page: 2, text: '', failed: true }],
    });
    const lead = (await readPdf('a.pdf', {}, 0, 1024, run)).content[0].text;
    for (const part of [/from_page 3/, /Page 2 couldn't be read/, /Page 1: the text is longer than 1 KB and is cut/, /Unable to decode image/, /1 file\(s\) attached/]) {
      expect(lead).toMatch(part);
    }
  });
});

describe('pictures', () => {
  const picture = (width, height, type) => {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = 'red';
    context.fillRect(0, 0, width / 2, height);
    return canvas.toBuffer(type);
  };

  test('are shown, large ones smaller', async () => {
    put('small.png', picture(40, 20, 'image/png'));
    put('photo.jpg', picture(4000, 3000, 'image/jpeg'));
    const small = await read({ path: 'small.png' });
    expect(small.content[0].text).toBe('small.png, a PNG picture of 40 × 20 pixels.');
    expect(await sizeOf(small.content[1])).toEqual([40, 20]);
    const photo = await read({ path: 'photo.jpg' });
    expect(photo.content[0].text).toMatch(/a JPEG picture of 4000 × 3000 pixels\. It is shown at 2000 × 1500/);
    expect(await sizeOf(photo.content[1])).toEqual([2000, 1500]);
  });

  test('go by what the file is, not by its name', async () => {
    put('odd.txt', picture(10, 10, 'image/png'));
    put('fake.png', 'just words');
    expect(picturesOf(await read({ path: 'odd.txt' }))).toHaveLength(1);
    expect(textOf(await read({ path: 'fake.png' }))).toContain('just words');
    put('broken.png', picture(40, 20, 'image/png').subarray(0, 30));
    const broken = await read({ path: 'broken.png' });
    expect(broken.isError).toBe(true);
    expect(textOf(broken)).toMatch(/broken\.png can't be opened as a picture/);
  });
});

describe('the reader process', () => {
  const runScript = async (code, options) => {
    const workerPath = path.join(root, 'worker.mjs');
    fs.writeFileSync(workerPath, code);
    const fd = fs.openSync(workerPath, 'r');
    try {
      return await readMedia(fd, {}, { workerPath, ...options });
    } finally {
      fs.closeSync(fd);
    }
  };

  test('is stopped when it takes too long, and a crash is an answer', async () => {
    expect((await runScript('setInterval(() => {}, 1000);', { hardMs: 300 })).error).toMatch(/took longer than/);
    expect((await runScript('process.abort();')).error).toMatch(/can't be read/);
    expect((await runScript('import "no-such-package-here";')).error).toMatch(/npm install/);
  });

  test('gets none of the server\'s secrets', async () => {
    process.env.ANY_TYPE_TEST_SECRET = 'secret';
    try {
      const env = await runScript('process.stdout.write(JSON.stringify(process.env));');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.ANY_TYPE_TEST_SECRET).toBeUndefined();
    } finally {
      delete process.env.ANY_TYPE_TEST_SECRET;
    }
  });
});

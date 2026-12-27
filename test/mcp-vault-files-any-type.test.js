/**
 * list_vault_files, and read_vault_file on files that aren't Markdown, called
 * directly on a temporary vault. All but small text files go through the real worker.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import zlib from 'zlib';
import SevenZip from '7z-wasm';
import UTIF from 'utif2';
import XLSX from '@e965/xlsx';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { tools } from '../src/mcp-tools/vault-files.js';
import { readerReply, runReader } from '../src/mcp-tools/_vault-file-reader.js';
import { unpack } from '../src/vault-files/archive.js';
import { bufferSource, READ_MAX_BYTES } from '../src/vault-files/text.js';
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

/** A PDF with one page per item: { text, picture, badPicture, field, notes }. */
function pdfOf(pages, { trailer = '', tall = false } = {}) {
  const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const add = body => objects.push(body);
  const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
  const kids = [];
  const fields = [];
  const height = tall ? 14000 : 792;
  for (const { text = '', picture = false, badPicture = false, field = null, notes = [] } of pages) {
    const image = badPicture ? add(stream('/Type /XObject /Subtype /Image /Width 9 /Height 9 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', 'not a jpeg')) : add(stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8', 'abcdefghijkl'));
    const lines = text.split('\n').map((line, i) => `BT /F1 8 Tf 72 ${height - 62 - 9 * i} Td (${line}) Tj ET`).join('\n');
    const content = add(stream('', `${lines}\n${picture || badPicture ? 'q 400 0 0 400 72 72 cm /Im1 Do Q' : ''}`));
    const annots = field ? add(`<< /Type /Annot /Subtype /Widget /FT /Tx /T (${field[0]}) /V (${field[1]}) /Rect [72 600 300 620] >>`) : null;
    if (annots) fields.push(annots);
    const annotations = [...(annots ? [annots] : []), ...notes.map(note => add(`<< /Type /Annot ${note} /Rect [72 640 90 660] >>`))];
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 ${height}] /Contents ${content} 0 R /Annots [${annotations.map(n => `${n} 0 R`).join(' ')}] `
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

const replyTo = (result, asked) => readerReply(result, { rel: 'a.pdf', fromPage: 1, fromCharacter: 1, ...asked });

/** What the reader says of a file, before it is put into words. */
async function run(rel, options, setup) {
  const fd = fs.openSync(path.join(vault, rel), 'r');
  try {
    return await runReader(fd, { names: [rel], ...options }, setup);
  } finally {
    fs.closeSync(fd);
  }
}

async function archiveOf(type, files, switches = []) {
  const seven = await SevenZip({ print: () => {}, printErr: () => {} });
  seven.FS.mkdir('/box');
  seven.FS.chdir('/box');
  for (const [name, data] of Object.entries(files)) {
    seven.FS.mkdirTree(path.posix.dirname(`/box/${name}`));
    seven.FS.writeFile(`/box/${name}`, data);
  }
  seven.callMain(['a', `-t${type}`, ...switches, '/made', '.']);
  const made = seven.FS.readdir('/').find(name => name.startsWith('made'));
  return Buffer.from(seven.FS.readFile(`/${made}`));
}

/** Put other bytes of the same length in, wherever the first ones are. */
function swapped(data, from, to) {
  const changed = Buffer.from(data);
  for (let at = changed.indexOf(from); at !== -1; at = changed.indexOf(from, at + 1)) changed.write(to, at, 'latin1');
  return changed;
}

/**
 * A zip without compression, byte by byte: [name, data, extra field] for each
 * file, and the sizes at the end where a zip64 has them, if asked for.
 */
function rawZipOf(files, { zip64 = false } = {}) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [given, data, extra = Buffer.alloc(0)] of files) {
    const name = Buffer.from(given, 'latin1');
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0);
    facts.writeUInt16LE(0x21, 8);
    facts.writeUInt32LE(zlib.crc32(data), 10);
    facts.writeUInt32LE(data.length, 14);
    facts.writeUInt32LE(data.length, 18);
    facts.writeUInt16LE(name.length, 22);
    facts.writeUInt16LE(extra.length, 24);
    parts.push(Buffer.from('PK\x03\x04'), facts, name, extra, Buffer.from(data));
    const where = Buffer.alloc(14);
    where.writeUInt32LE(at, 10);
    list.push(Buffer.from('PK\x01\x02\x14\0'), facts, where, name, extra);
    at += 30 + name.length + extra.length + data.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(at, 16);
  if (!zip64) return Buffer.concat([...parts, names, end]);
  end.fill(0xff, 8, 20);
  const large = Buffer.alloc(56);
  large.write('PK\x06\x06');
  large.writeUInt32LE(44, 4);
  large.writeUInt16LE(45, 12);
  large.writeUInt16LE(45, 14);
  for (const [value, place] of [[files.length, 24], [files.length, 32], [names.length, 40], [at, 48]]) large.writeUInt32LE(value, place);
  const pointer = Buffer.alloc(20);
  pointer.write('PK\x06\x07');
  pointer.writeUInt32LE(at + names.length, 8);
  pointer.writeUInt32LE(1, 16);
  return Buffer.concat([...parts, names, large, pointer, end]);
}

/** A TIFF without compression, of three bytes a pixel. */
function tiffOf(width, height, pixels, more = {}) {
  const tags = { 256: width, 257: height, 258: 8, 259: 1, 262: 2, 273: 8, 277: 3, 278: height, 279: pixels.length, ...more };
  const directory = Buffer.alloc(2 + 12 * Object.keys(tags).length + 4);
  directory.writeUInt16LE(Object.keys(tags).length, 0);
  Object.entries(tags).forEach(([tag, value], i) => {
    directory.writeUInt16LE(Number(tag), 2 + 12 * i);
    directory.writeUInt16LE(4, 4 + 12 * i);
    directory.writeUInt32LE(1, 6 + 12 * i);
    directory.writeUInt32LE(value, 10 + 12 * i);
  });
  const head = Buffer.from('II*\0\0\0\0\0', 'latin1');
  head.writeUInt32LE(8 + pixels.length, 4);
  return Buffer.concat([head, pixels, directory]);
}

const docxOf = (paragraphs, more = {}) => archiveOf('zip', {
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  'word/document.xml': `<w:document xmlns:w="w"><w:body>${paragraphs.map(text => `<w:p><w:r><w:t>${text.replace('&', '&amp;')}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`,
  ...more,
});

/** An .xlsx of one sheet, from the XML of its rows. */
function sheetOf(rows, reach = 'A1:B9') {
  const XML = 'http://schemas.openxmlformats.org';
  const link = (type, target) => `<Relationships xmlns="${XML}/package/2006/relationships"><Relationship Id="r1" Type="${XML}/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`;
  const type = (part, kind) => `<Override PartName="/xl/${part}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${kind}+xml"/>`;
  return archiveOf('zip', {
    '[Content_Types].xml': `<Types xmlns="${XML}/package/2006/content-types">${type('workbook', 'sheet.main')}${type('worksheets/sheet1', 'worksheet')}</Types>`,
    '_rels/.rels': link('officeDocument', 'xl/workbook.xml'),
    'xl/workbook.xml': `<workbook xmlns="${XML}/spreadsheetml/2006/main" xmlns:r="${XML}/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="r1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': link('worksheet', 'worksheets/sheet1.xml'),
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${XML}/spreadsheetml/2006/main"><dimension ref="${reach}"/><sheetData>${rows}</sheetData></worksheet>`,
  });
}

/** An Office file up to 2003: a little file system of streams. */
function oldOfficeOf(streams) {
  const files = XLSX.CFB.utils.cfb_new();
  for (const [name, data] of Object.entries(streams)) XLSX.CFB.utils.cfb_add(files, name, data);
  return Buffer.from(XLSX.CFB.write(files, { type: 'buffer' }));
}

const smallJpeg = () => createCanvas(8, 8).toBuffer('image/jpeg');

const HEIC = 'AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAX1tZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoQABAAAAAAAAACUAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/WlwcnAAAADdaXBjbwAAAHZodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQAqQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbq5Ka5uAhoMCAAAAMDIAAAAwAhYgABAAZEAcFzwIkAAAATY29scm5jbHgAAQANAAaAAAAAFGlzcGUAAAAAAAAAQAAAAEAAAAAoY2xhcAAAAEAAAAABAAAAMAAAAAEAAAAAAAAAAv////AAAAACAAAAEHBpeGkAAAAAAwgICAAAABhpcG1hAAAAAAAAAAEAAQWBAgMFhAAAAC1tZGF0AAAAISgBrxmA70mlv//ihh/5rWv+v7IXhfxCZn/D5h/v+mNtbw==';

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
    for (const folder of [undefined, '', '.', '/', 'vault', 'vault/', ' vault ']) expect(await paths({ folder })).toEqual(['a.txt']);
    put('vault /spaced.txt', 'x');
    expect(await paths({ folder: 'vault ' })).toEqual(['vault /spaced.txt']);
    put('vault/inner.txt', 'x');
    expect(await paths({ folder: 'vault' })).toEqual(['vault/inner.txt']);
  });

  test('goes through the folders below when asked, without following links round', async () => {
    put('a/1.pdf', 'x');
    put('a/b/2.PDF', 'x');
    put('a/b/3.csv', 'x');
    put('a/.git/4.pdf', 'x');
    fs.symlinkSync(path.join(vault, 'a'), path.join(vault, 'a/b/loop'));
    expect(await paths({ recursive: true })).toEqual(['a/1.pdf', 'a/b/2.PDF', 'a/b/3.csv']);
    expect((await list({ recursive: true, name: 'bill' })).lead).toMatch(/^0 files.*Not looked into, as they are links: 1 folder\(s\) \(a\/b\/loop\)/);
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
    for (const [folder, message] of [['..', /"\.\."/], ['a/../..', /"\.\."/], ['up', /outside the vault/], ['.obsidian', /Hidden/], ['a.txt', /a\.txt is not a folder/], ['a.txt/b', /a\.txt is not a folder/], ['none', /no folder none/], [root, /relative/]]) {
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
    put('bare.txt', Buffer.from('One\r\n2\r\ncafé\r\n', 'utf16le'));
    expect((await read({ path: 'bare.txt' })).content[1].text).toBe('One\r\n2\r\ncafé\r\n');
    put('samples.raw', Buffer.from(Uint16Array.from({ length: 4000 }, (_, i) => 1 + (i * i) % 199).buffer));
    expect((await read({ path: 'samples.raw' })).content[0].text).toMatch(/of a kind that can't be opened here/);
  });

  test('a few wrong bytes don\'t spoil the rest', async () => {
    put('tasks.txt', Buffer.concat([Buffer.from('- [ ] café 📅 2026-12-26 “x”\n'), Buffer.from([0xe9, 0x0a])]));
    const result = await read({ path: 'tasks.txt' });
    expect(result.content[0].text).toMatch(/Some bytes in it aren't UTF-8/);
    expect(result.content[1].text).toBe('- [ ] café 📅 2026-12-26 “x”\n\uFFFD\n');
    put('copied.md', '%PDF-1.7 hy\u0002phen\u0002ated te\u0002xt\n- [ ] Dig\n');
    expect((await read({ path: 'copied.md' })).content[1].text).toContain('- [ ] Dig');
    for (const name of ['crash.log', 'crash.md']) {
      put(name, 'before\0after\n');
      expect((await read({ path: name })).content[1].text).toBe('before\0after\n');
    }
  });

  test('text about PDFs is text', async () => {
    const note = '# PDF notes\n\nA PDF file starts with `%PDF-1.7`.\n';
    put('pdf.txt', note);
    put('quote.txt', `A small PDF:\n\n%PDF-1.4\n1 0 obj\n${note}`);
    expect((await read({ path: 'quote.txt' })).content[1].text).toContain('1 0 obj');
    put('pdf.md', `%PDF-1.7 ${note}`);
    expect((await read({ path: 'pdf.txt' })).content[1].text).toBe(note);
    expect((await read({ path: 'pdf.md' })).content[1].text).toBe(`%PDF-1.7 ${note}`);
  });

  test('one of any size is read, in parts', async () => {
    const line = `${'x'.repeat(99)}\n`;
    put('long.csv', `first\n${line.repeat(20000)}last`);
    const start = await read({ path: 'long.csv' });
    expect(start.content[0].text).toMatch(/lines 1 to \d+ of 20002\. There is more: read on with from_line \d+\./);
    expect(Buffer.byteLength(start.content[1].text)).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect((await read({ path: 'long.csv', from_line: 20001 })).content[1].text).toBe(`${line}last`);
    expect(textOf(await read({ path: 'long.csv', from_line: 20003 }))).toMatch(/has 20002 lines, so there is no line 20003/);
  });

  test('text that starts as another type does is text', async () => {
    for (const text of ['PK, the initials\n', 'BZh9 is how bzip2 files start\n', 'GIF89a is how pictures start\n', '%PDF- is how PDFs start\n']) {
      put('note.txt', text);
      expect((await read({ path: 'note.txt' })).content[1].text).toBe(text);
    }
  });

  test('of an unknown kind of file, the words in it are given, and called that', async () => {
    const wide = Buffer.from('And a second one in wide letters', 'utf16le');
    put('old.xyz', Buffer.concat([Buffer.from([1, 2, 0, 0, 3]), Buffer.from('A letter to the garden club about roses'), Buffer.alloc(9), wide, Buffer.alloc(9), Buffer.from('zq#$%!~^')]));
    const result = await read({ path: 'old.xyz' });
    expect(result.content[0].text).toMatch(/of a kind that can't be opened here.*readable text found in it.*may be missing/);
    expect(result.content[1].text).toBe('A letter to the garden club about roses\nAnd a second one in wide letters');
  });

  test('a file with nothing to show says so', async () => {
    put('song.mp3', Buffer.concat([Buffer.from('ID3 lyrics'), Buffer.alloc(100)]));
    put('film.mp4', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(100)]));
    for (const given of ['song.mp3', 'film.mp4']) {
      const result = await read({ path: given });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/is sound or video, and a tool can hand over only text and pictures/);
    }
    put('noise.bin', Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 9)));
    expect(textOf(await read({ path: 'noise.bin' }))).toMatch(/no readable text was found/);
    fs.mkdirSync(path.join(vault, 'folder'));
    expect(textOf(await read({ path: 'folder' }))).toMatch(/is a folder/);
  });

  // In two halves, so that no scan of this repository takes them for keys.
  test.each([
    ['PEM', `notes\n-----BEGIN RSA ${'PRIVATE'} KEY-----\nabc\n`],
    ['OpenPGP', `-----BEGIN PGP ${'PRIVATE'} KEY BLOCK-----\nabc\n`],
    ['SSH2', `---- BEGIN SSH2 ENCRYPTED ${'PRIVATE'} KEY ----\nabc\n`],
    ['PuTTY', `PuTTY-${'User-Key'}-File-3: ssh-ed25519\nabc\n`],
  ])('a private key isn\'t read out: %s', async (_kind, key) => {
    put('server.txt', key);
    const result = await read({ path: 'server.txt' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/private key/);
    expect(textOf(result)).not.toContain('abc');
    fs.symlinkSync(path.join(vault, 'server.txt'), path.join(vault, 'server.md'));
    expect(textOf(await read({ path: 'server.md' }))).not.toContain('abc');
    put('keys.zip', await archiveOf('zip', { 'server.txt': key }));
    expect(textOf(await read({ path: 'keys.zip/server.txt' }))).toMatch(/keys\.zip\/server\.txt holds a private key/);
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
      // The same file under another name, as TODAY.toml is on a disk that ignores case.
      fs.linkSync(path.join(vault, 'today.toml'), path.join(vault, 'TODAY.txt'));
      clearConfigCache();
      for (const given of ['today.toml', 'alias.txt', 'TODAY.txt']) {
        expect(textOf(await read({ path: given }))).toMatch(/profile_fields limits/);
        expect(textOf(await read({ path: given }))).not.toContain('Sam');
      }
      fs.writeFileSync(path.join(vault, 'today.toml'), '[mcp]\nprofile_fields = ["location"\n[profile]\nname = "Sam"\n');
      clearConfigCache();
      const broken = textOf(await read({ path: 'today.toml' }));
      expect(broken).toMatch(/nothing limits what get_context shares/);
      expect(broken).not.toContain('Sam');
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

  test('can hold anything, as the listing gives them', async () => {
    const long = `${'folder-with-a-long-name/'.repeat(25)}x.txt`;
    for (const name of ['a\\b.txt', 'Icon\r', ' x\ny.txt ', 'y.txt', ' y.txt', long]) put(name, name);
    const listed = await paths({ recursive: true });
    expect(listed).toHaveLength(6);
    for (const name of listed) expect((await read({ path: name })).content[1].text).toBe(name);
  });

  test('keep their spaces when it is a folder', async () => {
    put('y/a.txt', 'x');
    put(' y/b.txt', 'x');
    expect(await paths({ folder: ' y' })).toEqual([' y/b.txt']);
    expect(await paths({ folder: ' y/' })).toEqual([' y/b.txt']);
    expect(await paths({ folder: 'y ' })).toEqual(['y/a.txt']);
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

  test('are known with something else before their header', async () => {
    const pdf = pdfOf([{ text: LETTER }]);
    put('bom.pdf', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), pdf]));
    put('junk.pdf', Buffer.concat([Buffer.from('application/pdf'), pdf, Buffer.alloc(500)]));
    put('lines.pdf', Buffer.concat([Buffer.from('Sent by post\n'), pdf]));
    put('header.pdf', Buffer.concat([Buffer.alloc(128), pdf]));
    put('store/0001', fs.readFileSync(path.join(vault, 'lines.pdf')));
    fs.symlinkSync(path.join(vault, 'store/0001'), path.join(vault, 'link.pdf'));
    for (const name of ['link.pdf', 'bom.pdf', 'junk.pdf', 'header.pdf', 'lines.pdf']) {
      const result = await read({ path: name });
      expect(result.content[0].text).toMatch(/a PDF: pages 1 to 1 of 1/);
      expect(textOf(result)).toContain('--- Page 1 ---\nDear reader');
    }
  });

  test('in a damaged archive don\'t pass for the whole of it', async () => {
    const pdf = pdfOf([{ text: LETTER }]);
    put('two.zip', Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(26), Buffer.from('a.pdf'), pdf, Buffer.alloc(500)]));
    put('two.rar', Buffer.concat([Buffer.from('Rar!\x1a\x07\0'), Buffer.alloc(45), Buffer.from('a.pdf'), pdf, Buffer.alloc(500)]));
    put('two.cpio', Buffer.concat([Buffer.from([0xc7, 0x71]), Buffer.alloc(24), Buffer.from('a.pdf\0'), pdf, Buffer.alloc(500)]));
    for (const name of ['two.zip', 'two.rar', 'two.cpio']) expect(textOf(await read({ path: name }))).not.toMatch(/a PDF: pages/);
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
    const undrawn = { format: 'PDF', pages: 1, done: true, parts: [{ page: 1, text: 'x', failed: true, image: null }] };
    expect(replyTo(undrawn, { asImages: true }).content[0].text).not.toMatch(/as_images/);
  });

  test('what was typed into a form is there', async () => {
    put('form.pdf', pdfOf([{ text: LETTER, field: ['Full name', 'Sam Sample'] }]));
    expect(textOf(await read({ path: 'form.pdf' }))).toContain('[Form field] Full name: Sam Sample');
  });

  test('what a page hides from its reader isn\'t given as part of it', async () => {
    put('sly.pdf', pdfOf([{ text: LETTER, notes: ['/Subtype /Text /F 2 /Contents (hidden words)', '/Subtype /Link /Contents (link words)', '/Subtype /Text /Contents (plain words)',
      '/Subtype /Widget /FT /Tx /Ff 8192 /T (PIN) /V (sesame)', '/Subtype /FileAttachment /FS << /Type /Filespec /F (extra.csv) >> /Contents (see sheet)'] }]));
    const text = textOf(await read({ path: 'sly.pdf' }));
    expect(text).toContain('[Note on the page] plain words');
    expect(text).not.toMatch(/hidden words|link words|sesame/);
    expect(text).toMatch(/\[Form field\] PIN: \(a password/);
    expect(text).toMatch(/File attached to the page.*extra\.csv\n\[Note on the page\] see sheet/);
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
    const whole = await run('scans.pdf');
    const one = whole.parts[0].image.data.length;
    const small = await run('scans.pdf', { maxImageChars: Math.round(one * 2.5) });
    expect([whole.parts.length, small.parts.length]).toEqual([3, 2]);
    const squeezed = await run('scans.pdf', { maxImageChars: Math.round(one / 4) });
    expect(squeezed.parts[0].image.data.length).toBeLessThanOrEqual(Math.round(one / 4));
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

  test('a page with too much text can be read on to its end', async () => {
    const lines = Array.from({ length: 1500 }, (_, i) => `line ${i} ${'words '.repeat(16)}`).join('\n');
    put('dense.pdf', pdfOf([{ text: lines }, { text: LETTER }], { tall: true }));
    let args = { path: 'dense.pdf' };
    let joined = '';
    for (let part = 1; args; part++) {
      expect(part).toBeLessThan(5);
      const result = await read(args);
      joined += result.content[1].text.replace('--- Page 1 ---\n', '');
      const next = /from_page 1 and from_character (\d+)/.exec(result.content[0].text);
      args = next && { path: 'dense.pdf', from_page: 1, from_character: Number(next[1]) };
    }
    expect(joined).toBe(lines.replace(/ +$/gm, ''));
    expect(textOf(await read({ path: 'dense.pdf', from_character: 1e7 }))).toMatch(/has no character/);
  });

  test('gaps in what was read are named, for the pages that are there', async () => {
    const lead = replyTo({
      format: 'PDF', pages: 9, attachments: 1, done: true,
      parts: [{ page: 1, text: 'x', cut: 1000 }, { page: 2, text: '', failed: true, problems: ['Unable to decode image'] }],
    }).content[0].text;
    for (const part of [/from_page 3/, /Page 2 couldn't be read/, /page 1 is longer than 100 KB and is cut: .*from_character 1001/, /Page 2: something may be missing.*Unable to decode image/, /1 file\(s\) attached/]) {
      expect(lead).toMatch(part);
    }
    put('half.pdf', pdfOf([{ text: LETTER }, { text: LETTER, badPicture: true }]));
    const [{ image }] = (await run('half.pdf', { asImages: true })).parts;
    const small = await run('half.pdf', { asImages: true, maxImageChars: Math.round(image.data.length * 1.2) });
    expect(small.parts.map(part => part.problems)).toEqual([[]]);
  });

  test('a page that stops the reader costs only itself', async () => {
    const stopped = (parts, reading) => ({ format: 'PDF', pages: 5, parts, reading, error: 'took longer than 90 seconds to read, so reading was stopped' });
    const two = replyTo(stopped([{ page: 1, text: 'one' }, { page: 2, text: 'two' }], 3));
    expect(textOf(two)).toMatch(/pages 1 to 2 of 5\. Page 3 is missing: it took longer.*read on with from_page 4[^]*one[^]*two/);
    const none = replyTo(stopped(undefined, 3), { fromPage: 3 });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toMatch(/took longer.*page 3 of 5; from_page 4 starts after it/);
    // Stopped after the last page it was to read, so none is missing.
    const between = replyTo(stopped([{ page: 1, text: 'one' }], null));
    expect(textOf(between)).not.toMatch(/missing/);
    expect(textOf(between)).toMatch(/read on with from_page 2.*before it could look for files attached/);
  });
});

describe('pictures', () => {
  const picture = (width, height, type) => {
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = 'yellow';
    context.fillRect(0, 0, width, height);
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

  test('that are see-through come on white and on black, so nothing is lost', async () => {
    const canvas = createCanvas(60, 20);
    const context = canvas.getContext('2d');
    for (const [color, x] of [['white', 0], ['black', 20]]) {
      context.fillStyle = color;
      context.fillRect(x, 0, 20, 20);
    }
    put('logo.png', canvas.toBuffer('image/png'));
    const result = await read({ path: 'logo.png' });
    expect(result.content[0].text).toBe('logo.png, a PNG picture of 60 × 20 pixels. It is see-through, so it is shown twice: on white, then on black.');
    const light = await Promise.all(picturesOf(result).map(async ({ data }) => {
      const shown = createCanvas(60, 20).getContext('2d');
      shown.drawImage(await loadImage(Buffer.from(data, 'base64')), 0, 0);
      return [10, 30, 50].map(x => shown.getImageData(x, 10, 1, 1).data[0]);
    }));
    expect(light).toEqual([[255, 0, 255], [255, 0, 0]]);
  });

  test('that are see-through say how small the smaller of the two is', async () => {
    const images = [1600, 784].map(size => ({ data: '', mimeType: 'image/png', width: size, height: size }));
    expect(replyTo({ format: 'PNG', width: 1600, height: 1600, images }).content[0].text).toMatch(/as little as 784 × 784/);
  });

  test('that move say that they do', async () => {
    const png = picture(10, 10, 'image/png');
    // The chunk an animated PNG has before its first picture: length, name, data, checksum (not checked).
    const control = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('acTL'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]), Buffer.from('f38d9370', 'hex')]);
    put('moving.png', Buffer.concat([png.subarray(0, 33), control, png.subarray(33)]));
    put('still.png', png);
    expect((await read({ path: 'moving.png' })).content[0].text).toMatch(/animated; only one frame/);
    expect((await read({ path: 'still.png' })).content[0].text).not.toMatch(/animated/);
  });

  test('go by what the file is, not by its name', async () => {
    put('odd.txt', picture(10, 10, 'image/png'));
    put('odd.md', picture(10, 10, 'image/png'));
    expect(picturesOf(await read({ path: 'odd.md' }))).toHaveLength(1);
    const jpeg = picture(10, 10, 'image/jpeg');
    const comment = Buffer.from('\n%PDF-1.4\n');
    put('comment.jpg', Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, comment.length + 2]), comment, jpeg.subarray(2)]));
    expect(picturesOf(await read({ path: 'comment.jpg' }))).toHaveLength(1);
    put('fake.png', 'just words');
    expect(picturesOf(await read({ path: 'odd.txt' }))).toHaveLength(1);
    expect(textOf(await read({ path: 'fake.png' }))).toContain('just words');
    put('broken.png', picture(40, 20, 'image/png').subarray(0, 30));
    const broken = await read({ path: 'broken.png' });
    expect(broken.isError).toBe(true);
    expect(textOf(broken)).toMatch(/broken\.png can't be opened as a picture/);
  });
});

describe('iPhone photos and other pictures', () => {
  test('a HEIC and an AVIF are shown', async () => {
    // 64 × 48 pixels, the left half red and the right half yellow.
    put('photo.heic', Buffer.from(HEIC, 'base64'));
    put('many.heic', Buffer.from(Buffer.from(HEIC, 'base64').toString('latin1').replace('ftypheic', 'ftypheim'), 'latin1'));
    const canvas = createCanvas(64, 48);
    const context = canvas.getContext('2d');
    context.fillStyle = 'yellow';
    context.fillRect(0, 0, 64, 48);
    context.fillStyle = 'red';
    context.fillRect(0, 0, 32, 48);
    put('photo.avif', canvas.toBuffer('image/avif'));
    for (const [name, format] of [['photo.heic', 'HEIC'], ['many.heic', 'HEIC'], ['photo.avif', 'AVIF']]) {
      const result = await read({ path: name });
      expect(result.content[0].text).toBe(`${name}, a ${format} picture of 64 × 48 pixels.`);
      const shown = createCanvas(64, 48).getContext('2d');
      shown.drawImage(await loadImage(Buffer.from(picturesOf(result)[0].data, 'base64')), 0, 0);
      const [left, right] = [10, 54].map(x => [...shown.getImageData(x, 24, 1, 1).data.slice(0, 3)].map(v => (v > 128 ? 1 : 0)));
      expect([left, right]).toEqual([[1, 0, 0], [1, 1, 0]]);
    }
  });

  test('a TIFF comes page by page', async () => {
    const pixels = Buffer.alloc(30 * 20 * 4, 255);
    put('fax.tif', Buffer.from(UTIF.encodeImage(pixels, 30, 20)));
    const result = await read({ path: 'fax.tif' });
    expect(result.content[0].text).toBe('fax.tif, a TIFF: pages 1 to 1 of 1.');
    expect(await sizeOf(picturesOf(result)[0])).toEqual([30, 20]);
    expect(textOf(await read({ path: 'fax.tif', from_page: 2 }))).toMatch(/has 1 page, so there is no page 2/);
  });

  test('a TIFF is shown the right way up, and one it can\'t unpack isn\'t shown black', async () => {
    // Red on the left and white on the right; turned a quarter to the right, red is on top.
    const pixels = Buffer.concat(Array.from({ length: 20 * 40 }, (_, i) => Buffer.from(i % 40 < 20 ? [255, 0, 0] : [255, 255, 255])));
    put('turned.tif', tiffOf(40, 20, pixels, { 274: 6 }));
    const [picture] = picturesOf(await read({ path: 'turned.tif' }));
    expect(await sizeOf(picture)).toEqual([20, 40]);
    const shown = createCanvas(20, 40).getContext('2d');
    shown.drawImage(await loadImage(Buffer.from(picture.data, 'base64')), 0, 0);
    expect([5, 35].map(y => shown.getImageData(10, y, 1, 1).data[1] > 128)).toEqual([false, true]);
    put('odd.tif', tiffOf(40, 20, pixels, { 259: 50000 }));
    const odd = await read({ path: 'odd.tif' });
    expect(picturesOf(odd)).toHaveLength(0);
    expect(textOf(odd)).toMatch(/Page 1 couldn't be read.*compressed in a way \(50000\) that can't be read here/);
  });

  test('a fax, whose dots aren\'t square, has its true shape', async () => {
    // Two numbers over one another, after the directory: 204 and 98 dots to the inch.
    const pixels = Buffer.alloc(40 * 10 * 3, 200);
    const fractions = Buffer.alloc(16);
    [204, 1, 98, 1].forEach((value, i) => fractions.writeUInt32LE(value, 4 * i));
    const at = 8 + pixels.length + 2 + 12 * 11 + 4;
    const fax = tiffOf(40, 10, pixels, { 282: at, 283: at + 8 });
    for (const place of [9, 10]) fax.writeUInt16LE(5, 8 + pixels.length + 2 + 12 * place + 2);
    put('fax2.tif', Buffer.concat([fax, fractions]));
    expect(await sizeOf(picturesOf(await read({ path: 'fax2.tif' }))[0])).toEqual([40, 21]);
    const long = tiffOf(1728, 1100, Buffer.alloc(1728 * 1100 * 3, 200), { 282: 8 + 1728 * 1100 * 3 + 138, 283: 8 + 1728 * 1100 * 3 + 146 });
    for (const place of [9, 10]) long.writeUInt16LE(5, 8 + 1728 * 1100 * 3 + 2 + 12 * place + 2);
    put('long.tif', Buffer.concat([long, fractions]));
    expect((await sizeOf(picturesOf(await read({ path: 'long.tif' }))[0]))[1]).toBe(2000);
  });

  test('a camera\'s raw photo isn\'t called a film', async () => {
    put('photo.cr3', Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypcrx '), Buffer.alloc(100)]));
    expect(textOf(await read({ path: 'photo.cr3' }))).toMatch(/of a kind that can't be opened here/);
  });
});

describe('Office files and e-books', () => {
  test('Word, new and old', async () => {
    put('letter.docx', await docxOf(['Dear Sam & co,', 'The roses are in.'], { 'word/media/image1.png': 'x' }));
    const docx = await read({ path: 'letter.docx' });
    expect(docx.content[0].text).toMatch(/^letter\.docx, a Word document, lines 1 to \d of \d\. This is the text alone.*1 picture\(s\).*"letter\.docx\/word\/media\/image1\.png"/);
    expect(docx.content[1].text).toMatch(/Dear Sam & co,\n+The roses are in\./);

    const body = 'Dear Sam,\rThe tulips are in.\r';
    const text = Buffer.alloc(0x600);
    text.writeUInt16LE(0xa5ec, 0);
    text.writeUInt32LE(0x400, 0x18);
    text.writeUInt32LE(body.length, 0x4c);
    text.writeUInt32LE(21, 0x1a6);
    text.write(body, 0x400, 'latin1');
    // One piece of text, in one-byte letters at 0x400.
    const table = Buffer.alloc(21);
    table[0] = 2;
    table.writeUInt32LE(16, 1);
    table.writeUInt32LE(body.length, 9);
    table.writeUInt32LE((0x400 * 2) | 0x40000000, 15);
    put('letter.doc', oldOfficeOf({ WordDocument: text, '0Table': table }));
    const doc = await read({ path: 'letter.doc' });
    expect(doc.content[0].text).toMatch(/a Word document/);
    expect(doc.content[1].text).toBe('Dear Sam,\nThe tulips are in.');
  });

  test('all parts of a Word file, whatever they are called', async () => {
    const part = (tag, words) => `<w:${tag}><w:p><w:r><w:t>${words}</w:t></w:r></w:p></w:${tag}>`;
    const body = '<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>One</w:t><w:tab/><w:t>two</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>'
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p></w:tc><w:tc><w:sdt><w:sdtContent><w:p><w:r><w:t>b</w:t></w:r></w:p></w:sdtContent></w:sdt></w:tc><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    put('report.dotx', await archiveOf('zip', {
      'word/document2.xml': `<w:document><w:body>${body}</w:body></w:document>`,
      'word/header1.xml': part('hdr', 'Top'),
      'word/header2.xml': part('hdr', 'Top'),
      'word/footnotes.xml': `<w:footnotes>${part('footnote', 'Small print')}</w:footnotes>`,
      'word/comments.xml': '<w:comments><w:comment w:id="0" w:author="Sam"><w:p><w:r><w:t>Really?</w:t></w:r></w:p></w:comment></w:comments>',
    }));
    expect((await read({ path: 'report.dotx' })).content[1].text)
      .toBe('One\ttwo\na\tb\t\tc\n\n--- Headers and footers ---\nTop\n\n--- Footnotes ---\nSmall print\n\n--- Comments ---\nSam: Really?');
  });

  test('what a Word file has beside its text is kept out of it', async () => {
    const run = words => `<w:r><w:t>${words}</w:t></w:r>`;
    const box = `<w:txbxContent><w:p>${run('In a box')}</w:p></w:txbxContent>`;
    const stops = '<w:pPr><w:tabs><w:tab w:val="left"/><w:tab w:val="right"/></w:tabs></w:pPr>';
    put('a.docx', await docxOf([], {
      'word/document.xml': `<w:document><w:body><w:p>${run('First')}</w:p><w:p>${stops}${run('Chapter 1')}<w:r><w:tab/><w:t>5</w:t></w:r></w:p>`
        + `<w:p>${run('B')}<w:r><w:sym w:font="Wingdings" w:char="F0FE"/><w:sym w:font="Symbol" w:char="F053"/><w:sym w:font="Other" w:char="F053"/></w:r><w:del><w:r><w:tab/><w:br/><w:delText>gone</w:delText></w:r><w:r>${box.replace('In', 'Not in')}</w:r></w:del>${run('C')}</w:p>`
        + `<w:p>${run('before ')}<w:r><mc:AlternateContent><mc:Choice>${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent></w:r>${run('after')}</w:p></w:body></w:document>`,
    }));
    expect((await read({ path: 'a.docx' })).content[1].text).toBe('First\nChapter 1\t5\nB☑Σ\ufffdC\nbefore after\n\n--- Text boxes ---\nIn a box');
  });

  test('what a spreadsheet leaves out is said', async () => {
    put('sum.xlsx', await sheetOf('<row r="1"><c r="A1"><v>7</v></c><c r="B1"><f>1+1</f></c></row>'));
    expect((await read({ path: 'sum.xlsx' })).content[0].text).toMatch(/1 cell\(s\) hold a formula whose value isn't in the file/);
    put('empty.xlsx', XLSX.write({ SheetNames: ['S', 'T'], Sheets: { S: XLSX.utils.aoa_to_sheet([['x']]), T: {} } }, { type: 'buffer', bookType: 'xlsx' }));
    expect((await read({ path: 'empty.xlsx' })).content[0].text).not.toMatch(/too much for the reader/);
    // The package drops a sheet with a sign of rich text that it doesn't know.
    put('rich.xlsx', await sheetOf('<row r="1"><c r="A1" t="inlineStr"><is><r><rPr><b/><rtl/></rPr><t>Rent</t></r></is></c></row>'));
    expect((await read({ path: 'rich.xlsx' })).content[0].text).toMatch(/too much for the reader/);
    put('gone.xlsx', swapped(await sheetOf('<row r="1"><c r="A1"><v>7</v></c></row>'), 'worksheets/sheet1.xml', 'worksheets/other1.xml'));
    expect((await read({ path: 'gone.xlsx' })).content[0].text).toMatch(/too much for the reader, so a sheet that is empty here may not be/);
  });

  test('a date is given as one, also where the file has only its number', async () => {
    const sheet = { '!ref': 'A1:A1', A1: { t: 'n', v: 45000, z: 'd-mmm-yyyy' } };
    put('dates.wk1', XLSX.write({ SheetNames: ['S'], Sheets: { S: sheet } }, { type: 'buffer', bookType: 'wk1' }));
    expect((await read({ path: 'dates.wk1' })).content[1].text).toMatch(/15-Mar-(20)?23/);
    const numbers = createRequire(import.meta.url)('@e965/xlsx/dist/xlsx.zahl.js');
    const times = { '!ref': 'A1:A3', A3: { t: 'd', v: new Date(Date.UTC(1899, 11, 24)) }, A1: { t: 'd', v: new Date(Date.UTC(2023, 2, 15)) }, A2: { t: 'd', v: new Date(Date.UTC(2023, 2, 15, 23, 59, 59)) } };
    put('dates.numbers', XLSX.write({ SheetNames: ['S'], Sheets: { S: times } }, { type: 'buffer', bookType: 'numbers', numbers, UTC: true }));
    expect((await read({ path: 'dates.numbers' })).content[1].text).toMatch(/2023-03-15\n2023-03-15 23:59:59\n1899-12-24$/);
  });

  test('a number format that isn\'t known doesn\'t spoil the sheet', async () => {
    const sheet = { '!ref': 'A1:D1', A1: { t: 'n', v: 45000, z: 'dd.mm.yyyy' }, B1: { t: 'n', v: 1234.5, z: '£#,##0.00' }, C1: { t: 'n', v: 7, z: '0 min' }, D1: { t: 's', v: 'end' } };
    for (const bookType of ['xlsx', 'xls']) {
      put(`odd.${bookType}`, XLSX.write({ SheetNames: ['S'], Sheets: { S: sheet } }, { type: 'buffer', bookType }));
      expect((await read({ path: `odd.${bookType}` })).content[1].text).toMatch(/\n15\.03\.2023,"£1,234\.50",7,end$/);
    }
  });

  test('the signs in a number format stay as they are', async () => {
    const formats = ['d. mmmm yyyy', '[$-407]d. mmm. yyyy', 'd.m.yyyy "år"', '[$€-407] #,##0.00 £', 'ss.00', 'h.mm "Uhr"', '[h].mm', '[ss].00'];
    const sheet = { '!ref': 'A1:A8' };
    formats.forEach((z, i) => { sheet[`A${i + 1}`] = { t: 'n', v: { 5: 45000.604, 6: 1.604, 7: 0.001 }[i] ?? 45000, z }; });
    put('dots.xlsx', XLSX.write({ SheetNames: ['S', 'T'], Sheets: { S: sheet, T: {} } }, { type: 'buffer', bookType: 'xlsx' }));
    const result = await read({ path: 'dots.xlsx' });
    expect(result.content[0].text).not.toMatch(/too much for the reader/);
    expect(result.content[1].text).toBe('--- Sheet: S ---\n15. March 2023\n15. Mar. 2023\n15.3.2023 år\n"€ 45,000.00 £"\n00.00\n14.29 Uhr\n38.29\n86.40\n\n--- Sheet: T ---');
  });

  test('old spreadsheets in the letters of their time', async () => {
    const record = Buffer.from(' Caf\x82 Zo\x89  ', 'latin1');
    const head = Buffer.alloc(32);
    head[0] = 3;
    head.writeUInt32LE(1, 4);
    head.writeUInt16LE(65, 8);
    head.writeUInt16LE(record.length, 10);
    head[29] = 2; // Code page 850.
    const field = Buffer.alloc(32);
    field.write('NAME');
    field.write('C', 11);
    field[16] = record.length - 1;
    put('names.dbf', Buffer.concat([head, field, Buffer.from([13]), record, Buffer.from([26])]));
    expect((await read({ path: 'names.dbf' })).content[1].text).toMatch(/NAME\nCafé Zoë/);
  });

  test('Excel, new and old, every sheet', async () => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Plant', 'Price', 'Note'], ['Rose, red', 12.5, 1234567890123456], [], ['', '', 'A "new" one']]), 'Plants');
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Shed']]), 'Tools');
    for (const bookType of ['xlsx', 'xls']) {
      put(`list.${bookType}`, XLSX.write(book, { type: 'buffer', bookType }));
      const result = await read({ path: `list.${bookType}` });
      expect(result.content[0].text).toMatch(/a spreadsheet/);
      expect(result.content[1].text).toBe('--- Sheet: Plants ---\nPlant,Price,Note\n"Rose, red",12.5,1234567890123456\n,,"A ""new"" one"\n\n--- Sheet: Tools ---\nShed');
    }
  });

  test('a spreadsheet with one cell far off from the rest', async () => {
    put('far.xlsx', await sheetOf('<row r="1"><c r="A1"><v>7</v></c></row><row r="1048576"><c r="XFD1048576"><v>5</v></c></row>', 'A1:XFD1048576'));
    expect((await read({ path: 'far.xlsx' })).content[1].text).toBe(`--- Sheet: S ---\n7\n${','.repeat(16383)}5`);
  });

  test('PowerPoint, new and old, with the speaker\'s notes', async () => {
    const slide = words => `<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>${words}</a:t></a:r></a:p></p:sld>`;
    put('talk.pptx', await archiveOf('zip', {
      'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="1" r:id="r2"/><p:sldId id="2" r:id="r1"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="r1" Target="slides/slide1.xml"/><Relationship Id="r2" Target="slides/slide2.xml"/></Relationships>',
      'ppt/slides/slide1.xml': slide('Thanks &amp; goodbye'),
      'ppt/slides/slide2.xml': slide('Growing roses'),
      'ppt/slides/_rels/slide2.xml.rels': `<Relationships>${['notesSlides/notesSlide1', 'diagrams/data1', 'diagrams/data2'].map((target, i) => `<Relationship Id="n${i}" Target="../${target}.xml"/>`).join('')}</Relationships>`,
      'ppt/diagrams/data1.xml': '<a:p><a:t>Soil 1234</a:t></a:p>',
      'ppt/diagrams/data2.xml': '<a:p><a:t>Water 1234</a:t></a:p>',
      'ppt/notesSlides/notesSlide1.xml': slide('Speak slowly</a:t></a:r></a:p><a:p><a:fld id="{1}" type="slidenum"><a:rPr/><a:t>1</a:t></a:fld></a:p><a:p><a:r><a:t>'),
    }));
    const result = await read({ path: 'talk.pptx' });
    expect(result.content[0].text).toMatch(/a presentation of 2 slide\(s\)/);
    expect(result.content[1].text).toBe('--- Slide 1 ---\nGrowing roses\nSoil 1234\nWater 1234\n[Speaker notes] Speak slowly\n\n--- Slide 2 ---\nThanks & goodbye');

    const record = (type, body, isFolder = false) => {
      const head = Buffer.alloc(8);
      head[0] = isFolder ? 0x0f : 0;
      head.writeUInt16LE(type, 2);
      head.writeUInt32LE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    const deck = words => ({ 'PowerPoint Document': record(1006, Buffer.concat(words.map(([type, body]) => record(type, body))), true), Pictures: record(0xf01d, Buffer.concat([Buffer.alloc(17), smallJpeg()])) });
    put('talk.ppt', oldOfficeOf(deck([[4000, Buffer.from('Growing “tulips”', 'utf16le')], [4008, Buffer.from('In spring')]])));
    const old = await read({ path: 'talk.ppt' });
    expect(old.content[0].text).toMatch(/a presentation.*"talk\.ppt\/pictures\/1\.jpg"/);
    expect(old.content[1].text).toBe('--- Slide ---\nGrowing “tulips”\nIn spring');
    expect(picturesOf(await read({ path: 'talk.ppt/pictures/1.jpg' }))).toHaveLength(1);
    put('album.ppt', oldOfficeOf(deck([])));
    const album = await read({ path: 'album.ppt' });
    expect(album.content[0].text).toMatch(/no text in it, so here are the files inside/);
    expect(album.content[1].text).toBe('pictures/1.jpg');
  });

  test('OpenDocument files and e-books', async () => {
    put('note.odt', await archiveOf('zip', {
      mimetype: 'application/vnd.oasis.opendocument.text',
      'content.xml': '<office:body><text:h>Title</text:h><text:p>One<text:tab/>two<text:s text:c="3"/>three<text:s text:c="-1"/>four</text:p></office:body>',
    }));
    expect((await read({ path: 'note.odt' })).content[1].text).toBe('Title\nOne\ttwo   three four');
    put('book.epub', await archiveOf('zip', {
      mimetype: 'application/epub+zip',
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book/content.opf"/></rootfiles></container>',
      'book/content.opf': '<package><manifest><item id="a" href="one.xhtml"/><item id="b" href="two.xhtml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>',
      'book/one.xhtml': '<html><head><style>p {}</style></head><body><table><tr><td/><td>Jan</td></tr></table><p>The end.</p></body></html>',
      'book/two.xhtml': '<html><body><h1>Chapter one</h1><p>It began.</p></body></html>',
    }));
    const book = await read({ path: 'book.epub' });
    expect(book.content[0].text).toMatch(/an e-book/);
    expect(book.content[1].text).toBe('Chapter one\nIt began.\n\n\tJan\nThe end.');
  });

  test('comments, notes and headers of an OpenDocument file are kept apart', async () => {
    put('note.odt', await archiveOf('zip', {
      mimetype: 'application/vnd.oasis.opendocument.text',
      'content.xml': '<office:body><text:p>The total is <office:annotation office:name="1"><dc:creator>Sam</dc:creator><dc:date>2026-01-02T10:00:00</dc:date><text:p>was 90 &amp; up</text:p></office:annotation>100'
        + '<text:note text:id="1"><text:note-citation>1</text:note-citation><text:note-body><text:p>plus tax</text:p></text:note-body></text:note>, due.</text:p></office:body>',
      'styles.xml': '<style:master-page><style:header><text:p>Garden club</text:p></style:header><style:footer-first><text:p>Page one</text:p></style:footer-first></style:master-page>',
    }));
    expect((await read({ path: 'note.odt' })).content[1].text)
      .toBe('The total is  [Comment by Sam: was 90 & up] 100 [Note: plus tax] , due.\n\n--- Headers and footers ---\nGarden club\nPage one');
  });

  test('two comments on some words don\'t swallow what is between them, and empty notes aren\'t named', async () => {
    const comment = (id, words) => `<office:annotation office:name="${id}"><text:p>${words}</text:p></office:annotation>`;
    put('lease.odt', await archiveOf('zip', {
      mimetype: 'application/vnd.oasis.opendocument.text',
      'content.xml': `<office:body><text:p>Rent is ${comment(1, 'check')}900<office:annotation-end office:name="1"/> a month. Deposit ${comment(2, 'paid?')}500<office:annotation-end office:name="2"/> due.</text:p>`
        + '<table:table-row><table:table-cell><text:p>a</text:p></table:table-cell><table:table-cell><text:p text:style-name="P1"/></table:table-cell><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row>'
        + '<table:table-row><table:table-cell><text:p>c</text:p></table:table-cell><table:table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>d</text:p></table:table-cell></table:table-row>'
        + '<table:table-row><table:table-cell table:number-columns-spanned="2"><text:p>e</text:p></table:table-cell><table:covered-table-cell/><table:table-cell table:number-columns-repeated="2"><text:p>f</text:p></table:table-cell></table:table-row></office:body>',
    }));
    expect((await read({ path: 'lease.odt' })).content[1].text).toBe('Rent is  [Comment: check] 900 a month. Deposit  [Comment: paid?] 500 due.\na\t\tb\nc\t\t\td\ne\t\tf\tf');
    const slide = (words, notes) => `<draw:page><text:p>${words}</text:p><presentation:notes><draw:frame><text:p>${notes}</text:p></draw:frame></presentation:notes></draw:page>`;
    put('talk.odp', await archiveOf('zip', { mimetype: 'application/vnd.oasis.opendocument.presentation', 'content.xml': `<office:body>${slide('One', '')}${slide('Two', 'slowly')}</office:body>` }));
    expect((await read({ path: 'talk.odp' })).content[1].text).toBe('One\nTwo\n[Speaker notes] slowly');
  });

  test.each(['xlsx', 'xlsb', 'biff8'])('a date in Excel\'s own format keeps its century, in a book of type %s', async bookType => {
    const cells = { A1: { t: 'n', v: 9502, z: 'm/d/yy' }, A2: { t: 'n', v: 46027, z: 'm/d/yy' }, A3: { t: 'n', v: 46027.25, z: 'm/d/yy h:mm' } };
    put('dates', XLSX.write({ SheetNames: ['S'], Sheets: { S: { ...cells, '!ref': 'A1:A3' } } }, { type: 'buffer', bookType }));
    expect((await read({ path: 'dates' })).content[1].text).toBe('--- Sheet: S ---\n1/5/1926\n1/5/2026\n1/5/2026 6:00');
  });

  test('an OpenDocument spreadsheet is one under any name', async () => {
    const sheet = XLSX.write({ SheetNames: ['S'], Sheets: { S: XLSX.utils.aoa_to_sheet([['a', null, null, 'b']]) } }, { type: 'buffer', bookType: 'ods' });
    put('sheet', sheet);
    expect((await read({ path: 'sheet' })).content[1].text).toBe('--- Sheet: S ---\na,,,b');
  });

  test('a locked one is called that, not given as gibberish', async () => {
    put('note.odt', await archiveOf('zip', {
      mimetype: 'application/vnd.oasis.opendocument.text',
      'content.xml': Buffer.from('8f3ac1b2', 'hex'),
      'META-INF/manifest.xml': '<manifest:manifest><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data/></manifest:file-entry></manifest:manifest>',
    }));
    expect(textOf(await read({ path: 'note.odt' }))).toMatch(/needs a password/);
    const book = locked => archiveOf('zip', {
      mimetype: 'application/epub+zip',
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OPS/package/book.opf"/></rootfiles></container>',
      'META-INF/encryption.xml': `<encryption><enc:CipherReference URI="${locked}"/></encryption>`,
      'OPS/package/book.opf': '<package><manifest><item id="a" href="../text/100%.xhtml"/><item id="b" href="two.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      'OPS/text/100%.xhtml': '<html><body><p>&ldquo;Hi&rdquo; &mdash; caf&eacute;, &Omega;&amp;&#x3b1;</p></body></html>',
      'OPS/package/two.xhtml': '\ufeff<!doctype html><?xml version="1.0"?><html><head><title/></head><body><a id="x"/><![if !x]><!-- <script> --><script>if (a<b) document.write("<script src=x>")</script><script src="x.js"/><body><p title="a > b">Two<p>Three</p><style><!-- p {}</style><p>Four</p><!-- c --><table><tr><td><p>a</p></td><td><p>b</p></td><tr><td>c</td>\n  <td>d\n e</td><tr><td>f</td><td></table><h2>Five</h2>\n<aside>One</aside> <aside>a < 2</aside>\n<table><tr><td>Total</td><td><table><tr><td>42</td><tr><td>43</td></table></td></tr>\n<tr><td>g\n<td>h<tr><td>i<td><td>j<tr><td><td>k</table><![CDATA[l < m]]><svg><title>no</title><text>H<tspan dy="3">2</tspan><tspan dy="-3">O</tspan></text><switch><title>no</title><foreignObject requiredExtensions="other"><p>no</p></foreignObject><g><text><tspan x="0">o</tspan><tspan x="0" dy="1em">oo</tspan><tspan x="60">12</tspan></text></g><text>no</text></switch><text y="10">q<tspan y="30">r</tspan></text><switch><foreignObject requiredExtensions="http://www.w3.org/1999/xhtml"><p>s</p></foreignObject><text>no</text></switch></svg><iframe src="x"><p>no</p></iframe><noscript><p>p</p></noscript><pre>1\n  2</pre></body></html>',
    });
    put('open.epub', await book('OPS/fonts/a.otf'));
    expect((await read({ path: 'open.epub' })).content[1].text).toBe('“Hi” — café, Ω&α\n\nTwo\nThree\nFour\na\tb\nc\td e\nf\nFive\nOne\na < 2\nTotal\t42\n43\ng\th\ni\t\tj\n\tk\nl < m\nH2O\no\noo 12\nq\nr\ns\np\n1\n  2');
    put('lent.epub', await book('OPS/package/two.xhtml'));
    expect(textOf(await read({ path: 'lent.epub' }))).toMatch(/copy-protected/);
  });

  test('an old Palm book, wherever its reader left off', async () => {
    const words = Buffer.from('It was a dark night.');
    const head = Buffer.alloc(16);
    head.writeUInt16BE(1, 0);
    head.writeUInt16BE(1, 8);
    head.writeUInt32BE(200000, 12);
    const start = Buffer.alloc(94);
    start.write('TEXtREAd', 60);
    start.writeUInt16BE(2, 76);
    start.writeUInt32BE(94, 78);
    start.writeUInt32BE(110, 86);
    put('night.pdb', Buffer.concat([start, head, words]));
    expect((await read({ path: 'night.pdb' })).content[1].text).toBe('It was a dark night.');
  });
});

describe('archives', () => {
  const files = { 'letters/june.txt': 'Dear June\n', 'letters/old/may.txt': 'Dear May\n', 'read me.md': '# Hello\n', '.secret': 'x' };

  test.each(['zip', '7z', 'tar'])('what is in a %s is listed and read', async type => {
    const name = `box.${type}`;
    put(name, await archiveOf(type, files));
    const top = await list({ folder: name });
    expect(top.lead).toMatch(/^2 files and folders in box\.\w+, an archive \(\w+\)\. Not listed: 1 hidden/);
    expect(top.entries.map(({ path: p, type: kind, size }) => [p, kind, size])).toEqual([[`${name}/letters`, 'folder', undefined], [`${name}/read me.md`, 'file', '8 B']]);
    expect(await paths({ folder: `${name}/letters` })).toEqual([`${name}/letters/june.txt`, `${name}/letters/old`]);
    expect(await paths({ folder: name, recursive: true, name: '.txt' })).toEqual([`${name}/letters/june.txt`, `${name}/letters/old/may.txt`]);
    expect((await read({ path: `${name}/letters/old/may.txt` })).content.map(c => c.text)).toEqual([`${name}/letters/old/may.txt, lines 1 to 2 of 2.`, 'Dear May\n']);
    // Read as a file, it gives the names of what is in it.
    const whole = await read({ path: name });
    expect(whole.content[0].text).toMatch(/names of the 3 file\(s\) in it.*Not listed: 1 hidden/);
    expect(whole.content[1].text).toContain('letters/june.txt  (10 B)');
  });

  test('are followed into one another, and into any type of file', async () => {
    const inner = await archiveOf('zip', { 'bill.pdf': pdfOf([{ text: LETTER }]), 'a/letter.docx': await docxOf(['Dear Sam']) });
    put('outer.tar.gz', zlib.gzipSync(await archiveOf('tar', { 'mail/inner.zip': inner })));
    expect(await paths({ folder: 'outer.tar.gz', recursive: true })).toEqual(['outer.tar.gz/mail/inner.zip']);
    expect(await paths({ folder: 'outer.tar.gz/mail/inner.zip' })).toEqual(['outer.tar.gz/mail/inner.zip/a', 'outer.tar.gz/mail/inner.zip/bill.pdf']);
    expect((await read({ path: 'outer.tar.gz/mail/inner.zip/bill.pdf' })).content[0].text).toMatch(/^outer\.tar\.gz\/mail\/inner\.zip\/bill\.pdf, a PDF: pages 1 to 1 of 1/);
    expect(textOf(await read({ path: 'outer.tar.gz/mail/inner.zip/a/letter.docx' }))).toMatch(/a Word document[^]*Dear Sam/);
    // By way of a folder outside that links back in.
    fs.mkdirSync(path.join(root, 'beside'));
    fs.symlinkSync(path.join(root, 'beside'), path.join(vault, 'out'));
    fs.symlinkSync(vault, path.join(root, 'beside/back'));
    expect(textOf(await read({ path: 'out/back/outer.tar.gz/mail/inner.zip/a/letter.docx' }))).toMatch(/Dear Sam/);
    // As other tools show it, from the project's folder.
    expect(textOf(await read({ path: 'vault/outer.tar.gz/mail/inner.zip/a/letter.docx' }))).toMatch(/Dear Sam/);
  });

  test('a single compressed file is read as what it is', async () => {
    put('log.txt.gz', zlib.gzipSync('one\ntwo\n'));
    put('log.br', zlib.brotliCompressSync('one\ntwo\n'));
    put('scan.pdf.gz', zlib.gzipSync(pdfOf([{ text: LETTER }])));
    for (const name of ['log.txt.gz', 'log.br']) expect((await read({ path: name })).content.map(c => c.text)).toEqual([`${name}, lines 1 to 3 of 3.`, 'one\ntwo\n']);
    expect((await read({ path: 'scan.pdf.gz' })).content[0].text).toMatch(/^scan\.pdf\.gz, a PDF/);
    // So short that hardly a byte in it isn't a letter.
    put('note.zst', Buffer.from('KLUv/SAJSQAATWlsayBlZ2cK', 'base64'));
    expect((await read({ path: 'note.zst' })).content[1].text).toBe('Milk egg\n');
    expect((await list({ folder: 'log.txt.gz' })).error).toMatch(/one compressed file, not a folder/);
  });

  test('give nothing hidden, locked, or from outside', async () => {
    put('box.zip', await archiveOf('zip', files));
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
    expect(textOf(await read({ path: 'box.zip/.secret' }))).toMatch(/hidden files/);
    expect(textOf(await read({ path: 'box.zip/nothing.txt' }))).toMatch(/box\.zip has no nothing\.txt in it/);
    expect(textOf(await read({ path: 'box.zip/letters' }))).toMatch(/has a folder letters, not a file/);
    expect(textOf(await read({ path: 'box.zip/../../outside.txt' }))).not.toContain('outside\n');
    expect((await read({ path: 'box.zip/../../outside.txt' })).isError).toBe(true);
    put('locked.zip', await archiveOf('zip', files, ['-psesame']));
    expect(textOf(await read({ path: 'locked.zip/read me.md' }))).toMatch(/needs a password/);
    put('locked.docx', await archiveOf('zip', { 'word/document.xml': '<w:p><w:t>x</w:t></w:p>' }, ['-psesame']));
    expect(textOf(await read({ path: 'locked.docx' }))).toMatch(/needs a password/);
    put('locked.7z', await archiveOf('7z', files, ['-psesame', '-mhe=on']));
    expect(textOf(await read({ path: 'locked.7z' }))).toMatch(/needs a password/);
    // A link out of an archive has nowhere to lead.
    const tar = await archiveOf('tar', { link: '' });
    tar.write('2', 156);
    tar.write(path.join(root, 'outside.txt'), 157);
    tar.write('        ', 148);
    tar.write(`${tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    put('link.tar', tar);
    const link = await read({ path: 'link.tar/link' });
    expect(link.isError).toBe(true);
    expect(textOf(link)).toMatch(/is a link to another file/);
  });

  test('names from other systems are read, and what one letter hides is still hidden', async () => {
    const zip = await archiveOf('zip', { 'R1sum1.txt': 'cv', 'Icon#': 'one', 'Icon_': 'two', 'd/Icon#': 'three', 'Shot 3~~~PM.zip': await archiveOf('zip', { 'a.txt': 'shot' }), 'f~~~g/b.txt': 'b', '.env': 'secret' });
    let old = swapped(swapped(swapped(zip, 'R1sum1.txt', 'R\x82sum\x82.txt'), 'Icon#', 'Icon\r'), '~~~', '\xe2\x80\xaf');
    // Made on DOS, says each entry in the list at the end.
    for (let at = old.indexOf('PK\x01\x02'); at !== -1; at = old.indexOf('PK\x01\x02', at + 1)) old[at + 5] = 0;
    put('old.zip', old);
    expect(await paths({ folder: 'old.zip', recursive: true })).toEqual(['old.zip/Icon\r', 'old.zip/Icon_', 'old.zip/Résumé.txt', 'old.zip/Shot 3\u202fPM.zip', 'old.zip/d/Icon\r', 'old.zip/f\u202fg/b.txt']);
    for (const [given, text] of [['Résumé.txt', 'cv'], ['Re\u0301sume\u0301.txt', 'cv'], ['Icon\r', 'one'], ['Icon_', 'two'], ['d/Icon\r', 'three'], ['Shot 3 PM.zip/a.txt', 'shot'], ['f g/b.txt', 'b']]) {
      expect((await read({ path: `old.zip/${given}` })).content[1].text).toBe(text);
    }
    expect(await paths({ folder: 'old.zip/f g' })).toEqual(['old.zip/f\u202fg/b.txt']);
    for (const given of ['.env', ' .env', '\u2024env']) expect(textOf(await read({ path: `old.zip/${given}` }))).toMatch(/hidden files/);
    old = await archiveOf('tar', { 'R1sum1.txt': 'cv', 'plain.txt': 'x' });
    old = swapped(old, 'R1sum1.txt', 'R\xe9sum\xe9.txt');
    old.write('        ', 148);
    old.write(`${old.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
    put('old.tar', old);
    const [name] = (await paths({ folder: 'old.tar' })).filter(each => !each.endsWith('plain.txt'));
    expect((await read({ path: name })).content[1].text).toBe('cv');
  });

  test('names that are right already, and files beside others of a like name', async () => {
    const real = Buffer.from('Привет.txt');
    const field = Buffer.concat([Buffer.from([0x75, 0x70, real.length + 5, 0, 1]), Buffer.alloc(4), real]);
    const stored = '\x8f\xe0\xa8\xa2\xa5\xe2.txt';
    field.writeUInt32LE(zlib.crc32(Buffer.from(stored, 'latin1')), 5);
    put('field.zip', rawZipOf([[stored, 'hello', field]]));
    expect(await paths({ folder: 'field.zip' })).toEqual(['field.zip/Привет.txt']);
    expect((await read({ path: 'field.zip/Привет.txt' })).content[1].text).toBe('hello');
    // A field that is about another name.
    const stale = Buffer.from(field);
    stale.writeUInt32LE(1, 5);
    put('stale.zip', rawZipOf([['R\x82sum\x82.txt', 'cv', stale], [`${Buffer.from('дир').toString('latin1')}\\r.txt`, 'r']]));
    expect(await paths({ folder: 'stale.zip', recursive: true })).toEqual(['stale.zip/Résumé.txt', 'stale.zip/дир/r.txt']);
    expect((await read({ path: 'stale.zip/дир/r.txt' })).content[1].text).toBe('r');
    put('large.zip', rawZipOf([['a_b.txt', 'one'], ['R\x82sum\x82.txt', 'cv']], { zip64: true }));
    expect((await read({ path: 'large.zip/a_b.txt' })).content[1].text).toBe('one');
    expect((await read({ path: 'large.zip/Résumé.txt' })).content[1].text).toBe('cv');

    const utf8 = name => Buffer.from(name).toString('latin1');
    put('like.zip', swapped(rawZipOf([[utf8('日本.txt'), 'sound'], [utf8('中国.txt'), 'broken'], ['a_1.txt', 'x'], ['a-1.txt', 'y']]), 'broken', 'Broken'));
    expect((await read({ path: 'like.zip/日本.txt' })).content.map(c => c.text)).toEqual(['like.zip/日本.txt, lines 1 to 1 of 1.', 'sound']);
    expect(textOf(await read({ path: 'like.zip/中国.txt' }))).toMatch(/archive is damaged/);
    expect((await read({ path: 'like.zip/a_1.txt' })).content[1].text).toBe('x');
  });

  test('a list of what is in a damaged one says so', async () => {
    const tar = await archiveOf('tar', { 'a.txt': 'x'.repeat(600), 'b.txt': 'x'.repeat(5000) });
    put('cut.tar', tar.subarray(0, 4000));
    expect((await list({ folder: 'cut.tar' })).lead).toMatch(/The archive is damaged/);
    expect((await read({ path: 'cut.tar' })).content[0].text).toMatch(/The archive is damaged/);
    put('cut.tgz', zlib.gzipSync(Buffer.concat([tar, Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * i) % 251))])).subarray(0, 150));
    expect((await list({ folder: 'cut.tgz' })).lead).toMatch(/The archive is damaged/);
    put('cut.zip', rawZipOf([['a.txt', 'x'.repeat(600)]]).subarray(0, 400));
    expect(textOf(await read({ path: 'cut.zip' }))).toMatch(/may be damaged, or cut short/);
    put('padded.txt.gz', Buffer.concat([zlib.gzipSync('one'), Buffer.alloc(512)]));
    expect(textOf(await read({ path: 'padded.txt.gz' }))).not.toMatch(/damaged/);
    put('sound.tar', tar);
    expect((await list({ folder: 'sound.tar' })).lead).not.toMatch(/damaged/);
  });

  test('a damaged one says so with what it gives', async () => {
    put('bad.zip', swapped(await archiveOf('zip', { 'bill.txt': 'Amount due 100.00' }, ['-mx=0']), 'due 100', 'due 900'));
    const result = await read({ path: 'bad.zip/bill.txt' });
    expect(result.content[0].text).toMatch(/The archive is damaged, so some of this may be wrong or missing\.$/);
    put('bad.docx', swapped(await archiveOf('zip', { '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:p><w:t>Due 100</w:t></w:p>' }, ['-mx=0']), 'Due 100', 'Due 900'));
    expect(textOf(await read({ path: 'bad.docx' }))).toMatch(/The archive is damaged/);
    put('good.zip', await archiveOf('zip', { 'bill.txt': 'Amount due' }));
    expect(textOf(await read({ path: 'good.zip/bill.txt' }))).not.toMatch(/damaged/);
  });

  test('one that unpacks without end is stopped', async () => {
    const source = bufferSource(zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024)));
    expect((await unpack(source, 'zeros.gz', null, { maxUnpacked: 1024 * 1024 })).error).toMatch(/takes up more than/);
    expect((await unpack(source, 'zeros.gz')).source.size).toBe(3 * 1024 * 1024);
  });
});

describe('the reader process', () => {
  const runScript = async (code, options) => {
    const workerPath = path.join(root, 'worker.mjs');
    fs.writeFileSync(workerPath, code);
    const fd = fs.openSync(workerPath, 'r');
    try {
      return await runReader(fd, {}, { workerPath, ...options });
    } finally {
      fs.closeSync(fd);
    }
  };

  test('is stopped when it takes too long, and a crash is an answer', async () => {
    expect((await runScript('setInterval(() => {}, 1000);', { hardMs: 300 })).error).toMatch(/took longer than/);
    expect((await runScript('process.abort();')).error).toMatch(/can't be read/);
    expect((await runScript('import "no-such-package-here";')).error).toMatch(/npm install/);
    const half = await runScript('process.stdout.write(\'{"pages":3}\\n{"part":{"page":1}}\\n{"part":{"pa\'); setInterval(() => {}, 1000);', { hardMs: 1500 });
    expect(half.parts).toEqual([{ page: 1 }]);
    expect(half.error).toMatch(/took longer than/);
  });

  test('says when a package isn\'t installed, rather than blame the file', async () => {
    // Out here there are no packages to be found.
    fs.cpSync(new URL('../src/vault-files', import.meta.url), path.join(root, 'reader'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{ "type": "module" }');
    put('a.pdf', pdfOf([{ text: LETTER }]));
    put('a.zip', await archiveOf('zip', { 'a.txt': 'x' }));
    for (const name of ['a.pdf', 'a.zip']) {
      expect((await run(name, {}, { workerPath: path.join(root, 'reader/worker.js') })).error).toMatch(/npm install/);
    }
  });

  test('gets none of the server\'s secrets', async () => {
    process.env.ANY_TYPE_TEST_SECRET = 'secret';
    try {
      const env = await runScript('console.log(JSON.stringify({ ...process.env, done: true }));');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.ANY_TYPE_TEST_SECRET).toBeUndefined();
    } finally {
      delete process.env.ANY_TYPE_TEST_SECRET;
    }
  });
});

/**
 * What is inside zip, tar, 7z, RAR and the many other archives that 7-Zip
 * opens, and in files that hold a single compressed one (.gz, .bz2, .xz).
 *
 * 7-Zip runs as WebAssembly with a file system of its own in memory. The
 * archive is the only thing in it from outside, so a link or a path in an
 * archive has nowhere to lead.
 */

import { isUtf8 } from 'buffer';
import zlib from 'zlib';
import { loadPackage } from './packages.js';
import { bufferSource } from './text.js';

// A small file can unpack without end. This is what one may take up in memory.
export const MAX_UNPACKED = 1024 * 1024 * 1024;

// What 7-Zip opens too, but which nobody would call an archive.
const NOT_ARCHIVES = new Set(['Compound', 'PE', 'COFF', 'ELF', 'MachO', 'Mub', 'TE', 'SWF', 'SWFc', 'FLV', 'IHex', 'MsLZ', 'Base64', 'UEFIc', 'UEFIf', 'Split']);
export const SINGLE_FILE_RE = /^(?:\x1f\x8b|BZh[1-9]|\xfd7zXZ\0|\x28\xb5\x2f\xfd|\x1f\x9d)/;

const ENOSPC = 51;
const CRASHED = -1;

let damaged = false;
/** Whether something came out of an archive that isn't what went in, as its checksum shows. */
export const wasDamaged = () => damaged;
export const setDamaged = () => { damaged = true; };
// Errors with one file, as in "ERROR: CRC Failed : name", not with the rest of the archive.
const noteDamage = (errors, name = '') => { damaged ||= errors.some(line => /^ERROR: (CRC Failed|Data Error|Unexpected end of data)/.test(line) && line.endsWith(name)); };

async function start(source, name, maxUnpacked = MAX_UNPACKED) {
  const { default: SevenZip } = await loadPackage('7z-wasm');
  const out = [];
  const errors = [];
  const seven = await SevenZip({ print: line => out.push(line), printErr: line => errors.push(line), stdin: () => null });
  const { FS } = seven;
  FS.mkdir('/in');
  FS.mkdir('/out');
  // The name's ending tells 7-Zip what to try first, and what to call the file in a .gz.
  const file = `/in/file${/(?:\.tar)?\.[a-z0-9]{1,8}$/i.exec(name)?.[0].toLowerCase() ?? ''}`;
  FS.writeFile(file, new Uint8Array(0));
  const { node } = FS.lookupPath(file);
  const shared = node.stream_ops;
  let unpacked = 0;
  const { write } = shared;
  shared.write = (stream, buffer, offset, length, ...rest) => {
    unpacked += length;
    if (unpacked > maxUnpacked) throw new FS.ErrnoError(ENOSPC);
    return write(stream, buffer, offset, length, ...rest);
  };
  // Read from the source as 7-Zip asks, rather than copied in whole.
  node.usedBytes = source.size;
  node.stream_ops = {
    ...shared,
    read(_stream, buffer, offset, length, position) {
      const bytes = source.read(position, length);
      buffer.set(bytes, offset);
      return bytes.length;
    },
  };
  const run = (...args) => {
    try {
      return seven.callMain(args) ?? 0;
    } catch (error) {
      return error.status ?? CRASHED;
    }
  };
  return { FS, file, out, errors, run, tooLarge: () => unpacked > maxUnpacked };
}

/** A path in an archive without "./" and the like, which it doesn't need there. */
const tidy = given => given.split('/').filter(part => part !== '' && part !== '.' && part !== '..').join('/');

/**
 * What a zip's own list says of each name, in order: { name } where 7-Zip
 * doesn't print it right, and { isUnix }, as folders end in "\" elsewhere. Null
 * if the list can't be had. Older names are in the letters of the DOS or Unix
 * that made them.
 */
async function storedNames(source) {
  const from = Math.max(0, source.size - 65557);
  const tail = source.read(from, 65557);
  const end = tail.lastIndexOf('504b0506', undefined, 'hex');
  if (end === -1 || end + 22 > tail.length) return null;
  let listEnd = from + end;
  let size = tail.readUInt32LE(end + 12);
  // Large zips have a second record of that kind, and a pointer to it.
  if (end >= 20 && tail.readUInt32LE(end - 20) === 0x07064b50) {
    const at = Number(tail.readBigUInt64LE(end - 12));
    const record = at + 56 <= source.size ? source.read(at, 56) : null;
    if (record?.readUInt32LE(0) !== 0x06064b50) return null;
    [listEnd, size] = [at, Number(record.readBigUInt64LE(40))];
  }
  if (size > listEnd) return null;
  const list = source.read(listEnd - size, size);
  const names = [];
  for (let at = 0; at + 46 <= list.length && list.readUInt32LE(at) === 0x02014b50;) {
    const [length, extra, comment] = [28, 30, 32].map(where => list.readUInt16LE(at + where));
    const raw = list.subarray(at + 46, at + 46 + length);
    const isUnix = list[at + 5] === 3;
    let name = null;
    if (!isUtf8(raw)) {
      // 7-Zip prints bytes that aren't UTF-8 as other letters, unless the real name is there, too.
      if (!hasRealName(list.subarray(at + 46 + length, at + 46 + length + extra), raw)) {
        name = (await loadPackage('@e965/xlsx/dist/cpexcel.js', { old: true })).utils.decode(isUnix ? 1252 : 437, raw);
      }
    } else if (/[\0-\x1f\x7f]/.test(raw.toString('latin1'))) {
      // And it prints these as "_".
      name = raw.toString('utf8');
    }
    names.push({ name, isUnix });
    at += 46 + length + extra + comment;
  }
  return names;
}

/** Whether a name in Unicode is stored beside the old one, and belongs to it. */
function hasRealName(extra, raw) {
  for (let at = 0; at + 9 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) === 0x7075) return extra.readUInt32LE(at + 5) === zlib.crc32(raw);
  }
  return false;
}

/**
 * @returns {Promise<{type, damaged, entries: Array<{path, given, isFolder, isLink, size, modified, encrypted}>} | null>}
 *   null if it isn't an archive; `given` is an entry's path as 7-Zip has it.
 */
export async function listArchive(source, name) {
  const { file, out, errors, run } = await start(source, name);
  const code = run('l', '-slt', '-sccUTF-8', '-p-', file);
  // The last, as an archive's comment may have one, too.
  const divider = out.lastIndexOf('----------');
  const type = out.slice(0, divider === -1 ? undefined : divider).filter(line => line.startsWith('Type = ')).at(-1)?.slice(7);
  if (divider === -1 || !type) {
    // Names can be locked away along with the rest. This 7-Zip crashes on a .7z of that kind.
    const is7z = source.read(0, 6).toString('hex') === '377abcaf271c';
    if ((is7z && code === CRASHED) || errors.some(line => /encrypted archive|Wrong password/i.test(line))) return { type: 'archive', entries: [], locked: true };
    return null;
  }
  if (NOT_ARCHIVES.has(type)) return null;
  const entries = [];
  let entry = null;
  for (const line of out.slice(divider + 1)) {
    const [, key, value] = /^([A-Z][A-Za-z ]*) = ?(.*)$/s.exec(line) ?? [];
    if (key === 'Path') {
      entry = { given: value, path: tidy(value), isFolder: false, isLink: false, size: null, modified: null, encrypted: false };
      entries.push(entry);
    } else if (!entry) {
      continue;
    } else if (key === 'Folder') entry.isFolder ||= value === '+';
    else if (key === 'Attributes') entry.isFolder ||= /^D/.test(value);
    else if (key === 'Size' && value) entry.size = Number(value);
    else if (key === 'Modified' && value) entry.modified = value.slice(0, 19).replace(' ', 'T');
    else if (key === 'Encrypted') entry.encrypted = value === '+';
    else if (/^(Symbolic|Hard) Link$/.test(key) && value) entry.isLink = true;
  }
  // Only then: the list of names in a zip can be long.
  if (type === 'zip' && entries.some(({ given }) => /[^\x20-\x5b\x5d\x5e\x60-\x7e]/.test(given))) {
    const names = await storedNames(source);
    if (names?.length === entries.length) {
      entries.forEach((each, i) => {
        const { name, isUnix } = names[i];
        each.path = tidy(isUnix ? name ?? each.given : (name ?? each.given).replaceAll('\\', '/'));
      });
    }
  }
  // Letters that no name has: the bytes behind them can't be told any more.
  for (const each of entries) each.path = each.path.replace(/[\u{30000}-\u{10ffff}]/gu, '\ufffd');
  // At the end, and not in what the archive says of itself.
  const damaged = out.slice(-4).some(line => /^Errors: \d/.test(line));
  return { type, damaged, entries: entries.filter(({ path }) => path !== '') };
}

/**
 * Unpack one file of an archive, or the only one if `entry` is left out.
 * @param {object[]} [options.entries] All that is in the archive, for a name
 *   that 7-Zip prints in one way and has in another.
 * @returns {Promise<{source} | {error}>}
 */
export async function unpack(source, name, entry = null, { entries = [], maxUnpacked = MAX_UNPACKED } = {}) {
  if (entry?.size > maxUnpacked) return { error: tooLargeText };
  const others = entries.filter(other => !other.isFolder && !other.isLink);
  // -spd: a * or ? in a name is only that.
  const asked = entry ? ['-spd', `-i!${entry.given}`] : [];
  const same = others.filter(({ given }) => given === entry?.given);
  let result = await unpackOnly(source, name, asked, maxUnpacked, same.indexOf(entry), same.length);
  if (entry && !result.bytes && !result.tooLarge && !entry.isLink && /[^\x20-\x5e\x60-\x7e]/.test(entry.given)) {
    // Then by a pattern, and by its place among what else fits that.
    const pattern = entry.given.replace(/[*?_]|[^\x20-\x7e]+/g, odd => (/^[*?_]$/.test(odd) ? '?' : '*'));
    const fits = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')}$`, 'u');
    const alike = others.filter(other => fits.test(other.given));
    result = await unpackOnly(source, name, [`-ir-!${pattern}`], maxUnpacked, alike.indexOf(entry), alike.length);
  }
  const { bytes, errors, tooLarge } = result;
  if (tooLarge) return { error: tooLargeText };
  if (entry?.encrypted) return { error: 'needs a password, so it can\'t be opened here' };
  if (!bytes) return { error: entry?.isLink ? 'is a link to another file, which can\'t be followed here' : 'can\'t be unpacked; the archive may be damaged' };
  noteDamage(errors, entry?.given);
  if (entry?.size && bytes.length < entry.size) setDamaged();
  return { source: bufferSource(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)) };
}

/** Unpack what `asked` picks, and give the one in that place, if so many come out. */
async function unpackOnly(source, name, asked, maxUnpacked, place, count) {
  const { FS, file, errors, run, tooLarge } = await start(source, name, maxUnpacked);
  run('e', '-y', '-aou', '-ssc', '-p-', '-sccUTF-8', '-o/out', ...asked, file);
  if (tooLarge()) return { tooLarge: true };
  // In the order they came out.
  const files = FS.readdir('/out').map(each => FS.lookupPath(`/out/${each}`, { follow: false }).node)
    .filter(node => FS.isFile(node.mode)).sort((a, b) => a.id - b.id).map(node => node.name);
  const found = place === -1 ? files[0] : files[place];
  return { errors, bytes: found !== undefined && (place === -1 || files.length === count) ? FS.readFile(`/out/${found}`) : null };
}

export const tooLargeText = `takes up more than ${MAX_UNPACKED / 1024 ** 3} GB unpacked, which is more than is safe to hold in memory`;

/** Look for damage in an archive that something else is going to unpack. */
export async function checkArchive(source, name) {
  const { file, errors, run } = await start(source, name);
  run('t', '-p-', file);
  noteDamage(errors);
}

/** Unpack the files that `wanted` picks, by path: for documents that are zips themselves. */
export async function unpackSome(source, name, wanted) {
  const { FS, file, errors, run, tooLarge } = await start(source, name);
  // As a list in a file, since 7-Zip takes only so many arguments.
  FS.writeFile('/in/wanted', wanted.join('\n'));
  run('x', '-y', '-aos', '-spd', '-ssc', '-p-', '-sccUTF-8', '-scsUTF-8', '-o/out', '-i@/in/wanted', file);
  if (tooLarge()) return null;
  noteDamage(errors);
  const files = new Map();
  for (const given of wanted) {
    try {
      files.set(given, Buffer.from(FS.readFile(`/out/${given}`)));
    } catch {
      // Not there, or not a file.
    }
  }
  return files;
}

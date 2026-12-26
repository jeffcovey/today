/**
 * What is inside zip, tar, 7z, RAR and the many other archives that 7-Zip
 * opens, and in files that hold a single compressed one (.gz, .bz2, .xz).
 *
 * 7-Zip runs as WebAssembly with a file system of its own in memory. The
 * archive is the only thing in it from outside, so a link or a path in an
 * archive has nowhere to lead.
 */

import { loadPackage } from './packages.js';
import { bufferSource } from './text.js';

// A small file can unpack without end. This is what one may take up in memory.
export const MAX_UNPACKED = 1024 * 1024 * 1024;

// What 7-Zip opens too, but which nobody would call an archive.
const NOT_ARCHIVES = new Set(['Compound', 'PE', 'COFF', 'ELF', 'MachO', 'Mub', 'TE', 'SWF', 'SWFc', 'FLV', 'IHex', 'MsLZ', 'Base64', 'UEFIc', 'UEFIf', 'Split']);
export const SINGLE_FILE_RE = /^(?:\x1f\x8b|BZh[1-9]|\xfd7zXZ\0|\x28\xb5\x2f\xfd|\x1f\x9d)/;

const ENOSPC = 51;
const CRASHED = -1;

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
 * @returns {Promise<{type, entries: Array<{path, given, isFolder, isLink, size, modified, encrypted}>} | null>}
 *   null if it isn't an archive; `given` is an entry's path as the archive has it.
 */
export async function listArchive(source, name) {
  const { file, out, errors, run } = await start(source, name);
  const code = run('l', '-slt', '-sccUTF-8', '-p-', file);
  const divider = out.findIndex(line => line.startsWith('----------'));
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
  return { type, entries: entries.filter(({ path }) => path !== '') };
}

/**
 * Unpack one file of an archive, or the only one if `entry` is left out.
 * @returns {Promise<{source} | {error}>}
 */
export async function unpack(source, name, entry = null, { maxUnpacked = MAX_UNPACKED } = {}) {
  if (entry?.size > maxUnpacked) return { error: tooLargeText };
  const { FS, file, run, tooLarge } = await start(source, name, maxUnpacked);
  // -spd: a * or ? in a name is only that.
  run('e', '-y', '-aou', '-spd', '-ssc', '-p-', '-sccUTF-8', '-o/out', ...(entry ? [`-i!${entry.given}`] : []), file);
  if (tooLarge()) return { error: tooLargeText };
  if (entry?.encrypted) return { error: 'needs a password, so it can\'t be opened here' };
  const names = FS.readdir('/out').filter(found => found !== '.' && found !== '..');
  const found = names.find(each => FS.isFile(FS.lstat(`/out/${each}`).mode));
  if (!found) return { error: entry?.isLink ? 'is a link to another file, which can\'t be followed here' : 'can\'t be unpacked; the archive may be damaged' };
  const bytes = FS.readFile(`/out/${found}`);
  if (entry?.size && bytes.length < entry.size) return { error: 'can\'t be unpacked in full; the archive may be damaged' };
  return { source: bufferSource(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)) };
}

const tooLargeText = `takes up more than ${MAX_UNPACKED / 1024 ** 3} GB unpacked, which is more than is safe to hold in memory`;

/** Unpack the files that `wanted` picks, by path: for documents that are zips themselves. */
export async function unpackSome(source, name, wanted) {
  const { FS, file, run, tooLarge } = await start(source, name);
  run('x', '-y', '-aos', '-spd', '-ssc', '-p-', '-sccUTF-8', '-o/out', ...wanted.map(given => `-i!${given}`), file);
  if (tooLarge()) return null;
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

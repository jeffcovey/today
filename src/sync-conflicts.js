/**
 * The names Resilio Sync gives another version of a file:
 * note.sync-conflict-YYYYMMDD-HHMMSS-XXXXXXX.md beside note.md.
 *
 * resilio-conflict-cleanup keeps one that differs from its original until the
 * user has looked at it. It still ends in .md, so whatever reads notes has to
 * leave it out, or the note's contents count twice.
 */

import fs from 'fs';
import path from 'path';

const CONFLICT_MARK = /\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}(?=\.)/;

/** The file that a Resilio conflict file is another version of, or null if it isn't one. */
export function resilioOriginal(file) {
  const { dir, base } = path.parse(file);
  return CONFLICT_MARK.test(base) ? path.join(dir, base.replace(CONFLICT_MARK, '')) : null;
}

/**
 * Whether the file at a path is a Resilio conflict file with its original
 * beside it. One with no original is the only copy of its note, so it is read
 * like any other.
 */
export function isKeptResilioConflict(filePath) {
  const original = resilioOriginal(filePath);
  return original !== null && fs.existsSync(original);
}

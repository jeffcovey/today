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

const CONFLICT_NAME = /^(.*?)(?:\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7})+(\..+)$/;

/** The file that a Resilio conflict file is another version of, or null if it isn't one. */
export function resilioOriginal(file) {
  const match = CONFLICT_NAME.exec(path.basename(file));
  return match && path.join(path.dirname(file), match[1] + match[2]);
}

/** The Resilio conflict files beside a file, which needn't exist, oldest first. */
export function resilioConflictsOf(original) {
  const dir = path.dirname(original);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.map(name => path.join(dir, name)).filter(file => resilioOriginal(file) === path.normalize(original)).sort();
}

/**
 * Whether the file at a path is a Resilio conflict file that readers leave out,
 * as another version of its note is read: the original, or with that gone, the
 * newest conflict file.
 */
export function isKeptResilioConflict(filePath) {
  const original = resilioOriginal(filePath);
  if (original === null) return false;
  return fs.existsSync(original) || resilioConflictsOf(original).some(other => other > path.normalize(filePath));
}

/**
 * The Resilio conflict files that may have to be read now that a file is gone:
 * the other versions of the same note.
 */
export function versionsLeftBy(missingFile) {
  return resilioConflictsOf(resilioOriginal(missingFile) ?? missingFile);
}

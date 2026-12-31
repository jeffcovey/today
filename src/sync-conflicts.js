/**
 * The names Resilio Sync gives another version of a file:
 * note.sync-conflict-YYYYMMDD-HHMMSS-XXXXXXX.md beside note.md.
 *
 * resilio-conflict-cleanup keeps one that differs from its original until the
 * user has looked at it. It still ends in .md, so whatever reads notes has to
 * leave it out, or the note's contents count twice.
 */

import path from 'path';

/** What Resilio puts into the name, up to the dot before the extension. */
export const RESILIO_CONFLICT_MARK = /\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}(?=\.)/;

/** Whether a file, given by name or path, is a Resilio conflict file. */
export function isResilioConflict(file) {
  return RESILIO_CONFLICT_MARK.test(path.basename(file));
}

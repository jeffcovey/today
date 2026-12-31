#!/usr/bin/env node

/**
 * Resilio Conflict Cleanup Plugin - Sync Command
 *
 * Cleans up sync conflict files created by Resilio Sync.
 * Conflict files have the pattern: filename.sync-conflict-YYYYMMDD-HHMMSS-XXXXXXX.ext
 */

import fs from 'fs';
import path from 'path';

const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();

const directory = path.join(projectRoot, config.directory || process.env.VAULT_PATH || 'vault');

const CONFLICT_PATTERN = /\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}\./;

const skipDirsDefault = 'node_modules,.git,.git.nosync,.sync,.obsidian,.stfolder,.stversions,.backups,_tmp';
const SKIP_DIRS = new Set(
  (config.skip_directories || skipDirsDefault).split(',').map(s => s.trim())
);

/**
 * Find all sync-conflict files in the directory
 */
function findConflictFiles(dir) {
  const results = [];
  const resolvedDir = fs.realpathSync(dir);

  function walk(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(path.join(currentDir, entry.name));
        }
      } else if (entry.isFile() && CONFLICT_PATTERN.test(entry.name)) {
        results.push(path.join(currentDir, entry.name));
      }
    }
  }

  walk(resolvedDir);
  return results;
}

/**
 * Extract the original filename from a conflict file path
 * Pattern: filename.sync-conflict-YYYYMMDD-HHMMSS-XXXXXXX.ext
 */
function getOriginalPath(conflictPath) {
  return conflictPath.replace(/\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]{7}/, '');
}

/**
 * Check if two files have identical content
 */
function filesAreIdentical(file1, file2) {
  try {
    const stat1 = fs.statSync(file1);
    const stat2 = fs.statSync(file2);
    if (stat1.size !== stat2.size) return false;
    // One file under two names, such as a link, isn't a copy.
    if (stat1.dev === stat2.dev && stat1.ino === stat2.ino) return false;
    const buf1 = fs.readFileSync(file1);
    const buf2 = fs.readFileSync(file2);
    return buf1.equals(buf2);
  } catch {
    return false;
  }
}

/**
 * Main sync function
 */
function sync() {
  const conflictFiles = findConflictFiles(directory);

  if (conflictFiles.length === 0) {
    console.log(JSON.stringify({
      cleaned: 0,
      message: 'No sync-conflict files found'
    }));
    return;
  }

  let cleaned = 0;
  const notCopies = [];
  const actions = [];

  for (const conflictFile of conflictFiles) {
    const originalFile = getOriginalPath(conflictFile);
    const conflictBasename = path.basename(conflictFile);

    if (fs.existsSync(originalFile)) {
      if (filesAreIdentical(originalFile, conflictFile)) {
        // Files are identical - remove duplicate
        fs.unlinkSync(conflictFile);
        cleaned++;
        actions.push({ action: 'removed_duplicate', file: conflictBasename });
      } else {
        // Not an exact copy, or not known to be one - it may hold an edit that the
        // original lacks, so keep both for the user to look at
        notCopies.push(path.relative(fs.realpathSync(directory), conflictFile));
        actions.push({ action: 'kept', file: conflictBasename });
      }
    } else {
      // Original doesn't exist - restore from conflict
      fs.renameSync(conflictFile, originalFile);
      cleaned++;
      actions.push({ action: 'restored', file: path.basename(originalFile) });
    }
  }

  console.log(JSON.stringify({
    found: conflictFiles.length,
    cleaned,
    kept: notCopies.length,
    actions,
    // All that a sync shows of this.
    ...(notCopies.length > 0 && { message: `${cleaned} cleaned up, ${notCopies.length} not known to be exact copies, so kept: ${notCopies.join(', ')}` })
  }));
}

sync();

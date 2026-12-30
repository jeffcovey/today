#!/usr/bin/env node

/**
 * iCloud Conflict Cleanup Plugin - Sync Command
 *
 * Cleans up duplicate files created by iCloud Drive sync.
 * Duplicate files have the pattern: filename 2.ext (or filename 3.ext, etc.)
 * That is also how people number their files, so one is only deleted when it is
 * an exact copy of filename.ext.
 */

import fs from 'fs';
import path from 'path';

const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();

const directory = path.join(projectRoot, config.directory || process.env.VAULT_PATH || 'vault');

// Match: any text + space + single digit + dot + extension (no spaces or dots in ext)
const DUPLICATE_PATTERN = /^(.+) \d(\.[^ .]+)$/;

const skipDirsDefault = 'node_modules,.git,.git.nosync,.sync,.obsidian,.stfolder,.stversions,.backups,_tmp';
const SKIP_DIRS = new Set(
  (config.skip_directories || skipDirsDefault).split(',').map(s => s.trim())
);

/**
 * Find all iCloud duplicate files in the directory
 * Pattern: "filename 2.ext" or "filename 3.ext" etc.
 * The space+digit must be immediately before the extension.
 */
function findDuplicateFiles(dir) {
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
      } else if (entry.isFile() && DUPLICATE_PATTERN.test(entry.name)) {
        results.push(path.join(currentDir, entry.name));
      }
    }
  }

  walk(resolvedDir);
  return results;
}

/**
 * Extract the original filename from a duplicate file path
 * Pattern: "filename 2.ext" -> "filename.ext"
 */
function getOriginalPath(duplicatePath) {
  const dir = path.dirname(duplicatePath);
  return path.join(dir, path.basename(duplicatePath).replace(DUPLICATE_PATTERN, '$1$2'));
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
  const duplicateFiles = findDuplicateFiles(directory);

  if (duplicateFiles.length === 0) {
    console.log(JSON.stringify({
      cleaned: 0,
      message: 'No iCloud duplicate files found'
    }));
    return;
  }

  let cleaned = 0;
  const notCopies = [];
  const actions = [];

  for (const duplicateFile of duplicateFiles) {
    const originalFile = getOriginalPath(duplicateFile);
    const duplicateBasename = path.basename(duplicateFile);

    if (fs.existsSync(originalFile)) {
      if (filesAreIdentical(originalFile, duplicateFile)) {
        // Files are identical - remove duplicate
        fs.unlinkSync(duplicateFile);
        cleaned++;
        actions.push({ action: 'removed_duplicate', file: duplicateBasename });
      } else {
        // Not an exact copy, or not known to be one - keep both for the user to look at
        notCopies.push(path.relative(fs.realpathSync(directory), duplicateFile));
        actions.push({ action: 'kept', file: duplicateBasename });
      }
    } else {
      // Original doesn't exist - restore from duplicate
      fs.renameSync(duplicateFile, originalFile);
      cleaned++;
      actions.push({ action: 'restored', file: path.basename(originalFile) });
    }
  }

  console.log(JSON.stringify({
    found: duplicateFiles.length,
    cleaned,
    kept: notCopies.length,
    actions,
    // All that a sync shows of this.
    ...(notCopies.length > 0 && { message: `${cleaned} cleaned up, ${notCopies.length} not known to be exact copies, so kept: ${notCopies.join(', ')}` })
  }));
}

sync();

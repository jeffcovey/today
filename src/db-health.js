/**
 * Database Health Check and Recovery
 *
 * Provides shared functionality for checking database health and
 * recreating it if necessary. Used by bin/today and bin/sync.
 *
 * The database is treated as a local cache that can be rebuilt from
 * external sources via bin/sync. If corrupted or outdated, we delete
 * and recreate rather than trying to recover - all data can be re-synced.
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { MigrationManager } from './migrations.js';

const DATA_DIR = '.data';
const DB_PATH = '.data/today.db';
const BACKUP_PATH = '.data/today.db.backup';
const WAL_PATH = '.data/today.db-wal';
const SHM_PATH = '.data/today.db-shm';
const INTEGRITY_CHECK_STAMP = '.data/.last-integrity-check';

// How often to run the expensive PRAGMA integrity_check (ms). Between checks
// we skip it — the "SELECT 1" smoke-test still runs every startup.
const INTEGRITY_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// Cleanup configuration
const MAX_BACKUPS = 5;
const MAX_DATA_SIZE_MB = 500;
const SYNC_METADATA_RETENTION_DAYS = 90;

// Tables that indicate a legacy database needing rebuild
// These are tables from the old schema that don't exist in the new plugin-based system
// Note: cache_metadata and database_cache are still used by bin/email CLI
const LEGACY_TABLES = [
  'todoist_sync_mapping',
  'markdown_sync',
];

// SQLite result codes (and the matching messages, for errors that carry no
// code) that mean the database file itself is damaged.
const CORRUPTION_CODES = ['SQLITE_CORRUPT', 'SQLITE_NOTADB'];
const CORRUPTION_MESSAGES = [
  'database disk image is malformed',
  'file is not a database',
];

export function isCorruptionError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = error?.message || '';
  return CORRUPTION_CODES.some(c => code.startsWith(c)) ||
         CORRUPTION_MESSAGES.some(m => message.includes(m));
}

/**
 * Decide whether a sync database error warrants a recovery and retry.
 * Non-database errors are rethrown unchanged; SQLite availability errors are
 * reported without modifying the database.
 */
export async function recoverFromSyncError(syncError, {
  verbose = true,
  allowRetry = true,
  closeDatabase,
} = {}) {
  if (!isCorruptionError(syncError)) {
    if (typeof syncError?.code === 'string' && syncError.code.startsWith('SQLITE_')) {
      const description = syncError.code.startsWith('SQLITE_BUSY')
        ? 'Database is locked'
        : syncError.code.startsWith('SQLITE_CANTOPEN') || syncError.code.startsWith('SQLITE_IOERR')
          ? 'Database cannot be opened or accessed'
          : 'SQLite database error';
      const databaseStatus = allowRetry
        ? 'Database was left untouched.'
        : 'No additional database recovery was attempted.';
      const error = new Error(
        `${description} during sync (${syncError.code}): ${syncError.message}. ${databaseStatus}`,
        { cause: syncError }
      );
      error.code = syncError.code;
      throw error;
    }
    throw syncError;
  }

  if (!allowRetry) return false;

  await closeDatabase?.();
  const recovery = await ensureHealthyDatabase({ verbose, forceIntegrityCheck: true });
  if (!recovery.success) {
    throw new Error(`Failed to recover database after sync error: ${recovery.message}`, {
      cause: syncError,
    });
  }
  return recovery.recreated;
}

/**
 * Turn an error from opening or querying the database into a health result.
 *
 * Only errors that say the file itself is damaged are `corrupted` (recreated,
 * without a backup). Everything else is `unavailable`: the database may be
 * perfectly fine and must not be recreated. That covers a locked or
 * unopenable file and — when the error did not come from SQLite at all — a
 * better-sqlite3 native binding that failed to load (`driverError`).
 */
function healthFromError(prefix, error) {
  const reason = `${prefix}: ${error.message}`;
  if (isCorruptionError(error)) {
    return { healthy: false, corrupted: true, reason };
  }
  const fromSqlite = typeof error?.code === 'string' && error.code.startsWith('SQLITE_');
  return { healthy: false, unavailable: true, driverError: !fromSqlite, reason };
}

/**
 * Clean up orphaned WAL/SHM files when main database is missing.
 * These files can cause undefined SQLite behavior if left behind.
 * @returns {boolean} True if any orphaned files were cleaned up
 */
function cleanOrphanedWalFiles() {
  let cleaned = false;
  for (const filePath of [WAL_PATH, SHM_PATH]) {
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        cleaned = true;
      } catch {
        // Ignore deletion errors
      }
    }
  }
  return cleaned;
}

/**
 * Check if the database exists and has the required schema
 * @param {Object} [opts]
 * @param {boolean} [opts.skipIntegrityCheck=false] - Skip PRAGMA integrity_check
 *   (caller is responsible for having already run or deliberately skipped it)
 * @returns {Object} { healthy: boolean, reason?: string, version?: number,
 *   corrupted?: boolean, unavailable?: boolean, driverError?: boolean }
 */
export function checkDatabaseHealth({ skipIntegrityCheck = false } = {}) {
  // Check if database file exists
  if (!fs.existsSync(DB_PATH)) {
    // Clean up orphaned WAL/SHM files if they exist.
    // These can cause undefined SQLite behavior when creating a new database.
    const hadOrphanedFiles = cleanOrphanedWalFiles();
    const reason = hadOrphanedFiles
      ? 'Database file does not exist (cleaned orphaned WAL/SHM files)'
      : 'Database file does not exist';
    return { healthy: false, reason };
  }

  // Note: We previously checked for "empty WAL + SHM" as corruption indicator,
  // but this is actually a normal state after wal_checkpoint(TRUNCATE).
  // The real test for corruption is the integrity_check pragma below.

  let db;
  try {
    db = new Database(DB_PATH, { readonly: true });

    // Test that we can actually query the database.
    try {
      db.prepare('SELECT 1').get();
    } catch (queryError) {
      db.close();
      return healthFromError('Database query failed', queryError);
    }

    if (!skipIntegrityCheck) {
      try {
        const integrityResult = db.prepare('PRAGMA integrity_check').get();
        if (integrityResult?.integrity_check !== 'ok') {
          db.close();
          return {
            healthy: false,
            corrupted: true,
            reason: `Integrity check failed: ${integrityResult?.integrity_check}`
          };
        }
      } catch (integrityError) {
        db.close();
        return healthFromError('Integrity check error', integrityError);
      }
    }

    // Check if schema_version table exists
    const schemaTable = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'"
    ).get();

    if (!schemaTable) {
      db.close();
      return { healthy: false, reason: 'Missing schema_version table' };
    }

    // Check for legacy tables that indicate old schema
    const legacyTableCheck = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${LEGACY_TABLES.map(() => '?').join(',')})`
    ).all(...LEGACY_TABLES);

    if (legacyTableCheck.length > 0) {
      const foundTables = legacyTableCheck.map(r => r.name).join(', ');
      db.close();
      return {
        healthy: false,
        reason: `Legacy tables found: ${foundTables}`,
      };
    }

    // Get current schema version
    const versionResult = db.prepare('SELECT MAX(version) as version FROM schema_version').get();
    const version = versionResult?.version || 0;

    db.close();
    return { healthy: true, version };
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    return healthFromError('Database error', error);
  }
}

/**
 * Create a backup of the current database
 * @returns {boolean} Success status
 */
export function backupDatabase() {
  if (!fs.existsSync(DB_PATH)) {
    return false;
  }

  try {
    // Add timestamp to backup name to preserve multiple backups
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const timestampedBackup = `.data/today.db.backup-${timestamp}`;

    // Copy to timestamped backup
    fs.copyFileSync(DB_PATH, timestampedBackup);

    // Also maintain the standard backup path (most recent)
    fs.copyFileSync(DB_PATH, BACKUP_PATH);

    return true;
  } catch (error) {
    console.error(`Failed to backup database: ${error.message}`);
    return false;
  }
}

/**
 * Remove a database file along with its WAL and SHM
 */
function removeDatabaseFiles(dbPath) {
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore deletion errors
      }
    }
  }
}

/**
 * Create a fresh database with the current schema.
 *
 * The replacement is built beside the existing database and only swapped in
 * once it is complete, so a failure at any point (the driver won't load, a
 * migration throws) leaves the existing database in place.
 * @returns {Promise<boolean>} Success status
 */
export async function createFreshDatabase() {
  // Ensure directory exists
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const stagingPath = `${DB_PATH}.new-${process.pid}`;
  removeDatabaseFiles(stagingPath);

  let db;
  try {
    db = new Database(stagingPath);
    db.pragma('journal_mode = WAL');

    // Run migrations
    const migrationManager = new MigrationManager(db);
    await migrationManager.runMigrations();

    // Fold the WAL into the main file so that file alone is the whole database
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    db = null;

    // Move the old database set aside so its WAL/SHM cannot be replayed into
    // the replacement. If the swap fails, restore the complete old set.
    const oldPaths = [DB_PATH, WAL_PATH, SHM_PATH];
    const oldAsidePaths = oldPaths.map(filePath => `${filePath}.old-${process.pid}`);
    const movedPaths = [];
    try {
      for (let i = 0; i < oldPaths.length; i++) {
        if (fs.existsSync(oldPaths[i])) {
          fs.renameSync(oldPaths[i], oldAsidePaths[i]);
          movedPaths.push(i);
        }
      }

      fs.renameSync(stagingPath, DB_PATH);
      for (const i of movedPaths) {
        try { fs.unlinkSync(oldAsidePaths[i]); } catch { /* ignore cleanup errors */ }
      }
      return true;
    } catch (swapError) {
      for (const i of movedPaths.reverse()) {
        if (fs.existsSync(oldAsidePaths[i]) && !fs.existsSync(oldPaths[i])) {
          try { fs.renameSync(oldAsidePaths[i], oldPaths[i]); } catch { /* ignore restore errors */ }
        }
      }
      throw swapError;
    }
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    removeDatabaseFiles(stagingPath);
    console.error(`Failed to create database: ${error.message}`);
    return false;
  }
}

/**
 * Check database health and recreate if necessary
 * This is the main entry point for bin/today and bin/sync
 *
 * @param {Object} options
 * @param {boolean} options.verbose - Print status messages
 * @param {boolean} options.forceRecreate - Force database recreation
 * @param {boolean} options.forceIntegrityCheck - Run PRAGMA integrity_check even if recently checked
 * @returns {Promise<Object>} { success: boolean, recreated: boolean, message: string }
 */
export async function ensureHealthyDatabase(options = {}) {
  const {
    verbose = true,
    forceRecreate = false,
    forceIntegrityCheck = false,
  } = options;

  const log = (msg) => { if (verbose) console.log(msg); };
  const warn = (msg) => { if (verbose) console.log(`⚠️  ${msg}`); };
  const success = (msg) => { if (verbose) console.log(`✅ ${msg}`); };
  const error = (msg) => { if (verbose) console.error(`❌ ${msg}`); };

  // Decide whether to skip the expensive PRAGMA integrity_check this run.
  //
  // Throttle: skip if the stamp is < 1 hour old, meaning a recent successful
  // run already verified the database.
  //
  // Claim-before-check: write the stamp *before* running the pragma so that a
  // concurrent invocation started a moment later sees a fresh stamp and skips
  // the check.  Not POSIX-atomic (O_EXCL), but the benign failure mode is two
  // concurrent checks — never a skipped check on a corrupted database.
  // On any failure we delete the stamp so the next run tries again.
  let ranIntegrityCheck = false;
  let skipIntegrityCheck = false;
  try {
    const stampAge = fs.existsSync(INTEGRITY_CHECK_STAMP)
      ? Date.now() - fs.statSync(INTEGRITY_CHECK_STAMP).mtimeMs
      : Infinity;
    if (!forceIntegrityCheck && stampAge < INTEGRITY_CHECK_INTERVAL_MS) {
      skipIntegrityCheck = true;
    } else {
      // Pre-claim: write stamp now so concurrent processes skip the check.
      fs.writeFileSync(INTEGRITY_CHECK_STAMP, '');
      ranIntegrityCheck = true;
    }
  } catch { /* stamp is best-effort; proceed without throttle */ }

  const clearStamp = () => {
    try { fs.unlinkSync(INTEGRITY_CHECK_STAMP); } catch { /* ignore */ }
  };

  // Check current health
  const health = checkDatabaseHealth({ skipIntegrityCheck });

  if (health.healthy && !forceRecreate) {
    // Database is healthy, but check if there are new migrations to apply
    try {
      const db = new Database(DB_PATH);
      const migrationManager = new MigrationManager(db, { verbose });
      const startVersion = migrationManager.getCurrentVersion();
      await migrationManager.runMigrations();
      const endVersion = migrationManager.getCurrentVersion();
      db.close();

      if (endVersion > startVersion) {
        log(`✅ Database migrated from version ${startVersion} to ${endVersion}`);
      }
    } catch (migrationError) {
      error(`Migration failed: ${migrationError.message}`);
      // Migration failed after a claimed integrity-check slot — invalidate so
      // the next startup re-runs both the check and the migration.
      if (ranIntegrityCheck) clearStamp();
      return { success: false, recreated: false, message: `Migration failed: ${migrationError.message}` };
    }
    // Everything succeeded — stamp is valid; leave it in place.
    return { success: true, recreated: false, message: 'Database is healthy' };
  }

  // The check did not pass — stamp (if any) is no longer valid.
  if (ranIntegrityCheck) clearStamp();

  // We could not look at the database, which says nothing about its contents.
  // Recreating it here would throw away a database that may be perfectly good,
  // so fail and leave the files alone.
  if (health.unavailable && !forceRecreate) {
    error(`Cannot open database: ${health.reason}`);
    if (health.driverError) {
      log('   The better-sqlite3 native module failed to load. Reinstall it on a supported platform: delete node_modules/better-sqlite3, then run npm install (npm install --production on a deployed server)');
    }
    log(`   ${DB_PATH} was left untouched`);
    return { success: false, recreated: false, message: `Cannot open database: ${health.reason}` };
  }

  const reason = forceRecreate ? 'Force recreate requested' : health.reason;
  warn(`Database needs recreation: ${reason}`);

  // Only backup if NOT corrupted (corrupted backups are useless)
  if (fs.existsSync(DB_PATH) && !health.corrupted) {
    log('📦 Backing up existing database...');
    if (backupDatabase()) {
      log('   Backup created at .data/today.db.backup');
    } else {
      warn('   Could not create backup');
    }
  } else if (health.corrupted) {
    log('⚠️  Skipping backup of corrupted database');
  }

  // Create fresh database
  log('🔨 Creating fresh database...');
  if (await createFreshDatabase()) {
    success('Database created successfully');
    log('ℹ️  Database is a local cache - data will be populated from sync');

    // Run cleanup after successful recreation
    runCleanup({ verbose });

    return { success: true, recreated: true, message: 'Database recreated' };
  } else {
    error('Failed to create database');
    return { success: false, recreated: false, message: 'Database creation failed' };
  }
}

/**
 * Get the current schema version
 * @returns {number} Schema version or 0 if not available
 */
export function getSchemaVersion() {
  const health = checkDatabaseHealth();
  return health.version || 0;
}

// ============================================================================
// Database Cleanup Functions
// ============================================================================

/**
 * Get all files in the data directory with their sizes
 */
function getDataFiles() {
  if (!fs.existsSync(DATA_DIR)) return [];

  const files = [];
  for (const name of fs.readdirSync(DATA_DIR)) {
    const filePath = path.join(DATA_DIR, name);
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        files.push({
          name,
          path: filePath,
          size: stat.size,
          sizeMB: stat.size / 1024 / 1024
        });
      }
    } catch {
      // Skip files we can't stat
    }
  }
  return files;
}

/**
 * Clean up old backup files, keeping only the most recent ones
 * @returns {Object} { deleted: number, freedMB: number }
 */
export function cleanOldBackups() {
  const allFiles = getDataFiles();
  const backupFiles = allFiles
    .filter(f => f.name.match(/\.db\.backup-/))
    .map(f => ({
      ...f,
      timestamp: f.name.match(/\.backup-(.+)$/)?.[1] || ''
    }))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp)); // Oldest first

  let currentSizeMB = allFiles.reduce((sum, f) => sum + f.sizeMB, 0);
  let freedMB = 0;
  let deleted = 0;

  // Delete by count (keep MAX_BACKUPS most recent)
  if (backupFiles.length > MAX_BACKUPS) {
    const toDelete = backupFiles.slice(0, backupFiles.length - MAX_BACKUPS);
    for (const file of toDelete) {
      try {
        fs.unlinkSync(file.path);
        currentSizeMB -= file.sizeMB;
        freedMB += file.sizeMB;
        deleted++;
      } catch {
        // Skip
      }
    }
  }

  // Delete by total size (if still over limit)
  if (currentSizeMB > MAX_DATA_SIZE_MB) {
    const remainingBackups = getDataFiles()
      .filter(f => f.name.match(/\.db\.backup-/))
      .sort((a, b) => (a.name.match(/\.backup-(.+)$/)?.[1] || '').localeCompare(
        b.name.match(/\.backup-(.+)$/)?.[1] || ''
      ));

    for (const file of remainingBackups) {
      if (currentSizeMB <= MAX_DATA_SIZE_MB) break;
      try {
        fs.unlinkSync(file.path);
        currentSizeMB -= file.sizeMB;
        freedMB += file.sizeMB;
        deleted++;
      } catch {
        // Skip
      }
    }
  }

  return { deleted, freedMB: Math.round(freedMB * 10) / 10 };
}

/**
 * VACUUM the database to reclaim space
 * @returns {Object} { success: boolean, freedMB: number }
 */
export function vacuumDatabase() {
  if (!fs.existsSync(DB_PATH)) {
    return { success: false, freedMB: 0 };
  }

  let db;
  try {
    const sizeBefore = fs.statSync(DB_PATH).size;
    db = new Database(DB_PATH);
    db.pragma('vacuum');
    db.close();
    const sizeAfter = fs.statSync(DB_PATH).size;
    const freedMB = (sizeBefore - sizeAfter) / 1024 / 1024;

    return {
      success: true,
      freedMB: Math.max(0, Math.round(freedMB * 10) / 10)
    };
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    return { success: false, freedMB: 0 };
  }
}

/**
 * Prune old sync_metadata entries
 * @returns {number} Number of entries deleted
 */
export function pruneSyncMetadata() {
  if (!fs.existsSync(DB_PATH)) return 0;

  let db;
  try {
    db = new Database(DB_PATH);

    // Check if table exists
    const tableExists = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='sync_metadata'"
    ).get();

    if (!tableExists) {
      db.close();
      return 0;
    }

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - SYNC_METADATA_RETENTION_DAYS);
    const cutoff = cutoffDate.toISOString();

    const result = db.prepare(
      "DELETE FROM sync_metadata WHERE last_synced_at < ?"
    ).run(cutoff);

    db.close();
    return result.changes;
  } catch {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
    return 0;
  }
}

/**
 * Run all cleanup tasks
 * @param {Object} options
 * @param {boolean} options.verbose - Print status messages
 * @returns {Object} Summary of cleanup actions
 */
export function runCleanup(options = {}) {
  const { verbose = false } = options;
  const log = (msg) => { if (verbose) console.log(msg); };

  const results = {
    backups: { deleted: 0, freedMB: 0 },
    vacuum: { success: false, freedMB: 0 },
    syncMetadata: { pruned: 0 }
  };

  // Clean old backups
  results.backups = cleanOldBackups();
  if (results.backups.deleted > 0) {
    log(`🗑️  Cleaned ${results.backups.deleted} old backup(s), freed ${results.backups.freedMB} MB`);
  }

  // Vacuum database
  results.vacuum = vacuumDatabase();
  if (results.vacuum.freedMB > 0) {
    log(`🧹 Vacuumed database, freed ${results.vacuum.freedMB} MB`);
  }

  // Prune old sync metadata
  results.syncMetadata.pruned = pruneSyncMetadata();
  if (results.syncMetadata.pruned > 0) {
    log(`📋 Pruned ${results.syncMetadata.pruned} old sync metadata entries`);
  }

  return results;
}

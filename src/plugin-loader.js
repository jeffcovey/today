// Plugin loader - discovers and manages plugins
import fs from 'fs';
import path from 'path';
import { execSync, spawnSync, execFile } from 'child_process';
import { promisify } from 'util';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import { parse as parseToml } from 'smol-toml';
import { getFullConfig, getVaultPath, getAbsoluteVaultPath, getConfigPath } from './config.js';
import { validateEntries, getTableName, schemas, getStaleMinutes } from './plugin-schemas.js';
import { getEncryptedEnvVarName } from './encrypted-settings.js';
import { reconcileFinanceSources } from './finance-reconcile.js';
import { runAutoTagger, createFileBasedUpdater } from './auto-tagger.js';
import { execGroup, installProcessGroupShutdownHandlers } from './process-group.js';
import { isKeptResilioConflict } from './sync-conflicts.js';

// Plugin commands can spawn long-running subprocess trees (including AI calls),
// so keep them bounded below the scheduler's 10-minute timeout so stuck runs
// still report an actionable plugin error while the parent is alive. See #383.
const PLUGIN_COMMAND_TIMEOUT_MS = 8 * 60 * 1000;
const PROCESS_GROUP_SHUTDOWN_KILL_GRACE_MS = 2 * 1000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// Plugin types whose rows are keyed by `${sourceId}:${file}:${line}` and
// reconciled per file against the vault.
const FILE_BASED_TYPES = new Set(['tasks', 'time-logs']);
const execFileAsync = promisify(execFile);
const ENV_PATH = path.join(PROJECT_ROOT, '.env');
const PLUGINS_DIR = path.join(PROJECT_ROOT, 'plugins');
// The .env modification time that the decrypted values in process.env came
// from. A parent that started this process as a worker passes its own (see
// envFreshnessForChild): the values are the parent's, and .env may have
// changed since the parent read it.
const INHERITED_ENV_MTIME_MS = inheritedEnvMtimeMs();
const PROCESS_ENV_MTIME_MS = INHERITED_ENV_MTIME_MS === undefined ? getEnvFileMtimeMs() : INHERITED_ENV_MTIME_MS;
const refreshedEnvVarMtimes = inheritedRefreshedEnvVarMtimes();
delete process.env.TODAY_PROCESS_ENV_MTIME_MS;
delete process.env.TODAY_REFRESHED_ENV_MTIMES;

// ============================================================================
// Encrypted settings helpers
// ============================================================================

function getEnvFileMtimeMs() {
  try {
    return fs.statSync(ENV_PATH).mtimeMs;
  } catch {
    return null;
  }
}

// undefined when nothing was passed; null when the parent had no .env.
function inheritedEnvMtimeMs() {
  const raw = process.env.TODAY_PROCESS_ENV_MTIME_MS;
  if (raw === 'none') return null;
  const value = Number(raw);
  return raw && Number.isFinite(value) ? value : undefined;
}

function inheritedRefreshedEnvVarMtimes() {
  try {
    const parsed = JSON.parse(process.env.TODAY_REFRESHED_ENV_MTIMES || '{}');
    return new Map(Object.entries(parsed).filter(([, mtime]) => Number.isFinite(mtime)));
  } catch {
    return new Map();
  }
}

/**
 * Environment entries for a child process that runs plugin syncs with this
 * process's environment (read-sync-worker.js). They tell the child which .env
 * the decrypted values it inherits came from, so getDecryptedEnvVar there
 * reloads them after .env changes, as it would here, instead of taking them as
 * current because the file is no newer than the child.
 */
export function envFreshnessForChild() {
  return {
    TODAY_PROCESS_ENV_MTIME_MS: PROCESS_ENV_MTIME_MS === null ? 'none' : String(PROCESS_ENV_MTIME_MS),
    TODAY_REFRESHED_ENV_MTIMES: JSON.stringify(Object.fromEntries(refreshedEnvVarMtimes)),
  };
}

/**
 * Get a decrypted environment variable value.
 *
 * Both the scheduler and bin/today run under `dotenvx run`, which decrypts
 * every TODAY_* value into process.env at startup — so the common case needs
 * no work at all. Shelling out costs ~2.46s per key, and with 11 enabled
 * sources carrying an encrypted setting that was ~27s of CPU on every sync,
 * re-deriving strings the process already held.
 *
 * The subprocess stays as a fallback for plugin scripts invoked outside
 * `dotenvx run`, where process.env is not populated, and for long-lived
 * processes after `.env` has changed since startup.
 *
 * Once `.env` changes, the next lookup refreshes that key from dotenvx and
 * updates process.env so later lookups are fast again.
 */
function getDecryptedEnvVar(key) {
  const envMtimeMs = getEnvFileMtimeMs();
  const refreshedAtMtimeMs = refreshedEnvVarMtimes.get(key);
  const fromEnv = process.env[key];
  if (fromEnv && (envMtimeMs === PROCESS_ENV_MTIME_MS || refreshedAtMtimeMs === envMtimeMs)) {
    return fromEnv;
  }

  try {
    const result = execSync(`npx dotenvx get ${key} 2>/dev/null`, {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const value = result.trim() || null;
    if (value) {
      process.env[key] = value;
      refreshedEnvVarMtimes.set(key, envMtimeMs);
    } else {
      delete process.env[key];
      refreshedEnvVarMtimes.delete(key);
    }
    return value;
  } catch {
    return null;
  }
}

/**
 * Inject decrypted values for encrypted settings into source config
 */
export function injectDecryptedSettings(plugin, sourceName, sourceConfig) {
  const settings = plugin.settings || {};
  const injected = { ...sourceConfig };

  for (const [key, def] of Object.entries(settings)) {
    if (def.encrypted) {
      const envVarName = getEncryptedEnvVarName(plugin.name, sourceName, key);
      const value = getDecryptedEnvVar(envVarName);
      if (value) {
        injected[key] = value;
      }
    }
  }

  return injected;
}

// Cache of loaded plugins
const pluginCache = new Map();

/**
 * Discover all available plugins in the plugins directory
 * Reads plugin.toml from each subdirectory
 * @returns {Promise<Map<string, object>>} Map of plugin name to plugin metadata
 */
export async function discoverPlugins() {
  return discoverPluginsSync();
}

/**
 * discoverPlugins without the promise: the manifests are read once per
 * process and cached, so later calls cost nothing. For callers that must stay
 * synchronous (readSyncNeeded runs on every MCP read).
 */
function discoverPluginsSync() {
  if (pluginCache.size > 0) {
    return pluginCache;
  }

  if (!fs.existsSync(PLUGINS_DIR)) {
    return pluginCache;
  }

  const pluginDirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);

  for (const dir of pluginDirs) {
    const pluginPath = path.join(PLUGINS_DIR, dir);
    const tomlPath = path.join(pluginPath, 'plugin.toml');

    if (!fs.existsSync(tomlPath)) {
      continue;
    }

    try {
      const tomlContent = fs.readFileSync(tomlPath, 'utf8');
      const plugin = parseToml(tomlContent);
      plugin._path = pluginPath;

      if (plugin.name) {
        pluginCache.set(plugin.name, plugin);
      }
    } catch (error) {
      console.error(`Failed to load plugin ${dir}:`, error.message);
    }
  }

  return pluginCache;
}

/**
 * Get configured sources for a plugin from config.toml
 * Returns array of { sourceName, config } for enabled sources
 * @param {string} pluginName
 * @returns {Array<{sourceName: string, config: object}>}
 */
export function getPluginSources(pluginName) {
  const config = getFullConfig();
  const pluginConfig = config.plugins?.[pluginName];

  if (!pluginConfig) {
    return [];
  }

  const sources = [];

  for (const [sourceName, sourceConfig] of Object.entries(pluginConfig)) {
    // Only include if explicitly enabled
    if (sourceConfig.enabled !== true) {
      continue;
    }

    sources.push({
      sourceName,
      config: sourceConfig
    });
  }

  return sources;
}

/**
 * Get a specific plugin by name
 * @param {string} name
 * @returns {Promise<object|null>}
 */
export async function getPlugin(name) {
  const plugins = await discoverPlugins();
  return plugins.get(name) || null;
}

export function applyPluginSettingsDefaults(plugin, sourceConfig = {}) {
  const settingsDefaults = {};
  if (plugin?.settings) {
    for (const [key, def] of Object.entries(plugin.settings)) {
      if (def.default !== undefined) {
        settingsDefaults[key] = def.default;
      }
    }
  }
  return { ...settingsDefaults, ...sourceConfig };
}

/**
 * Determine if we should offer to update a file based on content similarity
 * @param {string} srcContent - New skeleton/template content
 * @param {string} destContent - Existing user content
 * @param {string} filePath - File path for context
 * @returns {boolean} - Whether to offer the update
 */
function shouldOfferUpdate(srcContent, destContent, filePath) {
  // Always offer updates for certain file types that are meant to be synced
  if (filePath.endsWith('.css') || filePath.endsWith('.js') || filePath.match(/\.(json|toml|yaml)$/)) {
    return true;
  }

  // For markdown files, use smart similarity detection
  if (filePath.endsWith('.md')) {
    const srcLines = srcContent.split('\n').map(line => line.trim()).filter(line => line);
    const destLines = destContent.split('\n').map(line => line.trim()).filter(line => line);

    // If file size has changed dramatically, likely diverged
    const sizeRatio = Math.min(srcLines.length, destLines.length) / Math.max(srcLines.length, destLines.length);
    if (sizeRatio < 0.3) {
      return false; // Files are very different sizes
    }

    // Check for template vs data file patterns
    const srcIsTemplate = isTemplateContent(srcContent);
    const destIsData = isDataContent(destContent);

    // Don't offer to replace data files with templates
    if (srcIsTemplate && destIsData) {
      return false;
    }

    // Calculate line similarity
    const commonLines = srcLines.filter(srcLine =>
      destLines.some(destLine =>
        // Exact match or very similar (allowing for minor edits)
        destLine === srcLine ||
        (srcLine.length > 10 && destLine.length > 10 &&
         levenshteinDistance(srcLine.toLowerCase(), destLine.toLowerCase()) / Math.max(srcLine.length, destLine.length) < 0.3)
      )
    );

    const similarity = commonLines.length / Math.max(srcLines.length, destLines.length);

    // Only offer update if files are still reasonably similar (>50% common lines)
    return similarity > 0.5;
  }

  // For other file types, default to offering updates
  return true;
}

/**
 * Check if content looks like template/documentation
 */
function isTemplateContent(content) {
  const templateMarkers = [
    /^#.*Quick.*Add/i,
    /^#.*Reference/i,
    /^#.*Syntax/i,
    /^#.*Example/i,
    /Example task/i,
    /This is your/i,
    /Add tasks here/i,
    /^>\s*\[!note\]/i
  ];

  return templateMarkers.some(pattern => pattern.test(content));
}

/**
 * Check if content looks like user data
 */
function isDataContent(content) {
  const dataMarkers = [
    // High density of task items
    (content.match(/^- \[[ x]\]/gm) || []).length > 20,
    // Personal/specific task content
    /\b(buy|get|call|email|check|fix|add|download|reply|ask)\b.*\b(my|the|from|to|with)\b/i.test(content),
    // Dates in task content (suggests real tasks vs examples)
    (content.match(/\b\d{4}-\d{2}-\d{2}\b/g) || []).length > 5,
    // Topic/stage tags (suggests active usage)
    (content.match(/#topic\/|#stage\//g) || []).length > 10
  ];

  return dataMarkers.some(condition => condition);
}

/**
 * Simple Levenshtein distance for similarity comparison
 */
function levenshteinDistance(str1, str2) {
  const matrix = [];

  for (let i = 0; i <= str2.length; i++) {
    matrix[i] = [i];
  }

  for (let j = 0; j <= str1.length; j++) {
    matrix[0][j] = j;
  }

  for (let i = 1; i <= str2.length; i++) {
    for (let j = 1; j <= str1.length; j++) {
      if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }

  return matrix[str2.length][str1.length];
}

/**
 * Derive plugin access level from its commands
 * @param {object} plugin - Plugin object with commands
 * @returns {'read-only'|'read-write'|'none'}
 */
export function getPluginAccess(plugin) {
  const hasRead = !!plugin.commands?.read;
  const hasWrite = !!plugin.commands?.write;

  if (hasRead && hasWrite) return 'read-write';
  if (hasRead) return 'read-only';
  if (hasWrite) return 'write-only';
  return 'none';
}

/**
 * Get all enabled plugins with their sources
 * @returns {Promise<Array<{plugin: object, sources: Array}>>}
 */
export async function getEnabledPlugins() {
  const plugins = await discoverPlugins();
  const enabled = [];

  for (const [name, plugin] of plugins) {
    const sources = getPluginSources(name);

    if (sources.length > 0) {
      enabled.push({ plugin, sources });
    }
  }

  return enabled;
}

/**
 * Check if a plugin is configured (has at least one enabled source)
 * @param {string} pluginName
 * @returns {boolean}
 */
export function isPluginConfigured(pluginName) {
  return getPluginSources(pluginName).length > 0;
}

/**
 * Run a plugin command (e.g., read, write) and return parsed JSON output
 * @param {object} plugin - Plugin metadata from plugin.toml
 * @param {string} command - Command name (e.g., 'read', 'write')
 * @param {object} sourceConfig - Source configuration from config.toml
 * @param {object} extraEnv - Additional environment variables
 * @param {string} [sourceName] - Source name for decrypting encrypted settings
 * @returns {{success: boolean, data?: any, error?: string}}
 */
async function runPluginCommand(plugin, command, sourceConfig, extraEnv = {}, sourceName = null) {
  installProcessGroupShutdownHandlers({
    killGraceMs: PROCESS_GROUP_SHUTDOWN_KILL_GRACE_MS,
    escalateToSigkill: true
  });

  const commandPath = plugin.commands?.[command];
  if (!commandPath) {
    return { success: false, error: `Plugin ${plugin.name} has no '${command}' command` };
  }

  const fullPath = path.join(plugin._path, commandPath);
  if (!fs.existsSync(fullPath)) {
    return { success: false, error: `Command not found: ${fullPath}` };
  }

  const mergedConfig = applyPluginSettingsDefaults(plugin, sourceConfig);

  // Inject decrypted values for encrypted settings
  const configWithSecrets = sourceName
    ? injectDecryptedSettings(plugin, sourceName, mergedConfig)
    : mergedConfig;

  const vaultPath = getVaultPath();
  const execOpts = {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      PROJECT_ROOT,
      VAULT_PATH: vaultPath,
      CONFIG_PATH: getConfigPath(),
      PLUGIN_CONFIG: JSON.stringify(configWithSecrets),
      ...extraEnv
    },
    maxBuffer: 50 * 1024 * 1024, // 50MB for large syncs
    timeoutMs: PLUGIN_COMMAND_TIMEOUT_MS
  };

  let stdout;
  try {
    // execGroup, not exec: plugin reads spawn their own children (markdown-plans
    // shells out to the claude CLI), and those have to die with the read.
    const result = await execGroup(fullPath, execOpts);
    stdout = result.stdout;
  } catch (error) {
    // A timeout is the one failure an operator most needs named, and a wedged
    // plugin's stderr is full of progress noise that would otherwise win the
    // "last error line" heuristic below. Report it directly.
    if (error.timedOut) {
      return {
        success: false,
        error: `Plugin ${command} timed out after ${Math.round(PLUGIN_COMMAND_TIMEOUT_MS / 60000)} minutes`
      };
    }

    // exec error - command exited with non-zero status
    // First, try to parse stdout for structured JSON error from plugin
    if (error.stdout) {
      try {
        const data = JSON.parse(error.stdout);
        if (data.error) {
          return { success: false, error: data.error, data };
        }
      } catch {
        // stdout isn't valid JSON, fall through to stderr scanning
      }
    }
    // Extract just the error message, not all progress output from stderr
    const stderr = error.stderr || '';
    // Look for actual error lines (starting with "Error:" or containing "error")
    const errorLines = stderr.split('\n').filter(line =>
      line.toLowerCase().includes('error') ||
      line.startsWith('Error:') ||
      line.includes('failed') ||
      line.includes('ECONNREFUSED') ||
      line.includes('ETIMEDOUT')
    );
    const message = errorLines.length > 0
      ? errorLines[errorLines.length - 1].trim()  // Use last error line
      : `Command exited with status ${error.code}`;
    return { success: false, error: message };
  }

  try {
    const data = JSON.parse(stdout);
    return { success: true, data };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Run a plugin command interactively (with inherited stdio).
 * Used for commands like `login` that need to prompt the user.
 * @param {object} plugin - Plugin metadata from plugin.toml
 * @param {string} command - Command name (e.g., 'login')
 * @param {object} sourceConfig - Source configuration from config.toml
 * @param {object} extraEnv - Additional environment variables
 * @param {string} [sourceName] - Source name for decrypting encrypted settings
 * @returns {{success: boolean, error?: string}}
 */
export function runInteractivePluginCommand(plugin, command, sourceConfig, extraEnv = {}, sourceName = null) {
  const commandPath = plugin.commands?.[command];
  if (!commandPath) {
    return { success: false, error: `Plugin ${plugin.name} has no '${command}' command` };
  }

  const fullPath = path.join(plugin._path, commandPath);
  if (!fs.existsSync(fullPath)) {
    return { success: false, error: `Command not found: ${fullPath}` };
  }

  const mergedConfig = applyPluginSettingsDefaults(plugin, sourceConfig);

  // Inject decrypted values for encrypted settings
  const configWithSecrets = sourceName
    ? injectDecryptedSettings(plugin, sourceName, mergedConfig)
    : mergedConfig;

  try {
    const vaultPath = getVaultPath();
    const result = spawnSync(fullPath, [], {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        PROJECT_ROOT,
        VAULT_PATH: vaultPath,
        CONFIG_PATH: getConfigPath(),
        PLUGIN_CONFIG: JSON.stringify(configWithSecrets),
        ...extraEnv
      }
    });

    if (result.status !== 0) {
      return { success: false, error: `Command exited with status ${result.status}` };
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Get last sync metadata for a source
 */
export function getSyncMetadata(db, sourceId) {
  try {
    return db.prepare('SELECT * FROM sync_metadata WHERE source = ?').get(sourceId);
  } catch {
    // Table might not exist yet
    return null;
  }
}

/**
 * Get the most recent sync time for a plugin type
 * @param {object} db - Database instance
 * @param {string} pluginType - Plugin type (e.g., 'events', 'time-logs')
 * @returns {Date|null} - Most recent sync time, or null if never synced
 */
export function getLatestSyncTimeForType(db, pluginType) {
  try {
    // Get the table name for this plugin type
    const tableName = getTableName(pluginType);
    if (!tableName) return null;

    // Get the latest sync time for sources that have entries in the target table
    const latestResult = db.prepare(`
      SELECT sm.last_synced_at
      FROM sync_metadata sm
      WHERE EXISTS (SELECT 1 FROM ${tableName} e WHERE e.source = sm.source)
      ORDER BY sm.last_synced_at DESC
      LIMIT 1
    `).get();

    return latestResult ? new Date(latestResult.last_synced_at + 'Z') : null;
  } catch {
    return null;
  }
}

/**
 * The enabled sources of a plugin type that have a read command, each with
 * its sync_metadata key. Synchronous and cheap: plugin manifests are cached
 * after the first load and config.toml is re-read only when it changes.
 * @returns {Array<{plugin: object, sourceName: string, config: object, sourceId: string}>}
 */
export function getReadSourcesForType(pluginType) {
  const sources = [];
  for (const [name, plugin] of discoverPluginsSync()) {
    if (plugin.type !== pluginType || !plugin.commands?.read) continue;
    for (const { sourceName, config } of getPluginSources(name)) {
      sources.push({ plugin, sourceName, config, sourceId: `${plugin.name}/${sourceName}` });
    }
  }
  return sources;
}

/**
 * Each source's last sync time, from its own sync_metadata row: the later of
 * last_synced_at and a no-change read's checked_at (see recordNoChangeSync).
 * Null when it has neither, e.g. no row, or a lock taken by a sync that never
 * finished.
 * @returns {Map<string, Date|null>}
 */
function getSyncTimesForSources(db, sourceIds) {
  const times = new Map(sourceIds.map(id => [id, null]));
  if (sourceIds.length === 0) return times;
  try {
    const rows = db.prepare(`
      SELECT source, last_synced_at, extra_data FROM sync_metadata
      WHERE source IN (${sourceIds.map(() => '?').join(', ')})
    `).all(...sourceIds);
    for (const row of rows) {
      const stamps = [row.last_synced_at, parseExtraData(row.extra_data)?.checked_at]
        .filter(t => typeof t === 'string' && t)
        .map(t => new Date(t + 'Z'))
        .filter(d => !Number.isNaN(d.getTime()));
      if (stamps.length > 0) times.set(row.source, new Date(Math.max(...stamps)));
    }
  } catch {
    // Table might not exist yet: every source counts as never synced
  }
  return times;
}

/**
 * The enabled sources of a type that are due a read sync: never synced, or
 * synced longer ago than staleMinutes (0 means always due). Each source is
 * judged by its own sync time, so one fresh source doesn't hide a stale one.
 * @returns {Array<{plugin, sourceName, config, sourceId, lastSync: Date|null}>}
 */
export function getStaleSourcesForType(db, pluginType, options = {}) {
  const { staleMinutes = getStaleMinutes(pluginType), sources = getReadSourcesForType(pluginType) } = options;
  const times = getSyncTimesForSources(db, sources.map(s => s.sourceId));
  const now = Date.now();
  return sources
    .map(source => ({ ...source, lastSync: times.get(source.sourceId) }))
    .filter(({ lastSync }) => staleMinutes <= 0 || !lastSync || (now - lastSync.getTime()) / 60000 >= staleMinutes);
}

/**
 * The oldest sync time among a type's enabled sources, or null when any of
 * them has never synced (or the type has none).
 */
export function getOldestSyncTimeForType(db, pluginType) {
  const sources = getReadSourcesForType(pluginType);
  if (sources.length === 0) return null;
  let oldest = null;
  for (const time of getSyncTimesForSources(db, sources.map(s => s.sourceId)).values()) {
    if (!time) return null;
    if (!oldest || time < oldest) oldest = time;
  }
  return oldest;
}

/**
 * Whether ensureSyncForType would sync this type now: true when any enabled
 * source of the type is stale, false when all are fresh or CONTEXT_ONLY is
 * set. A cheap check (one sync_metadata query, plugin manifests cached), for
 * callers that want to skip starting a sync at all (see syncForRead in
 * mcp-reads.js).
 */
export function readSyncNeeded(db, pluginType, options = {}) {
  const { staleMinutes = getStaleMinutes(pluginType) } = options;

  // Skip sync when CONTEXT_ONLY is set (during context gathering for AI prompts)
  if (process.env.CONTEXT_ONLY === 'true') {
    return false;
  }

  return getStaleSourcesForType(db, pluginType, { staleMinutes }).length > 0;
}

/**
 * Ensure data for a plugin type is synced before read operations.
 * Silently syncs each enabled source that is stale or has never been synced;
 * fresh sources are left alone.
 * @param {object} db - Database instance
 * @param {string} pluginType - Plugin type (e.g., 'events', 'time-logs', 'issues')
 * @param {object} options - Options
 * @param {number} options.staleMinutes - Minutes before a source's data is considered stale (uses schema default if not specified)
 * @param {boolean} options.force - Sync every source, fresh or not (default: false)
 * @param {boolean} options.skipWriteHooks - A read-only sync: no write hooks,
 *   and the readers run with READ_ONLY=true so they write nothing either
 *   (default: false). The MCP server's pre-read syncs use it.
 * @returns {boolean} - True if any source was synced, false if all were fresh
 */
export async function ensureSyncForType(db, pluginType, options = {}) {
  const { staleMinutes = getStaleMinutes(pluginType), force = false, skipAutoTag = true, skipWriteHooks = false } = options;

  // Skip sync when CONTEXT_ONLY is set (during context gathering for AI prompts)
  if (!force && process.env.CONTEXT_ONLY === 'true') {
    return false;
  }

  try {
    const targets = force
      ? getReadSourcesForType(pluginType)
      : getStaleSourcesForType(db, pluginType, { staleMinutes });
    if (targets.length === 0) return false;

    const vaultPath = getAbsoluteVaultPath();
    const context = { db, vaultPath };
    for (const { plugin, sourceName, config } of targets) {
      // Callers waiting on a read (CLI commands and MCP reads) use this to
      // freshen data first. Auto-tagging is a blocking AI call of several
      // seconds; the scheduler's full syncs do it instead unless overridden.
      await syncPluginSource(plugin, sourceName, config, context, { skipAutoTag, skipWriteHooks, _caller: 'ensure-sync' });
    }
    return true;
  } catch {
    // Silently ignore sync errors for read operations
    return false;
  }
}

/**
 * Format a "time ago" string
 * @param {Date} date
 * @returns {string}
 */
function formatTimeAgo(date) {
  if (!date) return 'never';
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/**
 * Get sync status message for a plugin type
 * @param {object} db - Database instance
 * @param {string} pluginType - Plugin type (e.g., 'events', 'time-logs', 'issues')
 * @returns {string} Formatted status message
 */
export function getSyncStatusMessage(db, pluginType) {
  // The oldest source, since each source syncs on its own clock.
  const lastSync = getOldestSyncTimeForType(db, pluginType);
  const staleMinutes = getStaleMinutes(pluginType);

  // For types that sync on every read, just show that info
  if (staleMinutes === 0) {
    return `Syncs on every read.\nRun 'bin/plugins sync' to force a full refresh.`;
  }

  const timeAgo = formatTimeAgo(lastSync);
  return `Last synced: ${timeAgo} (auto-syncs after ${staleMinutes}m).\nRun 'bin/plugins sync' to refresh.`;
}

/**
 * Update sync metadata after a successful sync.
 * Uses upsert to preserve lock columns (INSERT OR REPLACE would delete and re-insert, nulling them).
 */
/**
 * @param {string} [syncStartedAt] - when this sync began, as datetime('now')
 *   formats it. The watermark must be the START of the sync, not its end: a
 *   file written while the sync was running would otherwise look older than
 *   the watermark and never be re-read, leaving the cache stale for good (#508).
 */
function updateSyncMetadata(db, sourceId, filesProcessed, entriesCount, extraData = null, syncStartedAt = null, { keepWatermark = false } = {}) {
  if (keepWatermark) {
    // A re-read of some files only: the source's sync time, file list and
    // plugin state still describe its last full sync.
    db.prepare(`INSERT OR IGNORE INTO sync_metadata (source) VALUES (?)`).run(sourceId);
    db.prepare(`UPDATE sync_metadata SET entries_count = ? WHERE source = ?`).run(entriesCount, sourceId);
    return;
  }
  const stamp = syncStartedAt || db.prepare(`SELECT datetime('now') AS t`).get().t;
  db.prepare(`
    INSERT INTO sync_metadata (source, last_synced_at, last_sync_files, entries_count, extra_data)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      last_synced_at = excluded.last_synced_at,
      last_sync_files = excluded.last_sync_files,
      entries_count = excluded.entries_count,
      extra_data = excluded.extra_data
  `).run(sourceId, stamp, JSON.stringify(filesProcessed), entriesCount, extraData ? JSON.stringify(extraData) : null);
}

/**
 * A stamp as datetime('now') writes it, in ISO format with its zone. Without
 * the Z, new Date() takes it as local time: west of UTC that is hours ahead,
 * and a reader skipped whatever changed in those hours.
 */
function utcStampToISO(stamp) {
  return `${stamp.replace(' ', 'T').replace(/Z$/, '')}Z`;
}

/**
 * Record a successful read that found nothing new, as checked_at in
 * extra_data, so readSyncNeeded takes the source as fresh. last_synced_at is
 * the reader's cursor (LAST_SYNC_TIME) and stays put: a reader also answers
 * "no changes" when it couldn't look (its directory is missing, #508), and
 * moving the cursor then would skip files restored with older mtimes. The
 * file list, row count and plugin state stay as the last full sync left
 * them, except explicitly returned folder cursors and the owed-hook markers
 * (write_hooks_pending, auto_tag_pending), which are set or cleared as owed
 * says. A filtered re-read (keepWatermark) records nothing.
 */
function recordNoChangeSync(db, sourceId, syncStartedAt, { keepWatermark = false, owed = {}, folderState } = {}) {
  if (keepWatermark) return;
  const stamp = syncStartedAt || db.prepare(`SELECT datetime('now') AS t`).get().t;
  const { write_hooks_pending: _hooks, auto_tag_pending: _tag, ...previous } = parseExtraData(getSyncMetadata(db, sourceId)?.extra_data) || {};
  const next = withOwedHooks({
    ...previous,
    ...(folderState ? { folder_state: folderState } : {}),
    checked_at: stamp
  }, owed);
  db.prepare(`INSERT OR IGNORE INTO sync_metadata (source) VALUES (?)`).run(sourceId);
  db.prepare(`UPDATE sync_metadata SET extra_data = ? WHERE source = ?`)
    .run(JSON.stringify(next), sourceId);
}

const SYNC_LOCK_STALE_MINUTES = 5;
// Refresh interval must comfortably fit within SYNC_LOCK_STALE_MINUTES so a
// missed cycle doesn't cause the lock to be reclaimed by another caller.
const SYNC_LOCK_HEARTBEAT_MS = 60 * 1000;

/**
 * Try to acquire a sync lock for a source. Uses atomic UPDATE ... WHERE as a cross-process CAS.
 * Returns true if lock was acquired, false if another process holds it.
 */
export function tryAcquireSyncLock(db, sourceId, lockedBy) {
  // Ensure the row exists
  db.prepare(`INSERT OR IGNORE INTO sync_metadata (source) VALUES (?)`).run(sourceId);

  // Atomic CAS: acquire if unlocked OR if lock is stale (zombie detection)
  const result = db.prepare(`
    UPDATE sync_metadata
    SET sync_locked_at = datetime('now'), sync_locked_by = ?
    WHERE source = ?
      AND (sync_locked_at IS NULL OR sync_locked_at < datetime('now', ?))
  `).run(lockedBy, sourceId, `-${SYNC_LOCK_STALE_MINUTES} minutes`);

  return result.changes === 1;
}

/**
 * Release a sync lock. Only releases if lockedBy matches to prevent releasing another process's lock.
 */
export function releaseSyncLock(db, sourceId, lockedBy) {
  db.prepare(`
    UPDATE sync_metadata
    SET sync_locked_at = NULL, sync_locked_by = NULL
    WHERE source = ? AND sync_locked_by = ?
  `).run(sourceId, lockedBy);
}

/**
 * Refresh a held lock's timestamp. Only updates if lockedBy still matches.
 * Used to keep legitimately long-running syncs from being treated as stale.
 */
export function refreshSyncLock(db, sourceId, lockedBy) {
  db.prepare(`
    UPDATE sync_metadata
    SET sync_locked_at = datetime('now')
    WHERE source = ? AND sync_locked_by = ?
  `).run(sourceId, lockedBy);
}

/**
 * Start a heartbeat that refreshes the sync lock periodically. Returns a
 * handle whose .stop() must be called in a finally block. Errors inside the
 * interval are swallowed so a transient DB issue doesn't surface as an
 * unhandled exception — the stale-lock recovery in tryAcquireSyncLock acts
 * as the safety net.
 */
export function startSyncLockHeartbeat(db, sourceId, lockedBy) {
  const handle = setInterval(() => {
    try {
      refreshSyncLock(db, sourceId, lockedBy);
    } catch {
      // Best-effort; stale-lock recovery will reclaim if heartbeats stop.
    }
  }, SYNC_LOCK_HEARTBEAT_MS);
  // Don't keep the event loop alive just for the heartbeat.
  if (typeof handle.unref === 'function') handle.unref();
  return { stop: () => clearInterval(handle) };
}

/**
 * Run sync for a specific plugin and source
 * @param {object} plugin
 * @param {string} sourceName
 * @param {object} sourceConfig
 * @param {object} context - { db, vaultPath }
 * @returns {Promise<{success: boolean, count: number, message: string}>}
 */
export async function syncPluginSource(plugin, sourceName, sourceConfig, context, options = {}) {
  const { db } = context;
  const { fileFilter, _caller } = options;
  // Source identifier for the `source` column (e.g., "markdown-time-tracking/default")
  const sourceId = `${plugin.name}/${sourceName}`;

  // Per-source locking: skip if another process is already syncing this source
  const lockedBy = `${_caller || 'unknown'}:${process.pid}`;
  if (!tryAcquireSyncLock(db, sourceId, lockedBy)) {
    return {
      success: true,
      count: 0,
      message: `Skipped ${sourceId}: sync already in progress`
    };
  }

  const heartbeat = startSyncLockHeartbeat(db, sourceId, lockedBy);
  try {
    return await _syncPluginSourceInner(plugin, sourceName, sourceConfig, context, options, sourceId);
  } finally {
    heartbeat.stop();
    releaseSyncLock(db, sourceId, lockedBy);
  }
}

async function _syncPluginSourceInner(plugin, sourceName, sourceConfig, context, options, sourceId) {
  const { db } = context;
  // Taken before the plugin reads anything — see updateSyncMetadata.
  const syncStartedAt = db.prepare(`SELECT datetime('now') AS t`).get().t;
  // skipWriteHooks: only read, without the auto-tag, auto-archive, auto-date,
  // stage and priority hooks (runSyncWriteHooks; they act on the whole
  // source, not just fileFilter). They stay owed to the next writable sync
  // (write_hooks_pending below). The reader is told too, with READ_ONLY=true,
  // so a reader that writes as it reads (resetting routines, creating today's
  // diary file) reports the files as they stand instead.
  const { fileFilter, skipAutoTag = false, skipWriteHooks = false } = options;
  // keepSyncWatermark: a filtered re-read leaves last_synced_at alone, so
  // readSyncNeeded doesn't take the whole source as fresh.
  const keepWatermark = Boolean(fileFilter && options.keepSyncWatermark);

  // Get last sync time to enable incremental sync
  const syncMeta = getSyncMetadata(db, sourceId);
  const lastSyncTime = syncMeta?.last_synced_at || null;

  // File-based sources: a config change (e.g. a new exclude_paths) changes
  // which files should have rows at all, and an incremental read only looks at
  // files whose content changed. Force a full read so stale rows reconcile
  // (#621). A filtered sync keeps the previous fingerprint, since it does not
  // rescan the source.
  const isFileBased = FILE_BASED_TYPES.has(plugin.type);
  const previousExtraData = parseExtraData(syncMeta?.extra_data) || {};
  const previousFingerprint = isFileBased ? previousExtraData.config_fingerprint : undefined;
  const configFingerprint = isFileBased ? fingerprintConfig(sourceConfig) : undefined;
  const configChanged = isFileBased && !fileFilter && previousFingerprint !== configFingerprint;

  // Build environment variables for read command
  const envVars = {
    LAST_SYNC_TIME: configChanged || !lastSyncTime ? '' : utcStampToISO(lastSyncTime),
    SOURCE_ID: sourceId
  };

  // If file filter specified, pass it to read command for targeted sync
  if (fileFilter) {
    envVars.FILE_FILTER = fileFilter;
  }

  if (skipWriteHooks) {
    envVars.READ_ONLY = 'true';
  }

  // Run the read command with last sync time and source ID
  const result = await runPluginCommand(plugin, 'read', sourceConfig, envVars, sourceName);

  if (!result.success) {
    return {
      success: false,
      count: 0,
      message: `Error syncing ${sourceId}: ${result.error}`
    };
  }

  // Utility plugins don't store data - just run and report results
  if (plugin.type === 'utility') {
    const data = result.data || {};
    return {
      success: true,
      count: data.cleaned || 0,
      message: data.message || `Utility plugin completed (${data.cleaned || 0} items processed)`
    };
  }

  // Context plugins provide ephemeral data - no database storage
  if (plugin.type === 'context') {
    const data = result.data || {};
    const count = data.count || (Array.isArray(data.files) ? data.files.length : 0);
    return {
      success: true,
      count,
      message: data.message || `${count} item(s) available`
    };
  }

  // Plugin can return either:
  // - Array of entries (legacy full sync)
  // - Object with { entries: [], files_processed: [], incremental: true, metadata: {} }
  let entries;
  let filesProcessed = null;
  let isIncremental = false;
  let pluginMetadata = null;

  if (Array.isArray(result.data)) {
    entries = result.data;
  } else if (result.data && Array.isArray(result.data.entries)) {
    entries = result.data.entries;
    filesProcessed = result.data.files_processed || null;
    isIncremental = result.data.incremental === true || result.data.metadata?.incremental === true;
    pluginMetadata = result.data.metadata || null;
    // Surface plugin-reported errors even when the process exited successfully
    if (result.data.error) {
      return {
        success: false,
        count: entries.length,
        message: `Error syncing ${sourceId}: ${result.data.error}`
      };
    }
  } else {
    return {
      success: false,
      count: 0,
      message: `Plugin ${plugin.name} sync did not return valid data`
    };
  }

  // Get the standardized table name for this plugin type
  const tableName = getTableNameForType(plugin.type);
  if (!tableName) {
    return {
      success: false,
      count: 0,
      message: `Unknown plugin type: ${plugin.type}`
    };
  }

  // Validate before making any loader-managed changes to the cached rows.
  const validation = validateEntries(plugin.type, entries, {
    pluginName: sourceId,
    logger: console
  });

  if (!validation.valid) {
    return {
      success: false,
      count: 0,
      message: `Plugin ${sourceId} returned invalid data (${validation.errors.length} errors)`
    };
  }

  // Reconcile rows of files that should no longer have any (#621): files
  // deleted or moved away, and — when the plugin says its scan was complete —
  // files it no longer reads at all (excluded, emptied of tasks). A filtered
  // sync never sees a deleted file in files_processed (the plugin skips paths
  // that no longer exist), and neither does an incremental one.
  //
  // "Not processed" is NOT sufficient on its own for a partial scan: a reader
  // may skip a file it could not read coherently because a writer was mid-
  // update (#508). Treating that as a deletion purged every row of a file that
  // was sitting intact on disk — stopping a timer writes the month file and
  // immediately triggers a filtered sync. Unless the scan was complete, the
  // file must actually be gone.
  let reconciledDeletions = 0;
  const reconcileFiles = () => {
    if (isFileBased && Array.isArray(filesProcessed)) {
      reconciledDeletions = reconcileFileRows(db, tableName, sourceId, filesProcessed, {
        complete: result.data.files_complete === true,
        requested: fileFilter ? fileFilter.split(',').map(f => f.trim()).filter(Boolean) : []
      });
      // An incremental read with no entries returns early below without
      // reaching insertEntries, which is what normally clears the rows of
      // processed files. Those files yielded nothing (emptied, or now
      // excluded), so clear their rows here.
      if (entries.length === 0 && isIncremental && filesProcessed.length > 0) {
        for (const file of filesProcessed) {
          reconciledDeletions += deleteRowsForFile(db, tableName, sourceId, file);
        }
      }
    }
  };

  let extraData = pluginMetadata?.folder_state ? { folder_state: pluginMetadata.folder_state } : null;
  if (isFileBased) {
    const fingerprint = fileFilter ? previousFingerprint : configFingerprint;
    if (fingerprint) extraData = { ...(extraData || {}), config_fingerprint: fingerprint };
  }
  // Write hooks a sync skipped stay owed in extra_data until a writable sync
  // runs them: write_hooks_pending for the file hooks a read-only sync
  // skipped, auto_tag_pending for the auto-tagger, which skipAutoTag skips
  // too. The skipping sync still moves the cursor, so the next read may well
  // find no changes; the hooks act on the whole source, not on what that
  // read returns, so they run then anyway.
  const hooksOwed = previousExtraData.write_hooks_pending === true;
  const tagOwed = previousExtraData.auto_tag_pending === true;
  const pluginPurgedRows = Number(pluginMetadata?.rows_purged || 0);
  const metadataMsg = pluginMetadata?.message ? `\n    ${pluginMetadata.message}` : '';
  const hintMsg = pluginMetadata?.hint ? `\n    Hint: ${pluginMetadata.hint}` : '';
  const warningMsg = Array.isArray(pluginMetadata?.warnings) && pluginMetadata.warnings.length > 0
    ? `\n    Warnings: ${pluginMetadata.warnings.join(' | ')}`
    : '';
  const runFinanceReconcile = async () => {
    if (plugin.type !== 'finance') return null;
    try {
      return reconcileFinanceSources(db, getFullConfig(), await discoverPlugins());
    } catch (error) {
      // Reconciliation is a reporting refinement; never fail a sync over it
      console.error(`Warning: finance reconciliation failed: ${error.message}`);
      return null;
    }
  };

  // If no entries and incremental, nothing changed — unless rows were removed
  // outside the loader-managed insert path, in which case sync metadata must
  // still be refreshed so caches see the new row count.
  // Reconcile finance sources against each other. Must run before the
  // no-change early return: this source having nothing new does not mean
  // another source did not change in a way that makes these rows redundant.
  // Cheap and idempotent — it clears and recomputes every run (#479).
  let reconcileReport = null;
  if (plugin.type === 'finance' && entries.length === 0 && isIncremental) {
    reconcileReport = await runFinanceReconcile();
  }

  const buildReconcileMsg = (report) => {
    const reconciledTotal = report
      ? report.by_key + report.by_window + report.by_scheduled
      : 0;
    return reconciledTotal > 0
      ? `\n    Superseded ${reconciledTotal} duplicate row(s) from lower-precedence sources` +
          ` (key: ${report.by_key}, window: ${report.by_window}, scheduled: ${report.by_scheduled})`
      : '';
  };
  let reconcileMsg = buildReconcileMsg(reconcileReport);

  if (entries.length === 0 && isIncremental) {
    db.transaction(reconcileFiles)();
    // A writable sync of the whole source runs the hooks still owed; the
    // tagger stays owed while this sync skips it.
    const canRun = !skipWriteHooks && !fileFilter;
    const runOwedHooks = canRun && (hooksOwed || (tagOwed && !skipAutoTag));
    const owed = {
      hooks: hooksOwed && !runOwedHooks,
      tag: tagOwed && !(runOwedHooks && !skipAutoTag),
    };
    let message;
    if (reconciledDeletions > 0 || pluginPurgedRows > 0) {
      const count = db.prepare(`SELECT COUNT(*) as count FROM ${tableName} WHERE source = ?`).get(sourceId).count;
      updateSyncMetadata(db, sourceId, filesProcessed || [], count, withOwedHooks(extraData, owed), syncStartedAt, { keepWatermark });
      const messages = [];
      if (reconciledDeletions > 0) messages.push(`Removed ${reconciledDeletions} row(s) for deleted, moved, or excluded file(s)`);
      if (pluginPurgedRows > 0) messages.push(`Removed ${pluginPurgedRows} row(s) for plugin-managed deletions`);
      message = `${messages.join('; ')}${metadataMsg}${hintMsg}${warningMsg}${reconcileMsg}`;
    } else {
      // Nothing changed, but the read succeeded: the source is fresh as of
      // this sync, or readSyncNeeded keeps taking it as stale.
      recordNoChangeSync(db, sourceId, syncStartedAt, { keepWatermark, owed, folderState: pluginMetadata?.folder_state });
      message = `${pluginMetadata?.message || 'No changes since last sync'}${hintMsg}${warningMsg}${reconcileMsg}`;
    }
    if (runOwedHooks) {
      const hooks = await runSyncWriteHooks({ db, plugin, sourceName, sourceConfig, sourceId, tableName, skipAutoTag });
      db.pragma('wal_checkpoint(FULL)');
      message += writeHooksMessage(hooks);
    }
    return { success: true, count: 0, message };
  }

  // Reconciliation and replacement must commit together or preserve the old snapshot.
  const count = db.transaction(() => {
    reconcileFiles();
    return insertEntries(db, tableName, plugin.type, entries, sourceId, filesProcessed);
  })();
  const reconciledMsg = reconciledDeletions > 0
    ? `\n    Removed ${reconciledDeletions} row(s) for deleted, moved, or excluded file(s)`
    : '';
  reconcileReport = await runFinanceReconcile();
  reconcileMsg = buildReconcileMsg(reconcileReport);

  // Update sync metadata (including plugin-specific state like folder_state for IMAP)
  const tagRuns = !skipWriteHooks && !skipAutoTag;
  const owed = {
    hooks: skipWriteHooks && (hooksOwed || fileHooksConfigured(plugin, sourceConfig)),
    tag: !tagRuns && (tagOwed || autoTagConfigured(plugin, sourceConfig)),
  };
  updateSyncMetadata(db, sourceId, filesProcessed || [], count, withOwedHooks(extraData, owed), syncStartedAt, { keepWatermark });

  const hooks = skipWriteHooks ? {} : await runSyncWriteHooks({ db, plugin, sourceName, sourceConfig, sourceId, tableName, skipAutoTag });

  // Force WAL checkpoint to ensure writes are visible to other processes
  // Critical for rapid timer start/stop cycles in different processes
  // FULL mode waits for readers to finish, ensuring consistency without truncating WAL
  db.pragma('wal_checkpoint(FULL)');

  const incrementalMsg = isIncremental ? ' (incremental)' : '';
  const createdSampleMsg = pluginMetadata?.created_sample
    ? `\n    Created sample: ${pluginMetadata.created_sample}`
    : '';
  return {
    success: true,
    count,
    message: `Synced ${count} entries from ${sourceId}${incrementalMsg}${reconciledMsg}${reconcileMsg}${createdSampleMsg}${metadataMsg}${hintMsg}${warningMsg}${writeHooksMessage(hooks)}`
  };
}

/**
 * Get the standardized table name for a plugin type
 * Uses the schema definitions as the single source of truth
 */
function getTableNameForType(pluginType) {
  return getTableName(pluginType);
}

/**
 * Delete every row of one file for a file-based source. Row ids are
 * `${sourceId}:${file}:${line}`. Matched with an exact prefix comparison rather
 * than LIKE, which is case-insensitive and treats `_` in paths as a wildcard.
 * @returns {number} rows deleted
 */
function deleteRowsForFile(db, tableName, sourceId, file) {
  const prefix = `${sourceId}:${file}:`;
  return db.prepare(
    `DELETE FROM ${tableName} WHERE source = ? AND substr(id, 1, length(?)) = ?`
  ).run(sourceId, prefix, prefix).changes;
}

/**
 * The file part of a file-based row id (`${sourceId}:${file}:${line}`).
 * @returns {string|null}
 */
function fileFromRowId(id, sourceId) {
  const prefix = `${sourceId}:`;
  if (typeof id !== 'string' || !id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  const lastColon = rest.lastIndexOf(':');
  return lastColon > 0 ? rest.slice(0, lastColon) : null;
}

/**
 * Remove rows of a file-based source whose file was not part of this read and
 * should no longer contribute rows: the file is gone from disk, it is a kept
 * Resilio conflict file (readers skip those, and an incremental read doesn't
 * name one that hasn't changed), or the plugin reported a complete scan (so any
 * file it did not process has no rows).
 * Files in filesProcessed are left alone — insertEntries replaces their rows.
 * @param {object} options
 * @param {boolean} [options.complete] - plugin's files_processed lists every
 *   file that should have rows for this source
 * @param {string[]} [options.requested] - files a filtered sync asked for
 * @returns {number} rows deleted
 */
function reconcileFileRows(db, tableName, sourceId, filesProcessed, { complete = false, requested = [] } = {}) {
  const processed = new Set(filesProcessed);
  const candidates = new Set();
  for (const { id } of db.prepare(`SELECT id FROM ${tableName} WHERE source = ?`).all(sourceId)) {
    const file = fileFromRowId(id, sourceId);
    if (file && !processed.has(file)) candidates.add(file);
  }
  const stale = [...candidates].filter(file => {
    const filePath = path.resolve(PROJECT_ROOT, file);
    return complete || !fs.existsSync(filePath) || isKeptResilioConflict(filePath);
  });
  if (stale.length === 0) return 0;
  // Every file gone and nothing read looks like an unreachable source (vault
  // not mounted, directory renamed), not a source the user emptied: keep the
  // cache, except for files a filtered sync named explicitly — the watcher
  // reporting a deletion is exactly that case (#508).
  const unreachable = processed.size === 0 && [...candidates].every(
    file => !fs.existsSync(path.resolve(PROJECT_ROOT, file))
  );
  const requestedSet = new Set(requested);
  const toDelete = unreachable ? stale.filter(file => requestedSet.has(file)) : stale;
  if (toDelete.length === 0) return 0;
  let deleted = 0;
  db.transaction(() => {
    for (const file of toDelete) deleted += deleteRowsForFile(db, tableName, sourceId, file);
  })();
  return deleted;
}

/**
 * The write hooks of a sync: auto-tag, auto-archive, auto date-created,
 * stage classification and priority, each when its source config enables it
 * and the plugin is read-write. They act on the whole source (its rows, or
 * all its files), not just what the read returned, and re-read any files
 * they change. None of them ever fails the sync.
 * @returns {Promise<object>} each hook's result, or null when it didn't run
 */
async function runSyncWriteHooks({ db, plugin, sourceName, sourceConfig, sourceId, tableName, skipAutoTag }) {
  // Run auto-tagger if enabled (never fails the sync)
  let taggingResult = null;
  const taggableField = sourceConfig.taggable_field || plugin.settings?.taggable_field?.default;
  if (!skipAutoTag && sourceConfig.auto_add_topics && taggableField && getPluginAccess(plugin) === 'read-write') {
    try {
      const updater = createFileBasedUpdater(PROJECT_ROOT);
      taggingResult = await runAutoTagger({
        db,
        plugin,
        sourceName,
        sourceConfig,
        tableName,
        taggableField,
        updateEntry: (id, newValue) => updater.update(id, newValue)
      });

      // Flush any file changes
      updater.flush();

      // If we tagged entries, read again to update database
      if (taggingResult.tagged > 0) {
        const resyncResult = await runPluginCommand(plugin, 'read', sourceConfig, {
          LAST_SYNC_TIME: '', // Force full re-read of modified files
          SOURCE_ID: sourceId
        }, sourceName);
        if (resyncResult.success && resyncResult.data) {
          const resyncEntries = Array.isArray(resyncResult.data)
            ? resyncResult.data
            : resyncResult.data.entries || [];
          const resyncFiles = resyncResult.data.files_processed || null;
          insertEntries(db, tableName, plugin.type, resyncEntries, sourceId, resyncFiles);
        }
      }
    } catch (error) {
      // Log but never fail sync due to tagging
      console.warn(`Warning: Auto-tagging failed for ${sourceId}: ${error.message}`);
    }
  }

  // Run auto-archive first if enabled (removes completed tasks, rebalances files)
  let archiveResult = null;
  if (sourceConfig.auto_archive_completed && getPluginAccess(plugin) === 'read-write') {
    try {
      archiveResult = await runAutoArchive({
        plugin,
        sourceName,
        sourceConfig
      });

      // If we archived/rebalanced, read again to update database
      if (archiveResult.files_modified?.length > 0) {
        const fileFilter = archiveResult.files_modified.join(',');
        const resyncResult = await runPluginCommand(plugin, 'read', sourceConfig, {
          LAST_SYNC_TIME: '',
          SOURCE_ID: sourceId,
          FILE_FILTER: fileFilter
        }, sourceName);
        if (resyncResult.success && resyncResult.data) {
          const resyncEntries = Array.isArray(resyncResult.data)
            ? resyncResult.data
            : resyncResult.data.entries || [];
          const resyncFiles = resyncResult.data.files_processed || null;
          insertEntries(db, tableName, plugin.type, resyncEntries, sourceId, resyncFiles);
        }
      }
    } catch (error) {
      // Log but never fail sync due to archiving
      console.warn(`Warning: Auto-archive failed for ${sourceId}: ${error.message}`);
    }
  }

  // Run auto date-created if enabled (never fails the sync)
  let dateCreatedResult = null;
  if (sourceConfig.auto_add_date_created && getPluginAccess(plugin) === 'read-write') {
    try {
      dateCreatedResult = await runAutoDateCreated({
        db,
        plugin,
        sourceName,
        sourceConfig,
        tableName
      });

      // If we added dates, read again to update database
      if (dateCreatedResult.added > 0 && dateCreatedResult.files_modified?.length > 0) {
        const fileFilter = dateCreatedResult.files_modified.join(',');
        const resyncResult = await runPluginCommand(plugin, 'read', sourceConfig, {
          LAST_SYNC_TIME: '',
          SOURCE_ID: sourceId,
          FILE_FILTER: fileFilter
        }, sourceName);
        if (resyncResult.success && resyncResult.data) {
          const resyncEntries = Array.isArray(resyncResult.data)
            ? resyncResult.data
            : resyncResult.data.entries || [];
          const resyncFiles = resyncResult.data.files_processed || null;
          insertEntries(db, tableName, plugin.type, resyncEntries, sourceId, resyncFiles);
        }
      }
    } catch (error) {
      // Log but never fail sync due to date adding
      console.warn(`Warning: Auto date-created failed for ${sourceId}: ${error.message}`);
    }
  }

  // Run auto-classification if enabled (never fails the sync)
  let classificationResult = null;
  const supportsStageClassification = plugin.settings?.supports_stage_classification?.default !== false;
  if (sourceConfig.auto_classify_stages && supportsStageClassification && getPluginAccess(plugin) === 'read-write') {
    try {
      classificationResult = await runAutoStageClassification({
        db,
        plugin,
        sourceName,
        sourceConfig,
        tableName
      });

      // If we classified entries, read again to update database
      if (classificationResult.classified > 0 && classificationResult.files_modified?.length > 0) {
        const fileFilter = classificationResult.files_modified.join(',');
        const resyncResult = await runPluginCommand(plugin, 'read', sourceConfig, {
          LAST_SYNC_TIME: '',
          SOURCE_ID: sourceId,
          FILE_FILTER: fileFilter
        }, sourceName);
        if (resyncResult.success && resyncResult.data) {
          const resyncEntries = Array.isArray(resyncResult.data)
            ? resyncResult.data
            : resyncResult.data.entries || [];
          const resyncFiles = resyncResult.data.files_processed || null;
          insertEntries(db, tableName, plugin.type, resyncEntries, sourceId, resyncFiles);
        }
      }
    } catch (error) {
      // Log but never fail sync due to classification
      console.warn(`Warning: Auto-classification failed for ${sourceId}: ${error.message}`);
    }
  }

  // Run auto-priority if enabled (never fails the sync)
  let priorityResult = null;
  const supportsPriorityClassification = plugin.settings?.supports_priority_classification?.default !== false;
  if (sourceConfig.auto_add_priority && supportsPriorityClassification && getPluginAccess(plugin) === 'read-write') {
    try {
      priorityResult = await runAutoPriority({
        db,
        plugin,
        sourceName,
        sourceConfig,
        tableName
      });

      // If we prioritized entries, read again to update database
      if (priorityResult.prioritized > 0 && priorityResult.files_modified?.length > 0) {
        const fileFilter = priorityResult.files_modified.join(',');
        const resyncResult = await runPluginCommand(plugin, 'read', sourceConfig, {
          LAST_SYNC_TIME: '',
          SOURCE_ID: sourceId,
          FILE_FILTER: fileFilter
        }, sourceName);
        if (resyncResult.success && resyncResult.data) {
          const resyncEntries = Array.isArray(resyncResult.data)
            ? resyncResult.data
            : resyncResult.data.entries || [];
          const resyncFiles = resyncResult.data.files_processed || null;
          insertEntries(db, tableName, plugin.type, resyncEntries, sourceId, resyncFiles);
        }
      }
    } catch (error) {
      // Log but never fail sync due to priority assignment
      console.warn(`Warning: Auto-priority failed for ${sourceId}: ${error.message}`);
    }
  }

  return { taggingResult, archiveResult, dateCreatedResult, classificationResult, priorityResult };
}

function writeHooksMessage({ taggingResult, archiveResult, dateCreatedResult, classificationResult, priorityResult } = {}) {
  return [
    archiveResult?.archived ? `, archived ${archiveResult.archived}` : '',
    archiveResult?.rebalanced ? `, rebalanced` : '',
    archiveResult?.restored?.length ? `, restored ${archiveResult.restored.length} lost task(s)` : '',
    archiveResult?.removed?.length ? `, removed ${archiveResult.removed.length} duplicate(s)` : '',
    taggingResult?.tagged ? `, tagged ${taggingResult.tagged}` : '',
    dateCreatedResult?.added ? `, dated ${dateCreatedResult.added}` : '',
    classificationResult?.classified ? `, classified ${classificationResult.classified}` : '',
    priorityResult?.prioritized ? `, prioritized ${priorityResult.prioritized}` : '',
  ].join('');
}

/**
 * Whether a sync of this source would run the auto-tagger (see
 * runSyncWriteHooks), so whether a sync that skips it leaves it owed.
 */
function autoTagConfigured(plugin, sourceConfig) {
  const taggableField = sourceConfig.taggable_field || plugin.settings?.taggable_field?.default;
  return Boolean(sourceConfig.auto_add_topics && taggableField && getPluginAccess(plugin) === 'read-write');
}

/**
 * Whether a sync of this source would run any write hook but the auto-tagger
 * (see runSyncWriteHooks), so whether a read-only sync leaves any owed.
 */
function fileHooksConfigured(plugin, sourceConfig) {
  if (getPluginAccess(plugin) !== 'read-write') return false;
  return Boolean(
    sourceConfig.auto_archive_completed
    || sourceConfig.auto_add_date_created
    || (sourceConfig.auto_classify_stages && plugin.settings?.supports_stage_classification?.default !== false)
    || (sourceConfig.auto_add_priority && plugin.settings?.supports_priority_classification?.default !== false)
  );
}

/**
 * extra_data with the owed-hook markers set as owed says ({ hooks, tag }).
 */
function withOwedHooks(extra, { hooks = false, tag = false } = {}) {
  if (!hooks && !tag) return extra;
  return {
    ...(extra || {}),
    ...(hooks ? { write_hooks_pending: true } : {}),
    ...(tag ? { auto_tag_pending: true } : {}),
  };
}

function parseExtraData(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function fingerprintConfig(sourceConfig) {
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(stable(sourceConfig || {}))).digest('hex').slice(0, 16);
}

/**
 * Insert entries into the standardized type table
 * @param {object} db - Database connection
 * @param {string} tableName - Standardized table name
 * @param {string} pluginType - Plugin type
 * @param {Array} entries - Entries to insert
 * @param {string} sourceId - Source identifier (e.g., "markdown-time-tracking/default")
 * @param {Array|null} filesProcessed - List of files that were processed (for incremental sync)
 * @returns {number} Number of entries inserted
 */
function insertEntries(db, tableName, pluginType, entries, sourceId, filesProcessed) {
  const schema = schemas[pluginType];
  if (!schema || !schema.fields) {
    return 0;
  }

  // Build column list from schema (excluding dbOnly fields like created_at, updated_at)
  const columns = [];
  const fieldNames = [];
  for (const [name, field] of Object.entries(schema.fields)) {
    if (name === 'created_at' || name === 'updated_at') continue; // Let DB handle these
    columns.push(name);
    if (!field.dbOnly) {
      fieldNames.push(name);
    }
  }

  const placeholders = columns.map(() => '?').join(', ');
  const insert = db.prepare(`
    INSERT OR REPLACE INTO ${tableName}
    (${columns.join(', ')})
    VALUES (${placeholders})
  `);

  // Determine which field to use for generating IDs if not provided
  const idFallbackField = schema.fields.start_time ? 'start_time'
    : schema.fields.date ? 'date'
    : schema.fields.start_date ? 'start_date'
    : null;

  // Deletion strategy and inserts are wrapped in one transaction so there is
  // never a window where the table is empty between the delete and the inserts.
  const insertAll = db.transaction(() => {
    // Handle deletion strategy based on plugin type and incremental sync
    if ((pluginType === 'time-logs' || pluginType === 'tasks') && filesProcessed && filesProcessed.length > 0) {
      // For file-based plugins, delete entries from re-processed files before re-inserting
      // This handles line number shifts when files are edited
      for (const file of filesProcessed) {
        deleteRowsForFile(db, tableName, sourceId, file);
      }
    } else if (pluginType === 'habits' && filesProcessed && filesProcessed.length > 0) {
      // A file-based habits plugin re-emits every row of each habit in the
      // files it processed: replace those habits' rows, so a row it no longer
      // emits (a date that moved, say) doesn't linger until a full sync.
      const habitIds = [...new Set(entries.map(e => e.habit_id).filter(Boolean))];
      const del = db.prepare(`DELETE FROM ${tableName} WHERE source = ? AND habit_id = ?`);
      for (const habitId of habitIds) del.run(sourceId, habitId);
    } else if (!filesProcessed || pluginType === 'events') {
      // Full sync: delete all entries for this source
      db.prepare(`DELETE FROM ${tableName} WHERE source = ?`).run(sourceId);
    }
    // For diary/issues with empty filesProcessed array, nothing to delete (incremental)

    for (const entry of entries) {
      // Generate ID: use plugin-provided ID or generate from source + fallback field
      let id;
      if (entry.id) {
        id = `${sourceId}:${entry.id}`;
      } else if (idFallbackField && entry[idFallbackField]) {
        // For events, include title in ID for uniqueness
        if (pluginType === 'events' && entry.title) {
          id = `${sourceId}:${entry[idFallbackField]}:${entry.title}`;
        } else {
          id = `${sourceId}:${entry[idFallbackField]}`;
        }
      } else {
        id = `${sourceId}:${Date.now()}`;
      }

      // Build values array matching column order
      const values = columns.map(col => {
        if (col === 'id') return id;
        if (col === 'source') return sourceId;

        const value = entry[col];
        const field = schema.fields[col];

        // Handle null/undefined
        if (value === undefined || value === null) {
          return field?.required ? '' : null;
        }

        // Handle boolean -> integer conversion for SQLite
        if (field?.jsType === 'boolean') {
          return value ? 1 : 0;
        }

        return value;
      });

      insert.run(...values);
    }
  });

  insertAll();
  // Return total rows for this source (not just the current batch) so
  // sync_metadata.entries_count is a stable content signal: it changes only
  // when rows are added or removed, not on empty syncs or re-syncs of identical data.
  return db.prepare(`SELECT COUNT(*) as n FROM ${tableName} WHERE source = ?`).get(sourceId).n;
}

/**
 * Run sync for all enabled plugins
 * @param {object} context - { db, vaultPath }
 * @returns {Promise<Array<{plugin: string, source: string, result: object}>>}
 */
export async function syncAllPlugins(context) {
  const enabledPlugins = await getEnabledPlugins();
  const results = [];

  for (const { plugin, sources } of enabledPlugins) {
    for (const { sourceName, config } of sources) {
      const result = await syncPluginSource(plugin, sourceName, config, context, { _caller: 'sync-all' });
      results.push({
        plugin: plugin.name,
        source: sourceName,
        result
      });
    }
  }

  return results;
}

/**
 * Get plugin data formatted for AI consumption
 * Returns enabled plugins with their AI instructions (both plugin-defined and user-defined)
 * @returns {Promise<Array<{pluginName: string, displayName: string, description: string, type: string, access: string, source: string, tableName: string|null, pluginAiInstructions: string|null, userAiInstructions: string|null, config: object}>>}
 */
export async function getPluginDataForAI() {
  const enabledPlugins = await getEnabledPlugins();
  const result = [];

  for (const { plugin, sources } of enabledPlugins) {
    for (const { sourceName, config } of sources) {
      const tableName = plugin.commands?.read
        ? `${plugin.name.replace(/-/g, '_')}_${sourceName.replace(/-/g, '_')}`
        : null;

      // Build config values: plugin settings defaults, then user overrides
      const mergedConfig = applyPluginSettingsDefaults(plugin, config);

      // Interpolate {variable} placeholders in aiInstructions with config values
      let aiInstructions = plugin.aiInstructions || null;
      if (aiInstructions) {
        aiInstructions = aiInstructions.replace(/\{(\w+)\}/g, (match, key) => {
          return mergedConfig[key] !== undefined ? mergedConfig[key] : match;
        });
      }

      result.push({
        pluginName: plugin.name,
        displayName: plugin.displayName || plugin.name,
        description: plugin.description,
        type: plugin.type,
        access: getPluginAccess(plugin),
        source: sourceName,
        tableName,
        // Plugin's instructions for AI (from plugin.toml), with config values interpolated
        pluginAiInstructions: aiInstructions,
        // User's custom instructions (from config.toml)
        userAiInstructions: config.ai_instructions || null,
        config: {
          // Include non-sensitive config fields for context
          ...Object.fromEntries(
            Object.entries(config).filter(([key]) =>
              !['enabled', 'ai_instructions'].includes(key) &&
              !key.toLowerCase().includes('token') &&
              !key.toLowerCase().includes('secret') &&
              !key.toLowerCase().includes('password')
            )
          )
        }
      });
    }
  }

  return result;
}

/**
 * Get all available plugins' AI instructions (even if not configured)
 * This tells the AI about all data sources it could potentially access
 * @returns {Promise<Array<{pluginName: string, displayName: string, description: string, aiInstructions: string|null}>>}
 */
export async function getAllPluginAiInstructions() {
  const plugins = await discoverPlugins();
  const result = [];

  for (const [name, plugin] of plugins) {
    result.push({
      pluginName: name,
      displayName: plugin.displayName || name,
      description: plugin.description,
      type: plugin.type,
      access: getPluginAccess(plugin),
      aiInstructions: plugin.aiInstructions || null
    });
  }

  return result;
}

/**
 * Get enabled sources for a plugin type, optionally filtered by a search pattern
 * Returns sources matching the filter, or all sources if no filter provided
 * @param {string} pluginType - Plugin type (e.g., 'time-logs')
 * @param {string|null} sourceFilter - Optional filter pattern (matches against source IDs)
 * @returns {Promise<{sources: Array<{sourceId: string, plugin: object, sourceName: string, config: object}>, allSources: Array<{sourceId: string, enabled: boolean}>}>}
 */
export async function getSourcesForType(pluginType, sourceFilter = null) {
  const plugins = await discoverPlugins();
  const allSources = [];
  const matchingSources = [];

  for (const [name, plugin] of plugins) {
    if (plugin.type !== pluginType) continue;

    const sources = getPluginSources(name);

    // Track all sources for this type (enabled and disabled info)
    if (sources.length > 0) {
      for (const { sourceName, config } of sources) {
        const sourceId = `${name}/${sourceName}`;
        allSources.push({ sourceId, enabled: true, pluginName: name });

        // Check if it matches the filter
        if (!sourceFilter || sourceId.includes(sourceFilter)) {
          matchingSources.push({ sourceId, plugin, sourceName, config });
        }
      }
    } else {
      // Plugin exists but has no enabled sources
      allSources.push({ sourceId: name, enabled: false, pluginName: name });
    }
  }

  return { sources: matchingSources, allSources };
}

/**
 * The setting a plugin of any type declares to feed AI context from vault
 * files (user-scripts uses it). A source of such a plugin with files listed
 * is gathered alongside the `context` plugins: its read.js runs with
 * CONTEXT_ONLY=true and prints those files' contents as `context`.
 */
export const CONTEXT_FILES_SETTING = 'context_files';

/**
 * The context_files a source lists, or [] when it lists none.
 * @param {object} config - Source config
 * @returns {string[]}
 */
export function getSourceContextFiles(config) {
  const value = config?.[CONTEXT_FILES_SETTING];
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []);
  return list.map(v => String(v).trim()).filter(Boolean);
}

/**
 * Every source that context gathering runs: enabled sources of `context`
 * plugins, plus enabled sources of any other plugin that declares a
 * `context_files` setting and lists at least one file.
 * Same shape as getSourcesForType.
 * @param {string|null} sourceFilter - Optional filter for source ID
 * @returns {Promise<{sources: Array, allSources: Array}>}
 */
export async function getContextSources(sourceFilter = null) {
  const { sources, allSources } = await getSourcesForType('context', sourceFilter);
  const plugins = await discoverPlugins();

  for (const [name, plugin] of plugins) {
    if (plugin.type === 'context') continue;
    if (!plugin.settings?.[CONTEXT_FILES_SETTING]) continue;

    for (const { sourceName, config } of getPluginSources(name)) {
      const merged = applyPluginSettingsDefaults(plugin, config);
      if (getSourceContextFiles(merged).length === 0) continue;
      const sourceId = `${name}/${sourceName}`;
      allSources.push({ sourceId, enabled: true, pluginName: name });
      if (!sourceFilter || sourceId.includes(sourceFilter)) {
        sources.push({ sourceId, plugin, sourceName, config: merged });
      }
    }
  }

  return { sources, allSources };
}

/**
 * Run one context plugin's read.js and return its parsed output.
 *
 * Always sets CONTEXT_ONLY=true: these are display/gather reads, and some
 * context plugins (markdown-plans, now-updates) treat an unset value as
 * permission to generate content, which means AI calls and vault writes.
 *
 * @param {object} entry - { sourceId, pluginName, config }
 * @param {string} projectRoot
 * @returns {Promise<{sourceId: string, pluginName: string, data: object|null, error: string|null}>}
 */
async function runContextPluginSource({ sourceId, pluginName, config }, projectRoot) {
  const readScript = path.join(projectRoot, 'plugins', pluginName, 'read.js');
  const result = { sourceId, pluginName, data: null, error: null };

  if (!fs.existsSync(readScript)) {
    result.error = 'no read.js';
    return result;
  }

  try {
    const { stdout } = await execFileAsync('node', [readScript], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        PROJECT_ROOT: projectRoot,
        CONFIG_PATH: getConfigPath(),
        PLUGIN_CONFIG: JSON.stringify(config || {}),
        SOURCE_ID: sourceId,
        VAULT_PATH: process.env.VAULT_PATH || getVaultPath(),
        CONTEXT_ONLY: 'true'
      }
    });

    // Plugins occasionally emit a dotenvx banner ahead of their JSON.
    const json = stdout.split('\n').filter(l => !l.includes('[dotenvx')).join('\n').trim();
    result.data = JSON.parse(json);
  } catch (error) {
    result.error = error.message;
  }

  return result;
}

/**
 * Run every given context plugin concurrently, returning results in the order
 * they were passed rather than the order they finish, so output stays stable
 * between runs.
 *
 * @param {Array<{sourceId: string, pluginName: string, config: object}>} entries
 * @param {string} projectRoot
 * @param {function} [onStart] - called with pluginName as each plugin is spawned
 * @returns {Promise<Array<{sourceId, pluginName, data, error}>>}
 */
export async function runContextPlugins(entries, projectRoot, onStart = null) {
  return Promise.all(entries.map(entry => {
    if (onStart) onStart(entry.pluginName);
    return runContextPluginSource(entry, projectRoot);
  }));
}

/**
 * Write an entry using a plugin's write command
 * @param {string} pluginName - Plugin name (e.g., 'markdown-time-tracking')
 * @param {string} sourceName - Source name (e.g., 'local')
 * @param {object} entry - Entry data to write
 * @returns {Promise<{success: boolean, data?: any, error?: string}>}
 */
export async function writePluginEntry(pluginName, sourceName, entry) {
  const plugin = await getPlugin(pluginName);
  if (!plugin) {
    return { success: false, error: `Plugin not found: ${pluginName}` };
  }

  if (!plugin.commands?.write) {
    return { success: false, error: `Plugin ${pluginName} does not support writing` };
  }

  const sources = getPluginSources(pluginName);
  const source = sources.find(s => s.sourceName === sourceName);
  if (!source) {
    return { success: false, error: `Source not found: ${pluginName}/${sourceName}` };
  }

  return await runPluginCommand(plugin, 'write', source.config, {
    ENTRY_JSON: JSON.stringify(entry)
  }, sourceName);
}

/**
 * Get writable sources for a plugin type, with validation
 * Returns the target source to write to, handling single vs multiple source cases
 * @param {string} pluginType - Plugin type (e.g., 'time-logs')
 * @param {string|null} sourceFilter - Optional source filter from --source option
 * @returns {Promise<{success: boolean, source?: object, error?: string, availableSources?: Array}>}
 */
export async function getWritableSource(pluginType, sourceFilter = null) {
  const { sources, allSources } = await getSourcesForType(pluginType);

  // Filter to sources that support writing
  const writableSources = sources.filter(s => s.plugin.commands?.write);

  if (writableSources.length === 0) {
    return {
      success: false,
      error: `No ${pluginType} plugins with write support are enabled`,
      availableSources: allSources
    };
  }

  // If source filter provided, find matching source
  if (sourceFilter) {
    const exact = writableSources.filter(s => s.sourceId === sourceFilter);
    const matching = exact.length > 0 ? exact : writableSources.filter(s => s.sourceId.includes(sourceFilter));
    if (matching.length === 0) {
      return {
        success: false,
        error: `No writable source matching "${sourceFilter}"`,
        availableSources: writableSources.map(s => ({ sourceId: s.sourceId, enabled: true }))
      };
    }
    if (matching.length > 1) {
      return {
        success: false,
        error: `Multiple sources match "${sourceFilter}". Be more specific.`,
        availableSources: matching.map(s => ({ sourceId: s.sourceId, enabled: true }))
      };
    }
    return { success: true, source: matching[0] };
  }

  // No filter provided - require it if multiple writable sources
  if (writableSources.length > 1) {
    return {
      success: false,
      error: `Multiple ${pluginType} sources available. Use --source to specify which one.`,
      availableSources: writableSources.map(s => ({ sourceId: s.sourceId, enabled: true }))
    };
  }

  // Single writable source - use it
  return { success: true, source: writableSources[0] };
}

/**
 * Write an entry and sync the database
 * Handles source selection, writing via plugin, and syncing
 * @param {string} pluginType - Plugin type (e.g., 'time-logs')
 * @param {object} entry - Entry data to write
 * @param {object} options - { sourceFilter, db, vaultPath, onSync }
 * @returns {Promise<{success: boolean, error?: string, availableSources?: Array, writeResult?: object}>}
 */
export async function writeEntryAndSync(pluginType, entry, options = {}) {
  const { sourceFilter, db, vaultPath, onSync } = options;

  // Get target source
  const sourceResult = await getWritableSource(pluginType, sourceFilter);
  if (!sourceResult.success) {
    return sourceResult;
  }

  const { source } = sourceResult;

  // Write via plugin
  const writeResult = await writePluginEntry(source.plugin.name, source.sourceName, entry);
  if (!writeResult.success) {
    return { success: false, error: writeResult.error, writeResult: writeResult.data };
  }

  // Sync if db context provided
  if (db && writeResult.data?.needs_sync !== false) {
    if (onSync) onSync();
    const context = { db, vaultPath };

    // If write result includes a file path, sync only that file
    // This avoids a full sync when we know exactly what changed
    const fileFilter = writeResult.data?.file
      ? path.relative(PROJECT_ROOT, writeResult.data.file)
      : null;

    try {
      const syncResult = await syncPluginSource(
        source.plugin,
        source.sourceName,
        source.config,
        context,
        // Someone is waiting on this write (eg. the web "Start Timer" button).
        // Auto-tagging is a blocking AI call of several seconds; leave it to
        // the next regular sync.
        { fileFilter, skipAutoTag: true, _caller: 'write-sync' }
      );
      if (!syncResult.success) {
        const syncError = syncResult.message || syncResult.error || 'Unknown sync failure';
        return {
          success: false,
          error: `Write succeeded, but local sync failed: ${syncError}`,
          source,
          writeResult: writeResult.data,
          partialSuccess: true
        };
      }
    } catch (error) {
      return {
        success: false,
        error: `Write succeeded, but local sync failed: ${error.message}`,
        source,
        writeResult: writeResult.data,
        partialSuccess: true
      };
    }
  }

  return { success: true, source, writeResult: writeResult.data };
}

/**
 * Internal function for auto date-created during sync
 * Called when auto_add_date_created is enabled in source config
 * @param {object} options - { db, plugin, sourceName, sourceConfig, tableName }
 * @returns {Promise<{added: number, files_modified: string[]}>}
 */
async function runAutoDateCreated(options) {
  const { db, plugin, sourceName, sourceConfig, tableName } = options;
  const sourceId = `${plugin.name}/${sourceName}`;

  // Query for tasks without created date
  const tasks = db.prepare(`
    SELECT id, title, metadata
    FROM ${tableName}
    WHERE source = ?
      AND status = 'open'
      AND json_extract(metadata, '$.created_date') IS NULL
  `).all(sourceId);

  if (tasks.length === 0) {
    return { added: 0, files_modified: [] };
  }

  // Prepare task data for the write command
  const tasksForDateCreated = tasks.map(task => {
    const metadata = JSON.parse(task.metadata || '{}');
    return {
      id: task.id,
      title: task.title,
      file_path: metadata.file_path,
      line_number: metadata.line_number
    };
  });

  // Call the write command with add-date-created action
  const writeResult = await writePluginEntry(plugin.name, sourceName, {
    action: 'add-date-created',
    tasks: tasksForDateCreated
  });

  if (!writeResult.success) {
    throw new Error(writeResult.error);
  }

  return {
    added: writeResult.data?.added || 0,
    files_modified: writeResult.data?.files_modified || []
  };
}

/**
 * Internal function for auto-priority during sync
 * Called when auto_add_priority is enabled in source config
 * @param {object} options - { db, plugin, sourceName, sourceConfig, tableName }
 * @returns {Promise<{prioritized: number, files_modified: string[], used_ai: boolean}>}
 */
async function runAutoPriority(options) {
  const { db, plugin, sourceName, sourceConfig, tableName } = options;
  const sourceId = `${plugin.name}/${sourceName}`;

  // Query for tasks without priority (limit per sync to avoid overwhelming)
  const batchSize = sourceConfig.auto_priority_batch_size || 50;
  const tasks = db.prepare(`
    SELECT id, title, metadata
    FROM ${tableName}
    WHERE source = ?
      AND status = 'open'
      AND json_extract(metadata, '$.priority') IS NULL
    ORDER BY created_at DESC
    LIMIT ?
  `).all(sourceId, batchSize);

  if (tasks.length === 0) {
    return { prioritized: 0, files_modified: [], used_ai: false };
  }

  // Prepare task data for the write command
  const tasksForPriority = tasks.map(task => {
    const metadata = JSON.parse(task.metadata || '{}');
    return {
      id: task.id,
      title: task.title,
      file_path: metadata.file_path,
      line_number: metadata.line_number
    };
  });

  // Call the write command with add-priority action
  const writeResult = await writePluginEntry(plugin.name, sourceName, {
    action: 'add-priority',
    tasks: tasksForPriority,
    use_ai: true // Always use AI for auto-priority
  });

  if (!writeResult.success) {
    throw new Error(writeResult.error);
  }

  return {
    prioritized: writeResult.data?.prioritized || 0,
    files_modified: writeResult.data?.files_modified || [],
    used_ai: writeResult.data?.used_ai || false
  };
}

/**
 * Internal function for auto-classification during sync
 * Called when auto_classify_stages is enabled in source config
 * @param {object} options - { db, plugin, sourceName, sourceConfig, tableName }
 * @returns {Promise<{classified: number, files_modified: string[], used_ai: boolean}>}
 */
async function runAutoStageClassification(options) {
  const { db, plugin, sourceName, sourceConfig, tableName } = options;
  const sourceId = `${plugin.name}/${sourceName}`;

  // Query for tasks without stage classification
  const tasks = db.prepare(`
    SELECT id, title, metadata
    FROM ${tableName}
    WHERE source = ?
      AND status = 'open'
      AND json_extract(metadata, '$.stage') IS NULL
  `).all(sourceId);

  if (tasks.length === 0) {
    return { classified: 0, files_modified: [], used_ai: false };
  }

  // Prepare task data for the write command
  const tasksForClassification = tasks.map(task => {
    const metadata = JSON.parse(task.metadata || '{}');
    return {
      id: task.id,
      title: task.title,
      file_path: metadata.file_path,
      line_number: metadata.line_number
    };
  });

  // Call the write command with classify-stages action
  const writeResult = await writePluginEntry(plugin.name, sourceName, {
    action: 'classify-stages',
    tasks: tasksForClassification,
    use_ai: true // Always use AI for auto-classification
  });

  if (!writeResult.success) {
    throw new Error(writeResult.error);
  }

  return {
    classified: writeResult.data?.classified || 0,
    files_modified: writeResult.data?.files_modified || [],
    used_ai: writeResult.data?.used_ai || false
  };
}

// Note: CLI commands for classify-stages, add-date-added, and prioritize-status
// have been removed. These features are now config-driven:
// - auto_classify_stages: Adds #stage/... tags during sync
// - auto_add_date_created: Adds ➕ YYYY-MM-DD markers during sync
// - auto_add_priority: Adds priority emojis during sync
// - auto_archive_completed: bin/tasks-nightly archives completed tasks and
//   rebalances files once a night; each sync only repairs from its ledger
// Enable in config.toml under [plugins.markdown-tasks.<source>]

/**
 * Per-sync guard for alphabetized task files. Archiving and rebalancing run
 * nightly (bin/tasks-nightly); a sync only puts back what a file sync undid
 * since that rebalance, per the ledger it wrote.
 * @param {object} options - { plugin, sourceName }
 * @returns {Promise<{archived: number, rebalanced: boolean, restored: string[], removed: string[], files_modified: string[]}>}
 */
async function runAutoArchive(options) {
  const { plugin, sourceName } = options;

  const writeResult = await writePluginEntry(plugin.name, sourceName, { action: 'guard-ledger' });

  if (!writeResult.success) {
    throw new Error(writeResult.error);
  }

  const restored = writeResult.data?.restored || [];
  const removed = writeResult.data?.removed || [];
  for (const line of restored) console.log(`    ↩︎ restored lost task: ${line}`);
  for (const line of removed) console.log(`    ✂︎ removed duplicate task: ${line}`);

  return {
    archived: 0,
    rebalanced: false,
    restored,
    removed,
    files_modified: writeResult.data?.files_modified || []
  };
}

/**
 * Get aggregated AI instructions by plugin type
 * Combines user instructions from all enabled sources of each type
 * @returns {Promise<Map<string, {sources: string[], instructions: string[]}>>}
 */
export async function getAIInstructionsByType() {
  const enabledPlugins = await getEnabledPlugins();
  const byType = new Map();

  for (const { plugin, sources } of enabledPlugins) {
    const pluginType = plugin.type;
    if (!pluginType) continue;

    if (!byType.has(pluginType)) {
      byType.set(pluginType, { sources: [], instructions: [] });
    }

    const typeData = byType.get(pluginType);

    for (const { sourceName, config } of sources) {
      const sourceId = `${plugin.name}/${sourceName}`;
      typeData.sources.push(sourceId);

      // Add user's custom AI instructions if present (with source info)
      if (config.ai_instructions) {
        typeData.instructions.push({
          sourceId,
          text: config.ai_instructions.trim()
        });
      }
    }
  }

  return byType;
}

/**
 * Get list of vault files for a plugin
 * Returns array of relative file paths within the plugin's vault/ directory
 * @param {object} plugin - Plugin object with _path
 * @returns {Array<string>} - List of relative file paths
 */
export function getPluginVaultFiles(plugin) {
  const vaultDir = path.join(plugin._path, 'vault');

  if (!fs.existsSync(vaultDir)) {
    return [];
  }

  const files = [];

  function walkDir(dir, relativePath = '') {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.join(relativePath, entry.name);

      if (entry.isDirectory()) {
        walkDir(fullPath, relPath);
      } else {
        files.push(relPath);
      }
    }
  }

  walkDir(vaultDir);
  return files;
}

/**
 * Get plugins that have vault files
 * @param {object} options - { enabledOnly: boolean }
 * @returns {Promise<Array<{plugin: object, files: string[], enabled: boolean}>>}
 */
export async function getPluginsWithVaultFiles(options = {}) {
  const { enabledOnly = false } = options;
  const allPlugins = await discoverPlugins();
  const enabledPlugins = await getEnabledPlugins();
  const enabledNames = new Set(enabledPlugins.map(({ plugin }) => plugin.name));
  const result = [];

  for (const [name, plugin] of allPlugins) {
    if (enabledOnly && !enabledNames.has(name)) {
      continue;
    }
    const files = getPluginVaultFiles(plugin);
    if (files.length > 0) {
      result.push({ plugin, files, enabled: enabledNames.has(name) });
    }
  }

  return result;
}

/**
 * Sync vault files from enabled plugins to the user's vault
 * Creates directories as needed and copies files that don't exist
 * @param {object} options - { vaultPath, force, verbose }
 * @returns {Promise<{installed: string[], skipped: string[], errors: string[]}>}
 */
export async function syncPluginVaultFiles(options = {}) {
  const { vaultPath, force = false, verbose = false, enabledOnly = true, filesToUpdate = null } = options;

  const result = {
    installed: [],
    skipped: [],
    errors: []
  };

  const pluginsWithFiles = await getPluginsWithVaultFiles({ enabledOnly });
  let needsCssSnippet = false;

  for (const { plugin, files } of pluginsWithFiles) {
    const pluginVaultDir = path.join(plugin._path, 'vault');

    for (const relPath of files) {
      // If filesToUpdate is specified, only process files in that list
      if (filesToUpdate) {
        const shouldUpdate = filesToUpdate.some(f => f.plugin === plugin.name && f.file === relPath);
        if (!shouldUpdate) {
          continue;
        }
      }

      const srcPath = path.join(pluginVaultDir, relPath);
      const destPath = path.join(vaultPath, relPath);
      const destDir = path.dirname(destPath);

      try {
        // Check if this file uses cssclasses (needs CSS snippet)
        if (relPath.endsWith('.md')) {
          const content = fs.readFileSync(srcPath, 'utf8');
          if (content.includes('cssclasses:')) {
            needsCssSnippet = true;
          }
        }

        // Create destination directory if needed
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
          if (verbose) {
            console.log(`  Created directory: ${path.relative(vaultPath, destDir)}`);
          }
        }

        // Check if file already exists
        if (fs.existsSync(destPath) && !force) {
          result.skipped.push(`${plugin.name}:${relPath}`);
          continue;
        }

        // Copy file
        fs.copyFileSync(srcPath, destPath);
        result.installed.push(`${plugin.name}:${relPath}`);

        if (verbose) {
          console.log(`  Installed: ${relPath} (from ${plugin.name})`);
        }
      } catch (error) {
        result.errors.push(`${plugin.name}:${relPath}: ${error.message}`);
      }
    }
  }

  // If any plugin uses cssclasses, install the CSS snippet
  if (needsCssSnippet) {
    const cssSnippetSrc = path.join(PROJECT_ROOT, 'skeleton', '.obsidian', 'snippets', 'today.css');
    const cssSnippetDest = path.join(vaultPath, '.obsidian', 'snippets', 'today.css');

    if (fs.existsSync(cssSnippetSrc)) {
      try {
        const cssDir = path.dirname(cssSnippetDest);
        if (!fs.existsSync(cssDir)) {
          fs.mkdirSync(cssDir, { recursive: true });
          if (verbose) {
            console.log(`  Created directory: .obsidian/snippets`);
          }
        }

        if (!fs.existsSync(cssSnippetDest) || force) {
          fs.copyFileSync(cssSnippetSrc, cssSnippetDest);
          result.installed.push('skeleton:.obsidian/snippets/today.css');
          if (verbose) {
            console.log(`  Installed: .obsidian/snippets/today.css (CSS snippet for cssclasses)`);
          }
        } else {
          result.skipped.push('skeleton:.obsidian/snippets/today.css');
        }
      } catch (error) {
        result.errors.push(`skeleton:.obsidian/snippets/today.css: ${error.message}`);
      }
    }
  }

  // Install shared scripts from skeleton
  const scriptsSrc = path.join(PROJECT_ROOT, 'skeleton', 'scripts');
  const scriptsDest = path.join(vaultPath, 'scripts');

  if (fs.existsSync(scriptsSrc)) {
    try {
      if (!fs.existsSync(scriptsDest)) {
        fs.mkdirSync(scriptsDest, { recursive: true });
        if (verbose) {
          console.log(`  Created directory: scripts`);
        }
      }

      // Install all scripts from skeleton/scripts
      const scriptFiles = fs.readdirSync(scriptsSrc);
      for (const scriptFile of scriptFiles) {
        const srcPath = path.join(scriptsSrc, scriptFile);
        const destPath = path.join(scriptsDest, scriptFile);

        if (fs.statSync(srcPath).isFile()) {
          // If filesToUpdate is specified, only process skeleton files in that list
          if (filesToUpdate) {
            const shouldUpdate = filesToUpdate.some(f => f.plugin === 'skeleton' && f.file === `scripts/${scriptFile}`);
            if (!shouldUpdate) {
              continue;
            }
          }

          if (!fs.existsSync(destPath) || force) {
            fs.copyFileSync(srcPath, destPath);
            result.installed.push(`skeleton:scripts/${scriptFile}`);
            if (verbose) {
              console.log(`  Installed: scripts/${scriptFile}`);
            }
          } else {
            result.skipped.push(`skeleton:scripts/${scriptFile}`);
          }
        }
      }
    } catch (error) {
      result.errors.push(`skeleton:scripts: ${error.message}`);
    }
  }

  return result;
}

/**
 * Check which plugin vault files differ from installed versions
 * Used for upgrade notifications
 * @param {string} vaultPath - Path to user's vault
 * @returns {Promise<Array<{plugin: string, file: string, status: 'missing'|'modified'}>>}
 */
export async function checkPluginVaultFileChanges(vaultPath, options = {}) {
  const { enabledOnly = true } = options;
  const changes = [];
  const pluginsWithFiles = await getPluginsWithVaultFiles({ enabledOnly });
  let needsCssSnippet = false;

  for (const { plugin, files } of pluginsWithFiles) {
    const pluginVaultDir = path.join(plugin._path, 'vault');

    for (const relPath of files) {
      // Skip .gitkeep files - they're just for directory structure
      if (relPath.endsWith('.gitkeep')) {
        continue;
      }

      const srcPath = path.join(pluginVaultDir, relPath);
      const destPath = path.join(vaultPath, relPath);

      // Check if this file uses cssclasses
      if (relPath.endsWith('.md')) {
        const content = fs.readFileSync(srcPath, 'utf8');
        if (content.includes('cssclasses:')) {
          needsCssSnippet = true;
        }
      }

      if (!fs.existsSync(destPath)) {
        changes.push({
          plugin: plugin.name,
          file: relPath,
          status: 'missing'
        });
        continue;
      }

      // Compare file contents with smart similarity detection
      const srcContent = fs.readFileSync(srcPath, 'utf8');
      const destContent = fs.readFileSync(destPath, 'utf8');

      if (srcContent !== destContent) {
        // Check if files are similar enough to warrant an update offer
        if (shouldOfferUpdate(srcContent, destContent, relPath)) {
          changes.push({
            plugin: plugin.name,
            file: relPath,
            status: 'modified'
          });
        }
      }
    }
  }

  // Check CSS snippet if any plugin uses cssclasses
  if (needsCssSnippet) {
    const cssSnippetSrc = path.join(PROJECT_ROOT, 'skeleton', '.obsidian', 'snippets', 'today.css');
    const cssSnippetDest = path.join(vaultPath, '.obsidian', 'snippets', 'today.css');

    if (fs.existsSync(cssSnippetSrc)) {
      if (!fs.existsSync(cssSnippetDest)) {
        changes.push({
          plugin: 'skeleton',
          file: '.obsidian/snippets/today.css',
          status: 'missing'
        });
      } else {
        const srcContent = fs.readFileSync(cssSnippetSrc, 'utf8');
        const destContent = fs.readFileSync(cssSnippetDest, 'utf8');
        if (srcContent !== destContent) {
          changes.push({
            plugin: 'skeleton',
            file: '.obsidian/snippets/today.css',
            status: 'modified'
          });
        }
      }
    }
  }

  // Check shared scripts from skeleton
  const scriptsSrc = path.join(PROJECT_ROOT, 'skeleton', 'scripts');
  const scriptsDest = path.join(vaultPath, 'scripts');

  if (fs.existsSync(scriptsSrc)) {
    const scriptFiles = fs.readdirSync(scriptsSrc);
    for (const scriptFile of scriptFiles) {
      const srcPath = path.join(scriptsSrc, scriptFile);
      const destPath = path.join(scriptsDest, scriptFile);

      if (fs.statSync(srcPath).isFile()) {
        if (!fs.existsSync(destPath)) {
          changes.push({
            plugin: 'skeleton',
            file: `scripts/${scriptFile}`,
            status: 'missing'
          });
        } else {
          const srcContent = fs.readFileSync(srcPath, 'utf8');
          const destContent = fs.readFileSync(destPath, 'utf8');
          if (srcContent !== destContent) {
            // Use smart similarity detection for skeleton scripts too
            if (shouldOfferUpdate(srcContent, destContent, `scripts/${scriptFile}`)) {
              changes.push({
                plugin: 'skeleton',
                file: `scripts/${scriptFile}`,
                status: 'modified'
              });
            }
          }
        }
      }
    }
  }

  return changes;
}

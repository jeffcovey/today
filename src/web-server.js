#!/usr/bin/env node

import { sendPushover } from './pushover.js';
import {
  getPomodoroConfig, createPomodoroState, startPomodoro, holdInterval,
  startHeldInterval, skipInterval, pausePomodoro, resumePomodoro,
  remainingMs, isIntervalOver, nextInterval, intervalDescription,
  phaseLabel, phaseMinutes, PHASE_WORK, NUDGE_INTERVAL_MS, MAX_NUDGES
} from './pomodoro.js';
import { loadTimerState, writeTimerState } from './timer-state-store.js';
import { getRecentTimerDescriptions, renderRecentTimers } from './recent-timers.js';
import { INBOX_SESSION_MAX_HOURS, readInboxSession } from './inbox-session.js';
import {
  getCurrentFast, startFast, stopFast, updateFast, getLastFastEnd,
  getDefaultGoalHours, isValidGoalHours, toLocalInputValue
} from './fasting.js';
import express from 'express';
import session from 'express-session';
import Database from 'better-sqlite3';
import betterSqliteSessionStore from 'better-sqlite3-session-store';
import path from 'path';
import crypto from "crypto";
import { exec, execSync, execFileSync } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import fsSync from 'fs';
import {
  writeFileAtomicAsync,
  writeFileAtomicCASAsync
} from './fs-atomic.js';
import { marked } from 'marked';
import { gfmHeadingId, getHeadingList } from 'marked-gfm-heading-id';
import { markedHighlight } from 'marked-highlight';
import hljs from 'highlight.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { getDatabase } from './database-service.js';
import { replaceTagsWithEmojis } from './tag-emoji-mappings.js';
import { convertEmojisToIcons } from './emoji-mappings.js';
import { getMarkdownFileCache } from './markdown-file-cache.js';
import { getAbsoluteVaultPath, getAppDirectory, getConfig, getFocusPresets, getPublicBaseUrl, getVaultPath } from './config.js';
import { formatDate, formatDisplayDate, getDayName, getTodayDate } from './date-utils.js';
import { RECURRENCE_TERMINATOR_PATTERN, toggleTaskInLines } from './task-toggle.js';
import { EDITABLE_TASK_LINE, TASK_STATUSES, checkboxForStatus, closingDateToken, requestedTaskStatus, taskStatusOfLine } from './task-status.js';
import { isPluginConfigured, getPluginSources, getPlugin, applyPluginSettingsDefaults } from './plugin-loader.js';
import { createAiCommitMessageHandler } from './git-ai-commit-message-route.js';
import { claudeConfigEnvArgs, findRemoteSessionUrl, pageSessionName } from './claude-page-session.js';
import { runTrackCommand } from './track-command.js';
import {
  getDateComponents as getPlanDateComponents,
  getDailyPlanRelativePath,
  getPlanFileHierarchy,
  getPlanFilePath,
} from './plan-utils.js';
import {
  buildTasksQueryContext,
  runTasksFilterFunction,
  runTasksGroupFunction
} from './tasks-query-functions.js';
// Namespace import: js-yaml v5 is native ESM with no default export, so
// `import yaml from 'js-yaml'` throws at startup. Works on both v4 and v5.
import * as yaml from 'js-yaml';
import { parseFrontmatter } from './frontmatter.js';
import { VaultFileIndex } from './vault-file-index.js';
import { parse as parseToml } from 'smol-toml';
import {
  chatWithFile,
  chatWithDirectory,
  loadConversation,
  saveConversation,
  clearConversation,
  getChatProviderName,
  createChatTools,
  buildFileContext,
  buildMessages,
} from './ai-chat/index.js';
import { getNavbar, getThemeBootstrapScript, getDisplayMenuHtml, getToolLinksHtml, getSearchToggleHtml, getSearchFormHtml, getSearchRowHtml, THEME_COOKIE_NAME } from './web/navbar.js';
import { attachConsole, createConsoleLaunch, getConsoleConfig, originMatchesHost, CONSOLE_PATH, CONSOLE_SOCKET_PATH } from './web-console.js';
import { attachMcp, getMcpConfig, getOrCreateMcpToken, MCP_PATH, MCP_TOKEN_ENV } from './web-mcp.js';
import { getStoredThemeMode, setStoredThemeMode, isThemeMode, THEME_MODES,
  getStoredThemeName, setStoredThemeName, isThemeName, readWebPreferences } from './web-preferences.js';
import { listThemes, getThemeStylesheet, BUILT_IN_THEME_ID } from './web/themes.js';
import { readVaultQuotes, readVaultLinks } from './vault-app-files.js';
import { createSaveHandler } from './save-route.js';
import { listPlanSummaries, savePlanSummary, savePlanPriorities, PLAN_TYPE_ORDER } from './plan-summaries.js';
import { getPlanStatusBadge, PLAN_STATUS_BADGES } from './plan-summary-status.js';
import { parseCreatedAfterDate, sortCreatedGroups } from './tasks-query-created.js';
import { parseSortLine, sortTasks } from './tasks-query-sort.js';
import {
  collapseRoutineTasks,
  currentHHMM,
  getActiveRoutines,
  getRoutineInfoMapForDate,
  isRoutinePath,
  routineTaskFilePath
} from './routine-collapse.js';
import { extractMostRecentNowEntry } from './now-updates-utils.js';
import { normalizeUrlPath } from './url-path.js';
import { containsDynamicContent, markDynamic } from './dynamic-content.js';
import { DeferredBlockRegistry, deferredBlockPlaceholder, DEFERRED_BLOCK_ENDPOINT } from './deferred-blocks.js';
import { interpolateTemplate } from './template-interpolation.js';
import { getVaultScriptMoment } from './vault-script-moment.js';
import { readTasks, withLazyTasks } from './dataview-tasks.js';
import { isPostponable, postponeTaskLine } from './task-postpone.js';
import { injectRoleReplyForms, saveRoleReply, ROLE_REPLY_ENDPOINT } from '../plugins/roles/web-reply.js';
import { roleBlocksToCards } from '../plugins/roles/web-cards.js';
import { collapseCompletedToday, taskCountAttr } from './completed-today.js';
import { CANCELLED_CHECKBOX_ATTRS, enableTaskCheckboxes, isCancelledTaskLine, markTaskListItems } from './task-checkboxes.js';
import { getProjectsDueForReview } from './projects.js';
import { pullVault } from './git-pull.js';
import { warmRequestAllowed, WARM_TOKEN_HEADER } from './cache-warm-auth.js';
import { configuredToken as trmnlToken, trmnlTarget, TRMNL_PREFIX } from './trmnl-access.js';
import {
  formatInlineDataviewValue,
  generateTableOfContentsHtml,
  renderTableOfContentsCodeBlocks,
  resolveDataviewPath,
} from './markdown-rendering.js';

// Configure marked extensions
marked.use(gfmHeadingId());
marked.use(markedHighlight({
  langPrefix: 'hljs language-',
  highlight(code, lang) {
    const language = hljs.getLanguage(lang) ? lang : 'plaintext';
    return hljs.highlight(code, { language }).value;
  }
}));
registerLinkRenderer();

// Override checkbox renderer to make checkboxes enabled (not disabled by default)
marked.use({
  renderer: {
    checkbox({ checked }) {
      return `<input type="checkbox" class="task-checkbox"${checked ? ' checked' : ''}> `;
    }
  }
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Cache-busting version stamp for /static URLs. Computed once at startup
// from the git HEAD short sha so each deploy invalidates browser caches
// even though express.static still sends a long max-age. Falls back to a
// boot timestamp if git is unavailable (eg. detached source dir).
const STATIC_VERSION = (() => {
  const git = (args) => execSync(`git ${args}`, {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  try {
    const head = git('rev-parse --short HEAD');
    // A dirty tree means someone is editing this checkout in place, and the
    // sha alone would pin every browser to whatever was last committed — the
    // stylesheet changes and nobody sees it. Stamp those with the boot time,
    // so a restart is enough. A clean tree still gets the plain sha, so a
    // deployed version is stable and shared across visitors.
    const dirty = git('status --porcelain --untracked-files=no');
    if (dirty) return `${head || 'dev'}-${Date.now().toString(36)}`;
    return head || Date.now().toString(36);
  } catch {
    return Date.now().toString(36);
  }
})();

// Debug logging - set DEBUG=true in environment to enable verbose logging
const DEBUG = process.env.DEBUG === 'true';
const debug = (...args) => DEBUG && console.log('[DEBUG]', ...args);

// Web server only needs read-only access, disable auto-sync for faster startup
const getReadOnlyDatabase = () => getDatabase('.data/today.db', { autoSync: false });

const app = express();
const PORT = process.env.WEB_PORT || 3000;
app.set("trust proxy", 1);
const VAULT_PATH = getAbsoluteVaultPath();
const TEMPLATES_PATH = path.join(__dirname, 'web', 'templates');

// Template system - loads HTML templates from files
const templateCache = new Map();

async function loadTemplate(name) {
  // In development, always reload from disk for hot reloading
  // In production, cache templates
  const isDev = process.env.NODE_ENV !== 'production';

  if (!isDev && templateCache.has(name)) {
    return templateCache.get(name);
  }

  const templatePath = path.join(TEMPLATES_PATH, `${name}.html`);
  try {
    const content = await fs.readFile(templatePath, 'utf8');
    if (!isDev) {
      templateCache.set(name, content);
    }
    return content;
  } catch (error) {
    debug(`Template not found: ${name}`, error.message);
    return null;
  }
}

function renderTemplate(template, data = {}) {
  const templateData = {
    displayMenu: getDisplayMenuHtml(),
    navbarSearch: `${getToolLinksHtml()}
      ${getSearchToggleHtml()}
      ${getSearchFormHtml()}`,
    navbarSearchRow: getSearchRowHtml(),
    themeBootstrapScript: getThemeBootstrapScript(),
    staticVersion: STATIC_VERSION,
    ...data,
  };
  return interpolateTemplate(template, templateData);
}

// HTML-escape a string to prevent XSS when interpolating user data into templates
function escapeHtmlEntities(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Render a user-facing error page using the error.html template
async function renderError(errorCode, errorMessage) {
  const template = await loadTemplate('error');
  if (!template) {
    return `<html lang="en"><body><h1>${errorCode}</h1><p>${errorMessage}</p></body></html>`;
  }
  return renderTemplate(template, { errorCode: String(errorCode), errorMessage });
}

// Track pending markdown regenerations
const pendingMarkdownUpdates = new Map();
const MARKDOWN_UPDATE_DELAY = 3000; // 3 seconds

// Function to regenerate markdown file sections
async function regenerateMarkdownSections(filePath) {
  try {
    debug(`Regenerating markdown sections for: ${filePath}`);
    const { execSync } = await import('child_process');
    
    // Run the tasks sync command to regenerate the markdown
    execSync('bin/tasks sync --quick', {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      stdio: 'pipe'
    });
    
    debug(`Markdown sections regenerated for: ${filePath}`);
  } catch (error) {
    debug(`Failed to regenerate markdown for ${filePath}:`, error.message);
  }
}

// Debounced markdown update
function scheduleMarkdownUpdate(filePath) {
  // Clear any existing timeout for this file
  if (pendingMarkdownUpdates.has(filePath)) {
    clearTimeout(pendingMarkdownUpdates.get(filePath));
  }
  
  // Schedule a new update
  const timeoutId = setTimeout(() => {
    pendingMarkdownUpdates.delete(filePath);
    regenerateMarkdownSections(filePath);
  }, MARKDOWN_UPDATE_DELAY);
  
  pendingMarkdownUpdates.set(filePath, timeoutId);
  debug(`Scheduled markdown update for ${filePath} in ${MARKDOWN_UPDATE_DELAY}ms`);
}

// Cache for rendered Markdown
const renderCache = new Map();
// Sources of the query blocks left as placeholders in cached page shells
const deferredBlocks = new DeferredBlockRegistry();
const fileStatsCache = new Map();
const CACHE_MAX_SIZE = 100; // Maximum number of cached files
const CACHE_TTL = 60 * 60 * 1000; // 1 hour TTL for cache entries
// Bump when rendered HTML or the head bootstrap changes.
// 2: the head gained the <link> to /theme.css.
const HTML_CACHE_RENDER_VERSION = 3;

// Disk-based HTML cache (persists across server restarts)
const DISK_CACHE_DIR = path.join(__dirname, '..', '.data', 'html-cache');

/**
 * Resolve and validate disk cache paths for a given URL path.
 * Returns null when the resolved path would escape DISK_CACHE_DIR (path traversal guard).
 */
function getDiskCachePaths(urlPath) {
  const safePath = urlPath.startsWith('/') ? urlPath.slice(1) : urlPath;
  // Normalise to remove any ".." segments before joining with DISK_CACHE_DIR
  const normalised = path.normalize(safePath);
  const htmlPath = path.join(DISK_CACHE_DIR, normalised + '.html');
  const metaPath = path.join(DISK_CACHE_DIR, normalised + '.meta.json');
  // Reject any path that escapes the cache directory or equals it (must be a file inside it).
  // Both derived paths share the same normalised prefix so checking htmlPath is sufficient,
  // but we verify metaPath as well for defence in depth.
  const cachePrefix = DISK_CACHE_DIR + path.sep;
  if (!htmlPath.startsWith(cachePrefix) || !metaPath.startsWith(cachePrefix)) {
    return null;
  }
  return { html: htmlPath, meta: metaPath };
}

async function readFromDiskCache(urlPath, sourceMtime, consoleEnabled = false) {
  const paths = getDiskCachePaths(urlPath);
  if (!paths) return null;
  const { html: htmlPath, meta: metaPath } = paths;
  try {
    const metaRaw = await fs.readFile(metaPath, 'utf-8');
    const meta = JSON.parse(metaRaw);
    if (meta.mtime !== sourceMtime ||
        meta.renderVersion !== HTML_CACHE_RENDER_VERSION ||
        // The page bakes in ?v=STATIC_VERSION; a page cached before a deploy
        // would keep loading the old common.js and style.css.
        meta.staticVersion !== STATIC_VERSION ||
        meta.consoleEnabled !== consoleEnabled) return null;
    const html = await fs.readFile(htmlPath, 'utf-8');
    return html;
  } catch {
    return null;
  }
}

async function writeToDiskCache(urlPath, html, sourceMtime, consoleEnabled = false) {
  const paths = getDiskCachePaths(urlPath);
  if (!paths) return;
  const { html: htmlPath, meta: metaPath } = paths;
  try {
    await fs.mkdir(path.dirname(htmlPath), { recursive: true });
    await fs.writeFile(htmlPath, html, 'utf-8');
    await fs.writeFile(metaPath, JSON.stringify({
      mtime: sourceMtime,
      renderVersion: HTML_CACHE_RENDER_VERSION,
      staticVersion: STATIC_VERSION,
      consoleEnabled,
      timestamp: Date.now()
    }), 'utf-8');
  } catch (err) {
    debug('Failed to write disk cache:', err.message);
  }
}

async function deleteDiskCache(urlPath) {
  const paths = getDiskCachePaths(urlPath);
  if (!paths) return;
  const { html: htmlPath, meta: metaPath } = paths;
  try { await fs.unlink(htmlPath); } catch { /* ignore */ }
  try { await fs.unlink(metaPath); } catch { /* ignore */ }
}

// Middleware for parsing JSON and URL-encoded bodies
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Set up SQLite session store
const SQLiteStore = betterSqliteSessionStore(session);
const sessionDb = new Database(path.join(__dirname, '..', '.data', 'sessions.db'));
// Drop any legacy `sessions` table left over from connect-sqlite3, whose
// schema used an `expired` column instead of `expire`. Safe to drop — it
// just forces a one-time re-login after the upgrade.
{
  const legacy = sessionDb
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
    .get();
  if (legacy) {
    const hasExpire = sessionDb
      .prepare("PRAGMA table_info(sessions)")
      .all()
      .some(col => col.name === 'expire');
    if (!hasExpire) sessionDb.exec('DROP TABLE sessions');
  }
}

// Session middleware - must come before auth. Kept as a value so the console's
// WebSocket upgrade can run it on its request too.
const sessionParser = session({
  store: new SQLiteStore({
    client: sessionDb,
    expired: {
      clear: true,
      intervalMs: 15 * 60 * 1000
    }
  }),
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production'
  }
});
app.use(sessionParser);

// Authentication credentials
const validUser = process.env.WEB_USER || "admin";

// Password: use env var, or generate and store encrypted
function getOrCreatePassword() {
  if (process.env.WEB_PASSWORD) {
    return process.env.WEB_PASSWORD;
  }

  // Generate a secure random password
  const newPassword = crypto.randomBytes(24).toString('base64');

  // Store encrypted using dotenvx
  try {
    execSync(`npx dotenvx set WEB_PASSWORD "${newPassword}"`, {
      cwd: path.join(__dirname, '..'),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    console.log('Generated new web password (encrypted in .env)');
  } catch (error) {
    console.error('Warning: Could not save password to .env:', error.message);
  }

  return newPassword;
}

const validPassword = getOrCreatePassword();

// A logged-in session, or a Bearer token for devices that can only set HTTP
// headers. Shared with the console's WebSocket upgrade.
function isAuthenticatedRequest(req) {
  if (req.session && req.session.authenticated) return true;
  // Set only by the /trmnl handler below, for a GET or HEAD with the token
  if (req.trmnlAuthorized && (req.method === 'GET' || req.method === 'HEAD')) return true;
  const authHeader = req.headers.authorization;
  return Boolean(authHeader && authHeader.startsWith('Bearer ') && authHeader.slice(7) === validPassword);
}

function sessionAuth(req, res, next) {
  if (req.path === "/auth/login" || req.path === "/auth/logout") return next();
  if (isAuthenticatedRequest(req)) return next();
  // Don't save static asset requests as return URL
  if (!req.path.match(/\.(ico|png|jpg|jpeg|gif|css|js|woff|woff2|ttf|svg)$/)) {
    req.session.returnTo = req.originalUrl;
  }
  res.redirect("/auth/login");
}

// Publish the stored theme to the browser on every page response, including
// the login page. The head script reads this cookie before first paint, so a
// device that has never been here still opens in the chosen theme. It is
// deliberately not httpOnly: the page's own script has to read it.
const THEME_COOKIE_MAX_AGE = 365 * 24 * 60 * 60 * 1000;
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  try {
    res.cookie(THEME_COOKIE_NAME, await getStoredThemeMode(), {
      path: '/',
      sameSite: 'lax',
      httpOnly: false,
      maxAge: THEME_COOKIE_MAX_AGE
    });
  } catch (error) {
    // A preference we can't read is not worth failing a page load over; the
    // browser falls back to its own last known theme.
    debug('Could not publish theme cookie:', error.message);
  }
  next();
});

app.get("/auth/login", async (req, res) => {
  if (req.session && req.session.authenticated) return res.redirect("/");
  const template = await loadTemplate('login');
  if (template) {
    res.send(renderTemplate(template));
  } else {
    // Fallback if template not found
    res.send('<h1>Login</h1><form method="POST"><input name="username" placeholder="Username" required><input type="password" name="password" placeholder="Password" required><button>Login</button></form>');
  }
});

app.post("/auth/login", express.urlencoded({extended:true}), (req,res) => {
  if (req.body.username === validUser && req.body.password === validPassword) {
    req.session.authenticated = true;
    req.session.save(() => res.redirect(req.session.returnTo || "/"));
  } else res.redirect("/auth/login");
});

app.get("/auth/logout", (req,res) => req.session.destroy(() => res.redirect("/auth/login")));

const authMiddleware = sessionAuth;
app.use('/static', express.static(path.join(__dirname, 'web', 'public'), { maxAge: '1d' }));

// TRMNL can't log in, so /trmnl/<TRMNL_TOKEN>/<path> serves /<path> read-only
// (src/trmnl-access.js). Anything else under /trmnl/ is a 404.
app.use(TRMNL_PREFIX, (req, res, next) => {
  const target = trmnlTarget(req.method, req.url, trmnlToken());
  if (!target) return res.status(404).type('text/plain').send('Not found');
  req.url = target;
  req.originalUrl = target;
  req.trmnlAuthorized = true;
  app.handle(req, res, next);
});

// The chosen palette, as a stylesheet. Public, like /static, because the
// login page wears it too.
//
// The URL carries no ?v= cache-buster on purpose: rendered pages are cached
// to disk, so a versioned URL baked into the markup would freeze whichever
// palette was current when the page was rendered -- the same reason the theme
// mode travels as a cookie rather than as an attribute in the markup. Instead
// it revalidates on every load and answers 304 with no body unless the
// palette has actually changed.
app.get('/theme.css', async (req, res) => {
  res.type('text/css');
  res.set('Cache-Control', 'no-cache');
  let css = '';
  try {
    ({ css } = await getThemeStylesheet(getAbsoluteVaultPath(), await getStoredThemeName(), getAppDirectory()));
  } catch (error) {
    // A palette we can't read is not worth failing a page load over; the
    // built-in one is always underneath.
    debug('Could not render theme stylesheet:', error.message);
  }
  const etag = `W/"${crypto.createHash('sha1').update(css).digest('base64')}"`;
  res.set('ETag', etag);
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.send(css);
});

// Read and change the shared theme. The browser applies the change itself and
// tells the server, so one device's choice reaches the others on their next
// page load.
app.get('/api/theme', authMiddleware, async (req, res) => {
  try {
    const { themeMode, themeName } = await readWebPreferences();
    res.json({ success: true, mode: themeMode, name: themeName });
  } catch (error) {
    console.error('Error reading theme preference:', error);
    res.status(500).json({ success: false, message: 'Failed to read theme' });
  }
});

// The palettes on offer: the built-in one plus whatever the vault holds. The
// display menu asks for this rather than having it rendered into the page,
// because pages are cached to disk and the list would go stale there.
app.get('/api/themes', authMiddleware, async (req, res) => {
  try {
    const { themeName } = await readWebPreferences();
    const themes = await listThemes(getAbsoluteVaultPath(), getAppDirectory());
    res.json({
      success: true,
      themes,
      selected: themes.some((theme) => theme.id === themeName) ? themeName : BUILT_IN_THEME_ID
    });
  } catch (error) {
    console.error('Error listing themes:', error);
    res.status(500).json({ success: false, message: 'Failed to list themes' });
  }
});

// ── The calm panel's quotes and links ──────────────────────────────────────
// Both live in the vault, under the app directory, because they are the
// user's own to write rather than lists shipped with the app. Both are
// fetched by the page rather than rendered into it: this markup is cached to
// disk, so anything baked in would outlive the next edit of the file.
// Reading and parsing them is in src/vault-app-files.js.

// One quote, chosen by the page. The index comes from the client because it is
// the client that knows which photograph is up — the two turn over together —
// and because this markup is cached to disk, so the server cannot bake it in.
app.get('/api/quote', authMiddleware, async (req, res) => {
  try {
    const { value: quotes } = await readVaultQuotes(VAULT_PATH, getAppDirectory());
    if (quotes.length === 0) return res.json({ success: true, count: 0 });
    const asked = Number.parseInt(req.query.index, 10);
    const index = Number.isFinite(asked)
      ? ((asked % quotes.length) + quotes.length) % quotes.length
      : Math.floor(Math.random() * quotes.length);
    res.json({ success: true, count: quotes.length, ...quotes[index] });
  } catch (error) {
    console.error('Error reading the vault quotes:', error);
    res.status(500).json({ success: false, message: 'Failed to read quotes' });
  }
});

// The links across the top of the panel. Unlike the quote this is the whole
// file every time, so it revalidates instead: the stamp the reader hands back
// moves only when the file does, which makes the repeat cost of a page load
// one stat and a 304 with no body.
app.get('/api/links', authMiddleware, async (req, res) => {
  try {
    const { value: links, stamp } = await readVaultLinks(VAULT_PATH, getAppDirectory());
    res.set('Cache-Control', 'no-cache');
    const etag = `W/"links:${stamp}"`;
    res.set('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.json({ success: true, links });
  } catch (error) {
    console.error('Error reading the vault links:', error);
    res.status(500).json({ success: false, message: 'Failed to read links' });
  }
});

// ── Today's diary and plan, without a date in the URL ───────────────────────
// The calm panel links here instead of to a dated path. Its markup is cached
// to disk, so a link with today's date baked into it would still be pointing
// at Sunday's file on Monday; resolving the date per request is what keeps
// them honest. Under /_today/ rather than /diary/today so they cannot shadow
// a vault file of that name.
app.get('/_today/diary', authMiddleware, (req, res) => {
  res.redirect(`/diary/${getTodayDate(getConfiguredTimezone())}.md`);
});

app.get('/_today/plan', authMiddleware, (req, res) => {
  res.redirect(`/${getDailyPlanRelativePath(getTodayDate(getConfiguredTimezone()))}`);
});

app.post('/api/theme', authMiddleware, express.json(), async (req, res) => {
  const { mode, name } = req.body || {};
  // Either may be sent on its own: the menu has a control for each.
  if (mode !== undefined && !isThemeMode(mode)) {
    return res.status(400).json({
      success: false,
      message: `Theme must be one of: ${THEME_MODES.join(', ')}`
    });
  }
  if (name !== undefined && !isThemeName(name)) {
    return res.status(400).json({ success: false, message: 'Unknown palette' });
  }
  if (mode === undefined && name === undefined) {
    return res.status(400).json({ success: false, message: 'Nothing to change' });
  }
  try {
    if (name !== undefined) {
      const themes = await listThemes(getAbsoluteVaultPath(), getAppDirectory());
      if (!themes.some((theme) => theme.id === name)) {
        return res.status(400).json({ success: false, message: `No such palette: ${name}` });
      }
      await setStoredThemeName(name);
    }
    if (mode !== undefined) {
      await setStoredThemeMode(mode);
      res.cookie(THEME_COOKIE_NAME, mode, {
        path: '/',
        sameSite: 'lax',
        httpOnly: false,
        maxAge: THEME_COOKIE_MAX_AGE
      });
    }
    const { themeMode, themeName } = await readWebPreferences();
    res.json({ success: true, mode: themeMode, name: themeName });
  } catch (error) {
    console.error('Error saving theme preference:', error);
    res.status(500).json({ success: false, message: 'Failed to save theme' });
  }
});

// MDBootstrap and custom styles (CSS moved to web/public/css/style.css)
const pageStyle = `
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${getThemeBootstrapScript()}
<!-- Font Awesome -->
<link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" rel="stylesheet"/>
<!-- Google Fonts -->
<link href="https://fonts.googleapis.com/css?family=Roboto:300,400,500,700&display=swap" rel="stylesheet"/>
<!-- MDB -->
<link href="https://cdnjs.cloudflare.com/ajax/libs/mdb-ui-kit/7.1.0/mdb.min.css" rel="stylesheet"/>
<!-- Highlight.js theme for code blocks -->
<link href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.11.1/styles/github-dark.min.css" rel="stylesheet"/>
<!-- Custom styles -->
<link href="/static/css/style.css?v=${STATIC_VERSION}" rel="stylesheet"/>
<!-- The chosen palette, last so it wins -->
<link href="/theme.css" rel="stylesheet"/>
`;

// Common scripts for all pages
const pageScripts = `
<script type="text/javascript" src="https://cdnjs.cloudflare.com/ajax/libs/mdb-ui-kit/7.1.0/mdb.umd.min.js"></script>
<script src="/static/js/common.js?v=${STATIC_VERSION}"></script>
`;

// Scripts for pages with chat (includes marked.js for markdown)
const pageScriptsWithMarked = `
<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
${pageScripts}
`;

// Helper to get breadcrumb navigation
function getBreadcrumb(filePath) {
  const parts = filePath.split('/').filter(Boolean);
  let currentPath = '';
  const links = ['<a href="/">Home</a>'];

  for (const part of parts) {
    currentPath += '/' + part;
    links.push(`<a href="${currentPath}">${part}</a>`);
  }

  return links.join(' / ');
}

// Helper to get AI assistant chat panel
function claudeSessionEnabled() {
  return getConsoleConfig().enabled && (getConfig('ai')?.interactive_provider || 'anthropic') === 'anthropic';
}

function getAIAssistantPanel(placeholderText = 'Ask me anything...', urlPath = '', consoleEnabled = false) {
  const urlPathAttr = urlPath ? ` data-url-path="${urlPath.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"` : '';
  const sessionToggleBtn = (urlPath && consoleEnabled)
    ? `\n        <button class="btn btn-sm btn-outline-light ms-2 py-0 px-2" id="claudeSessionToggleBtn" onclick="event.stopPropagation();toggleClaudeSessionMode()" title="Talk about this page with a Claude Code session"><i class="fas fa-terminal me-1"></i><span class="claude-session-toggle-label">Claude&nbsp;Session</span></button>`
    : '';
  return `
    <div class="ai-assistant-wrapper" id="aiAssistantWrapper"${urlPathAttr}>
    <div class="card shadow-sm">
      <div class="card-header bg-primary d-flex align-items-center" id="aiAssistantHeader">
        <i class="fas fa-robot me-2"></i>
        <span>AI Assistant</span>${sessionToggleBtn}
        <button class="toggle-btn desktop-only ms-auto" onclick="toggleAIAssistant()" title="Collapse">
          <i class="fas fa-chevron-right" id="toggleIcon"></i>
        </button>
      </div>${sessionToggleBtn ? `
      <a class="claude-remote-link d-none" id="claudeRemoteLink" href="#" target="_blank" rel="noopener" title="Open this page's Claude session in Claude Code">
        <i class="fas fa-up-right-from-square me-1"></i>Open session in Claude Code
      </a>` : ''}
      <div class="chat-container" id="chatContainer">
        <div class="chat-messages" id="chatMessages">
          <div class="text-center text-muted p-3">
            <small>${placeholderText}</small>
          </div>
        </div>
        <div class="chat-input-area">
          <div class="input-group">
            <textarea
              class="form-control"
              id="chatInput"
              placeholder="Type your message or /clear to reset..."
              rows="4"
              onkeypress="if(event.key==='Enter' && !event.shiftKey){event.preventDefault();sendMessage()}"></textarea>
            <button class="btn btn-primary" onclick="sendMessage()" aria-label="Send message">
              <i class="fas fa-paper-plane"></i>
            </button>
          </div>
        </div>
      </div>
      <div class="claude-session-container d-none" id="claudeSessionContainer">
        <div class="claude-session-loading" id="claudeSessionLoading">
          <i class="fas fa-spinner fa-spin me-2"></i>Starting Claude session…
        </div>
        <iframe id="claudeSessionIframe" class="claude-session-iframe d-none" src="" allow="same-origin" title="Claude Code session"></iframe>
      </div>
    </div>
    </div>`;
}

// Helper to get floating toggle button
function getFloatingToggleBtn() {
  return `<button class="floating-toggle-btn" onclick="toggleAIAssistant()" title="Show AI Assistant">
        <i class="fas fa-robot"></i>
      </button>`;
}

// Recent timer descriptions for the idle focus card, newest first. Only
// looked up when no timer is running, since only the idle card shows them.
function getRecentTimersFor(timer) {
  if (timer) return [];
  try {
    return getRecentTimerDescriptions(getDatabase());
  } catch (error) {
    console.error('Could not read recent timers:', error.message);
    return [];
  }
}

// Helper to get timer widget (active or idle state)
function getTimerWidget(timer, recentTimers = []) {
  if (timer) {
    return timerCard({
      key: 'focus',
      classes: 'family-time',
      extraClass: 'timer-card-grow',
      attrs: ` data-timer-start="${timer.startTimeISO}"`,
      emoji: EMOJI_FOCUS,
      title: timer.description,
      clock: `<span class="timer-duration">${timer.duration}</span>`,
      detail: `
            <a href="#" id="stopTimerBtn" data-timer-action="stop" onclick="
            const btn = this;
            const icon = btn.querySelector('i');
            const text = btn.querySelector('.btn-text');
            btn.disabled = true;
            btn.style.pointerEvents = 'none';
            icon.className = 'fas fa-spinner fa-spin';
            text.textContent = ' Stopping...';
            fetch('/api/track/stop', {method: 'POST'}).then(() => location.reload()).catch(() => {
              btn.disabled = false;
              btn.style.pointerEvents = 'auto';
              icon.className = 'fas fa-stop';
              text.textContent = ' Stop';
            });
            return false;" class="btn btn-sm btn-outline-dark">
            <i class="fas fa-stop"></i><span class="btn-text"> Stop</span>
          </a>`
    });
  } else {
    return timerCard({
      key: 'focus',
      classes: 'family-time',
      extraClass: 'timer-card-tight',
      emoji: EMOJI_FOCUS,
      title: 'Track',
      detail: `
        <div class="input-group">
          <input type="text" class="form-control" id="timerDescription" placeholder="What are you working on? (include #topic/tags)" onkeypress="if(event.key==='Enter'){event.preventDefault();document.getElementById('startTimerBtn').click();}">
            <button class="btn btn-primary" id="startTimerBtn" data-timer-action="start" onclick="
              const btn = this;
              const icon = btn.querySelector('i');
              const text = btn.querySelector('.btn-text');
              const desc = document.getElementById('timerDescription').value;
              if (!desc.trim()) return;
              const recents = document.querySelectorAll('.timer-recent');
              btn.disabled = true;
              recents.forEach(b => { b.disabled = true; });
              icon.className = 'fas fa-spinner fa-spin';
              text.textContent = ' Starting...';
              fetch('/api/track/start', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({description: desc})}).then(() => location.reload()).catch(() => {
                btn.disabled = false;
                recents.forEach(b => { b.disabled = false; });
                icon.className = 'fas fa-play';
                text.textContent = ' Start';
              })">
              <i class="fas fa-play"></i><span class="btn-text"> Start</span>
            </button>
          </div>${renderRecentTimers(recentTimers)}`
    });
  }
}

// Get configured timezone
function getConfiguredTimezone() {
  return getConfig('timezone') || 'America/New_York';
}

function isCollapseRoutinesEnabled() {
  return getConfig('task_display.collapse_routines') === true;
}

function getActiveRoutinesNow(db, today) {
  return getActiveRoutines(db, {
    today,
    hhmm: currentHHMM(getConfiguredTimezone()),
    vaultPath: getVaultPath()
  });
}

// Helper function to get current time tracking timer info
async function getCurrentTimer() {
  const timerFile = path.join(VAULT_PATH, 'logs', 'time-tracking', 'current-timer.md');
  const timezone = getConfiguredTimezone();

  try {
    const content = await fs.readFile(timerFile, 'utf8');
    const trimmed = content.trim();

    // If file is empty, no timer running
    if (!trimmed) {
      return null;
    }

    const lines = trimmed.split('\n');

    if (lines.length < 2) {
      return null;
    }

    const description = lines[0];
    const startTime = lines[1];

    // Calculate duration
    const start = new Date(startTime);
    const now = new Date();
    const durationMs = now - start;
    const hours = Math.floor(durationMs / (1000 * 60 * 60));
    const minutes = Math.floor((durationMs % (1000 * 60 * 60)) / (1000 * 60));

    // Format start time in configured timezone
    const formattedStart = start.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: timezone
    });

    return {
      description,
      startTime: formattedStart,
      startTimeISO: startTime,
      duration: hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
    };
  } catch (error) {
    // No timer running or file doesn't exist
    return null;
  }
}

// Task Timer functions
async function getTodayTaskTimerItems() {
  const db = getDatabase();
  const collapseRoutines = isCollapseRoutinesEnabled();
  const today = collapseRoutines ? getTodayDate(getConfiguredTimezone()) : getTodayDate();

  const tasks = db.prepare(`
    SELECT id, title, priority, source, metadata
    FROM tasks
    WHERE status = 'open'
      AND (due_date <= ? OR json_extract(metadata, '$.scheduled_date') <= ?)
    ORDER BY
      CASE priority
        WHEN 'highest' THEN 1
        WHEN 'high' THEN 2
        WHEN 'medium' THEN 3
        WHEN 'low' THEN 4
        WHEN 'lowest' THEN 5
        ELSE 6
      END,
      due_date NULLS LAST
  `).all(today, today);

  const habits = db.prepare(`
    SELECT habit_id, title, category, source, metadata
    FROM habits
    WHERE date = ?
      AND status = 'pending'
      AND (goal_type IS NULL OR goal_type != 'limit')
      AND COALESCE(json_extract(metadata, '$.paused'), 0) = 0
      AND (json_extract(metadata, '$.recurrence') IS NULL
           OR json_extract(metadata, '$.recurrence') = 'daily')
    ORDER BY category, title
  `).all(today);

  const projects = getProjectsDueForReview(db, today);

  // Filter out tasks from excluded files (vault-relative paths)
  const excludeFiles = getConfig('task_timer.exclude_files') || [];
  const vaultPrefix = getVaultPath() + '/';
  let filteredTasks = excludeFiles.length > 0
    ? tasks.filter(task => !excludeFiles.some(f => task.id.includes(vaultPrefix + f)))
    : tasks;

  // Filter out habits with excluded habit IDs
  const excludeHabits = getConfig('task_timer.exclude_habits') || [];
  let filteredHabits = excludeHabits.length > 0
    ? habits.filter(habit => !excludeHabits.includes(habit.habit_id))
    : habits;

  const items = [];

  // Each routine becomes one item linking to its file, replacing its steps and its habit entry
  if (collapseRoutines) {
    const routineInfo = getRoutineInfoMapForDate(db, today);
    filteredTasks = filteredTasks.filter(task => !isRoutinePath(routineTaskFilePath(task, getVaultPath()), routineInfo));
    filteredHabits = filteredHabits.filter(habit => {
      if (!String(habit.source || '').startsWith('markdown-routines/')) return true;
      try {
        const metadata = habit.metadata ? JSON.parse(habit.metadata) : {};
        return !isRoutinePath(metadata.file_path, routineInfo);
      } catch {
        return true;
      }
    });

    for (const routine of getActiveRoutinesNow(db, today)) {
      if (excludeFiles.includes(routine.filePath)) continue;
      items.push({
        id: `routine-${routine.filePath}`,
        type: 'routine',
        title: routine.title,
        displayText: `${routine.title} (${routine.remainingSteps} remaining)`,
        canComplete: false,
        routineFile: routine.filePath,
        linkUrl: `/${routine.filePath}`
      });
    }
  }

  // Add tasks with completion capability
  for (const task of filteredTasks) {
    const emoji = {
      'highest': '🔺',
      'high': '⏫',
      'medium': '🔼',
      'low': '🔽',
      'lowest': '⏬'
    }[task.priority] || '';

    // Parse task ID to get file path and line number for toggle
    // Format: markdown-tasks/local:vault/path/file.md:lineNumber
    let toggleData = null;
    if (task.source === 'markdown-tasks/local') {
      const match = task.id.match(/^markdown-tasks\/local:vault\/(.+):(\d+)$/);
      if (match) {
        toggleData = { filePath: match[1], lineNumber: parseInt(match[2]), completed: true };
      }
    }

    items.push({
      id: `task-${task.id}`,
      type: 'task',
      title: task.title,
      displayText: `${emoji} ${task.title}`,
      canComplete: task.source === 'markdown-tasks/local' && !!toggleData,
      toggleData,
      linkUrl: task.source === 'markdown-tasks/local' ? `/task/${task.id}` : null
    });
  }

  // Add habits with completion capability
  for (const habit of filteredHabits) {
    items.push({
      id: `habit-${habit.habit_id}`,
      type: 'habit',
      title: habit.title,
      displayText: habit.title + (habit.category ? ` (${habit.category})` : ''),
      canComplete: true,
      linkUrl: null
    });
  }

  // Add projects (cannot be completed, but can link to)
  for (const project of projects) {
    const emoji = {
      'highest': '🔺',
      'high': '⏫',
      'medium': '🔼',
      'low': '🔽',
      'lowest': '⏬'
    }[project.priority] || '';

    const daysSince = project.days_since != null ? Math.floor(project.days_since) : null;
    const reviewNote = daysSince != null ? `(${daysSince}d since review)` : '(never reviewed)';

    items.push({
      id: `project-${project.id}`,
      type: 'project',
      title: project.title,
      displayText: `${emoji} ${project.title} ${reviewNote}`,
      canComplete: false,
      linkUrl: project.id.startsWith('markdown-projects/local:') ?
        `/${project.id.replace('markdown-projects/local:' + vaultPrefix, '')}` : null
    });
  }

  // Deduplicate items by ID (e.g., habits with same habit_id from multiple sources)
  const seenItemIds = new Set();
  const dedupedItems = items.filter(item => {
    if (seenItemIds.has(item.id)) return false;
    seenItemIds.add(item.id);
    return true;
  });

  // Shuffle the items
  for (let i = dedupedItems.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [dedupedItems[i], dedupedItems[j]] = [dedupedItems[j], dedupedItems[i]];
  }

  return dedupedItems;
}

// Check whether a task-timer item is still actionable (not yet completed / still needs review).
// Used before starting a timer on any item so that tasks completed externally (e.g. in Obsidian)
// or projects that have just been reviewed are silently skipped rather than presented to the user.
function isItemStillValid(item) {
  const db = getDatabase();
  if (item.type === 'task') {
    const taskId = item.id.replace(/^task-/, '');
    return !!db.prepare(`SELECT id FROM tasks WHERE id = ? AND status = 'open'`).get(taskId);
  } else if (item.type === 'habit') {
    const habitId = item.id.replace(/^habit-/, '');
    const today = getTodayDate();
    return !!db.prepare(
      `SELECT habit_id FROM habits
       WHERE habit_id = ? AND date = ? AND status = 'pending'
         AND COALESCE(json_extract(metadata, '$.paused'), 0) = 0`
    ).get(habitId, today);
  } else if (item.type === 'routine') {
    return getActiveRoutinesNow(db, getTodayDate(getConfiguredTimezone())).some(r => r.filePath === item.routineFile);
  } else if (item.type === 'project') {
    const projectId = item.id.replace(/^project-/, '');
    const today = getTodayDate();
    return !!db.prepare(`
      SELECT id FROM projects
      WHERE id = @projectId
        AND status IN ('active', 'planning')
        AND review_frequency IS NOT NULL
        AND (
          last_reviewed IS NULL
          OR (review_frequency = 'daily'     AND julianday(@today) - julianday(last_reviewed) >= 1)
          OR (review_frequency = 'weekly'    AND julianday(@today) - julianday(last_reviewed) >= 7)
          OR (review_frequency = 'monthly'   AND julianday(@today) - julianday(last_reviewed) >= 30)
          OR (review_frequency = 'quarterly' AND julianday(@today) - julianday(last_reviewed) >= 90)
          OR (review_frequency = 'yearly'    AND julianday(@today) - julianday(last_reviewed) >= 365)
        )
    `).get({ projectId, today });
  }
  return true; // unknown type – assume valid
}

// Get current task timer state
let taskTimerState = {
  isRunning: false,
  currentItem: null,
  startTime: null,
  duration: 2, // default 2 minutes
  items: [],
  currentIndex: 0,
  phase: 'work', // 'work' or 'rest'
  isPaused: false,
  pausedAt: null,
  seenIds: new Set(),      // item IDs already shown this session (prevents repeats)
  itemsSeenCount: 0        // running count of items shown (for accurate "X of Y")
};

// Both timers live in one file, so one write covers a transition in either and
// a restart restores a consistent pair. pomodoroState is declared further down,
// in the Pomodoro section; this runs only from handlers, long after both
// declarations have been evaluated.
//
// Called on every state transition -- start, pause, resume, skip, stop, phase
// advance -- and never on a tick: the remaining time is always derived from
// startTime, so there is nothing a tick would add to the file.
function persistTimers() {
  return writeTimerState({ taskTimer: taskTimerState, pomodoro: pomodoroState })
    .catch(error => {
      // A timer that cannot be saved must still run; the only loss is the
      // restore, which is where the server was before this existed.
      console.error('Could not save timer state:', error.message);
    });
}

// Everything a restore has to get right about the Task Timer, so a phase
// advance can be told apart from a render that changed nothing.
function taskTimerSignature() {
  const { isRunning, phase, startTime, currentIndex, isPaused, itemsSeenCount } = taskTimerState;
  return [isRunning, phase, startTime, currentIndex, isPaused, itemsSeenCount].join('|');
}

let taskTimerSyncedItems = null;
let taskTimerSyncInProgress = false;

function cancelTaskTimerSync() {
  taskTimerSyncInProgress = false;
}

function triggerTaskTimerSync() {
  // Guard against concurrent syncs
  if (taskTimerSyncInProgress) return;
  taskTimerSyncInProgress = true;
  // Intentionally not awaited — runs in background.
  // Re-running all plugin syncs here would execute external scripts and then call
  // insertEntries() synchronously via better-sqlite3, blocking the Node.js event
  // loop for every plugin source and making the web server unresponsive during
  // those windows.  Instead, we just re-query the already-up-to-date database
  // (kept fresh by the vault-watcher) so we can surface any newly-added or
  // newly-completed items without the blocking overhead.
  (async () => {
    try {
      taskTimerSyncedItems = await getTodayTaskTimerItems();
    } catch (e) {
      // Sync failed, keep current items
    } finally {
      taskTimerSyncInProgress = false;
    }
  })();
}

function processMarkdownLinks(text) {
  return text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

// Filter synced items to remove any already shown this session
function applySyncedItems() {
  if (!taskTimerSyncedItems) return false;
  const filtered = taskTimerSyncedItems.filter(item => !taskTimerState.seenIds.has(item.id));
  taskTimerState.items = filtered;
  taskTimerState.currentIndex = 0;
  taskTimerSyncedItems = null;
  return true;
}

// Server-side auto-advance: the single source of truth for timer progression.
// Called before rendering any page so all browsers see consistent state, and
// again on boot, where the elapsed time it works through is the time the server
// spent down.
function advanceTimerIfNeeded() {
  const before = taskTimerSignature();
  advanceTaskTimerPhases();
  if (taskTimerSignature() !== before) persistTimers();
}

function advanceTaskTimerPhases() {
  if (!taskTimerState.isRunning || taskTimerState.isPaused) return;

  const now = Date.now();
  const start = new Date(taskTimerState.startTime).getTime();
  const workMs = taskTimerState.duration * 60 * 1000;
  const restMs = Math.round(workMs * 0.1);

  if (taskTimerState.phase === 'work' && now - start >= workMs) {
    // Work phase expired → transition to rest
    taskTimerState.phase = 'rest';
    taskTimerState.startTime = new Date(start + workMs).toISOString();
  }

  if (taskTimerState.phase === 'rest' && now - new Date(taskTimerState.startTime).getTime() >= restMs) {
    // Rest expired → advance to next item
    if (!applySyncedItems()) {
      taskTimerState.currentIndex++;
    }
    // Skip items that are already seen OR are no longer valid (e.g. completed externally)
    while (
      taskTimerState.currentIndex < taskTimerState.items.length &&
      (taskTimerState.seenIds.has(taskTimerState.items[taskTimerState.currentIndex].id) ||
       !isItemStillValid(taskTimerState.items[taskTimerState.currentIndex]))
    ) {
      taskTimerState.currentIndex++;
    }

    if (taskTimerState.currentIndex >= taskTimerState.items.length) {
      // Exhausted the list — stop the timer
      taskTimerState.isRunning = false;
      return;
    }

    taskTimerState.currentItem = taskTimerState.items[taskTimerState.currentIndex];
    taskTimerState.seenIds.add(taskTimerState.currentItem.id);
    taskTimerState.itemsSeenCount++;
    taskTimerState.startTime = new Date().toISOString();
    taskTimerState.phase = 'work';
    taskTimerSyncedItems = null;
    triggerTaskTimerSync();
    // Start the next item fresh rather than burning through the queue during
    // a long absence; nobody was there to work on those items.
  }
}

// advanceTimerIfNeeded() is lazy: it only runs when something asks for the
// banner. That is enough for a page being looked at, but a phase boundary has
// to happen whether or not anyone is looking — iPadOS freezes a background
// tab's timers, so the turn-over would otherwise wait for you to come back.
let taskTimerBoundaryTimeout = null;

function clearTaskTimerBoundary() {
  if (taskTimerBoundaryTimeout) {
    clearTimeout(taskTimerBoundaryTimeout);
    taskTimerBoundaryTimeout = null;
  }
}

function msUntilPhaseEnd() {
  const workMs = taskTimerState.duration * 60 * 1000;
  const totalMs = taskTimerState.phase === 'rest' ? Math.round(workMs * 0.1) : workMs;
  const elapsed = Date.now() - new Date(taskTimerState.startTime).getTime();
  return Math.max(0, totalMs - elapsed);
}

function armTaskTimerBoundary() {
  clearTaskTimerBoundary();
  if (!taskTimerState.isRunning || taskTimerState.isPaused || !taskTimerState.startTime) return;

  // A small margin so the elapsed-time check inside advanceTimerIfNeeded has
  // certainly passed by the time it runs.
  taskTimerBoundaryTimeout = setTimeout(handleTaskTimerBoundary, msUntilPhaseEnd() + 250);
  if (typeof taskTimerBoundaryTimeout.unref === 'function') taskTimerBoundaryTimeout.unref();
}

function handleTaskTimerBoundary() {
  taskTimerBoundaryTimeout = null;

  const previousPhase = taskTimerState.phase;
  const previousItem = taskTimerState.currentItem;
  advanceTimerIfNeeded();

  // A page render may have advanced it first; only announce a real turn-over.
  const turnedOver = taskTimerState.phase !== previousPhase ||
    taskTimerState.currentItem !== previousItem;

  if (taskTimerState.isRunning && turnedOver) notifyTaskTimerPhase();
  armTaskTimerBoundary();
}

// Where the notification should take you. Items carry a linkUrl when they have
// a page of their own — tasks and markdown projects do, habits do not — so fall
// back to the vault's home page rather than offering nothing to tap.
function taskTimerNotificationLink(item) {
  const base = getPublicBaseUrl();
  if (!base) return null;
  return { url: base + (item?.linkUrl || '/'), urlTitle: item?.linkUrl ? 'Open task' : 'Open Today' };
}

function notifyTaskTimerPhase() {
  const item = taskTimerState.currentItem;
  // Markdown links read badly in a notification; keep the label, drop the URL.
  const label = (item?.displayText || '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
  const link = taskTimerNotificationLink(item) || {};

  const notification = taskTimerState.phase === 'rest'
    ? { ...link, title: 'Task timer — rest', message: label ? `Break. Just finished: ${label}` : 'Break' }
    : { ...link, title: 'Task timer — next up', message: label || 'Next task' };

  // Deliberately not awaited: a notification must never hold up a phase change.
  sendPushover(notification).then(result => {
    if (!result.sent && !/not set|disabled/.test(result.reason || '')) {
      console.error(`Pushover notification failed: ${result.reason}`);
    }
  });
}

async function getTaskTimerWidget() {
  advanceTimerIfNeeded();
  if (taskTimerState.isRunning && !taskTimerState.isPaused && !taskTimerBoundaryTimeout) {
    armTaskTimerBoundary();
  }

  if (taskTimerState.isRunning && taskTimerState.currentItem) {
    const item = taskTimerState.currentItem;
    const { phase, isPaused } = taskTimerState;
    const workSeconds = taskTimerState.duration * 60;
    const restSeconds = Math.round(workSeconds * 0.1);
    const totalSeconds = phase === 'rest' ? restSeconds : workSeconds;
    const position = taskTimerState.itemsSeenCount;
    const total = taskTimerState.itemsSeenCount + (taskTimerState.items.length - taskTimerState.currentIndex - 1);
    const displayText = processMarkdownLinks(item.displayText);

    // Calculate initial display time (for paused state or page load)
    const elapsed = isPaused
      ? Math.floor((new Date(taskTimerState.pausedAt) - new Date(taskTimerState.startTime)) / 1000)
      : Math.floor((new Date() - new Date(taskTimerState.startTime)) / 1000);
    const remaining = Math.max(0, totalSeconds - elapsed);
    const initMin = Math.floor(remaining / 60);
    const initSec = remaining % 60;

    if (phase === 'rest') {
      let nextItem = null;
      if (taskTimerSyncedItems && taskTimerSyncedItems.length > 0) {
        nextItem = taskTimerSyncedItems.find(item => !taskTimerState.seenIds.has(item.id)) || null;
      } else if (taskTimerState.currentIndex + 1 < taskTimerState.items.length) {
        nextItem = taskTimerState.items[taskTimerState.currentIndex + 1];
      }
      const nextText = nextItem ? processMarkdownLinks(nextItem.displayText) : null;

      return timerCard({
        key: 'tasks',
        classes: 'family-work',
        extraClass: 'timer-card-tight',
        attrs: ` data-timer-start="${taskTimerState.startTime}" data-timer-total-seconds="${restSeconds}" data-timer-phase="rest"`,
        emoji: EMOJI_TASKS,
        title: 'Rest',
        clock: `<span class="task-timer-countdown">${initMin}:${String(initSec).padStart(2, '0')}</span>`,
        detail: `
          ${nextText ? `<div><small>Up next: <strong>${nextText}</strong></small></div>` : ''}
          <small class="d-flex gap-2 mt-1">
            <span>${position}/${total}</span>
            <a href="#" onclick="event.preventDefault(); fetch('/api/task-timer/skip', {method: 'POST'}).then(function(r) { return r.json(); }).then(function(data) {
              if (data.message === 'All tasks completed!') alert('All tasks completed!'); location.reload();
            }).catch(function() { alert('Failed to skip'); });">Skip Rest</a>
            <a href="#" data-timer-action="stop" onclick="event.preventDefault(); fetch('/api/task-timer/stop', {method: 'POST'}).then(function() { location.reload(); });">Stop</a>
          </small>`
      });
    }

    // One colour, always. Paused is a difference in the text, not in the card.
    const familyClass = 'family-work';

    // The checklist, as on its pill: which timer this is matters more at a
    // glance than whether it is paused, which the colour, the label and the
    // buttons all say already.

    const phaseLabel = isPaused ? 'Paused' : 'Work';
    const pausedAttr = isPaused ? ' data-timer-paused="true"' : '';

    return timerCard({
      key: 'tasks',
      classes: familyClass,
      extraClass: 'timer-card-grow',
      attrs: ` data-timer-start="${taskTimerState.startTime}" data-timer-total-seconds="${workSeconds}" data-timer-phase="work"${pausedAttr}`,
      emoji: EMOJI_TASKS,
      title: displayText,
      clock: `<span class="task-timer-countdown">${initMin}:${String(initSec).padStart(2, '0')}</span>${isPaused ? ' \u23F8' : ''}`,
      detail: `
        <div class="d-flex align-items-start">
          ${item.canComplete && item.toggleData ?
            `<input type="checkbox" class="form-check-input me-2 mt-1" style="min-width:1em"
              data-toggle='${JSON.stringify(item.toggleData).replace(/'/g, '&#39;')}'
              onchange="
                fetch('/task/toggle', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: this.dataset.toggle}).then(function() {
                  return fetch('/api/task-timer/skip', {method: 'POST'});
                }).then(function() { location.reload(); }).catch(function() { alert('Failed to complete item'); });" title="Mark as complete">` :
            ''
          }
          <div>
            ${item.linkUrl ? `<div><a href="${item.linkUrl}">${displayText}</a></div>` : ''}
            <div><small>(${phaseLabel}) · Item ${position} of ${total}</small></div>
            <div class="mt-1 d-flex gap-1">
              ${isPaused ?
                `<button class="btn btn-sm btn-outline-dark" data-timer-action="resume" onclick="
                  fetch('/api/task-timer/resume', {method: 'POST'}).then(function() { location.reload(); });">
                  <i class="fas fa-play"></i> Resume
                </button>` :
                `<button class="btn btn-sm btn-outline-dark" onclick="
                  fetch('/api/task-timer/pause', {method: 'POST'}).then(function() { location.reload(); });">
                  <i class="fas fa-pause"></i> Pause
                </button>`
              }
              <button class="btn btn-sm btn-outline-secondary" data-timer-action="stop" onclick="
                fetch('/api/task-timer/stop', {method: 'POST'}).then(function() { location.reload(); });">
                <i class="fas fa-stop"></i> Stop
              </button>
              <button class="btn btn-sm btn-outline-secondary" onclick="
                fetch('/api/task-timer/skip', {method: 'POST'}).then(function(r) { return r.json(); }).then(function(data) {
                  if (data.message === 'All tasks completed!') alert('All tasks completed!');
                  location.reload();
                }).catch(function() { alert('Failed to skip'); });">
                <i class="fas fa-forward"></i> Skip
              </button>
            </div>
          </div>
        </div>`
    });
  } else {
    // Timer is not running — fetch items only now (avoids DB queries on every page load when running)
    const items = await getTodayTaskTimerItems();
    if (!items || items.length === 0) {
      return timerCard({
        key: 'tasks',
        classes: 'family-work',
        extraClass: 'timer-card-tight',
        emoji: EMOJI_TASKS,
        title: 'Tasks',
        clock: '<span class="timer-count timer-count-zero">0</span>',
        detail: '<small>Nothing scheduled for today.</small>'
      });
    }
    return timerCard({
      key: 'tasks',
      classes: 'family-work',
      extraClass: 'timer-card-tight',
      emoji: EMOJI_TASKS,
      title: 'Tasks',
      clock: `<span class="timer-count">${items.length}</span>`,
      detail: `
        <div class="d-flex align-items-center gap-2">
          <input type="number" class="timer-minutes" id="taskTimerMinutes" aria-label="Minutes per task"
          title="Minutes per task" value="${taskTimerState.duration}" min="1" max="60">
        <span class="timer-unit">min</span>
        <button class="timer-go" title="Start task timer" aria-label="Start task timer"
          data-timer-action="start" onclick="
          const btn = this;
          const icon = btn.querySelector('i');
          const minutesInput = document.getElementById('taskTimerMinutes');
          const duration = parseInt(minutesInput.value) || 2;
          btn.disabled = true;
          icon.className = 'fas fa-spinner fa-spin';
          fetch('/api/task-timer/start', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({duration})}).then(function() { location.reload(); }).catch(function() {
            btn.disabled = false;
            icon.className = 'fas fa-play';
          });">
          <i class="fas fa-play"></i>
        </button>
        </div>`
    });
  }
}

// ── Pomodoro timer ──────────────────────────────────────────────────────────
// Renders under the Task Timer and reuses its Pushover path. The state machine
// itself lives in src/pomodoro.js; what stays here is the one live state
// object, the boundary and reminder timers, and the banner.

let pomodoroState = createPomodoroState();
let pomodoroBoundaryTimeout = null;
let pomodoroNudgeTimeout = null;

function clearPomodoroBoundary() {
  if (pomodoroBoundaryTimeout) {
    clearTimeout(pomodoroBoundaryTimeout);
    pomodoroBoundaryTimeout = null;
  }
}

function clearPomodoroNudges() {
  if (pomodoroNudgeTimeout) {
    clearTimeout(pomodoroNudgeTimeout);
    pomodoroNudgeTimeout = null;
  }
}

function stopPomodoro() {
  clearPomodoroBoundary();
  clearPomodoroNudges();
  pomodoroState = createPomodoroState();
  return persistTimers();
}

// Same reason the Task Timer arms a boundary: iPadOS freezes a background tab's
// timers, so the end of an interval has to be noticed server-side.
function armPomodoroBoundary() {
  clearPomodoroBoundary();
  if (!pomodoroState.isRunning || pomodoroState.isPaused ||
      pomodoroState.awaitingStart || !pomodoroState.startTime) return;

  const delay = remainingMs(pomodoroState, getPomodoroConfig()) + 250;
  pomodoroBoundaryTimeout = setTimeout(handlePomodoroBoundary, delay);
  if (typeof pomodoroBoundaryTimeout.unref === 'function') pomodoroBoundaryTimeout.unref();
}

function handlePomodoroBoundary() {
  pomodoroBoundaryTimeout = null;
  advancePomodoroIfNeeded();
  armPomodoroBoundary();
}

// The one path that ends an interval, called both by the boundary timer and by
// a page render that gets there first. isIntervalOver() returns false once the
// state is already holding, so the two can never both notify.
function advancePomodoroIfNeeded() {
  const config = getPomodoroConfig();
  if (!config.enabled) {
    stopPomodoro();
    return;
  }
  if (!isIntervalOver(pomodoroState, config)) return;

  pomodoroState = holdInterval(pomodoroState, config);
  clearPomodoroBoundary();
  clearPomodoroNudges();
  persistTimers();
  sendPomodoroNudge();
}

// Fires when the interval ends and then every two minutes, up to MAX_NUDGES,
// until the user stops the timer or starts the next interval.
function sendPomodoroNudge() {
  const config = getPomodoroConfig();
  if (!config.enabled) {
    stopPomodoro();
    return;
  }
  const finished = intervalDescription(pomodoroState.finishedPhase, pomodoroState.finishedPeriodIndex, config);
  const upcoming = intervalDescription(pomodoroState.phase, pomodoroState.periodIndex, config);
  const minutes = phaseMinutes(pomodoroState.phase, config);
  const base = getPublicBaseUrl();

  pomodoroState.nudgeCount++;
  const reminder = pomodoroState.nudgeCount > 1
    ? ` (reminder ${pomodoroState.nudgeCount} of ${MAX_NUDGES})`
    : '';

  // Deliberately not awaited, as with the Task Timer: a notification must never
  // hold up the timer's own state.
  sendPushover({
    title: `Pomodoro — ${finished} done`,
    message: `${finished} is up. Next: ${upcoming} (${minutes} min).${reminder}`,
    ...(base ? { url: `${base}/`, urlTitle: 'Open Today' } : {})
  }).then(result => {
    if (!result.sent && !/not set|disabled/.test(result.reason || '')) {
      console.error(`Pushover notification failed: ${result.reason}`);
    }
  });

  if (pomodoroState.nudgeCount >= MAX_NUDGES) return;
  pomodoroNudgeTimeout = setTimeout(() => {
    pomodoroNudgeTimeout = null;
    if (pomodoroState.isRunning && pomodoroState.awaitingStart) sendPomodoroNudge();
  }, NUDGE_INTERVAL_MS);
  if (typeof pomodoroNudgeTimeout.unref === 'function') pomodoroNudgeTimeout.unref();
}

function pomodoroButton(action, icon, label, style) {
  return `<button class="btn btn-sm ${style}" data-timer-action="${action}" onclick="
    fetch('/api/pomodoro/${action}', {method: 'POST'}).then(function() { location.reload(); });">
    <i class="fas ${icon}"></i> ${label}
  </button>`;
}

// Font Awesome 6 Free has no tomato (fa-tomato is Pro) and a drawn one reads
// as a bomb at 16px, so the pill wears the emoji. It is the one icon here
// that is not monochrome, which suits the one timer named after an object.
// A running timer is one line until you tap it: the emoji, what it is, and the
// clock. Everything else — the detail and every control — sits behind the
// disclosure, because a timer you are not touching should cost one row.
//
// <details> rather than a script, so it works before the CDN does and is
// operable from the keyboard for free. role="alert" stays on the outer element
// because that is what announces a timer starting.
function timerCard({ key, classes = '', extraClass = '', attrs = '', emoji, title = '', clock = '', detail }) {
  return `
      <details class="timer-card family-card ${classes}${extraClass ? ` ${extraClass}` : ''}" role="alert" data-timer-key="${key}"${attrs}>
        <summary class="timer-summary">
          ${timerEmoji(emoji)}
          ${title ? `<span class="timer-title">${title}</span>` : ''}
          ${clock ? `<span class="timer-clock">${clock}</span>` : ''}
        </summary>
        <div class="timer-detail">${detail}
        </div>
      </details>`;
}

const timerEmoji = (glyph, extraClass = '') =>
  `<span class="activity-emoji${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true">${glyph}</span>`;

// One emoji each, so the three timers are told apart before the labels are
// read. Font Awesome has no tomato at all, and once one of them was an emoji
// the other two had to be or the row looked assembled from spare parts.
const EMOJI_FOCUS = '\u{1F3AF}';
const EMOJI_TASKS = '\u{1F4CB}';
const EMOJI_POMODORO = '\u{1F345}';
const EMOJI_INBOX_SESSION = '\u{1F4F1}';

// Empty unless a phone automation's session is under way. Read-only: the phone
// that started it is what ends it.
async function getInboxSessionWidget() {
  const [source] = getPluginSources('inbox-processing');
  if (!source) return '';

  let session;
  try {
    const plugin = await getPlugin('inbox-processing');
    const config = applyPluginSettingsDefaults(plugin, source.config);
    const inboxDir = path.join(__dirname, '..', config.inbox_directory || `${getVaultPath()}/inbox`);
    session = await readInboxSession(inboxDir, { dedupWindowSeconds: config.dedup_window_seconds });
  } catch (error) {
    console.error('Could not read inbox session:', error.message);
    return '';
  }
  if (!session) return '';

  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - session.startTime) / 60000));
  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  const started = session.startTime.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: getConfiguredTimezone()
  });
  const expires = new Date(session.startTime.getTime() + INBOX_SESSION_MAX_HOURS * 3600000).toISOString();

  return timerCard({
    key: 'inbox-session',
    classes: 'family-time',
    extraClass: 'timer-card-grow',
    attrs: ` data-timer-start="${session.startTime.toISOString()}" data-timer-expiry="${expires}"`,
    emoji: EMOJI_INBOX_SESSION,
    title: escapeHtmlEntities(session.description || 'Session'),
    clock: `<span class="timer-duration">${hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`}</span>`,
    detail: `<small>Started at ${started}</small>`
  });
}

function getPomodoroWidget() {
  const config = getPomodoroConfig();
  if (!config.enabled) return '';

  advancePomodoroIfNeeded();
  if (pomodoroState.isRunning && !pomodoroState.isPaused &&
      !pomodoroState.awaitingStart && !pomodoroBoundaryTimeout) {
    armPomodoroBoundary();
  }

  if (!pomodoroState.isRunning) {
    // The schedule is configuration, not status, so it moves to the tooltip:
    // what you need at a glance is that Pomodoro is here and not running.
    const schedule = `${config.workPeriods} \u00d7 ${config.workMinutes} min, `
      + `${config.shortRestMinutes} min breaks, ${config.longRestMinutes} min long break`;
    return timerCard({
      key: 'pomodoro',
      classes: 'family-site',
      extraClass: 'timer-card-tight',
      emoji: EMOJI_POMODORO,
      title: 'Pomodoro',
      detail: `
        <div class="d-flex align-items-center gap-2">
          <button class="timer-go" title="Start pomodoro" aria-label="Start pomodoro — ${schedule}"
          data-timer-action="start" onclick="
          fetch('/api/pomodoro/start', {method: 'POST'}).then(function() { location.reload(); });">
          <i class="fas fa-play"></i>
        </button>
          <small>${schedule}</small>
        </div>`
    });
  }

  const upcoming = intervalDescription(pomodoroState.phase, pomodoroState.periodIndex, config);

  if (pomodoroState.awaitingStart) {
    const finished = intervalDescription(pomodoroState.finishedPhase, pomodoroState.finishedPeriodIndex, config);
    return timerCard({
      key: 'pomodoro',
      classes: 'family-site',
      extraClass: 'timer-card-tight',
      attrs: ' data-pomodoro-awaiting="true"',
      emoji: EMOJI_POMODORO,
      title: `${finished} complete`,
      detail: `
        <div><small>Up next: <strong>${upcoming}</strong> — ${phaseMinutes(pomodoroState.phase, config)} min</small></div>
        <div class="mt-1 d-flex gap-1">
          ${pomodoroButton('next', 'fa-play', `Start ${upcoming.toLowerCase()}`, 'btn-outline-dark')}
          ${pomodoroButton('stop', 'fa-stop', 'Stop', 'btn-outline-secondary')}
        </div>`
    });
  }

  const { isPaused } = pomodoroState;
  const totalSeconds = phaseMinutes(pomodoroState.phase, config) * 60;
  const remaining = Math.ceil(remainingMs(pomodoroState, config) / 1000);
  const initMin = Math.floor(remaining / 60);
  const initSec = remaining % 60;

  const isWork = pomodoroState.phase === PHASE_WORK;
  // Tomato, always: the pomodoro looks like the pomodoro whether it is
  // working, resting, paused or idle. Which of those it is, is text.
  const familyClass = 'family-site';

  const pausedAttr = isPaused ? ' data-pomodoro-paused="true"' : '';
  const after = nextInterval(pomodoroState.phase, pomodoroState.periodIndex, config);
  const afterLabel = intervalDescription(after.phase, after.periodIndex, config);

  return timerCard({
    key: 'pomodoro',
    classes: familyClass,
    attrs: ` data-pomodoro-start="${pomodoroState.startTime}" data-pomodoro-total-seconds="${totalSeconds}"${pausedAttr}`,
    emoji: EMOJI_POMODORO,
    extraClass: 'timer-card-tight',
    clock: `<span class="visually-hidden">Pomodoro, ${phaseLabel(pomodoroState.phase)}${isPaused ? ', paused' : ''}: </span><span class="pomodoro-countdown">${initMin}:${String(initSec).padStart(2, '0')}</span>${isPaused ? ' \u23F8' : ''}`,
    detail: `
      <div><small>${phaseLabel(pomodoroState.phase)}${isPaused ? ' (Paused)' : ''} · ${upcoming} · then ${afterLabel}</small></div>
      <div class="mt-1 d-flex gap-1">
        ${isPaused
          ? pomodoroButton('resume', 'fa-play', 'Resume', 'btn-outline-dark')
          : pomodoroButton('pause', 'fa-pause', 'Pause', 'btn-outline-dark')}
        ${pomodoroButton('stop', 'fa-stop', 'Stop', 'btn-outline-secondary')}
        ${pomodoroButton('skip', 'fa-forward', 'Skip', 'btn-outline-secondary')}
      </div>`
  });
}

// ── The activity bar ────────────────────────────────────────────────────────
// One strip above the page instead of a stack of full-width alerts. All three
// timers sit on a single row and look the same whether they are running or
// not; what changes is the text they show and what a tap reveals. Idle has to
// be cheap, because idle is the usual case.
//
// Their colours are FAMILY colours, not status ones. Each takes the family of
// the content it is about -- the tracker is time logs, the task timer is
// tasks, the pomodoro is Today's own instrument -- which is why none of them
// is an .alert any more. They were alert-info, alert-success and alert-danger,
// chosen only to tell them apart, and that had the pomodoro permanently
// wearing the colour that means something is wrong.
//
// This used to be built inline at three call sites, identically, which is why
// it lives in one function now.

const EMOJI_FASTING = '\u{1F374}'; // 🍴

const FAST_GOAL_CHOICES = [12, 13, 14, 15, 16, 17, 18, 20, 24, 36, 48];

function fastGoalSelect(selected) {
  const choices = FAST_GOAL_CHOICES.includes(selected)
    ? FAST_GOAL_CHOICES
    : [...FAST_GOAL_CHOICES, selected].sort((a, b) => a - b);
  return `<select class="form-select form-select-sm fast-goal-input" aria-label="Goal hours">
            ${choices.map(h => `<option value="${h}"${h === selected ? ' selected' : ''}>${h}h</option>`).join('')}
          </select>`;
}

// The start-time and goal inputs, shared by the idle and running cards.
function fastFields({ startValue, maxValue, goalHours }) {
  return `
        <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
          <label class="d-flex align-items-center gap-1 mb-0"><small>Started</small>
            <input type="datetime-local" class="form-control form-control-sm fast-start-input"
              value="${startValue}" data-initial="${startValue}" max="${maxValue}" style="width:auto">
          </label>
          <label class="d-flex align-items-center gap-1 mb-0"><small>Goal</small>
            ${fastGoalSelect(goalHours)}
          </label>
        </div>`;
}

async function getFastingWidget() {
  const tz = getConfiguredTimezone();
  let fast;
  try {
    fast = await getCurrentFast();
  } catch {
    return '';
  }
  const nowValue = toLocalInputValue(new Date().toISOString());

  if (fast) {
    const { startTime: startISO, goalHours } = fast;
    const todayLabel = new Date().toLocaleDateString('en-US', { timeZone: tz });
    // Time of day, with the weekday when it isn't today.
    const formatWhen = (date) => date.toLocaleString('en-US', {
      ...(date.toLocaleDateString('en-US', { timeZone: tz }) === todayLabel ? {} : { weekday: 'short' }),
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz
    });
    const startDate = new Date(startISO);
    const goalEnd = new Date(startDate.getTime() + goalHours * 3600 * 1000);
    return timerCard({
      key: 'fasting',
      extraClass: 'timer-card-grow',
      attrs: ` data-fast-start="${startISO}" data-fast-goal-hours="${goalHours}"`,
      emoji: EMOJI_FASTING,
      title: `Fasting since ${formatWhen(startDate)}`,
      clock: `<span class="fast-clock"></span>`,
      detail: `
        <div class="fast-progress mb-2">
          <div class="progress" style="height:6px">
            <div class="progress-bar fast-progress-bar" role="progressbar" style="width:0%" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100"></div>
          </div>
          <div class="d-flex justify-content-between align-items-baseline gap-2">
            <small class="text-muted fast-progress-label">— / ${goalHours}h goal</small>
            <small class="text-muted fast-goal-end">ends ${formatWhen(goalEnd)}</small>
          </div>
        </div>
        ${fastFields({ startValue: toLocalInputValue(startISO), maxValue: nowValue, goalHours })}
        <div class="d-flex flex-wrap gap-1">
          <button class="btn btn-sm btn-outline-secondary fast-mode-toggle" onclick="fastToggleClockMode()">Show remaining</button>
          <button class="btn btn-sm btn-outline-primary" onclick="fastSave(this)">Save changes</button>
          <button class="btn btn-sm btn-outline-secondary" onclick="fastEnd()">End fast</button>
        </div>`
    });
  }

  // No fast running — show time since last fast and a start form.
  let sinceText = '';
  try {
    const lastEnd = await getLastFastEnd();
    if (lastEnd) {
      const sinceMs = Date.now() - new Date(lastEnd).getTime();
      const sinceH = Math.floor(sinceMs / 3600000);
      const sinceM = Math.floor((sinceMs % 3600000) / 60000);
      sinceText = sinceH > 0 ? `${sinceH}h ${sinceM}m ago` : `${sinceM}m ago`;
    }
  } catch { /* ignore */ }

  return timerCard({
    key: 'fasting',
    extraClass: 'timer-card-tight',
    emoji: EMOJI_FASTING,
    title: 'Start fast',
    clock: sinceText ? `<span class="text-muted" style="font-size:.8em">last ended ${sinceText}</span>` : '',
    detail: `
        ${fastFields({ startValue: nowValue, maxValue: nowValue, goalHours: getDefaultGoalHours() })}
        <button class="btn btn-sm btn-primary" onclick="fastStart(this)">Start fast</button>`
  });
}

async function getActivityBar({ timer, showFasting = false }) {
  const taskTimerHtml = await getTaskTimerWidget();
  const pomodoroHtml = getPomodoroWidget();
  const inboxSessionHtml = await getInboxSessionWidget();
  const fastingHtml = showFasting ? await getFastingWidget() : '';

  // All of them on one row, each a card that is one line until you tap it and
  // looks the same whether it is running or not. There is no banner/pill split
  // to decide any more: the state is in the text and the clock, not in two
  // different shapes.
  const rowed = [inboxSessionHtml, getTimerWidget(timer, getRecentTimersFor(timer)), taskTimerHtml, pomodoroHtml, fastingHtml].filter(Boolean);

  return `
    <div class="activity-bar mb-3">
      ${rowed.length ? `<div class="timer-row">${rowed.join('\n')}</div>` : ''}
    </div>`;
}

// Initialize markdown file cache
const markdownCache = getMarkdownFileCache();

// Helper function to extract title from markdown file (using cache)
async function getMarkdownTitle(filePath) {
  const metadata = await markdownCache.getFileMetadata(filePath);
  return metadata.title;
}

// Helper function to get ISO week number
function getWeekNumber(date) {
  // ISO week date standard: weeks start on Monday, first week contains January 4th
  const tempDate = new Date(date.valueOf());
  const dayNum = (date.getDay() + 6) % 7; // Monday = 0, Sunday = 6
  tempDate.setDate(tempDate.getDate() - dayNum + 3); // Thursday of current week
  const firstThursday = tempDate.valueOf();
  tempDate.setMonth(0, 1); // January 1st
  if (tempDate.getDay() !== 4) { // If not Thursday
    tempDate.setMonth(0, 1 + ((4 - tempDate.getDay()) + 7) % 7); // First Thursday of year
  }
  return 1 + Math.ceil((firstThursday - tempDate) / 604800000); // weeks difference
}

// Parse plan file names to extract components
function parsePlanFile(filename) {
  const name = filename.replace('.md', '');
  const parts = name.split('_');
  
  // Year file: YYYY_00.md
  if (parts.length === 2 && parts[0].match(/^\d{4}$/) && parts[1] === '00') {
    return { year: parseInt(parts[0]), level: 'year' };
  }
  
  // Quarter file: YYYY_QQ_00.md
  if (parts.length === 3 && parts[0].match(/^\d{4}$/) && parts[1].match(/^Q[1-4]$/) && parts[2] === '00') {
    return { year: parseInt(parts[0]), quarter: parseInt(parts[1].substring(1)), level: 'quarter' };
  }
  
  // Month file: YYYY_QQ_MM_00.md
  if (parts.length === 4 && parts[0].match(/^\d{4}$/) && parts[1].match(/^Q[1-4]$/) && parts[2].match(/^\d{2}$/) && parts[3] === '00') {
    return { 
      year: parseInt(parts[0]), 
      quarter: parseInt(parts[1].substring(1)), 
      month: parseInt(parts[2]), 
      level: 'month' 
    };
  }
  
  // Week file: YYYY_QQ_MM_W##_00.md
  if (parts.length === 5 && parts[0].match(/^\d{4}$/) && parts[1].match(/^Q[1-4]$/) && parts[2].match(/^\d{2}$/) && parts[3].match(/^W\d{2}$/) && parts[4] === '00') {
    return { 
      year: parseInt(parts[0]), 
      quarter: parseInt(parts[1].substring(1)), 
      month: parseInt(parts[2]), 
      week: parseInt(parts[3].substring(1)), 
      level: 'week' 
    };
  }
  
  // Day file: YYYY_QQ_MM_W##_DD.md
  if (parts.length === 5 && parts[0].match(/^\d{4}$/) && parts[1].match(/^Q[1-4]$/) && parts[2].match(/^\d{2}$/) && parts[3].match(/^W\d{2}$/) && parts[4].match(/^\d{2}$/)) {
    return { 
      year: parseInt(parts[0]), 
      quarter: parseInt(parts[1].substring(1)), 
      month: parseInt(parts[2]), 
      week: parseInt(parts[3].substring(1)),
      day: parseInt(parts[4]), 
      level: 'day' 
    };
  }
  
  return null;
}

// Compare two plan files for sorting
function comparePlanFiles(a, b) {
  const aData = parsePlanFile(a);
  const bData = parsePlanFile(b);
  
  // Handle unparseable files
  if (!aData && !bData) return a.localeCompare(b);
  if (!aData) return 1;
  if (!bData) return -1;
  
  // Compare years
  if (aData.year !== bData.year) return aData.year - bData.year;
  
  // If one is year-level and other isn't, year comes first
  if (aData.level === 'year' && bData.level !== 'year') return -1;
  if (bData.level === 'year' && aData.level !== 'year') return 1;
  
  // Compare quarters
  if (aData.quarter !== bData.quarter) {
    if (aData.quarter === undefined) return -1;
    if (bData.quarter === undefined) return 1;
    return aData.quarter - bData.quarter;
  }
  
  // If one is quarter-level and other isn't, quarter comes first  
  if (aData.level === 'quarter' && bData.level !== 'quarter') return -1;
  if (bData.level === 'quarter' && aData.level !== 'quarter') return 1;
  
  // Compare months
  if (aData.month !== bData.month) {
    if (aData.month === undefined) return -1;
    if (bData.month === undefined) return 1;
    return aData.month - bData.month;
  }
  
  // If one is month-level and other isn't, month comes first
  if (aData.level === 'month' && bData.level !== 'month') return -1;
  if (bData.level === 'month' && aData.level !== 'month') return 1;
  
  // Compare weeks and days
  if (aData.level === 'week' && bData.level === 'week') {
    return aData.week - bData.week;
  }
  if (aData.level === 'week' && bData.level === 'day') return -1;
  if (aData.level === 'day' && bData.level === 'week') return 1;
  
  if (aData.level === 'day' && bData.level === 'day') {
    // First compare by week number, then by day
    if (aData.week !== bData.week) {
      return aData.week - bData.week;
    }
    return aData.day - bData.day;
  }
  
  return a.localeCompare(b);
}

// Get hierarchical level for plan files
function getPlanHierarchyLevel(filename) {
  const data = parsePlanFile(filename);
  if (!data) return 0;
  
  switch(data.level) {
    case 'year': return 0;
    case 'quarter': return 1;
    case 'month': return 2;
    case 'week': return 3;
    case 'day': return 4;
    default: return 0;
  }
}

// ── The calm tab ────────────────────────────────────────────────────────────
// A still photograph, the time, a greeting and one question, after
// momentumdash.com. Everything on it that depends on the clock — the time
// itself, the greeting, which photograph, which quote — is filled in by the
// page, because this markup is cached to disk and would otherwise be stuck
// saying "Good morning" all evening. Only the name is baked in, since that
// does not change between renders.
// Which stage each day of the week belongs to, indexed the way Date#getDay()
// counts. The stages plugin is optional, so this is null when it is off and
// the calm tab simply shows the date on its own.
//
// The row of links across the top is a sibling of .moment-inner rather than
// part of it: that block is centred in the panel, and the links belong to the
// corner. It arrives empty and the page fills it from /api/links.
//
// The whole week goes to the page rather than just today's name, because this
// markup is cached to disk: a panel rendered on Sunday would still be calling
// it Sunday on Wednesday. The day mapping is configuration, which does not
// move between renders, so handing over all seven and letting the page pick
// is both correct and cheaper than defeating the cache.
const MOMENT_WEEKDAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Mirrors the defaults in plugins/stages/plugin.toml, for a source that is
// enabled without overriding anything — which is the common case.
const MOMENT_DEFAULT_STAGE_DAYS = {
  sunday: 'back',
  monday: 'front',
  tuesday: 'off',
  wednesday: 'front',
  thursday: 'back',
  friday: 'off',
  saturday: 'front'
};

function getStageNamesByWeekday() {
  const [source] = getPluginSources('stages');
  if (!source) return null;

  const settings = source.config || {};
  const names = {
    front: settings.front_stage_name || 'Front Stage',
    back: settings.back_stage_name || 'Back Stage',
    off: settings.off_stage_name || 'Off Stage'
  };

  return MOMENT_WEEKDAY_KEYS.map((day) => {
    const key = settings[day] || MOMENT_DEFAULT_STAGE_DAYS[day];
    return names[key] || names.front;
  });
}

function renderMomentPanel(displayName, stageNames, links = []) {
  const stages = stageNames && stageNames.length
    ? ` data-stages="${escapeHtmlEntities(JSON.stringify(stageNames))}"`
    : '';
  // Whether the diary and the plan exist at all is configuration, not time, so
  // unlike the date these can be rendered here and cached with the panel.
  const linksHtml = links.length
    ? `
                <p class="moment-links">${links
      .map(link => `<a href="${link.href}">${escapeHtmlEntities(link.label)}</a>`)
      .join('<span class="moment-links-sep" aria-hidden="true"> • </span>')}</p>`
    : '';
  return `
            <div class="moment" id="momentPanel" data-name="${escapeHtmlEntities(displayName || '')}"${stages}>
              <div class="moment-photo" id="momentPhoto" aria-hidden="true"></div>
              <div class="moment-scrim" aria-hidden="true"></div>
              <div class="moment-inner">
                <p class="moment-clock" id="momentClock"></p>
                <p class="moment-greeting" id="momentGreeting"></p>
                <p class="moment-date" id="momentDate"></p>${linksHtml}
                <p class="moment-quote" id="momentQuote"></p>
              </div>
              <nav class="moment-bookmarks" id="momentBookmarks" aria-label="Links"></nav>
            </div>`;
}

// ── The home page's one card ────────────────────────────────────────────────
// Vault, Now, Plans and Recent Pages used to be four stacked cards, three of
// them collapsed, so reaching the vault listing meant scrolling past three
// headers that were shut. They are one card with tabs now, Vault first,
// because the listing is what the page is for.
//
// The tabs are driven by the page's own script rather than by MDB's tab
// plugin: that arrives from a CDN, and a card whose only content is behind a
// tab should not depend on a third-party script to open.
function renderHomeTabCard(tabs, links = null) {
  const renderTab = (tab, index) => `
            <li class="nav-item" role="presentation">
              <button type="button" role="tab" id="homeTab-${tab.id}" data-home-tab="${tab.id}"
                class="nav-link${index === 0 ? ' active' : ''}"
                aria-controls="homePanel-${tab.id}" aria-selected="${index === 0 ? 'true' : 'false'}"
                tabindex="${index === 0 ? '0' : '-1'}" onclick="selectHomeTab('${tab.id}')">
                <i class="fas ${tab.icon} me-2" aria-hidden="true"></i>${tab.label}
              </button>
            </li>`;
  // A trailing tab sits after the links, at the far end of the row.
  const nav = tabs.map((tab, index) => (tab.trailing ? '' : renderTab(tab, index))).join('');
  const trailingNav = tabs.map((tab, index) => (tab.trailing ? renderTab(tab, index) : '')).join('');

  // Deliberately a second list, outside the tablist. These leave the page
  // rather than swapping a panel, and a link inside role="tablist" would tell
  // a screen reader it is a tab and then not behave like one.
  const linkNav = (links || []).map(link => `
            <li class="nav-item">
              <a class="nav-link home-tab-link" href="${link.href}"${link.detail ? ` title="${link.detail}"` : ''}>
                <i class="fas ${link.icon} me-2" aria-hidden="true"></i>${link.label}
                ${link.count === undefined || link.count === null ? '' : `<span class="home-tab-count">${link.count}</span>`}
              </a>
            </li>`).join('');

  const panels = tabs.map((tab, index) => `
          <div class="home-tab-panel" role="tabpanel" id="homePanel-${tab.id}"
            data-home-panel="${tab.id}" aria-labelledby="homeTab-${tab.id}"${index === 0 ? '' : ' hidden'}>
            ${tab.body}
          </div>`).join('');

  return `
        <div class="card shadow-sm mb-3">
          <div class="card-header home-tabbar">
            <ul class="nav home-tabs" role="tablist" onkeydown="moveHomeTab(event)">${nav}
            </ul>${linkNav ? `
            <ul class="nav home-tabs home-tab-links">${linkNav}
            </ul>` : ''}${trailingNav ? `
            <ul class="nav home-tabs" role="tablist" onkeydown="moveHomeTab(event)">${trailingNav}
            </ul>` : ''}
          </div>${panels}
        </div>`;
}

// Directory listing
async function renderDirectory(dirPath, urlPath) {
  let items = await fs.readdir(dirPath, { withFileTypes: true });

  // Get current timer info
  const currentTimer = await getCurrentTimer();

  // Filter out hidden files and directories (starting with ".")
  items = items.filter(item => !item.name.startsWith('.'));
  
  // Special handling for plans directory
  if (urlPath === 'plans') {
    items.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      // Just use alphabetical sorting - our naming scheme handles the hierarchy
      return a.name.localeCompare(b.name);
    });
  } else {
    // Default sort: directories first, then files
    items.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
  }
  
  // Build breadcrumb items
  const breadcrumbParts = urlPath ? urlPath.split('/').filter(Boolean) : [];
  let breadcrumbHtml = '<li class="breadcrumb-item"><a href="/" aria-label="Home"><i class="fas fa-home" aria-hidden="true"></i></a></li>';
  // On the home page the breadcrumb is a single crumb linking to the page you
  // are already on, so the whole nav goes rather than rendering as an empty bar.
  const showBreadcrumb = breadcrumbParts.length > 0;
  let currentPath = '';
  breadcrumbParts.forEach((part, index) => {
    currentPath += '/' + part;
    if (index === breadcrumbParts.length - 1) {
      breadcrumbHtml += `<li class="breadcrumb-item active" aria-current="page">${part}</li>`;
    } else {
      breadcrumbHtml += `<li class="breadcrumb-item"><a href="${currentPath}">${part}</a></li>`;
    }
  });

  let contentHtml = '';
  // The home page's two shortcuts sit on the card's tab row, after the tabs.
  // They are links rather than tabs: they leave the page instead of swapping
  // a panel, which is why they are kept out of the tablist below.
  let homeLinks = null;
  // The home page's one card: Vault plus whichever of Now/Plans/Recents the
  // configured plugins give us. Vault is added last, so it can carry the
  // directory listing that is built further down, and shown first.
  let homeTabs = null;
  // Today's diary and plan, shown on the calm panel under the date. Hoisted
  // for the same reason as the two above: they are filled in inside the home
  // page branch and read from the tab block, which is a sibling of it.
  let homeMomentLinks = [];

  // Special homepage content
  if (!urlPath) {
    // Use Eastern timezone for consistency with other scripts
    const easternTime = new Date(new Date().toLocaleString("en-US", {timeZone: "America/New_York"}));
    const today = easternTime;
    const todayISO = formatDate(today);
    const todayDisplay = `${getDayName(today)}, ${formatDisplayDate(today)}`;
    const planComponents = getPlanDateComponents(today);
    const { year, quarter, week } = planComponents;
    const todayPlanFile = path.basename(getPlanFilePath(today));
    const [yearPlan, quarterPlan, monthPlan, weekPlan] = getPlanFileHierarchy(planComponents);
    const yearPlanFile = path.basename(yearPlan.path);
    const quarterPlanFile = path.basename(quarterPlan.path);
    const monthPlanFile = path.basename(monthPlan.path);
    const weekPlanFile = path.basename(weekPlan.path);
    
    // Get task count for today from database cache
    let taskCount = 0;
    try {
      const db = getReadOnlyDatabase();

      // Query database for open tasks with due/scheduled dates for today or earlier
      const collapse = isCollapseRoutinesEnabled();
      const countTodayISO = collapse ? getTodayDate(getConfiguredTimezone()) : todayISO;
      const taskRows = db.prepare(`
        SELECT id, metadata
        FROM tasks
        WHERE status = 'open'
          AND (due_date <= ? OR json_extract(metadata, '$.scheduled_date') <= ?)
      `).all(countTodayISO, countTodayISO);

      if (collapse) {
        const routineInfo = getRoutineInfoMapForDate(db, countTodayISO);
        taskCount = taskRows.filter(task => !isRoutinePath(
          routineTaskFilePath(task, getVaultPath()),
          routineInfo
        )).length;
      } else {
        taskCount = taskRows.length;
      }
      if (collapse) {
        taskCount += getActiveRoutinesNow(db, countTodayISO).length;
      }
    } catch (error) {
      console.error('Error getting task count from database:', error);
    }

    // Determine "Today" link: diary if markdown-diary enabled, else plan if markdown-plans enabled
    const diaryEnabled = isPluginConfigured('markdown-diary');
    const plansEnabled = isPluginConfigured('markdown-plans');
    homeMomentLinks = [
      diaryEnabled && { href: '/_today/diary', label: 'Diary' },
      plansEnabled && { href: '/_today/plan', label: 'Plan' }
    ].filter(Boolean);
    const nowUpdatesEnabled = isPluginConfigured('now-updates');

    homeTabs = [];

    // Today's tasks are a link with a count; they were a saturated full-width
    // tile, which made the loudest thing on the page a fact that is almost
    // always true. Today's diary and plan used to sit here too — they are on
    // the calm panel now, under the date, where the day is already the
    // subject.
    homeLinks = [];
    homeLinks.push({
      href: '/tasks/today.md',
      icon: 'fa-tasks',
      label: 'Tasks',
      detail: taskCount > 0
        ? `${taskCount} task${taskCount !== 1 ? 's' : ''} scheduled/due today`
        : 'No tasks scheduled for today',
      count: taskCount
    });

    if (nowUpdatesEnabled) {
      const nowPath = path.join(VAULT_PATH, 'now.md');
      const nowExists = await fs.access(nowPath).then(() => true).catch(() => false);
      let nowEntryHtml = '<p class="text-muted mb-0"><small>No now updates yet.</small></p>';

      if (nowExists) {
        const nowContent = await fs.readFile(nowPath, 'utf8');
        const latestNowEntry = extractMostRecentNowEntry(nowContent);
        if (latestNowEntry) {
          const renderedNow = marked.parse(convertWikiLinks(latestNowEntry), { breaks: true });
          nowEntryHtml = `<div>${convertEmojisToIcons(renderedNow)}</div>`;
        }
      }

      homeTabs.push({
        id: 'now',
        label: 'Now',
        icon: 'fa-bolt',
        body: `
                <div class="card-body">
                  ${nowEntryHtml}
                  <a href="/now.md" class="btn btn-sm btn-outline-primary mt-2">View full now.md</a>
                </div>`
      });
    }

    // Add Plans section (collapsed) - only if markdown-plans plugin is enabled
    if (plansEnabled) {
      const plansDir = path.join(dirPath, 'plans');
      const dayPlanExists = await fs.access(path.join(plansDir, todayPlanFile)).then(() => true).catch(() => false);
      const weekPlanExists = await fs.access(path.join(plansDir, weekPlanFile)).then(() => true).catch(() => false);
      const monthPlanExists = await fs.access(path.join(plansDir, monthPlanFile)).then(() => true).catch(() => false);
      const quarterPlanExists = await fs.access(path.join(plansDir, quarterPlanFile)).then(() => true).catch(() => false);
      const yearPlanExists = await fs.access(path.join(plansDir, yearPlanFile)).then(() => true).catch(() => false);

      let plansBody = '<div class="list-group list-group-flush">';

      // Today's own plan heads the list: the tab runs day, week, month,
      // quarter, year, so it reads outward from now.
      if (dayPlanExists) {
        plansBody += `
                  <a href="/plans/${todayPlanFile}" class="list-group-item list-group-item-action">
                    <i class="fas fa-calendar-day today-text-link me-3"></i>
                    Today — ${todayDisplay}
                  </a>`;
      }
      if (weekPlanExists) {
        plansBody += `
                  <a href="/plans/${weekPlanFile}" class="list-group-item list-group-item-action">
                    <i class="fas fa-calendar-week text-info me-3"></i>
                    Week ${week}
                  </a>`;
      }
      if (monthPlanExists) {
        plansBody += `
                  <a href="/plans/${monthPlanFile}" class="list-group-item list-group-item-action">
                    <i class="fas fa-calendar text-success me-3"></i>
                    ${today.toLocaleDateString('en-US', { month: 'long' })} ${year}
                  </a>`;
      }
      if (quarterPlanExists) {
        plansBody += `
                  <a href="/plans/${quarterPlanFile}" class="list-group-item list-group-item-action">
                    <i class="fas fa-business-time text-warning me-3"></i>
                    Quarter ${quarter.slice(1)} - ${year}
                  </a>`;
      }
      if (yearPlanExists) {
        plansBody += `
                  <a href="/plans/${yearPlanFile}" class="list-group-item list-group-item-action">
                    <i class="fas fa-calendar-check text-danger me-3"></i>
                    Year ${year}
                  </a>`;
      }

      plansBody += '</div>';

      homeTabs.push({ id: 'plans', label: 'Plans', icon: 'fa-calendar-alt', body: plansBody });
    }
    
    // Recents is still a placeholder; the list is filled in by the page.
    homeTabs.push({
      id: 'recents',
      label: 'Recent',
      icon: 'fa-history',
      body: `
                <div class="list-group list-group-flush" id="recentsList">
                  <div class="list-group-item text-muted">
                    <small>Recent pages will appear here</small>
                  </div>
                </div>`
    });

    if (getConsoleConfig().enabled) {
      let focusBody = `
                <div class="list-group list-group-flush" id="focusList">
                  <div class="list-group-item focus-custom-item">
                    <div class="d-flex align-items-start gap-2 py-1">
                      <i class="fas fa-terminal text-muted mt-1 flex-shrink-0" aria-hidden="true"></i>
                      <div class="flex-grow-1">
                        <textarea id="focusCustomCommand" class="form-control form-control-sm mb-2"
                          placeholder="Optional command or question (leave blank for a general session)" rows="2"
                          style="resize:vertical"></textarea>
                        <button class="btn btn-sm btn-outline-primary" type="button"
                          onclick="openFocusConsole('')">Open Today</button>
                      </div>
                    </div>
                  </div>`;
      for (const [name, preset] of Object.entries(getFocusPresets())) {
        focusBody += `
                  <button type="button" class="list-group-item list-group-item-action focus-preset-item"
                    onclick="openFocusConsole(${escapeHtmlEntities(JSON.stringify(name))})">
                    <i class="fas fa-crosshairs text-muted me-2" aria-hidden="true"></i>${escapeHtmlEntities(preset.description || name)}
                  </button>`;
      }
      focusBody += `
                </div>`;
      homeTabs.push({ id: 'focus', label: 'Focus', icon: 'fa-crosshairs', body: focusBody, trailing: true });
    }
  }
  
  let listingHtml = '';
  
  // Add parent directory link if not at root
  if (urlPath) {
    const parentPath = path.dirname(urlPath);
    listingHtml += `
      <a href="/${parentPath === '.' ? '' : parentPath}" class="list-group-item list-group-item-action">
        <i class="fas fa-level-up-alt text-muted me-3"></i>
        <span class="text-muted">..</span>
      </a>`;
  }
  
  // Add directories first
  for (const item of items) {
    if (item.isDirectory()) {
      const itemPath = urlPath ? `${urlPath}/${item.name}` : item.name;
      listingHtml += `
        <a href="/${itemPath}" class="list-group-item list-group-item-action">
          <i class="fas fa-folder text-warning me-3"></i>
          <strong>${item.name}/</strong>
        </a>`;
    }
  }

  // Batch fetch metadata for all markdown files (PERFORMANCE OPTIMIZATION)
  const mdFiles = items.filter(item => !item.isDirectory() && item.name.endsWith('.md'));
  const mdFilePaths = mdFiles.map(item => path.join(dirPath, item.name));
  const mdMetadata = await markdownCache.getBatchMetadata(mdFilePaths);
  const mdTitleMap = new Map(mdMetadata.map(md => [md.path, md.title]));

  // Then add files
  for (const item of items) {
    if (!item.isDirectory()) {
      const itemPath = urlPath ? `${urlPath}/${item.name}` : item.name;
      const fullFilePath = path.join(dirPath, item.name);
      let icon = item.name.endsWith('.md') ? 'fa-file-alt text-info' : 'fa-file text-secondary';

      // Calculate indentation and special icons for plans directory
      let indentStyle = '';
      if (urlPath === 'plans') {
        const level = getPlanHierarchyLevel(item.name);
        indentStyle = `padding-left: ${1.5 + level * 1.5}rem !important;`;

        // Use specific icons for each plan level
        const planData = parsePlanFile(item.name);
        if (planData) {
          switch(planData.level) {
            case 'year':
              icon = 'fa-calendar-check text-danger';
              break;
            case 'quarter':
              icon = 'fa-business-time text-warning';
              break;
            case 'month':
              icon = 'fa-calendar text-success';
              break;
            case 'week':
              icon = 'fa-calendar-week text-info';
              break;
            case 'day':
              icon = 'fa-calendar-day today-text-link';
              break;
          }
        }
      }

      // For markdown files, get title from batch-fetched metadata
      let displayContent;
      if (item.name.endsWith('.md')) {
        const title = mdTitleMap.get(fullFilePath);
        if (title) {
          // Show title with filename as subtitle, icon inline
          displayContent = `
            <div class="d-flex align-items-center">
              <i class="fas ${icon} me-3"></i>
              <div>
                <strong>${title}</strong>
                <br>
                <small class="text-muted">${item.name}</small>
              </div>
            </div>`;
        } else {
          // No title found, show filename with icon inline
          displayContent = `
            <div class="d-flex align-items-center">
              <i class="fas ${icon} me-3"></i>
              <span>${item.name}</span>
            </div>`;
        }
      } else {
        // Non-markdown files
        displayContent = `
          <div class="d-flex align-items-center">
            <i class="fas ${icon} me-3"></i>
            <span>${item.name}</span>
          </div>`;
      }

      listingHtml += `
        <a href="/${itemPath}" class="list-group-item list-group-item-action" style="${indentStyle}">
          ${displayContent}
        </a>`;
    }
  }
  

  // The listing is the Vault tab's body on the home page, and the whole card
  // everywhere else, so it is built on its own and placed afterwards. It used
  // to leave its <div>s unclosed and let the column element close them.
  if (homeTabs) {
    homeTabs.unshift({
      id: 'vault',
      label: 'Vault',
      icon: 'fa-folder-open',
      body: `<div class="list-group list-group-flush">${listingHtml}</div>`
    });
    // The calm tab goes in front of Vault and opens first.
    homeTabs.unshift({
      id: 'moment',
      label: 'Today',
      icon: 'fa-sun',
      body: renderMomentPanel(
        getConfig('profile.display_name')
          || String(getConfig('profile.name') || '').trim().split(/\s+/)[0],
        getStageNamesByWeekday(),
        homeMomentLinks
      )
    });
    contentHtml += renderHomeTabCard(homeTabs, homeLinks);
  } else {
    contentHtml += `
            <div class="card shadow-sm h-100">
              <div class="list-group list-group-flush">${listingHtml}</div>
            </div>`;
  }

  // Build page using directory template
  const dirTemplate = await loadTemplate('directory');
  const dirInlineScript = `<script>
        // Page-specific data for AI context
        const directoryPath = '${urlPath || '/'}';
        const directoryContents = ${JSON.stringify(items.map(item => ({
          name: item.name,
          type: item.isDirectory() ? 'directory' : 'file'
        })))};
        
        // Chat functionality
        checkChatVersion(); // Page will reload if version changed

        let chatHistory = [];
        let inputHistory = JSON.parse(localStorage.getItem('inputHistory') || '[]');
        let historyIndex = -1;
        const chatStorageKey = 'chatHistory_dir_${urlPath || 'root'}';
        const chatApiPath = 'dir_${urlPath || 'root'}';

        // Load existing chat messages (from server first, then localStorage fallback)
        async function loadChatHistory() {
          const chatMessages = document.getElementById('chatMessages');

          // Try to load from server first
          try {
            const response = await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`);
            if (response.ok) {
              const data = await response.json();
              if (data.messages && data.messages.length > 0) {
                chatHistory = data.messages;
                // Also update localStorage as backup
                localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
              }
            }
          } catch (e) {
            console.log('Failed to load chat from server, falling back to localStorage');
          }

          // Fall back to localStorage if no server data
          if (chatHistory.length === 0) {
            chatHistory = JSON.parse(localStorage.getItem(chatStorageKey) || '[]');
          }

          if (chatHistory.length > 0) {
            chatMessages.innerHTML = '';
            chatHistory.forEach(msg => {
              addChatBubble(msg.content, msg.role, false, msg.timestamp);
            });
          }
        }

        // Save conversation to server
        async function saveConversationToServer() {
          try {
            await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ messages: chatHistory })
            });
          } catch (e) {
            console.log('Failed to save conversation to server');
          }
        }
        
        // Add a chat bubble to the interface
        function addChatBubble(message, role, save = true, msgTimestamp = null) {
          const chatMessages = document.getElementById('chatMessages');
          const bubble = document.createElement('div');
          bubble.className = \`chat-bubble \${role}\`;

          const displayDate = msgTimestamp ? new Date(msgTimestamp) : new Date();
          const timestamp = displayDate.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
          });
          
          // Render markdown using marked with external link renderer
          const renderedContent = marked.parse(message, { breaks: true });
          
          let bubbleHtml = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">
                \${role === 'user' ? 'You' : 'AI'} · \${timestamp}
              </small>
              <div class="markdown-content">\${renderedContent}</div>
            </div>
          \`;
          
          bubble.innerHTML = bubbleHtml;
          chatMessages.appendChild(bubble);
          chatMessages.scrollTop = chatMessages.scrollHeight;
          
          if (save) {
            chatHistory.push({
              role: role,
              content: message,
              timestamp: new Date().toISOString()
            });
            localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
            saveConversationToServer();
          }
        }

        // Send message to AI
        async function sendMessage() {
          const input = document.getElementById('chatInput');
          const message = input.value.trim();

          if (!message) return;

          // Handle /clear command
          if (message === '/clear') {
            chatHistory = [];
            localStorage.removeItem(chatStorageKey);
            // Also clear on server
            fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, { method: 'DELETE' }).catch(() => {});
            document.getElementById('chatMessages').innerHTML = \`
              <div class="text-center text-muted p-3">
                <small>Conversation cleared. Start fresh!</small>
              </div>
            \`;
            input.value = '';
            return;
          }
          
          // Add to input history
          inputHistory.unshift(message);
          inputHistory = inputHistory.slice(0, 50);
          localStorage.setItem('inputHistory', JSON.stringify(inputHistory));
          historyIndex = -1;
          
          // Add user message
          addChatBubble(message, 'user');
          input.value = '';
          
          // Show typing indicator
          const typingIndicator = document.createElement('div');
          typingIndicator.className = 'chat-bubble assistant typing-indicator';
          typingIndicator.innerHTML = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">AI · Thinking...</small>
              <div class="spinner-border spinner-border-sm text-secondary" role="status">
                <span class="visually-hidden">Loading...</span>
              </div>
            </div>
          \`;
          document.getElementById('chatMessages').appendChild(typingIndicator);
          
          try {
            // Create directory context for AI
            const directoryContext = \`Directory: \${directoryPath}
Contents:
\${directoryContents.map(item => \`- \${item.name}\${item.type === 'directory' ? '/' : ''}\`).join('\\n')}\`;
            
            const response = await fetch(\`/ai-chat-directory/\${directoryPath}\`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: message,
                history: chatHistory,
                directoryContext: directoryContext
              })
            });
            
            if (!response.ok) throw new Error('Failed to get AI response');
            
            const data = await response.json();
            
            // Remove typing indicator
            typingIndicator.remove();
            
            // Add AI response
            addChatBubble(data.response, 'assistant');
            
          } catch (error) {
            console.error('Error sending message:', error);
            typingIndicator.remove();
            addChatBubble('Sorry, I encountered an error. Please try again.', 'assistant');
          }
        }
        
        // Handle input history with arrow keys
        document.getElementById('chatInput').addEventListener('keydown', function(e) {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (historyIndex < inputHistory.length - 1) {
              historyIndex++;
              this.value = inputHistory[historyIndex];
            }
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (historyIndex > 0) {
              historyIndex--;
              this.value = inputHistory[historyIndex];
            } else if (historyIndex === 0) {
              historyIndex = -1;
              this.value = '';
            }
          }
        });
        
        // Load chat history on page load
        loadChatHistory();
        
        // Track page visits for recents
        const currentPath = window.location.pathname;
        if (currentPath !== '/' && currentPath !== '') {
          let recentPages = JSON.parse(localStorage.getItem('recentPages') || '[]');
          
          // Remove current page if it exists in the list
          recentPages = recentPages.filter(page => page.path !== currentPath);
          
          // Add current page to the beginning
          // For directory pages, clean up the title
          let pageTitle = document.title;
          if (pageTitle.startsWith('Vault: ')) {
            pageTitle = pageTitle.replace('Vault: ', '');
            // If it's just '/', show 'Home'
            if (pageTitle === '/') {
              pageTitle = 'Home';
            }
          }
          recentPages.unshift({
            path: currentPath,
            title: pageTitle,
            timestamp: new Date().toISOString()
          });
          
          // Keep only the 10 most recent
          recentPages = recentPages.slice(0, 10);
          
          localStorage.setItem('recentPages', JSON.stringify(recentPages));
        }
        
        // Load recent pages if on homepage
        if (window.location.pathname === '/' || window.location.pathname === '') {
          const recentPages = JSON.parse(localStorage.getItem('recentPages') || '[]');
          const recentsList = document.getElementById('recentsList');
          
          if (recentsList && recentPages.length > 0) {
            let recentsHtml = '';
            recentPages.forEach(page => {
              const icon = page.path.endsWith('.md') ? 'fa-file-alt text-info' : 
                           page.path.includes('/') ? 'fa-folder text-warning' : 
                           'fa-file text-secondary';
              const timeAgo = getTimeAgo(new Date(page.timestamp));
              recentsHtml += \`
                <a href="\${page.path}" class="list-group-item list-group-item-action">
                  <div class="d-flex justify-content-between align-items-center">
                    <div>
                      <i class="fas \${icon} me-2"></i>
                      <span>\${page.title}</span>
                    </div>
                    <small class="text-muted">\${timeAgo}</small>
                  </div>
                </a>
              \`;
            });
            recentsList.innerHTML = recentsHtml;
          }
        }
      </script>`;
  const html = renderTemplate(dirTemplate, {
    title: `Vault: ${urlPath || '/'}`,
    navbar: getNavbar(),
    breadcrumbNav: showBreadcrumb
      ? `<nav aria-label="breadcrumb"><ol class="breadcrumb">${breadcrumbHtml}</ol></nav>`
      : '',
    content: contentHtml,
    sidebar: getAIAssistantPanel('Ask questions about this directory and its contents', urlPath, claudeSessionEnabled()),
    floatingToggle: getFloatingToggleBtn(),
    inlineScript: dirInlineScript,
  });

  // Inject timer widgets
  const widgetsHtml = await getActivityBar({ timer: currentTimer });

  return html.replace('<!--TIMER_WIDGETS_PLACEHOLDER-->', widgetsHtml);
}

// Editor rendering
async function renderEditor(filePath, urlPath) {
  const content = await fs.readFile(filePath, 'utf-8');
  const fileName = path.basename(urlPath);

  // SHA-256 of the content at render time. The editor sends this back
  // on save as X-If-Match-Sha256 so the /save handler can refuse the
  // write if the file changed under us (concurrent edit, sync-in from
  // another box, etc.). See issue #293.
  const originalSha256 = crypto.createHash('sha256').update(content).digest('hex');
  
  // Build breadcrumb
  const breadcrumbParts = urlPath ? urlPath.split('/').filter(Boolean) : [];
  let breadcrumbHtml = '<li class="breadcrumb-item"><a href="/" aria-label="Home"><i class="fas fa-home" aria-hidden="true"></i></a></li>';
  let currentPath = '';
  breadcrumbParts.forEach((part, index) => {
    currentPath += '/' + part;
    if (index === breadcrumbParts.length - 1) {
      breadcrumbHtml += `<li class="breadcrumb-item active" aria-current="page">Editing: ${part}</li>`;
    } else {
      breadcrumbHtml += `<li class="breadcrumb-item"><a href="${currentPath}">${part}</a></li>`;
    }
  });
  
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <title>Edit: ${fileName}</title>
      ${pageStyle}
    </head>
    <body>
      ${getNavbar(`Editing: ${fileName}`, 'fa-edit')}

      <!-- Main content -->
      <div class="container mt-4">
        <!-- Breadcrumb -->
        <nav aria-label="breadcrumb">
          <ol class="breadcrumb">
            ${breadcrumbHtml}
          </ol>
        </nav>

        <!-- Editor -->
        <div class="card shadow-sm">
          <div class="editor-toolbar">
            <div class="row align-items-center">
              <div class="col">
                <span class="text-muted">
                  <i class="fas fa-keyboard me-2"></i>
                  ${fileName.endsWith('.toml') ? 'TOML Editor' : 'Markdown Editor'}
                </span>
              </div>
              <div class="col-auto">
                <span id="save-status" class="text-muted small me-3"></span>
                <button onclick="saveFile()" class="btn btn-success btn-sm me-2">
                  <i class="fas fa-save me-1"></i>Save
                </button>
                <a href="/${urlPath}" class="btn btn-light btn-sm">
                  <i class="fas fa-times me-1"></i>Close
                </a>
              </div>
            </div>
          </div>
          <div class="card-body p-0">
            <div class="editor-container">
              <textarea id="editor" class="form-control border-0">${content.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</textarea>
            </div>
          </div>
        </div>
      </div>

      ${pageScripts}

      <script>
        // SHA-256 of the file content as it was read at render time. Sent on
        // save as X-If-Match-Sha256 so the server can refuse a stale-baseline
        // write (see #293). If this is ever updated mid-session (eg. after a
        // successful save), reassign window.__editorOriginalSha256 to the
        // hash of the just-saved content.
        window.__editorOriginalSha256 = ${JSON.stringify(originalSha256)};

        async function sha256Hex(text) {
          const bytes = new TextEncoder().encode(text);
          const digest = await crypto.subtle.digest('SHA-256', bytes);
          return Array.from(new Uint8Array(digest))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
        }

        // Page-specific functions (performSearch is in common.js)
        async function saveFile() {
          const content = document.getElementById('editor').value;
          const saveStatus = document.getElementById('save-status');

          saveStatus.innerHTML = '<i class="fas fa-spinner fa-spin me-1"></i>Saving...';
          saveStatus.className = 'today-text-link small me-3';

          try {
            const response = await fetch('/save/${urlPath}', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-If-Match-Sha256': window.__editorOriginalSha256 || '',
              },
              body: JSON.stringify({ content: content })
            });

            if (response.status === 409) {
              const body = await response.json().catch(() => ({}));
              saveStatus.innerHTML = '<i class="fas fa-triangle-exclamation me-1"></i>This file changed externally since you opened it. Copy your edits, then reload to see the latest version.';
              saveStatus.className = 'text-warning small me-3';
              console.warn('Save conflict:', body);
              return;
            }

            if (!response.ok) {
              throw new Error('Save failed');
            }

            // Successful save: the just-saved content is now the on-disk
            // baseline, so refresh the If-Match hash for the next save.
            window.__editorOriginalSha256 = await sha256Hex(content);
            saveStatus.innerHTML = '<i class="fas fa-check me-1"></i>Saved successfully!';
            saveStatus.className = 'text-success small me-3';
            setTimeout(() => {
              saveStatus.innerHTML = '';
            }, 3000);
          } catch (error) {
            saveStatus.innerHTML = '<i class="fas fa-exclamation-triangle me-1"></i>Save failed!';
            saveStatus.className = 'text-danger small me-3';
          }
        }

        // Auto-save on Ctrl+S / Cmd+S
        document.addEventListener('keydown', function(e) {
          if ((e.ctrlKey || e.metaKey) && e.key === 's') {
            e.preventDefault();
            saveFile();
          }
        });

        // Focus the editor when page loads
        document.getElementById('editor').focus();

        // Add Tab key support in textarea
        document.getElementById('editor').addEventListener('keydown', function(e) {
          if (e.key === 'Tab') {
            e.preventDefault();
            const start = this.selectionStart;
            const end = this.selectionEnd;
            const value = this.value;
            this.value = value.substring(0, start) + '  ' + value.substring(end);
            this.selectionStart = this.selectionEnd = start + 2;
          }
        });
      </script>
    </body>
    </html>
  `;
}

// TOML rendering
async function renderToml(filePath, urlPath) {
  const content = await fs.readFile(filePath, 'utf-8');
  const fileName = path.basename(urlPath);

  // Get current timer info
  const currentTimer = await getCurrentTimer();

  // Build breadcrumb
  const breadcrumbParts = urlPath ? urlPath.split('/').filter(Boolean) : [];
  let breadcrumbHtml = '<li class="breadcrumb-item"><a href="/" aria-label="Home"><i class="fas fa-home" aria-hidden="true"></i></a></li>';
  let currentPath = '';
  breadcrumbParts.forEach((part, index) => {
    currentPath += '/' + part;
    if (index === breadcrumbParts.length - 1) {
      breadcrumbHtml += `<li class="breadcrumb-item active" aria-current="page">${part}</li>`;
    } else {
      breadcrumbHtml += `<li class="breadcrumb-item"><a href="${currentPath}">${part}</a></li>`;
    }
  });

  // Parse TOML content to validate syntax
  let parsedContent = null;
  let parseError = null;
  try {
    parsedContent = parseToml(content);
  } catch (error) {
    parseError = error.message;
  }

  // Apply syntax highlighting to TOML content
  const language = hljs.getLanguage('toml') ? 'toml' : 'plaintext';
  const highlightedContent = hljs.highlight(content, { language }).value;

  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <title>${fileName}</title>
      ${pageStyle}
    </head>
    <body>
      ${getNavbar(fileName, 'fa-cog')}

      <!-- Main content with chat -->
      <div class="container-fluid mt-3">
        <!-- Breadcrumb -->
        <nav aria-label="breadcrumb">
          <ol class="breadcrumb">
            ${breadcrumbHtml}
          </ol>
        </nav>

        <!-- Time Tracking -->
        ${getTimerWidget(currentTimer, getRecentTimersFor(currentTimer))}

        <div class="row">
          <!-- Content column (order-2 on mobile so AI chat appears first) -->
          <div class="col-12 col-md-7 mb-3 order-2 order-md-1">
            <div class="card shadow-sm">
              <div class="card-header bg-white border-bottom">
                <div class="d-flex justify-content-between align-items-center">
                  <h5 class="mb-0">
                    <i class="fas fa-cog me-2 text-secondary"></i>${fileName}
                  </h5>
                  <a href="/edit/${urlPath.replace(/^\/+/, '')}" class="btn btn-primary btn-sm">
                    <i class="fas fa-edit me-1"></i>Edit
                  </a>
                </div>
              </div>
              <div class="card-body">
                ${parseError ? `
                <div class="alert alert-warning" role="alert">
                  <i class="fas fa-exclamation-triangle me-2"></i>
                  <strong>TOML Syntax Issue:</strong> ${parseError}
                </div>
                ` : ''}

                <div class="mb-3">
                  <small class="text-muted">
                    <i class="fas fa-info-circle me-1"></i>
                    TOML Configuration File
                  </small>
                </div>

                <pre class="toml-content" tabindex="0"><code class="language-toml hljs">${highlightedContent}</code></pre>
              </div>
            </div>
          </div>

          <!-- Chat column (order-1 on mobile so it appears first) -->
          <div class="col-12 col-md-5 mb-3 order-1 order-md-2">
            ${getAIAssistantPanel('Ask me about this configuration file', urlPath, claudeSessionEnabled())}
          </div>
        </div>
      </div>

      ${getFloatingToggleBtn()}

      ${pageScriptsWithMarked}

      <script>
        // Page-specific: Chat functionality
        checkChatVersion(); // Page will reload if version changed

        let chatHistory = [];
        let inputHistory = JSON.parse(localStorage.getItem('inputHistory') || '[]');
        let historyIndex = -1;
        const chatStorageKey = 'chatHistory_${urlPath}';
        const chatApiPath = '${urlPath}';

        // Load existing chat messages (from server first, then localStorage fallback)
        async function loadChatHistory() {
          const chatMessages = document.getElementById('chatMessages');

          // Try to load from server first
          try {
            const response = await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`);
            if (response.ok) {
              const data = await response.json();
              if (data.messages && data.messages.length > 0) {
                chatHistory = data.messages;
                // Also update localStorage as backup
                localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
              }
            }
          } catch (e) {
            console.log('Failed to load chat from server, falling back to localStorage');
          }

          // Fall back to localStorage if no server data
          if (chatHistory.length === 0) {
            chatHistory = JSON.parse(localStorage.getItem(chatStorageKey) || '[]');
          }

          if (chatHistory.length > 0) {
            chatMessages.innerHTML = '';
            chatHistory.forEach(msg => {
              addChatBubble(msg.content, msg.role, false, null, msg.timestamp);
            });
          }
        }

        // Save conversation to server
        async function saveConversationToServer() {
          try {
            await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ messages: chatHistory })
            });
          } catch (e) {
            console.log('Failed to save conversation to server');
          }
        }

        // Add a chat bubble to the interface
        function addChatBubble(message, role, save = true, replyTime = null, msgTimestamp = null) {
          const chatMessages = document.getElementById('chatMessages');
          const bubble = document.createElement('div');
          bubble.className = \`chat-bubble \${role}\`;

          const displayDate = msgTimestamp ? new Date(msgTimestamp) : new Date();
          const timestamp = displayDate.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
          });

          // Render markdown using marked with external link renderer
          const renderedContent = marked.parse(message, { breaks: true });

          let bubbleHtml = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">
                \${role === 'user' ? 'You' : 'AI'} · \${timestamp}
              </small>
              <div class="markdown-content">\${renderedContent}</div>
          \`;

          if (replyTime) {
            bubbleHtml += \`<small class="d-block mt-1 chat-timestamp-subtle">Replied in \${replyTime}</small>\`;
          }

          bubbleHtml += \`</div>\`;
          bubble.innerHTML = bubbleHtml;

          chatMessages.appendChild(bubble);
          chatMessages.scrollTop = chatMessages.scrollHeight;

          if (save) {
            chatHistory.push({
              role: role,
              content: message,
              timestamp: new Date().toISOString()
            });
            localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
            saveConversationToServer();
          }
        }

        // Send message to AI
        async function sendMessage() {
          const input = document.getElementById('chatInput');
          const message = input.value.trim();

          if (!message) return;

          // Handle /clear command
          if (message === '/clear') {
            chatHistory = [];
            localStorage.removeItem(chatStorageKey);
            // Also clear on server
            fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, { method: 'DELETE' }).catch(() => {});
            document.getElementById('chatMessages').innerHTML = \`
              <div class="text-center text-muted p-3">
                <small>Conversation cleared. Start fresh!</small>
              </div>
            \`;
            input.value = '';
            return;
          }

          // Add to input history
          inputHistory.unshift(message);
          inputHistory = inputHistory.slice(0, 50); // Keep last 50
          localStorage.setItem('inputHistory', JSON.stringify(inputHistory));
          historyIndex = -1;

          // Add user message
          addChatBubble(message, 'user');
          input.value = '';

          // Show typing indicator
          const typingIndicator = document.createElement('div');
          typingIndicator.className = 'chat-bubble assistant typing-indicator';
          typingIndicator.innerHTML = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">AI · Thinking...</small>
              <div class="spinner-border spinner-border-sm text-secondary" role="status">
                <span class="visually-hidden">Loading...</span>
              </div>
            </div>
          \`;
          document.getElementById('chatMessages').appendChild(typingIndicator);

          try {
            // Get the TOML content
            const tomlContent = document.querySelector('.toml-content').innerText || '';

            const response = await fetch(\`/ai-chat/\${chatApiPath}\`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: message,
                history: chatHistory,
                documentContent: tomlContent
              })
            });

            if (!response.ok) throw new Error('Failed to get AI response');

            const data = await response.json();

            // Remove typing indicator
            typingIndicator.remove();

            // Add AI response
            addChatBubble(data.response, 'assistant');

          } catch (error) {
            console.error('Error sending message:', error);
            typingIndicator.remove();
            addChatBubble('Sorry, I encountered an error. Please try again.', 'assistant');
          }
        }

        // Handle input history with arrow keys
        document.getElementById('chatInput').addEventListener('keydown', function(e) {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (historyIndex < inputHistory.length - 1) {
              historyIndex++;
              this.value = inputHistory[historyIndex];
            }
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (historyIndex > 0) {
              historyIndex--;
              this.value = inputHistory[historyIndex];
            } else if (historyIndex === 0) {
              historyIndex = -1;
              this.value = '';
            }
          }
        });

        // Load chat history on page load
        loadChatHistory();
      </script>
    </body>
    </html>
  `;

  return html;
}

// Cache management functions
function cleanupCache() {
  // Remove expired entries
  const now = Date.now();
  for (const [key, value] of renderCache.entries()) {
    if (now - value.timestamp > CACHE_TTL) {
      renderCache.delete(key);
      fileStatsCache.delete(key);
    }
  }
  
  // If still too large, remove oldest entries
  if (renderCache.size > CACHE_MAX_SIZE) {
    const entries = Array.from(renderCache.entries())
      .sort((a, b) => a[1].timestamp - b[1].timestamp);
    
    const toRemove = entries.slice(0, entries.length - CACHE_MAX_SIZE);
    for (const [key] of toRemove) {
      renderCache.delete(key);
      fileStatsCache.delete(key);
    }
  }
}

// Get cached render or generate new one
function consoleEnabledForCache() {
  try {
    return getConsoleConfig().enabled;
  } catch {
    return false;
  }
}

async function getCachedRender(filePath, urlPath) {
  let fileMtime = null;
  const consoleEnabled = consoleEnabledForCache();
  try {
    const stats = await fs.stat(filePath);
    const mtime = fileMtime = stats.mtime.getTime();
    const size = stats.size;

    // Create cache key from filepath + urlPath (urlPath is baked into rendered HTML for chat paths)
    const cacheKey = `${filePath}::${urlPath}::console=${consoleEnabled}`;

    // Check if we have a cached version
    const cached = renderCache.get(cacheKey);
    const cachedStats = fileStatsCache.get(cacheKey);

    // Return cached version if file hasn't changed
    if (cached && cachedStats &&
        cachedStats.mtime === mtime &&
        cachedStats.size === size) {
      // Pages with dynamic DB queries (tasks blocks) need time-based expiry
      // since their content changes even when the file doesn't
      if (cached.hasDynamicContent &&
          (Date.now() - cached.timestamp > TASK_QUERY_CACHE_TTL)) {
        debug(`[CACHE EXPIRED] ${urlPath} - dynamic content stale`);
        // Fall through to re-render
      } else {
        cached.hits = (cached.hits || 0) + 1;
        debug(`[CACHE HIT] ${urlPath} (hits: ${cached.hits})`);
        return cached.html;
      }
    }

    // On memory-cache miss, check disk cache before doing a full render
    const diskHtml = await readFromDiskCache(urlPath, mtime, consoleEnabled);
    if (diskHtml) {
      debug(`[DISK CACHE HIT] ${urlPath}`);
      const hasDynamicContent = containsDynamicContent(diskHtml);
      renderCache.set(cacheKey, { html: diskHtml, timestamp: Date.now(), hits: 1, hasDynamicContent });
      fileStatsCache.set(cacheKey, { mtime, size });
      return diskHtml;
    }

    // Render and cache the result
    debug(`[CACHE MISS] ${urlPath} - rendering...`);
    const rendered = await renderMarkdownUncached(filePath, urlPath, { deferBlocks: true, fileMtime });
    
    // Flag pages with dynamic content (task queries or dataview blocks) — these are
    // excluded from the disk cache because their content changes independently of
    // the source file's mtime.
    const hasDynamicContent = containsDynamicContent(rendered);
    renderCache.set(cacheKey, {
      html: rendered,
      timestamp: Date.now(),
      hits: 0,
      hasDynamicContent
    });
    
    fileStatsCache.set(cacheKey, {
      mtime: mtime,
      size: size
    });

    // Persist to disk cache for non-dynamic files (survives server restarts)
    if (!hasDynamicContent) {
      writeToDiskCache(urlPath, rendered, mtime, consoleEnabled).catch(err => {
        debug('Disk cache write error:', err.message);
      });
    }

    // Cleanup old entries periodically
    if (Math.random() < 0.1) { // 10% chance to cleanup
      cleanupCache();
    }
    
    return rendered;
  } catch (error) {
    console.error(`Error in getCachedRender for ${filePath}:`, error);
    // Fall back to uncached rendering
    return renderMarkdownUncached(filePath, urlPath, { deferBlocks: true, fileMtime });
  }
}

/**
 * Convert Obsidian wiki links and embeds to standard markdown.
 * Handles: [[link]], [[link|text]], [[link#section]], [[link#section|text]]
 * Also handles image embeds: ![[image.jpg]], ![[image.jpg|alt text]]
 * Links are made vault-root absolute (e.g., [[plans/today]] -> [today](/plans/today))
 * @param {string} markdown - The markdown content
 * @param {string} [currentPath] - The current file's URL path (for resolving relative images)
 */
function convertWikiLinks(markdown, currentPath = '') {
  const currentDir = currentPath ? path.dirname(currentPath) : '';

  // First, handle image embeds: ![[image.jpg]] or ![[image.jpg|alt text]]
  let result = markdown.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (match, imagePath, altText) => {
    const alt = altText || imagePath.split('/').pop();

    // If the path already includes a directory, use it as-is
    if (imagePath.includes('/')) {
      return `![${alt}](/${imagePath})`;
    }

    // Otherwise, try to find the image in common locations
    const vaultPath = getAbsoluteVaultPath();
    const possiblePaths = [
      // Same directory as the file
      path.join(currentDir, imagePath),
      // zz-attachments subdirectory (common Obsidian pattern)
      path.join(currentDir, 'zz-attachments', imagePath),
      // attachments subdirectory
      path.join(currentDir, 'attachments', imagePath),
      // Root attachments folder
      path.join('attachments', imagePath),
    ];

    for (const tryPath of possiblePaths) {
      const fullPath = path.join(vaultPath, tryPath);
      if (fsSync.existsSync(fullPath)) {
        return `![${alt}](/${tryPath})`;
      }
    }

    // Fallback: just use the image name at root (will likely 404)
    return `![${alt}](/${imagePath})`;
  });

  // Then handle regular wiki links: [[link]] or [[link|text]]
  // Captures: link path (with optional #section) and optional display text
  result = result.replace(/\[\[([^\]|#]+)(#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (match, link, section, text) => {
    const displayText = text || link.split('/').pop(); // Use text if provided, else last part of path
    const href = '/' + link + (section || '');
    return `[${displayText}](${href})`;
  });

  // Resolve relative standard markdown links to be directory-relative
  // e.g., [text](current-listings) in trusted-housesitters/by-duration.md
  // becomes [text](/trusted-housesitters/current-listings)
  if (currentDir) {
    result = result.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (match, text, href) => {
      // Skip external links, anchor links, already-absolute links, and image URLs
      if (/^https?:\/\//.test(href) || href.startsWith('#') || href.startsWith('/')) {
        return match;
      }
      // Resolve relative to current directory
      const resolved = '/' + path.join(currentDir, href);
      return `[${text}](${resolved})`;
    });
  }

  return result;
}

// Register a custom link renderer that opens external links in new tabs
// and makes internal relative links vault-root absolute (Obsidian behavior).
// Uses marked.use() so it composes with gfmHeadingId rather than replacing it.
function registerLinkRenderer() {
  marked.use({
    renderer: {
      link({ href, title, tokens }) {
        // Check if the link is external (starts with http:// or https://)
        const isExternal = /^https?:\/\//.test(href);
        // Check if it's an anchor link (starts with #)
        const isAnchor = href.startsWith('#');
        // Check if it's already absolute (starts with /)
        const isAbsolute = href.startsWith('/');

        // Make internal relative links vault-root absolute (Obsidian behavior)
        // e.g., "tasks/plans" becomes "/tasks/plans" not "../tasks/plans"
        if (!isExternal && !isAnchor && !isAbsolute) {
          href = '/' + href;
        }

        // Render link text from tokens
        const text = this.parser.parseInline(tokens);
        const titleAttr = title ? ` title="${title}"` : '';
        const externalAttrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';

        return `<a href="${href}"${titleAttr}${externalAttrs}>${text}</a>`;
      }
    }
  });
}

// The replaceTagsWithEmojis function is now imported from tag-emoji-mappings.js

// Convert markdown links [text](url) to HTML <a> tags in task display text
function renderMarkdownLinks(text) {
  return text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

// Render properties as a nice HTML card
function renderProperties(properties) {
  if (!properties || Object.keys(properties).length === 0) {
    return '';
  }

  const propCount = Object.keys(properties).length;

  // Format the YAML for display
  let yamlContent;
  try {
    yamlContent = yaml.dump(properties, { indent: 2, lineWidth: -1 });
  } catch {
    yamlContent = JSON.stringify(properties, null, 2);
  }

  // Escape HTML in the YAML content
  const escapedYaml = yamlContent
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  return `<details class="properties-toggle mb-3">
    <summary class="text-muted small" style="cursor: pointer; user-select: none;">
      <i class="fas fa-code me-1"></i>Properties (${propCount})
    </summary>
    <pre class="mt-2 p-2 rounded small" tabindex="0" style="max-height: 300px; overflow: auto;"><code>${escapedYaml}</code></pre>
  </details>`;
}

// Dataview API Implementation
// Provides a subset of Obsidian Dataview functionality for rendering dashboards
class DataviewAPI {
  constructor(vaultPath, currentFilePath, allFiles) {
    this.vaultPath = vaultPath;
    this.currentFilePath = currentFilePath;
    this.allFiles = allFiles; // Pre-loaded files
    this._outputBuffer = []; // Accumulates rendered HTML
  }

  // One index per vault path. Reading all ~10k files takes seconds, so after
  // the first build a stale index is served while it refreshes in the
  // background (see src/vault-file-index.js).
  static _fileIndexes = new Map();
  static getCachedAllFiles(vaultPath) {
    let index = DataviewAPI._fileIndexes.get(vaultPath);
    if (!index) {
      index = new VaultFileIndex(vaultPath, {
        onError: (error) => console.error('Vault file index refresh failed:', error.message)
      });
      DataviewAPI._fileIndexes.set(vaultPath, index);
    }
    return index.get();
  }

  // Query pages by folder or tag (now synchronous since files are pre-loaded)
  pages(source) {
    let files = this.allFiles;

    // Handle folder queries like "projects" or '"projects"'
    const folderMatch = source.match(/^["']?([^"']+)["']?$/);
    if (folderMatch) {
      const folder = folderMatch[1];
      files = files.filter(file => {
        return file.folder === folder || file.path.startsWith(folder + '/');
      });
    }

    return DataviewArray.from(files, file => this._withTasks(file));
  }

  _withTasks(record) {
    return withLazyTasks(record, path.join(this.vaultPath, record.path), tasks => DataviewArray.from(tasks));
  }

  // Parse date string and return a date with duration methods
  date(dateStr) {
    const d = dateStr === 'today' ? new Date() : new Date(dateStr);

    // Add duration methods like Luxon DateTime
    d.minus = function(duration) {
      const result = new Date(this);
      if (duration.days) result.setDate(result.getDate() - duration.days);
      if (duration.weeks) result.setDate(result.getDate() - (duration.weeks * 7));
      if (duration.months) result.setMonth(result.getMonth() - duration.months);
      if (duration.years) result.setFullYear(result.getFullYear() - duration.years);
      return result;
    };

    d.plus = function(duration) {
      const result = new Date(this);
      if (duration.days) result.setDate(result.getDate() + duration.days);
      if (duration.weeks) result.setDate(result.getDate() + (duration.weeks * 7));
      if (duration.months) result.setMonth(result.getMonth() + duration.months);
      if (duration.years) result.setFullYear(result.getFullYear() + duration.years);
      return result;
    };

    return d;
  }

  // Create a file link (Obsidian-style: strip .md extension from URLs)
  fileLink(filePath, embed = false, alias = null) {
    // Extract display text from alias or filename
    const displayText = alias || path.basename(filePath, '.md');

    // Create clean URL path (strip .md extension, Obsidian-style)
    let linkPath = filePath.replace(/\.md$/, '');

    // Ensure it starts with /
    if (!linkPath.startsWith('/')) {
      linkPath = '/' + linkPath;
    }

    return `<a href="${linkPath}">${displayText}</a>`;
  }

  // Render a table
  table(headers, rows) {
    let html = '<table class="dataview-table table table-striped table-hover">\n';
    html += '<thead><tr>';
    for (const header of headers) {
      html += `<th>${header}</th>`;
    }
    html += '</tr></thead>\n<tbody>';

    for (const row of rows) {
      html += '<tr>';
      for (const cell of row) {
        const cellValue = cell === null || cell === undefined ? '-' : cell;
        html += `<td>${cellValue}</td>`;
      }
      html += '</tr>\n';
    }

    html += '</tbody></table>';
    return html;
  }

  // Render a list
  list(items) {
    let html = '<ul class="dataview-list">\n';
    for (const item of items) {
      html += `<li>${formatListItem(item)}</li>\n`;
    }
    html += '</ul>';
    return html;
  }

  // Render a paragraph
  paragraph(text) {
    this._outputBuffer.push(`<p>${text}</p>`);
    return `<p>${text}</p>`;
  }

  // Get current page metadata (with tasks from file content)
  current() {
    const relPath = this.currentFilePath.replace(this.vaultPath + '/', '').replace(/^\//, '');
    const page = this.allFiles.find(f => f.path === relPath);

    const taskArray = DataviewArray.from(readTasks(this.currentFilePath));

    const fileObj = {
      path: relPath,
      name: path.basename(relPath, '.md'),
      folder: path.dirname(relPath),
      tasks: taskArray
    };

    if (page) {
      return { ...page, ...page.frontmatter, file: fileObj };
    }
    // Return basic info if page not found
    return { file: fileObj };
  }

  // Get a single page by path
  page(pagePath) {
    // Normalize the path - remove quotes, add .md if needed
    let normalizedPath = pagePath.replace(/^["']|["']$/g, '');
    if (!normalizedPath.endsWith('.md')) {
      normalizedPath += '.md';
    }

    const page = this.allFiles.find(f =>
      f.path === normalizedPath ||
      f.path === normalizedPath.replace('.md', '') + '.md'
    );

    if (page) {
      return { ...page, ...page.frontmatter, file: this._withTasks(page).file };
    }
    return null;
  }

  // Create an HTML element (accumulates in output buffer)
  el(tag, content, options = {}) {
    const { container, attr = {}, cls } = options;

    // Build attributes string
    let attrStr = '';
    if (cls) {
      attrStr += ` class="${cls}"`;
    }
    for (const [key, value] of Object.entries(attr)) {
      // Make internal links absolute (they're relative to vault root in Obsidian)
      if (key === 'href' && (cls === 'internal-link' || (attr.class && attr.class.includes('internal-link')))) {
        const absoluteHref = value.startsWith('/') ? value : '/' + value;
        attrStr += ` ${key}="${absoluteHref}"`;
      } else {
        attrStr += ` ${key}="${value}"`;
      }
    }

    // Create a pseudo-element that tracks its children and supports DOM-like APIs
    const self = this;
    const element = {
      _tag: tag,
      _attrStr: attrStr,
      _content: content,
      _children: [],
      _textContent: null,
      innerHTML: '',
      // Style proxy that accumulates CSS properties
      style: new Proxy({}, {
        _styles: {},
        set(target, prop, value) {
          target[prop] = value;
          return true;
        },
        get(target, prop) {
          return target[prop];
        }
      }),
      // Create a child element (Obsidian DOM API)
      createEl(childTag, childOptions = {}) {
        const { text, cls, type, placeholder } = childOptions;
        const childAttr = {};
        if (type) childAttr.type = type;
        if (placeholder) childAttr.placeholder = placeholder;
        const child = self.el(childTag, text || '', { cls, attr: childAttr });
        // Remove from root elements since it's a child
        if (self._rootElements) {
          const idx = self._rootElements.indexOf(child);
          if (idx !== -1) self._rootElements.splice(idx, 1);
        }
        this._children.push(child);
        return child;
      },
      // Append an existing pseudo-element as a child
      appendChild(child) {
        if (self._rootElements) {
          const idx = self._rootElements.indexOf(child);
          if (idx !== -1) self._rootElements.splice(idx, 1);
        }
        this._children.push(child);
        return child;
      },
      // Append a text node
      appendText(text) {
        this._children.push({ render: () => text.replace(/</g, '&lt;').replace(/>/g, '&gt;') });
      },
      // Set text content (replaces children)
      set textContent(text) {
        this._textContent = text;
      },
      get textContent() {
        return this._textContent;
      },
      // Render this element and all its children
      render() {
        // Build style attribute from accumulated styles
        let styleStr = '';
        const styleObj = this.style;
        const styleEntries = Object.entries(styleObj).filter(([k]) => !k.startsWith('_'));
        if (styleEntries.length > 0) {
          const cssProps = styleEntries.map(([k, v]) => {
            // Convert camelCase to kebab-case
            const kebab = k.replace(/([A-Z])/g, '-$1').toLowerCase();
            return `${kebab}: ${v}`;
          });
          styleStr = ` style="${cssProps.join('; ')}"`;
        }

        // If textContent was explicitly set, use it instead of children
        if (this._textContent !== null) {
          const escaped = this._textContent.replace(/</g, '&lt;').replace(/>/g, '&gt;');
          return `<${this._tag}${this._attrStr}${styleStr}>${escaped}</${this._tag}>`;
        }

        let childContent = this._children.map(c => c.render ? c.render() : c).join('');
        let innerContent = this._content + childContent + this.innerHTML;
        return `<${this._tag}${this._attrStr}${styleStr}>${innerContent}</${this._tag}>`;
      }
    };

    // If there's a container, add this element as a child
    if (container && container._children) {
      container._children.push(element);
    } else {
      // Root element - add to the root elements list
      if (!this._rootElements) {
        this._rootElements = [];
      }
      this._rootElements.push(element);
    }

    return element;
  }

  // IO utilities
  get io() {
    const self = this;
    return {
      async load(filePath) {
        const fullPath = path.join(self.vaultPath, filePath);
        try {
          return await fs.readFile(fullPath, 'utf-8');
        } catch (error) {
          console.error('Error loading file:', filePath, error);
          return '';
        }
      }
    };
  }

  // Obsidian app API (minimal shim for vault write operations)
  get app() {
    const self = this;
    return {
      vault: {
        adapter: {
          // Atomic write via temp-file + rename. We can't do CAS here because
          // Obsidian's adapter.write() contract is a blind overwrite and
          // vault scripts (eg. time-tracking-widget.js) pass through their
          // own read-modify-write state — they'd need to thread the baseline
          // to us before we could check it. The atomic-rename at least keeps
          // readers from observing a torn file mid-write.
          async write(filePath, content) {
            const fullPath = path.join(self.vaultPath, filePath);
            await writeFileAtomicAsync(fullPath, content);
          }
        }
      }
    };
  }

  // View - load and execute an external script
  async view(scriptPath, input = {}) {
    // Resolve the script path
    let fullScriptPath = path.join(this.vaultPath, scriptPath);
    if (!fullScriptPath.endsWith('.js')) {
      fullScriptPath += '.js';
    }

    try {
      const scriptContent = await fs.readFile(fullScriptPath, 'utf-8');

      // Create a child DataviewAPI for the view with its own output buffer
      const viewDv = new DataviewAPI(this.vaultPath, this.currentFilePath, this.allFiles);

      // Execute the script in a sandbox with dv, input, and moment available
      const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
      const scriptFn = new AsyncFunction('dv', 'input', 'moment', scriptContent);
      await scriptFn(viewDv, input, getVaultScriptMoment(getConfiguredTimezone()));

      // Get the output from the view
      const output = viewDv.getOutput();
      this._outputBuffer.push(output);

      return output;
    } catch (error) {
      console.error('Error executing view:', scriptPath, error);
      const errorHtml = `<div class="alert alert-warning">DataviewJS Error: ${error.message}</div>`;
      this._outputBuffer.push(errorHtml);
      return errorHtml;
    }
  }

  // Get all accumulated output
  getOutput() {
    // Render all root elements created with dv.el()
    const elementsHtml = (this._rootElements || []).map(el => el.render()).join('\n');
    // Combine with any direct output (from dv.paragraph, dv.table, etc.)
    return this._outputBuffer.join('\n') + elementsHtml;
  }
}

// DataviewArray - wraps an array with Dataview query methods
class DataviewArray extends Array {
  where(predicate) {
    const filtered = this.filter(item => {
      // Make frontmatter properties available directly on item
      const enrichedItem = { ...item, ...item.frontmatter };
      return predicate(enrichedItem);
    });
    return new DataviewArray(...filtered);
  }

  sort(keyOrComparator, direction = 'asc') {
    const sorted = [...this].sort((a, b) => {
      const aEnriched = { ...a, ...a.frontmatter };
      const bEnriched = { ...b, ...b.frontmatter };

      let aVal, bVal;

      if (typeof keyOrComparator === 'function') {
        aVal = keyOrComparator(aEnriched);
        bVal = keyOrComparator(bEnriched);
      } else {
        aVal = aEnriched[keyOrComparator];
        bVal = bEnriched[keyOrComparator];
      }

      // Handle null/undefined
      if (aVal === null || aVal === undefined) return 1;
      if (bVal === null || bVal === undefined) return -1;

      // Handle dates
      if (aVal instanceof Date && bVal instanceof Date) {
        return direction === 'asc' ? aVal - bVal : bVal - aVal;
      }

      // Handle strings
      if (typeof aVal === 'string' && typeof bVal === 'string') {
        const result = aVal.localeCompare(bVal);
        return direction === 'asc' ? result : -result;
      }

      // Handle numbers
      const result = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
      return direction === 'asc' ? result : -result;
    });

    return new DataviewArray(...sorted);
  }

  map(fn) {
    const mapped = Array.from(this).map((item, index) => {
      const enrichedItem = { ...item, ...item.frontmatter };
      return fn(enrichedItem, index, this);
    });
    // Return DataviewArray to maintain chainability
    return new DataviewArray(...mapped);
  }

  // Convert to regular array
  array() {
    return Array.from(this).map(item => {
      // If item has frontmatter, enrich it; otherwise return as-is
      return item.frontmatter ? { ...item, ...item.frontmatter } : item;
    });
  }

  // Filter with predicate (returns DataviewArray)
  filter(predicate) {
    const filtered = Array.from(this).filter((item, index) => {
      // If item has frontmatter, enrich it; otherwise use as-is (for already-mapped items)
      const enrichedItem = item.frontmatter ? { ...item, ...item.frontmatter } : item;
      return predicate(enrichedItem, index, this);
    });
    return new DataviewArray(...filtered);
  }

  get length() {
    return Array.from(this).length;
  }
}

// Execute DataviewJS code block
async function executeDataviewJS(code, vaultPath, currentFilePath, allFiles) {
  try {
    // Pre-load all files so dv.pages() can be synchronous
    if (!allFiles) allFiles = await DataviewAPI.getCachedAllFiles(vaultPath);
    const dv = new DataviewAPI(vaultPath, currentFilePath, allFiles);

    // Create a safe sandbox context
    const context = {
      dv,
      console: {
        log: (...args) => debug('[DataviewJS]', ...args),
        error: (...args) => debug('[DataviewJS Error]', ...args)
      }
    };

    // Collect rendered output
    let output = '';

    // Override dv.table and dv.list to capture output
    const originalTable = dv.table.bind(dv);
    const originalList = dv.list.bind(dv);
    const originalParagraph = dv.paragraph.bind(dv);

    dv.table = (...args) => {
      output += originalTable(...args);
    };

    dv.list = (...args) => {
      output += originalList(...args);
    };

    dv.paragraph = (...args) => {
      output += originalParagraph(...args);
    };

    // Create async function and execute (moment provided for Obsidian compatibility)
    const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
    const fn = new AsyncFunction('dv', 'console', 'moment', code);
    await fn(dv, context.console, getVaultScriptMoment(getConfiguredTimezone()));

    // Return both manual capture and buffer output
    const bufferOutput = dv.getOutput();
    return output + bufferOutput;
  } catch (error) {
    debug('DataviewJS execution error:', error);
    return `<div class="alert alert-danger"><strong>DataviewJS Error:</strong> ${error.message}</div>`;
  }
}

// Replace dataview and dataviewjs blocks with placeholders the page loads
// from /_block. Uses the same patterns as processDataviewDQLBlocks and
// processDataviewJSBlocks, and registers each block's full markdown so
// /_block can render it through renderMarkdownUncached.
function deferDataviewBlocks(content, filePath, urlPath, mtime) {
  const defer = (fullMatch) =>
    deferredBlockPlaceholder(urlPath, deferredBlocks.register(urlPath, filePath, 'markdown', fullMatch, mtime));
  return content
    .replace(/```dataview\n[\s\S]*?```/g, defer)
    .replace(/```dataviewjs\s*[\s\S]*?```/g, defer);
}

// Process dataviewjs code blocks in markdown content
async function processDataviewJSBlocks(content, vaultPath, currentFilePath, allFiles) {
  const codeBlockRegex = /```dataviewjs\s*([\s\S]*?)```/g;
  let processedContent = content;
  const matches = [];
  let match;

  // Collect all matches first to avoid regex index issues
  while ((match = codeBlockRegex.exec(content)) !== null) {
    matches.push({
      fullMatch: match[0],
      code: match[1],
      index: match.index
    });
  }

  // Process matches in reverse order to preserve indices
  for (let i = matches.length - 1; i >= 0; i--) {
    const { fullMatch, code: rawCode } = matches[i];

    // Remove blockquote markers (>) from code if it's inside a collapsible section
    const code = rawCode.split('\n')
      .map(line => line.replace(/^>\s*/, ''))
      .join('\n');

    try {
      debug(`Executing dataviewjs block`);
      const html = await executeDataviewJS(code, vaultPath, currentFilePath, allFiles);

      // Replace the code block with the rendered HTML
      processedContent = processedContent.replace(fullMatch, () => markDynamic(html));
    } catch (error) {
      debug('Error executing dataviewjs block:', error);
      const errorHtml = `<div class="alert alert-danger" role="alert">
        <strong>Dataview Error:</strong> ${error.message}
      </div>`;
      processedContent = processedContent.replace(fullMatch, () => markDynamic(errorHtml));
    }
  }

  return processedContent;
}

// Process Dataview DQL (query language) code blocks in markdown content
// Supports a subset of Obsidian Dataview query language
async function processDataviewDQLBlocks(content, vaultPath, currentFilePath, properties, allFiles) {
  const codeBlockRegex = /```dataview\n([\s\S]*?)```/g;
  let processedContent = content;
  const matches = [];
  let match;

  while ((match = codeBlockRegex.exec(content)) !== null) {
    matches.push({
      fullMatch: match[0],
      code: match[1].trim(),
      index: match.index
    });
  }

  const currentProperties = properties || {};

  for (let i = matches.length - 1; i >= 0; i--) {
    const { fullMatch, code } = matches[i];

    try {
      const html = await executeDQLQuery(code, vaultPath, currentFilePath, currentProperties, allFiles);
      processedContent = processedContent.replace(fullMatch, () => markDynamic(html));
    } catch (error) {
      debug('Error executing dataview DQL block:', error);
      const errorHtml = `<div class="alert alert-danger" role="alert">
        <strong>Dataview DQL Error:</strong> ${error.message}
      </div>`;
      processedContent = processedContent.replace(fullMatch, () => markDynamic(errorHtml));
    }
  }

  return processedContent;
}

// Execute a Dataview DQL query and return HTML
async function executeDQLQuery(query, vaultPath, currentFilePath, properties, allFiles) {
  const lines = query.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length === 0) return '';

  debug('DQL query lines:', lines);
  const firstLine = lines[0].toUpperCase();

  // Pattern 1: LIST WITHOUT ID item / FLATTEN this.<prop> AS item / WHERE file = this.file
  // This renders a frontmatter array property as a bullet list
  if (firstLine.startsWith('LIST')) {
    return executeDQLList(lines, vaultPath, currentFilePath, properties, allFiles);
  }

  // Pattern 2: TABLE queries
  if (firstLine.startsWith('TABLE')) {
    return executeDQLTable(lines, vaultPath, currentFilePath, properties, allFiles);
  }

  // Unsupported query type - show as code block
  return `<div class="alert alert-info"><small>Unsupported Dataview query</small></div>`;
}

// Render a single frontmatter list item as text.
// YAML parses an unquoted "- key: value" bullet as a mapping (a plain object)
// rather than a string, so String(item) would yield "[object Object]".
// Reconstruct the original "key: value" text in that case. Restrict this to
// plain objects only: other object types js-yaml can produce (e.g. Date from a
// YAML timestamp) have no useful Object.entries() and must fall through to
// String(item), which renders them correctly.
function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatListItem(item) {
  if (isPlainObject(item)) {
    return Object.entries(item)
      .map(([k, v]) => `${k}: ${v}`)
      .join(', ');
  }
  return String(item);
}

// Execute a DQL LIST query
async function executeDQLList(lines, vaultPath, currentFilePath, properties, allFiles) {
  const joinedQuery = lines.join(' ');

  // Check for: LIST WITHOUT ID item / FLATTEN this.<prop> AS item / WHERE file = this.file
  const flattenMatch = joinedQuery.match(/FLATTEN\s+this\.(\w+)\s+AS\s+(\w+)/i);
  if (flattenMatch && joinedQuery.match(/WHERE\s+file\s*=\s*this\.file/i)) {
    const propName = flattenMatch[1];
    const items = properties[propName];

    if (!items || !Array.isArray(items)) {
      return `<p class="text-muted"><em>No items in ${propName}</em></p>`;
    }

    let html = '<ul>\n';
    for (const item of items) {
      html += `<li>${formatListItem(item)}</li>\n`;
    }
    html += '</ul>\n';
    return html;
  }

  // Check for: LIST FROM "folder" WHERE ...
  const fromMatch = joinedQuery.match(/FROM\s+"([^"]+)"/i);
  if (fromMatch) {
    const folder = fromMatch[1];
    if (!allFiles) allFiles = await DataviewAPI.getCachedAllFiles(vaultPath);
    let filtered = allFiles.filter(f => f.folder === folder || f.path.startsWith(folder + '/'));

    // Apply WHERE clause if present
    const whereMatch = joinedQuery.match(/WHERE\s+(.+?)(?:SORT|LIMIT|$)/i);
    if (whereMatch) {
      const whereClause = whereMatch[1].trim();
      // Handle: contains(this.related_projects, file.name)
      const containsMatch = whereClause.match(/contains\s*\(\s*this\.(\w+)\s*,\s*file\.name\s*\)/i);
      if (containsMatch && properties) {
        const prop = properties[containsMatch[1]];
        if (Array.isArray(prop)) {
          filtered = filtered.filter(f => prop.includes(f.name));
        } else {
          filtered = [];
        }
      }
    }

    // Apply LIMIT
    const limitMatch = joinedQuery.match(/LIMIT\s+(\d+)/i);
    if (limitMatch) {
      filtered = filtered.slice(0, parseInt(limitMatch[1]));
    }

    if (filtered.length === 0) {
      return `<p class="text-muted"><em>No results</em></p>`;
    }

    let html = '<ul>\n';
    for (const file of filtered) {
      html += `<li><a href="/${file.path}">${file.name}</a></li>\n`;
    }
    html += '</ul>\n';
    return html;
  }

  return `<div class="alert alert-info"><small>Unsupported LIST query</small></div>`;
}

// Execute a DQL TABLE query
async function executeDQLTable(lines, vaultPath, currentFilePath, properties, allFiles) {
  const joinedQuery = lines.join(' ');

  // Parse FROM clause
  const fromMatch = joinedQuery.match(/FROM\s+"([^"]+)"/i);
  if (!fromMatch) {
    return `<div class="alert alert-info"><small>TABLE query requires FROM clause</small></div>`;
  }

  const folder = fromMatch[1];
  if (!allFiles) allFiles = await DataviewAPI.getCachedAllFiles(vaultPath);
  let filtered = allFiles.filter(f => f.folder === folder || f.path.startsWith(folder + '/'));

  // Parse SORT clause
  const sortMatch = joinedQuery.match(/SORT\s+file\.(\w+)\s+(ASC|DESC)?/i);
  if (sortMatch) {
    const sortField = sortMatch[1];
    const sortDir = (sortMatch[2] || 'ASC').toUpperCase();
    filtered.sort((a, b) => {
      let aVal, bVal;
      if (sortField === 'mtime') {
        // We don't have mtime in the data, sort by name as fallback
        aVal = a.name;
        bVal = b.name;
      } else {
        aVal = a.file[sortField] || a[sortField] || '';
        bVal = b.file[sortField] || b[sortField] || '';
      }
      const cmp = String(aVal).localeCompare(String(bVal));
      return sortDir === 'DESC' ? -cmp : cmp;
    });
  }

  // Parse LIMIT clause
  const limitMatch = joinedQuery.match(/LIMIT\s+(\d+)/i);
  if (limitMatch) {
    filtered = filtered.slice(0, parseInt(limitMatch[1]));
  }

  if (filtered.length === 0) {
    return `<p class="text-muted"><em>No results</em></p>`;
  }

  // Parse column definitions from TABLE WITHOUT ID ... FROM
  const colSection = joinedQuery.match(/TABLE\s+(?:WITHOUT\s+ID\s+)?([\s\S]+?)\s+FROM/i);
  const withoutId = /TABLE\s+WITHOUT\s+ID/i.test(joinedQuery);

  // Default columns: just file link
  let html = '<table class="table table-striped table-hover table-sm">\n<thead><tr>';

  if (!withoutId) {
    html += '<th>File</th>';
  }

  // Parse column expressions
  let columns = [];
  if (colSection) {
    const colStr = colSection[1];
    columns = colStr.split(',').map(c => {
      const asMatch = c.trim().match(/(.+?)\s+as\s+"([^"]+)"/i);
      if (asMatch) {
        return { expr: asMatch[1].trim(), label: asMatch[2] };
      }
      return { expr: c.trim(), label: c.trim() };
    });

    for (const col of columns) {
      html += `<th>${col.label}</th>`;
    }
  }

  html += '</tr></thead>\n<tbody>\n';

  for (const file of filtered) {
    html += '<tr>';
    if (!withoutId) {
      html += `<td><a href="/${file.path}">${file.name}</a></td>`;
    }
    for (const col of columns) {
      let value = '';
      if (col.expr === 'file.link') {
        value = `<a href="/${file.path}">${file.name}</a>`;
      } else if (col.expr.startsWith('file.')) {
        value = file.file[col.expr.replace('file.', '')] || '';
      } else {
        value = String(col.expr);
      }
      html += `<td>${value}</td>`;
    }
    html += '</tr>\n';
  }

  html += '</tbody></table>\n';
  return html;
}

// Process inline dataview expressions ($= syntax and =this.property syntax)
async function processInlineDataview(content, properties, vaultPath, currentFilePath, allFiles) {
  // First, handle simple =this.property syntax (Obsidian Dataview style)
  // Match =this.property where property segments are alphanumeric/underscore
  // Must not be inside backticks or code blocks
  const thisPropertyRegex = /=this\.([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*)/g;

  let thisMatch;
  const thisMatches = [];
  while ((thisMatch = thisPropertyRegex.exec(content)) !== null) {
    thisMatches.push({
      fullMatch: thisMatch[0],
      propPath: thisMatch[1],
      index: thisMatch.index
    });
  }

  // Process =this.property matches in reverse to maintain indices
  for (let i = thisMatches.length - 1; i >= 0; i--) {
    const { fullMatch, propPath, index } = thisMatches[i];
    const value = resolveDataviewPath(properties, propPath);
    const displayValue = formatInlineDataviewValue(value, '');

    content = content.substring(0, index) +
              displayValue +
              content.substring(index + fullMatch.length);
  }

  // Then handle $= expressions inside backticks: `$= expression`
  const inlineRegex = /`\$=\s*([^`]+?)`/g;

  const matches = [];
  let match;
  while ((match = inlineRegex.exec(content)) !== null) {
    matches.push({
      fullMatch: match[0],
      expression: match[1].trim(),
      index: match.index
    });
  }

  // Process in reverse to maintain indices
  for (let i = matches.length - 1; i >= 0; i--) {
    const { fullMatch, expression } = matches[i];

    try {
      let result;

      // Handle this.property syntax
      if (expression.startsWith('this.')) {
        result = formatInlineDataviewValue(resolveDataviewPath(properties, expression.substring(5)), '');
      } else if (expression.includes('dv.')) {
        // Execute dv expressions (dv.pages, dv.current, etc.) using DataviewAPI
        if (!allFiles) allFiles = await DataviewAPI.getCachedAllFiles(vaultPath);
        const dv = new DataviewAPI(vaultPath, currentFilePath, allFiles);
        // Inline expressions are synchronous, so we can just evaluate directly
        const fn = new Function('dv', `return ${expression}`);
        result = fn(dv);
        // Marked so pages whose only query is inline still get a short cache TTL
        if (result !== undefined) result = markDynamic(String(result));
      } else {
        result = fullMatch; // Keep original if we can't process
      }

      if (result !== undefined && result !== fullMatch) {
        content = content.substring(0, matches[i].index) +
                  result +
                  content.substring(matches[i].index + fullMatch.length);
      }
    } catch (error) {
      debug('Error processing inline dataview:', error);
      // Keep the original expression on error
    }
  }

  return content;
}

// LRU map for task query results (capped at 200 entries, TTL 30 seconds)
class LRUMap {
  constructor(maxSize = 200) {
    this.maxSize = maxSize;
    this.cache = new Map();
  }
  get(key) {
    if (!this.cache.has(key)) return undefined;
    const value = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }
  set(key, value) {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, value);
    if (this.cache.size > this.maxSize) {
      this.cache.delete(this.cache.keys().next().value);
    }
  }
  clear() {
    this.cache.clear();
  }
}

const taskQueryCache = new LRUMap(200);
const TASK_QUERY_CACHE_TTL = 30000; // 30 seconds

// Postpone (⏩) button shown at the end of an open task that has a scheduled
// and/or due date, like Obsidian Tasks. Clicks are handled by event delegation
// in the markdown page script and POST to /task/postpone.
function postponeButtonHtml(filePath, lineNumber) {
  return ` <button type="button" class="task-postpone" data-file="${filePath}" data-line="${lineNumber}" title="Postpone task" aria-label="Postpone task"><i class="fas fa-forward"></i></button>`;
}

// Postpone button for a task from executeTasksQuery, or '' if it can't be postponed
function taskPostponeButton(task) {
  if (task.isDone || task.isCancelled) return '';
  if (!task.scheduledDate && !task.dueDate) return '';
  if (!task.filePath || !task.lineNumber) return '';
  return postponeButtonHtml(task.filePath, task.lineNumber);
}

// Execute Obsidian Tasks query and return matching tasks
// Obsidian Tasks priority markers, keyed on the priority name: the numeric
// score can't tell "lowest" (0) from no priority at all.
const PRIORITY_MARKERS = { highest: '🔺', high: '⏫', medium: '🔼', low: '🔽', lowest: '⏬' };

function priorityMarker(task) {
  const marker = PRIORITY_MARKERS[task.priorityText];
  return marker ? `${marker} ` : '';
}

async function executeTasksQuery(query, queryContext = {}) {
  const db = getReadOnlyDatabase();

  // Remove blockquote markers (>) from query lines
  const lines = query.trim().split('\n')
    .map(l => l.replace(/^>\s*/, '').trim())
    .filter(Boolean);

  // Parse query components
  let filters = [];
  let functionFilters = [];
  let sortDirectives = [];
  let groupBy = null;

  for (const line of lines) {
    if (line.startsWith('filter by function ')) {
      const code = line.replace('filter by function ', '').trim();
      functionFilters.push(code);
    } else if (line.startsWith('sort by')) {
      const directive = parseSortLine(line);
      if (directive) sortDirectives.push(directive);
    } else if (line.startsWith('group by')) {
      groupBy = line.replace('group by ', '').trim();
    } else {
      filters.push(line);
    }
  }

  // Backwards compat: extract single sortBy/sortReverse for existing code paths
  const fieldSort = sortDirectives.find(s => s.type === 'field');
  let sortBy = fieldSort ? fieldSort.field : null;
  let sortReverse = fieldSort ? fieldSort.reverse : false;

  // Check cache first
  const queryContextHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(queryContext || {}))
    .digest('hex');
  const cacheKey = JSON.stringify({ filters, functionFilters, sortDirectives, groupBy, queryContextHash });
  const cached = taskQueryCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp < TASK_QUERY_CACHE_TTL)) {
    debug(`[TASK QUERY CACHE HIT] ${filters.join(', ')}`);
    return cached.result;
  }

  // Compute today/tomorrow in the user's configured timezone, not UTC
  const tz = getConfiguredTimezone();
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: tz }); // YYYY-MM-DD
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = tomorrow.toLocaleDateString('en-CA', { timeZone: tz });

  // Helper function to parse relative dates
  const parseRelativeDate = (dateStr) => {
    const match = dateStr.match(/in (\d+) (days?|weeks?|months?)/);
    if (match) {
      const amount = parseInt(match[1]);
      const unit = match[2];
      const date = new Date();

      if (unit.startsWith('day')) {
        date.setDate(date.getDate() + amount);
      } else if (unit.startsWith('week')) {
        date.setDate(date.getDate() + (amount * 7));
      } else if (unit.startsWith('month')) {
        date.setMonth(date.getMonth() + amount);
      }

      return date.toLocaleDateString('en-CA', { timeZone: tz });
    }
    return dateStr; // Return as-is if not a relative date
  };

  // Build SQL query for the tasks table
  let sqlWhere = [];
  let sqlParams = [];

  // Analyze filters to build SQL WHERE clauses
  for (const filter of filters) {
    const createdAfterDate = parseCreatedAfterDate(filter, tz);
    if (createdAfterDate) {
      sqlWhere.push(`json_extract(metadata, '$.created_date') > ?`);
      sqlParams.push(createdAfterDate);
      continue;
    }

    if (filter === 'done') {
      sqlWhere.push(`status = 'completed'`);
    } else if (filter === 'not done') {
      sqlWhere.push(`status = 'open'`);
    } else if (filter === 'done today') {
      sqlWhere.push(`status = 'completed'`);
      sqlWhere.push(`DATE(completed_at) = '${todayStr}'`);
    } else if (/^done on \d{4}-\d{2}-\d{2}$/.test(filter)) {
      const doneOnDate = filter.replace('done on ', '').trim();
      sqlWhere.push(`status = 'completed'`);
      sqlWhere.push(`DATE(completed_at) = '${doneOnDate}'`);
    } else if (filter.includes('OR') && filter.includes('before tomorrow')) {
      // Handle "(scheduled before tomorrow) OR (due before tomorrow)"
      sqlWhere.push(`(due_date <= '${todayStr}' OR json_extract(metadata, '$.scheduled_date') <= '${todayStr}')`);
    } else if (filter.includes('OR') && filter.includes('after tomorrow')) {
      // Parse end date from filter (look for "before in X weeks/days" pattern)
      const endDateMatch = filter.match(/before (in \d+ \w+)/);
      const endDateStr = endDateMatch ? parseRelativeDate(endDateMatch[1]) : tomorrowStr;

      // Handle upcoming tasks with dynamic date limits
      sqlWhere.push(`(
        (due_date > '${tomorrowStr}' AND due_date <= '${endDateStr}') OR
        (json_extract(metadata, '$.scheduled_date') > '${todayStr}' AND json_extract(metadata, '$.scheduled_date') <= '${endDateStr}')
      )`);
    } else if (filter.includes('has scheduled date')) {
      sqlWhere.push(`json_extract(metadata, '$.scheduled_date') IS NOT NULL`);
    } else if (filter.includes('has due date')) {
      sqlWhere.push(`due_date IS NOT NULL`);
    }
  }

  // Get tasks from database
  let taskRows = [];
  try {
    const whereClause = sqlWhere.length > 0 ? `WHERE ${sqlWhere.join(' AND ')}` : '';
    const sql = `
      SELECT id, title, status, priority, due_date, completed_at, metadata, source
      FROM tasks
      ${whereClause}
    `;
    taskRows = db.prepare(sql).all(...sqlParams);
    debug(`SQL filtered: ${taskRows.length} tasks from tasks table`);
  } catch (error) {
    debug('Error querying tasks table:', error.message);
    taskRows = [];
  }

  // Priority mapping (text to numeric for sorting)
  const priorityMap = { highest: 4, high: 3, medium: 2, low: 1, lowest: 0 };

  // Convert to standard task format
  const tasks = taskRows.map(row => {
    const metadata = row.metadata ? JSON.parse(row.metadata) : {};
    const scheduledDate = metadata.scheduled_date ? new Date(metadata.scheduled_date + 'T00:00:00') : null;
    const dueDate = row.due_date ? new Date(row.due_date + 'T00:00:00') : null;
    const doneDate = row.completed_at ? new Date(row.completed_at) : null;
    const createdDate = metadata.created_date ? new Date(metadata.created_date + 'T00:00:00') : null;

    // Get vault-relative file path from metadata
    const vaultPrefix = `${getVaultPath()}/`;
    const filePath = metadata.file_path
      ? (metadata.file_path.startsWith(vaultPrefix) ? metadata.file_path.slice(vaultPrefix.length) : metadata.file_path)
      : null;
    const lineNumber = metadata.line_number || null;

    return {
      id: row.id,
      text: row.title,
      originalText: row.title,
      isDone: row.status === 'completed',
      isCancelled: row.status === 'cancelled',
      scheduledDate,
      dueDate,
      doneDate,
      priority: priorityMap[row.priority] || 0,
      priorityText: row.priority,
      happens: scheduledDate || dueDate,
      createdDate,
      source: row.source,
      filePath: filePath,
      lineNumber: lineNumber,
      file: {
        path: filePath,
        filename: filePath ? path.basename(filePath) : ''
      }
    };
  });

  // Apply any remaining JavaScript filters
  let filtered = tasks;
  for (const filter of filters) {
    if (filter === 'no scheduled date') {
      filtered = filtered.filter(t => !t.scheduledDate);
    } else if (filter === 'no due date') {
      filtered = filtered.filter(t => !t.dueDate);
    } else if (filter.startsWith('path includes ')) {
      const pathPattern = filter.replace('path includes ', '').trim();
      filtered = filtered.filter(t => t.filePath && t.filePath.includes(pathPattern));
    } else if (filter.startsWith('path does not include ')) {
      const pathPattern = filter.replace('path does not include ', '').trim();
      filtered = filtered.filter(t => !t.filePath || !t.filePath.includes(pathPattern));
    }
  }

  for (const filterCode of functionFilters) {
    filtered = filtered.filter(task => runTasksFilterFunction(task, filterCode, queryContext, debug));
  }

  // Queries scoped to routines (e.g. a routine's own checklist) keep their individual steps
  if (isCollapseRoutinesEnabled()) {
    const routineInfo = getRoutineInfoMapForDate(db, todayStr);
    const queryTargetsRoutines = filters.some(filter => {
      if (!filter.startsWith('path includes ')) return false;
      const pathPattern = filter.replace('path includes ', '').trim();
      return [...routineInfo.keys()].some(filePath => filePath.includes(pathPattern));
    });
    if (!queryTargetsRoutines && filtered.some(t => isRoutinePath(t.filePath, routineInfo))) {
      filtered = collapseRoutineTasks(filtered, routineInfo, currentHHMM(tz));
    }
  }

  // Sort - apply directives in order (first = primary, last = least significant)
  sortTasks(filtered, sortDirectives, debug);

  // Group
  if (groupBy === 'happens') {
    const grouped = new Map();
    for (const task of filtered) {
      const date = task.happens;
      const key = date ? formatDate(date) : 'No date';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(task);
    }

    // Sort groups by date
    const sortedGroups = Array.from(grouped.entries()).sort((a, b) => {
      if (a[0] === 'No date') return 1;
      if (b[0] === 'No date') return -1;
      return a[0].localeCompare(b[0]);
    });

    const result = { grouped: sortedGroups };
    taskQueryCache.set(cacheKey, { result, timestamp: Date.now() });
    return result;
  } else if (groupBy && groupBy.startsWith('created')) {
    const grouped = new Map();
    for (const task of filtered) {
      const key = task.createdDate
        ? formatDate(task.createdDate)
        : 'No date';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(task);
    }

    const reverse = groupBy.endsWith(' reverse');
    const sortedGroups = sortCreatedGroups(Array.from(grouped.entries()), reverse);

    const result = { grouped: sortedGroups };
    taskQueryCache.set(cacheKey, { result, timestamp: Date.now() });
    return result;
  } else if (groupBy && groupBy.startsWith('function ')) {
    const groupExpr = groupBy.replace(/^function\s+/, '').trim();
    const usesLegacyTaskPathOrdering = /\btask\.file\.path\b/.test(groupExpr);
    const isRoutineGroup = (groupKey) => String(groupKey || '').toLowerCase().includes('routines/');
    const grouped = new Map();
    for (const task of filtered) {
      const key = runTasksGroupFunction(task, groupExpr, queryContext, debug) || 'Unknown file';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(task);
    }

    const sortedGroups = Array.from(grouped.entries()).sort((a, b) => {
      if (usesLegacyTaskPathOrdering) {
        const aIsRoutine = isRoutineGroup(a[0]);
        const bIsRoutine = isRoutineGroup(b[0]);
        if (aIsRoutine !== bIsRoutine) return aIsRoutine ? 1 : -1;
        if (aIsRoutine && bIsRoutine) return b[0].localeCompare(a[0]);
      }
      return a[0].localeCompare(b[0]);
    });

    const result = { grouped: sortedGroups, groupType: 'custom' };
    taskQueryCache.set(cacheKey, { result, timestamp: Date.now() });
    return result;
  }

  const result = { tasks: filtered };
  taskQueryCache.set(cacheKey, { result, timestamp: Date.now() });
  return result;
}

// Process tasks code blocks in markdown content
async function processTasksCodeBlocks(content, skipBlockquotes = false) {
  // Match both with and without newlines, and handle different line endings
  const codeBlockRegex = /```tasks\s*([\s\S]*?)```/g;
  let processedContent = content;
  const matches = [];
  let match;

  // Collect all matches first to avoid regex index issues
  while ((match = codeBlockRegex.exec(content)) !== null) {
    // Check if this match is inside a blockquote by looking at the line it's on
    const beforeMatch = content.substring(0, match.index);
    const afterLastNewline = beforeMatch.lastIndexOf('\n');
    const lineStart = beforeMatch.substring(afterLastNewline + 1);
    const isInBlockquote = lineStart.startsWith('>');

    // Skip blockquote tasks if requested
    if (skipBlockquotes && isInBlockquote) {
      debug(`Skipping tasks block in blockquote`);
      continue;
    }

    matches.push({
      fullMatch: match[0],
      query: match[1]
    });
  }

  debug(`Found ${matches.length} tasks code blocks to process`);

  // Process each match
  for (const { fullMatch, query } of matches) {
    debug(`Processing query:`, query);
    const result = await executeTasksQuery(query);

    let replacement = '<div class="tasks-query-result">\n';

    if (result.grouped) {
      // Render grouped results
      for (const [groupKey, tasks] of result.grouped) {
        if (tasks.length === 0) continue;

        // Format header based on group type
        let dateHeader = groupKey;
        if (result.groupType !== 'custom' && groupKey !== 'No date') {
          // Only parse as date if we're grouping by date
          const d = new Date(groupKey + 'T00:00:00');
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const tomorrow = new Date(today);
          tomorrow.setDate(tomorrow.getDate() + 1);

          if (!isNaN(d.getTime())) {
            if (d.toDateString() === today.toDateString()) {
              dateHeader = 'Today';
            } else if (d.toDateString() === tomorrow.toDateString()) {
              dateHeader = 'Tomorrow';
            } else {
              dateHeader = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
            }
          }
        }

        replacement += `<h4>${dateHeader}</h4>\n<ul>\n`;
        for (const task of tasks) {
          if (task.type === 'routine') {
            replacement += renderRoutineSummaryItem(task);
            continue;
          }
          const checkbox = task.isDone ? 'checked' : '';
          const taskClass = task.isCancelled ? 'task-cancelled' : (task.isDone ? 'task-done' : '');
          const priorityIcon = priorityMarker(task);
          // Strip blockquote markers from task text (tasks inside callouts have "> - [ ] text")
          let displayText = renderMarkdownLinks(replaceTagsWithEmojis(task.text.replace(/^>\s*-\s*\[([ xX-])\]\s*/, '')));
          // Add completion date if task is done
          if (task.isDone && task.doneDate) {
            const dateStr = formatDate(task.doneDate);
            displayText += ` ✅ ${dateStr}`;
          }
          // Add cancelled indicator if task is cancelled
          if (task.isCancelled) {
            displayText += ` <span class="text-muted task-cancelled-suffix">(cancelled)</span>`;
          }

          // Use task.id directly for the link (tasks come from tasks table)
          const taskLink = task.id ? `/task/${task.id}` : '';

          replacement += `<li data-task-id="${task.id || ''}" class="${taskClass}">`;
          replacement += `<input type="checkbox" ${checkbox}${task.isCancelled ? ` ${CANCELLED_CHECKBOX_ATTRS}` : ''} class="task-checkbox${task.isCancelled ? ' task-cancelled' : ''}" data-task-id="${task.id || ''}" data-file="${task.filePath || ''}" data-line="${task.lineNumber || ''}"> `;
          if (taskLink) {
            replacement += `<a href="${taskLink}" style="text-decoration: none; color: inherit;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${priorityIcon}${displayText}</a>`;
          } else {
            replacement += `${priorityIcon}${displayText}`;
          }
          replacement += `</li>\n`;
        }
        replacement += '</ul>\n';
      }
    } else {
      // Render ungrouped results
      if (result.tasks.length > 0) {
        replacement += '<ul>\n';
        for (const task of result.tasks) {
          const checkbox = task.isDone ? 'checked' : '';
          const taskClass = task.isCancelled ? 'task-cancelled' : (task.isDone ? 'task-done' : '');
          const priorityIcon = priorityMarker(task);
          let displayText = renderMarkdownLinks(replaceTagsWithEmojis(task.text));
          // Add completion date if task is done
          if (task.isDone && task.doneDate) {
            const dateStr = formatDate(task.doneDate);
            displayText += ` ✅ ${dateStr}`;
          }
          // Add cancelled indicator if task is cancelled
          if (task.isCancelled) {
            displayText += ` <span class="text-muted task-cancelled-suffix">(cancelled)</span>`;
          }

          // Use task.id directly for the link
          const taskLink = task.id ? `/task/${task.id}` : '';

          replacement += `<li data-task-id="${task.id || ''}" class="${taskClass}">`;
          replacement += `<input type="checkbox" ${checkbox}${task.isCancelled ? ` ${CANCELLED_CHECKBOX_ATTRS}` : ''} class="task-checkbox${task.isCancelled ? ' task-cancelled' : ''}" data-task-id="${task.id || ''}" data-file="${task.filePath || ''}" data-line="${task.lineNumber || ''}"> `;
          if (taskLink) {
            replacement += `<a href="${taskLink}" style="text-decoration: none; color: inherit;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${priorityIcon}${displayText}</a>`;
          } else {
            replacement += `${priorityIcon}${displayText}`;
          }
          replacement += `</li>\n`;
        }
        replacement += '</ul>\n';
      } else {
        replacement += '<p class="text-muted">No matching tasks</p>\n';
      }
    }

    replacement += '</div>';

    processedContent = processedContent.replace(fullMatch, replacement);
  }

  return processedContent;
}


// Inner HTML of a ```tasks block's result list (without the wrapper div)
function renderRoutineSummaryItem(task) {
  const remaining = task.remainingSteps
    ? ` <span class="text-muted">(${task.remainingSteps} remaining)</span>`
    : '';
  return `<li class="routine-summary"><a href="/${escapeHtmlEntities(encodeURI(task.filePath))}">${escapeHtmlEntities(task.text)}</a>${remaining}</li>\n`;
}

// One task in a ```tasks block's result list.
//
// An embed gets the same checkbox, priority and text, but none of what only
// the page's own script can use: the ids, the file and line, the link to the
// task page and the postpone button. Those were most of each item's bytes,
// and the TRMNL display's polling refuses a page over 100 KB, which a day
// with a long "Completed Today" list was enough to pass.
function renderQueryTaskItem(task, { embed = false } = {}) {
  if (task.type === 'routine') return renderRoutineSummaryItem(task);

  const checkbox = task.isDone ? 'checked' : '';
  const taskClass = task.isCancelled ? 'task-cancelled' : (task.isDone ? 'task-done' : '');
  const priorityIcon = priorityMarker(task);
  // Strip blockquote markers from task text (tasks inside callouts have "> - [ ] text")
  let displayText = renderMarkdownLinks(replaceTagsWithEmojis(task.text.replace(/^>\s*-\s*\[([ xX-])\]\s*/, '')));
  if (task.isDone && task.doneDate) {
    const dateStr = formatDate(task.doneDate);
    displayText += ` ✅ ${dateStr}`;
  }
  // Add cancelled indicator if task is cancelled
  if (task.isCancelled) {
    displayText += ` <span class="text-muted task-cancelled-suffix">(cancelled)</span>`;
  }

  if (embed) {
    const classAttr = taskClass ? ` class="${taskClass}"` : '';
    return `<li${classAttr}><input type="checkbox" ${checkbox} class="task-checkbox"> ${priorityIcon}${displayText}</li>\n`;
  }

  const taskLink = task.id ? `/task/${task.id}` : '';
  let html = `<li data-task-id="${task.id || ''}" class="${taskClass}">`;
  html += `<input type="checkbox" ${checkbox}${task.isCancelled ? ` ${CANCELLED_CHECKBOX_ATTRS}` : ''} class="task-checkbox${task.isCancelled ? ' task-cancelled' : ''}" data-task-id="${task.id || ''}" data-file="${task.filePath || ''}" data-line="${task.lineNumber || ''}"> `;
  if (taskLink) {
    html += `<a href="${taskLink}" style="text-decoration: none; color: inherit;">${priorityIcon}${displayText}</a>`;
  } else {
    html += `${priorityIcon}${displayText}`;
  }
  html += taskPostponeButton(task);
  html += `</li>\n`;
  return html;
}

function renderTasksQueryListHtml(queryResult, { embed = false } = {}) {
  let tasksHtml = '';
  if (queryResult.grouped) {
    for (const [groupKey, tasks] of queryResult.grouped) {
      if (tasks.length === 0) continue;

      // Format header
      let dateHeader = groupKey;
      if (queryResult.groupType !== 'custom' && groupKey !== 'No date') {
        const d = new Date(groupKey + 'T00:00:00');
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        if (!isNaN(d.getTime())) {
          if (d.toDateString() === today.toDateString()) {
            dateHeader = 'Today';
          } else if (d.toDateString() === tomorrow.toDateString()) {
            dateHeader = 'Tomorrow';
          } else {
            dateHeader = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
          }
        }
      }

      tasksHtml += `<h4>${dateHeader}</h4>\n<ul>\n`;
      for (const task of tasks) {
        tasksHtml += renderQueryTaskItem(task, { embed });
      }
      tasksHtml += '</ul>\n';
    }
  } else {
    if (queryResult.tasks.length > 0) {
      tasksHtml += '<ul>\n';
      for (const task of queryResult.tasks) {
        tasksHtml += renderQueryTaskItem(task, { embed });
      }
      tasksHtml += '</ul>\n';
    } else {
      tasksHtml += '<p class="text-muted">No matching tasks</p>\n';
    }
  }
  return tasksHtml;
}

// The source of a rendered code block, from marked's escaped <code> text
function decodeCodeText(text) {
  return text.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&#x27;/g, "'");
}

async function renderTasksQueryResult(query, urlPath, { embed = false } = {}) {
  const queryResult = await executeTasksQuery(query, buildTasksQueryContext(urlPath));
  // Query results are inserted after the page-wide emoji conversion has run.
  return `<div class="tasks-query-result">\n${convertEmojisToIcons(renderTasksQueryListHtml(queryResult, { embed }))}</div>`;
}

// Uncached Markdown rendering (original implementation)
// Options:
//   embed        - minimal HTML for embedding; no postpone buttons
//   deferBlocks  - leave placeholders for query blocks; the page loads them from /_block
//   bodyMarkdown - render this markdown instead of the file's body (the file still
//                  supplies frontmatter); used to render a single deferred block
//   bodyOnly     - return the rendered content HTML without the page around it
async function renderMarkdownUncached(filePath, urlPath, options = {}) {
  debug('renderMarkdown called for:', urlPath);
  const fileMtime = options.fileMtime ?? null;
  let content = await fs.readFile(filePath, 'utf-8');

  // IMPORTANT: Save the original content BEFORE any modifications
  // This is needed for accurate line tracking when mapping checkboxes
  const originalContent = content;

  // Parse YAML frontmatter
  const { properties, contentWithoutFrontmatter } = parseFrontmatter(content);
  content = options.bodyMarkdown ?? contentWithoutFrontmatter;

  // Calculate frontmatter offset for accurate line numbers
  const frontmatterOffset = originalContent.length - contentWithoutFrontmatter.length > 0
    ? originalContent.substring(0, originalContent.length - contentWithoutFrontmatter.length).split('\n').length - 1
    : 0;

  // Ensure the relative file path includes .md extension for task IDs
  let relativeFilePath = urlPath.startsWith('/') ? urlPath.slice(1) : urlPath;
  if (!relativeFilePath.endsWith('.md')) {
    relativeFilePath += '.md';
  }

  // Insert metadata markers that won't break marked.js checkbox detection
  // We'll use {data-file="..." data-line="..."} which marked.js will pass through
  // Updated regex to also match tasks inside blockquotes (lines starting with >) and cancelled tasks
  const taskRegex = /^((?:\s*>)*\s*)- \[[ x-]\] (.+)$/i;
  const contentLines = content.split('\n'); // content is WITHOUT frontmatter
  // Embeds have no page script, so a postpone button there would do nothing
  const showPostpone = !options.embed;
  const postponableLines = new Set(); // original file line numbers

  for (let i = 0; i < contentLines.length; i++) {
    const line = contentLines[i];
    const match = line.match(taskRegex);
    if (match) {
      const lineNumber = i + 1 + frontmatterOffset; // Add offset to get original file line number
      const prefix = match[1]; // This now includes any > prefixes
      const isChecked = line.includes('[x]') || line.includes('[X]');
      const isCancelled = line.includes('[-]');
      const taskText = match[2];
      if (showPostpone && isPostponable(line)) postponableLines.add(lineNumber);

      // Add metadata as a suffix that marked.js will preserve
      // Convert cancelled tasks to unchecked for markdown parser, but preserve cancelled state in metadata
      const checkboxState = isChecked ? 'x' : ' '; // Always use valid markdown checkbox states
      const metadata = isCancelled ? `{data-file="${relativeFilePath}" data-line="${lineNumber}" data-cancelled="true"}` : `{data-file="${relativeFilePath}" data-line="${lineNumber}"}`;
      contentLines[i] = `${prefix}- [${checkboxState}] ${taskText} ${metadata}`;
    }
  }
  content = contentLines.join('\n');

  // NOTE: Tasks code blocks are processed AFTER markdown rendering to avoid
  // breaking HTML when tasks blocks are inside list items. See post-rendering
  // processing below for <pre><code class="language-tasks"> blocks.

  // Process dataview code blocks before rendering (only scan vault if needed)
  const vaultPath = VAULT_PATH;
  const hasDataview = content.includes('```dataview') || content.includes('```dataviewjs') || content.includes('=this.') || content.includes('$=');
  if (hasDataview && options.deferBlocks) {
    content = deferDataviewBlocks(content, filePath, urlPath, fileMtime);
    // Inline expressions stay inline; they fetch the file index only if they use dv
    content = await processInlineDataview(content, properties, vaultPath, filePath);
  } else if (hasDataview) {
    const allFiles = await DataviewAPI.getCachedAllFiles(vaultPath);
    content = await processDataviewDQLBlocks(content, vaultPath, filePath, properties, allFiles);
    content = await processDataviewJSBlocks(content, vaultPath, filePath, allFiles);

    // Process inline dataview expressions
    content = await processInlineDataview(content, properties, vaultPath, filePath, allFiles);
  }

  // Role-agent sections (in daily plans; older diaries) render as cards (plugins/roles/web-cards.js)
  content = roleBlocksToCards(content);

  // A daily plan's Completed Today list folds into one line with its count,
  // except on an embed: the TRMNL display can't open a fold
  if (!options.embed) content = collapseCompletedToday(content);

  // Don't process collapsible sections here - we'll do it after markdown rendering

  const lines = content.split('\n');

  // Extract title from first H1 if it exists
  let pageTitle = path.basename(urlPath, '.md');
  let contentToRender = content;
  const titleMatch = options.bodyOnly ? null : content.match(/^# (.+)$/m);
  if (titleMatch) {
    pageTitle = titleMatch[1];
    // Remove the title from content so it's not duplicated
    contentToRender = content.replace(/^# .+\n?/m, '');
  }

  // Replace tags with emojis in the markdown content
  contentToRender = replaceTagsWithEmojis(contentToRender);

  // Convert Obsidian wiki links [[link|text]] to standard markdown links
  contentToRender = convertWikiLinks(contentToRender, urlPath);

  // Find all checkbox lines in the ORIGINAL content (before modifications)
  // We need to exclude checkboxes inside ```tasks blocks since those are rendered separately
  const checkboxLines = [];
  let inTasksBlock = false;

  contentLines.forEach((line, index) => {
    // Check if we're entering or leaving a ```tasks block
    if (line.match(/^```tasks/)) {
      inTasksBlock = true;
    } else if (inTasksBlock && line === '```') {
      inTasksBlock = false;
    } else if (!inTasksBlock && line.match(/^(\s*)-\s*\[([x\s-])\]\s*/i)) {
      // Only include checkboxes that are NOT inside ```tasks blocks
      // DEPRECATED: Extract task ID if present (old task-id system, keeping for compatibility)
      const taskIdMatch = line.match(/<![-—]+ task-id: ([a-f0-9]{32}) [-—]+>/);
      checkboxLines.push({
        lineNumber: index,
        isChecked: line.match(/^(\s*)-\s*\[[xX]\]\s*/i) !== null,
        isCancelled: line.match(/^(\s*)-\s*\[-\]\s*/i) !== null,
        taskId: taskIdMatch ? taskIdMatch[1] : null
      });
    }
  });
  
  // Custom link renderer, checkbox renderer, and heading IDs registered globally via marked.use()
  // breaks: true makes single newlines render as <br>, matching Obsidian's default behavior
  let htmlContent = marked.parse(contentToRender, { breaks: true });

  // Generate TOC from the parsed headings (must be called after marked.parse)
  const headings = getHeadingList();
  const toc = generateTableOfContentsHtml(headings);
  htmlContent = renderTableOfContentsCodeBlocks(htmlContent, headings);

  // Convert emojis to Font Awesome icons
  htmlContent = convertEmojisToIcons(htmlContent);
  
  // Enhance tables with MDBootstrap styling
  htmlContent = htmlContent.replace(/<table>/g, '<table class="table table-hover table-striped">');
  
  // Process Obsidian callouts in rendered blockquotes
  // First handle callouts that contain task queries (which appear as code blocks in the HTML)
  htmlContent = await (async () => {
    // Match blockquotes with Obsidian callout syntax that contain code blocks
    // Marked.js adds class="language-tasks" to the code tag
    const calloutWithCodeRegex = /<blockquote>\n?<p>\[!(note|info|todo|abstract|summary|tldr|success|check|done|tip|hint|important|question|help|faq|warning|caution|attention|failure|fail|missing|danger|error|bug|example|quote|cite)\]([-+]?)\s*(.*?)<\/p>\n?<pre(?:[^>]*)><code(?:\s+class="[^"]*language-tasks[^"]*"[^>]*)?>([\s\S]*?)<\/code><\/pre>([\s\S]*?)<\/blockquote>/gi;

    let result = htmlContent;
    const matches = [];
    let match;

    // Collect all matches
    while ((match = calloutWithCodeRegex.exec(htmlContent)) !== null) {
      matches.push({
        fullMatch: match[0],
        type: match[1],
        modifier: match[2],
        title: match[3],
        query: decodeCodeText(match[4]),
        additionalContent: match[5]
      });
    }

    // Process each match
    for (const { fullMatch, type, modifier, title, query, additionalContent } of matches) {
      debug(`Processing Obsidian callout with tasks query`);

      // Execute the tasks query, or leave a placeholder the browser fills in
      const tasksResultHtml = options.deferBlocks
        ? deferredBlockPlaceholder(urlPath, deferredBlocks.register(urlPath, filePath, 'tasks', query, fileMtime), { countsTasks: true })
        : await renderTasksQueryResult(query, urlPath, { embed: options.embed });

      // Build the callout HTML
      const calloutType = type.toLowerCase();
      const isCollapsed = modifier === '-';
      const openAttr = isCollapsed ? '' : ' open';
      const calloutTitle = title.trim() || calloutType.charAt(0).toUpperCase() + calloutType.slice(1);

      // A folded list says how many tasks it hides
      const countAttr = taskCountAttr({ collapsed: isCollapsed, deferred: options.deferBlocks, resultHtml: tasksResultHtml });

      const replacement = `<details${openAttr} class="task-section callout-${calloutType}">
<summary${countAttr}>${calloutTitle}</summary>
<div class="section-content">
${tasksResultHtml}
${additionalContent.trim()}
</div>
</details>`;

      result = result.replace(fullMatch, replacement);
    }

    return result;
  })();

  // Then handle regular Obsidian callouts without task queries
  htmlContent = htmlContent.replace(/<blockquote>\n?<p>\[!(note|info|todo|abstract|summary|tldr|success|check|done|tip|hint|important|question|help|faq|warning|caution|attention|failure|fail|missing|danger|error|bug|example|quote|cite)\]([-+]?)\s*(.*?)<\/p>([\s\S]*?)<\/blockquote>/gi,
    (match, type, modifier, title, content) => {
      const calloutType = type.toLowerCase();
      const isCollapsed = modifier === '-';
      const openAttr = isCollapsed ? '' : ' open';
      const calloutTitle = title.trim() || calloutType.charAt(0).toUpperCase() + calloutType.slice(1);

      // Clean up the content - remove extra whitespace but keep the HTML structure
      const cleanContent = content.trim();

      return `<details${openAttr} class="task-section callout-${calloutType}">
<summary>${calloutTitle}</summary>
<div class="section-content">
${cleanContent}
</div>
</details>`;
    });

  // Process tasks code blocks after markdown rendering
  // Marked.js converts ```tasks to <pre><code class="language-tasks">
  htmlContent = await (async () => {
    const tasksCodeBlockRegex = /<pre[^>]*><code[^>]*class="[^"]*language-tasks[^"]*"[^>]*>([\s\S]*?)<\/code><\/pre>/gi;
    let result = htmlContent;
    const matches = [];
    let match;

    while ((match = tasksCodeBlockRegex.exec(htmlContent)) !== null) {
      matches.push({
        fullMatch: match[0],
        query: decodeCodeText(match[1])
      });
    }

    for (const { fullMatch, query } of matches) {
      const replacement = options.deferBlocks
        ? deferredBlockPlaceholder(urlPath, deferredBlocks.register(urlPath, filePath, 'tasks', query, fileMtime))
        : await renderTasksQueryResult(query, urlPath, { embed: options.embed });
      result = result.replace(fullMatch, replacement);
    }

    return result;
  })();

  // Enhance remaining blockquotes with MDBootstrap styling
  htmlContent = htmlContent.replace(/<blockquote>/g, '<blockquote class="blockquote border-start border-4 border-primary ps-3 my-3">');

  // Code block styling is now handled by highlight.js CSS (github-dark theme)

  // Add alerts for certain keywords
  htmlContent = htmlContent.replace(/<p><strong>(NOTE|IMPORTANT|WARNING|TIP):<\/strong>([^<]*)<\/p>/g, function(match, type, content) {
    const alertClass = {
      'NOTE': 'alert-info',
      'IMPORTANT': 'alert-warning', 
      'WARNING': 'alert-danger',
      'TIP': 'alert-success'
    }[type] || 'alert-info';
    const icon = {
      'NOTE': 'info-circle',
      'IMPORTANT': 'exclamation-triangle',
      'WARNING': 'exclamation-circle',
      'TIP': 'lightbulb'
    }[type] || 'info-circle';
    return `<div class="alert ${alertClass} d-flex align-items-center" role="alert">
      <i class="fas fa-${icon} me-2"></i>
      <div><strong>${type}:</strong>${content}</div>
    </div>`;
  });
  
  // Keep <details> native (keyboard- and screen-reader-operable) and give
  // plain ones the themed task-section styling; only convert summary emojis.
  htmlContent = htmlContent.replace(/<details([^>]*)>/gi, (match, attrs) => {
    if (/\bclass\s*=/.test(attrs)) {
      return match;
    }
    return `<details${attrs} class="task-section">`;
  });
  htmlContent = htmlContent.replace(/<summary([^>]*)>([\s\S]*?)<\/summary>/gi,
    (match, attrs, summaryText) => `<summary${attrs}>${convertEmojisToIcons(summaryText.trim())}</summary>`);

  // Code blocks scroll sideways on a phone; a tab stop lets keyboard users scroll them.
  htmlContent = htmlContent.replace(/<pre(?![^>]*\btabindex=)(\s|>)/gi, '<pre tabindex="0"$1');
  
  // Process metadata markers and add them to checkboxes
  // The markers look like {data-file="..." data-line="..."} and were added before marked.js

  // Find checkboxes followed by metadata markers and add the metadata as actual attributes
  // Handle both regular quotes and HTML entities (&quot;) and optional data-cancelled attribute
  htmlContent = htmlContent.replace(
    /<input([^>]*type="checkbox"[^>]*)>(.*?)\{data-file=(&quot;|")([^"&]+)(&quot;|")\s+data-line=(&quot;|")(\d+)(&quot;|")(?:\s+data-cancelled=(&quot;|")(true)(&quot;|"))?\}/gi,
    (match, checkboxAttrs, textBetween, q1, file, q2, q3, line, q4, q5, cancelled, q6) => {
      // Check if checkbox already has data attributes (from ```tasks block)
      if (checkboxAttrs.includes('data-file=') && checkboxAttrs.includes('data-line=')) {
        // Remove the metadata marker but keep existing attributes
        return `<input${checkboxAttrs}>${textBetween}`;
      }

      // Add data attributes to the checkbox and wrap text in link to task detail page
      const isChecked = checkboxAttrs.includes('checked');
      const isCancelled = cancelled === 'true';
      const taskClass = isCancelled ? ' class="task-checkbox task-cancelled"' : ' class="task-checkbox"';
      const taskId = `markdown-tasks/local:vault/${file}:${line}`;
      const taskLink = `/task/${taskId}`;
      // Wrap the task text in a link (but keep any leading space outside the link)
      const linkedText = textBetween.replace(/^(\s*)(.+)$/, `$1<a href="${taskLink}" style="text-decoration: none; color: inherit;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">$2</a>`);
      const postponeButton = postponableLines.has(Number(line)) ? postponeButtonHtml(file, line) : '';
      return `<input type="checkbox"${taskClass} data-file="${file}" data-line="${line}"${isChecked ? ' checked' : ''}>${linkedText}${postponeButton}`;
    }
  );

  // Also add data attributes to the parent <li> for easier targeting
  htmlContent = markTaskListItems(htmlContent);

  // Clean up any remaining metadata markers that weren't processed (handle both " and &quot;)
  htmlContent = htmlContent.replace(/\{data-file=(&quot;|")[^"&]+(&quot;|")\s+data-line=(&quot;|")\d+(&quot;|")(?:\s+data-cancelled=(&quot;|")true(&quot;|"))?\}/g, '');

  // Enable the remaining checkboxes (from ```tasks blocks that already have
  // data attributes); canceled ones stay disabled
  htmlContent = enableTaskCheckboxes(htmlContent);
  
  // Make tasks with IDs clickable - wrap the task text in a link
  htmlContent = htmlContent.replace(
    /<li>(.*?)(<input[^>]*data-task-id="([a-f0-9]{32})"[^>]*>)(.*?)<!-- task-id: ([a-f0-9]{32}) --><\/li>/gi,
    (match, before, checkbox, taskId1, taskContent, taskId2) => {
      // Extract the task text (remove status icons if present)
      let cleanTaskContent = taskContent.trim();
      
      // Check if the task content already contains anchor tags (from marked parsing)
      // If it does, we need to handle it differently to avoid nested links
      if (cleanTaskContent.includes('<a href=')) {
        // Extract the main task text and any URLs
        // First, temporarily replace existing anchor tags with placeholders
        const anchorMatches = [];
        let tempContent = cleanTaskContent.replace(/<a\s+(?:[^>]*?\s+)?href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (anchorMatch, href, linkText) => {
          anchorMatches.push({ href, linkText, anchorMatch });
          return `__ANCHOR_${anchorMatches.length - 1}__`;
        });
        
        // Now wrap the non-link text in the task link
        let wrappedContent = `<a href="/task/${taskId1}" style="text-decoration: none; color: inherit;" 
                  onmouseover="this.style.textDecoration='underline'" 
                  onmouseout="this.style.textDecoration='none'">${tempContent}</a>`;
        
        // Replace the placeholders with the original links (outside the task link)
        anchorMatches.forEach((anchor, index) => {
          // For external links, ensure they open in new tab
          const isExternal = /^https?:\/\//.test(anchor.href);
          const targetAttr = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
          wrappedContent = wrappedContent.replace(
            `__ANCHOR_${index}__`,
            `</a><a href="${anchor.href}"${targetAttr}>${anchor.linkText}</a><a href="/task/${taskId1}" style="text-decoration: none; color: inherit;" 
                  onmouseover="this.style.textDecoration='underline'" 
                  onmouseout="this.style.textDecoration='none'">`
          );
        });
        
        // Clean up any empty task links that might have been created
        wrappedContent = wrappedContent.replace(/<a[^>]*href="\/task\/[^"]*"[^>]*><\/a>/g, '');
        
        return `<li>${before}${checkbox} ${wrappedContent}<!-- task-id: ${taskId2} --></li>`;
      } else {
        // No existing links, wrap the entire content
        return `<li>${before}${checkbox} <a href="/task/${taskId1}" style="text-decoration: none; color: inherit;" 
                  onmouseover="this.style.textDecoration='underline'" 
                  onmouseout="this.style.textDecoration='none'">${cleanTaskContent}</a><!-- task-id: ${taskId2} --></li>`;
      }
    }
  );

  // Make regular markdown tasks with task-id comments clickable
  // Tasks are now rendered with links directly from the tasks table
  // No post-processing needed for task links

  if (options.bodyOnly) return htmlContent;

  const fileName = pageTitle || path.basename(urlPath);

  // Embed mode: return minimal HTML with just the content
  if (options.embed) {
    // data-zoom is read by the text-size bootstrap script; the style is a no-JS fallback
    const zoomAttr = options.zoom ? ` data-zoom="${options.zoom}"` : '';
    const zoomStyle = options.zoom ? `<style>html { font-size: ${options.zoom}%; }</style>` : '';
    return `<!DOCTYPE html>
<html lang="en"${zoomAttr}>
<head>
  <title>${fileName}</title>
  ${pageStyle}
  ${zoomStyle}
</head>
<body>
  <div class="container-fluid mt-3">
    <div class="markdown-content">
      ${htmlContent}
    </div>
  </div>
</body>
</html>`;
  }

  // Build breadcrumb
  const breadcrumbParts = urlPath ? urlPath.split('/').filter(Boolean) : [];
  let breadcrumbHtml = '<li class="breadcrumb-item"><a href="/" aria-label="Home"><i class="fas fa-home" aria-hidden="true"></i></a></li>';
  let currentPath = '';
  breadcrumbParts.forEach((part, index) => {
    currentPath += '/' + part;
    if (index === breadcrumbParts.length - 1) {
      breadcrumbHtml += `<li class="breadcrumb-item active" aria-current="page">${part}</li>`;
    } else {
      breadcrumbHtml += `<li class="breadcrumb-item"><a href="${currentPath}">${part}</a></li>`;
    }
  });
  
  // Build page using markdown template
  const mdTemplate = await loadTemplate('markdown');
  const inlineScript = `<script>
        // Page-specific: Chat functionality
        checkChatVersion(); // Page will reload if version changed

        let chatHistory = [];
        let inputHistory = JSON.parse(localStorage.getItem('inputHistory') || '[]');
        let historyIndex = -1;
        const chatStorageKey = 'chatHistory_${urlPath}';
        const chatApiPath = '${urlPath}';

        // Load existing chat messages (from server first, then localStorage fallback)
        async function loadChatHistory() {
          const chatMessages = document.getElementById('chatMessages');

          // Try to load from server first
          try {
            const response = await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`);
            if (response.ok) {
              const data = await response.json();
              if (data.messages && data.messages.length > 0) {
                chatHistory = data.messages;
                // Also update localStorage as backup
                localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
              }
            }
          } catch (e) {
            console.log('Failed to load chat from server, falling back to localStorage');
          }

          // Fall back to localStorage if no server data
          if (chatHistory.length === 0) {
            chatHistory = JSON.parse(localStorage.getItem(chatStorageKey) || '[]');
          }

          if (chatHistory.length > 0) {
            chatMessages.innerHTML = '';
            chatHistory.forEach(msg => {
              addChatBubble(msg.content, msg.role, false, null, msg.timestamp);
            });
          }
        }

        // Save conversation to server
        async function saveConversationToServer() {
          try {
            await fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ messages: chatHistory })
            });
          } catch (e) {
            console.log('Failed to save conversation to server');
          }
        }

        // Add a chat bubble to the interface
        function addChatBubble(message, role, save = true, replyTime = null, msgTimestamp = null) {
          const chatMessages = document.getElementById('chatMessages');
          const bubble = document.createElement('div');
          bubble.className = \`chat-bubble \${role}\`;

          const displayDate = msgTimestamp ? new Date(msgTimestamp) : new Date();
          const timestamp = displayDate.toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
          });

          // Render markdown using marked with external link renderer
          const renderedContent = marked.parse(message, { breaks: true });

          let bubbleHtml = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">
                \${role === 'user' ? 'You' : 'AI'} · \${timestamp}
              </small>
              <div class="markdown-content">\${renderedContent}</div>
          \`;

          if (replyTime) {
            bubbleHtml += \`<small class="d-block mt-1 chat-timestamp-subtle">Replied in \${replyTime}</small>\`;
          }

          bubbleHtml += \`</div>\`;
          bubble.innerHTML = bubbleHtml;

          chatMessages.appendChild(bubble);
          chatMessages.scrollTop = chatMessages.scrollHeight;

          if (save) {
            chatHistory.push({
              role: role,
              content: message,
              timestamp: new Date().toISOString()
            });
            localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
            saveConversationToServer();
          }
        }

        // Send message to AI
        async function sendMessage() {
          const input = document.getElementById('chatInput');
          const message = input.value.trim();

          if (!message) return;

          // Handle /clear command
          if (message === '/clear') {
            chatHistory = [];
            localStorage.removeItem(chatStorageKey);
            // Also clear on server
            fetch(\`/api/ai-chat/conversations/\${chatApiPath}\`, { method: 'DELETE' }).catch(() => {});
            document.getElementById('chatMessages').innerHTML = \`
              <div class="text-center text-muted p-3">
                <small>Conversation cleared. Start fresh!</small>
              </div>
            \`;
            input.value = '';
            return;
          }
          
          // Add to input history
          inputHistory.unshift(message);
          inputHistory = inputHistory.slice(0, 50); // Keep last 50
          localStorage.setItem('inputHistory', JSON.stringify(inputHistory));
          historyIndex = -1;
          
          // Add user message
          addChatBubble(message, 'user');
          input.value = '';
          
          // Show typing indicator with timer
          const typingIndicator = document.createElement('div');
          typingIndicator.className = 'chat-bubble assistant typing-indicator';
          const startTime = Date.now();
          
          // Create initial HTML with space for thinking content
          typingIndicator.innerHTML = \`
            <div class="bubble-content">
              <small class="d-block chat-timestamp">AI · Processing...</small>
              <div class="d-flex align-items-center">
                <div class="spinner-border spinner-border-sm text-secondary me-2" role="status">
                  <span class="visually-hidden">Loading...</span>
                </div>
                <span class="text-muted" id="ai-timer">0 seconds</span>
              </div>
              <div class="thinking-content-display text-muted small mt-2" style="display: none;"></div>
            </div>
          \`;
          document.getElementById('chatMessages').appendChild(typingIndicator);
          
          // Update timer every second
          const timerInterval = setInterval(() => {
            const elapsed = Math.floor((Date.now() - startTime) / 1000);
            const timerElement = document.getElementById('ai-timer');
            if (timerElement) {
              if (elapsed < 60) {
                timerElement.textContent = \`\${elapsed} second\${elapsed !== 1 ? 's' : ''}\`;
              } else {
                const minutes = Math.floor(elapsed / 60);
                const seconds = elapsed % 60;
                timerElement.textContent = \`\${minutes}:\${seconds.toString().padStart(2, '0')}\`;
              }
            } else {
              clearInterval(timerInterval);
            }
          }, 1000);
          
          try {
            // Get the markdown content
            const markdownContent = document.querySelector('.markdown-content').innerText || '';
            
            // Create a container for thinking content that will be collapsed
            let thinkingContainer = null;
            let thinkingContent = '';
            let responseContent = '';
            let responseStarted = false;
            let lastToolError = null;
            
            // Use fetch with streaming response for SSE
            const response = await fetch(\`/ai-chat-stream/${urlPath}\`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                message: message,
                history: chatHistory,
                documentContent: markdownContent
              })
            });
            
            if (!response.ok) {
              throw new Error('Failed to connect to streaming endpoint');
            }
            
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\\n');
              buffer = lines.pop(); // Keep incomplete line in buffer
              
              for (const line of lines) {
                if (line.startsWith('data: ')) {
                  try {
                    const data = JSON.parse(line.slice(6));
                    
                    if (data.type === 'thinking') {
                      // Update thinking indicator
                      thinkingContent += data.content;
                      const thinkingElement = typingIndicator.querySelector('.thinking-content');
                      if (thinkingElement) {
                        thinkingElement.style.display = 'block';
                        thinkingElement.textContent = thinkingContent.slice(-200); // Show last 200 chars
                        // Update label to show we're seeing thinking
                        const labelElement = typingIndicator.querySelector('small');
                        if (labelElement) {
                          labelElement.textContent = 'AI · Thinking...';
                        }
                      }
                    } else if (data.type === 'thinking-complete') {
                      // Thinking is done, prepare to show response
                      thinkingContent = data.content;
                    } else if (data.type === 'status') {
                      // Update status message in typing indicator
                      const labelElement = typingIndicator.querySelector('small');
                      if (labelElement) {
                        labelElement.textContent = 'AI · ' + data.message;
                      }
                    } else if (data.type === 'tool-call') {
                      // Show tool being called
                      const labelElement = typingIndicator.querySelector('small');
                      if (labelElement) {
                        const toolDisplayName = {
                          'edit_file': 'Editing file',
                          'query_database': 'Querying database',
                          'run_command': 'Running command'
                        }[data.toolName] || 'Using ' + data.toolName;
                        labelElement.textContent = 'AI · ' + toolDisplayName + '...';
                      }
                    } else if (data.type === 'tool-result') {
                      // Tool completed, update status and store any error
                      const labelElement = typingIndicator.querySelector('small');
                      const success = data.result && data.result.success !== false;
                      if (!success && data.result) {
                        // Store tool error for display if AI doesn't respond
                        lastToolError = data.result.error || 'Tool execution failed';
                      }
                      if (labelElement) {
                        labelElement.textContent = 'AI · ' + (success ? 'Processing result...' : 'Tool returned error');
                      }
                    } else if (data.type === 'text') {
                      if (!responseStarted) {
                        // First text chunk - remove typing indicator
                        clearInterval(timerInterval);
                        typingIndicator.remove();
                        
                        // If we have thinking content, create collapsible section
                        if (thinkingContent) {
                          const thinkingId = 'thinking-' + Date.now();
                          const thinkingHtml = \`
                            <div class="chat-bubble assistant">
                              <div class="bubble-content">
                                <small class="d-block chat-timestamp-lg">AI · Thinking Process</small>
                                <details class="mb-2">
                                  <summary class="text-muted small" style="cursor: pointer;">
                                    <i class="fas fa-brain me-1"></i> View thinking process
                                  </summary>
                                  <div class="thinking-result mt-2 p-2 bg-light rounded">
                                    \${escapeHtml(thinkingContent)}
                                  </div>
                                </details>
                              </div>
                            </div>
                          \`;
                          
                          const tempDiv = document.createElement('div');
                          tempDiv.innerHTML = thinkingHtml;
                          thinkingContainer = tempDiv.firstChild;
                          document.getElementById('chatMessages').appendChild(thinkingContainer);
                        }
                        
                        // Create response bubble
                        const responseBubble = document.createElement('div');
                        responseBubble.className = 'chat-bubble assistant';
                        responseBubble.id = 'streaming-response';
                        responseBubble.innerHTML = \`
                          <div class="bubble-content">
                            <small class="d-block chat-timestamp-lg">AI · <span id="response-timer">Responding...</span></small>
                            <div class="response-text"></div>
                          </div>
                        \`;
                        document.getElementById('chatMessages').appendChild(responseBubble);
                        responseStarted = true;
                      }
                      
                      // Append text to response
                      responseContent += data.content;
                      const responseElement = document.querySelector('#streaming-response .response-text');
                      if (responseElement) {
                        responseElement.innerHTML = marked.parse(responseContent);
                      }
                      
                      // Scroll to bottom
                      const chatMessages = document.getElementById('chatMessages');
                      chatMessages.scrollTop = chatMessages.scrollHeight;
                    } else if (data.type === 'done') {
                      // Calculate response time
                      const responseTime = Math.floor((Date.now() - startTime) / 1000);
                      let timeStr;
                      if (responseTime < 60) {
                        timeStr = responseTime + ' second' + (responseTime !== 1 ? 's' : '');
                      } else {
                        const minutes = Math.floor(responseTime / 60);
                        const seconds = (responseTime % 60).toString().padStart(2, '0');
                        timeStr = minutes + ':' + seconds;
                      }

                      // If no text response was received, handle gracefully
                      if (!responseStarted) {
                        clearInterval(timerInterval);
                        typingIndicator.remove();

                        // Show tool error or generic message
                        let errorMsg = lastToolError
                          ? 'Tool error: ' + lastToolError
                          : 'The AI completed without providing a text response.';

                        // If file was modified despite error, mention it
                        if (data.fileModified) {
                          errorMsg = 'The file was modified, but the AI did not provide a response. ' + (lastToolError || '');
                        }

                        addChatBubble(errorMsg, 'assistant', true, timeStr);
                        // addChatBubble saves to history, no need to push again

                        if (data.fileModified) {
                          refreshContentArea();
                        }
                        return;
                      }

                      // Update timer in response and remove its id to avoid conflicts with future messages
                      const timerElement = document.getElementById('response-timer');
                      if (timerElement) {
                        timerElement.textContent = 'Replied in ' + timeStr;
                        timerElement.removeAttribute('id');
                      }

                      // Remove streaming id so future messages don't target this bubble
                      const streamingBubble = document.getElementById('streaming-response');
                      if (streamingBubble) streamingBubble.removeAttribute('id');

                      // Save assistant response to chat history
                      // (user message was already added by addChatBubble)
                      chatHistory.push(
                        { role: 'assistant', content: data.fullResponse || responseContent, timestamp: new Date().toISOString() }
                      );
                      localStorage.setItem(chatStorageKey, JSON.stringify(chatHistory));
                      saveConversationToServer();

                      // If file was modified, refresh the content area
                      if (data.fileModified) {
                        refreshContentArea();
                      }
                    } else if (data.type === 'error') {
                      // Re-throw outside the JSON parse try/catch
                      throw Object.assign(new Error(data.message), { isStreamError: true });
                    }
                  } catch (error) {
                    if (error.isStreamError) throw error;
                    console.error('Error parsing SSE data:', error);
                  }
                }
              }
            }
            
          } catch (error) {
            console.error('Error sending message:', error);
            clearInterval(timerInterval);
            typingIndicator.remove();
            
            // Calculate how long it took to fail
            const responseTime = Math.floor((Date.now() - startTime) / 1000);
            let timeStr;
            if (responseTime < 60) {
              timeStr = responseTime + ' second' + (responseTime !== 1 ? 's' : '');
            } else {
              const minutes = Math.floor(responseTime / 60);
              const seconds = (responseTime % 60).toString().padStart(2, '0');
              timeStr = minutes + ':' + seconds;
            }
            
            let errorMessage = 'Sorry, I encountered an error. ';
            if (error.message) {
              errorMessage += error.message;
            } else {
              errorMessage += 'Please try again.';
            }
            
            // Add error with timing info (note: replyTime parameter shows as "Replied in X")
            addChatBubble(errorMessage, 'assistant', true, timeStr + ' (failed)');
          }
        }
        
        // Handle input history with arrow keys
        document.getElementById('chatInput').addEventListener('keydown', function(e) {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (historyIndex < inputHistory.length - 1) {
              historyIndex++;
              this.value = inputHistory[historyIndex];
            }
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (historyIndex > 0) {
              historyIndex--;
              this.value = inputHistory[historyIndex];
            } else if (historyIndex === 0) {
              historyIndex = -1;
              this.value = '';
            }
          }
        });
        
        // Load chat history on page load
        loadChatHistory();
        
        // Function to refresh just the content area
        async function refreshContentArea() {
          try {
            // Fetch the current page again with cache-busting
            const cacheBuster = '_refresh=' + Date.now();
            const separator = window.location.href.includes('?') ? '&' : '?';
            const response = await fetch(window.location.href + separator + cacheBuster);
            if (!response.ok) throw new Error('Failed to fetch updated content');
            
            const html = await response.text();
            const parser = new DOMParser();
            const newDoc = parser.parseFromString(html, 'text/html');
            
            // Find the new content
            const newContent = newDoc.querySelector('.card-body.markdown-content');
            const currentContent = document.querySelector('.card-body.markdown-content');
            
            if (newContent && currentContent) {
              // Preserve scroll position and callout state across the refresh
              const scrollTop = currentContent.scrollTop;
              const detailsState = captureDetailsState(currentContent);
              const deferredDetailsState = captureDeferredDetailsState(currentContent);
              
              // Replace the content
              currentContent.innerHTML = newContent.innerHTML;
              restoreDetailsState(currentContent, detailsState);
              loadDeferredBlocks(currentContent, deferredDetailsState);
              
              // Restore scroll position
              currentContent.scrollTop = scrollTop;
              
              // Re-attach checkbox handlers (but not for task-checkbox which uses event delegation)
              currentContent.querySelectorAll('input[type="checkbox"]:not(.task-checkbox)').forEach(checkbox => {
                checkbox.onchange = function(e) {
                  // Get taskId from dataset if available
                  const taskId = this.dataset.taskId || null;
                  toggleCheckbox(this, parseInt(this.dataset.line), taskId, e);
                };
              });
              
              // Re-attach details/summary handlers
              currentContent.querySelectorAll('details').forEach(details => {
                details.addEventListener('toggle', function(e) {
                  e.stopPropagation();
                });
              });
              
              // Show notification
              const notification = document.createElement('div');
              notification.className = 'alert alert-success alert-dismissible fade show position-fixed';
              notification.style.cssText = 'top: 70px; right: 20px; z-index: 1050; max-width: 300px;';
              notification.innerHTML = \`
                <i class="fas fa-check-circle me-2"></i>
                Content refreshed
                <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
              \`;
              document.body.appendChild(notification);
              
              // Auto-dismiss after 3 seconds
              setTimeout(() => {
                notification.remove();
              }, 3000);
            }
          } catch (error) {
            console.error('Error refreshing content:', error);
          }
        }
        
        // No longer needed - using inline onclick handlers
        
        // This function is now deprecated - event delegation handles all checkboxes
        // Kept only for backwards compatibility during transition
        function toggleCheckbox(checkbox, lineNumber, taskId, event) {
          // Do nothing - let event delegation handle it
          return;
        }
        
        // Fill in query blocks the server left as placeholders (see src/deferred-blocks.js)
        function loadDeferredBlocks(root, deferredDetailsState = new Map()) {
          return Promise.all(deferredBlocksByKey(root).map(async function({ block, key }) {
            try {
              const response = await fetch(block.dataset.deferredSrc, { credentials: 'same-origin' });
              // A redirect means the session expired and we got the login page
              if (response.redirected) { location.reload(); return; }
              block.innerHTML = await response.text();
              // An error or reload notice is not an empty list
              if (response.ok) updateTaskCount(block);
              restoreDeferredDetailsState(block, deferredDetailsState.get(key));
            } catch (error) {
              console.error('Error loading deferred block:', error);
              block.innerHTML = '<span class="text-danger small">Could not load this section. <a href="javascript:location.reload()">Reload</a></span>';
            }
          }));
        }
        document.addEventListener('DOMContentLoaded', function() {
          loadDeferredBlocks(document);
        });

        // Add interactivity to task checkboxes using event delegation
        document.addEventListener('DOMContentLoaded', function() {
          console.log('DOMContentLoaded - Setting up event handlers');

          // Auto-collapse TOC when clicking a link - use event delegation
          document.addEventListener('click', function(event) {
            // Check if the clicked element is a link inside the TOC
            const link = event.target.closest('details.toc-header a');
            if (link) {
              // Find the parent details element
              const tocHeader = link.closest('details.toc-header');
              if (tocHeader) {
                // Collapse the TOC immediately when link is clicked
                // Use requestAnimationFrame to ensure it happens after the browser processes the click
                requestAnimationFrame(() => {
                  tocHeader.open = false;
                });
              }
            }
          });

          // Use event delegation to handle dynamically added checkboxes
          console.log('Adding change event listener');
          document.addEventListener('change', async function(event) {
            console.log('Change event fired:', event.target.className, event.target);
            if (!event.target.classList.contains('task-checkbox')) {
              console.log('Not a task checkbox, ignoring');
              return;
            }

            const checkbox = event.target;
            const filePath = checkbox.dataset.file;
            const lineNumber = checkbox.dataset.line;
            const isChecked = checkbox.checked;

            console.log('Task checkbox clicked:', { filePath, lineNumber, isChecked });

            // Disable checkbox during update
            checkbox.disabled = true;

              try {
                const response = await fetch('/task/toggle', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                  },
                  credentials: 'same-origin',  // Include cookies for authentication
                  body: JSON.stringify({
                    filePath: filePath,
                    lineNumber: parseInt(lineNumber, 10),
                    completed: isChecked
                  })
                });

                if (!response.ok) {
                  throw new Error('Failed to update task');
                }

                const result = await response.json();
                console.log('Toggle successful:', result);

                // Refresh the content area to show updated task state
                // This fetches fresh HTML from server with correct checkbox/text
                try {
                  await refreshContentArea();
                } catch (refreshError) {
                  console.error('Error refreshing content:', refreshError);
                  // Toggle succeeded, just refresh failed - don't revert checkbox
                }
              } catch (error) {
                console.error('Error updating task:', error);
                // Revert checkbox state on error
                checkbox.checked = !isChecked;
                alert('Failed to update task. Please try again.');
              } finally {
                // Re-enable checkbox
                checkbox.disabled = false;
              }
          });

          // Postpone (⏩) buttons - delegated so they keep working after refreshContentArea()
          document.addEventListener('click', async function(event) {
            const button = event.target.closest('.task-postpone');
            if (!button) return;
            event.preventDefault();

            button.disabled = true;
            try {
              const response = await fetch('/task/postpone', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                credentials: 'same-origin',
                body: JSON.stringify({
                  filePath: button.dataset.file,
                  lineNumber: parseInt(button.dataset.line, 10)
                })
              });

              if (!response.ok) {
                throw new Error('Failed to postpone task');
              }

              // Re-render so the task leaves views it no longer matches (e.g. due
              // today) and shows its new date everywhere else
              await refreshContentArea();
            } catch (error) {
              console.error('Error postponing task:', error);
              alert('Failed to postpone task. Please try again.');
            } finally {
              button.disabled = false;
            }
          });
        });

        // Track page visits for recents
        const currentPath = window.location.pathname;
        if (currentPath !== '/' && currentPath !== '') {
          let recentPages = JSON.parse(localStorage.getItem('recentPages') || '[]');

          // Remove current page if it exists in the list
          recentPages = recentPages.filter(page => page.path !== currentPath);

          // Add current page to the beginning
          const pageTitle = document.title;
          recentPages.unshift({
            path: currentPath,
            title: pageTitle,
            timestamp: new Date().toISOString()
          });

          // Keep only the 10 most recent
          recentPages = recentPages.slice(0, 10);

          localStorage.setItem('recentPages', JSON.stringify(recentPages));
        }
      </script>`;
  const html = renderTemplate(mdTemplate, {
    title: fileName,
    navbar: getNavbar(fileName, 'fa-file-alt'),
    breadcrumb: breadcrumbHtml,
    pageTitle: pageTitle || fileName,
    editUrl: `/edit/${urlPath.replace(/^\/+/, '')}`,
    toc: toc ? `<div class="mt-2 pt-2 border-top">${toc}</div>` : '',
    properties: renderProperties(properties),
    content: htmlContent,
    aiPanel: getAIAssistantPanel('Start a conversation about this document', urlPath, claudeSessionEnabled()),
    floatingToggle: getFloatingToggleBtn(),
    inlineScript,
  });

  debug('HTML includes chatMessages:', html.includes('chatMessages'));
  return html;
}

// New cached renderMarkdown function that replaces the original
async function renderMarkdown(filePath, urlPath) {
  const html = await getCachedRender(filePath, urlPath);
  // Inject live timer widgets on every request (not cached)
  const currentTimer = await getCurrentTimer();
  const showFasting = /^\/?diary\//.test(urlPath);
  const widgetsHtml = await getActivityBar({ timer: currentTimer, showFasting });

  return html.replace('<!--TIMER_WIDGETS_PLACEHOLDER-->', widgetsHtml);
}

// Resolve a vault-relative URL path to a markdown file the way the vault
// route does (with an implicit .md extension), or null if there isn't one.
async function resolveVaultMarkdownFile(urlPath) {
  const candidates = [path.join(VAULT_PATH, urlPath)];
  if (!path.extname(urlPath)) candidates.push(candidates[0] + '.md');
  for (const candidate of candidates) {
    const relative = path.relative(VAULT_PATH, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !candidate.endsWith('.md')) continue;
    try {
      const stats = await fs.stat(candidate);
      if (stats.isFile()) return { filePath: candidate, mtime: stats.mtime.getTime() };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

// Render one deferred query block (see src/deferred-blocks.js)
app.get(DEFERRED_BLOCK_ENDPOINT, authMiddleware, async (req, res) => {
  const urlPath = typeof req.query.path === 'string' ? req.query.path : '';
  const id = typeof req.query.id === 'string' ? req.query.id : '';
  res.set('Cache-Control', 'no-store');
  try {
    let block = deferredBlocks.get(urlPath, id);
    let needsRegistration = !block;
    if (block) {
      const currentFile = await resolveVaultMarkdownFile(urlPath);
      if (!currentFile || currentFile.mtime !== block.mtime) {
        deferredBlocks.invalidatePage(urlPath);
        block = null;
        needsRegistration = true;
      }
    }
    if (needsRegistration) {
      // Not registered since the last restart or file change: re-render the
      // page shell (cheap, since it runs no queries) to register its blocks.
      const currentFile = await resolveVaultMarkdownFile(urlPath);
      if (currentFile) {
        await renderMarkdownUncached(currentFile.filePath, urlPath, { deferBlocks: true, fileMtime: currentFile.mtime });
        block = deferredBlocks.get(urlPath, id);
      }
    }
    if (!block) {
      // The block was edited or removed since the page was rendered
      return res.status(404).send('<div class="alert alert-warning small mb-0">This section has changed. <a href="javascript:location.reload()">Reload the page</a> to see it.</div>');
    }

    const html = block.kind === 'tasks'
      ? await renderTasksQueryResult(block.source, block.urlPath)
      : await renderMarkdownUncached(block.filePath, block.urlPath, { bodyMarkdown: block.source, bodyOnly: true });
    res.send(html);
  } catch (error) {
    console.error(`Error rendering deferred block ${id} of ${urlPath}:`, error);
    res.status(500).send(`<div class="alert alert-danger small mb-0">Couldn't load this section: ${escapeHtmlEntities(error.message)}</div>`);
  }
});

// Cache status endpoint
app.get('/_cache/status', sessionAuth, (req, res) => {
  const cacheStats = {
    size: renderCache.size,
    maxSize: CACHE_MAX_SIZE,
    ttl: CACHE_TTL / 1000 / 60, // Convert to minutes
    entries: []
  };
  
  // Get cache entries with stats
  for (const [key, value] of renderCache.entries()) {
    const stats = fileStatsCache.get(key);
    cacheStats.entries.push({
      path: key.replace(VAULT_PATH, ''),
      hits: value.hits || 0,
      age: Math.floor((Date.now() - value.timestamp) / 1000), // seconds
      size: stats ? stats.size : 0
    });
  }
  
  // Sort by hits descending
  cacheStats.entries.sort((a, b) => b.hits - a.hits);
  
  res.json(cacheStats);
});

// Clear cache endpoint
app.post('/_cache/clear', sessionAuth, async (req, res) => {
  const previousSize = renderCache.size;
  renderCache.clear();
  fileStatsCache.clear();

  // Also clear disk cache directory (await so response reflects completed state)
  try {
    await fs.rm(DISK_CACHE_DIR, { recursive: true, force: true });
  } catch (err) {
    debug('Failed to clear disk cache dir:', err.message);
  }

  res.json({
    success: true,
    message: `Cache cleared. Removed ${previousSize} entries.`
  });
});

// Warm cache endpoint — walks the vault and pre-renders all stale static markdown files.
// Restricted to localhost so no session auth is required (safe for cron jobs).
let cacheWarmInProgress = false;
app.post('/_cache/warm', async (req, res) => {
  // The local machine, or a caller with the warm token (the scheduler in its
  // own container). Uses the raw socket address, not req.ip, which trusts
  // proxy headers.
  const ip = req.socket?.remoteAddress || '';
  if (!warmRequestAllowed(ip, req.get(WARM_TOKEN_HEADER), process.env.SESSION_SECRET)) {
    return res.status(403).json({ error: 'Forbidden - localhost or warm token only' });
  }

  if (cacheWarmInProgress) {
    return res.json({ success: true, message: 'Cache warm already in progress, skipping' });
  }

  // Run asynchronously so the response returns immediately
  res.json({ success: true, message: 'Cache warm started in background' });
  cacheWarmInProgress = true;

  (async () => {
    let checked = 0, rendered = 0, skipped = 0, errors = 0;
    const startTime = Date.now();

    async function walkVault(dir) {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walkVault(fullPath);
        } else if (entry.name.endsWith('.md')) {
          checked++;
          try {
            const stats = await fs.stat(fullPath);
            const mtime = stats.mtime.getTime();
            // Use the same vault-relative, no-leading-slash convention as the
            // request route (app.get('/*path')) so the warmer and live requests
            // share cache keys and bake identical (correct) /edit/ links.
            const urlPath = normalizeUrlPath(path.relative(VAULT_PATH, fullPath));

            const diskHtml = await readFromDiskCache(urlPath, mtime, consoleEnabledForCache());
            if (diskHtml) {
              skipped++;
              continue; // disk cache is fresh — nothing to do
            }

            // Render and save to disk cache (getCachedRender handles the write)
            await getCachedRender(fullPath, urlPath);
            rendered++;
          } catch (err) {
            debug(`[WARM] Error processing ${fullPath}:`, err.message);
            errors++;
          }
        }
      }
    }

    await walkVault(VAULT_PATH);
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[/_cache/warm] Done: checked=${checked} rendered=${rendered} skipped=${skipped} errors=${errors} time=${elapsed}s`);
  })().catch(err => console.error('[/_cache/warm] Unexpected error:', err.message))
    .finally(() => { cacheWarmInProgress = false; });
});

// ── Git helpers ──────────────────────────────────────────────────────────────

function safeVaultPath(filePath) {
  const resolved = path.resolve(VAULT_PATH, filePath);
  if (!resolved.startsWith(VAULT_PATH + path.sep) && resolved !== VAULT_PATH) {
    return null;
  }
  return resolved;
}

function gitExec(args, options = {}) {
  const timeout = options.timeout || 10000;
  return execFileSync('git', args, {
    cwd: VAULT_PATH,
    encoding: 'utf8',
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    ...options,
  });
}

// ── Git page & API routes ────────────────────────────────────────────────────

// The console: a shell on the server, inside the web view (src/web-console.js).
// Off unless [console] enabled = true, and read on every request so a config
// change needs no restart. xterm.js is served out of node_modules.
const consoleVendor = express.Router();
for (const [name, pkg] of Object.entries({
  xterm: '@xterm/xterm',
  'addon-fit': '@xterm/addon-fit',
  'addon-web-links': '@xterm/addon-web-links'
})) {
  consoleVendor.use(`/${name}`, express.static(path.join(__dirname, '..', 'node_modules', pkg), { maxAge: '1d' }));
}
app.use(`${CONSOLE_PATH}/vendor`, (req, res, next) => (getConsoleConfig().enabled ? next() : res.status(404).end()), consoleVendor);

// The MCP endpoint has its own bearer token rather than the session login, so
// a connector holds a secret that can be revoked without changing the password.
attachMcp(app, { token: () => process.env[MCP_TOKEN_ENV] });

const shellQuote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

// The Focus tab's launch: the command is built here from a configured preset
// or the typed request, never taken from the browser. A POST with a matching
// Origin, so another site can't start one with the user's session.
app.post(`${CONSOLE_PATH}/launch`, authMiddleware, express.json(), (req, res) => {
  if (!getConsoleConfig().enabled) return res.status(404).json({ error: 'The console is switched off.' });
  if (!originMatchesHost(req)) return res.status(403).json({ error: 'Forbidden' });

  const { preset, request } = req.body || {};
  let todayCommand;
  let windowName;
  if (preset !== undefined) {
    if (typeof preset !== 'string' || !Object.hasOwn(getFocusPresets(), preset)) {
      return res.status(400).json({ error: 'Unknown focus preset.' });
    }
    todayCommand = `bin/today --focus ${shellQuote(preset)} --no-sync`;
    windowName = preset;
  } else {
    const text = typeof request === 'string' ? request.replace(/[\r\n]+/g, ' ').trim() : '';
    todayCommand = text ? `bin/today --no-sync ${shellQuote(text)}` : 'bin/today --no-sync';
    windowName = 'today';
  }
  const command = `tmux has-session 2>/dev/null && tmux new-window -n ${shellQuote(windowName)} ${shellQuote(todayCommand)} && tmux attach || ${todayCommand}`;
  res.json({ url: `${CONSOLE_PATH}?launch=${createConsoleLaunch(command)}` });
});

// Launch (or reattach to) a named Claude Code session for a specific vault page.
// Each page gets its own dedicated tmux session so attaching from one page never
// changes another page's current window.
app.post('/api/claude-session/launch', authMiddleware, express.json(), (req, res) => {
  if (!getConsoleConfig().enabled) return res.status(404).json({ error: 'The console is switched off.' });
  if (!originMatchesHost(req)) return res.status(403).json({ error: 'Forbidden' });
  const interactiveProvider = getConfig('ai')?.interactive_provider || 'anthropic';
  if (interactiveProvider !== 'anthropic') {
    return res.status(400).json({ error: 'Claude Code sessions require the Anthropic provider.' });
  }

  const { urlPath } = req.body || {};
  if (!urlPath || typeof urlPath !== 'string') return res.status(400).json({ error: 'urlPath is required.' });

  const sessionName = pageSessionName(urlPath);
  const sessQ = shellQuote(sessionName);

  // Each page gets its own tmux session so its current-window selection is never
  // shared with another page's terminal.
  // Claude gets this server's config folder, so the remote link route finds its records.
  const envArgs = claudeConfigEnvArgs().map(shellQuote).join(' ');
  const todayCommand = `env ${envArgs} bin/today --no-sync ${shellQuote(`I'm looking at the page /${urlPath.replace(/^\/+/, '')}`)}`;
  const command = `if tmux has-session -t ${sessQ} 2>/dev/null; then tmux attach-session -t ${sessQ}; else tmux new-session -d -s ${sessQ} -n ${sessQ} ${shellQuote(todayCommand)} && tmux attach-session -t ${sessQ}; fi`;

  res.json({ url: `${CONSOLE_PATH}?launch=${createConsoleLaunch(command)}&frame=1&page=${encodeURIComponent(urlPath)}` });
});

// The claude.ai link to a page's Claude Code session, while that session is
// running with Remote Control on; url is null otherwise. The panel polls this.
app.get('/api/claude-session/remote', authMiddleware, (req, res) => {
  if (!claudeSessionEnabled()) return res.status(404).json({ error: 'Claude Code sessions are switched off.' });
  const { urlPath } = req.query;
  if (!urlPath || typeof urlPath !== 'string') return res.status(400).json({ error: 'urlPath is required.' });
  res.set('Cache-Control', 'no-store');
  res.json({ url: findRemoteSessionUrl(pageSessionName(urlPath)) });
});

app.get(CONSOLE_PATH, authMiddleware, async (req, res) => {
  if (!getConsoleConfig().enabled) {
    res.status(404).send(await renderError(404,
      'The console is switched off. Add a [console] section with enabled = true to config.toml to turn it on.'));
    return;
  }
  const launchToken = typeof req.query.launch === 'string' && /^[0-9a-f]{48}$/.test(req.query.launch) ? req.query.launch : '';
  const commandAttr = launchToken ? ` data-launch="${launchToken}"` : '';
  const isFrame = req.query.frame === '1';
  // In frame mode, pass the originating page path so reconnect can fetch a fresh launch token.
  const rawPage = isFrame && typeof req.query.page === 'string' ? req.query.page : '';
  const pageUrlAttr = rawPage ? ` data-page-url="${rawPage.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"` : '';
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <title>Console</title>
  ${pageStyle}
  <link href="${CONSOLE_PATH}/vendor/xterm/css/xterm.css" rel="stylesheet"/>
</head>
<body class="console-page${isFrame ? ' console-frame' : ''}">
  ${isFrame ? '' : getNavbar('Console', 'fa-terminal', { showSearch: false })}
  <main class="console-main">
    <div id="terminal" class="console-terminal" role="region" aria-label="Terminal"></div>
    <div class="console-status">
      <span id="consoleStatus" aria-live="polite">Connecting…</span>
      <button id="consoleReconnect" class="btn btn-sm btn-outline-secondary py-0 px-2 d-none" type="button">Reconnect</button>
    </div>
  </main>
  <script src="${CONSOLE_PATH}/vendor/xterm/lib/xterm.js"></script>
  <script src="${CONSOLE_PATH}/vendor/addon-fit/lib/addon-fit.js"></script>
  <script src="${CONSOLE_PATH}/vendor/addon-web-links/lib/addon-web-links.js"></script>
  <script src="/static/js/console.js?v=${STATIC_VERSION}" data-socket-path="${CONSOLE_SOCKET_PATH}"${commandAttr}${pageUrlAttr}></script>
  ${pageScripts}
</body>
</html>`);
});

app.get('/_git', authMiddleware, async (req, res) => {
  try {
    // Parse git status
    const statusOutput = gitExec(['status', '--porcelain=v1']).trimEnd();
    const staged = [];
    const modified = [];
    const untracked = [];

    if (statusOutput) {
      for (const line of statusOutput.split('\n')) {
        const x = line[0]; // index status
        const y = line[1]; // worktree status
        let file = line.slice(3);
        // git status quotes filenames with spaces/special chars — unquote them
        if (file.startsWith('"') && file.endsWith('"')) {
          file = file.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\t/g, '\t').replace(/\\n/g, '\n');
        }
        if (x === '?' && y === '?') {
          untracked.push(file);
        } else {
          if (x !== ' ' && x !== '?') staged.push(file);
          if (y !== ' ' && y !== '?') modified.push(file);
        }
      }
    }

    // Branch name
    let branch = 'unknown';
    try { branch = gitExec(['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch {}

    // Today's commits
    const today = new Date().toISOString().slice(0, 10);
    let todayCommits = [];
    try {
      const log = gitExec(['log', '--since=' + today + 'T00:00:00', '--format=%h|%s|%ar']);
      if (log.trim()) {
        todayCommits = log.trim().split('\n').map(l => {
          const [hash, subject, rel] = l.split('|');
          return { hash, subject, rel };
        });
      }
    } catch {}

    // Check if remote exists
    let hasRemote = false;
    try {
      const remotes = gitExec(['remote']).trim();
      hasRemote = remotes.length > 0;
    } catch {}

    // Ahead/behind
    let ahead = 0;
    let behind = 0;
    try {
      const count = gitExec(['rev-list', '--count', '@{u}..HEAD']).trim();
      ahead = parseInt(count, 10) || 0;
    } catch {}
    try {
      gitExec(['fetch'], { timeout: 15000 });
      const count = gitExec(['rev-list', '--count', 'HEAD..@{u}']).trim();
      behind = parseInt(count, 10) || 0;
    } catch {}

    const fileItem = (file, section) => `
      <a href="#" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center file-item"
         data-file="${file.replace(/"/g, '&quot;')}" data-section="${section}"
         onclick="loadDiff(this); return false;">
        <span class="text-truncate me-2" style="font-size: 0.85rem;">${file}</span>
      </a>`;

    // Group files by directory prefix; returns HTML with directory headers for dirs with 2+ files
    const fileListWithDirHeaders = (files, section, action) => {
      const byDir = {};
      for (const f of files) {
        const slash = f.lastIndexOf('/');
        const dir = slash >= 0 ? f.slice(0, slash + 1) : '';
        if (!byDir[dir]) byDir[dir] = [];
        byDir[dir].push(f);
      }
      let html = '';
      for (const dir of Object.keys(byDir)) {
        const dirFiles = byDir[dir];
        if (dir && dirFiles.length > 1) {
          const escaped = JSON.stringify(dirFiles).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
          html += `<div class="list-group-item d-flex justify-content-between align-items-center py-1 git-dir-header">
            <span class="git-dir-name">${dir}</span>
            <button class="btn btn-sm btn-outline-secondary py-0 px-1" style="font-size:0.7rem;" onclick="${action}(JSON.parse(this.dataset.files))" data-files="${escaped}">${action === 'stageAll' ? 'Stage' : 'Unstage'}</button>
          </div>`;
        }
        if (dir && dirFiles.length > 1) {
          html += `<div class="git-dir-files">`;
          html += dirFiles.map(f => fileItem(f, section)).join('');
          html += `</div>`;
        } else {
          html += dirFiles.map(f => fileItem(f, section)).join('');
        }
      }
      return html;
    };

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>Git Changes</title>
  ${pageStyle}
  <link rel="stylesheet" href="/static/vendor/diff2html/diff2html.min.css?v=${STATIC_VERSION}" />
  <style>
    .file-item.active { background-color: var(--mdb-primary); color: var(--today-brand-text) !important; }
    .file-item.active span { color: var(--today-brand-text) !important; }
    .diff-container { min-height: 200px; }
    .commit-list { max-height: 300px; overflow-y: auto; }
    .d2h-wrapper { font-size: 0.82rem; }
    /* diff2html sizes its text in fixed px, so it ignored Today's text size
       (Dynamic Type, the display menu, zoom) and stayed 13px while the rest of
       the page shrank around it (#740). These are its sizes in rem, scaled
       from the 17px default root, with the code a step under the file list. */
    .d2h-diff-table { font-size: 0.75rem; }
    .d2h-file-name-wrapper { font-size: 0.88rem; }
    .d2h-file-stats { font-size: 0.82rem; }
    .d2h-file-collapse { font-size: 0.7rem; }
    .d2h-tag, .d2h-file-switch { font-size: 0.6rem; }
    /* diff2html fixes the file header at 35px; let it grow with larger text. */
    .d2h-file-header { height: auto; min-height: 35px; }
    .action-bar { position: sticky; top: 0; z-index: 100; }
  </style>
</head>
<body>
  ${getNavbar('Git Changes', 'fa-code-branch', { showSearch: false })}
  <div class="container-fluid mt-3 px-3">

    <!-- Summary bar -->
    <div class="card mb-3 action-bar">
      <div class="card-body py-2 d-flex align-items-center flex-wrap gap-2">
        <span class="badge bg-dark me-2"><i class="fas fa-code-branch me-1"></i>${branch}</span>
        <span class="badge bg-success">${staged.length} staged</span>
        <span class="badge bg-warning text-dark">${modified.length} modified</span>
        <span class="badge bg-info text-dark">${untracked.length} untracked</span>
        ${ahead > 0 ? `<span class="badge bg-primary">${ahead} ahead</span>` : ''}
        ${behind > 0 ? `<span class="badge bg-secondary">${behind} behind</span>` : ''}
        <div class="ms-auto d-flex gap-2">
          ${hasRemote ? `<button class="btn btn-sm btn-outline-dark" onclick="gitPull()" id="pullBtn">
            <i class="fas fa-download me-1"></i>Pull${behind > 0 ? ' (' + behind + ')' : ''}
          </button>` : ''}
          ${hasRemote ? `<button class="btn btn-sm btn-outline-primary" onclick="gitPush()" id="pushBtn">
            <i class="fas fa-upload me-1"></i>Push${ahead > 0 ? ' (' + ahead + ')' : ''}
          </button>` : ''}
          <button class="btn btn-sm btn-outline-secondary" onclick="location.reload()">
            <i class="fas fa-sync-alt me-1"></i>Refresh
          </button>
        </div>
      </div>
    </div>

    <div class="row">
      <!-- Left column: file lists & commit -->
      <div class="col-md-4 mb-3">
        ${staged.length > 0 ? `
        <div class="card mb-3">
          <div class="card-header py-2 d-flex align-items-center justify-content-between">
            <strong class="text-success"><i class="fas fa-check-circle me-1"></i>Staged (${staged.length})</strong>
            <button class="btn btn-sm btn-outline-secondary py-0 px-2" onclick="unstageAll(stagedFiles)">Unstage All</button>
          </div>
          <div class="list-group list-group-flush">
            ${fileListWithDirHeaders(staged, 'staged', 'unstageAll')}
          </div>
        </div>` : ''}

        ${modified.length > 0 ? `
        <div class="card mb-3">
          <div class="card-header py-2 d-flex align-items-center justify-content-between">
            <strong class="text-warning"><i class="fas fa-pencil-alt me-1"></i>Modified (${modified.length})</strong>
            <button class="btn btn-sm btn-outline-secondary py-0 px-2" onclick="stageAll(modifiedFiles)">Stage All</button>
          </div>
          <div class="list-group list-group-flush">
            ${fileListWithDirHeaders(modified, 'modified', 'stageAll')}
          </div>
        </div>` : ''}

        ${untracked.length > 0 ? `
        <div class="card mb-3">
          <div class="card-header py-2 d-flex align-items-center justify-content-between">
            <strong class="text-info"><i class="fas fa-plus-circle me-1"></i>Untracked (${untracked.length})</strong>
            <button class="btn btn-sm btn-outline-secondary py-0 px-2" onclick="stageAll(untrackedFiles)">Stage All</button>
          </div>
          <div class="list-group list-group-flush">
            ${fileListWithDirHeaders(untracked, 'untracked', 'stageAll')}
          </div>
        </div>` : ''}

        ${staged.length === 0 && modified.length === 0 && untracked.length === 0 ? `
        <div class="card mb-3">
          <div class="card-body text-center text-muted py-4">
            <i class="fas fa-check-double fa-2x mb-2"></i>
            <p class="mb-0">Working tree clean</p>
          </div>
        </div>` : ''}

        <!-- Commit form -->
        <div class="card mb-3">
          <div class="card-header py-2"><strong><i class="fas fa-save me-1"></i>Commit</strong></div>
          <div class="card-body">
            <textarea id="commitMsg" class="form-control mb-2" rows="3" placeholder="Commit message..."
              ${staged.length === 0 ? 'disabled' : ''}></textarea>
            <div class="d-flex gap-2 mb-0">
              <button class="btn btn-outline-secondary btn-sm" id="aiMsgBtn" onclick="generateCommitMsg()"
                ${staged.length === 0 ? 'disabled' : ''}>
                <i class="fas fa-wand-magic-sparkles me-1"></i>AI Message
              </button>
              <button class="btn btn-primary btn-sm flex-grow-1" id="commitBtn" onclick="gitCommit()"
                ${staged.length === 0 ? 'disabled' : ''}>
                <i class="fas fa-check me-1"></i>Commit
              </button>
            </div>
          </div>
        </div>

        <!-- Today's commits -->
        ${todayCommits.length > 0 ? `
        <div class="card mb-3">
          <div class="card-header py-2"><strong><i class="fas fa-history me-1"></i>Today's Commits (${todayCommits.length})</strong></div>
          <div class="list-group list-group-flush commit-list">
            ${todayCommits.map(c => `
              <div class="list-group-item py-2">
                <code class="me-2">${c.hash}</code>
                <span style="font-size:0.85rem;">${c.subject}</span>
                <small class="text-muted d-block">${c.rel}</small>
              </div>`).join('')}
          </div>
        </div>` : ''}
      </div>

      <!-- Right column: diff viewer -->
      <div class="col-md-8 mb-3">
        <div class="card">
          <div class="card-header py-2 d-flex align-items-center justify-content-between" id="diffHeader">
            <strong><i class="fas fa-file-code me-1"></i>Diff Viewer</strong>
            <div id="diffActions"></div>
          </div>
          <div class="card-body p-0 diff-container" id="diffContent">
            <div class="text-center text-muted py-5">
              <i class="fas fa-hand-pointer fa-2x mb-2"></i>
              <p>Select a file to view its diff</p>
            </div>
          </div>
        </div>
      </div>
    </div>

  </div>

  ${pageScripts}
  <script src="/static/vendor/diff2html/diff2html-ui-slim.min.js?v=${STATIC_VERSION}"></script>
  <script>
    let currentFile = null;
    let currentSection = null;
    let diffRequestId = 0;
    const stagedFiles = ${JSON.stringify(staged)};
    const modifiedFiles = ${JSON.stringify(modified)};
    const untrackedFiles = ${JSON.stringify(untracked)};

    // diff2html bakes its colour scheme into the markup, so redraw the open
    // diff when the theme changes.
    new MutationObserver(() => {
      const active = document.querySelector('.file-item.active');
      if (active) loadDiff(active);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    async function loadDiff(el) {
      const requestId = ++diffRequestId;
      document.querySelectorAll('.file-item').forEach(i => i.classList.remove('active'));
      el.classList.add('active');

      const file = el.dataset.file;
      const section = el.dataset.section;

      const type = section === 'staged' ? 'staged' : (section === 'untracked' ? 'untracked' : 'unstaged');

      try {
        const resp = await fetch('/_git/diff?file=' + encodeURIComponent(file) + '&type=' + type);
        if (requestId !== diffRequestId) return;
        const data = await resp.json();
        if (requestId !== diffRequestId) return;

        currentFile = file;
        currentSection = section;

        if (!resp.ok) {
          currentFile = null;
          currentSection = null;
          document.getElementById('diffContent').innerHTML = '<div class="p-3 text-danger">' + (data.error || 'Error') + '</div>';
          document.getElementById('diffActions').innerHTML = '';
          return;
        }

        const diffEl = document.getElementById('diffContent');
        diffEl.innerHTML = '';
        if (data.diff) {
          const config = {
            drawFileList: false,
            outputFormat: 'side-by-side',
            highlight: true,
            fileListToggle: false,
            colorScheme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
          };
          if (typeof Diff2HtmlUI === 'undefined') {
            throw new Error('the diff2html script failed to load — try a hard reload (empty caches)');
          }
          const ui = new Diff2HtmlUI(diffEl, data.diff, config);
          ui.draw();
          ui.highlightCode();
          // The side-by-side panes scroll sideways; a tab stop lets keyboards scroll them.
          diffEl.querySelectorAll('.d2h-file-side-diff, .d2h-file-diff').forEach((pane) => { pane.tabIndex = 0; });
          // Make diff2html's filename header link to the file's page on the site.
          diffEl.querySelectorAll('.d2h-file-name').forEach((nameEl) => {
            if (nameEl.querySelector('a')) return;
            const href = '/' + file.split('/').map(encodeURIComponent).join('/');
            const link = document.createElement('a');
            link.href = href;
            link.textContent = nameEl.textContent;
            // Stop propagation so clicking the filename doesn't toggle
            // diff2html's collapse/Viewed state before navigating.
            link.addEventListener('click', (e) => e.stopPropagation());
            nameEl.textContent = '';
            nameEl.appendChild(link);
          });
        } else {
          diffEl.innerHTML = '<div class="p-3 text-muted">No diff available (empty or binary file)</div>';
        }

        // Update action buttons
        const actions = document.getElementById('diffActions');
        let btns = '';
        if (section === 'staged') {
          btns = '<button class="btn btn-sm btn-outline-warning py-0 px-2 me-1" onclick="unstageFile()"><i class="fas fa-minus me-1"></i>Unstage</button>';
        } else {
          btns = '<button class="btn btn-sm btn-outline-success py-0 px-2 me-1" onclick="stageFile()"><i class="fas fa-plus me-1"></i>Stage</button>';
          btns += '<button class="btn btn-sm btn-outline-danger py-0 px-2" onclick="discardFile()"><i class="fas fa-trash me-1"></i>Discard</button>';
        }
        actions.innerHTML = btns;
      } catch (err) {
        if (requestId !== diffRequestId) return;
        currentFile = null;
        currentSection = null;
        document.getElementById('diffContent').innerHTML = '<div class="p-3 text-danger">Failed to load diff: ' + err.message + '</div>';
        document.getElementById('diffActions').innerHTML = '';
      }
    }

    async function postGit(url, body) {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return resp.json();
    }

    async function stageFile() {
      if (!currentFile) return;
      await postGit('/_git/stage', { files: [currentFile] });
      location.reload();
    }

    async function unstageFile() {
      if (!currentFile) return;
      await postGit('/_git/unstage', { files: [currentFile] });
      location.reload();
    }

    async function stageAll(files) {
      await postGit('/_git/stage', { files });
      location.reload();
    }

    async function unstageAll(files) {
      await postGit('/_git/unstage', { files });
      location.reload();
    }

    async function discardFile() {
      if (!currentFile) return;
      if (!confirm('Discard changes to ' + currentFile + '? This cannot be undone.')) return;
      await postGit('/_git/discard', { file: currentFile });
      location.reload();
    }

    async function generateCommitMsg() {
      const btn = document.getElementById('aiMsgBtn');
      btn.disabled = true;
      const origHtml = btn.innerHTML;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Generating...';
      try {
        const resp = await fetch('/_git/ai-commit-message', { method: 'POST' });
        const commitMsgEl = document.getElementById('commitMsg');
        const contentType = resp.headers.get('content-type') || '';
        if (contentType.includes('text/event-stream') && resp.body) {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          commitMsgEl.value = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const events = buffer.split('\\n\\n');
            buffer = events.pop() || '';

            for (const eventText of events) {
              const lines = eventText.split('\\n');
              for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const payload = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
                let data = null;
                try {
                  data = JSON.parse(payload);
                } catch {
                  continue;
                }
                if (data.type === 'text') {
                  commitMsgEl.value += data.content || '';
                } else if (data.type === 'done') {
                  commitMsgEl.value = data.message || commitMsgEl.value;
                } else if (data.type === 'error') {
                  throw new Error(data.message || 'Failed to generate commit message');
                }
              }
            }
          }
        } else {
          const data = await resp.json();
          if (!resp.ok || data.error) { alert(data.error || 'Failed to generate commit message'); return; }
          commitMsgEl.value = data.message;
        }
      } catch (err) {
        alert('Failed to generate commit message: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }

    async function gitCommit() {
      const msg = document.getElementById('commitMsg').value.trim();
      if (!msg) { alert('Please enter a commit message.'); return; }
      const btn = document.getElementById('commitBtn');
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Committing...';
      try {
        const data = await postGit('/_git/commit', { message: msg });
        if (data.error) { alert(data.error); return; }
        location.reload();
      } catch (err) {
        alert('Commit failed: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-check me-1"></i>Commit';
      }
    }

    // The alert text for a Pull result, or '' when there's nothing to say.
    // Files set aside are listed on failure too, since they've moved.
    function pullResultMessage(data) {
      const aside = data.setAside && data.setAside.length > 0 ? data.setAside.join('\\n') : '';
      if (data.error) {
        return aside ? data.error + '\\n\\nYour copies of these files were moved aside and kept as:\\n' + aside : data.error;
      }
      const notes = [];
      if (data.resolved && data.resolved.length > 0) {
        notes.push('Conflicts in ' + data.resolved.length + ' file(s) were auto-resolved (union merge):\\n' + data.resolved.join('\\n'));
      } else if (data.stashed) {
        notes.push('Local changes were stashed and re-applied.');
      }
      if (aside) notes.push('Your copies of these files differed from the pulled versions and were kept as:\\n' + aside);
      return notes.length ? 'Pull succeeded.\\n\\n' + notes.join('\\n\\n') : '';
    }

    async function gitPull() {
      const btn = document.getElementById('pullBtn');
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Pulling...';
      try {
        const data = await postGit('/_git/pull', {});
        const message = pullResultMessage(data);
        if (data.error) { alert(message); return; }
        if (message) alert(message);
        location.reload();
      } catch (err) {
        alert('Pull failed: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-download me-1"></i>Pull';
      }
    }

    async function gitPush() {
      const btn = document.getElementById('pushBtn');
      if (!btn) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Pushing...';
      try {
        const data = await postGit('/_git/push', {});
        if (data.error) { alert(data.error); return; }
        location.reload();
      } catch (err) {
        alert('Push failed: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fas fa-upload me-1"></i>Push';
      }
    }
  </script>
</body>
</html>`;

    res.send(html);
  } catch (err) {
    console.error('Error rendering git page:', err);
    res.status(500).json({ error: 'Failed to load git status' });
  }
});

app.get('/_git/diff', authMiddleware, (req, res) => {
  try {
    const file = req.query.file;
    const type = req.query.type || 'unstaged';

    if (!file) return res.status(400).json({ error: 'Missing file parameter' });
    if (!safeVaultPath(file)) return res.status(400).json({ error: 'Invalid file path' });

    let diff = '';
    try {
      if (type === 'staged') {
        diff = gitExec(['diff', '--cached', '--', file]);
      } else if (type === 'untracked') {
        diff = gitExec(['diff', '--no-index', '/dev/null', file]);
      } else {
        diff = gitExec(['diff', '--', file]);
      }
    } catch (err) {
      // git diff --no-index exits with code 1 when files differ; that's normal
      if (err.stdout) diff = err.stdout;
      else if (err.status === 1 && err.output) diff = err.output.filter(Boolean).join('');
    }
    res.json({ diff });
  } catch (err) {
    console.error('Error getting diff:', err);
    res.status(500).json({ error: 'Failed to get diff' });
  }
});

app.post('/_git/stage', authMiddleware, (req, res) => {
  try {
    if (req.body.all) {
      gitExec(['add', '-A']);
    } else {
      const files = req.body.files;
      if (!Array.isArray(files) || files.length === 0) return res.status(400).json({ error: 'No files specified' });
      for (const f of files) {
        if (!safeVaultPath(f)) return res.status(400).json({ error: 'Invalid file path: ' + f });
      }
      gitExec(['add', '--', ...files]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Error staging files:', err);
    res.status(500).json({ error: 'Failed to stage files' });
  }
});

app.post('/_git/unstage', authMiddleware, (req, res) => {
  try {
    if (req.body.all) {
      gitExec(['reset', 'HEAD']);
    } else {
      const files = req.body.files;
      if (!Array.isArray(files) || files.length === 0) return res.status(400).json({ error: 'No files specified' });
      for (const f of files) {
        if (!safeVaultPath(f)) return res.status(400).json({ error: 'Invalid file path: ' + f });
      }
      gitExec(['reset', 'HEAD', '--', ...files]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Error unstaging files:', err);
    res.status(500).json({ error: 'Failed to unstage files' });
  }
});

app.post('/_git/commit', authMiddleware, (req, res) => {
  try {
    const message = req.body.message;
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Commit message is required' });
    }
    gitExec(['commit', '-m', message.trim()]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error committing:', err);
    res.status(500).json({ error: err.stderr || 'Failed to commit' });
  }
});

app.post('/_git/pull', authMiddleware, (req, res) => {
  const { status, body } = pullVault(VAULT_PATH);
  if (status !== 200) console.error('Error pulling:', body.error);
  res.status(status).json(body);
});

app.post('/_git/push', authMiddleware, (req, res) => {
  try {
    gitExec(['push'], { timeout: 30000 });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error pushing:', err);
    res.status(500).json({ error: err.stderr || 'Failed to push' });
  }
});

app.post('/_git/ai-commit-message', authMiddleware, createAiCommitMessageHandler({ gitExecFn: gitExec }));

app.post('/_git/discard', authMiddleware, async (req, res) => {
  try {
    const file = req.body.file;
    if (!file || typeof file !== 'string') return res.status(400).json({ error: 'Missing file parameter' });
    const resolved = safeVaultPath(file);
    if (!resolved) return res.status(400).json({ error: 'Invalid file path' });

    // Check if file is tracked
    try {
      gitExec(['ls-files', '--error-unmatch', '--', file]);
      // Tracked file: checkout to discard changes
      gitExec(['checkout', '--', file]);
    } catch {
      // Untracked file: delete it
      await fs.unlink(resolved);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Error discarding file:', err);
    res.status(500).json({ error: 'Failed to discard changes' });
  }
});

// ── Plan summaries review page (#541) ────────────────────────────────────────

app.get('/_summaries', authMiddleware, (req, res) => {
  try {
    const plans = listPlanSummaries({ vaultPath: VAULT_PATH, today: getTodayDate(), gitExec });
    const typeHeadings = { year: 'Years', quarter: 'Quarters', month: 'Months', week: 'Weeks', day: 'Days' };
    // One editable text box with a Save button. kind selects the endpoint
    // and request field on the client ('summary' or 'priorities').
    const editorCard = ({ p, kind, heading, text, status, rows, placeholder, ariaLabel, extraClass = '' }) => `
      <div class="card mb-3 editor-card ${extraClass}" data-file="${escapeHtmlEntities(p.file)}" data-kind="${kind}">
        <div class="card-body">
          <div class="d-flex align-items-center flex-wrap gap-2 mb-2">
            ${heading}
            ${getPlanStatusBadge(status)}
            ${p.inProgress ? '<span class="badge bg-secondary">In progress</span>' : ''}
            ${p.upcoming ? '<span class="badge bg-primary">Tomorrow</span>' : ''}
          </div>
          <textarea class="form-control editor-text" rows="${rows}" aria-label="${escapeHtmlEntities(ariaLabel)}" placeholder="${escapeHtmlEntities(placeholder)}">${escapeHtmlEntities(text)}</textarea>
          <div class="d-flex align-items-center gap-2 mt-2">
            <button class="btn btn-sm btn-primary save-btn" onclick="saveCard(this)">
              <i class="fas fa-save me-1"></i>Save
            </button>
            <span class="save-status small text-muted"></span>
          </div>
        </div>
      </div>`;

    const planLink = (p) => `<a href="/${escapeHtmlEntities(p.file)}" class="fw-bold">${escapeHtmlEntities(p.label)}</a>`;

    const summaryCard = (p) => editorCard({
      p,
      kind: 'summary',
      heading: planLink(p),
      text: p.summary,
      status: p.status,
      rows: 4,
      placeholder: `What happened during this ${p.type}?`,
      ariaLabel: `Summary for ${p.label}`,
    });

    // Daily plans: Top Priorities (when the plan has the section) sit above
    // the summary as a reference for writing it. Either card may be absent.
    const prioritiesCard = (p) => editorCard({
      p,
      kind: 'priorities',
      heading: `<span class="fw-bold">📋 Top Priorities</span><span class="text-muted">·</span>${planLink(p)}`,
      text: p.priorities,
      status: p.prioritiesStatus,
      rows: Math.max(3, p.priorities.split('\n').length + 1),
      placeholder: '- [ ] A priority for the day',
      ariaLabel: `Top Priorities for ${p.label}`,
      extraClass: 'priorities-card',
    });

    const planCards = (p) => (p.priorities !== null ? prioritiesCard(p) : '') + (p.status ? summaryCard(p) : '');

    const sections = PLAN_TYPE_ORDER
      .map((type) => {
        const group = plans.filter((p) => p.type === type);
        if (group.length === 0) return '';
        return `<h5 class="mt-4 mb-3">${typeHeadings[type]} <span class="text-muted small">(${group.length})</span></h5>
          ${group.map(planCards).join('')}`;
      })
      .join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <title>Plan Summaries</title>
  ${pageStyle}
  <style>
    .priorities-card .editor-text { font-family: var(--bs-font-monospace, monospace); font-size: 0.85rem; }
  </style>
</head>
<body>
  ${getNavbar('Plan Summaries', 'fa-pen-to-square', { showSearch: false })}
  <div class="container mt-3 px-3" style="max-width: 900px;">
    <p class="text-muted">
      Today's plan and plans from the last 30 days whose summary is blank or not yet committed,
      with each day's Top Priorities for reference (and tomorrow's, for planning ahead). Saving keeps a plan here; it drops off once its
      summary and priorities are committed on the <a href="/_git">Git page</a>.
    </p>
    ${plans.length === 0
    ? '<div class="alert alert-success"><i class="fas fa-check me-1"></i>All summaries are written and committed.</div>'
    : sections}
  </div>
  <script>
    const SAVE_ENDPOINTS = { summary: '/_summaries/save', priorities: '/_summaries/priorities' };
    const STATUS_BADGES = ${JSON.stringify(PLAN_STATUS_BADGES)};

    async function saveCard(btn) {
      const card = btn.closest('.editor-card');
      const kind = card.dataset.kind;
      const status = card.querySelector('.save-status');
      btn.disabled = true;
      status.textContent = 'Saving…';
      status.className = 'save-status small text-muted';
      try {
        const resp = await fetch(SAVE_ENDPOINTS[kind], {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: card.dataset.file, [kind]: card.querySelector('.editor-text').value }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || resp.statusText);
        card.querySelector('.status-badge').outerHTML = STATUS_BADGES[data.status]
          || '<span class="status-badge"></span>';
        status.textContent = 'Saved ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        status.className = 'save-status small text-success';
      } catch (err) {
        status.textContent = 'Save failed: ' + err.message;
        status.className = 'save-status small text-danger';
      } finally {
        btn.disabled = false;
      }
    }
  </script>
  ${pageScripts}
</body>
</html>`;

    res.send(html);
  } catch (err) {
    console.error('Error rendering plan summaries page:', err);
    res.status(500).send('Failed to load plan summaries');
  }
});

app.post('/_summaries/save', authMiddleware, (req, res) => {
  try {
    res.json(savePlanSummary({ vaultPath: VAULT_PATH, file: req.body.file, summary: req.body.summary, gitExec }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('Error saving plan summary:', err);
    res.status(500).json({ error: 'Failed to save summary' });
  }
});

app.post('/_summaries/priorities', authMiddleware, (req, res) => {
  try {
    res.json(savePlanPriorities({ vaultPath: VAULT_PATH, file: req.body.file, priorities: req.body.priorities, gitExec }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error('Error saving plan priorities:', err);
    res.status(500).json({ error: 'Failed to save priorities' });
  }
});

// File edit endpoint for AI
app.post('/ai-edit/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path; // Get the wildcard path
    const fullPath = path.join(VAULT_PATH, urlPath);
    const { content, expectedContent } = req.body;

    // Security check
    if (!fullPath.startsWith(VAULT_PATH)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Compare-and-swap against the bytes the caller saw. If the client
    // supplied `expectedContent` (the version it last read), use that as
    // the baseline so we refuse to overwrite a newer concurrent edit.
    // Otherwise fall back to a snapshot taken just before the write —
    // narrower window than atomic-only but still catches simultaneous
    // writers that arrive after our read.
    let baseline = expectedContent;
    if (baseline === undefined) {
      try {
        baseline = await fs.readFile(fullPath, 'utf-8');
      } catch (err) {
        baseline = err && err.code === 'ENOENT' ? null : '';
      }
    }

    const { conflict } = await writeFileAtomicCASAsync(fullPath, content, baseline);
    if (conflict) {
      return res.status(409).json({
        error: 'File changed since it was read. Refresh and retry.',
      });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Error editing file:', error);
    res.status(500).json({ error: 'Failed to edit file' });
  }
});

// AI Chat route handler (non-streaming, uses ai-chat module)
app.post('/ai-chat/*path', authMiddleware, async (req, res) => {
  req.setTimeout(300000);
  res.setTimeout(300000);

  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const { message, history: rawHistory } = req.body;
    // Filter out empty messages - Anthropic API rejects them
    const history = (rawHistory || []).filter(msg => msg.content && msg.content.trim());
    const fullPath = path.join(VAULT_PATH, urlPath);

    // Read the actual file content from disk (not from client)
    let documentContent = '';
    try {
      documentContent = await fs.readFile(fullPath, 'utf-8');
    } catch (e) {
      debug('[AI Chat] Could not read file:', fullPath, e.message);
    }

    // Get initial file modification time
    let initialMtime = null;
    try {
      const stats = await fs.stat(fullPath);
      initialMtime = stats.mtimeMs;
    } catch (e) {
      // File might not exist or be accessible
    }

    debug('[AI Chat] Starting chat with provider:', getChatProviderName());

    try {
      const response = await chatWithFile({
        urlPath,
        message,
        history,
        documentContent,
        stream: false,
      });

      // Check if file was modified
      let fileModified = false;
      if (initialMtime !== null) {
        try {
          const newStats = await fs.stat(fullPath);
          fileModified = newStats.mtimeMs !== initialMtime;
        } catch (e) {
          // File might have been deleted or become inaccessible
        }
      }

      res.json({
        response: response.trim(),
        fileModified,
      });
    } catch (error) {
      debug('[AI Chat] Error:', error);

      let errorResponse = "I'm having trouble processing your request.";
      if (error.message && error.message.includes('timed out')) {
        errorResponse = "The AI request took too long. Please try a shorter or simpler question.";
      } else if (error.message) {
        errorResponse = "The AI service encountered an error. Please try again in a moment.";
      }

      res.json({ response: errorResponse });
    }
  } catch (error) {
    console.error('Error in AI chat:', error);
    res.status(500).json({
      success: false,
      response: 'An error occurred while processing your request.'
    });
  }
});

// SSE endpoint for streaming AI chat responses (uses ai-chat module)
app.post('/ai-chat-stream/*path', authMiddleware, async (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  // Timeout for the entire stream (2 minutes)
  const STREAM_TIMEOUT_MS = 120000;
  let timeoutId = null;
  let isAborted = false;

  const keepAlive = setInterval(() => {
    res.write(':keepalive\n\n');
  }, 30000);

  const cleanup = () => {
    clearInterval(keepAlive);
    if (timeoutId) clearTimeout(timeoutId);
  };

  req.on('close', () => {
    isAborted = true;
    cleanup();
  });

  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const { message, history: rawHistory } = req.body;
    // Filter out empty messages - Anthropic API rejects them
    const history = (rawHistory || []).filter(msg => msg.content && msg.content.trim());
    const fullPath = path.join(VAULT_PATH, urlPath);

    // Read the actual file content from disk (not from client)
    let documentContent = '';
    try {
      documentContent = await fs.readFile(fullPath, 'utf-8');
    } catch (e) {
      debug('[AI Stream] Could not read file:', fullPath, e.message);
    }

    // Get initial file modification time
    let initialMtime = null;
    try {
      const stats = await fs.stat(fullPath);
      initialMtime = stats.mtimeMs;
    } catch (e) {
      // File might not exist or be accessible
    }

    // Create tools for this chat session
    const tools = createChatTools({
      filePath: fullPath,
      includeEdit: true,
      includeDatabase: true,
      includeCommands: true,
    });

    debug('[AI Stream] Starting streaming chat with provider:', getChatProviderName(), 'tools:', tools ? Object.keys(tools) : 'none');

    // Send initial status
    res.write(`data: ${JSON.stringify({
      type: 'status',
      message: 'Connecting to AI...'
    })}\n\n`);

    try {
      // Set up timeout that covers the entire operation
      timeoutId = setTimeout(() => {
        if (!isAborted) {
          isAborted = true;
          console.error('[AI Stream] Request timed out after 2 minutes');
          res.write(`data: ${JSON.stringify({
            type: 'error',
            message: 'Request timed out after 2 minutes. The AI may be having trouble with this request.'
          })}\n\n`);
          cleanup();
          res.end();
        }
      }, STREAM_TIMEOUT_MS);

      console.log('[AI Stream] Calling chatWithFile, history length:', history?.length || 0);
      const streamResult = await chatWithFile({
        urlPath,
        message,
        history,
        documentContent,
        stream: true,
        tools,
      });
      console.log('[AI Stream] Got streamResult, starting to iterate fullStream');

      if (isAborted) {
        cleanup();
        return;
      }

      let fullResponse = '';
      const toolCalls = [];
      const toolResults = [];  // Store tool results for summary building
      let partCount = 0;
      const partTypes = new Set();

      // Use fullStream to handle both text and tool calls
      for await (const part of streamResult.fullStream) {
        partCount++;
        partTypes.add(part.type);
        if (partCount <= 10 || part.type === 'tool-call' || part.type === 'tool-result' || part.type === 'error') {
          console.log('[AI Stream] Part', partCount, 'type:', part.type, 'keys:', Object.keys(part));
        }
        if (isAborted) break;

        if (part.type === 'start-step') {
          console.log('[AI Stream] New step starting');
        } else if (part.type === 'finish-step') {
          console.log('[AI Stream] Step finished');
        } else if (part.type === 'text-delta') {
          const text = part.text ?? part.textDelta ?? '';
          if (text) {
            fullResponse += text;
            res.write(`data: ${JSON.stringify({
              type: 'text',
              content: text
            })}\n\n`);
          }
        } else if (part.type === 'tool-call') {
          // Notify client that a tool is being called
          debug('[AI Stream] Tool call:', part.toolName, part.args);
          res.write(`data: ${JSON.stringify({
            type: 'tool-call',
            toolName: part.toolName,
            args: part.args
          })}\n\n`);
          toolCalls.push({ name: part.toolName, args: part.args });
        } else if (part.type === 'tool-result') {
          // Notify client of tool result (SDK uses 'output' not 'result')
          const result = part.output ?? part.result;
          const resultPreview = typeof result === 'object'
            ? JSON.stringify(result).slice(0, 200)
            : String(result).slice(0, 200);
          console.log('[AI Stream] Tool result:', part.toolName, resultPreview);
          res.write(`data: ${JSON.stringify({
            type: 'tool-result',
            toolName: part.toolName,
            result: result
          })}\n\n`);
          // Store for summary building
          toolResults.push({ toolName: part.toolName, result });
        } else if (part.type === 'error') {
          // AI provider returned an error
          const errorMessage = part.error?.message || part.error?.toString() || 'Unknown AI error';
          console.error('[AI Stream] Provider error:', errorMessage);
          res.write(`data: ${JSON.stringify({
            type: 'error',
            message: errorMessage
          })}\n\n`);
          cleanup();
          res.end();
          return;
        }
      }

      console.log('[AI Stream] Stream ended, total parts:', partCount, 'response length:', fullResponse.length, 'part types:', Array.from(partTypes));

      if (isAborted) {
        cleanup();
        return;
      }

      // Build tool result summary if the model didn't provide a proper follow-up
      // This matches the behavior in ai-provider.js createCompletion()
      if (toolResults.length > 0) {
        const fluffPatterns = /^(I('ll| will)|Let me|Sure|OK|Okay)/i;
        const responseIsFluff = !fullResponse || fullResponse.length < 100 || fluffPatterns.test(fullResponse.trim());

        if (responseIsFluff) {
          const summaryParts = [];
          for (const tr of toolResults) {
            const { toolName, result } = tr;

            if (toolName === 'run_command') {
              if (result?.success) {
                const cleanOutput = (result.output || '').trim();
                if (cleanOutput) {
                  summaryParts.push(`✓ ${cleanOutput}`);
                }
              } else {
                const errorMsg = result?.stderr || result?.error || 'Command failed';
                summaryParts.push(`✗ Failed: ${errorMsg.trim()}`);
              }
            } else if (toolName === 'query_database') {
              if (result?.success) {
                summaryParts.push(`✓ Query returned ${result.rowCount} results`);
              } else {
                summaryParts.push(`✗ Query error: ${result?.error || 'Unknown error'}`);
              }
            } else if (toolName === 'edit_file') {
              if (result?.success) {
                summaryParts.push(`✓ ${result.message || 'File updated'}`);
              } else {
                summaryParts.push(`✗ Edit failed: ${result?.error || 'Unknown error'}`);
              }
            } else if (toolName === 'create_file') {
              if (result?.success) {
                summaryParts.push(`✓ ${result.message || 'File created'}`);
              } else {
                summaryParts.push(`✗ Create failed: ${result?.error || 'Unknown error'}`);
              }
            } else if (toolName === 'delete_file') {
              if (result?.success) {
                summaryParts.push(`✓ ${result.message || 'Deleted'}`);
              } else {
                summaryParts.push(`✗ Delete failed: ${result?.error || 'Unknown error'}`);
              }
            }
          }

          if (summaryParts.length > 0) {
            const toolSummary = '\n\n' + summaryParts.join('\n\n');
            // Send the summary as additional text
            res.write(`data: ${JSON.stringify({
              type: 'text',
              content: toolSummary
            })}\n\n`);
            fullResponse += toolSummary;
            console.log('[AI Stream] Added tool summary to response:', toolSummary.slice(0, 100));
          }
        }
      }

      // Detect fluff: AI promised to act but made no tool calls
      // Retry once with a nudge to actually use tools
      if (toolCalls.length === 0 && fullResponse && !isAborted) {
        const promisePattern = /\b(Let me|I'll|I will|I'm going to|I can)\b.{0,40}\b(get|check|look|analyze|find|count|query|search|run|fetch|pull|review|examine)/i;
        if (promisePattern.test(fullResponse) && fullResponse.length < 500) {
          console.log('[AI Stream] Detected promise-without-action, retrying with nudge...');

          res.write(`data: ${JSON.stringify({
            type: 'status',
            message: 'Running requested actions...'
          })}\n\n`);

          try {
            const retrySystemContext = buildFileContext(urlPath, documentContent || '');
            const baseMessages = buildMessages(retrySystemContext, history, message).messages;
            const retryMessages = [
              ...baseMessages,
              { role: 'assistant', content: fullResponse },
              { role: 'user', content: 'You described what you would do but did not call any tools. Please make the tool calls now.' }
            ];

            const retryStream = await streamCompletion({
              system: retrySystemContext,
              messages: retryMessages,
              maxTokens: 4000,
              tools,
            });

            for await (const part of retryStream.fullStream) {
              if (isAborted) break;
              if (part.type === 'text-delta') {
                const text = part.text ?? part.textDelta ?? '';
                if (text) {
                  fullResponse += text;
                  res.write(`data: ${JSON.stringify({ type: 'text', content: text })}\n\n`);
                }
              } else if (part.type === 'tool-call') {
                res.write(`data: ${JSON.stringify({ type: 'tool-call', toolName: part.toolName, args: part.args })}\n\n`);
                toolCalls.push({ name: part.toolName, args: part.args });
              } else if (part.type === 'tool-result') {
                const result = part.output ?? part.result;
                res.write(`data: ${JSON.stringify({ type: 'tool-result', toolName: part.toolName, result })}\n\n`);
                toolResults.push({ toolName: part.toolName, result });
              }
            }
            console.log('[AI Stream] Retry completed, tool calls:', toolCalls.length);
          } catch (retryError) {
            console.error('[AI Stream] Retry failed:', retryError.message);
          }
        }
      }

      // Check if file was modified
      let fileModified = false;
      if (initialMtime !== null) {
        try {
          const newStats = await fs.stat(fullPath);
          fileModified = newStats.mtimeMs !== initialMtime;
        } catch (e) {
          // File might have been deleted or become inaccessible
        }
      }

      // Send completion signal
      res.write(`data: ${JSON.stringify({
        type: 'done',
        fileModified,
        fullResponse,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined
      })}\n\n`);

      cleanup();
      res.end();
    } catch (error) {
      console.error('[AI Stream] Error:', error);
      res.write(`data: ${JSON.stringify({
        type: 'error',
        message: error.message || 'An error occurred'
      })}\n\n`);
      cleanup();
      res.end();
    }
  } catch (error) {
    console.error('[AI Stream] Error:', error);
    res.write(`data: ${JSON.stringify({
      type: 'error',
      message: error.message
    })}\n\n`);
    cleanup();
    res.end();
  }
});

// AI Chat route handler for directories (uses ai-chat module)
app.post('/ai-chat-directory/*path', authMiddleware, async (req, res) => {
  console.log('>>> AI DIRECTORY CHAT ENDPOINT HIT <<<');
  req.setTimeout(300000);
  res.setTimeout(300000);

  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const { message, history, directoryContext } = req.body;

    console.log('[AI Directory Chat] Starting chat with provider:', getChatProviderName());

    // Create tools for directory chat (no edit_file since we're not viewing a specific file)
    const tools = createChatTools({
      includeEdit: false,
      includeDatabase: true,
      includeCommands: true,
    });

    console.log('[AI Directory Chat] Tools created:', Object.keys(tools));
    console.log('[AI Directory Chat] Message:', message?.slice(0, 100));

    try {
      const response = await chatWithDirectory({
        urlPath,
        message,
        history,
        directoryContext,
        tools,
      });

      console.log('[AI Directory Chat] Response:', response?.slice(0, 100));
      res.json({ response: response.trim() });
    } catch (error) {
      console.error('[AI Directory Chat] Error:', error);

      let errorResponse = "I'm having trouble processing your request.";
      if (error.message && error.message.includes('timed out')) {
        errorResponse = "The AI request took too long. Please try a shorter or simpler question.";
      } else if (error.message) {
        errorResponse = "The AI service encountered an error. Please try again in a moment.";
      }

      res.json({ response: errorResponse });
    }
  } catch (error) {
    console.error('Error in AI directory chat:', error);
    res.status(500).json({
      success: false,
      response: 'An error occurred while processing your request.'
    });
  }
});

// GET conversation history from vault
app.get('/api/ai-chat/conversations/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const messages = await loadConversation(urlPath);
    res.json({ messages });
  } catch (error) {
    console.error('Error loading conversation:', error);
    res.status(500).json({ error: 'Failed to load conversation' });
  }
});

// PUT (save) conversation to vault
app.put('/api/ai-chat/conversations/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const { messages } = req.body;
    await saveConversation(urlPath, messages || []);
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving conversation:', error);
    res.status(500).json({ error: 'Failed to save conversation' });
  }
});

// DELETE conversation from vault
app.delete('/api/ai-chat/conversations/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
    const deleted = await clearConversation(urlPath);
    res.json({ success: true, deleted });
  } catch (error) {
    console.error('Error clearing conversation:', error);
    res.status(500).json({ error: 'Failed to clear conversation' });
  }
});

// Search route handler
app.get('/search', authMiddleware, async (req, res) => {
  try {
    const searchQuery = req.query.q || '';
    
    if (!searchQuery) {
      return res.redirect('/');
    }
    
    // Use grep to search for the query in markdown files
    const { exec } = await import('child_process');
    const { promisify } = await import('util');
    const execAsync = promisify(exec);
    const searchTemplate = await loadTemplate('search');

    try {
      // Search in file contents (excluding hidden directories)
      const { stdout: contentResults } = await execAsync(
        `grep -r -i -l --include="*.md" --exclude-dir=".*" "${searchQuery.replace(/"/g, '\\"')}" "${VAULT_PATH}" | head -100`,
        { maxBuffer: 1024 * 1024 * 10 } // 10MB buffer
      );

      // Search in filenames (excluding hidden files and directories)
      const { stdout: filenameResults } = await execAsync(
        `find "${VAULT_PATH}" -type f -name "*.md" ! -path "*/.*" -iname "*${searchQuery.replace(/"/g, '\\"')}*" | head -100`,
        { maxBuffer: 1024 * 1024 * 10 }
      );
      
      // Combine and deduplicate results
      const allFiles = new Set();
      
      if (contentResults) {
        contentResults.split('\n').filter(f => f).forEach(file => {
          allFiles.add(file);
        });
      }
      
      if (filenameResults) {
        filenameResults.split('\n').filter(f => f).forEach(file => {
          allFiles.add(file);
        });
      }
      
      // Convert to relative paths and create result objects
      const results = [];
      for (const file of allFiles) {
        const relativePath = path.relative(VAULT_PATH, file);
        const fileName = path.basename(file);
        
        // Try to get snippet of matching content
        let snippet = '';
        try {
          const { stdout } = await execAsync(
            `grep -i -m 1 -C 1 "${searchQuery.replace(/"/g, '\\"')}" "${file}"`,
            { maxBuffer: 1024 * 1024 }
          );
          snippet = stdout.trim().replace(/\n/g, ' ').substring(0, 200);
        } catch (e) {
          // No match in content, might be filename match
        }
        
        results.push({
          path: relativePath,
          fileName: fileName,
          snippet: snippet
        });
      }
      
      // Sort results - filename matches first
      results.sort((a, b) => {
        const aHasFilenameMatch = a.fileName.toLowerCase().includes(searchQuery.toLowerCase());
        const bHasFilenameMatch = b.fileName.toLowerCase().includes(searchQuery.toLowerCase());
        if (aHasFilenameMatch && !bHasFilenameMatch) return -1;
        if (!aHasFilenameMatch && bHasFilenameMatch) return 1;
        return a.fileName.localeCompare(b.fileName);
      });
      
      // Render search results page using template
      const safeQuery = escapeHtmlEntities(searchQuery);
      const resultsHtml = results.length === 0
        ? '<div class="list-group-item text-muted text-center py-4">No results found. Try a different search term.</div>'
        : results.map(result => `
          <a href="/${escapeHtmlEntities(result.path)}" class="list-group-item list-group-item-action">
            <div class="d-flex w-100 justify-content-between">
              <h6 class="mb-1">
                <i class="fas fa-file-alt text-info me-2"></i>
                ${escapeHtmlEntities(result.fileName)}
              </h6>
            </div>
            <p class="mb-1 text-muted small">${escapeHtmlEntities(result.path)}</p>
            ${result.snippet ? `<small class="text-muted">...${escapeHtmlEntities(result.snippet)}...</small>` : ''}
          </a>
        `).join('');
      const html = renderTemplate(searchTemplate, {
        query: safeQuery,
        navbar: getNavbar('Search Results', 'fa-search', { searchValue: searchQuery }),
        heading: `Found ${results.length} result${results.length !== 1 ? 's' : ''} for &ldquo;${safeQuery}&rdquo;`,
        resultsHtml,
      });

      res.send(html);
      
    } catch (error) {
      console.error('Search error:', error);
      
      // Return empty results on error using template
      const safeQuery = escapeHtmlEntities(searchQuery);
      const errorResultHtml = renderTemplate(searchTemplate, {
        query: safeQuery,
        navbar: getNavbar('Search Results', 'fa-search', { searchValue: searchQuery }),
        heading: `Search Results for &ldquo;${safeQuery}&rdquo;`,
        resultsHtml: '<div class="list-group-item text-muted text-center py-4">An error occurred while searching. Please try again.</div>',
      });

      res.send(errorResultHtml);
    }
    
  } catch (error) {
    console.error('Error in search handler:', error);
    res.status(500).send('Internal Server Error');
  }
});

// Edit route handler
app.get('/edit/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = normalizeUrlPath(req.params.path); // Get the wildcard path
    let fullPath = safeVaultPath(urlPath);

    // Security: prevent directory traversal
    if (!fullPath) {
      return res.status(403).send('Access denied');
    }

    // If path has no extension, try adding .md (Obsidian-style URLs)
    if (!path.extname(urlPath)) {
      fullPath = safeVaultPath(`${urlPath}.md`);
      if (!fullPath) {
        return res.status(403).send('Access denied');
      }
    }

    // Check if file exists and is a markdown or TOML file
    const stats = await fs.stat(fullPath);
    if (!stats.isFile() || (!fullPath.endsWith('.md') && !fullPath.endsWith('.toml'))) {
      return res.status(400).send('Can only edit markdown and TOML files');
    }

    const html = await renderEditor(fullPath, urlPath);
    res.send(html);
  } catch (error) {
    console.error('Error in edit route:', error);
    res.status(404).send('File not found');
  }
});

// Toggle checkbox route handler
// Reply to a role agent from the form under its block in today's diary
app.post(`${ROLE_REPLY_ENDPOINT}/*path`, authMiddleware, (req, res) => {
  const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
  const fullPath = path.resolve(VAULT_PATH, urlPath);
  const relativePath = path.relative(VAULT_PATH, fullPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const { role, text } = req.body || {};
  const { status, body } = saveRoleReply(VAULT_PATH, relativePath, role, text);
  if (status === 200) {
    console.log(`Role reply saved: ${relativePath} (${role})`);
  }
  res.status(status).json(body);
});

app.post('/toggle-checkbox/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path; // Get the wildcard path
    const fullPath = path.join(VAULT_PATH, urlPath);
    
    // Security: prevent directory traversal
    if (!fullPath.startsWith(VAULT_PATH)) {
      return res.status(403).send('Access denied');
    }
    
    // Check if file exists and is a markdown file
    const stats = await fs.stat(fullPath);
    if (!stats.isFile() || !fullPath.endsWith('.md')) {
      return res.status(400).send('Can only toggle checkboxes in markdown files');
    }
    
    // Read the file
    const originalContent = await fs.readFile(fullPath, 'utf-8');
    const { lineNumber, taskId: providedTaskId, checked } = req.body;

    // Split into lines
    const lines = originalContent.split('\n');
    
    // Find the line to toggle - prioritize task ID if provided
    let targetLineNumber = lineNumber;
    let taskId = providedTaskId;
    
    if (providedTaskId) {
      // Find line by task ID
      const taskIdPattern = new RegExp(`<![-—]+ task-id: ${providedTaskId} [-—]+>`);
      const foundIndex = lines.findIndex(line => taskIdPattern.test(line));
      if (foundIndex !== -1) {
        targetLineNumber = foundIndex;
      }
    }
    
    // Find and toggle the checkbox on the specified line
    if (targetLineNumber >= 0 && targetLineNumber < lines.length) {
      const line = lines[targetLineNumber];
      
      // Extract task ID if not provided
      if (!taskId) {
        const taskIdMatch = line.match(/<![-—]+ task-id: ([a-f0-9]{32}) [-—]+>/);
        taskId = taskIdMatch ? taskIdMatch[1] : null;
      }
      
      // Match checkbox patterns: - [ ] or - [x] or - [X]
      if (checked) {
        // Check the box
        lines[targetLineNumber] = line.replace(/^(\s*)-\s*\[\s*\]\s*/, '$1- [x] ');
      } else {
        // Uncheck the box
        lines[targetLineNumber] = line.replace(/^(\s*)-\s*\[[xX]\]\s*/, '$1- [ ] ');
      }
      
      // Write back to file (CAS so another writer can't clobber this toggle)
      const newContent = lines.join('\n');
      const { conflict } = await writeFileAtomicCASAsync(fullPath, newContent, originalContent);
      if (conflict) {
        return res.status(409).json({ error: 'Concurrent update; retry' });
      }

      // Task updates are now handled directly in markdown files
      // No database update needed with Obsidian Tasks approach
      
      // Schedule markdown regeneration to move completed tasks to proper sections
      if (urlPath.includes('tasks/') || urlPath.includes('projects/')) {
        scheduleMarkdownUpdate(fullPath);
      }
      
      console.log(`Checkbox toggled in: ${fullPath}, line ${targetLineNumber}${taskId ? ` (task: ${taskId})` : ''}`);
      res.json({ success: true, message: 'Checkbox toggled successfully' });
    } else {
      res.status(400).json({ success: false, message: 'Invalid line number' });
    }
  } catch (error) {
    console.error('Error toggling checkbox:', error);
    res.status(500).json({ success: false, message: 'Failed to toggle checkbox' });
  }
});

// Save route handler
// Handle task checkbox toggling
app.post('/task/toggle', authMiddleware, async (req, res) => {
  try {
    const { filePath: file, lineNumber: line, completed } = req.body;
    debug(`[TASK] Toggling task - file: ${file}, line: ${line}, completed: ${completed}`);

    // Validate required fields
    if (!file || !line) {
      debug('[TASK] Missing required fields:', { file, line });
      return res.status(400).json({ error: 'Missing file path or line number' });
    }

    const filePath = path.join(VAULT_PATH, file);

    // For database queries, use relative path format (vault/...)
    const dbFilePath = path.join('vault', file);

    // Read the file first
    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split('\n');

    // Get the task line (line numbers are 1-based)
    const taskLine = lines[line - 1];

    if (!taskLine) {
      debug(`[TASK] Line ${line} not found in file with ${lines.length} lines`);
      return res.status(400).json({ error: 'Task line not found' });
    }

    // Validate that this is actually a task line
    // Updated regex to match tasks in blockquotes too
    if (isCancelledTaskLine(taskLine)) {
      debug(`[TASK] Line ${line} is a cancelled task: "${taskLine}"`);
      return res.status(409).json({ error: 'This task is cancelled; reopen it before checking it off' });
    }
    if (!taskLine.match(/^(?:\s*>)*\s*- \[[ xX]\]/)) {
      debug(`[TASK] Line ${line} is not a task: "${taskLine}"`);
      return res.status(400).json({ error: 'Not a task line' });
    }

    debug(`[TASK] Processing task from file: "${taskLine}"`);

    // Builds the checked/unchecked line and, for a 🔁 task, its next
    // occurrence. A task already in the requested state is left alone, so a
    // repeated "complete" can't add a second next occurrence (issue #688).
    const result = toggleTaskInLines(lines, line, completed, getTodayDate());
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }
    const { updatedLine, newTaskLine, changed } = result;

    if (!changed) {
      debug(`[TASK] Line ${line} is already ${completed ? 'done' : 'open'}; nothing to change`);
      return res.json({ success: true, updatedLine, unchanged: true });
    }
    if (newTaskLine) {
      debug(`[TASK] Created new recurring task: ${newTaskLine}`);
    }

    {
      const { conflict } = await writeFileAtomicCASAsync(filePath, result.lines.join('\n'), content);
      if (conflict) {
        return res.status(409).json({ error: 'Concurrent update; retry' });
      }
    }

    // Clear the task query cache so the next page load reflects the change
    taskQueryCache.clear();

    // Update the database to keep it in sync with the file
    try {
      const db = getReadOnlyDatabase();
      const taskId = `markdown-tasks/local:${dbFilePath}:${line}`;
      const newStatus = completed ? 'done' : 'open';
      const today = getTodayDate();

      if (completed) {
        db.prepare(`
          UPDATE tasks
          SET status = ?, completed_at = ?
          WHERE id = ?
        `).run(newStatus, today, taskId);
      } else {
        db.prepare(`
          UPDATE tasks
          SET status = ?, completed_at = NULL
          WHERE id = ?
        `).run(newStatus, taskId);
      }
      debug(`[TASK] Updated database for task ${taskId} to status ${newStatus}`);
    } catch (dbError) {
      // Log but don't fail - file is the source of truth
      console.error('[TASK] Failed to update database:', dbError.message);
    }

    debug(`[TASK] Successfully updated task at line ${line}`);
    res.json({ success: true, updatedLine });
  } catch (error) {
    console.error('Error updating task:', error);
    console.error('Stack trace:', error.stack);
    res.status(500).json({ error: 'Failed to update task', details: error.message });
  }
});

// Postpone a task (the ⏩ button): move its scheduled/due dates off today
app.post('/task/postpone', authMiddleware, async (req, res) => {
  try {
    const { filePath: file, lineNumber: line } = req.body;
    debug(`[TASK] Postponing task - file: ${file}, line: ${line}`);

    if (!file || !line) {
      return res.status(400).json({ error: 'Missing file path or line number' });
    }

    const filePath = safeVaultPath(file);
    if (!filePath) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split('\n');
    const taskLine = lines[line - 1];

    if (!taskLine) {
      return res.status(400).json({ error: 'Task line not found' });
    }

    const postponed = postponeTaskLine(taskLine, getTodayDate());
    if (!postponed) {
      return res.status(400).json({ error: 'Not an open task with a scheduled or due date' });
    }

    lines[line - 1] = postponed.line;

    {
      const { conflict } = await writeFileAtomicCASAsync(filePath, lines.join('\n'), content);
      if (conflict) {
        return res.status(409).json({ error: 'Concurrent update; retry' });
      }
    }

    // Clear the task query cache so the next page load reflects the change
    taskQueryCache.clear();

    // Update the database so date-based queries see the new dates right away
    try {
      const db = getReadOnlyDatabase();
      const taskId = `markdown-tasks/local:${path.join(getVaultPath(), file)}:${line}`;
      if (postponed.dueDate) {
        db.prepare('UPDATE tasks SET due_date = ? WHERE id = ?').run(postponed.dueDate, taskId);
      }
      if (postponed.scheduledDate) {
        db.prepare(`
          UPDATE tasks
          SET metadata = json_set(COALESCE(metadata, '{}'), '$.scheduled_date', ?)
          WHERE id = ?
        `).run(postponed.scheduledDate, taskId);
      }
    } catch (dbError) {
      // Log but don't fail - file is the source of truth
      console.error('[TASK] Failed to update database:', dbError.message);
    }

    res.json({
      success: true,
      updatedLine: postponed.line,
      scheduledDate: postponed.scheduledDate,
      dueDate: postponed.dueDate
    });
  } catch (error) {
    console.error('Error postponing task:', error);
    res.status(500).json({ error: 'Failed to postpone task', details: error.message });
  }
});

app.post('/task/edit', authMiddleware, async (req, res) => {
  try {
    const { filePath: file, lineNumber: line, title, priority, dueDate, scheduledDate, startDate, tags, completed, status } = req.body;
    debug(`[TASK] Editing task - file: ${file}, line: ${line}`);

    if (!file || !line) {
      return res.status(400).json({ error: 'Missing file path or line number' });
    }
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Task title is required' });
    }
    const filePath = path.join(VAULT_PATH, file);

    // Security: prevent directory traversal
    if (!path.resolve(filePath).startsWith(VAULT_PATH)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split('\n');
    const taskLine = lines[line - 1];

    if (!taskLine) {
      return res.status(400).json({ error: 'Task line not found' });
    }

    if (!EDITABLE_TASK_LINE.test(taskLine)) {
      return res.status(400).json({ error: 'Not a task line' });
    }

    const newStatus = requestedTaskStatus({ status, completed }, taskStatusOfLine(taskLine));
    if (!newStatus) {
      return res.status(400).json({ error: 'Unknown task status' });
    }

    // Preserve leading whitespace / blockquote prefix
    const prefixMatch = taskLine.match(/^((?:\s*>)*\s*)/);
    const prefix = prefixMatch ? prefixMatch[1] : '';

    const checkbox = checkboxForStatus(newStatus);

    const priorityEmojis = { highest: '🔺', high: '⏫', medium: '🔼', low: '🔽', lowest: '⏬' };
    const priorityEmoji = priority && priorityEmojis[priority] ? priorityEmojis[priority] : '';

    // Preserve recurrence pattern from original line (stop at next date token, #tag, or end)
    const recurringMatch = taskLine.match(
      new RegExp(`🔁\\s+(.+?)(?:\\s+(?:${RECURRENCE_TERMINATOR_PATTERN})|$)`)
    );
    const recurrence = recurringMatch ? `🔁 ${recurringMatch[1].trim()}` : '';

    // Preserve creation date from original line
    const creationMatch = taskLine.match(/➕\s*(\d{4}-\d{2}-\d{2})/);
    const creationDate = creationMatch ? `➕ ${creationMatch[1]}` : '';

    // ✅ for Completed, ❌ for Canceled; Todo and In Progress carry neither
    const completionDate = closingDateToken(newStatus, taskLine, getTodayDate());
    const isCompleted = newStatus === 'done';

    // Normalise tags input (array or comma/space-separated string)
    let tagList = [];
    if (Array.isArray(tags)) {
      tagList = tags;
    } else if (typeof tags === 'string' && tags.trim()) {
      tagList = tags.trim().split(/[\s,]+/);
    }
    const tagStr = tagList
      .map(t => t.trim())
      .filter(Boolean)
      .map(t => (t.startsWith('#') ? t : `#${t}`))
      .join(' ');

    // Reconstruct the task line
    const parts = [`${prefix}- ${checkbox} ${title.trim()}`];
    if (priorityEmoji) parts.push(priorityEmoji);
    if (startDate) parts.push(`🛫 ${startDate}`);
    if (scheduledDate) parts.push(`⏳ ${scheduledDate}`);
    if (dueDate) parts.push(`📅 ${dueDate}`);
    if (tagStr) parts.push(tagStr);
    if (recurrence) parts.push(recurrence);
    if (creationDate) parts.push(creationDate);
    if (completionDate) parts.push(completionDate);

    const updatedLine = parts.join(' ');
    lines[line - 1] = updatedLine;

    {
      const { conflict } = await writeFileAtomicCASAsync(filePath, lines.join('\n'), content);
      if (conflict) {
        return res.status(409).json({ error: 'Concurrent update; retry' });
      }
    }

    // Keep query cache in sync
    taskQueryCache.clear();

    // Update database status
    try {
      const db = getReadOnlyDatabase();
      const dbFilePath = path.join('vault', file);
      const taskId = `markdown-tasks/local:${dbFilePath}:${line}`;
      // In Progress is still open work, so it stays in open-task lists
      const dbStatus = { todo: 'open', in_progress: 'open', done: 'done', cancelled: 'cancelled' }[newStatus];
      if (isCompleted) {
        const today = getTodayDate();
        db.prepare('UPDATE tasks SET status = ?, completed_at = ? WHERE id = ?').run(dbStatus, today, taskId);
      } else {
        db.prepare('UPDATE tasks SET status = ?, completed_at = NULL WHERE id = ?').run(dbStatus, taskId);
      }
    } catch (dbError) {
      console.error('[TASK] Failed to update database after edit:', dbError.message);
    }

    debug(`[TASK] Successfully edited task at line ${line}`);
    res.json({ success: true, updatedLine });
  } catch (error) {
    console.error('Error editing task:', error);
    res.status(500).json({ error: 'Failed to edit task', details: error.message });
  }
});

app.post(
  '/save/*path',
  authMiddleware,
  createSaveHandler({
    vaultPath: VAULT_PATH,
    postWriteHook: (filePath) => { console.log(`File saved: ${filePath}`); },
  })
);

// Start time tracking timer
app.post('/api/track/start', authMiddleware, express.json(), async (req, res) => {
  try {
    const { description } = req.body;
    if (!description || description.trim() === '') {
      return res.status(400).json({ success: false, message: 'Description required' });
    }

    await runTrackCommand(['start', '--', description]);
    res.json({ success: true, message: 'Timer started' });
  } catch (error) {
    console.error('Error starting timer:', error);
    res.status(500).json({ success: false, message: 'Failed to start timer' });
  }
});

// Stop time tracking timer
app.post('/api/track/stop', authMiddleware, async (req, res) => {
  try {
    await runTrackCommand(['stop']);
    res.json({ success: true, message: 'Timer stopped' });
  } catch (error) {
    console.error('Error stopping timer:', error);
    res.status(500).json({ success: false, message: 'Failed to stop timer' });
  }
});

// ── Fasting timer API ────────────────────────────────────────────────────────

// RangeError from fasting.js = a start time that is in the future or overlaps
// the last fast; TypeError = malformed input.
function fastErrorResponse(res, error, fallback) {
  if (error.code === 'EEXIST') {
    return res.status(409).json({ success: false, message: 'A fast is already in progress' });
  }
  if (error.message === 'No fast in progress') {
    return res.status(409).json({ success: false, message: error.message });
  }
  if (error instanceof RangeError || error instanceof TypeError) {
    return res.status(400).json({ success: false, message: error.message });
  }
  console.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
}

function readFastBody(body) {
  const { startTime, goalHours } = body ?? {};
  if (startTime !== undefined && typeof startTime !== 'string') {
    throw new TypeError('startTime must be a valid timestamp');
  }
  if (goalHours !== undefined && !isValidGoalHours(goalHours)) {
    throw new TypeError('goalHours must be a positive number of hours');
  }
  return { startTime, goalHours };
}

app.post('/api/fast/start', authMiddleware, express.json(), async (req, res) => {
  try {
    const { startTime, goalHours } = readFastBody(req.body);
    const fast = await startFast(startTime ?? null, goalHours ?? null);
    res.json({ success: true, ...fast });
  } catch (error) {
    fastErrorResponse(res, error, 'Failed to start fast');
  }
});

app.post('/api/fast/update', authMiddleware, express.json(), async (req, res) => {
  try {
    const { startTime, goalHours } = readFastBody(req.body);
    const fast = await updateFast({ startTime, goalHours });
    res.json({ success: true, ...fast });
  } catch (error) {
    fastErrorResponse(res, error, 'Failed to update fast');
  }
});

app.post('/api/fast/stop', authMiddleware, express.json(), async (req, res) => {
  try {
    const { goalHours } = readFastBody({ goalHours: req.body?.goalHours });
    const result = await stopFast(goalHours ?? null);
    res.json({ success: true, ...result });
  } catch (error) {
    fastErrorResponse(res, error, 'Failed to stop fast');
  }
});

app.get('/api/fast/status', authMiddleware, async (req, res) => {
  try {
    const fast = await getCurrentFast();
    if (!fast) {
      const lastEnd = await getLastFastEnd();
      return res.json({ running: false, lastEnd });
    }
    const elapsedMs = Date.now() - new Date(fast.startTime).getTime();
    res.json({ running: true, startTime: fast.startTime, elapsedMs, goalHours: fast.goalHours });
  } catch (error) {
    console.error('Error getting fast status:', error);
    res.status(500).json({ success: false, message: 'Failed to get fast status' });
  }
});

// Task Timer API endpoints
app.post('/api/task-timer/start', authMiddleware, express.json(), async (req, res) => {
  try {
    const { duration } = req.body;
    const items = await getTodayTaskTimerItems();

    if (items.length === 0) {
      return res.status(400).json({ success: false, message: 'No tasks available' });
    }

    taskTimerState = {
      isRunning: true,
      currentItem: items[0],
      startTime: new Date().toISOString(),
      duration: duration || 2,
      items: items,
      currentIndex: 0,
      phase: 'work',
      isPaused: false,
      pausedAt: null,
      seenIds: new Set([items[0].id]),
      itemsSeenCount: 1
    };

    // Background sync so next timer has fresh data
    taskTimerSyncedItems = null;
    triggerTaskTimerSync();

    armTaskTimerBoundary();
    await persistTimers();
    res.json({ success: true, message: 'Task timer started', item: items[0] });
  } catch (error) {
    console.error('Error starting task timer:', error);
    res.status(500).json({ success: false, message: 'Failed to start task timer' });
  }
});

app.post('/api/task-timer/stop', authMiddleware, async (req, res) => {
  try {
    const duration = taskTimerState.duration;
    taskTimerState = {
      isRunning: false,
      currentItem: null,
      startTime: null,
      duration,
      items: [],
      currentIndex: 0,
      phase: 'work',
      isPaused: false,
      pausedAt: null,
      seenIds: new Set(),
      itemsSeenCount: 0
    };
    taskTimerSyncedItems = null;

    clearTaskTimerBoundary();
    await persistTimers();
    res.json({ success: true, message: 'Task timer stopped' });
  } catch (error) {
    console.error('Error stopping task timer:', error);
    res.status(500).json({ success: false, message: 'Failed to stop task timer' });
  }
});

app.post('/api/task-timer/skip', authMiddleware, async (req, res) => {
  try {
    if (!taskTimerState.isRunning) {
      return res.status(400).json({ success: false, message: 'No timer running' });
    }

    // Use synced items if background sync completed, otherwise advance in current list
    if (!applySyncedItems()) {
      taskTimerState.currentIndex++;
    }
    // Skip items that are already seen OR are no longer valid (e.g. completed externally)
    while (
      taskTimerState.currentIndex < taskTimerState.items.length &&
      (taskTimerState.seenIds.has(taskTimerState.items[taskTimerState.currentIndex].id) ||
       !isItemStillValid(taskTimerState.items[taskTimerState.currentIndex]))
    ) {
      taskTimerState.currentIndex++;
    }

    // If we've exhausted the list, re-fetch from DB (filtering out seen items)
    if (taskTimerState.currentIndex >= taskTimerState.items.length) {
      const freshItems = (await getTodayTaskTimerItems()).filter(item => !taskTimerState.seenIds.has(item.id));
      if (freshItems.length === 0) {
        taskTimerState.isRunning = false;
        await persistTimers();
        return res.json({ success: true, message: 'All tasks completed!' });
      }
      taskTimerState.items = freshItems;
      taskTimerState.currentIndex = 0;
    }

    taskTimerState.currentItem = taskTimerState.items[taskTimerState.currentIndex];
    taskTimerState.seenIds.add(taskTimerState.currentItem.id);
    taskTimerState.itemsSeenCount++;
    taskTimerState.startTime = new Date().toISOString();
    taskTimerState.phase = 'work';
    taskTimerState.isPaused = false;
    taskTimerState.pausedAt = null;

    armTaskTimerBoundary();
    await persistTimers();
    res.json({ success: true, message: 'Skipped to next item', item: taskTimerState.currentItem });
  } catch (error) {
    console.error('Error skipping task timer:', error);
    res.status(500).json({ success: false, message: 'Failed to skip task timer' });
  }
});

app.post('/api/task-timer/pause', authMiddleware, async (req, res) => {
  if (!taskTimerState.isRunning || taskTimerState.isPaused) {
    return res.status(400).json({ success: false });
  }
  taskTimerState.isPaused = true;
  taskTimerState.pausedAt = new Date().toISOString();
  clearTaskTimerBoundary();
  await persistTimers();
  res.json({ success: true });
});

app.post('/api/task-timer/resume', authMiddleware, async (req, res) => {
  if (!taskTimerState.isRunning || !taskTimerState.isPaused) {
    return res.status(400).json({ success: false });
  }
  // Shift startTime forward by the pause duration so remaining time is preserved
  const pauseDuration = Date.now() - new Date(taskTimerState.pausedAt).getTime();
  const adjustedStart = new Date(new Date(taskTimerState.startTime).getTime() + pauseDuration);
  taskTimerState.startTime = adjustedStart.toISOString();
  taskTimerState.isPaused = false;
  taskTimerState.pausedAt = null;
  armTaskTimerBoundary();
  await persistTimers();
  res.json({ success: true });
});


// Pomodoro timer API endpoints
app.post('/api/pomodoro/start', authMiddleware, async (req, res) => {
  if (!getPomodoroConfig().enabled) {
    return res.status(400).json({ success: false, message: 'Pomodoro timer is not enabled' });
  }
  clearPomodoroNudges();
  pomodoroState = startPomodoro();
  armPomodoroBoundary();
  await persistTimers();
  res.json({ success: true, message: 'Pomodoro started' });
});

app.post('/api/pomodoro/stop', authMiddleware, async (req, res) => {
  await stopPomodoro();
  res.json({ success: true, message: 'Pomodoro stopped' });
});

app.post('/api/pomodoro/next', authMiddleware, async (req, res) => {
  if (!pomodoroState.isRunning || !pomodoroState.awaitingStart) {
    return res.status(400).json({ success: false, message: 'No interval waiting to start' });
  }
  clearPomodoroNudges();
  pomodoroState = startHeldInterval(pomodoroState);
  armPomodoroBoundary();
  await persistTimers();
  res.json({ success: true, message: 'Next interval started' });
});

app.post('/api/pomodoro/skip', authMiddleware, async (req, res) => {
  if (!pomodoroState.isRunning || pomodoroState.awaitingStart) {
    return res.status(400).json({ success: false, message: 'No interval running' });
  }
  clearPomodoroNudges();
  pomodoroState = skipInterval(pomodoroState, getPomodoroConfig());
  armPomodoroBoundary();
  await persistTimers();
  res.json({ success: true, message: 'Skipped to next interval' });
});

app.post('/api/pomodoro/pause', authMiddleware, async (req, res) => {
  if (!pomodoroState.isRunning || pomodoroState.isPaused || pomodoroState.awaitingStart) {
    return res.status(400).json({ success: false });
  }
  pomodoroState = pausePomodoro(pomodoroState);
  clearPomodoroBoundary();
  await persistTimers();
  res.json({ success: true });
});

app.post('/api/pomodoro/resume', authMiddleware, async (req, res) => {
  if (!pomodoroState.isRunning || !pomodoroState.isPaused) {
    return res.status(400).json({ success: false });
  }
  pomodoroState = resumePomodoro(pomodoroState);
  armPomodoroBoundary();
  await persistTimers();
  res.json({ success: true });
});

// Task detail page - uses tasks table (from plugins)
// Use wildcard to capture task IDs with slashes (e.g., markdown-tasks/local:vault/file.md:123)
app.get('/task/*taskId', authMiddleware, async (req, res) => {
  try {
    const taskId = Array.isArray(req.params.taskId) ? req.params.taskId.join('/') : req.params.taskId;
    const db = getReadOnlyDatabase();

    // Get task from tasks table
    let task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);

    // Extra fields parsed from the raw markdown line
    let rawDueDate = null;
    let rawScheduledDate = null;
    let rawStartDate = null;
    let rawTags = [];
    // The checkbox on disk (Todo, In Progress, Completed or Canceled). The
    // file decides when it can: the markdown-tasks sync reads only [ ] and
    // [x] lines, so the database can't tell In Progress or Canceled apart.
    let rawStatus = null;

    // For markdown tasks, always parse the raw line from the file so the edit form
    // reflects the current on-disk state (dates/tags may have been edited since the
    // last database sync).
    if (taskId.startsWith('markdown-tasks/local:')) {
      // Parse task ID format: markdown-tasks/local:vault/path/file.md:lineNumber
      const match = taskId.match(/^markdown-tasks\/local:(.+):(\d+)$/);
      if (match) {
        const [, filePath, lineStr] = match;
        const lineNumber = parseInt(lineStr, 10);
        const fullPath = path.join(process.cwd(), filePath);

        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const lines = content.split('\n');
          const taskLine = lines[lineNumber - 1];

          if (taskLine && EDITABLE_TASK_LINE.test(taskLine)) {
            rawStatus = taskStatusOfLine(taskLine);

            // Extract dates (always needed so the edit form shows current values)
            const dueDateMatch = taskLine.match(/📅\s*(\d{4}-\d{2}-\d{2})/);
            const scheduledDateMatch = taskLine.match(/⏳\s*(\d{4}-\d{2}-\d{2})/);
            const startDateMatch = taskLine.match(/🛫\s*(\d{4}-\d{2}-\d{2})/);
            rawDueDate = dueDateMatch ? dueDateMatch[1] : null;
            rawScheduledDate = scheduledDateMatch ? scheduledDateMatch[1] : null;
            rawStartDate = startDateMatch ? startDateMatch[1] : null;

            // Extract tags
            const tagMatches = taskLine.match(/#[\w/-]+/g);
            rawTags = tagMatches || [];

            // If not in database, build a full task object from the file
            if (!task) {
              // Extract task text (remove checkbox and metadata)
              let title = taskLine
                .replace(/^(?:\s*>)*\s*- \[[ xX/-]\]\s*/, '')  // Remove checkbox
                .replace(/[⏫🔼🔽⏬🔺]\s*/g, '')     // Remove priority icons
                .replace(/(?:➕|⏳|📅|🛫|✅|❌)\s*\d{4}-\d{2}-\d{2}/gu, '')  // Remove dates
                .replace(/🔁\s+\S+(?:\s+\S+)*/g, '')  // Remove recurrence
                .replace(/#[\w/-]+/g, '')            // Remove tags
                .trim();

              // Extract priority
              let priority = null;
              if (taskLine.includes('🔺')) priority = 'highest';
              else if (taskLine.includes('⏫')) priority = 'high';
              else if (taskLine.includes('🔼')) priority = 'medium';
              else if (taskLine.includes('🔽')) priority = 'low';
              else if (taskLine.includes('⏬')) priority = 'lowest';

              // Build task object from file
              task = {
                id: taskId,
                title: title || '(empty task)',
                status: rawStatus === 'done' ? 'done' : 'open',
                priority,
                source: 'markdown-tasks/local',
                description: null,
                due_date: rawDueDate,
                created_at: null,
                updated_at: null,
                completed_at: null,
                metadata: JSON.stringify({ filePath, lineNumber, fromFile: true })
              };
            }
          }
        } catch (fileError) {
          // File doesn't exist or can't be read
          console.error('Error reading task from file:', fileError.message);
        }
      }
    }

    if (!task) {
      return res.status(404).send('Task not found');
    }

    const metadata = task.metadata ? JSON.parse(task.metadata) : {};
    const isMarkdownTask = task.source === 'markdown-tasks/local' && (metadata.filePath || metadata.file_path) && (metadata.lineNumber || metadata.line_number);
    const editFilePath = metadata.filePath || metadata.file_path || null;
    const editLineNumber = metadata.lineNumber || metadata.line_number || null;
    const editFileRelPath = editFilePath ? editFilePath.replace(/^vault\//, '') : null;

    // For DB tasks without raw dates, fall back to task.due_date
    if (!rawDueDate && task.due_date) rawDueDate = task.due_date;

    const esc = escapeHtmlEntities;

    // Status the edit form starts on: the file's checkbox, else the database's
    const currentStatus = rawStatus
      || ({ done: 'done', completed: 'done', cancelled: 'cancelled' }[task.status] || 'todo');

    // Build body content based on whether this is an editable markdown task
    let bodyContent;
    if (isMarkdownTask) {
      bodyContent = `
        <form id="editForm">
          <input type="hidden" name="filePath" value="${esc(editFileRelPath)}">
          <input type="hidden" name="lineNumber" value="${esc(String(editLineNumber))}">

          <!-- Title -->
          <div class="mb-3">
            <label for="taskTitle" class="form-label fw-semibold">Task</label>
            <input type="text" class="form-control" id="taskTitle" name="title" value="${esc(task.title)}" required>
          </div>

          <!-- Status -->
          <div class="mb-3">
            <div class="form-label fw-semibold" id="taskStatusLabel">Status</div>
            <div class="btn-group w-100 task-status-group" role="radiogroup" aria-labelledby="taskStatusLabel">
              ${TASK_STATUSES.map(s => `
              <input type="radio" class="btn-check" name="status" id="taskStatus-${s.value}" value="${s.value}" autocomplete="off" ${s.value === currentStatus ? 'checked' : ''}>
              <label class="btn btn-outline-primary flex-fill px-1" for="taskStatus-${s.value}"><i class="${s.icon} me-1"></i>${s.label}</label>`).join('')}
            </div>
          </div>

          <!-- Priority -->
          <div class="mb-3">
            <label for="taskPriority" class="form-label fw-semibold">Priority</label>
            <select class="form-select" id="taskPriority" name="priority">
              <option value="" ${!task.priority ? 'selected' : ''}>(none)</option>
              <option value="highest" ${task.priority === 'highest' ? 'selected' : ''}>🔺 Highest</option>
              <option value="high" ${task.priority === 'high' ? 'selected' : ''}>⏫ High</option>
              <option value="medium" ${task.priority === 'medium' ? 'selected' : ''}>🔼 Medium</option>
              <option value="low" ${task.priority === 'low' ? 'selected' : ''}>🔽 Low</option>
              <option value="lowest" ${task.priority === 'lowest' ? 'selected' : ''}>⏬ Lowest</option>
            </select>
          </div>

          <!-- Dates row -->
          <div class="row g-3 mb-3">
            <div class="col-sm-4">
              <label for="taskStartDate" class="form-label fw-semibold">🛫 Start Date</label>
              <input type="date" class="form-control" id="taskStartDate" name="startDate" value="${esc(rawStartDate || '')}">
            </div>
            <div class="col-sm-4">
              <label for="taskScheduledDate" class="form-label fw-semibold">⏳ Scheduled</label>
              <input type="date" class="form-control" id="taskScheduledDate" name="scheduledDate" value="${esc(rawScheduledDate || '')}">
            </div>
            <div class="col-sm-4">
              <label for="taskDueDate" class="form-label fw-semibold">📅 Due Date</label>
              <input type="date" class="form-control" id="taskDueDate" name="dueDate" value="${esc(rawDueDate || '')}">
            </div>
          </div>

          <!-- Tags -->
          <div class="mb-4">
            <label for="taskTags" class="form-label fw-semibold">Tags</label>
            <input type="text" class="form-control" id="taskTags" name="tags" value="${esc(rawTags.join(' '))}" placeholder="#tag1 #tag2">
            <div class="form-text">Space-separated tags (# prefix optional)</div>
          </div>

          <!-- Buttons -->
          <div class="d-flex gap-2 flex-wrap">
            <button type="submit" class="btn btn-primary">
              <i class="fas fa-save me-2"></i>Save Changes
            </button>
            <a href="/${esc(editFileRelPath)}" class="btn btn-outline-secondary">
              <i class="fas fa-file-alt me-2"></i>Open File
            </a>
            <button type="button" class="btn btn-outline-secondary" onclick="window.history.back()">
              <i class="fas fa-arrow-left me-2"></i>Back
            </button>
          </div>
        </form>`;
    } else {
      bodyContent = `
        <!-- Read-only view for non-markdown tasks -->
        <div class="mb-4">
          <h5 class="text-muted mb-2">Task</h5>
          <p class="fs-5">${esc(task.title)}</p>
        </div>
        <div class="mb-4">
          <h6 class="text-muted mb-2">Status</h6>
          <span class="badge ${task.status === 'done' || task.status === 'completed' ? 'bg-success' : 'bg-primary'}">${esc(task.status)}</span>
          ${task.priority ? `<span class="badge bg-secondary ms-2">${esc(task.priority)}</span>` : ''}
        </div>
        ${task.due_date ? `<div class="mb-4"><h6 class="text-muted mb-2">Due Date</h6><div><i class="fas fa-calendar me-2"></i>${esc(task.due_date)}</div></div>` : ''}
        <div class="mb-4">
          <h6 class="text-muted mb-2">Source</h6>
          <div><i class="fas fa-plug me-2"></i>${esc(task.source)}</div>
          ${editFileRelPath ? `<div class="mt-1"><a href="/${esc(editFileRelPath)}"><i class="fas fa-file-alt me-1"></i>${esc(editFilePath)}</a></div>` : ''}
        </div>
        <div class="d-flex gap-2 flex-wrap">
          ${editFileRelPath ? `<a href="/${esc(editFileRelPath)}" class="btn btn-primary"><i class="fas fa-edit me-2"></i>Edit File</a>` : ''}
          <button class="btn btn-outline-secondary" onclick="window.history.back()">
            <i class="fas fa-arrow-left me-2"></i>Back
          </button>
        </div>`;
    }

    // Build edit form script for markdown tasks
    const editFormScript = isMarkdownTask ? `
      document.getElementById('editForm').addEventListener('submit', async function(e) {
        e.preventDefault();
        const form = e.target;
        const data = {
          filePath: form.filePath.value,
          lineNumber: parseInt(form.lineNumber.value, 10),
          title: form.title.value.trim(),
          priority: form.priority.value || null,
          dueDate: form.dueDate.value || null,
          scheduledDate: form.scheduledDate.value || null,
          startDate: form.startDate.value || null,
          tags: form.tags.value.trim() || null,
          status: form.status.value
        };
        try {
          const resp = await fetch('/task/edit', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(data)
          });
          const result = await resp.json();
          if (result.success) {
            window.location.reload();
          } else {
            alert('Save failed: ' + (result.error || 'Unknown error'));
          }
        } catch (err) {
          alert('Error saving task: ' + err.message);
        }
      });` : '';

    const taskTemplate = await loadTemplate('task-detail');
    const html = renderTemplate(taskTemplate, {
      taskTitle: esc(task.title.substring(0, 50)),
      navbar: getNavbar('Edit Task', 'fa-tasks', { showSearch: false }),
      heading: isMarkdownTask ? 'Edit Task' : 'Task Details',
      bodyContent,
      taskId: esc(task.id),
      createdAt: task.created_at ? new Date(task.created_at).toLocaleString() : 'N/A',
      updatedAt: task.updated_at ? new Date(task.updated_at).toLocaleString() : 'N/A',
      completedAtSection: task.completed_at
        ? `<div class="mb-2"><strong>Completed:</strong> ${new Date(task.completed_at).toLocaleString()}</div>`
        : '',
      taskTitleJson: JSON.stringify(task.title),
      editFormScript,
    });

    res.send(html);
  } catch (error) {
    console.error('Error loading task:', error);
    res.status(500).send('Error loading task');
  }
});


// Main route handler for root
app.get('/', authMiddleware, async (req, res) => {
  try {
    const urlPath = ''; // Root path
    const fullPath = path.join(VAULT_PATH, urlPath);
    
    // Render directory listing for root
    const stats = await fs.stat(fullPath);
    if (stats.isDirectory()) {
      const html = await renderDirectory(fullPath, urlPath);
      res.send(html);
    } else {
      res.status(404).send('Not found');
    }
  } catch (error) {
    console.error('Error serving root:', error);
    res.status(500).send('Internal server error');
  }
});

// Main route handler for all other paths
app.get('/*path', authMiddleware, async (req, res) => {
  try {
    const urlPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path; // Get the wildcard path
    let fullPath = path.join(VAULT_PATH, urlPath);

    // Security: prevent directory traversal
    const relativePath = path.relative(VAULT_PATH, fullPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return res.status(403).send('Access denied');
    }

    // Obsidian behavior: if path has no extension, try as-is first, then try with .md
    let stats;
    try {
      stats = await fs.stat(fullPath);
    } catch (error) {
      if (error.code === 'ENOENT' && !path.extname(urlPath)) {
        // No extension and file not found - try adding .md
        const mdPath = fullPath + '.md';
        const mdRelativePath = path.relative(VAULT_PATH, mdPath);
        if (!mdRelativePath.startsWith('..') && !path.isAbsolute(mdRelativePath)) {
          try {
            stats = await fs.stat(mdPath);
            fullPath = mdPath;
          } catch {
            // Both attempts failed, throw original error
            throw error;
          }
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    if (stats.isDirectory()) {
      const html = await renderDirectory(fullPath, urlPath);
      res.send(html);
    } else if (stats.isFile()) {
      if (fullPath.endsWith('.md')) {
        const embed = req.query.embed !== undefined;
        if (embed) {
          // Embed mode: minimal HTML, bypass cache, no timer
          const zoom = parseFloat(req.query.zoom) || undefined;
          const html = await renderMarkdownUncached(fullPath, urlPath, { embed: true, zoom });
          return res.send(html);
        }
        // Check for _refresh param to bypass cache (used after task toggle)
        const bypassCache = req.query._refresh !== undefined;
        const cachedHtml = bypassCache
          ? await renderMarkdownUncached(fullPath, urlPath)
          : await getCachedRender(fullPath, urlPath);
        // Inject live timer widgets (not cached)
        const currentTimer = await getCurrentTimer();
        const showFasting = /^\/?diary\//.test(urlPath);
        const widgetsHtml = await getActivityBar({ timer: currentTimer, showFasting });

        const html = injectRoleReplyForms(
          cachedHtml.replace('<!--TIMER_WIDGETS_PLACEHOLDER-->', widgetsHtml),
          path.relative(VAULT_PATH, fullPath)
        );
        res.send(html);
      } else if (fullPath.endsWith('.toml')) {
        const html = await renderToml(fullPath, urlPath);
        res.send(html);
      } else {
        // Serve raw files
        res.sendFile(fullPath);
      }
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      const html = await renderError(404, 'File not found');
      res.status(404).send(html);
    } else {
      console.error('=== SERVER ERROR ===');
      console.error('Path:', req.path);
      console.error('Error:', error.message);
      console.error('Stack:', error.stack);
      const html = await renderError(500, 'An unexpected error occurred. Please try again.');
      res.status(500).send(html);
    }
  }
});

/**
 * Bring back the Task Timer and the Pomodoro that were running when this
 * process's predecessor exited (#655).
 *
 * The saved state is only the starting point: both timers derive their
 * remaining time from a start time, so the catch-up for the downtime is the
 * same catch-up as for a tab nobody looked at. advanceTimerIfNeeded() walks
 * the Task Timer through whatever work and rest phases elapsed (stopping it if
 * the items ran out), and advancePomodoroIfNeeded() ends an interval that
 * finished while the server was down, leaving it held for the user exactly as
 * it would have been. Neither invents a parallel path.
 *
 * A paused timer comes back paused, and the time the server spent down does
 * not count against it: remaining time is frozen at pausedAt, and resuming
 * shifts startTime forward by the whole pause. That is what pausing already
 * means here -- a pause buys the time back -- and a restart is not a reason to
 * change it. The staleness rule in timer-state-store.js is what stops a pause
 * left overnight from reappearing.
 */
async function restoreTimers() {
  let restored;
  try {
    restored = await loadTimerState();
  } catch (error) {
    console.error('Could not read saved timer state:', error.message);
    return;
  }

  if (restored.discarded) {
    console.log(`Saved timer state discarded (${restored.discarded}).`);
    return;
  }

  // Install both saved states before catch-up: advancing either timer can
  // persist the pair, so the other must already be restored.
  let restoreTaskTimer = false;
  if (restored.taskTimer) {
    restoreTaskTimer = restored.taskTimer.isRunning;
    taskTimerState = restored.taskTimer;
  }

  if (restored.pomodoro?.isRunning) {
    pomodoroState = restored.pomodoro;
  }

  if (restoreTaskTimer) {
    advanceTimerIfNeeded();
    armTaskTimerBoundary();
    // advanceTimerIfNeeded() stops a timer whose items all elapsed while the
    // server was down, so this reads the state after the catch-up.
    console.log(taskTimerState.isRunning
      ? 'Task timer restored.'
      : 'Task timer restored, and finished: no items left.');
  }

  if (restored.pomodoro?.isRunning) {
    advancePomodoroIfNeeded();
    armPomodoroBoundary();
    console.log('Pomodoro restored.');
  }
}

try {
  await restoreTimers();
} catch (error) {
  console.error('Timer restore failed:', error.message);
}

// Start server with extended timeout
// Bind to loopback by default (nginx fronts it on a VPS). Docker sets
// WEB_HOST=0.0.0.0 so the published port can reach the container.
const HOST = process.env.WEB_HOST || '127.0.0.1';
const server = app.listen(PORT, HOST, () => {
  console.log(`Web server running on http://localhost:${PORT}`);
  console.log(`Username: ${process.env.WEB_USER || 'admin'}`);
  console.log(`Password: ${process.env.WEB_PASSWORD || '(set WEB_PASSWORD in .env)'}`);
  if (getMcpConfig().enabled) {
    getOrCreateMcpToken();
    console.log(`MCP endpoint: http://localhost:${PORT}${MCP_PATH} (bearer token in .env as ${MCP_TOKEN_ENV})`);
  }
  // Build the vault file index now so the first dataview page doesn't wait for it
  DataviewAPI.getCachedAllFiles(VAULT_PATH).catch((error) => {
    console.error('Initial vault file index build failed:', error.message);
  });
});

attachConsole(server, {
  authenticate: (req, { bearerOnly = false } = {}) => new Promise((resolve) => {
    sessionParser(req, {}, () => resolve(
      bearerOnly
        ? Boolean(req.headers.authorization &&
          req.headers.authorization.startsWith('Bearer ') &&
          req.headers.authorization.slice(7) === validPassword)
        : isAuthenticatedRequest(req)
    ));
  })
});

// Set server timeout to 5 minutes to match AI processing time
server.timeout = 300000; // 5 minutes
server.keepAliveTimeout = 310000; // Slightly longer than timeout
server.headersTimeout = 320000; // Even longer to ensure cleanup

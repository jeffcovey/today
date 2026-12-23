import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Vault that context_files resolve against in these tests.
const contextVault = fs.mkdtempSync(path.join(os.tmpdir(), 'context-cache-vault-'));

// Mock config so timezone/config path are deterministic and don't read disk.
const getConfig = jest.fn().mockReturnValue(undefined);
jest.unstable_mockModule('../src/config.js', () => ({
  getConfig,
  getTimezone: jest.fn().mockReturnValue('America/New_York'),
  getConfigPath: jest.fn().mockReturnValue('config.toml'),
  getFullConfig: jest.fn().mockReturnValue({}),
  getVaultPath: jest.fn(() => contextVault),
}));

// Mock plugin-loader so context gathering sees no enabled plugins and spawns
// no subprocesses.
const getAIInstructionsByType = jest.fn();
const getPluginSources = jest.fn().mockReturnValue([]);
const runContextPlugins = jest.fn().mockResolvedValue([]);
const getContextSources = jest.fn().mockResolvedValue({ sources: [], allSources: [] });
const getSourceContextFiles = config => (Array.isArray(config?.context_files) ? config.context_files : []);
jest.unstable_mockModule('../src/plugin-loader.js', () => ({
  getAIInstructionsByType,
  getPluginSources,
  runContextPlugins,
  getContextSources,
  getSourceContextFiles,
}));

const Database = (await import('better-sqlite3')).default;
const { MigrationManager } = await import('../src/migrations.js');
const {
  CONTEXT_CACHE_VERSION,
  computeContextCacheKey,
  getCachedContext,
  setCachedContext,
  getDataContextCached,
  getContextProfile,
} = await import('../src/context-cache.js');

function makeInstructions(entries = []) {
  // entries: [type, { sources, instructions }]
  return new Map(entries);
}

describe('context cache', () => {
  let db;

  beforeEach(async () => {
    db = new Database(':memory:');
    await new MigrationManager(db, { verbose: false }).runMigrations();
    getAIInstructionsByType.mockReset();
    getPluginSources.mockReset();
    getPluginSources.mockReturnValue([]);
    getAIInstructionsByType.mockResolvedValue(makeInstructions());
    delete process.env.SKIP_CONTEXT;
    delete process.env.SKIP_CONTEXT_CACHE;
  });

  afterEach(() => {
    db.close();
  });

  describe('migration 105', () => {
    test('creates the context_cache table', () => {
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='context_cache'"
      ).get();
      expect(row).toBeDefined();
      expect(row.name).toBe('context_cache');
    });
  });

  describe('getContextProfile', () => {
    test('is null without a name', () => {
      expect(getContextProfile(null)).toBeNull();
      expect(getContextProfile('')).toBeNull();
    });

    test('reads [context_profiles.<name>]', () => {
      getConfig.mockReturnValueOnce({
        now: { exclude: ['health', 'finance'], commands: { email: 'bin/email list -d 1 --unread' } },
      });
      expect(getContextProfile('now')).toEqual({
        exclude: ['finance', 'health'],
        commands: { email: 'bin/email list -d 1 --unread' },
      });
      expect(getConfig).toHaveBeenCalledWith('context_profiles');
    });

    test('defaults missing parts to empty', () => {
      getConfig.mockReturnValueOnce({ bare: {} });
      expect(getContextProfile('bare')).toEqual({ exclude: [], commands: {} });
    });

    test('throws for an unknown profile', () => {
      getConfig.mockReturnValueOnce({ now: {} });
      expect(() => getContextProfile('nope')).toThrow(/Unknown context profile "nope"/);
    });

    test('does not take inherited object keys for profiles', () => {
      getConfig.mockReturnValue({ now: {} });
      expect(() => getContextProfile('constructor')).toThrow(/Unknown context profile "constructor"/);
      expect(() => getContextProfile('toString')).toThrow(/Unknown context profile "toString"/);
      getConfig.mockReturnValue(undefined);
    });

    test.each([
      ['a string exclude', { exclude: 'finance' }, /exclude must be a list/],
      ['a non-string in exclude', { exclude: ['finance', 3] }, /exclude must be a list/],
      ['a string commands', { commands: 'bin/email list' }, /commands must be a table/],
      ['a list of commands', { commands: ['bin/email list'] }, /commands must be a table/],
      ['a non-string command', { commands: { email: 25 } }, /commands must be a table/],
      ['a command for the context type', { commands: { context: 'bin/x' } }, /can't set the "context" type/],
      ['a misspelled type in exclude', { exclude: ['finance', 'heath'] }, /unknown plugin type "heath"/],
      ['a misspelled type in commands', { commands: { emails: 'bin/email list' } }, /unknown plugin type "emails"/],
      ['an empty command', { commands: { email: '' } }, /commands\.email is empty/],
      ['a misspelled exclude key', { excludes: ['finance', 'health'] }, /unknown setting "excludes"/],
      ['a misspelled commands key', { command: { email: 'bin/email list' } }, /unknown setting "command"/],
      ['a blank command', { commands: { email: '   ' } }, /commands\.email is empty/],
    ])('throws for %s rather than gathering everything', (_label, profile, message) => {
      getConfig.mockReturnValueOnce({ now: profile });
      expect(() => getContextProfile('now')).toThrow(message);
    });
  });

  describe('computeContextCacheKey', () => {
    const base = () => ({
      db,
      instructionsByType: makeInstructions([['tasks', { sources: ['gh/today'], instructions: [] }]]),
      dayKey: '2026-05-30',
      targetDate: null,
    });

    test('is deterministic for identical inputs', () => {
      expect(computeContextCacheKey(base())).toBe(computeContextCacheKey(base()));
    });

    test('is order-independent for sources and instructions', () => {
      const a = computeContextCacheKey({
        ...base(),
        instructionsByType: makeInstructions([['tasks', { sources: ['a', 'b'], instructions: [] }]]),
      });
      const b = computeContextCacheKey({
        ...base(),
        instructionsByType: makeInstructions([['tasks', { sources: ['b', 'a'], instructions: [] }]]),
      });
      expect(a).toBe(b);
    });

    test('changes when the day changes', () => {
      const a = computeContextCacheKey(base());
      const b = computeContextCacheKey({ ...base(), dayKey: '2026-05-31' });
      expect(a).not.toBe(b);
    });

    test('changes with a context profile, and not without one', () => {
      const plain = computeContextCacheKey(base());
      expect(computeContextCacheKey({ ...base(), profile: null })).toBe(plain);
      const now = computeContextCacheKey({ ...base(), profile: { exclude: ['finance'], commands: {} } });
      expect(now).not.toBe(plain);
      const other = computeContextCacheKey({ ...base(), profile: { exclude: ['finance'], commands: { email: 'bin/email list -d 1' } } });
      expect(other).not.toBe(now);
    });

    test('changes for a historical targetDate', () => {
      const a = computeContextCacheKey(base());
      const b = computeContextCacheKey({ ...base(), targetDate: '2026-01-01' });
      expect(a).not.toBe(b);
    });

    test('changes when instructions change', () => {
      const a = computeContextCacheKey(base());
      const b = computeContextCacheKey({
        ...base(),
        instructionsByType: makeInstructions([
          ['tasks', { sources: ['gh/today'], instructions: [{ sourceId: 'gh/today', text: 'be brief' }] }],
        ]),
      });
      expect(a).not.toBe(b);
    });

    test('changes when enabled source config changes', () => {
      const params = {
        ...base(),
        instructionsByType: makeInstructions([['context', { sources: ['notes/main'], instructions: [] }]]),
      };

      getPluginSources.mockImplementation((pluginName) => pluginName === 'notes'
        ? [{ sourceName: 'main', config: { folder: 'inbox' } }]
        : []);
      const a = computeContextCacheKey(params);

      getPluginSources.mockImplementation((pluginName) => pluginName === 'notes'
        ? [{ sourceName: 'main', config: { folder: 'archive' } }]
        : []);
      const b = computeContextCacheKey(params);

      expect(a).not.toBe(b);
    });

    test('changes when a context file a source lists is rewritten', () => {
      const file = path.join(contextVault, 'reading.md');
      fs.writeFileSync(file, '52 of 70');
      fs.utimesSync(file, new Date('2026-11-15T12:00:00Z'), new Date('2026-11-15T12:00:00Z'));
      getPluginSources.mockReturnValue([
        { sourceName: 'default', config: { enabled: true, context_files: ['reading.md'] } }
      ]);
      const instructions = makeInstructions([
        ['utility', { sources: ['user-scripts/default'], instructions: [] }]
      ]);
      const before = computeContextCacheKey({ db, instructionsByType: instructions, dayKey: '2026-11-15' });

      fs.writeFileSync(file, '53 of 70');
      fs.utimesSync(file, new Date('2026-11-15T13:00:00Z'), new Date('2026-11-15T13:00:00Z'));
      const after = computeContextCacheKey({ db, instructionsByType: instructions, dayKey: '2026-11-15' });

      expect(after).not.toBe(before);
      expect(computeContextCacheKey({ db, instructionsByType: instructions, dayKey: '2026-11-15' })).toBe(after);
    });

    test('fingerprints the VAULT_PATH override, which the runners read', () => {
      const override = fs.mkdtempSync(path.join(os.tmpdir(), 'context-cache-override-'));
      const file = path.join(override, 'reading.md');
      fs.writeFileSync(file, '52 of 70');
      fs.utimesSync(file, new Date('2026-11-15T12:00:00Z'), new Date('2026-11-15T12:00:00Z'));
      getPluginSources.mockReturnValue([
        { sourceName: 'default', config: { enabled: true, context_files: ['reading.md'] } }
      ]);
      const instructions = makeInstructions([
        ['utility', { sources: ['user-scripts/default'], instructions: [] }]
      ]);
      const key = () => computeContextCacheKey({ db, instructionsByType: instructions, dayKey: '2026-11-15' });

      process.env.VAULT_PATH = override;
      try {
        const before = key();
        fs.writeFileSync(file, '53 of 70');
        fs.utimesSync(file, new Date('2026-11-15T13:00:00Z'), new Date('2026-11-15T13:00:00Z'));
        expect(key()).not.toBe(before);
      } finally {
        delete process.env.VAULT_PATH;
        fs.rmSync(override, { recursive: true, force: true });
      }
    });

    test('changes when sync_metadata changes (the core invalidation signal)', () => {
      const before = computeContextCacheKey(base());
      db.prepare(
        'INSERT INTO sync_metadata (source, last_synced_at, entries_count) VALUES (?, ?, ?)'
      ).run('gh/today', '2026-05-30 12:00:00', 3);
      const after = computeContextCacheKey(base());
      expect(before).not.toBe(after);

      // A later sync time alone does NOT change the key — only entries_count matters.
      // Background syncs that bring no new rows must not bust the cache.
      db.prepare('UPDATE sync_metadata SET last_synced_at = ? WHERE source = ?')
        .run('2026-05-30 13:00:00', 'gh/today');
      expect(computeContextCacheKey(base())).toBe(after);

      // But a change to entries_count does bust it.
      db.prepare('UPDATE sync_metadata SET entries_count = ? WHERE source = ?')
        .run(4, 'gh/today');
      expect(computeContextCacheKey(base())).not.toBe(after);
    });

    test('folds in the cache version', () => {
      expect(CONTEXT_CACHE_VERSION).toBeGreaterThanOrEqual(1);
    });
  });

  describe('getCachedContext / setCachedContext', () => {
    test('round-trips content', () => {
      expect(getCachedContext(db, 'k1')).toBeNull();
      setCachedContext(db, 'k1', 'hello');
      expect(getCachedContext(db, 'k1')).toBe('hello');
    });

    test('upserts content for an existing key', () => {
      setCachedContext(db, 'k1', 'first');
      setCachedContext(db, 'k1', 'second');
      expect(getCachedContext(db, 'k1')).toBe('second');
      expect(db.prepare('SELECT COUNT(*) AS n FROM context_cache').get().n).toBe(1);
    });

    test('prunes to a bounded number of rows', () => {
      for (let i = 0; i < 9; i++) {
        setCachedContext(db, `key-${i}`, `content-${i}`);
      }
      const n = db.prepare('SELECT COUNT(*) AS n FROM context_cache').get().n;
      expect(n).toBeLessThanOrEqual(5);
    });
  });

  describe('getDataContextCached', () => {
    const call = (opts = {}) =>
      getDataContextCached({ db, projectRoot: '/tmp', targetDate: null, ...opts });

    test('gathers on a miss, then serves from cache on the next call', async () => {
      const first = await call();
      expect(first.cached).toBe(false);
      expect(first.content).toContain('No plugins are currently enabled');
      expect(db.prepare('SELECT COUNT(*) AS n FROM context_cache').get().n).toBe(1);

      // Prove the second call serves the stored row rather than re-gathering:
      // overwrite the cached content and confirm it comes back verbatim.
      db.prepare('UPDATE context_cache SET content = ?').run('SENTINEL');
      const second = await call();
      expect(second.cached).toBe(true);
      expect(second.content).toBe('SENTINEL');
    });

    test('bypass forces a fresh gather even when a cache row exists', async () => {
      await call();
      db.prepare('UPDATE context_cache SET content = ?').run('SENTINEL');

      const fresh = await call({ bypass: true });
      expect(fresh.cached).toBe(false);
      expect(fresh.content).toContain('No plugins are currently enabled');
      // The fresh gather refreshes the stored row.
      expect(getCachedContext(db, db.prepare('SELECT cache_key FROM context_cache').get().cache_key))
        .toContain('No plugins are currently enabled');
    });

    test('invalidates after a simulated sync', async () => {
      await call();
      db.prepare('UPDATE context_cache SET content = ?').run('SENTINEL');

      // Simulate a sync: sync_metadata changes -> key changes -> miss.
      db.prepare(
        'INSERT INTO sync_metadata (source, last_synced_at, entries_count) VALUES (?, ?, ?)'
      ).run('gh/today', '2026-05-30 12:00:00', 1);

      const afterSync = await call();
      expect(afterSync.cached).toBe(false);
      expect(afterSync.content).not.toBe('SENTINEL');
    });

    test('honors the SKIP_CONTEXT test short-circuit without caching', async () => {
      process.env.SKIP_CONTEXT = 'true';
      const res = await call();
      expect(res.cached).toBe(false);
      expect(res.content).toContain('Context gathering skipped for testing');
      expect(db.prepare('SELECT COUNT(*) AS n FROM context_cache').get().n).toBe(0);
    });
  });
});

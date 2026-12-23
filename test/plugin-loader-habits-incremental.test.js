import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { syncPluginSource } from '../src/plugin-loader.js';
import { getSqlColumns } from '../src/plugin-schemas.js';

// A file-filtered sync of a habits plugin re-emits every row of each habit it
// processed. Rows of those habits it no longer emits must go, not linger
// until the next full sync; other habits' rows stay.

describe('insertEntries: incremental habits sync', () => {
  let pluginDir;

  beforeAll(() => {
    pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habits-stub-'));
    const readPath = path.join(pluginDir, 'read.js');
    fs.writeFileSync(readPath, `#!/usr/bin/env node
console.log(JSON.stringify({
  entries: [
    { id: 'review:2020-02-01', habit_id: 'review', title: 'Review', date: '2020-02-01', status: 'completed' }
  ],
  files_processed: ['routines/review.md']
}));
`);
    fs.chmodSync(readPath, 0o755);
  });

  afterAll(() => {
    fs.rmSync(pluginDir, { recursive: true, force: true });
  });

  test("replaces the processed habit's rows and keeps the others", async () => {
    const sourceId = 'habits-stub/default';
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE habits (${getSqlColumns('habits')})`);
    db.exec(`CREATE TABLE sync_metadata (source TEXT PRIMARY KEY, sync_locked_at TEXT, sync_locked_by TEXT, last_synced_at TEXT, last_sync_files TEXT, entries_count INTEGER, extra_data TEXT)`);
    const seed = db.prepare(`INSERT INTO habits (id, source, habit_id, title, date, status) VALUES (?, ?, ?, ?, ?, ?)`);
    seed.run(`${sourceId}:review:2020-01-01`, sourceId, 'review', 'Review', '2020-01-01', 'completed');
    seed.run(`${sourceId}:other:2020-01-01`, sourceId, 'other', 'Other', '2020-01-01', 'completed');

    const plugin = { name: 'habits-stub', type: 'habits', _path: pluginDir, commands: { read: 'read.js' } };
    const result = await syncPluginSource(plugin, 'default', {}, { db, vaultPath: 'vault' }, { _caller: 'test' });
    expect(result.success).toBe(true);

    const rows = db.prepare(`SELECT habit_id, date FROM habits WHERE source = ? ORDER BY habit_id, date`).all(sourceId);
    expect(rows).toEqual([
      { habit_id: 'other', date: '2020-01-01' },
      { habit_id: 'review', date: '2020-02-01' }
    ]);
  });
});

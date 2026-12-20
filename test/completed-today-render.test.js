// A folded tasks callout on a real server: its count, its query, and the
// TRMNL embed, which can't open a fold.
import { jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, PASSWORD } from './helpers/a11y-harness.js';

jest.setTimeout(120_000);

const AUTH = { headers: { Authorization: 'Bearer ' + PASSWORD } };

const PAGE = `# Folds

> [!note]- Quoted query
>
> \`\`\`tasks
> filter by function task.text.includes("Folded task") && true
> \`\`\`

<!-- COMPLETED_TODAY: Auto-updated with specific date after day completes -->
## ✅ Completed Today

- ✅ Completed Tasks

  \`\`\`tasks
  filter by function task.text.includes("Folded task")
  \`\`\`
<!-- /COMPLETED_TODAY -->
`;

let server;

beforeAll(async () => {
  server = await startServer();
  fs.writeFileSync(path.join(server.vaultDir, 'notes', 'folds.md'), PAGE);
  const db = new Database(path.join(server.workDir, '.data', 'today.db'));
  const insert = db.prepare('INSERT INTO tasks (id, source, title, status, metadata) VALUES (?, ?, ?, ?, ?)');
  for (const n of [1, 2, 3]) {
    insert.run(`markdown-tasks/local:vault/notes/elsewhere.md:${n}`, 'markdown-tasks/local', `Folded task ${n}`, 'open',
      JSON.stringify({ file_path: 'vault/notes/elsewhere.md', line_number: n }));
  }
  db.close();
});

afterAll(async () => {
  await server?.stop();
});

const get = async url => (await fetch(server.baseUrl + url, AUTH)).text();

test('a folded callout counts the tasks its quoted query finds', async () => {
  const html = await get('/notes/folds.md?embed');
  expect(html).toMatch(/<summary data-task-count="3">Quoted query<\/summary>/);
});

test('the embed keeps Completed Today unfolded', async () => {
  const html = await get('/notes/folds.md?embed');
  expect(html).toMatch(/<h2[^>]*>(<i[^>]*><\/i>)? *Completed Today/);
  expect(html).not.toMatch(/<summary[^>]*>[^<]*<i[^>]*><\/i> Completed Today/);
});

test('the page folds Completed Today and loads its list into a counted block', async () => {
  const html = await get('/notes/folds.md');
  const fold = html.match(/<details class="task-section callout-done">\s*<summary data-task-count="">[\s\S]*?Completed Today<\/summary>[\s\S]*?<\/details>/);
  expect(fold).not.toBeNull();
  expect(html).not.toMatch(/<h2[^>]*>(<i[^>]*><\/i>)? *Completed Today/);
  const src = fold[0].match(/data-deferred-src="([^"]+)" data-counts-tasks/)[1].replace(/&amp;/g, '&');
  expect((await get(src)).match(/<li\b/g)).toHaveLength(3);
});

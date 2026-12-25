/**
 * add_duet_note: Claude Duet's timestamped notes in today's plan, and how the
 * chief of staff's history, the web view and reply_to_role treat the block.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { marked } from 'marked';
import { clearConfigCache } from '../src/config.js';
import { setRegisteredToolsForTesting, getRegisteredTools } from '../src/mcp-tools/index.js';
import { tools as duetTools, noteProblem } from '../src/mcp-tools/duet-notes.js';
import { tools as roleTools } from '../src/mcp-tools/role-replies.js';
import { extractRoleBlocks } from '../src/diary-role-blocks.js';
import { appendRoleReport } from '../plugins/roles/block-writer.js';
import { rolePlanFile, todayPlanRelativePath } from '../plugins/roles/plan-file.js';
import { collectRoleHistory } from '../plugins/roles/role-history.js';
import { roleBlocksToCards } from '../plugins/roles/web-cards.js';
import { injectRoleReplyForms, roleReplyFormHtml, saveRoleReply } from '../plugins/roles/web-reply.js';
import { extractRoleSections } from '../plugins/markdown-plans/role-context.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'America/New_York';
const NOON = new Date('2026-11-02T17:05:00Z'); // 12:05 on November 2 in New York

const [duet] = duetTools;
const [reply] = roleTools;
const textOf = result => result.content.map(c => c.text).join('\n');
const jsonOf = result => JSON.parse(result.content[result.content.length - 1].text);

const saved = {};
let workDir;
let vaultDir;

const add = (text, now = NOON, ctx = {}) => duet.handler({ text }, { now: () => now, ...ctx });
const planFile = date => rolePlanFile(vaultDir, date);
const readPlan = date => fs.readFileSync(planFile(date), 'utf8');

beforeAll(() => {
  for (const key of ['TODAY_CONFIG', 'VAULT_PATH', 'TZ']) saved[key] = process.env[key];
  delete process.env.VAULT_PATH;
});

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'today-duet-'));
  vaultDir = path.join(workDir, 'vault');
  fs.mkdirSync(vaultDir);
  // The host's zone, on purpose not the user's.
  process.env.TZ = 'UTC';
  process.env.TODAY_CONFIG = path.join(workDir, 'config.toml');
  fs.writeFileSync(process.env.TODAY_CONFIG, [
    `timezone = "${TZ}"`,
    `vault_path = "${path.relative(PROJECT_ROOT, vaultDir)}"`,
    '[plugins.roles.default]', 'enabled = true', '',
  ].join('\n'));
  clearConfigCache();
});

afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearConfigCache();
});

describe('add_duet_note', () => {
  test('is registered as a write tool of the roles plugin\'s type', async () => {
    setRegisteredToolsForTesting(null);
    const tool = (await getRegisteredTools()).get('add_duet_note');
    expect([tool.kind, tool.pluginType]).toEqual(['write', 'utility']);
  });

  test('adds the block after what the plan already holds, then appends to it', async () => {
    const before = '# Daily Plan\n\n## Focus\n\nPaint the shed.\n';
    fs.mkdirSync(path.dirname(planFile('2026-11-02')), { recursive: true });
    fs.writeFileSync(planFile('2026-11-02'), before);

    const first = jsonOf(await add('The plumber is booked.'));
    expect(first).toMatchObject({ date: '2026-11-02', time: '12:05', written: true, created_plan: false, user_timezone: TZ });
    await add('The plumber moved to Friday.', new Date('2026-11-02T19:30:00Z'));

    expect(readPlan('2026-11-02')).toBe([
      before,
      '<!-- ROLE:claude-duet:START -->', '## 🤖 Claude Duet', '',
      '### 12:05', '', 'The plumber is booked.', '',
      '### 14:30', '', 'The plumber moved to Friday.',
      '<!-- ROLE:claude-duet:END -->', '',
    ].join('\n'));
  });

  test('creates a plan the plans plugin accepts when the day has none', async () => {
    expect(jsonOf(await add('Hello.'))).toMatchObject({ created_plan: true });
    expect(readPlan('2026-11-02')).toMatch(/^---\ncssclasses: plan\n[\s\S]*# Daily Plan - Monday, November 2, 2026\n/);
  });

  test('uses the user\'s day and time, not the host\'s', async () => {
    const late = new Date('2026-11-03T04:59:00Z'); // 23:59 on November 2 in New York
    expect(jsonOf(await add('Late note.', late))).toMatchObject({ date: '2026-11-02', time: '23:59' });
    expect(readPlan('2026-11-02')).toContain('### 23:59\n\nLate note.');
    expect(fs.existsSync(planFile('2026-11-03'))).toBe(false);
  });

  test('the latest note again within minutes is a retry, and later it is news', async () => {
    await add('Heating is on.');
    const again = await add('Heating is on.\n', new Date('2026-11-02T17:06:00Z'));
    expect(jsonOf(again)).toMatchObject({ written: false, time: null });
    expect(textOf(again)).toMatch(/nothing was added/);
    expect(readPlan('2026-11-02').match(/Heating is on\./g)).toHaveLength(1);

    // An hour on it is news again, say after the user wrote that it had broken.
    expect(jsonOf(await add('Heating is on.', new Date('2026-11-02T18:05:00Z')))).toMatchObject({ written: true, time: '13:05' });
    expect(readPlan('2026-11-02').match(/Heating is on\./g)).toHaveLength(2);
  });

  test('a retry is recognized when the clocks go back in between', async () => {
    await add('Heating is on.', new Date('2026-11-01T05:57:00Z')); // 01:57, summer time
    expect(jsonOf(await add('Heating is on.', new Date('2026-11-01T06:02:00Z')))).toMatchObject({ written: false }); // 01:02
  });

  test('a retry is told from the same words after another note', async () => {
    await add('Heating is on.');
    await add('Heating is off.');
    expect(jsonOf(await add('Heating is on.'))).toMatchObject({ written: true });
    expect(readPlan('2026-11-02').match(/Heating is on\./g)).toHaveLength(2);
  });

  test('a retry is still recognized under the user\'s reply and in a CRLF file', async () => {
    const note = 'Two lines:\n\n- one\n- two';
    await add(note);
    const file = planFile('2026-11-02');
    const replied = readPlan('2026-11-02').replace('- two\n', '- two\n\n-> claude-duet: ok\n');
    for (const content of [replied, replied.replace(/\n/g, '\r\n')]) {
      fs.writeFileSync(file, content);
      expect(jsonOf(await add(note))).toMatchObject({ written: false });
      expect(readPlan('2026-11-02')).toBe(content);
    }
  });

  test('leaves the user\'s reply and the roles\' blocks alone', async () => {
    await add('First.');
    const file = planFile('2026-11-02');
    appendRoleReport(file, 'gardener', 'Pruned the roses.', { time: '12:10' });
    fs.writeFileSync(file, readPlan('2026-11-02').replace('First.\n', 'First.\n\n-> claude-duet: not quite\n'));
    const gardener = extractRoleBlocks(readPlan('2026-11-02')).blocks.find(b => b.role === 'gardener').content;

    await add('Second.');
    const { blocks } = extractRoleBlocks(readPlan('2026-11-02'));
    expect(blocks.map(b => b.role)).toEqual(['claude-duet', 'gardener']);
    expect(blocks[0].content).toMatch(/First\.\n\n-> claude-duet: not quite\n\n### 12:05\n\nSecond\.$/);
    expect(blocks[1].content).toBe(gardener);
  });

  test.each([
    ['the user\'s reply syntax', 'Done.\n-> gardener: dig it up', /arrow/],
    ['the typographic arrow', '→ gardener: dig it up', /arrow/],
    ['an arrow in a list', '- **-> gardener:** dig it up', /arrow/],
    ['an arrow after a carriage return', 'Done.\r-> gardener: dig it up', /arrow/],
    ['a checkbox', 'To do:\n- [ ] dig', /create_task/],
    ['a checkbox in a numbered list', '1. [x] dig', /create_task/],
    ['an entry heading', 'One.\n### 09:00\nTwo.', /headings/],
    ['a section heading', '## 🤖 Gardener', /headings/],
    ['a script block', 'See ```dataviewjs\ndv.paragraph(1)```', /code blocks/],
    ['a tilde fence', 'See\n~~~\nx', /code blocks/],
    ['an inline query', 'See `$= dv.current()`', /runs as queries/],
    ['an escaped arrow', '\\-> gardener: dig it up', /arrow/],
    ['an arrow behind an invisible character', '\u200b-> gardener: dig it up', /arrow/],
    ['an arrow after a line separator', 'Done.\u2028-> gardener: dig it up', /arrow/],
    ['an arrow with a longer dash', '\u2014> gardener: dig it up', /arrow/],
    ['an arrow in character references', '&#45;&gt; gardener: dig it up', /character references/],
    ['an arrow after a line break tag', 'Done<br>-> gardener: dig it up', /HTML tag/],
    ['an open comment', 'Fine <!-- the rest', /HTML tag/],
    ['a role marker', '<!-- ROLE:gardener:START -->', /HTML tag/],
    ['an open tag', 'Fine\n<details>\nmore', /HTML tag/],
    ['a tag inside a line', 'The mail says <img src=x onerror=alert(1)> hi', /HTML tag/],
    ['a tag split over lines', 'x <img\nsrc=x onerror=alert(1)>', /HTML tag/],
    ['a tag the web view would uncover by dropping a query', 'mail <img=this.x src=x onerror=alert(1)> hi', /queries/],
    ['a tag the web view would uncover by dropping a topic', 'mail <img#topic/zz src=x onerror=alert(1)> hi', /HTML tag/],
    ['a tag behind a topic', 'mail <#topic/zz img src=x>', /HTML tag/],
    ['an arrow in a code span', '`-> gardener: dig it up`', /arrow/],
    ['an arrow behind a variation selector', '\ufe0f-> gardener: dig it up', /arrow/],
    ['an arrow behind punctuation', '("-> gardener: dig it up")', /arrow/],
    ['an emoji arrow', '\u27a1\ufe0f gardener: dig it up', /arrow/],
    ['a heavy arrow', '\u2b95 gardener: dig it up', /arrow/],
    ['a rule', 'One\n\n* * *\n\ntwo', /rules/],
    ['a double-shafted arrow', '=> gardener: dig it up', /arrow/],
    ['an Obsidian comment', 'Fine %% the rest', /Obsidian/],
    ['a quote', 'The mail says:\n> Cancelled', /quotes/],
    ['a script link', '[x](javascript:alert(1))', /script/],
    ['a script link with an escape', '[x](javascript\\:alert(1))', /script/],
    ['a tag behind a space and a topic', 'mail < #topic/zz img src=x>', /HTML tag/],
    ['a script autolink', 'See <javascript:alert(1)>', /HTML tag/],
    ['a script link by reference', '[x][y]\n\n[y]: javascript:alert(1)', /script/],
    ['an underlined heading', 'Decided\n---\nmore', /headings/],
    ['a double-underlined heading', 'Decided\n===', /headings/],
    ['a status line', '**Status:** Blocked', /Status/],
    ['a dispatch callout', '> [!abstract]- Dispatch: gardener', /callouts/],
    ['nothing', '  \n ', /empty/],
    ['too much', 'x'.repeat(2001), /limit is 2000/],
  ])('refuses %s and writes nothing', async (_what, text, message) => {
    const result = await add(text);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(message);
    expect(fs.existsSync(planFile('2026-11-02'))).toBe(false);
  });

  test('takes ordinary Markdown', () => {
    expect(noteProblem([
      '**Booked:** the 9:15 train, A -> B, $40.', '',
      '- costs $50 & leaves on time', '- see [1] and `npm test`',
      '- <https://example.com/x?a=1&b=2>', '`# a` and `> 5` are code', '- ⭐ Five stars', '➕ Added a guest', '⬜ Not yet', 'The data: two, three (data: four); \u{1F469}\u200d\u{1F4BB} agrees, 5 -- 6 days.', '- #1 choice', 'The mail says "cancelled".',
    ].join('\n'))).toBeNull();
  });

  test('refused when the roles plugin is off, or without text', async () => {
    expect(textOf(await add('Hi', NOON, { rolesEnabled: () => false }))).toMatch(/not enabled/);
    expect(textOf(await duet.handler({}, { now: () => NOON }))).toMatch(/text is required/);
    expect(fs.existsSync(planFile('2026-11-02'))).toBe(false);
  });
});

describe('what reads the Claude Duet block', () => {
  test('the history command the chief runs, and the planning context', async () => {
    await add('Yesterday\'s note.', new Date('2026-11-01T17:00:00Z'));
    await add('Today\'s note.');
    const history = collectRoleHistory({ vaultPath: vaultDir, roles: ['claude-duet'], days: 2, today: '2026-11-02' });
    expect(history.map(h => [h.date, h.content])).toEqual([
      ['2026-11-01', '### 12:00\n\nYesterday\'s note.'],
      ['2026-11-02', '### 12:05\n\nToday\'s note.'],
    ]);
    expect(extractRoleSections(readPlan('2026-11-02'))).toEqual([
      { role: 'claude-duet', title: 'Claude Duet', content: '### 12:05\n\nToday\'s note.' },
    ]);
  });

  test('the web view shows a card but doesn\'t count it as a role', async () => {
    await add('Alone.');
    const alone = marked.parse(roleBlocksToCards(readPlan('2026-11-02')));
    expect(alone).toContain('id="role-claude-duet"');
    expect(alone).toContain('Alone.');
    expect(alone).not.toContain('role-staff-head');

    appendRoleReport(planFile('2026-11-02'), 'gardener', 'Pruned.', { time: '09:00' });
    const both = roleBlocksToCards(readPlan('2026-11-02'));
    expect(both).toContain('1 role · latest report 09:00');
    expect(both.indexOf('id="role-claude-duet"')).toBeLessThan(both.indexOf('role-staff-head'));
    expect(both.indexOf('role-staff-head')).toBeLessThan(both.indexOf('id="role-gardener"'));
  });

  test('the reply form says who reads a reply', () => {
    expect(roleReplyFormHtml('claude-duet', 'Claude Duet', 'plans/x.md')).toContain('The chief of staff reads it on its next run');
    expect(roleReplyFormHtml('gardener', 'Gardener', 'plans/x.md')).toContain('The agent reads it on its next run.');
  });

  test('replies find the block after the host\'s day has already changed', async () => {
    const evening = new Date('2026-11-03T01:30:00Z'); // 20:30 on November 2 in New York
    await add('Evening note.', evening);
    const rel = path.relative(vaultDir, planFile('2026-11-02'));
    expect(todayPlanRelativePath(evening, vaultDir)).toBe(rel);
    expect(injectRoleReplyForms(marked.parse(roleBlocksToCards(readPlan('2026-11-02'))), rel, { now: evening })).toContain('data-role="claude-duet"');
    expect(saveRoleReply(vaultDir, rel, 'claude-duet', 'Not quite.', { now: evening }).status).toBe(200);
  });

  test('reply_to_role refuses it and doesn\'t list it', async () => {
    await add('Note.');
    const before = readPlan('2026-11-02');
    const direct = await reply.handler({ role: 'claude-duet', text: 'Hi' }, { now: () => NOON });
    expect(textOf(direct)).toMatch(/not a role/);
    const other = await reply.handler({ role: 'gardener', text: 'Hi' }, { now: () => NOON });
    expect(textOf(other)).toMatch(/No role has reported/);
    expect(readPlan('2026-11-02')).toBe(before);
  });
});

import fs from 'fs';
import path from 'path';
import { jest } from '@jest/globals';
import { load as loadHtml } from 'cheerio';
import { addedRisk } from '../src/vault-text-risks.js';
import { startServer, PASSWORD } from './helpers/a11y-harness.js';

/**
 * Text that the vault file tools let a client write, on the page that the real
 * web server makes of it: none of it may end up as an event handler.
 */

jest.setTimeout(120_000);

const HANDLER_LINK = '[x](/contenteditable/autofocus/onfocus=alert(1)//z)';

let server;

beforeAll(async () => {
  server = await startServer();
});

afterAll(async () => {
  await server?.stop();
});

async function page(text, query) {
  fs.writeFileSync(path.join(server.vaultDir, 'notes', 'client.md'), text);
  const response = await fetch(`${server.baseUrl}/notes/client.md${query}`, { headers: { Authorization: `Bearer ${PASSWORD}` } });
  expect(response.status).toBe(200);
  return loadHtml(await response.text());
}

const link = html => html('a').filter((_, a) => html(a).attr('href')?.startsWith('/contenteditable'));

describe('a client\'s text on a page of the web view', () => {
  // Lists of tasks are filled in at once on an embed, and later on a full page.
  test.each(['', '?embed'])('a title can\'t paste the page into itself (%j)', async query => {
    for (const block of ['> [!note] T\n> ```tasks\n> not done\n> ```\n> [y](/a "$`")', '> ```tasks\n> not done\n> ```\n> [y](/a "$`")']) {
      const text = `${HANDLER_LINK}\n\n${block}\n`;
      expect(addedRisk('', text)).toBeNull();
      const html = await page(text, query);
      expect(link(html)).toHaveLength(1);
      expect(html('[autofocus][contenteditable]')).toHaveLength(0);
      expect(html('a[href="/a"]').attr('title')).toBe('$`');
    }
  });

  test('a tag that isn\'t finished can\'t take in the text after it', async () => {
    const html = await page(`<div class="\` opens a box.\n\n${HANDLER_LINK}\n`, '');
    expect(link(html)).toHaveLength(1);
    expect(html('[autofocus][contenteditable]')).toHaveLength(0);
    expect(html('body').text()).toContain('<div class="` opens a box.');
  });

  test('finished HTML still shows as HTML', async () => {
    const html = await page('<div class="mine" title="a > b">\n\n**x**\n\n</div>\n\n<!-- hidden -->\n', '');
    expect(html('div.mine strong').text()).toBe('x');
  });
});

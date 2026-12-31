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

const F = '```';
// Every place where a page puts text of a file into HTML, with `q` in it.
const SHAPES = [
  q => `# T ${q}`,
  q => `# T\n\n## H ${q}\n\n${F}table-of-contents\n${F}`,
  q => `[[a${q}]] [[a|b${q}]] ![[a${q}]] ![[a.png|${q}]]`,
  q => `![a${q}](b.png "${q}") [x](obsidian://${q.replace(/ /g, '%20')})`,
  q => `[a][r] [b][s]\n\n[r]: /x${q}\n[s]: /x '${q}'`,
  q => `${F}js${q}\nx\n${F}\n\n~~~js${q}\nx\n~~~\n\n${F}mermaid\n${q}\n${F}`,
  q => `- [ ] a${q} #topic/x${q}\n- [ ] a [k:: ${q}]\n- [ ] do [[p${q}]]\n- [ ] x <!-- a ${q} -->`,
  q => `> [!note] ${q}\n> a\n\n> [!${q}] b\n\n**NOTE:** ${q}`,
  q => `---\ntitle: 'a${q.replace(/'/g, "''")}'\n---\nx`,
  q => `https://x.example/${q} www.x.example/${q} x ==a${q}== [^1]\n\n[^1]: ${q}`,
  q => `${F}tasks\n${q}\n${F}`,
  q => `${F}dataview\nTABLE ${q}\nFROM "a${q}"\n${F}\n\n${F}dataview\nLIST "${q}"\n${F}`,
  q => `| a${q} |\n|:--|\n| b${q} |`,
  () => `# ${HANDLER_LINK} $\`\n\n## ${HANDLER_LINK} $\`\n\n${F}table-of-contents\n${F}`,
];
const QUOTES = [
  '" onfocus="alert(1)" x="', '" onfocus=alert(1) ', "' onfocus='alert(1)' x='",
  '&quot; onfocus=&quot;alert(1)&quot; ', '\\" onfocus=\\"alert(1)\\" ',
];

describe('a file that isn\'t Markdown', () => {
  const get = name => fetch(`${server.baseUrl}/notes/${name}`, { headers: { Authorization: `Bearer ${PASSWORD}` } });

  test('opens without its scripts', async () => {
    fs.writeFileSync(path.join(server.vaultDir, 'notes', 'client.html'), '<script>alert(1)</script>');
    const response = await get('client.html');
    expect(response.headers.get('content-security-policy')).toMatch(/^sandbox (?!.*allow-scripts)/);
    expect(await response.text()).toBe('<script>alert(1)</script>');
  });

  test('is quoted as text where TOML can\'t be read', async () => {
    fs.writeFileSync(path.join(server.vaultDir, 'notes', 'client.toml'), 'a = <img src=x onerror=alert(1)>\n');
    const html = await (await get('client.toml')).text();
    expect(html).toContain('TOML Syntax Issue');
    expect(loadHtml(html)('img[onerror]')).toHaveLength(0);
  });
});

describe('a client\'s text on a page of the web view', () => {
  test('a quote can\'t end the attribute it is in, wherever it stands', async () => {
    const texts = [...new Set(SHAPES.flatMap(shape => QUOTES.map(q => `${shape(q)}\n`)))];
    for (const text of texts) {
      expect([text, addedRisk('', text)]).toEqual([text, null]);
      for (const query of ['', '?embed']) {
        const html = await page(text, query);
        const handlers = html('*').filter((_, element) => 'onfocus' in (element.attribs || {}));
        expect([text, query, html.html(handlers)]).toEqual([text, query, '']);
      }
    }
  });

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

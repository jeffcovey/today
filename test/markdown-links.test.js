import { load as loadHtml } from 'cheerio';
import { renderMarkdownLinks, showUnfinishedTag } from '../src/markdown-links.js';

const link = markdown => loadHtml(renderMarkdownLinks(markdown))('a');

describe('links in a task\'s text', () => {
  test('ordinary links, app links and several in one task', () => {
    expect(renderMarkdownLinks('See [a](https://e.example/?x=1&y=2) and [b](app://open?id=3).')).toBe(
      'See <a href="https://e.example/?x=1&y=2" target="_blank" rel="noopener noreferrer">a</a> and ' +
      '<a href="app://open?id=3" target="_blank" rel="noopener noreferrer">b</a>.');
  });

  test('a title goes into its own attribute', () => {
    expect(link('[the guide](https://e.example/x "The guide")').attr()).toMatchObject({ href: 'https://e.example/x', title: 'The guide' });
    expect(Object.keys(link('[x](/a \'y" onclick="z\')').attr()).sort()).toEqual(['href', 'rel', 'target', 'title']);
    expect(renderMarkdownLinks('[x](javascript:x "y")')).toBe('x');
  });

  test('a quote stays inside the address', () => {
    expect(Object.keys(link('[x](/a"onclick="alert`1`)').attr()).sort()).toEqual(['href', 'rel', 'target']);
  });

  test('a tag that isn\'t finished can\'t take in the link after it', () => {
    const page = loadHtml(renderMarkdownLinks('Use `<div class="` and [x](/contenteditable/autofocus/onfocus=alert`1`//z)'));
    expect(page('div')).toHaveLength(0);
    expect(Object.keys(page('a').attr()).sort()).toEqual(['href', 'rel', 'target']);
    expect(page.text()).toBe('Use `<div class="` and x');
  });

  test.each([
    ['<div class="a', true], ['<p>x</p> <b title=\'a>b', true], ['<a b"c=">', true], ['</div', true],
    ['<div class="a > b">', false], ['<b>x</b>', false], ['a < b', false], ['no tags', false],
  ])('%j is shown as text: %j', (html, asText) => {
    expect(showUnfinishedTag(html)).toBe(asText ? html.replace(/</g, '&lt;') : html);
  });

  test.each([
    'javascript:alert`1`', 'JavaScript:alert`1`', ' javascript:x', '\u0001javascript:x', 'java\tscript:x',
    '&#106;avascript:x', '&#x6a;avascript:x', '&#106avascript:x', 'javascript&colon;x', 'java&Tab;script:x',
    'vbscript:x', 'data:text/html,x',
  ])('%j is left as text', address => {
    expect(renderMarkdownLinks(`[x](${address})`)).toBe('x');
  });
});

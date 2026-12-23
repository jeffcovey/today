import { readFileSync } from 'fs';
import * as cheerio from 'cheerio';
import * as domutils from 'domutils';
import { simpleParser } from 'mailparser';

const readVersion = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')).version;

// vendor/domutils stands in for domutils 3, which cheerio 1.2.0 and the
// htmlparser2 that mailparser uses ask for.
describe('vendor/domutils', () => {
  test('keeps the node checks domutils 4 dropped', () => {
    for (const name of ['hasChildren', 'isCDATA', 'isComment', 'isDocument', 'isTag', 'isText']) {
      expect(typeof domutils[name]).toBe('function');
    }
  });

  // npm audit judges the wrapper by its own version, so a stale one would keep
  // failing the audit after domutils itself is updated.
  test('has the version of the domutils it wraps', () => {
    expect(readVersion('../vendor/domutils/package.json'))
      .toBe(readVersion('../node_modules/domutils-upstream/package.json'));
  });

  test('cheerio selects, traverses and edits through it', () => {
    const $ = cheerio.load('<div class="a"><p>One <b>two</b></p><script>x</script><a href="/x">l</a></div>');
    expect($('p:first b').text()).toBe('two');
    expect($('b').closest('div').attr('class')).toBe('a');
    expect($('a[href^="/"]').prevAll('p')).toHaveLength(1);
    $('script').remove();
    expect($('div').text()).toBe('One twol');
  });

  test('mailparser still turns an HTML-only message into text with domutils 4 installed', async () => {
    const mail = await simpleParser([
      'Subject: Example',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Hello <b>there</b> &amp; welcome</p><ul><li>First</li><li>Second</li></ul>',
    ].join('\r\n'));
    expect(mail.text).toBe('Hello there & welcome\n\n * First\n * Second');
  });
});

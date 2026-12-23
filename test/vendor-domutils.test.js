import * as cheerio from 'cheerio';
import * as domutils from 'domutils';

// vendor/domutils stands in for domutils 3, which cheerio 1.2.0 asks for.
describe('vendor/domutils', () => {
  test('keeps the node checks domutils 4 dropped', () => {
    for (const name of ['hasChildren', 'isCDATA', 'isComment', 'isDocument', 'isTag', 'isText']) {
      expect(typeof domutils[name]).toBe('function');
    }
  });

  test('cheerio selects, traverses and edits through it', () => {
    const $ = cheerio.load('<div class="a"><p>One <b>two</b></p><script>x</script><a href="/x">l</a></div>');
    expect($('p:first b').text()).toBe('two');
    expect($('b').closest('div').attr('class')).toBe('a');
    expect($('a[href^="/"]').prevAll('p')).toHaveLength(1);
    $('script').remove();
    expect($('div').text()).toBe('One twol');
  });
});

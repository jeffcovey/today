import { extractRoleSections, removeRoleBlocks, sectionLabel } from '../plugins/markdown-plans/role-context.js';

describe('daily plan role context', () => {
  test('keeps internal Markdown headings and replies attached to the marked role block', () => {
    const body = [
      '## 🤖 CPA',
      'ordinary section content',
      '<!-- ROLE:cpa:START -->',
      '## 🤖 CPA',
      '',
      '### 08:00',
      '',
      '-> cpa:',
      '## Decision',
      'Drop this.',
      '<!-- ROLE:cpa:END -->',
      ''
    ].join('\n');

    const [section] = extractRoleSections(body);
    expect(section.title).toBe('CPA');
    expect(section.content).toContain('## Decision\nDrop this.');
    expect(removeRoleBlocks(body)).toContain('## 🤖 CPA\nordinary section content');
    expect(removeRoleBlocks(body)).not.toContain('Drop this.');
  });

  test('accepts CRLF role markers', () => {
    const body = '<!-- ROLE:secretary:START -->\r\n## 🤖 Secretary\r\n\r\n### 08:00\r\nReport.\r\n<!-- ROLE:secretary:END -->';
    expect(extractRoleSections(body)).toEqual([{ role: 'secretary', title: 'Secretary', content: '### 08:00\r\nReport.' }]);
  });

  test('doesn\'t present Claude Duet\'s notes as a staff report', () => {
    expect(sectionLabel({ role: 'cpa', title: 'CPA' })).toBe('Staff — CPA');
    expect(sectionLabel({ role: 'claude-duet', title: 'Claude Duet' })).toMatch(/^Claude Duet — notes by .* not the user's own words \(except a reply, from a "->" line to the next time heading\)$/);
  });
});

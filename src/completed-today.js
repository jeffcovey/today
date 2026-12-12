/**
 * A daily plan's "Completed Today" section (between the COMPLETED_TODAY
 * markers) is a heading, a bullet and a done-tasks query, and on a busy day
 * the list fills the page. For display only, rewrite it as a folded callout,
 * so the page shows one line with the number of tasks hidden (the count is
 * added where callouts are rendered). The vault file is not changed.
 */

const SECTION = /<!-- COMPLETED_TODAY\b[^>]*-->\n## (.+)\n([\s\S]*?)<!-- \/COMPLETED_TODAY -->/g;
const TASKS_BLOCK = /^([ \t]*)```tasks[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm;

export function collapseCompletedToday(markdown) {
  return markdown.replace(SECTION, (section, heading, body) => {
    const blocks = [...body.matchAll(TASKS_BLOCK)];
    // Anything else (a hand-edited section) is left as written
    if (blocks.length !== 1) return section;
    const [, indent, query] = blocks[0];
    const queryLines = query.split('\n').map(line =>
      line.startsWith(indent) ? line.slice(indent.length) : line.trimStart()
    );
    return [
      `> [!done]- ${heading.trim()}`,
      '>',
      '> ```tasks',
      ...queryLines.map(line => `> ${line}`.trimEnd()),
      '> ```',
      ''
    ].join('\n');
  });
}

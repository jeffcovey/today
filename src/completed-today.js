/**
 * A daily plan's "Completed Today" section (between the COMPLETED_TODAY
 * markers) is a heading, a bullet and a done-tasks query, and on a busy day
 * the list fills the page. For display only, rewrite it as a folded callout,
 * so the page shows one line with the number of tasks hidden (see
 * taskCountAttr). The vault file is not changed.
 */

const SECTION = /<!-- COMPLETED_TODAY\b[^>]*-->\n## (.+)\n([\s\S]*?)<!-- \/COMPLETED_TODAY -->/g;
const TASKS_BLOCK = /^([ \t]*)```tasks[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm;
// All the template puts beside the query
const TEMPLATE_BULLET = /^- ✅ Completed Tasks$/;

export function collapseCompletedToday(markdown) {
  const fenced = fencedRanges(markdown);
  return markdown.replace(SECTION, (section, heading, body, offset) => {
    // A page quoting the markers in a code block shows them as written
    if (fenced.some(([start, end]) => offset >= start && offset < end)) return section;
    const blocks = [...body.matchAll(TASKS_BLOCK)];
    if (blocks.length !== 1) return section;
    // Anything hand-written beside the query would be hidden, so a section
    // that holds more than the template's bullet is left as written
    const rest = body.replace(blocks[0][0], '').split('\n').map(line => line.trim());
    if (!rest.every(line => line === '' || TEMPLATE_BULLET.test(line))) return section;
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

// [start, end) offsets of fenced code blocks; a fence closes on the same
// character repeated at least as many times, as in CommonMark
function fencedRanges(markdown) {
  const ranges = [];
  let open = null;
  let offset = 0;
  for (const line of markdown.split('\n')) {
    const fence = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (fence) {
      const marker = fence[1];
      if (!open) {
        open = { char: marker[0], length: marker.length, start: offset };
      } else if (marker[0] === open.char && marker.length >= open.length && line.trim() === marker) {
        ranges.push([open.start, offset + line.length]);
        open = null;
      }
    }
    offset += line.length + 1;
  }
  if (open) ranges.push([open.start, markdown.length]);
  return ranges;
}

/**
 * The summary attribute a folded tasks callout uses to show how many tasks
 * it hides. CSS draws the count from it, so the summary's text (which keys
 * its open/closed state across refreshes) doesn't change with the count. A
 * deferred list starts empty and gets its count when it loads
 * (updateTaskCount in common.js).
 */
export function taskCountAttr({ collapsed, deferred, resultHtml = '' }) {
  if (!collapsed) return '';
  const count = deferred ? '' : String((resultHtml.match(/<li\b/g) || []).length);
  return ` data-task-count="${count}"`;
}

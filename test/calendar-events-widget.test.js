/**
 * The upcoming-events widget draws a line under every row so each event reads
 * as one unit. It runs in two places: Obsidian, with a real DOM, and the web
 * view, whose server-side stand-in DOM has no `.children`. So these run the
 * skeleton script against a minimal stand-in of that kind and check the styles
 * land on the cells.
 */

import fs from 'fs';

const widgetSource = fs.readFileSync(
  new URL('../skeleton/scripts/calendar-events-widget.js', import.meta.url),
  'utf8'
);

// Like the web view's pseudo-elements: createEl, a plain style object, and
// children kept privately, not on `.children`.
function makeEl(tag, text = '') {
  const el = {
    tag,
    text,
    style: {},
    _children: [],
    createEl(childTag, opts = {}) {
      const child = makeEl(childTag, opts.text || '');
      this._children.push(child);
      return child;
    },
  };
  return el;
}

function findAll(node, tag, out = []) {
  if (node.tag === tag) out.push(node);
  for (const child of node._children) findAll(child, tag, out);
  return out;
}

async function renderWidget(entries) {
  const root = makeEl('div');
  const dv = {
    el: () => root,
    io: { load: async () => JSON.stringify({ timezone: 'UTC', entries }) },
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('dv', widgetSource)(dv);
  return root;
}

describe('calendar events widget', () => {
  const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const entries = [
    { title: 'Sample all-day', start: today, isAllDay: true, calendar: 'Home' },
    { title: 'Sample meeting', start: inAnHour, location: 'Room 1', calendar: 'Work' },
  ];

  test('draws a line under every event cell', async () => {
    const root = await renderWidget(entries);
    const cells = findAll(root, 'td');
    expect(cells).toHaveLength(6);
    for (const cell of cells) {
      expect(cell.style.borderBottom).toMatch(/^1px solid /);
      expect(cell.style.verticalAlign).toBe('top');
    }
  });

  test('sets the header apart with a heavier line', async () => {
    const root = await renderWidget(entries);
    const headers = findAll(root, 'th');
    expect(headers.map((th) => th.text)).toEqual(['Date/Time', 'Event', 'Calendar']);
    for (const th of headers) expect(th.style.borderBottom).toMatch(/^2px solid /);
  });

  test('collapses borders so the lines are continuous', async () => {
    const root = await renderWidget(entries);
    expect(findAll(root, 'table')[0].style.borderCollapse).toBe('collapse');
  });
});

import { collapseCompletedToday, taskCountAttr } from '../src/completed-today.js';

const section = query => `## 💭 Reflection

<!-- COMPLETED_TODAY: Auto-updated with specific date after day completes -->
## ✅ Completed Today

- ✅ Completed Tasks

  \`\`\`tasks
  ${query}
  sort by done reverse
  \`\`\`
<!-- /COMPLETED_TODAY -->

## Next
`;

describe('collapseCompletedToday', () => {
  test('folds the section into a collapsed callout holding the same query', () => {
    expect(collapseCompletedToday(section('done today'))).toBe(`## 💭 Reflection

> [!done]- ✅ Completed Today
>
> \`\`\`tasks
> done today
> sort by done reverse
> \`\`\`


## Next
`);
  });

  test("keeps a past day's dated query", () => {
    expect(collapseCompletedToday(section('done on 2026-12-10'))).toContain('> done on 2026-12-10\n');
  });

  test('leaves a section without exactly one tasks block as written', () => {
    const edited = section('done today').replace(/  ```tasks[\s\S]*?  ```\n/, 'Nothing today.\n');
    expect(collapseCompletedToday(edited)).toBe(edited);
  });

  test('leaves pages without the markers alone', () => {
    const page = '## ✅ Completed Today\n\n```tasks\ndone today\n```\n';
    expect(collapseCompletedToday(page)).toBe(page);
  });

  test('leaves a section with hand-written lines beside the query as written', () => {
    const withNote = section('done today').replace('- ✅ Completed Tasks\n', '- ✅ Completed Tasks\n- [x] Fed the cat\nA note.\n');
    expect(collapseCompletedToday(withNote)).toBe(withNote);
  });

  test('leaves markers quoted in a code block as written', () => {
    const quoted = '````markdown\n' + section('done today') + '````\n';
    expect(collapseCompletedToday(quoted)).toBe(quoted);
  });

  test('still folds a section after a closed code block', () => {
    const page = '```js\nlet x;\n```\n\n' + section('done today');
    expect(collapseCompletedToday(page)).toContain('> [!done]- ✅ Completed Today');
  });
});

describe('taskCountAttr', () => {
  test('counts the items of a folded list', () => {
    expect(taskCountAttr({ collapsed: true, deferred: false, resultHtml: '<ul><li>a</li><li class="x">b</li></ul>' }))
      .toBe(' data-task-count="2"');
  });

  test('says 0 for no matching tasks', () => {
    expect(taskCountAttr({ collapsed: true, deferred: false, resultHtml: '<p>No matching tasks</p>' }))
      .toBe(' data-task-count="0"');
  });

  test('leaves a deferred list\'s count for the browser', () => {
    expect(taskCountAttr({ collapsed: true, deferred: true })).toBe(' data-task-count=""');
  });

  test('adds nothing to an open callout', () => {
    expect(taskCountAttr({ collapsed: false, deferred: false, resultHtml: '<li>a</li>' })).toBe('');
  });
});

import { collapseCompletedToday } from '../src/completed-today.js';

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
});

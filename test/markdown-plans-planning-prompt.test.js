import { formatCompletedTask, groundRules, stageTag } from '../plugins/markdown-plans/planning-prompt.js';

const backStage = { name: 'Back Stage', tag: '#stage/back-stage' };

describe('planning prompt', () => {
  test('stage tags match the form of the day tag', () => {
    expect(stageTag('back-stage')).toBe('#stage/back-stage');
    expect(stageTag('#stage/off-stage')).toBe('#stage/off-stage');
    expect(stageTag(null)).toBe('');
  });

  test('completed tasks show their completion date', () => {
    expect(formatCompletedTask({ title: 'File the form', completed_at: '2026-01-04T15:00:00Z' }))
      .toBe('- [x] File the form (done 2026-01-04)');
    expect(formatCompletedTask({ title: 'Undated', completed_at: null })).toBe('- [x] Undated');
  });

  test('ground rules use the plan date and the day stage', () => {
    const rules = groundRules({ planDate: '2026-01-06', stageInfo: backStage });
    expect(rules).toContain('arrives or checks out on 2026-01-06');
    expect(rules).toContain('not to 2026-01-06');
    expect(rules).toContain('a stage tag other than #stage/back-stage');
    expect(rules).toContain('no open copy of it is listed');
    expect(rules).toContain('fits a Back Stage day');
  });
});

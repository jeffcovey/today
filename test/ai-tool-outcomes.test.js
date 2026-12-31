import { failedToolResults, lastStepWasCutOff, summarizeToolResults, withFailedToolResults } from '../src/ai-tool-outcomes.js';

const call = (toolCallId, toolName = 'create_file') => ({ type: 'tool-call', toolCallId, toolName, input: { path: `${toolCallId}.md` } });
const result = toolCallId => ({ type: 'tool-result', toolCallId, toolName: 'create_file', output: { success: true } });
const error = (toolCallId, reason) => ({ type: 'tool-error', toolCallId, toolName: 'create_file', error: reason });
const step = finishReason => ({ type: 'finish-step', finishReason });

async function relayed(parts) {
  const out = [];
  for await (const part of withFailedToolResults(async function* () { yield* parts; }())) out.push(part);
  return out;
}
const outcomes = async parts => (await relayed(parts))
  .filter(part => part.type === 'tool-result')
  .map(part => [part.toolCallId, part.output.success, part.output.error]);

describe('withFailedToolResults', () => {
  test('gives a call that failed a failed result', async () => {
    expect(await outcomes([call('a'), call('b'), error('a', new Error('disk is full')), result('b'), step('tool-calls')])).toEqual([
      ['b', true, undefined],
      ['a', false, 'disk is full'],
    ]);
  });

  test('says that a call was cut off, also one that was whole but never ran', async () => {
    const [whole, partial] = await outcomes([call('whole'), call('partial'), error('partial', 'JSON parsing failed: …'), step('length')]);
    expect(whole.slice(0, 2)).toEqual(['whole', false]);
    expect(partial.slice(0, 2)).toEqual(['partial', false]);
    for (const [, , reason] of [whole, partial]) expect(reason).toMatch(/output limit/);
  });

  test('says when a call was never run for another reason', async () => {
    expect((await outcomes([call('a'), step('content-filter')]))[0][2]).toMatch(/not done/);
  });

  test('doesn\'t repeat the whole input in the reason', async () => {
    const reasonFor = async message => (await outcomes([call('a'), error('a', message), step('tool-calls')]))[0][2];
    const reason = await reasonFor(`Invalid input for tool create_file: Type validation failed: Value: {"content":"${'word '.repeat(2000)}"}.\nError message: path is missing`);
    expect(reason).toMatch(/^Invalid input for tool create_file: .*Error message: path is missing$/);
    expect(reason.length).toBeLessThan(200);
    expect((await reasonFor('word '.repeat(2000))).length).toBeLessThan(400);
  });

  test('puts the failed result before its own step ends, and passes everything else on', async () => {
    const parts = [{ type: 'text-delta', text: 'Hi' }, call('a'), error('a', 'no'), step('tool-calls'), call('b'), result('b'), step('stop'), { type: 'finish' }];
    expect((await relayed(parts)).map(part => part.type)).toEqual([
      'text-delta', 'tool-call', 'tool-result', 'finish-step', 'tool-call', 'tool-result', 'finish-step', 'finish',
    ]);
  });
});

test('failedToolResults takes a finished step, with or without tool calls', () => {
  expect(failedToolResults({ finishReason: 'stop' })).toEqual([]);
  expect(failedToolResults({ content: [call('a'), result('a')], finishReason: 'tool-calls' })).toEqual([]);
  expect(failedToolResults({ content: [call('a'), error('a', 'no')], finishReason: 'tool-calls' }).map(r => r.output)).toEqual([{ success: false, error: 'no' }]);
});

test('lastStepWasCutOff looks at the last step only', () => {
  expect(lastStepWasCutOff({ steps: [] })).toBe(false);
  expect(lastStepWasCutOff({ steps: [{ finishReason: 'length' }, { finishReason: 'tool-calls' }] })).toBe(false);
  expect(lastStepWasCutOff({ steps: [{ finishReason: 'tool-calls' }, { finishReason: 'length' }] })).toBe(true);
});

test('summarizeToolResults has a line for each tool, done or failed', () => {
  expect(summarizeToolResults([
    { toolName: 'run_command', result: { success: true, output: ' done \n' } },
    { toolName: 'run_command', result: { success: true, output: '' } },
    { toolName: 'run_command', result: { success: false, stderr: 'no such command\n' } },
    { toolName: 'query_database', result: { success: true, rowCount: 3 } },
    { toolName: 'query_database', result: { success: false, error: 'no such table' } },
    { toolName: 'create_file', result: { success: true, message: 'File created successfully: a.md' } },
    { toolName: 'create_file', result: { success: false, error: 'cut off' } },
    { toolName: 'edit_file', result: { success: true } },
    { toolName: 'delete_file', result: undefined },
    { toolName: 'read_file', result: { success: false, error: 'no such tool' } },
    { toolName: 'toString', result: { success: false, error: 'no such tool' } },
  ]).split('\n\n')).toEqual([
    '✓ done', '✗ Failed: no such command', '✓ Query returned 3 results', '✗ Query error: no such table',
    '✓ File created successfully: a.md', '✗ Create failed: cut off', '✓ File updated', '✗ Delete failed: Unknown error',
    '✗ read_file failed: no such tool', '✗ toString failed: no such tool',
  ]);
  expect(summarizeToolResults([])).toBe('');
});

test('summarizeToolResults names the command that failed, where there is one', () => {
  const failure = { toolName: 'run_command', result: { success: false, error: 'no' } };
  expect(summarizeToolResults([
    { ...failure, input: { command: 'tasks', args: 'list' } }, { ...failure, input: { command: 'tasks' } },
    { ...failure, input: { command: 'tasks', args: ['list'] } }, { ...failure, input: { command: 'tasks', args: `${'x'.repeat(293)}😀${'x'.repeat(9000)}` } },
    { ...failure, input: { command: 'track', args: 'add "a `b` c"\n\nd' } },
    { ...failure, input: {} }, { ...failure, input: '{"com' }, failure,
  ]).split('\n\n')).toEqual([
    '✗ Failed: `tasks list`\n   no', '✗ Failed: `tasks`\n   no',
    '✗ Failed: `tasks`\n   no', `✗ Failed: \`tasks ${'x'.repeat(293)}…\`\n   no`,
    '✗ Failed: `` track add "a `b` c" d ``\n   no',
    '✗ Failed: no', '✗ Failed: no', '✗ Failed: no',
  ]);
});

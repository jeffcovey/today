import { jest } from '@jest/globals';

// Runs the installed AI SDK and its Anthropic provider against a made-up API,
// because what happens to a cut-off tool call is up to them: an update made the
// SDK ask up to five times again, and said nothing about it.

jest.unstable_mockModule('../src/config.js', () => ({
  getFullConfig: jest.fn(() => ({ ai: { provider: 'anthropic-api', model: 'claude-sonnet-4-5' } })),
  getConfig: jest.fn(),
}));

const { tool } = await import('ai');
const { z } = await import('zod');
const { createCompletion, streamCompletion, clearProviderCache } = await import('../src/ai-provider.js');
const { withFailedToolResults } = await import('../src/ai-tool-outcomes.js');

const messages = [{ role: 'user', content: 'Write a long note' }];
const usage = { input_tokens: 10, output_tokens: 10 };
const LEAD_IN = 'I\'ll write it now.';

const events = (input, { stopReason, whole }) => [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: LEAD_IN } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'create_file', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: input } },
  // Anthropic can leave this out at the output limit.
  ...(whole ? [{ type: 'content_block_stop', index: 1 }] : []),
  { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage },
  { type: 'message_stop' },
];

describe('a tool call that is cut off at the output limit', () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  let tools;
  let answer;

  beforeEach(() => {
    clearProviderCache();
    process.env.ANTHROPIC_API_KEY = 'test-key';
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = jest.fn(async () => answer());
    tools = {
      create_file: tool({
        description: 'Create a file',
        inputSchema: z.object({ path: z.string(), content: z.string() }),
        execute: jest.fn(async () => ({ success: true })),
      }),
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });

  const streams = (input, options) => () => new Response(
    events(input, options).map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });

  const run = async () => {
    const { fullStream } = await streamCompletion({ messages, tools });
    const parts = [];
    for await (const part of withFailedToolResults(fullStream)) parts.push(part);
    expect(parts.filter(part => part.type === 'error')).toEqual([]);
    return parts;
  };
  const results = parts => parts.filter(part => part.type === 'tool-result').map(part => [part.toolName, part.output]);
  const CUT_OFF = ['create_file', { success: false, error: expect.stringContaining('output limit') }];

  test('partway through its input: asked once, and reported as failed', async () => {
    answer = streams('{"path":"long.md","content":"Once upon', { stopReason: 'max_tokens', whole: false });
    expect(results(await run())).toEqual([CUT_OFF]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(tools.create_file.execute).not.toHaveBeenCalled();
  });

  test('right after its input: not run, and reported as failed', async () => {
    answer = streams('{"path":"a.md","content":"Hi"}', { stopReason: 'max_tokens', whole: true });
    expect(results(await run())).toEqual([CUT_OFF]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(tools.create_file.execute).not.toHaveBeenCalled();
  });

  test('but one that isn\'t cut off and has wrong input goes back to the model, up to the limit', async () => {
    answer = streams('{"path":"a.md"}', { stopReason: 'tool_use', whole: true });
    const reported = results(await run());
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);
    expect(reported).toHaveLength(5);
    expect(reported[0][1]).toEqual({ success: false, error: expect.stringContaining('Invalid input') });
  });

  test('without streaming: asked once, and the reply says so', async () => {
    answer = () => new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: LEAD_IN }, { type: 'tool_use', id: 'toolu_1', name: 'create_file', input: { path: 'long.md' } }],
      stop_reason: 'max_tokens', stop_sequence: null, usage,
    }), { headers: { 'content-type': 'application/json' } });
    expect(await createCompletion({ messages, tools })).toMatch(/Create failed: .*output limit/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  test('without streaming: a file made at the second try is reported, and the reply stays', async () => {
    const reply = (stopReason, ...content) => new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: stopReason, stop_sequence: null, usage,
    }), { headers: { 'content-type': 'application/json' } });
    const create = (id, input) => ({ type: 'tool_use', id, name: 'create_file', input });
    const replies = [
      reply('tool_use', create('toolu_1', { path: 'a.md' })),
      reply('tool_use', create('toolu_2', { path: 'a.md', content: 'Hi' })),
      reply('end_turn', { type: 'text', text: 'Done. Which date?' }),
    ];
    answer = () => replies.shift();
    expect(await createCompletion({ messages, tools })).toMatch(/^Done\. Which date\?\n\n✗ Create failed: .*Invalid input[^]*✓ File created$/);
  });
});

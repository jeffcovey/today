/**
 * AI stage and priority tagging in plugins/markdown-tasks/write.js.
 *
 * The end-to-end tests run the plugin against a stand-in Ollama server (or a
 * closed port) set up through a throwaway config.toml, so they never reach a
 * real model.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import {
  AI_BATCH_TIMEOUT_MS,
  batchTimeoutMs,
  nextBatchTimeoutMs,
  summarizeBatches,
  parsePriorityReply,
  parseStageReply,
  taggingMode,
} from '../src/task-ai-tagging.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRITE_SCRIPT = path.join(REPO_ROOT, 'plugins/markdown-tasks/write.js');
const TASKS_PATH = 'tasks/tasks.md';

describe('parseStageReply', () => {
  test('keeps only the three stages, for tasks in the batch', () => {
    const reply = `Here you go:
[
  {"index": 0, "stage": "Back Stage"},
  {"index": 1},
  {"index": 2, "stage": "off-stage"},
  {"index": 3, "stage": "front-stage"},
  {"index": "4", "stage": "back-stage"},
  {"index": 9, "stage": "back-stage"},
  {"index": 3, "stage": "off-stage"},
  null
]`;

    expect(parseStageReply(reply, 5)).toEqual([
      { index: 2, stage: 'off-stage' },
      { index: 3, stage: 'front-stage' },
      { index: 4, stage: 'back-stage' },
    ]);
  });

  test('is empty for a reply with no usable JSON array', () => {
    expect(parseStageReply('', 3)).toEqual([]);
    expect(parseStageReply('no idea', 3)).toEqual([]);
    expect(parseStageReply('[not json]', 3)).toEqual([]);
    expect(parseStageReply(undefined, 3)).toEqual([]);
  });
});

describe('parsePriorityReply', () => {
  test('keeps only the five priority emojis, for tasks in the batch', () => {
    const reply = `[
  {"index": 0, "priority": "⏫"},
  null,
  "🔺",
  {"index": "length", "priority": "🔼"},
  {"index": 1, "priority": "high"},
  {"index": 1.5, "priority": "🔽"},
  {"index": -1, "priority": "🔽"},
  {"index": 2, "priority": "⏬"},
  {"index": 2, "priority": "🔺"},
  {"index": 3, "priority": "🔺"}
]`;

    expect(parsePriorityReply(reply, 3)).toEqual([
      { index: 0, priority: '⏫' },
      { index: 2, priority: '⏬' },
    ]);
  });

  test('accepts an index written as a string of digits', () => {
    expect(parsePriorityReply('[{"index":"0","priority":"⏫"}]', 1)).toEqual([
      { index: 0, priority: '⏫' },
    ]);
    expect(parsePriorityReply('[{"index":"1","priority":"⏫"}, {"index":"-1","priority":"🔼"}, {"index":" 0","priority":"🔽"}, {"index":"0.5","priority":"⏬"}, {"index":"","priority":"🔺"}]', 1)).toEqual([]);
  });

  test('is empty for a reply with no usable JSON array', () => {
    expect(parsePriorityReply('', 3)).toEqual([]);
    expect(parsePriorityReply('All of these look medium to me.', 3)).toEqual([]);
    expect(parsePriorityReply('[not json]', 3)).toEqual([]);
    expect(parsePriorityReply('{"index": 0, "priority": "⏫"}', 3)).toEqual([]);
  });
});

describe('taggingMode', () => {
  test('uses AI when the provider answers', () => {
    expect(taggingMode({ useAI: true, providerName: 'ollama', available: true })).toBe('ai');
  });

  test('skips when a configured Ollama does not answer', () => {
    expect(taggingMode({ useAI: true, providerName: 'ollama', available: false })).toBe('skip');
  });

  test('falls back to keywords when no AI is set up', () => {
    expect(taggingMode({ useAI: true, providerName: 'anthropic', available: false })).toBe('keywords');
    expect(taggingMode({ useAI: true, providerName: 'openai', available: false })).toBe('keywords');
    expect(taggingMode({ useAI: false, providerName: 'ollama', available: false })).toBe('keywords');
  });
});

describe('nextBatchTimeoutMs', () => {
  test('gives each batch at most the batch timeout', () => {
    expect(nextBatchTimeoutMs(10_000_000, 0)).toBe(AI_BATCH_TIMEOUT_MS);
  });

  test('shrinks to the time left in the run', () => {
    expect(nextBatchTimeoutMs(20_000, 0)).toBe(20_000);
  });

  test('is 0 once the run budget is spent', () => {
    expect(nextBatchTimeoutMs(1000, 500)).toBe(0);
    expect(nextBatchTimeoutMs(1000, 5000)).toBe(0);
  });

  test('uses the provider\'s batch limit when given', () => {
    expect(nextBatchTimeoutMs(10_000_000, 0, batchTimeoutMs('ollama'))).toBe(batchTimeoutMs('ollama'));
  });
});

describe('batchTimeoutMs', () => {
  test('gives a local Ollama longer than a hosted provider', () => {
    expect(batchTimeoutMs('anthropic')).toBe(AI_BATCH_TIMEOUT_MS);
    expect(batchTimeoutMs('openai')).toBe(AI_BATCH_TIMEOUT_MS);
    expect(batchTimeoutMs('ollama')).toBeGreaterThan(AI_BATCH_TIMEOUT_MS);
  });
});

describe('summarizeBatches', () => {
  const base = { action: 'classify-stages', providerName: 'ollama' };

  test('fails when every batch sent failed', () => {
    const summary = summarizeBatches({ ...base, attempted: 2, errors: ['timed out', 'timed out'] });
    expect(summary).toMatchObject({ success: false, ai_failed_batches: 2 });
    expect(summary.error).toMatch(/ollama.*classify-stages.*timed out/);
  });

  test('succeeds, with a count, when only some batches failed', () => {
    expect(summarizeBatches({ ...base, attempted: 3, errors: ['timed out'] }))
      .toEqual({ success: true, ai_failed_batches: 1 });
  });

  test('succeeds when no batch was sent', () => {
    expect(summarizeBatches({ ...base, attempted: 0, errors: [] }))
      .toEqual({ success: true, ai_failed_batches: 0 });
  });
});

describe('markdown-tasks/write.js AI tagging', () => {
  let dir;
  let tasksFile;
  let server;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-tasks-ai-'));
    tasksFile = path.join(dir, TASKS_PATH);
    fs.mkdirSync(path.dirname(tasksFile), { recursive: true });
  });

  afterEach(async () => {
    if (server) {
      await new Promise(resolve => server.close(resolve));
      server = null;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(toml) {
    const configPath = path.join(dir, 'config.toml');
    fs.writeFileSync(configPath, toml);
    return configPath;
  }

  // A stand-in Ollama: /api/tags answers, /api/chat replies with `content`,
  // or with `chatError` and a 404 as Ollama does for a model not pulled
  async function startFakeOllama(content, { chatError } = {}) {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/tags') {
          res.end(JSON.stringify({ models: [] }));
        } else if (req.url === '/api/chat' && chatError) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: chatError }));
        } else if (req.url === '/api/chat') {
          res.end(JSON.stringify({
            model: 'llama3.2',
            created_at: new Date(0).toISOString(),
            message: { role: 'assistant', content },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 1,
            eval_count: 1,
          }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }

  // A port nothing listens on
  async function closedPortURL() {
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    return `http://127.0.0.1:${port}`;
  }

  function runWrite(entry, configPath) {
    const env = {
      ...process.env,
      PROJECT_ROOT: dir,
      VAULT_PATH: dir,
      TODAY_CONFIG: configPath,
      PLUGIN_CONFIG: JSON.stringify({ directory: 'tasks', default_task_file: TASKS_PATH }),
      ENTRY_JSON: JSON.stringify(entry),
    };
    for (const key of ['OLLAMA_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']) delete env[key];
    return new Promise((resolve, reject) => {
      execFile('node', [WRITE_SCRIPT], { env, encoding: 'utf8', timeout: 30000 }, (err, stdout, stderr) => {
        if (stdout) {
          try {
            resolve({ ...JSON.parse(stdout), exitCode: err ? err.code : 0, stderr });
            return;
          } catch (parseErr) {
            reject(parseErr);
            return;
          }
        }
        reject(err || new Error('no output'));
      });
    });
  }

  const taskEntries = titles => titles.map((title, i) => ({
    id: `t${i}`,
    title,
    file_path: TASKS_PATH,
    line_number: i + 1,
  }));

  test('classify-stages writes only valid stages from the model', async () => {
    const titles = ['Water the ferns', 'Sort the spice rack', 'Phone the plumber'];
    fs.writeFileSync(tasksFile, titles.map(t => `- [ ] ${t}`).join('\n') + '\n');
    const baseURL = await startFakeOllama(
      '[{"index":0,"stage":"Back Stage"},{"index":1},{"index":2,"stage":"front-stage"}]'
    );
    const configPath = writeConfig(`[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${baseURL}"\n`);

    const result = await runWrite({ action: 'classify-stages', tasks: taskEntries(titles) }, configPath);

    expect(result).toMatchObject({ success: true, used_ai: true, classified: 1 });
    expect(fs.readFileSync(tasksFile, 'utf8')).toBe(
      '- [ ] Water the ferns\n- [ ] Sort the spice rack\n- [ ] Phone the plumber #stage/front-stage\n'
    );
  });

  test.each(['classify-stages', 'add-priority'])(
    '%s writes no keyword tags while a configured Ollama is unreachable',
    async (action) => {
      const before = '- [ ] Phone the plumber\n- [ ] Fix the gate latch\n';
      fs.writeFileSync(tasksFile, before);
      const configPath = writeConfig(
        `[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${await closedPortURL()}"\n`
      );

      const result = await runWrite(
        { action, tasks: taskEntries(['Phone the plumber', 'Fix the gate latch']) },
        configPath
      );

      expect(result).toMatchObject({ success: false, provider_unavailable: true });
      expect(result.error).toMatch(/ollama/);
      expect(fs.readFileSync(tasksFile, 'utf8')).toBe(before);
    }
  );

  test.each(['classify-stages', 'add-priority'])(
    '%s fails and says why when every AI batch fails',
    async (action) => {
      const before = '- [ ] Phone the plumber\n- [ ] Fix the gate latch\n';
      fs.writeFileSync(tasksFile, before);
      const baseURL = await startFakeOllama('', { chatError: 'model "llama3.2" not found, try pulling it first' });
      const configPath = writeConfig(`[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${baseURL}"\n`);

      const result = await runWrite(
        { action, tasks: taskEntries(['Phone the plumber', 'Fix the gate latch']) },
        configPath
      );

      expect(result).toMatchObject({ success: false, used_ai: true, ai_failed_batches: 1, exitCode: 1 });
      expect(result.error).toMatch(/not found, try pulling it first/);
      expect(result.stderr).toMatch(new RegExp(`${action}: AI batch failed: Not Found.*not found, try pulling it first`));
      expect(fs.readFileSync(tasksFile, 'utf8')).toBe(before);
    }
  );

  test.each([
    ['a null entry', '[{"index":0,"priority":"⏫"}, null]'],
    ['an index that is not a number', '[{"index":0,"priority":"⏫"}, {"index":"length","priority":"🔼"}]'],
    ['an index written as a string of digits', '[{"index":"0","priority":"⏫"}]'],
  ])('add-priority copes with %s and still reports the tag it wrote', async (_label, reply) => {
    fs.writeFileSync(tasksFile, '- [ ] Fix the gate latch\n');
    const baseURL = await startFakeOllama(reply);
    const configPath = writeConfig(`[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${baseURL}"\n`);

    const result = await runWrite(
      { action: 'add-priority', tasks: taskEntries(['Fix the gate latch']) },
      configPath
    );

    expect(result).toMatchObject({
      success: true,
      used_ai: true,
      prioritized: 1,
      ai_failed_batches: 0,
      files_modified: [TASKS_PATH],
      exitCode: 0,
    });
    expect(fs.readFileSync(tasksFile, 'utf8')).toBe('- [ ] Fix the gate latch ⏫\n');
  });

  test.each([
    ['classify-stages', 'These all look like solo work to me.'],
    ['classify-stages', '[{"index":0,"stage":"Back Stage"}]'],
    ['add-priority', 'These all look like medium priority to me.'],
    ['add-priority', '[{"index":0,"priority":"high"}]'],
  ])('%s counts a reply with nothing usable as a failed batch (%s)', async (action, reply) => {
    const before = '- [ ] Phone the plumber\n- [ ] Fix the gate latch\n';
    fs.writeFileSync(tasksFile, before);
    const baseURL = await startFakeOllama(reply);
    const configPath = writeConfig(`[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${baseURL}"\n`);

    const result = await runWrite(
      { action, tasks: taskEntries(['Phone the plumber', 'Fix the gate latch']) },
      configPath
    );

    expect(result).toMatchObject({ success: false, used_ai: true, ai_failed_batches: 1, exitCode: 1 });
    expect(result.error).toMatch(/no usable JSON in reply/);
    expect(result.stderr).toMatch(new RegExp(`${action}: AI batch failed: no usable JSON in reply`));
    expect(fs.readFileSync(tasksFile, 'utf8')).toBe(before);
  });

  test.each(['/', '/api', '/api/'])(
    'classify-stages reaches Ollama when base_url ends in "%s"',
    async (suffix) => {
      fs.writeFileSync(tasksFile, '- [ ] Phone the plumber\n');
      const baseURL = await startFakeOllama('[{"index":0,"stage":"front-stage"}]');
      const configPath = writeConfig(
        `[ai]\nprovider = "ollama"\n\n[ai.ollama]\nbase_url = "${baseURL}${suffix}"\n`
      );

      const result = await runWrite(
        { action: 'classify-stages', tasks: taskEntries(['Phone the plumber']) },
        configPath
      );

      expect(result).toMatchObject({ success: true, used_ai: true, classified: 1, ai_failed_batches: 0 });
      expect(fs.readFileSync(tasksFile, 'utf8')).toBe('- [ ] Phone the plumber #stage/front-stage\n');
    }
  );

  test('still uses keywords when no AI provider is set up', async () => {
    fs.writeFileSync(tasksFile, '- [ ] Call the plumber\n');
    const configPath = writeConfig('[ai]\nprovider = "openai"\n');

    const result = await runWrite(
      { action: 'classify-stages', tasks: taskEntries(['Call the plumber']) },
      configPath
    );

    expect(result).toMatchObject({ success: true, used_ai: false, classified: 1 });
    expect(fs.readFileSync(tasksFile, 'utf8')).toBe('- [ ] Call the plumber #stage/front-stage\n');
  });
});

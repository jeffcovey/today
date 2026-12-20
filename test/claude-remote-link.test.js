/**
 * The AI panel's "Open session in Claude Code" link: when it is checked, and
 * which answer wins when checks overlap.
 */
import fs from 'fs';

const commonSource = fs.readFileSync(new URL('../src/web/public/js/common.js', import.meta.url), 'utf8');
const sessionSource = commonSource.slice(
  commonSource.indexOf('// Claude Session mode'),
  commonSource.indexOf('// Handle resize events')
);

function element(classes = []) {
  const set = new Set(classes);
  return {
    dataset: {},
    href: '#',
    title: '',
    innerHTML: '',
    textContent: '',
    className: '',
    classList: {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c)
    },
    querySelector() { return element(); }
  };
}

function harness({ sessionMode = false } = {}) {
  const els = {
    aiAssistantWrapper: Object.assign(element(), { dataset: { urlPath: 'plans/remote.md' } }),
    claudeSessionToggleBtn: element(),
    claudeRemoteLink: element(['d-none']),
    chatContainer: element(),
    claudeSessionContainer: element(['d-none']),
    claudeSessionIframe: Object.assign(element(), { dataset: { launched: '1' } }),
    claudeSessionLoading: element()
  };
  const document = {
    hidden: false,
    getElementById: (id) => els[id] || null,
    addEventListener() {}
  };
  const storage = { [`claudeSessionMode_plans/remote.md`]: String(sessionMode) };
  const localStorage = { getItem: (k) => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v); } };

  // Each fetch waits until the test answers it.
  const pending = [];
  const fetch = (url, opts) => new Promise((resolve) => {
    pending.push({
      url,
      opts,
      answer: (body) => resolve({ ok: true, json: async () => body })
    });
  });

  // Timers run only when the test says.
  let nextId = 1;
  const timers = new Map();
  const setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms, repeat: false }); return id; };
  const setInterval = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms, repeat: true }); return id; };
  const clear = (id) => { timers.delete(id); };

  const api = new Function(
    'document', 'localStorage', 'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'window',
    `${sessionSource}; return { initClaudeSessionToggle, toggleClaudeSessionMode, _checkClaudeRemoteAfterLaunch };`
  )(document, localStorage, fetch, setTimeout, setInterval, clear, clear, {});

  return {
    api,
    els,
    pending,
    intervals: () => [...timers.values()].filter((t) => t.repeat),
    timeouts: () => [...timers.entries()].filter(([, t]) => !t.repeat),
    async runTimeout() {
      const [id, t] = [...timers.entries()].find(([, x]) => !x.repeat);
      timers.delete(id);
      await t.fn();
    },
    remoteFetches: () => pending.filter((p) => p.url.startsWith('/api/claude-session/remote'))
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const LINK = 'https://claude.ai/code/session_0123TestRemote';

test('a link found in chat mode keeps being checked, and goes when the session ends', async () => {
  const h = harness();
  h.api.initClaudeSessionToggle();
  h.remoteFetches()[0].answer({ url: LINK });
  await flush();
  expect(h.els.claudeRemoteLink.classList.contains('d-none')).toBe(false);
  expect(h.intervals()).toHaveLength(1);

  h.intervals()[0].fn();
  await flush();
  h.remoteFetches()[1].answer({ url: null });
  await flush();
  expect(h.els.claudeRemoteLink.classList.contains('d-none')).toBe(true);
  expect(h.intervals()).toHaveLength(0);
});

test('leaving session mode with the link showing keeps checking it', async () => {
  const h = harness({ sessionMode: true });
  h.api.initClaudeSessionToggle();
  h.remoteFetches()[0].answer({ url: LINK });
  await flush();
  h.api.toggleClaudeSessionMode();
  expect(h.intervals()).toHaveLength(1);
});

test('chat mode with no link does not poll', async () => {
  const h = harness();
  h.api.initClaudeSessionToggle();
  h.remoteFetches()[0].answer({ url: null });
  await flush();
  expect(h.intervals()).toHaveLength(0);
});

test('an older answer that arrives last does not undo a newer one', async () => {
  const h = harness({ sessionMode: true });
  h.api.initClaudeSessionToggle();
  h.intervals()[0].fn();
  await flush();
  const [older, newer] = h.remoteFetches();
  newer.answer({ url: LINK });
  await flush();
  older.answer({ url: null });
  await flush();
  expect(h.els.claudeRemoteLink.classList.contains('d-none')).toBe(false);
  expect(h.els.claudeRemoteLink.href).toBe(LINK);
});

test('after a launch, checks again with a backoff until the link appears', async () => {
  const h = harness({ sessionMode: true });
  h.api.initClaudeSessionToggle();
  h.remoteFetches()[0].answer({ url: null });
  await flush();

  h.api._checkClaudeRemoteAfterLaunch();
  const delays = [];
  for (let i = 1; i <= 3; i++) {
    delays.push(h.timeouts()[0][1].ms);
    const run = h.runTimeout();
    await flush();
    h.remoteFetches()[i].answer({ url: i === 3 ? LINK : null });
    await run;
  }
  expect(delays).toEqual([3000, 6000, 12000]);
  expect(delays[0]).toBeLessThan(5000);
  expect(h.els.claudeRemoteLink.classList.contains('d-none')).toBe(false);
  expect(h.timeouts()).toHaveLength(0);
});

import { readFileSync } from 'fs';
import { THREADS_QUERY, assertReadOnly, parseReview, reviewReasons, checkReasons, verdict } from '../src/pr-ready.js';

const FOOTER = '\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)';
// Linear history: A (on main) then b, c, d, with d as the head.
const sha = x => x.repeat(40);
const ORDER = ['a', 'b', 'c', 'd'].map(sha);
const [A, B, C, D] = ORDER;
let id = 0;
const comment = (body, extra = {}) => ({ id: ++id, author_association: 'OWNER', user: { type: 'User' }, html_url: `u${id}`, body, ...extra });
const mark = (base, end, result, extra) => comment(`Claude review: ${base.slice(0, 8)}..${end.slice(0, 8)} — ${result}${FOOTER}`, extra);
const reasons = (comments, options = {}) => reviewReasons({
  head: D, commits: [B, C, D], cleanMerges: new Set(), comments,
  resolve: s => ORDER.find(o => o.startsWith(s)) || null,
  isAncestor: (a, b) => ORDER.indexOf(a) <= ORDER.indexOf(b),
  ...options,
});

describe('review rule', () => {
  test('no review', () => expect(reasons([])).toEqual(['no Claude review']));
  test('one clean review of everything', () => expect(reasons([mark(A, D, 'clean')])).toEqual([]));
  test('a chain of reviews', () => expect(reasons([mark(A, B, 'clean'), mark(B, D, 'clean')])).toEqual([]));
  test('names commits left out', () => {
    expect(reasons([mark(A, B, 'clean')])[0]).toMatch(/cccccccc, dddddddd/);
    expect(reasons([mark(B, D, 'clean')])[0]).toMatch(/not Claude-reviewed: bbbbbbbb/);
  });
  test('a clean merge needs no review', () => expect(reasons([mark(A, C, 'clean')], { cleanMerges: new Set([D]) })).toEqual([]));
  test('findings need a later review', () => {
    expect(reasons([mark(A, D, '2 findings')])[0]).toMatch(/findings with no later review/);
    expect(reasons([mark(A, C, '1 finding'), mark(C, D, 'clean')])).toEqual([]);
    expect(reasons([mark(A, D, '1 finding'), mark(A, D, 'clean')])).toEqual([]);
  });
  test('an earlier clean review does not settle findings', () => expect(reasons([mark(A, D, 'clean'), mark(A, D, '1 finding')])).toHaveLength(1));
  test('re-reviewing part of the range does not settle findings', () => expect(reasons([mark(A, D, '1 finding'), mark(C, D, 'clean')])).toHaveLength(1));
  test('a review of only a clean merge does not settle findings', () => {
    const merge = { cleanMerges: new Set([D]) };
    expect(reasons([mark(A, C, '3 findings'), mark(C, D, 'clean')], merge)).toHaveLength(1);
    expect(reasons([mark(A, C, '3 findings'), mark(A, D, 'clean')], merge)).toEqual([]);
  });
  test('findings on a bad range block until a later review covers the PR', () => {
    const bad = mark(sha('e'), D, '3 findings');
    expect(reasons([mark(A, D, 'clean'), bad])[0]).toMatch(/not in this PR/);
    expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
    expect(reasons([mark(A, C, 'clean'), bad, mark(C, D, 'clean')])).toHaveLength(1);
  });
  test('a later review of the whole PR settles findings whose base it starts after', () => {
    // As after a merge of main moves the merge base to B.
    const only = { commits: [C, D] };
    expect(reasons([mark(A, C, '1 finding'), mark(B, D, 'clean')], only)).toEqual([]);
    // Still settled after another push.
    expect(reasons([mark(A, C, '1 finding'), mark(B, C, 'clean'), mark(C, D, 'clean')], only)).toEqual([]);
  });
  test('a range outside the history counts for nothing', () => expect(reasons([mark(A, sha('e'), 'clean')])).toEqual(['no Claude review']));
  test('only the owner counts', () => {
    for (const author_association of ['COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
      expect(reasons([mark(A, D, 'clean', { author_association })])).toEqual(['no Claude review']);
    }
    expect(parseReview(mark(A, D, 'clean', { user: { type: 'Bot' } }))).toBeNull();
  });
  test('a near-miss blocks until a later review of the whole PR', () => {
    const bad = comment(`Claude review: ${A}..${D} - clean${FOOTER}`);
    expect(reasons([mark(A, D, 'clean'), bad])[0]).toMatch(/malformed/);
    expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
    expect(reasons([bad, mark(A, C, 'clean')], { cleanMerges: new Set([D]) })).toEqual([]);
  });
  test('a missing footer and a zero count are malformed', () => {
    expect(parseReview(comment(`Claude review: ${A}..${D} — clean`)).malformed).toMatch(/footer/);
    expect(parseReview(mark(A, D, '0 findings')).malformed).toBeTruthy();
  });
  test('wording without a range, and a leading blank line, are near-misses', () => {
    for (const start of ['Claude review (round 2) — 3 findings', 'Claude reviewed: 3 findings', `\nClaude review: ${A}..${D} — clean`]) {
      expect(parseReview(comment(start + FOOTER)).malformed).toBeTruthy();
    }
  });
  test.each(['Claude review (round 2): ', '_Claude review: '])('%s is a near-miss', start => {
    expect(parseReview(comment(`${start}${A}..${D} — 3 findings${FOOTER}`)).malformed).toBeTruthy();
  });
  test.each(['Claude review agreed with me', 'Claude review findings 2 and 3 are wrong', 'Claude review is done; ship it once CI is clean', `> Claude review: ${A}..${D} — 3 findings`])('%s is ignored', body => {
    expect(parseReview(comment(body))).toBeNull();
  });
  test('partial reviews after a bad marker never add up to clearing it', () => {
    const bads = [comment(`Claude review: ${A}..${D} - clean${FOOTER}`), mark(sha('e'), D, '3 findings'), mark(sha('e'), sha('f'), '3 findings')];
    for (const bad of bads) {
      expect(reasons([bad, mark(A, B, 'clean'), mark(B, D, 'clean')])).toHaveLength(1);
      expect(reasons([mark(A, B, 'clean'), bad, mark(B, D, 'clean')])).toHaveLength(1);
      expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
    }
  });
  test.each([`Claude review: ${D}..${C} — 2 findings`, `Claude review: ${A}..${B}, ${B}..${D} — 3 findings`])('every sha a bad marker names must be covered: %s', first => {
    const bad = comment(first + FOOTER);
    expect(reasons([bad, mark(A, B, 'clean'), mark(B, D, 'clean')])).toHaveLength(1);
    expect(reasons([bad, mark(A, C, 'clean'), mark(C, D, 'clean')])).toHaveLength(1);
    expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
  });
  test('a marker ending at a clean merge stays cleared after a push', () => {
    const bad = comment(`Claude review: ${A}..${C} - clean${FOOTER}`);
    expect(reasons([bad, mark(A, C, 'clean'), mark(C, D, 'clean')], { cleanMerges: new Set([C]) })).toEqual([]);
  });
  test('a cleared marker stays cleared after a push', () => {
    const bad = comment(`Claude review: ${A}..${C} - clean${FOOTER}`);
    expect(reasons([bad, mark(A, C, 'clean'), mark(C, D, 'clean')])).toEqual([]);
  });
  test.each(['Claude  review: clean', 'Claude Code review: clean', '1. Claude review: clean', '## Claude review'])('%s with a footer is a near-miss', body => {
    expect(parseReview(comment(body + FOOTER)).malformed).toBeTruthy();
  });
  test.each(['Claude review findings 2 and 3 are wrong\n\n> 🤖 Generated with [Claude Code](https://claude.com/claude-code)', 'Claude review - I disagree'])('%s is owner prose', body => {
    expect(parseReview(comment(body))).toBeNull();
  });
  test('an early partial review after a near-miss does not clear it', () => {
    const bad = comment(`Claude review: ${A}..${D} - clean${FOOTER}`);
    expect(reasons([mark(A, D, 'clean'), bad, mark(A, B, 'clean')])).toHaveLength(1);
  });
});

describe('checks', () => {
  const ok = (name, i, conclusion = 'success') => ({ id: i, name, status: 'completed', conclusion });
  test('the newest run per name decides', () => {
    expect(checkReasons([ok('T', 2), ok('T', 1, 'failure')], [], ['T'])).toEqual({ failing: [], waiting: [] });
  });
  test('absent, running and skipped required checks are not passes', () => {
    expect(checkReasons([], [], ['T']).waiting).toHaveLength(1);
    expect(checkReasons([{ id: 1, name: 'T', status: 'queued' }], [], ['T']).waiting).toHaveLength(1);
    expect(checkReasons([ok('T', 1, 'skipped')], [], ['T']).failing).toHaveLength(1);
    expect(checkReasons([ok('X', 1, 'skipped')], [], []).failing).toHaveLength(0);
  });
});

describe('verdict', () => {
  const good = { pr: { draft: false, mergeable: true, mergeable_state: 'clean' }, review: [], checks: { failing: [], waiting: [] }, threads: { unresolved: [] }, headMoved: false };
  const of = change => verdict({ ...good, ...change }).verdict;
  test('ready', () => expect(of({})).toBe('READY'));
  test('each obstacle', () => {
    expect(of({ pr: { ...good.pr, draft: true } })).toBe('NOT READY');
    expect(of({ pr: { ...good.pr, mergeable_state: 'behind' } })).toBe('NOT READY');
    expect(of({ pr: { ...good.pr, mergeable_state: 'blocked' } })).toBe('NOT READY');
    expect(of({ pr: { ...good.pr, mergeable: null } })).toBe('WAITING');
    expect(of({ threads: { unresolved: ['t'] } })).toBe('NOT READY');
    expect(of({ threads: null })).toBe('UNVERIFIED');
    expect(of({ threads: null, pr: { ...good.pr, mergeable_state: 'unstable' } })).toBe('NOT READY');
    expect(verdict({ ...good, threads: null, pr: { ...good.pr, mergeable_state: 'blocked' } }).reasons[0]).toMatch(/blocked/);
    expect(of({ headMoved: true })).toBe('WAITING');
    expect(of({ review: ['no Claude review'] })).toBe('NOT READY');
  });
});

// A guard against mistakes; review, not this, is what stops a deliberate bypass.
describe('bin/pr-ready runs only reads', () => {
  test('every process goes through the guard', () => {
    const source = readFileSync(new URL('../bin/pr-ready', import.meta.url), 'utf8');
    expect(source.match(/^import .*$/gm)).toEqual([
      "import { spawnSync } from 'child_process';", "import path from 'path';", "import { fileURLToPath } from 'url';",
      "import { THREADS_QUERY, assertReadOnly, checkReasons, reviewReasons, verdict } from '../src/pr-ready.js';",
    ]);
    expect(source.match(/spawnSync/g)).toHaveLength(2);
    expect(source).toContain('assertReadOnly(cmd, args);\n  return spawnSync(cmd, args,');
    expect(source).not.toMatch(/import\(|require\(|globalThis|https?\.|XMLHttp|WebSocket|[^.\w]fetch\(`?'?http/);
  });
  test.each([
    ['git', ['push', 'origin']], ['git', ['update-ref', 'x']], ['gh', ['pr', 'merge', '1']], ['sh', ['-c', 'x']],
    ['gh', ['api', 'repos/x']], ['gh', ['api', '-X', 'POST', 'x']], ['gh', ['api', '-X', 'GET', 'x', '-f', 'a=b']],
    ['gh', ['api', 'graphql', '-f', 'query=mutation{x}']],
    ['gh', ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '--input', 'm.json']],
    ['git', ['fetch', '.', '+HEAD:refs/heads/main']], ['git', ['fetch', '--upload-pac=x', 'origin']],
  ])('%s %j is refused', (cmd, args) => expect(() => assertReadOnly(cmd, args)).toThrow('not a read'));
  test('reads pass', () => {
    assertReadOnly('gh', ['api', '-X', 'GET', 'repos/x']);
    assertReadOnly('gh', ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', 'o=a', '-f', 'n=b', '-F', 'p=1']);
    assertReadOnly('git', ['rev-parse', 'HEAD']);
  });
});

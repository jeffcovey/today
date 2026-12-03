import { readFileSync } from 'fs';
import { parseReview, reviewReasons, checkReasons, verdict } from '../src/pr-ready.js';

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
  test('findings on a bad range block until a later review reaches the head', () => {
    const bad = mark(sha('e'), D, '3 findings');
    expect(reasons([mark(A, D, 'clean'), bad])[0]).toMatch(/not in this PR/);
    expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
  });
  test('a range outside the history counts for nothing', () => expect(reasons([mark(A, sha('e'), 'clean')])).toEqual(['no Claude review']));
  test('only the owner counts', () => {
    for (const author_association of ['COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
      expect(reasons([mark(A, D, 'clean', { author_association })])).toEqual(['no Claude review']);
    }
    expect(parseReview(mark(A, D, 'clean', { user: { type: 'Bot' } }))).toBeNull();
  });
  test('a near-miss blocks until a later review of the head', () => {
    const bad = comment(`Claude review: ${A}..${D} - clean${FOOTER}`);
    expect(reasons([mark(A, D, 'clean'), bad])[0]).toMatch(/malformed/);
    expect(reasons([bad, mark(A, D, 'clean')])).toEqual([]);
    expect(reasons([bad, mark(A, C, 'clean')], { cleanMerges: new Set([D]) })).toEqual([]);
  });
  test('a missing footer and a zero count are malformed', () => {
    expect(parseReview(comment(`Claude review: ${A}..${D} — clean`)).malformed).toMatch(/footer/);
    expect(parseReview(mark(A, D, '0 findings')).malformed).toBeTruthy();
  });
  test('ordinary comments are ignored', () => expect(parseReview(comment('Claude review agreed with me'))).toBeNull());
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

test('bin/pr-ready cannot write to GitHub', () => {
  const source = readFileSync(new URL('../bin/pr-ready', import.meta.url), 'utf8');
  const calls = source.match(/run\('gh', \[[^\]]*/g);
  expect(calls).toHaveLength(2);
  expect(source.match(/['"`]gh['"`]/g)).toHaveLength(2);
  expect(source).not.toMatch(/fetch\(|https?\.request|curl/);
  // Every process starts here, and runs gh (above) or one of these git commands.
  expect(source.match(/\b(?:spawnSync|execFileSync)\((?!'git')[^)]*/g)).toEqual(['execFileSync(cmd, args, { cwd: ROOT, encoding: \'utf8\', maxBuffer: 64 << 20, stdio: [\'ignore\', \'pipe\', \'pipe\'] }']);
  const git = [...source.matchAll(/\b(?:git|gitOk)\('([^']+)'|spawnSync\('git', \['([^']+)'/g)].map(m => m[1] || m[2]);
  expect([...new Set(git)].sort()).toEqual(['fetch', 'merge-base', 'merge-tree', 'rev-list', 'rev-parse', 'update-ref']);
  expect(calls[0]).toContain("'-X', 'GET'");
  expect(calls[1]).toContain("'graphql'");
  expect(source).not.toMatch(/mutation|POST|PATCH|DELETE/);
});

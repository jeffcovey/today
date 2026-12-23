/**
 * Decides whether a pull request is ready for the owner to merge. Pure logic:
 * bin/pr-ready does the reading. This header is the one definition of the
 * review rule; the skills and docs/PR_REVIEW.md point here.
 *
 * A review is one PR comment by the repository's OWNER (this repository is
 * public, and other people can comment) whose first line is exactly
 *
 *   Claude review: <base>..<end> — clean
 *   Claude review: <base>..<end> — <N> findings     (1 finding)
 *
 * and which carries the Claude Code footer. The rule:
 *
 *   1. Every commit of the PR (main..head) lies in some reviewed range. A merge
 *      of main that is exactly what `git merge-tree` produces needs no review.
 *   2. A review with findings is settled only by a LATER review that starts at
 *      or before its end and covers new work past it, or re-reviews its whole
 *      range or the whole PR (when every finding was answered "stays, because…"). A clean merge
 *      is not new work.
 *   3. An owner comment that looks like a marker but is not exactly one blocks
 *      until one later review covers the whole PR. So does a review with
 *      findings whose range is not in the PR's history (mistyped, or rebased
 *      away): nothing else shows its findings were looked at.
 *   4. A clean review whose range is not in the PR's history counts for nothing.
 *
 * Every role posts as the owner's account, so a marker cannot prove who wrote
 * it. It is a rule on trust, kept by the pr-review skill's fresh reviewer.
 */

const MARKER = /^Claude review: ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}) — (?:(clean)|1 finding|([2-9]|[1-9]\d+) findings)$/;
const CLAIM = /^[^a-z0-9>]*(?:\d+\. )?claude\s+(?:code\s+)?review(?:ed)?\b(?:\W*:|.*[0-9a-f]{6,40}\.\.)/i;
// Looser wording counts only from a session (footer): the owner may write it as prose.
const SESSION_CLAIM = /^[^a-z0-9>]*(?:\d+\. )?claude\s+(?:code\s+)?review(?:ed)?\b(?:\W*$|\W*[—–-]|.*\b(?:findings?|clean)\b)/i;
const FOOTER = /^(?!\s*>).*Generated with \[Claude Code\]\(https:\/\/claude\.(?:ai|com)\//m;

export const THREADS_QUERY = 'query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved comments(first:1){nodes{url}}}}}}}';
const FETCH_FLAGS = ['-q', '--no-write-fetch-head', '--refmap=', '--unshallow', 'origin'];

/** bin/pr-ready starts every process through this: only these exact reads run. */
export function assertReadOnly(cmd, args) {
  const [first, ...rest] = args;
  let ok = false;
  if (cmd === 'git' && first === 'fetch') {
    ok = rest.every(a => FETCH_FLAGS.includes(a) || /^refs\/(?:pull\/\d+\/head|heads\/main)$/.test(a));
  } else if (cmd === 'git') {
    ok = ['cat-file', 'merge-base', 'merge-tree', 'rev-list', 'rev-parse'].includes(first);
  } else if (cmd === 'gh' && first === 'api') {
    ok = (rest.length === 3 && rest[0] === '-X' && rest[1] === 'GET' && rest[2].startsWith('repos/'))
      || (rest.length === 9 && rest[0] === 'graphql' && [1, 3, 5].every(i => rest[i] === '-f') && rest[7] === '-F'
        && rest[2] === `query=${THREADS_QUERY}` && /^o=[\w.-]+$/.test(rest[4]) && /^n=[\w.-]+$/.test(rest[6]) && /^p=\d+$/.test(rest[8]));
  }
  if (!ok) throw new Error(`not a read: ${cmd} ${args.join(' ')}`);
}

/** Returns null (not a review), {malformed} or a review. */
export function parseReview(comment) {
  if (comment.author_association !== 'OWNER' || comment.user?.type === 'Bot') return null;
  const body = comment.body || '';
  const opening = body.trimStart().split('\n')[0];
  if (!CLAIM.test(opening) && !(FOOTER.test(body) && SESSION_CLAIM.test(opening))) return null;
  const match = body.split('\n')[0].trimEnd().match(MARKER);
  const at = { url: comment.html_url, shas: opening.match(/\b[0-9a-f]{7,40}\b/g) || [] };
  if (!match) return { ...at, malformed: 'first line is not exactly a marker' };
  if (!FOOTER.test(body)) return { ...at, malformed: 'no Claude Code footer' };
  return { ...at, base: match[1], end: match[2], clean: Boolean(match[3]) };
}

/**
 * @param {object} o
 * @param {string} o.head full sha
 * @param {string[]} o.commits full shas of main..head, oldest first
 * @param {Set<string>} o.cleanMerges commits that need no review
 * @param {object[]} o.comments issue comments, oldest first
 * @param {(sha: string) => string|null} o.resolve short sha to full, or null
 * @param {(a: string, b: string) => boolean} o.isAncestor a is b, or is an ancestor of b
 * @returns {string[]} reasons it is not reviewed; empty means reviewed
 */
export function reviewReasons({ head, commits, cleanMerges, comments, resolve, isAncestor }) {
  if (commits.length === 0) return ['no commits on this PR'];
  const reviews = [];
  const malformed = [];
  comments.forEach((comment, order) => {
    const review = parseReview(comment);
    if (!review) return;
    if (review.malformed) {
      malformed.push({ ...review, order });
      return;
    }
    const base = resolve(review.base);
    const end = resolve(review.end);
    if (!base || !end || base === end || !isAncestor(base, end) || !isAncestor(end, head)) {
      if (!review.clean) malformed.push({ ...review, malformed: 'findings on a range not in this PR', order });
      return;
    }
    reviews.push({ ...review, base, end, order });
  });

  const work = commits.filter(sha => !cleanMerges.has(sha));
  const inRange = (sha, r) => isAncestor(sha, r.end) && !isAncestor(sha, r.base);
  // The whole PR as it stood at that review: later pushes do not undo it.
  const coversAll = r => work.every(sha => !isAncestor(sha, r.end) || inRange(sha, r))
    && reviews.every(other => other.order >= r.order || isAncestor(other.end, r.end));
  const reasons = [];
  for (const bad of malformed) {
    // The review that clears it must reach every commit it names. If one cannot
    // be found, or none is in this PR, it must reach the head.
    const named = bad.shas.map(resolve);
    const inPr = named.filter(sha => commits.includes(sha));
    const bounds = inPr.length && !named.includes(null) ? inPr : [head];
    const clears = r => r.order > bad.order && coversAll(r)
      && work.every(sha => !bounds.some(b => isAncestor(sha, b)) || isAncestor(sha, r.end));
    if (!reviews.some(clears)) {
      reasons.push(`malformed review marker (${bad.malformed}): ${bad.url}`);
    }
  }

  const covered = sha => reviews.some(r => inRange(sha, r));
  const missing = work.filter(sha => !covered(sha));
  if (reviews.length === 0 && missing.length > 0) {
    reasons.push('no Claude review');
  } else if (missing.length > 0) {
    reasons.push(`commits not Claude-reviewed: ${missing.map(s => s.slice(0, 8)).join(', ')}`);
  }

  for (const r of reviews) {
    if (r.clean) continue;
    const settled = reviews.some(later => {
      if (later.order <= r.order || !isAncestor(r.end, later.end)) return false;
      const newWork = work.some(sha => isAncestor(sha, later.end) && !isAncestor(sha, r.end));
      return coversAll(later) || isAncestor(later.base, newWork ? r.end : r.base);
    });
    if (!settled) reasons.push(`findings with no later review of their fixes: ${r.url}`);
  }
  return reasons;
}

/** Newest run per check name; a required check that is absent is a wait. */
export function checkReasons(runs, statuses, required) {
  const newest = new Map();
  for (const run of runs) {
    const seen = newest.get(run.name);
    if (!seen || run.id > seen.id) newest.set(run.name, run);
  }
  const failing = [];
  const waiting = [];
  for (const run of newest.values()) {
    if (run.status !== 'completed') waiting.push(`check running: ${run.name}`);
    // A skipped required check never tested anything, so it is not a pass.
    else if (run.conclusion !== 'success' && (required.includes(run.name) || !['neutral', 'skipped'].includes(run.conclusion))) {
      failing.push(`check ${run.conclusion}: ${run.name}`);
    }
  }
  for (const s of statuses) {
    if (s.state === 'pending') waiting.push(`status pending: ${s.context}`);
    else if (s.state !== 'success') failing.push(`status ${s.state}: ${s.context}`);
  }
  for (const name of required) {
    if (!newest.has(name)) waiting.push(`required check not reported yet: ${name}`);
  }
  return { failing, waiting };
}

/** threads: {unresolved: string[]} or null when they could not be read. */
export function verdict({ pr, review, checks, threads, headMoved }) {
  const notReady = [];
  const waiting = [...checks.waiting];
  if (pr.draft) notReady.push('draft');
  notReady.push(...checks.failing, ...review);
  for (const url of threads?.unresolved || []) notReady.push(`unresolved thread: ${url}`);
  if (pr.mergeable_state === 'dirty') notReady.push('conflicts with main');
  else if (pr.mergeable_state === 'behind') notReady.push('behind main, which requires up-to-date branches');
  else if (pr.mergeable == null || pr.mergeable_state === 'unknown') waiting.push('GitHub is computing mergeability');
  // Unreadable threads may be what blocks it, so then this is only reported.
  else if (pr.mergeable_state !== 'clean' && notReady.length === 0 && waiting.length === 0
    && (threads || pr.mergeable_state !== 'blocked')) {
    notReady.push(`merge state: ${pr.mergeable_state}`);
  }
  // Everything above describes the head that was read; if it moved, say only that.
  if (headMoved) return { verdict: 'WAITING', reasons: ['the PR changed while it was being read'] };
  if (notReady.length) return { verdict: 'NOT READY', reasons: [...notReady, ...waiting] };
  if (waiting.length) return { verdict: 'WAITING', reasons: waiting };
  if (!threads) return { verdict: 'UNVERIFIED', reasons: [`review threads could not be read (merge state: ${pr.mergeable_state})`] };
  return { verdict: 'READY', reasons: [] };
}

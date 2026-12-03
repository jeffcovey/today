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
 *      or before its end and ends past it, or re-reviews the same range (when
 *      every finding was answered "stays, because…").
 *   3. An owner comment that looks like a marker but is not exactly one blocks
 *      until a valid review ending at the head is posted after it.
 *   4. A review whose range is not in the PR's history (rebased away) counts
 *      for nothing; the commits that replaced it need their own.
 *
 * Every role posts as the owner's account, so a marker cannot prove who wrote
 * it. It is a rule on trust, kept by the pr-review skill's fresh reviewer.
 */

const MARKER = /^Claude review: ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}) — (?:(clean)|1 finding|([2-9]|[1-9]\d+) findings)$/;
const CLAIM = /^\W*claude review\b(?:\W*[:—–-]|(?:\s+(?:of|for))?\W*[0-9a-f]{6,40}\.\.)/i;
const FOOTER = /Generated with \[Claude Code\]\(https:\/\/claude\.(?:ai|com)\//;

/** Returns null (not a review), {malformed} or a review. */
export function parseReview(comment) {
  if (comment.author_association !== 'OWNER' || comment.user?.type === 'Bot') return null;
  const body = comment.body || '';
  const first = body.split('\n')[0].trimEnd();
  if (!CLAIM.test(first)) return null;
  const match = first.match(MARKER);
  const at = { url: comment.html_url, createdAt: comment.created_at };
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
    if (!base || !end || base === end) return;
    if (!isAncestor(base, end) || !isAncestor(end, head)) return;
    reviews.push({ ...review, base, end, order });
  });

  const reasons = [];
  for (const bad of malformed) {
    if (!reviews.some(r => r.order > bad.order && r.end === head)) {
      reasons.push(`malformed review marker (${bad.malformed}): ${bad.url}`);
    }
  }

  const covered = sha => reviews.some(r => isAncestor(sha, r.end) && !isAncestor(sha, r.base));
  const missing = commits.filter(sha => !cleanMerges.has(sha) && !covered(sha));
  if (reviews.length === 0 && missing.length > 0) {
    reasons.push('no Claude review');
  } else if (missing.length > 0) {
    reasons.push(`commits not Claude-reviewed: ${missing.map(s => s.slice(0, 8)).join(', ')}`);
  }

  for (const r of reviews) {
    if (r.clean) continue;
    const settled = reviews.some(later => {
      if (later.order <= r.order || !isAncestor(r.end, later.end)) return false;
      return later.end === r.end
        ? isAncestor(later.base, r.base)
        : isAncestor(later.base, r.end);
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
  else if (pr.mergeable_state !== 'clean' && notReady.length === 0 && waiting.length === 0 && threads) {
    notReady.push(`merge state: ${pr.mergeable_state}`);
  }
  // Everything above describes the head that was read; if it moved, say only that.
  if (headMoved) return { verdict: 'WAITING', reasons: ['the PR changed while it was being read'] };
  if (notReady.length) return { verdict: 'NOT READY', reasons: [...notReady, ...waiting] };
  if (waiting.length) return { verdict: 'WAITING', reasons: waiting };
  if (!threads) return { verdict: 'UNVERIFIED', reasons: ['review threads could not be read'] };
  return { verdict: 'READY', reasons: [] };
}

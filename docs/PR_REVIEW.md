# Pull request review

Claude reviews and fixes pull requests: first the session that opened one, then
a scheduled pass for anything left. The owner merges.

| Piece | What it does |
| --- | --- |
| [`REVIEW.md`](../REVIEW.md) | What a review looks for |
| `.claude/skills/pr-review` | One review round, by a fresh agent |
| `.claude/skills/pr-pass` | The scheduled run: review, fix, repeat, for PRs no session is working |
| `bin/pr-ready` | Whether a PR is ready; `src/pr-ready.js` defines the rule |

## Life of a PR

1. Open it as ready for review. Drafts are left alone.
2. The session that opened it runs a review round at once (see below); without
   one, the next pass does. A round posts `Claude review: <base>..<head> — …`.
3. The findings, failed checks, conflicts, and threads are fixed or answered (by
   that session, or by a separate fixer agent in the pass), and another round
   reviews those fixes. That follow-up round counts only confirmed findings, so
   the rounds settle.
4. When it is green, up to date, and fully reviewed, it gets the
   `ready-to-merge` label. `bin/pr-ready` is the authority; the label is as old
   as the last pass.
5. The owner merges. If the pass needs a decision first, it comments
   `Claude needs Jeff at <sha>:` and waits for a reply or a push. A handoff
   that only asks whether to review again does not count.

### The session that opens a PR

A session that opens a PR works it to READY itself, without waiting for the
next pass:

1. Label the PR `hands-off`.
2. Run `pr-review` rounds. The reviewer is still a fresh subagent that did not
   write the code.
3. Fix or answer every counted finding, failed check, and conflict, following
   **The fixer's brief** in `.claude/skills/pr-pass/SKILL.md` in full (no
   `--no-verify` or force-push, a test that fails without each fix, a reply to
   every finding, no private data, and the rest), with three exceptions:
   - work where the session already is: its own checkout or worktree. The
     brief's worktree rules (a fresh `mktemp -d` one, "never touch the main
     checkout", "remove the worktree when done") do not apply. Its warning
     about `.claude/worktrees/` does: Jest ignores tests there, so run
     `npm test` and push from somewhere else;
   - where the brief falls back to a `claude/` branch or a `Claude needs Jeff`
     handoff, stop and tell the user instead;
   - the `hands-off` label you placed in this session is not a reason to stop.
     A head that is not your last push is: someone else is working on the PR,
     so stop, leave the label on, and tell the user. If you cannot tell whose
     label or push it is (a resumed session, say), treat it as someone else's.
4. Repeat until `bin/pr-ready <N>` says READY, then remove `hands-off`.

A session that stops before READY for any other reason removes the label too, so
the pass can carry on from there. A session that dies first (a crash, a full context, a closed
window) leaves the label behind, and the pass skips the PR from then on. Find
such PRs with `gh pr list --label hands-off`, and remove the label to hand one
back.

The `ready-to-merge` label comes from the pass, not the session. The pass leaves
alone a PR pushed to or commented on by `jeffcovey` in the last 30 minutes, and
sessions push and comment as that account, so the label arrives with the first
pass at least 30 minutes after the session's last push or comment.

The `hands-off` label is what keeps a session and the pass from fixing the same
findings twice: the pass leaves the PR alone, and takes `ready-to-merge` off it,
since the new commits are not reviewed. Label a PR `hands-off` whenever you work
on it yourself, and remove the label after. Only PRs by the owner, and
Dependabot's, are worked on.

## Setting up the Routine

Create one Routine at <https://claude.ai/code/routines>:

- **Repository:** `jeffcovey/today`, with unrestricted branch pushes allowed.
  Without that, a run may push only to `claude/` branches, and a push to
  another branch is refused by GitHub, the session's git proxy, or the
  Routine's branch restriction. GitHub's refusal for branch protection or
  permissions comes as `remote:` text and counts as such a refusal; a refusal
  by the proxy or the branch restriction counts only when its output names the
  branch or ref as the reason. An error is the proxy's only when the output has
  `[agent-proxy]` lines, which appear only when the push runs in the
  foreground with no pipe. The push runs with the longest foreground timeout
  (600000 ms), since the pre-push hook runs the full test suite. A timeout,
  output with neither `[agent-proxy]` lines nor GitHub's `remote:` text, and
  any other proxy failure just
  stops the run's work on that PR, with no comment and no handoff, so a lasting
  one repeats every run and shows only in the run's report. A fix for another branch
  then goes to a `claude/pr-<N>-<first 8 of head sha>-<slug>` branch, and
  the PR is handed to the owner with a `Claude needs Jeff at <sha>:` comment
  naming it, once per head. A merge of `main` refused this way is handed to the
  owner without a branch.
- **Setup script** for its environment: the one below
- **Network access** that reaches GitHub and npm.
- **Schedule:** hourly during the day, such as `23 5-20 * * *` Eastern.
- **Connectors:** none are needed. Remove the rest, since nobody is watching.
- **Prompt:** `Run the pr-pass skill.`

The setup script does not start in the repository, so it has to find it. If it
finds no lockfile, because it ran before the clone or the clone is elsewhere, it
says where it looked and does nothing, and the pass installs dependencies itself.

```bash
#!/bin/bash
roots=("$PWD" /home /workspace)
lock=$(find "${roots[@]}" -maxdepth 3 -path '*/today/package-lock.json' -print -quit 2>/dev/null)
if [ -n "$lock" ]; then
  cd "$(dirname "$lock")" && npm ci
else
  echo "no today/package-lock.json within 3 levels of ${roots[*]}; the pass will run npm ci"
fi
```

Keep the instructions in the skills, where they are reviewed, not in the prompt.
To run a pass by hand, give that prompt to Claude Code in a checkout.

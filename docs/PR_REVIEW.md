# Pull request review

Claude reviews and fixes pull requests on a schedule. The owner merges.

| Piece | What it does |
| --- | --- |
| [`REVIEW.md`](../REVIEW.md) | What a review looks for |
| `.claude/skills/pr-review` | One review round, by a fresh agent |
| `.claude/skills/pr-pass` | The scheduled run: review, fix, repeat |
| `bin/pr-ready` | Whether a PR is ready; `src/pr-ready.js` defines the rule |

## Life of a PR

1. Open it as ready for review. Drafts are left alone.
2. The next pass reviews it and posts `Claude review: <base>..<head> — …`.
3. A separate agent fixes or answers the findings, failed checks, conflicts, and
   threads, and another round reviews those fixes.
4. When it is green, up to date, and fully reviewed, it gets the
   `ready-to-merge` label. `bin/pr-ready` is the authority; the label is as old
   as the last pass.
5. The owner merges. If the pass needs a decision first, it comments
   `Claude needs Jeff at <sha>:` and waits for a reply or a push.

Label a PR `hands-off` to keep the pass away from it. Only PRs by the owner, and
Dependabot's, are worked on.

## Setting up the Routine

Create one Routine at <https://claude.ai/code/routines>:

- **Repository:** `jeffcovey/today`, with unrestricted branch pushes allowed.
  Without that, a run may push only to `claude/` branches and cannot fix others.
- **Setup script** for its environment: `npm ci`
- **Network access** that reaches GitHub and npm.
- **Schedule:** hourly during the day, such as `23 5-20 * * *` Eastern.
- **Connectors:** none are needed. Remove the rest, since nobody is watching.
- **Prompt:** `Run the pr-pass skill.`

Keep the instructions in the skills, where they are reviewed, not in the prompt.
To run a pass by hand, give that prompt to Claude Code in a checkout.

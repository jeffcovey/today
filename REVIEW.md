# Review doctrine

What a Claude review of a pull request here looks for. The reviewer is a fresh
agent that did not write the code, launched by the `pr-review` skill
(`.claude/skills/pr-review/SKILL.md`). Rules are numbered so a finding can cite
one ("R4"). The PRs named are where a review caught that kind of bug.

## Posture

You did not write this code, so argue against it.

- **What breaks it?** Empty, missing, malformed, or Unicode input; the first
  run; a retry; two requests at once; a stale tab.
- **What did the author assume and not test?** A test that passes with the code
  deleted proves nothing. Nor does a negative assertion on an empty result.
- **What else reads this?** CLI, web, MCP, scheduler, vault watcher, and plugins
  often share one function.
- **When it cannot tell, does it fail safely?** (R7)

Report what you can show, each finding with `file:line`, the rule if any, what
goes wrong, and a verdict: **confirmed** (traced to a failing input, or run) or
**plausible** (reasoned, not shown). Skip matters of taste, what a required
check already enforces, and problems the PR neither introduced nor made worse.

## Rules

**R1. One concern per PR.** If the owner could want one part and not another, it
is two PRs. Code, its tests, and its docs are one concern.

**R2. Code and its docs move together.** `README.md`, `docs/`,
`plugins/README.md`, each `plugin.toml`, and `src/plugin-schemas.js` describe
behavior. Grep for the old wording; `scripts/check-docs` checks only plugin
types.

**R3. This repository is public, and its user's data is private.** Nothing
personal in code, fixtures, commits, PR text, or review comments: no names,
addresses, guests, finances, health, vault text, domains, or project names
(#684). Invent fixture data. No secrets or secret-bearing paths. Temporary
copies of private data are removed on every path, including failure (#758).

**R4. Configured paths and time zone, not the server's.** Dates come from the
user's configured time zone, not `getMonth()`, `new Date(offsetless)`, or
SQLite's `DATE('now')`, which is UTC (#721, #734, #746, #758). A shape check
is not date validation: `2026-13-01` passes one (#759). Vault paths come from
the configured vault or `VAULT_PATH`, never a literal `vault/` (#732).

**R5. Sync contracts hold** (`plugins/README.md`). `READ_ONLY` writes nothing
outside the cache (#753). Incremental reads account for deleted and renamed
files (#754). A partial or failed read must not replace good rows (#753).
IDs are unique across sources and accounts (#758, #759).

**R6. Vault files are the only copy.** Writes are atomic and locked where others
write too (`src/fs-atomic.js`, `src/file-lock.js`). No path may lose a user's
text: check each failure after a move, delete, stash, or merge (#729, #755).
Retries and repeated clicks must not duplicate or overwrite (#746).

**R7. Fail safely and say so.** No success result when work was skipped (#729),
no silent truncation (#759), no swallowed error that then deletes (#755).
`process.exit()` skips `finally` (#758).

**R8. Untrusted strings.** Filenames, titles, email, calendar text, and request
bodies reach HTML, shells, SQL, and git. Escape for the context, including `&`
in attributes (#760). Pass argument arrays rather than shell strings (#756).
Git treats names as pathspecs and quotes non-ASCII ones (#755). Resolve symlinks
before a containment check (#732, #755).

**R9. Anything that executes or writes over HTTP needs authorization and an
origin check.** A GET must not run a command or change state (#756). Compare
secrets by equal byte length (#755). MCP writes keep the safeguards in
`src/mcp-safeguards.js`; TRMNL access stays read-only.

**R10. Web UI.** Check both themes with palette tokens, large text sizes (#741),
touch, deferred blocks (#727, #737), reconnects, and repeated clicks while a
request is pending (#760). Browser storage may be unreadable or unwritable
(#748).

**R11. Numbers mean what they say.** Don't add readings, mix units, average only
active days, or mix accounts and transfers (#750, #759).

**R12. Migrations and dependencies.** A migration works on an existing database
and an empty one. A major bump is read against its changelog and our calls, and
keeps Node 22 working (`package.json` engines).

**R13. Review and automation gates.** A change to `bin/pr-ready`,
`src/pr-ready.js`, the `pr-*` skills, or workflows must not loosen who may mark
a PR reviewed, who may merge, or what an unattended run may execute.

# Architecture

This document gives new contributors a map of how Today is put together. It is based on the current code in `src/`, `bin/`, `plugins/`, `config/`, and `deploy/`.

## System architecture diagram

```mermaid
flowchart LR
  subgraph Inputs["External inputs"]
    Services["Calendars, email, issue trackers,\nhealth sources, task systems"]
    Vault["Vault markdown files"]
    Mobile["Mobile capture apps"]
  end

  subgraph Runtime["Today runtime"]
    CLI["CLI entry points\nbin/today, bin/plugins, bin/*"]
    Loader["Plugin loader\nsrc/plugin-loader.js"]
    Watcher["Vault watcher\nsrc/vault-watcher.js"]
    Scheduler["Scheduler\nsrc/scheduler.js"]
    Web["Web server\nsrc/web-server.js"]
    Inbox["Inbox API\nsrc/inbox-api.js"]
    MCP["MCP server\nsrc/mcp-server.js"]
    AI["AI providers\nsrc/ai-provider.js,\nsrc/ai-chat/"]
    DB[("SQLite cache\n.data/today.db")]
    Cache[("Context + HTML caches\n.data/*")]
  end

  subgraph Outputs["Outputs"]
    Browser["Browser UI"]
    Suggestions["CLI advice, summaries,\nsearch, auto-tagging"]
    SourceWrites["Plugin writes back to\nsource systems or vault files"]
  end

  Services --> Loader
  Vault --> Loader
  Mobile --> Inbox --> Vault
  CLI --> Loader
  CLI --> AI
  Scheduler --> Loader
  Watcher --> Loader
  Loader --> DB
  Loader --> SourceWrites
  DB --> AI
  DB --> Web
  Cache --> Web
  Web --> Browser
  Web --> AI
  MCP --> AI
  AI --> Suggestions
```

## High-level component model

Today has four main layers:

1. **Ingress and sync**: plugins read from external systems or vault files and normalize the results.
2. **Local cache and file storage**: plugin-backed data is cached in SQLite, while the vault remains file-based.
3. **User-facing interfaces**: the CLI, web server, inbox API, and MCP server expose the system.
4. **Automation and AI**: the scheduler, vault watcher, and AI integrations keep data fresh and generate output.

## Data flow

### Primary flow

```mermaid
flowchart TD
  A["External source or vault file"] --> B["Plugin read command"]
  B --> C["Validation against plugin schema"]
  C --> D["SQLite cache tables"]
  D --> E["Context gathering / search / web views"]
  E --> F["AI prompt assembly"]
  F --> G["User response or automated action"]
  G --> H["Plugin write command or vault file update"]
```

### What happens during a sync

1. `src/plugin-loader.js` discovers enabled plugin sources from `config.toml`.
2. Each plugin's `read` command is executed with environment such as `PLUGIN_CONFIG`, `SOURCE_ID`, and `LAST_SYNC_TIME`.
3. Results are validated against `src/plugin-schemas.js`.
4. Rows are written into the plugin's table in `.data/today.db`.
5. `sync_metadata` is updated with timestamps, row counts, and incremental state.
6. Consumers such as `bin/today`, the web server, task queries, or auto-tagging read from the cache.
7. When a feature changes source-of-truth files, write commands or atomic file writes update the vault or upstream service, then later syncs pull the new state back into SQLite.

### Important data ownership rule

The SQLite database is a **cache**, not the source of truth. Plugin authors should write changes back to the original system or vault file, not directly treat SQLite as the permanent store.

## Database schema

### Schema source of truth

- `src/plugin-schemas.js` defines plugin-backed tables and field validation.
- `src/migrations.js` converts those definitions into migrations and adds system tables.
- `src/database-service.js` opens `.data/today.db` in WAL mode and exposes the shared database singleton.

### Database schema diagram

```mermaid
erDiagram
  sync_metadata {
    text source PK
    datetime last_synced_at
    text last_sync_files
    integer entries_count
    text extra_data
    datetime sync_locked_at
    text sync_locked_by
  }
  schema_version {
    integer version PK
    datetime applied_at
    text description
  }
  vault_files {
    text id PK
    text source
    text path
    text checksum
    integer mtime_ms
    text title
  }
  context_cache {
    text cache_key PK
    text content
    datetime created_at
  }
  time_logs {
    text id PK
    text source
    datetime start_time
    datetime end_time
    integer duration_minutes
  }
  diary {
    text id PK
    text source
    datetime date
    text text
  }
  issues {
    text id PK
    text source
    text title
    text state
    datetime opened_at
  }
  events {
    text id PK
    text source
    text title
    datetime start_date
    datetime end_date
  }
  tasks {
    text id PK
    text source
    text title
    text status
    date due_date
  }
  habits {
    text id PK
    text source
    text habit_id
    date date
    text status
  }
  email {
    text id PK
    text source
    text from_address
    text subject
    datetime date
  }
  projects {
    text id PK
    text source
    text title
    text status
    integer progress
  }
  health_metrics {
    text id PK
    text source
    date date
    text metric_name
    real value
  }
  financial_transactions {
    text id PK
    text source
    date date
    text account
    real amount
  }
  contacts {
    text id PK
    text source
    text full_name
    text primary_email
    text birthday
  }
```

### Plugin-backed tables

All plugin-backed tables include a `source` column so multiple configured sources can coexist without collisions.

| Plugin type | Table | Main fields |
|---|---|---|
| Time logs | `time_logs` | `start_time`, `end_time`, `duration_minutes`, `description` |
| Diary | `diary` | `date`, `text`, `metadata` |
| Issues | `issues` | `title`, `state`, `opened_at`, `url`, `metadata` |
| Events | `events` | `calendar_name`, `title`, `start_date`, `end_date`, `location` |
| Tasks | `tasks` | `title`, `status`, `priority`, `due_date`, `metadata` |
| Habits | `habits` | `habit_id`, `date`, `status`, `value`, `metadata` |
| Email | `email` | `from_address`, `subject`, `date`, `snippet`, `attachments` |
| Projects | `projects` | `title`, `status`, `topic`, `progress`, `attention_score` |
| Health | `health_metrics` | `date`, `metric_name`, `value`, `units`, `metadata` |
| Finance | `financial_transactions` | `date`, `account`, `payee`, `category`, `amount` |
| Contacts | `contacts` | `full_name`, `organization`, `primary_email`, `birthday` |
| Recipes | `recipes` | `title`, `categories`, `total_time_minutes`, `ingredients`, `calories` |

### System tables

| Table | Purpose |
|---|---|
| `schema_version` | Tracks applied migrations |
| `sync_metadata` | Tracks per-source sync timing, file lists, row counts, locks, and incremental state |
| `vault_files` | Stores checksums and metadata for content-aware vault change tracking |
| `context_cache` | Caches assembled AI context |

## Sync mechanisms

Today has more than one sync path because it manages both file-based data and external service data.

### 1. Scheduled plugin sync

- Implemented in `src/scheduler.js`
- Usually runs `bin/plugins sync` every 10 minutes
- Also runs built-in maintenance jobs such as markdown prerendering and health checks
- Uses jitter and in-flight job suppression to avoid overlapping expensive runs

This is the main way external systems are refreshed into the SQLite cache.

### 2. Vault watcher sync

- Implemented in `src/vault-watcher.js`
- Uses `chokidar` to watch the configured vault directory
- Maps changed files back to interested plugin sources
- Debounces bursts of edits, then performs targeted sync for affected sources only
- Excludes expensive or self-generating plugins such as `markdown-plans` to avoid feedback loops

This keeps file-backed plugins responsive without waiting for the next scheduler tick.

### 3. Working-tree sync

This is outside Today itself. The project expects users to sync the `vault/` directory with a file replication tool such as Syncthing, Unison, iCloud, Dropbox, or similar. That layer moves raw file changes between devices.

### 4. Committed-state sync

Also outside Today itself. Users manage `git pull`/`git push` for the vault repository separately from file replication. This shares commit history rather than unstaged file contents.

### 5. Sync safety

- `sync_metadata` stores per-source sync state and lock information. Read-time syncs (`ensureSyncForType`) use each source's own `last_synced_at` to decide whether it is stale.
- `src/db-health.js` can recreate the cache when corruption is detected because the data can be re-synced.
- `SYNC_DISABLED` prevents sync commands from running when the repository is in a state that risks data loss.
- `src/fs-atomic.js` is used for atomic file writes and compare-and-swap style updates.

## Deployment architecture

### Local deployment

Local deployments use the root `docker-compose.yml` and can enable these services:

- `scheduler`
- `vault-web`
- `vault-watcher`
- `inbox-api`
- `unison-sync`
- optional `ollama`

The project directory is bind-mounted into the container, `.data/` and cache directories persist across restarts, and `~/.ssh` can be mounted read-only for git operations.

### Remote deployment

Remote deployments are driven by `bin/deploy` and code in `src/deploy/`.

Typical shape:

1. Local `config.toml` is used as the source of deployment configuration.
2. `bin/deploy <name> setup` provisions the server.
3. Service units from `config/services/` run long-lived processes such as the scheduler, web server, and watcher.
4. Deployment commands run migrations and restart only the configured services.

### Deployment diagram

```mermaid
flowchart LR
  Dev["Local repo + config.toml"] --> Deploy["bin/deploy"]
  Deploy --> Remote["Remote host or local compose runtime"]
  Remote --> SchedulerSvc["scheduler"]
  Remote --> WebSvc["vault-web"]
  Remote --> WatcherSvc["vault-watcher"]
  Remote --> InboxSvc["inbox-api"]
  Remote --> UnisonSvc["unison-sync (optional)"]
  SchedulerSvc --> DB2[(".data/today.db")]
  WebSvc --> DB2
  WatcherSvc --> DB2
```

## File structure

```text
bin/         CLI entry points for users, automation, and deploy flows
src/         Application code: plugin loader, web server, scheduler, AI, deploy logic
src/web/     HTML templates and web UI helpers
plugins/     Built-in plugin implementations and plugin author docs
docs/        Contributor and user documentation
config/      Service templates and operational config files
deploy/      Deployment-specific Docker assets
test/        Jest test suite
skeleton/    Example or bootstrapped files copied into new setups
scripts/     Helper scripts, including inbox/mobile examples
vendor/      Local packages that package.json installs from
tmp/         Local runtime scratch space
```

### Important paths for contributors

| Path | Why it matters |
|---|---|
| `bin/today` | Main CLI entry point |
| `src/plugin-loader.js` | Plugin discovery, sync orchestration, validation |
| `src/plugin-schemas.js` | Central data model definition |
| `src/migrations.js` | Database migration generation and system tables |
| `src/database-service.js` | Shared SQLite access |
| `src/web-server.js` | Main browser-facing application |
| `src/inbox-api.js` | Small REST API for mobile uploads |
| `src/scheduler.js` | Scheduled job orchestration |
| `src/vault-watcher.js` | Real-time vault-driven sync |
| `src/deploy/` | Provisioning and deploy commands |
| `plugins/README.md` | Plugin author guide |

## API documentation

Today exposes several interfaces, not just one REST API.

### CLI API

The primary user interface is the CLI in `bin/`. Important entry points include:

- `bin/today`: interactive or one-shot AI sessions
- `bin/plugins`: plugin management and sync
- `bin/deploy`: deployment management
- `bin/context`, `bin/tasks`, `bin/calendar`, `bin/diary`, `bin/track`: type-specific accessors

### Web server HTTP surface

`src/web-server.js` is the main browser-facing server. It uses Express with session-backed authentication stored in SQLite.

| Area | Routes | Notes |
|---|---|---|
| Auth | `GET/POST /auth/login`, `GET /auth/logout` | Session-based login |
| Cache admin | `GET /_cache/status`, `POST /_cache/clear`, `POST /_cache/warm` | Cache inspection and warming |
| Git UI | `GET /_git`, `GET /_git/diff`, `POST /_git/*` | Browser workflows for staging, commit, pull, push, discard |
| Console | `GET /_console`, `WS /_console/socket`, `GET /_console/vendor/*` | Browser shell on the server (xterm.js over a node-pty PTY, cwd = the checkout); opt-in via `[console] enabled = true` |
| AI editing/chat | `POST /ai-edit/*path`, `POST /ai-chat/*path`, `POST /ai-chat-stream/*path`, `POST /ai-chat-directory/*path` | AI-assisted file and directory workflows |
| Conversation storage | `GET/PUT/DELETE /api/ai-chat/conversations/*path` | Persist browser chat threads |
| Search and editing | `GET /search`, `GET /edit/*path`, `POST /toggle-checkbox/*path` | Vault navigation and editing |
| Tasks and timers | `POST /task/toggle`, `POST /task/edit`, `POST /api/track/start`, `POST /api/track/stop`, `POST /api/task-timer/*`, `POST /api/pomodoro/*` | Interactive task and time tracking |
| Document views | `GET /`, `GET /*path`, `GET /task/*taskId` | Render vault content and task detail pages |

### Inbox API

`src/inbox-api.js` exposes a small REST API for quick capture.

| Method | Route | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | none | Health check |
| `POST` | `/inbox/upload` | `X-API-Key` or `api_key` | Upload plain text or JSON content into `vault/inbox/` |
| `GET` | `/inbox/list` | `X-API-Key` or `api_key` | List uploaded inbox markdown files |

### TRMNL access

[TRMNL](https://usetrmnl.com)'s servers fetch URLs but can't log in. So a `GET` or `HEAD` for `/trmnl/<TRMNL_TOKEN>/<path>` is served as `/<path>`, read-only, as if logged in (`src/trmnl-access.js`): for example `/trmnl/<token>/now?embed`, `/trmnl/<token>/tasks/today?embed` or `/trmnl/<token>/graphs/weight.svg`. Other methods, a wrong token, and the web console and login pages get a 404.

It's off until `.env` has a `TRMNL_TOKEN` of at least 24 characters: `npx dotenvx set TRMNL_TOKEN "$(openssl rand -hex 24)"`. Expose only `/trmnl/` publicly (for example on a Tailscale Funnel node). The token is the only protection and gives read access to the whole vault, so treat its URLs as secrets, and change the token to revoke them.

### MCP server

`src/mcp-server.js` exposes tools, resources and prompts for Model Context Protocol clients so IDE or agent workflows can interact with Today using the same underlying runtime. It is served two ways:

- `bin/mcp-server` — stdio, for a client on the same machine (Claude Desktop, Claude Code).
- `POST/GET/DELETE /mcp` on the web server (`src/web-mcp.js`) — Streamable HTTP, for remote clients such as claude.ai custom connectors. Off unless `config.toml` has `[mcp] enabled = true`. Every request needs `Authorization: Bearer <MCP_TOKEN>`; the token is generated into `.env` the first time the web server starts with the section enabled (`npx dotenvx get MCP_TOKEN` prints it). `read_only = true` hides and refuses the writing tools (`create_task`, `complete_task`, `create_event`, `start_timer`, `stop_timer`, `sync_data`). Sessions are held in memory and dropped after an hour idle.

Tools are built into `src/mcp-server.js` or defined in modules under `src/mcp-tools/`, which are discovered from the directory (see `src/mcp-tools/index.js` for the module shape). Each tool has a kind, enforced by the server (`src/mcp-safeguards.js`):

- `read` changes nothing.
- `write` is a vault change that is easy to undo. Hidden and refused when `read_only = true`.
- `destructive` deletes or moves data, rewrites in bulk, or writes to an outside service such as Google Calendar updates, contacts or YNAB. Hidden and refused unless `[mcp] allow_destructive = true`, and always refused on a read-only connection.

Before a read tool answers, the server syncs the type's stale sources (`syncForRead` in `src/mcp-reads.js`, run in `src/read-sync-worker.js`). Staleness is per source: each enabled source is judged by its own `sync_metadata` row against the type's `staleMinutes`, and only the sources that are due are synced. A read that answers before they finish says which sources are still due and when each last synced. That sync is read-only: no write hooks run, and the readers run with `READ_ONLY=true`, so they report the vault as it stands and write nothing (see `plugins/README.md`). Hooks a read-only sync skipped stay owed (`write_hooks_pending`, and `auto_tag_pending` for the auto-tagger, which a `skipAutoTag` sync also leaves owed) until the next writable sync of the source that runs them. `sync_data` is the full sync, hooks and all.

Tools that take a task, event or contact ID require the item's `title` (a contact's `name`) and refuse when it doesn't match. Batch tools take `dry_run`, on by default. Every `write` and `destructive` call, including refused ones, is appended to `<vault>/logs/mcp-writes/YYYY-MM-DD.md`; `[mcp] write_log = "other/dir"` moves it and `write_log = false` turns it off.

- `src/mcp-tools/day-reads.js` (read): `get_plan` (a day, week, month, quarter or year plan file), `timer_status`, `list_time_entries`, `habits_today`, `list_issues` and `search_tasks`, mirroring `bin/track`, `bin/habits`, `bin/issues` and `bin/tasks`.
- `src/mcp-tools/task-writes.js` (write): `postpone_task` and `update_task`. Each rewrites one line of a markdown task file (`src/task-postpone.js`, `src/task-line-edit.js`), checked against the task's title and the synced line, under the file's lock (`src/file-lock.js`), then re-reads that file with `syncPluginSource`'s `skipWriteHooks`, so no auto-archive, dating, stage or priority hook runs.

Read tools that mirror everyday `bin/` commands, each listed only when a plugin of its type is enabled and each reading the synced tables after the same bounded freshen-before-read (`syncForRead`) the built-in reads use; the tools themselves make no live calls to IMAP or YNAB:

- `src/mcp-tools/email.js`: `list_emails`, `search_email`, `get_email` (the `email` table; `get_email` caps the body and says when it hasn't been synced).
- `src/mcp-tools/contacts.js`: `upcoming_birthdays`, `search_contacts`.
- `src/mcp-tools/diary.js`: `list_diary` (today, a date, `week`, `recent`, `on_this_day`, or a text search).
- `src/mcp-tools/health-habits.js`: `health_today`, `health_summary`, `habit_streaks`, `habit_history`.
- `src/mcp-tools/finance-reads.js`: `finance_overview` (`accounts`, `upcoming`, `recent`, `budget`), `uncategorized_transactions`.

Day-to-day write tools (issue #686):

- `src/mcp-tools/diary-writes.js`: `add_diary_entry` (write), like `bin/diary add`, through `src/diary-add.js`.
- `src/mcp-tools/timer-writes.js`: `restart_timer` and `add_time_entry` (write), like `bin/track restart` and `bin/track add`.
- `src/mcp-tools/role-replies.js`: `reply_to_role` (write), the web plan's role reply form; takes only the user's own words.
- `src/mcp-tools/duet-notes.js`: `add_duet_note` (write), a timestamped note in the Claude Duet block of today's plan, in the assistant's words (see [ROLE_AGENTS.md](ROLE_AGENTS.md)).
- `src/mcp-tools/calendar-writes.js`: `update_event` and `delete_event` (destructive), like `bin/calendar update` and `delete`; writable calendars only.
- `src/mcp-tools/contact-writes.js`: `edit_contact` (destructive), like `bin/contacts edit`; changes only the fields given, in the address book the contact came from. A dry run reads the card as it is now and writes nothing. The write log keeps the old values whole.
- `src/mcp-tools/finance-writes.js`: `categorize_transaction` (destructive), like `bin/finance categorize`; writes to YNAB.
- `src/mcp-tools/vault-files.js`: `list_vault_files` and `read_vault_file` (read), for files of any type, `create_vault_file` and `edit_vault_file` (write), for one Markdown file in the vault at a time, and `save_vault_file` (write), for a file of any type. Paths are checked with symlinks resolved, and hidden files and folders are off limits, as is changing the write log. A create never overwrites, and an edit replaces one exact piece of text, which the write log keeps whole. Neither may add what the web view would run, most HTML, or an address in `<...>`, and role blocks can't be changed (`src/vault-text-risks.js`). Nothing is deleted, moved or committed.
  - `save_vault_file` doesn't take a file's bytes, which a model can't type out. It gets the path, the size and the SHA-256, and answers with a one-time address, `/mcp/upload/<token>` on the web server (`src/vault-uploads.js`), that the client sends the file to: a `PUT` from its shell, or the page that the address shows in a browser. The address works for 30 minutes and until the file is saved, needs no login, and takes only the file with that size and SHA-256 for that path. The bytes wait in `.data/vault-uploads/` until they are checked. A text can be given in the call instead. Any type is taken. Markdown is held to what `create_vault_file` allows, and so is a `.txt` in the inbox, whose text ends up in Markdown. Nothing goes into `scripts/` or the `scripts_directory` of `user-scripts`, whose files Today runs, or into a `node_modules` or as a `package.json` above those folders, which change what they load. Nor can it be Today's own config file, `today/neomuttrc` or an `email-rules.toml` in the app directory or at the top of the vault, settings that Today acts on. All this holds, too, for names that `icloud-conflict-cleanup` would turn into such a one, like `package 2.json`, and no new name can have the `.sync-conflict-…` part that `resilio-conflict-cleanup` takes out of paths. Files have no size limit of Today's own; a proxy in front of it may have one (nginx: `client_max_body_size`, 1 MB unless set), and Node cuts off a request after 5 minutes. Whatever makes `/mcp` public has to pass on the paths below it too. A client in a sandbox needs Today's host among the hosts it may reach, unless it sends the file from a browser.
  - Reading goes by what a file holds, not by its name (`src/vault-files/kind.js` has the few exceptions). Text comes as it is. Word, Excel, PowerPoint and OpenDocument files and e-books come as their text, spreadsheets as CSV. A PDF comes as each page's text, plus a picture of a page with little or no text (a scan) or of every page with `as_images`. Pictures (HEIC and TIFF too) come as pictures, at most 2000 pixels on their long edge, and a see-through one twice, on white and on black. Of any other type, the readable text in it comes, with a note that it is only that. Sound and video are listed but refused, because MCP clients take only text and pictures from a tool.
  - A path can go on inside an archive (zip, tar, 7z, RAR and whatever else 7-Zip opens), and in an archive in it: `inbox/letters.zip/2019/june.pdf`. `list_vault_files` takes an archive as the folder, and Office files and e-books that are zips, too. What is hidden outside an archive is hidden in one.
  - A text file that isn't Markdown and holds a private key (PEM, OpenPGP, SSH2 or PuTTY) is refused, as is the config file (but not a copy of it) while `[mcp] profile_fields` limits what is shared.
  - A file can be of any size. Limits are on replies, for what MCP clients take: 100 KB of text and 800 KB of pictures, with a note of where to read on. A reply says when a part is missing, or when the archive a file is in is damaged.
  - All but text files under 1 MB are read by `src/vault-files/worker.js` in a child process that gets the open file and none of the server's environment. It is stopped after 90 seconds, unpacks nothing that takes up more than 1 GB, and is the first to go when memory runs out. It hands over a document's pages as they are read, so a page that never ends costs only itself. The formats are read by pdf.js, cheerio, `@napi-rs/canvas`, `7z-wasm`, `@e965/xlsx` (SheetJS, whose own npm package is an old one with known holes), `word-extractor` (for `.doc`), `heic-decode` and `utif2`, each loaded only when a file needs it.

Callers get the same guidance `bin/today` gives its own AI (`src/mcp-guidance.js`):

- Each tool's description carries its plugin type's description, the enabled sources, and the user's `ai_instructions` for each source. Types without a tool of their own go on `query_database`.
- The server's `instructions`, sent at initialize, carry the configured time zone, the user's top-level `[ai] ai_instructions`, and the allowed profile fields.
- The `get_context` tool returns all of that plus the current time and live context-plugin output, the same plugins `bin/context show` runs. Each plugin runs in its own process group in the user's configured time zone. The weather plugin is left out when `profile_fields` is set and doesn't list `location`, and nothing runs on a read-only connection, because the plans plugin writes plan files even in context-only mode.

The whole profile goes out: every key in `[profile]` (email and birthdate included) plus the top-level `location`. `[mcp] profile_fields` is optional; when set, it narrows what goes out to the fields it lists, for example `profile_fields = ["name", "location", "vocation"]`. Tool descriptions and server instructions are built when a client connects or lists tools, so config edits apply on the next connection; `get_context` always reads the current config.

## Contributor workflow notes

- Prefer editing `src/plugin-schemas.js` when changing plugin-backed data fields.
- Let `src/migrations.js` own schema creation and upgrades.
- Treat `.data/today.db` as disposable cache state.
- When changing sync behavior, check both `src/scheduler.js` and `src/vault-watcher.js`.
- When changing user-visible HTTP behavior, inspect both `src/web-server.js` and the corresponding tests under `test/`.

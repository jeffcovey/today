# Today

`today` pulls in all the information you track or which is flowing into your life, and hands it to an AI that helps you work and play. Any AI provider can be used, allowing whatever mixture of purely-local and cloud-based data sharing makes you comfortable.

## Examples

### Web Interface

![Today Web Interface](docs/images/today.png)

### Command Line Interface

```
$ bin/today --no-sync --non-interactive now
[dotenvx@1.51.1] injecting env (30) from .env
[dotenvx@1.51.1] injecting env (0) from .env
🔍 Checking database health...
📊 Starting focused session: What should I do *right now*?
⚠️  Skipping sync (--no-sync flag provided)
📊 Gathering context...
  ⏳ Time Tracking...
  ⏳ Diary / Journal...
  ⏳ Issues & Tickets...
  ⏳ markdown-plans...
  ⏳ stages...
  ⏳ vault-changes...
  ⏳ weather-context...
  ⏳ Calendar Events...
  ⏳ Tasks...
  ⏳ Habits...
  ⏳ Email...
  ⏳ Projects...
  ⏳ Health Metrics...
✅ Context ready
```

> 🤖 Running in non-interactive mode...
> Based on your current context, here's what you should do right now:
> 
> **Stop the time tracker** - You've been tracking "Answering hosting mail" for 26 minutes, but it sounds like you're done with that task.
> 
> **Wind down for the evening** - It's 7:19 PM and your bedtime is 9:30 PM. Today is an Off Stage (personal time) day, and you've already put in almost 5 hours of tracked work.
> 
> **Immediate priorities for the next 2 hours:**
> 
> 1. **Evening routine** - Your habits show 0/12 steps completed. This includes:
>    - Lock the doors
>    - Finish meal tracking
>    - Start the fasting timer
>    - Take your pills
>    - Journal
> 
> 2. **30 minutes of gentle exercise** - This is on your daily plan and your Exercise habit (30 min) is still pending. A short walk or Apple Fitness+ session would check this off.
> 
> 3. **Read offline** - Your plan calls for 45 minutes between events, and your Read Offline habit shows only 2:45 completed. Even 20-30 minutes before bed would help.
> 
> **Note:** Your daily plan mentioned a Prime Gentlemen Mixer at 10 PM, but that's past your 9:30 PM bedtime. You may have already decided to skip it, or adjusted plans.
> 
> **One quick check:** The healthcheck `newsletter-continuous-catchup` went DOWN today. You might want to glance at that, though it can wait until tomorrow (a Back Stage day) if you prefer to keep tonight personal.
> 
> Want me to stop the time tracker or help with anything specific?

---

Sessions can be interactive conversations or one-off suggestions like the above. You can run `bin/today` to start a session with general advice, or `bin/today "What do I need to do for my trip to St. Louis?"` to work on something particular.

The hope is:

1. It pulls in everything you should know about, so nothing slips through the cracks.
2. From your instructions about your goals and what's important to you, it suggests what to do next — whether it's "work like hell" or "go to the beach".
3. It stays flexible with changing circumstances, helping you get the most out of right now.
4. The more information you pour into it, the more it makes connections and thoughtful suggestions. ("Your diary said you're not getting outside enough. And you're up three pounds, and want to lose weight to take the pressure off your bad hip. Bob emailed about pickleball Friday morning. You wrote back that you couldn't, but the meeting you had then was canceled. Should we tell him you'll be there?")

## Installation

Clone https://github.com/jeffcovey/today/ onto a POSIX system with `npm` installed. Running `bin/today` should run `npm install` if you're missing any dependencies, and should run `bin/today configure` if you haven't set up your profile and plugins. The more information you provide through your profile and plugins, the more tailored advice the AI can provide.

See [Configuration and Environment Variables](docs/CONFIGURATION.md) for `.env`, `dotenvx`, deployment variables, and plugin secret setup.

## Inputs

Your information comes into the system through plugins. They are categorized into several types with matching binaries. Common data types are stored for each (email "From:", event "Location"), with metadata fields for source-specific types.

Plugin types:

- **Context** (`bin/context`): Weather, location, daily plans, day themes, etc.
- **Diary** (`bin/diary`): Day One, Obsidian, Journey, etc.
- **Email** (`bin/email`): Gmail, iCloud Mail, Fastmail, etc.
- **Events** (`bin/calendar`): Google Calendar, Outlook, Airbnb, TripIt, etc.
- **Habits** (`bin/habits`): Streaks, Habitica, Loop Habit Tracker, etc.
- **Health** (`bin/health`): Apple Health, Fitbit, Oura, Garmin, etc.
- **Issues** (`bin/issues`): GitHub, Jira, Linear, Sentry, etc.
- **Projects** (`bin/projects`): GitHub Projects, Notion, Basecamp, etc.
- **Tasks** (`bin/tasks`): Todoist, Things, Reminders, Obsidian, etc.
- **Time Logs** (`bin/track`): Toggl, Clockify, Harvest, RescueTime, etc.
- **Contacts** (`bin/contacts`): Address books, birthdays, contact management.
- **Finance** (`bin/finance`): Budgets, transactions, account balances.
- **Recipes** (`bin/recipes`): A recipe library kept as markdown files in your vault.
- **Utility**: Inbox processing, file cleanup, linting, etc.

You can configure multiple sources for each plugin, for example, for a work Gmail account and a personal Gmail account. You can add instructions for each source to tell the AI something about it ("This is my birthdays calendar. Remind me of these events one week in advance, and then the day of."). *Only some of the above-listed services already have [plugins](plugins/)!* Please share your own where you see a gap you want to fill. The [Plugin README](plugins/README.md) explains how to create plugins. Reach out at https://github.com/jeffcovey/today/discussions to share your work or ideas or to ask questions.

You can manage your plugins with `bin/today configure` (which just calls out to `bin/plugins configure` if you want to go straight there), or edit ./config.toml directly. You can see what will be passed to the AI with `bin/today dry-run`.

---

## Focus Presets

Define reusable focus sessions in `config.toml` for common workflows:

```toml
[focus.inbox]
description = "Process inbox and messages"
instructions = """
Help me process my inbox. Start with highest priority items.
Check Front conversations, then emails, then vault inbox.
"""

[focus.weekly-review]
description = "Weekly planning and review"
instructions = """
Let's do a weekly review. Look at:
1. What I accomplished this week
2. What's carrying over to next week
3. Any projects that need attention
"""
```

Then run with:

```bash
bin/today --focus inbox          # Run specific preset
bin/today --focus                # Show menu to choose preset
bin/today --focus --non-interactive  # Automated preset run
```

---

## Context Profiles

Every session gets context from every enabled plugin type. A context profile
gathers less, for runs that don't need it all, such as the hourly now update.
It leaves out plugin types, and can gather a type with a narrower command than
its default:

```toml
[context_profiles.now]
exclude = ["finance", "contacts", "health"]

[context_profiles.now.commands]
email = "bin/email list -d 1 --unread --limit 25"
issues = "bin/issues open --limit 5"
```

```bash
bin/today --context-profile now --non-interactive "What should I do now?"
```

Use the plugin types that `bin/plugins list` shows as `Type:` (`events`,
`tasks`, `email`, `finance`, ...). `commands` can't set the `context` type,
since its plugins have no single command; leave it out with `exclude` instead.
An unknown profile name, a setting other than `exclude` and `commands`, a
setting of the wrong type, an unknown plugin type, or an empty command is an
error.

No profile is shipped, and the now-updates plugin gathers everything until you
add one and set its `context_profile` setting to the profile's name (for
example `context_profile = "now"`).

---

## Vault & Obsidian

Many file-based plugins look for a "vault" directory and follow some [Obsidian](https://obsidian.md) conventions. The path to the vault can be configured, and defaults to `vault/` under Today's directory. Plugins automatically create their required directories inside the vault when first used.

**Important:** The `vault/` directory is gitignored because it contains personal data. Initialize it as a separate repository or sync it with your preferred solution. Plugins have permission to read and write from the vault. We *strongly suggest* you run `git init` within the vault and monitor its changes to make sure you're happy with any changes `today` makes.

### Today's own files in the vault

A handful of files in the vault belong to Today rather than to you: the
palettes it offers, the quotes on the calm panel, the links across the top of
it. They gather under one directory inside the vault — `today/` by default —
so the vault root stays yours.

| file | what it is |
|---|---|
| `vault/today/themes/<name>.toml` | a palette (see [Themes](#themes)) |
| `vault/today/quotes.md` | the calm panel's quotes, one per line as `- Text — Author` |
| `vault/today/links.md` | the links across the top of the calm panel, one per line as `- [Label](https://example.com)` |

Each is looked for under that directory first and at the vault root second, so
a vault written before the directory existed keeps working and can be tidied
whenever you feel like it. Rename the directory, or put everything back at the
root, with `app_directory` in `config.toml`:

```toml
app_directory = "today"   # the default
app_directory = ""        # everything at the vault root
```

All three are read on demand and held until their modification time moves, so
an edit shows up on the next page load without a restart.

`links.md` is an ordinary markdown list, so it reads as a page in the vault and
is editable from a phone like any other note. A link whose target names a
scheme other than `http`, `https` or `mailto` is dropped rather than rendered —
the file is yours, but it arrives over whatever syncs your vault, and a
`javascript:` target in something that looks like notes is not Today's to
honour. Vault-relative paths are fine.

Not part of this: `vault/scripts/` stays at the vault root, because notes call
its widgets by path (`dv.view("scripts/time-tracking-widget")`) and moving it
would break every caller, including archived plans.

Multi-device vault sync has two distinct layers:

**Working-tree sync** (the files themselves) keeps the vault's actual file contents identical across devices. When you edit a file on one device, the change appears on all other devices — uncommitted, unstaged, just the raw bytes. Use any file-level sync tool you prefer: Resilio Sync, Syncthing, iCloud, Dropbox, Unison, etc. Make sure `.git`, `.git.nosync`, and `node_modules` are excluded from the sync — unignored git directories will flood most sync daemons with inotify events.

**Committed-state sync** (git history) keeps each device's git repository in sync so that commits made on one device are available on all others. This is separate from working-tree sync — git can only push and pull *commits*, not uncommitted changes. Manage this with your own git workflow on the vault repository (manual `git pull --rebase` / `git push`, or your preferred git automation).

**Important:** committed-state sync does NOT create commits and does NOT sync uncommitted changes. Commits are always manual. Working-tree sync (above) is what carries uncommitted edits between devices.

---

## Web Interface

Today includes a web server for browsing and interacting with your vault through a browser. The web interface provides full Obsidian compatibility and additional features for task and project management.

### Starting the Web Server

```bash
bin/today web                    # Start web server (default port 3000)
bin/today web --port 8080        # Start on custom port
```

Then visit `http://localhost:3000` to browse your vault.

For remote access, deploy Today to a server using `bin/today configure` and `bin/deploy` commands. See the [Server Deployment](#server-deployment) section for details.

### Features

- **Vault browsing**: Navigate your markdown files with Obsidian compatibility
- **Task management**: Interactive task lists with clickable links and detail pages
- **AI chat integration**: Built-in AI assistant with access to your context and tools
- **Live editing**: Edit tasks and markdown files directly in the browser
- **Image support**: View embedded images and Obsidian-style image syntax
- **Wiki links**: Full support for `[[internal links]]` and relative paths
- **Table of contents**: Auto-generated TOC for long documents
- **Responsive design**: Works on desktop and mobile devices
- **Pomodoro timer**: Optional fixed-interval work/rest timer with repeating reminders
- **Web console**: Optional shell on the server, with the Today checkout as its working directory

### Pomodoro Timer

An optional fixed-interval timer that appears under the Task Timer. It stays
hidden until you add a `[pomodoro]` section to your active configuration file
(`config.toml` by default, overridden by `TODAY_CONFIG` or `.data/config-path`):

```toml
[pomodoro]
enabled = true
work_periods = 4          # work periods before the long rest
work_minutes = 25
short_rest_minutes = 5
long_rest_minutes = 15
```

Intervals run work → short rest → ... → work → long rest, and then the cycle
starts over. You can pause, stop, or skip to the next interval at any time.

Unlike the Task Timer, it never advances on its own: when an interval ends it
waits for you to press **Start next**. If Pushover is configured under
`[notifications.pushover]`, it notifies you when the interval is up and repeats
every two minutes, up to five notifications, until you stop the timer or start
the next interval.

### Timers and restarts

A running Task Timer or Pomodoro survives a web-server restart — a deploy,
`bin/today web restart`, or a crash. The state is kept in
`.data/timer-state.json` and read back when the server comes up, with the time
the server spent down taken off the interval: a 25-minute work period you
started half an hour before a deploy comes back finished and waiting for you,
not reset to 25 minutes. A timer that was paused comes back paused, holding the
time it had left.

Timers answer "what am I doing right now", so a saved one is thrown away rather
than resumed once more than four hours have passed since you last touched it.
One left running over lunch, overnight, or until the next day does not come
back.

### Web Console

A shell on the server, inside the web view, with the Today checkout as its
working directory — `bin/tasks`, `bin/plugins sync`, `git` and the rest
without opening a separate SSH session. It stays hidden until you add a
`[console]` section to your configuration file:

```toml
[console]
enabled = true
idle_minutes = 30     # close a shell nothing has been typed into; 0 means never
# shell = "/bin/zsh"  # defaults to $SHELL, then bash
# command = "tmux attach"  # typed into the shell once it is up
```

A terminal icon then appears in the navbar, and `/_console` opens the login
shell in a full terminal (xterm.js). Each browser tab gets its own shell, which
ends when the tab closes, the shell exits, or the idle time passes. Switching
the section on or off takes effect without a restart. A `command` is typed into
the shell as soon as it is up — `tmux attach` keeps one session across tabs —
and does not count as typing for the idle time. The terminal's font follows the
Text Size setting in the display menu.

This is a shell for anyone who can log in to the web view, so switch it on only
on a deployment served over HTTPS. Every shell opened is logged with the
client address.

### Themes

The gear menu in the navbar switches between light, dark and system. That
choice is stored on the server, so every device you open the vault on agrees
on it.

The colours themselves come from a palette, and you can keep your own in the
vault. Put a TOML file in `vault/today/themes/`, one per palette, and it
appears in the gear menu as soon as you reload a page — no restart:

```toml
# vault/today/themes/cocoa.toml
name = "Cocoa"

[light]
bg = "#f6f1ea"
card-bg = "#fffdf9"
text = "#2b2119"
link = "#8a4b14"
brand-bg = "#7a4210"
button-bg = "#7a4210"

[dark]
bg = "#1b1510"
card-bg = "#272019"
text = "#f2eade"
link = "#e0a96d"
brand-bg = "#a1551a"
button-bg = "#a1551a"
```

Both sections are optional and so is every key in them: anything you leave out
keeps Today's own value, so a palette that only moves the link colour is two
lines. The full list of keys is in `src/web/themes.js`; they are the
`--today-*` custom properties from `src/web/public/css/style.css` without the
prefix.

Values have to be colours Today can read — `#abc`, `#aabbcc`, `#aabbccdd`,
`rgb()`, `rgba()`, `hsl()` or `hsla()`. Named colours and anything else are
ignored, and that key keeps its default. A file that isn't valid TOML is
skipped rather than breaking the page.

Two things to watch:

- **Contrast is yours to get right.** Today's own palette is tuned to WCAG 2.2
  AA and the test suite holds it there, but nothing can check a file in your
  vault. Text wants 4.5:1 against what's behind it; `control-border`,
  `button-bg` and `brand-bg` are separate keys from `border` and `accent`
  precisely because they carry that duty — an input outline needs 3:1 against
  the surface behind it, while a button and the navbar need 4.5:1 against the
  text on them. `brand-bg` is the navbar and the day tiles, and `brand-text`
  is the ink on them, so those two have to clear 4.5:1 against each other.
- **Code blocks keep their polarity.** Syntax highlighting comes from
  highlight.js, which picks its own colours per mode, so `code-block-bg`
  should stay light under `[light]` and dark under `[dark]` whatever the rest
  of the palette does.

The keys come in two sets, and the difference between them matters more than
any individual colour.

**Status** — `ok-*`, `attn-*`, `info-*`, `err-*` — says how something *went*.
Green worked, amber needs a look, red is wrong. These carry meaning on their
own, so they are the same everywhere they appear regardless of what they sit
inside, and each is a trio: the `-bg` tint, the `-text` ink that has to clear
4.5:1 on it, and the `-edge` for a border or stripe.

**Family** — `family-work`, `family-day`, `family-time`, `family-world`,
`family-self`, `family-site` — says what a thing *is*. A task is `work`
wherever it turns up; the pomodoro is `site`, Today's own instrument. Six of
them, collapsed from Today's eleven plugin types, because eleven hues cannot
be told apart. Which type landed in which family is arbitrary-but-consistent,
and that is all a family colour has to be: its only job is that the same kind
of thing looks the same way twice.

Keeping them apart is the point. A family colour is used as a stripe and as a
wash mixed into the card beneath it, never as ink — the text on a family wash
stays `text`, in both modes. So **a family colour has no contrast floor**,
which is why a palette can put a fully saturated hue there and have it come
out legible. Status colours do carry ink, and they move for status reasons: if
the two sets shared a key, darkening the error red to fix its contrast would
silently restyle every card of whatever family happened to share it.

The practical rule when you are picking a colour: **ask whether it is carrying
text before reaching for the accessible tone.** Contrast measures luminance,
and a saturated hue against a pale wash differs mostly in chromaticity, so a
bright stripe can measure badly and still read perfectly. Substituting a
"legible" tone there usually just makes it muddy.

`test/fixtures/a11y-vault/themes/cocoa.toml` is a complete, contrast-checked
example.

### Obsidian Compatibility

The web interface supports Obsidian markdown features:

- `[[Wiki Links]]` and `![[Image Embeds]]`
- Frontmatter properties (YAML)
- Task syntax with priorities and dates
- Callouts and admonitions
- Line breaks and formatting

This makes it easy to use alongside Obsidian or as a standalone interface to your vault.

---

### Inbox Processing

The `vault/inbox/` directory is a drop zone for quick capture. The inbox-processing plugin automatically processes files based on their content:

| File Type | Detection | Action |
|-----------|-----------|--------|
| **Progress notes** | First line is `# Progress` | Appended to diary file, moved to `.trash` |
| **Concern notes** | First line is `# Concerns` or filename contains "concerns" | Appended to diary file, moved to `.trash` |
| **Gratitude notes** | First line is `# Gratitude` or filename contains "gratitude" | Appended to diary file, moved to `.trash` |
| **Task files** | Contains only checkbox lines (`- [ ]` or `- [x]`) | Tasks appended to `tasks/tasks.md`, moved to `.trash` |
| **Other notes** | Default | Left in inbox for user review |

Processed files are kept in `vault/inbox/.trash/` for 7 days (configurable) before automatic deletion.

#### Quick Capture with Mobile Apps

The inbox works great with quick-capture apps. If you have a server with the inbox-api service running, you can upload directly via HTTPS. Otherwise, use file sync.

**[Drafts](https://getdrafts.com/)** (iOS/Mac):

- **With inbox-api**: Copy `scripts/drafts-send-to-inbox.js` into a Drafts Action to upload directly to your server
- **With file sync**: Create actions that save to your synced vault folder:

```
# Progress note action
Title: Progress
Body: {{date}} {{time}}
{{draft}}
Save to: vault/inbox/progress-{{timestamp}}.md

# Quick task action
Body: - [ ] {{draft}}
Save to: vault/inbox/task-{{timestamp}}.md
```

**[TextExpander](https://textexpander.com/)** - Create snippets for note formats:

```
# Progress snippet (;prog)
# Progress
%B %e, %Y %H:%M
<cursor>

# Concerns snippet (;concern)
# Concerns
%B %e, %Y %H:%M
<cursor>
```

The date format `December 7, 2025 14:30` is parsed to determine which plan file to append to.


## Automation

The scheduler (`src/scheduler.js`) automates daily operations:

- **Every 10 minutes**: Plugin sync (external sources, task classification, plan updates)
- **Every 6 hours**: Database maintenance (WAL checkpoint)
- **Weekly**: Database vacuum

### Running the Scheduler

**Option 1: Run Locally**

```bash
# Run scheduler in foreground
node src/scheduler.js

# Or run in background with pm2
npm install -g pm2
pm2 start src/scheduler.js --name today-scheduler
pm2 save
```

**Option 2: System cron** (manual setup)

```bash
# Edit crontab
crontab -e

# Add entries like:
*/10 * * * * cd /path/to/today && bin/plugins sync
0 */2 * * * cd /path/to/today && bin/today update
```

#### Pacing expensive plugins

`bin/plugins sync` syncs every enabled source on each run. Some plugins are far
more expensive than others — `markdown-plans`, for instance, shells out to the
`claude` CLI to generate plan summaries. To keep such a plugin on the shared
sync schedule without running it every tick, set a per-source floor on how often
it may sync:

```toml
[plugins.markdown-plans.default]
min_sync_interval_minutes = 120
```

The source is then skipped on any run where its last successful sync is more
recent than that, regardless of how often the cron fires. `--if-stale <minutes>`
applies the same check across all sources ad hoc; when both are set, the
stricter of the two wins.

### Important: Version Control Your Vault

**The scheduler modifies files automatically without asking.** It will update daily plans, archive tasks, and sync data. To track these changes and recover if needed:

```bash
cd vault
git init
git add .
git commit -m "Initial vault"

# After running the scheduler, review changes:
git status
git diff
```

This lets you see exactly what the scheduler changed and revert if needed.

## Server Deployment

Today can be deployed to remote servers for scheduled automation and always-on operation. The deployment system supports multiple servers and providers.

### Why Deploy?

- **Always-on scheduling**: Run the scheduler 24/7 without keeping your laptop open
- **Inbox API**: Receive files from mobile apps like Drafts directly via HTTPS
- **Vault syncing**: Keep your vault synchronized between local and remote
- **Multiple environments**: Deploy to production, staging, or backup servers

### Configuration

Run `bin/today configure` and select "Deployments" to add servers. The interactive UI handles all configuration including secure storage of server IPs.

### Commands

```bash
bin/deploy --list                    # Show all deployments
bin/deploy production status         # Check server status
bin/deploy production setup          # Initial server setup (nginx, SSL, systemd)
bin/deploy production deploy         # Deploy code and restart services
bin/deploy production logs           # View recent logs
bin/deploy production ssh            # Open SSH session
bin/deploy production maintenance    # Run cleanup tasks
```

### How It Works

Deployment copies your **local configuration** to the remote server, making the remote a mirror of your local setup. This means:

- Your `config.toml` plugins run on the server with the same settings
- Scheduled jobs execute remotely instead of locally
- Vault changes sync between local and remote

### Supported Providers

| Provider | Description |
|----------|-------------|
| `digitalocean` | DigitalOcean Droplets with automated setup |
| `hetzner` | Hetzner Cloud servers |
| `generic` | Any VPS with SSH access |
| `local` | The current machine, managed via docker-compose (e.g. running Today on a Mac) |

### Local deployments (running Today on a Mac via Docker)

A `local` deployment configures the machine you're on instead of SSHing to a remote. It's designed for running the Today containers via docker-compose on a Mac (or a Linux dev machine) while still using the same `config.toml` → `bin/deploy` → scheduler model as the remote droplets.

Example config.toml entry for a Mac:

```toml
[deployments.local.macbook]
enabled = true

[deployments.local.macbook.services]
scheduler = true

[deployments.local.macbook.jobs.plugin-sync]
schedule = "*/10 * * * *"
command = "bin/plugins sync"
```

`deploy_path` is optional for a local deployment. Without it, the deployment runs from the checkout `bin/deploy` runs from, and `bin/deploy --list` shows `(this checkout)`. Set it to point at a different Today checkout on the same machine. A local deployment cannot be another device's Unison target: `bin/unison-sync` reaches its target over SSH, so `unison.target` must name a remote deployment, and `bin/unison-sync` stops with an error if it names a local one. A remote deployment without `deploy_path` uses `/opt/today`.

Then on the Mac:

```bash
bin/deploy macbook setup       # one-time: docker compose build
bin/deploy macbook              # write scheduler-config.json and `docker compose up -d --build --renew-anon-volumes scheduler`
bin/deploy macbook services     # show compose service status
bin/deploy macbook logs scheduler
```

A few things to know about local deployments:

- **No systemd, no apt.** Service management maps to `docker compose up/stop/restart/ps`; package install is the image's job. `restart` doesn't rebuild the image, and `node_modules` links into the checkout's `vendor/`, so after moving the checkout to a commit without `vendor/`, run `docker compose build scheduler` in that checkout to rebuild the shared image, then `docker compose up -d --renew-anon-volumes <services you run>` there.
- **Each start rebuilds the image and renews `/app/node_modules`.** Starting a service runs `docker compose up -d --build --renew-anon-volumes`, which discards the anonymous `/app/node_modules` volume and recreates it from the freshly built image, so the container never runs dependencies built for an older image or Node version. Don't keep anything you need in that volume.
- **Vault sync is the user's own git workflow.** Committed-state sync (pushing/pulling vault commits between devices) is managed with your preferred git automation on the vault repo, not by a built-in timer. Working-tree sync (uncommitted edits) uses a file-sync tool — Unison is supported via `bin/deploy <name> setup --unison`.
- **Resilio Sync is not supported** on local deployments (`--resilio` emits a warning and exits).
- **Git push credentials inside the container**: the compose file bind-mounts `~/.ssh` read-only, so SSH URLs just work. If your vault remote is HTTPS, switch it: `cd <vault> && git remote set-url origin git@github.com:<user>/<vault>.git`. macOS Keychain credential helpers don't work inside a Linux container.
- **Running `bin/deploy` from inside the devcontainer works**. The devcontainer uses the official `docker-outside-of-docker` feature to install Docker CLI + Compose plugin and wire up `/var/run/docker.sock` with correct group permissions, so `docker compose` commands from inside the devcontainer talk to the host's Docker daemon. The root `docker-compose.yml` uses `${HOST_PROJECT_PATH}` and `${HOST_HOME}` (set via `containerEnv` in `.devcontainer/devcontainer.json`) so bind mounts resolve against the real host filesystem rather than `/workspaces/today`. If Docker CLI isn't available in your shell, `bin/deploy` fails loudly with a copy-pasteable set of `docker compose` commands to run from a host terminal instead. Rebuild the devcontainer ("Dev Containers: Rebuild Container") after pulling these changes so the feature gets installed.
- **Services available locally**: `scheduler`, `vault-web`, `vault-watcher`, and `inbox-api` are all defined as compose services in the root `docker-compose.yml` and can be toggled per-deployment under `[deployments.local.<name>.services]`. None of them depend on `ollama` — if you want a local LLM, bring it up explicitly with `docker compose up -d ollama`.

### Services & Jobs

Configure which services run and what scheduled jobs execute in `bin/today configure` under Deployments. Available services:

- **scheduler**: Runs scheduled jobs (plugin sync, maintenance, custom commands)
- **vault-web**: Serves your vault as a web site
- **inbox-api**: Receives files uploaded from mobile apps

Services and jobs are configured per-deployment, so different servers can run different workloads.

---

## Development

### Using the Devcontainer

The easiest way to develop is using VS Code's devcontainer:

1. Install [Docker](https://www.docker.com/) and [VS Code](https://code.visualstudio.com/)
2. Install the [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) extension
3. Open this folder in VS Code
4. Click "Reopen in Container" when prompted

### Running Tests

```bash
npm test                       # Run all tests
npm run test:watch             # Watch mode
npm run test:coverage          # Coverage report
```

## Documentation

- [Configuration and Environment Variables](docs/CONFIGURATION.md) - `.env`, `dotenvx`, web/deploy variables, and plugin secrets
- [AI Providers](docs/AI_PROVIDERS.md) - Configure Anthropic, OpenAI, Ollama, and Gemini
- [Architecture Guide](docs/ARCHITECTURE.md) - System architecture, data flow, schema, sync, deployment, and API overview
- [Pull Request Review](docs/PR_REVIEW.md) - How Claude reviews and fixes PRs, and how to schedule it
- [Email Setup Guide](docs/EMAIL_SETUP.md) - Configure email integration

## License

MIT

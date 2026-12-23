FROM node:22-alpine

WORKDIR /app

# Install build dependencies for native modules, curl, sqlite, bash, git, GitHub CLI,
# openssh-client (needed by git for SSH remotes — git-sync pushes to git@github.com:...),
# and the Cairo/Pango/etc stack required by the `canvas` package (used by the
# data-graphing plugin). pkgconfig + *-dev packages are needed because we build
# canvas from source in the next layer — prebuilt binaries aren't published for
# Alpine/musl on ARM64.
RUN apk add --no-cache \
    python3 make g++ pkgconfig \
    curl sqlite bash git openssh-client github-cli \
    # GNU grep: BusyBox grep lacks --exclude-dir (markdown-tasks finds task files with it)
    grep \
    # Real Vim: BusyBox vi has no visual mode ("'V' is not implemented")
    vim \
    # For the web console (/_console): mail (config in vault/today/neomuttrc,
    # HTML through lynx) and tmux
    neomutt lynx tmux \
    # Claude Code's native build on Alpine needs these, and uses the system ripgrep
    libgcc libstdc++ ripgrep \
    cairo-dev pango-dev jpeg-dev giflib-dev librsvg-dev

# vi is BusyBox's until linked to Vim; git and the configure screens fall back
# to vi when no editor is set. EDITOR=vim is set for interactive shells only
# (login shells read /etc/profile.d, other bash shells /etc/bash), so jobs with
# no terminal (TERM unset or dumb) keep it unset and git fails at once there
# instead of waiting on an editor.
RUN ln -sf vim /usr/bin/vi \
    && printf '%s\n' 'case $- in *i*) export EDITOR=vim ;; esac' > /etc/profile.d/editor.sh \
    && ln -s /etc/profile.d/editor.sh /etc/bash/editor.sh

# Claude Code CLI, for bin/today (the roles plugin's runs, and the web console).
# Login: CLAUDE_CODE_OAUTH_TOKEN in .env, a one-year token from
# `claude setup-token`, so there's no session to expire. Settings and
# sessions live in CLAUDE_CONFIG_DIR, a volume in docker-compose.yml.
# Updates come from rebuilding the image, not the CLI's auto-updater.
ENV USE_BUILTIN_RIPGREP=0 \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CONFIG_DIR=/root/.claude
RUN curl -fsSL https://claude.ai/install.sh | bash \
    && ln -sf /root/.local/bin/claude /usr/local/bin/claude \
    && claude --version

# neomutt as on the Mac mini, so plain `neomutt` works in the web console: its
# config is the vault's today/neomuttrc, and HTML mail goes through lynx via
# config/neomutt/mailcap. Both links resolve through the /app bind mount.
RUN mkdir -p /root/.config/neomutt \
    && ln -sf /app/vault/today/neomuttrc /root/.config/neomutt/neomuttrc \
    && ln -sf /app/config/neomutt/mailcap /root/.mailcap

# Copy package files, with the local packages they install from
COPY package*.json ./
COPY vendor/ ./vendor/

# Install dependencies (with native module rebuild)
RUN npm install --build-from-source

# Copy source code and configuration
COPY src/ ./src/
COPY bin/ ./bin/
COPY config/ ./config/

# Make all CLI scripts executable
RUN chmod +x ./bin/*

# Create directories for cache and config
RUN mkdir -p /app/config /app/notes

# Set up environment
ENV NODE_ENV=production

# Configure git to trust the /app directory and set pull strategy
RUN git config --global --add safe.directory /app && \
    git config --global pull.rebase false

# Default command (can be overridden)
CMD ["node", "src/cli.js"]

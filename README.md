# Isambard

[![Mutation testing badge](https://img.shields.io/endpoint?url=https%3A%2F%2Fbadge-api.stryker-mutator.io%2Fgithub.com%2Fhughescr%2Fisambard%2Fdevelop)](https://dashboard.stryker-mutator.io/reports/github.com/hughescr/isambard/develop)

A self-improving agentic thought partner built with the Claude Agent SDK.

Named after Isambard Kingdom Brunel, the visionary Victorian engineer, and from Germanic roots meaning "iron-bright" (isan + beraht) - symbolizing strength and illumination.

## Philosophy

A core goal of Isambard is to use available model capacity economically. Izzy can route work across existing Claude Max and Codex subscriptions, while using a small prepaid DeepSeek API balance when that is the cheapest capable choice. Provider quota and real monetary spend remain visible so paid usage stays deliberate and bounded.

## Features

- **Discord Interface** - Communicate via Discord with dynamic presence status updates
- **Persistent Memory** - SQLite-backed three-layer memory system (identity/state/events), with semantic search over the memories
- **Message History** - Search and cache Discord message history for context
- **Time Awareness** - Temporal context injection and relative time formatting
- **Email Integration** - Inbox reading and outbound email via WildDuck HTTP API with SSE push notifications and admin approval workflow
- **Bluesky Integration** - AT Protocol client for feeds, posts, DMs, and social graph with Discord-based approval workflow
- **Calendar Integration** - Read-only CalDAV access with personal/shared calendar registry via Discord slash commands. Calendar MCP event responses carry a discriminated `time` object: `all_day` local dates (`endExclusive`), `floating` zone-less local date-times, or `timed` ISO instants and optional source timezone; no top-level instant pair is synthesized for date-only or floating events.
- **Zotero Library** - Optional access to the shared "Izzy-Craig Collab" Zotero group: search and read items (notes and reader annotations included), add papers by DOI, arXiv id or URL, add other items from supplied metadata, attach and download PDFs, edit fields, tags, notes and collections. Deleting means the group Trash only (see [docs/zotero.md](docs/zotero.md))
- **Contacts System** - Cross-platform address book with identity resolution for unified person references
- **Media Processing** - Video analysis with scene detection, transcription, and spectrogram generation
- **Wikipedia Lookup** - Article retrieval for knowledge context
- **Self-Improvement** - Designed to propose enhancements via PRs (requires human approval)

### Planned Integrations (Not Yet Implemented)
- Box Documents

## Authentication and model routing

Isambard uses OAuth authentication via Claude Max subscription:
- Set up token: `claude setup-token`
- Configure: store it in the `claude-code-oauth-token` field of the 1Password item `Isambard` (see Setup)
- Token valid for 1 year, renewable
- Claude routes use Max subscription quota; DeepSeek routes debit the configured API balance

Isambard routes the Agent SDK through the local [utraque](https://github.com/hughescr/utraque) proxy by default. This applies process-wide to the long-lived sessions and one-shot text generators. The default configuration is equivalent to:

```bash
UTRAQUE_ENABLED=true
ANTHROPIC_BASE_URL=http://127.0.0.1:8317
UTRAQUE_REPORT_TIMEOUT_MS=100000
```

Isambard sets `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` itself so proxied Claude models retain first-party context-window handling. If utraque uses local authentication, provide `UTRAQUE_LOCAL_TOKEN`; Isambard sends it as `X-Utraque-Token` for inference and provider reporting without logging it. Set `UTRAQUE_ENABLED=false` for direct-Claude mode; Isambard removes the SDK proxy routing and omits cross-provider named sub-agents even if `ANTHROPIC_BASE_URL` was inherited.

The per-turn provider line combines Codex and DeepSeek data from utraque's provider report (schema 2, served at `/utraque/providers/v2`) with Anthropic windows emitted by the Claude Agent SDK. Isambard deliberately omits its Claude OAuth bearer from the provider-report request, so utraque skips the separate Anthropic usage lookup. SDK quota events arrive only while Izzy is active and cannot observe Craig's external Claude spend while Izzy is idle; the existing pause guard retains its prior peak until another SDK event arrives. Percentages are 0–100 values. When local history and models.dev reference prices are available, each five-hour or weekly bucket can include a rough `estimate_tokens_remaining` normalized to the cheapest currently routed model; its basis, sample token mix, period, and price timestamp stay beside the estimate. DeepSeek balance estimates remain per model. Quota, monetary balances, spend limits, source timestamps, scopes, cache state and failures remain distinct; local history's calculated API-reference cost is neither an invoice nor a subscription quota weight. See the provider terms for [Claude Max](https://support.claude.com/en/articles/11049741-what-is-the-max-plan), [Codex](https://learn.chatgpt.com/docs/pricing), and [DeepSeek API pricing](https://api-docs.deepseek.com/quick_start/pricing/).

## Email draft preview

Outbound email approval cards link to a full preview of the draft. Izzy serves it on `127.0.0.1` and, at startup, publishes it to your tailnet itself with `tailscale serve` at `https://<mac-name>.<tailnet>.ts.net/izzy-preview-<port>` (`/izzy-preview-8787` by default; the port in the path keeps two copies of Izzy on one Mac apart), admitting only your own Tailscale login. Your only steps: install Tailscale on the Mac and your phone, sign both in to the same tailnet, and turn on MagicDNS and HTTPS Certificates in the admin console. If Tailscale isn't ready (or Funnel is on for the Mac, or something that isn't Izzy already answers at its path), Izzy logs one line saying why and cards just have no preview button.

Every setting is optional:

```bash
EMAIL_PREVIEW=off                               # turn the preview off entirely (default auto)
EMAIL_PREVIEW_PORT=8787                         # local port, default 8787
EMAIL_PREVIEW_ALLOWED_LOGINS=you@example.com    # comma-separated Tailscale logins; default is the Mac owner's
EMAIL_PREVIEW_TTL_HOURS=168                     # link lifetime, default 168
EMAIL_PREVIEW_PUBLIC_BASE_URL=https://…         # manual mode: you run tailscale serve, Izzy runs no Tailscale commands
```

See [docs/email-preview.md](docs/email-preview.md) for exactly what Izzy does with Tailscale, manual mode, when links stop working, and the security notes.

## Tech Stack

- **Runtime**: Bun + TypeScript
- **LLM**: Claude Agent SDK (OAuth via Max subscription)
- **Secrets and settings**: environment variables, supplied at start by `op run` (`bun run start`, which runs `scripts/start.sh`) from two files: the committed `isambard.op.env`, which holds seven 1Password references to the item `Isambard` in the vault `Agent Services` and never values, and `isambard.local.env`, which holds the plain (non-secret) settings, is never committed, and exists once per checkout
- **Database**: one local SQLite file (`bun:sqlite`) holding all of Izzy's storage, with sqlite-vec for the vector index; see [docs/storage-operations.md](docs/storage-operations.md)
- **Interface**: Discord.js

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) >= 1.3.12
- [1Password CLI](https://developer.1password.com/docs/cli/) (`op`), signed in, for the secrets
- Homebrew's SQLite (`brew install sqlite`), which lets the vector index load the sqlite-vec extension; without it everything but semantic search still works

### Setup

1. **Clone and install**
   ```bash
   git clone https://github.com/hughescr/isambard.git
   cd isambard
   bun install
   ```

2. **Create the 1Password item `Isambard`**

   Izzy reads its secrets from environment variables. `bun run start` runs [scripts/start.sh](scripts/start.sh), which runs `op run --env-file=isambard.op.env --env-file=isambard.local.env`. That fills each secret variable from the field of the 1Password item `Isambard` (vault `Agent Services`) that the committed [isambard.op.env](isambard.op.env) names. That file holds seven references, one per secret, and never values. Create the item once, in the vault `Agent Services`, with one field per secret; the field name is the variable name in lower-case with hyphens (`DISCORD_BOT_TOKEN` is `discord-bot-token`). A reference to a field that does not exist makes `op run` fail before Izzy starts.

   `scripts/start.sh` authenticates `op` with a 1Password service account that has read access to the vault `Agent Services`, so no desktop-app approval prompt appears and Izzy can be started by launchd at login. Store the service account token once in the login keychain:
   ```bash
   security add-generic-password -U -a "$USER" -s isambard-op-service-account -w
   ```
   The command then asks for the token. The token is a secret and lives only in the keychain: the script reads it from there, gives it to `op` alone, and removes it from the environment before the application starts. To use another keychain item name, set `ISAMBARD_OP_KEYCHAIN_SERVICE` when starting.

   | Field | Variable | Needed for |
   |-------|----------|------------|
   | `claude-code-oauth-token` | `CLAUDE_CODE_OAUTH_TOKEN` | Required. Claude Agent SDK OAuth token from `claude setup-token` |
   | `discord-bot-token` | `DISCORD_BOT_TOKEN` | Required. Discord bot |
   | `email-password` | `EMAIL_PASSWORD` | Email integration, needed when `EMAIL_USER` is set (otherwise see the note below the table) |
   | `bsky-app-password` | `BSKY_APP_PASSWORD` | Bluesky integration, needed with `BSKY_HANDLE` (otherwise see the note below the table) |
   | `typesafe-api-key` | `TYPESAFE_API_KEY` | Optional. When set, Jev classifies known Discord send rejections from the outbox drainer as retry or abandon; without it the drainer always retries (the deterministic fallback) |
   | `zotero-api-key` | `ZOTERO_API_KEY` | Optional. When set, both sessions get the `zotero` MCP server for the shared group library. See [docs/zotero.md](docs/zotero.md) |
   | `database-encryption-key` | `DATABASE_ENCRYPTION_KEY` | Calendars. Encrypts the CalDAV passwords in the database: 32 random bytes in base64. Without a usable key calendars are off and everything else runs. Keep it: a restored database needs it. See [The database encryption key](docs/storage-operations.md#the-database-encryption-key) |

   Every reference in `isambard.op.env` must resolve, so create all seven fields in the 1Password item, even for an integration you do not use, and before you deploy a version that names a new one. To switch off email, leave `EMAIL_USER` empty in `isambard.local.env`. To switch off Bluesky, leave `BSKY_HANDLE` empty there. TypeSafe and Zotero are switched off only by their key. Leave their field empty in 1Password; the loader treats an empty value as not configured. Whether `op run` accepts a reference to a field that exists but is empty is unverified. If `op run` refuses to start, remove that integration's reference line from `isambard.op.env` in this checkout. That is a local edit of a tracked file. It blocks the fast-forward deploy when that file changes upstream, so never commit it. `NODE_ENV`, `LOG_LEVEL` and `PORT` are in neither file: unset, they are `development`, `debug` and `3000`.

   **Other optional environment variables** (export them in the shell that runs `bun run start`; `bun --no-env-file` does not read `.env`):
   ```bash
   # Logger timezone (IANA format, defaults to system timezone)
   LOG_TIMEZONE=America/Los_Angeles

   # Perch autonomous scheduling (defaults shown)
   PERCH_ENABLED=true
   PERCH_TEST_MODE_FORCE_SLOT=
   PERCH_TEST_MODE_TRIGGER_ON_STARTUP=false
   ```

   **CalDAV calendar** credentials are managed per-user via Discord `/calendar` slash commands (stored in the SQLite database's calendar tables, the passwords encrypted with `DATABASE_ENCRYPTION_KEY`), not in the 1Password item.

   **Planned integrations (not yet implemented):**
   - Box Documents

3. **Create `isambard.local.env` in this checkout**

   Run `cp isambard.local.env.example isambard.local.env` and fill in the required values. The [template](isambard.local.env.example) has no values; the filled-in file is git-ignored. Repeat this in every checkout that starts Izzy, including the deployed `running/` worktree. Remove any optional lines you do not use.

   | Variable | Needed for |
   |----------|------------|
   | `DISCORD_HOME_GUILD_ID` | Required. The Discord home guild (server) ID |
   | `DISCORD_APPLICATION_ID` | Required. The Discord application ID of the bot |
   | `ADMIN_DISCORD_USER_ID` | Required, whichever integrations are enabled. The admin's Discord user ID |
   | `ADMIN_DISCORD_CHANNEL_ID` | Required, whichever integrations are enabled. The admin review channel, which receives every outbound approval (email sends, Bluesky replies and DMs, contact changes) |
   | `ISAMBARD_MAIN_MODEL` | Main model; unset means `opus` |
   | `ISAMBARD_FALLBACK_MODEL` | Fallback model; unset means `sonnet` |
   | `EMAIL_USER` | Email integration: on when set; then `EMAIL_PASSWORD` and `WILDDUCK_API_URL` are required too |
   | `WILDDUCK_API_URL` | Email integration: the WildDuck API URL, required when `EMAIL_USER` is set |
   | `BSKY_HANDLE` | Bluesky integration: on only with `BSKY_APP_PASSWORD` too |

4. **Create the database**

   Izzy never creates its database: a missing file stops the start with a message. Create the empty database once, naming the file Izzy will use (the default below, or the absolute path you set in `ISAMBARD_DB_PATH` for Izzy):
   ```bash
   bun --no-env-file tools/storage-init.ts "$HOME/Library/Application Support/Isambard/isambard.sqlite"
   ```
   It refuses to touch a file that already exists. At start, Izzy's log line `Memory system initialized with SQLite: <path>` names the file it opened. [docs/storage-operations.md](docs/storage-operations.md) covers everything after that: backups, restore, resetting Izzy to a blank state and the vector index.

5. **Start Izzy**

   Both env files must exist in the checkout you start from (step 3 creates the second), and the service account token must be in the login keychain (step 2).
   ```bash
   bun run start   # scripts/start.sh: op run with both env files, then bun --no-env-file --hot src/index.ts
   ```

## Development

### Commands

| Command | Description |
|---------|-------------|
| `bun run deploy:running` | Stop Izzy in their zellij pane, fast-forward the running worktree to local develop, install, clear any stale llama.cpp source build, and start Izzy again (not a rollback command) |
| `bun run start` | Start Izzy through `scripts/start.sh` under `op run` (secrets from the 1Password item `Isambard` in the vault `Agent Services`, plain settings from `isambard.local.env`) with hot reload |
| `bun test` | Run tests |
| `bun run mutate` | Mutation testing (Stryker), LLM mutator frozen to cached mutants |
| `bun run mutate:discover` | Mutation testing with the LLM mutator unfrozen, growing the cache within its per-run budget — see [docs/mutation-testing.md](docs/mutation-testing.md) |
| `bun run lint` | Lint gate: Oxlint (type-aware via `tsrs`, with `@hughescr/oxlint-config-default`) plus ESLint on `package.json` only, plus the ast-grep scan (`check:ast-grep`), plus the Stryker directive checker |
| `bun run check:ast-grep` | ast-grep syntax bans, also run by `bun run lint` (Isambard's project-specific rules in `.ast-grep/*.yml`, plus the shared package's rules including the generic `no-test-*` and `no-silent-catch-undefined` bans, via `sgconfig.yml`) |
| `bun run typecheck` | TypeScript validation (root `tsconfig.json`, then `src/tsconfig.json`) |

Operating the database (where it is, a new instance or a reset, checking it, backup and restore, restoring one memory, the vector index, shutdown): see [docs/storage-operations.md](docs/storage-operations.md).

### Lint-directive policy

Use `// eslint-disable-next-line <rule> -- <specific reason>` (or `disable-line`) for local exceptions, naming Oxlint's actual rule id/alias. Every disable needs explicit rules and a nonempty reason. **Enable directives are forbidden everywhere**, so there is no region pair for subsequent edits to break. Whole-file `eslint-disable`/`oxlint-disable` comments are allowed only outside `src/` and only before any code; a shebang, other comments and blank lines may precede them, but `'use strict'` is code. Production files under `src/` allow only local exceptions. Both block and line comments are checked. Inline `eslint`, `global`, `globals`, `exported` and `eslint-env` configuration is forbidden; use the project config instead.

The five shared directive checks and Isambard's `directive-no-whole-file-disable-in-src` rule run in `bun run check:ast-grep` (part of `bun run lint`), not in Oxlint itself. They replace the eslint-comments plugin. Native unused-disable warnings remain enabled, but duplicate disables are not exactly covered (Oxlint does not flag a redundant next-line disable beneath a whole-file disable). See [Linting](docs/architecture.md#linting) for aliases and language-variant ids.

### Directory Structure

The project uses git worktrees to separate development from production execution:

```
isambard/                      # Main development (develop branch)
├── running/                   # Production worktree (running branch)
│   └── isambard.local.env     # this checkout's plain settings (not committed)
├── scratch/                   # Shared runtime directory
│   └── izzy-codebase/         # Izzy's self-modification worktree
└── src/...                    # Source code
```

**Worktrees:**
| Directory | Branch | Purpose |
|-----------|--------|---------|
| `.` (root) | `develop` | Active development |
| `running/` | `running` | Isolated production execution |
| `scratch/izzy-codebase/` | `izzy-codebase` | Izzy's code access |

This separation allows editing code in the main directory without triggering hot-reload restarts in the running instance.

**Initial worktree setup:**
```bash
git branch running develop
git worktree add running running
cd running && bun install
cp isambard.local.env.example isambard.local.env   # then fill it in, as in Setup step 3
```

**Running Izzy (production):**
```bash
cd running && bun run start
```

**Deploying updates:**
```bash
bun run deploy:running
```

`running/` is a git worktree of this same repo, on its own local `running` branch;
there is no `running` branch on GitHub. `deploy:running` runs
[scripts/deploy-running.sh](scripts/deploy-running.sh). It expects Izzy in a zellij command
pane that runs `bun run start` in `running/`, in the session `Isambard`
(`ISAMBARD_ZELLIJ_SESSION` overrides the name). It checks that the merge can fast-forward,
sends one Ctrl-C, waits for Izzy to exit, deploys, then sends Space to run the pane's command
again. If the deploy fails after Izzy has stopped, they stay stopped: fix the cause and run it
again. Do not press Ctrl-C in a held pane, because zellij then closes it.

The deploy itself fast-forwards `running/`'s
local branch to local `develop` (`git merge --ff-only develop`), runs `bun install`,
then `bunx node-llama-cpp source clear`. The `--ff-only` merge refuses instead of
merging or rewriting history if `running` has diverged from `develop` (e.g. commits
made directly in `running/`) — resolve that by hand before deploying. The clear
matters: an older postinstall built llama.cpp from source, and its leftover
`node_modules/node-llama-cpp/llama/llama.cpp` checkout and `llama.cpp.info.json`
survive `bun install`. While they exist, node-llama-cpp refuses its own prebuilt
binaries and retries the source build at every start. With nothing to clear the
command is a no-op and exits 0, so it is safe on every deploy.

### TDD Workflow

This project enforces Test-Driven Development:

1. **RED** - Write a failing test
2. **GREEN** - Write minimal code to pass
3. **REFACTOR** - Clean up while keeping tests green

See [.claude/CLAUDE.md](.claude/CLAUDE.md) for full development instructions.

### Quality Gates

- All tests must pass
- Zero TypeScript errors
- Zero lint warnings and zero ast-grep findings (both in `bun run lint`, which runs Oxlint with `--deny-warnings`, the package.json ESLint pass, `bun run check:ast-grep` and the Stryker directive checker)
- Mutation score == 100% (per stryker.conf.mjs)

## Architecture

```
src/
├── index.ts                         # Application entry point with lifecycle management
├── agent/                           # Claude Agent SDK integration
│   ├── session/                         # Long-lived conductor session core (conversation + perch) — see docs/architecture.md's Session Architecture section
│   │   ├── conductor.ts             # Conductor: the only writer into a session's ledger/journal
│   │   ├── session.ts               # Session handle wrapping one SDK query() call for its whole life
│   │   ├── ledger.ts                # Pure, clock-free reducer over raw SDK frames into Ledger state
│   │   ├── journal.ts               # SessionJournal port implementation over the SQLite journal backend
│   │   ├── recovery.ts              # Crash-recovery computation over a journal read (lost tasks, undelivered turns)
│   │   ├── delivery-guard.ts        # In-memory guard against re-delivering an already-delivered envelope
│   │   ├── envelope.ts              # Pure envelope builders for the session core
│   │   ├── types.ts                 # Shared types for the session core
│   │   ├── ports.ts                 # Port interfaces the conductor writes through (journal, resume store)
│   │   ├── boot-bundle.ts           # Boot bundle composer (fresh/compact/restart_resume/reopen kinds)
│   │   ├── boot-sequence.ts         # Conductor-mode boot sequencing beyond a bare open()
│   │   ├── shutdown.ts              # Cross-session shutdown orchestration
│   │   ├── clock.ts                 # Real-time Clock implementation over Date.now/setTimeout
│   │   ├── query-options.ts         # Per-session Agent SDK query() options builder
│   │   ├── input-queue.ts           # Host-owned input queue fed to the SDK query() prompt iterable
│   │   ├── interrupt-flag.ts        # Mutable in-flight-interrupt flag read by query options
│   │   ├── result-echo.ts           # Which host-pushed user messages a result frame answers
│   │   ├── result-frame-error.ts    # Adapts a result frame's failure shape to an Error
│   │   ├── activity-phase.ts        # Within-turn activity phase mapping from raw SDK frames
│   │   ├── ambient-lines.ts         # Per-turn ambient context lines (quota note, etc.)
│   │   ├── context-policy.ts        # ContextPolicy: per-user memory/events/state/calendar/health delta gates
│   │   ├── calendar-delta.ts        # Calendar agenda delta primitive (diffing, day-window)
│   │   ├── catchup-text.ts          # Platform-neutral catch-up envelope body text
│   │   ├── discord-envelope-input.ts # Discord message input translated at the integration boundary
│   │   ├── compaction-guard.ts      # Host-driven /compact submission at a context-usage threshold
│   │   ├── compaction-telemetry.ts  # Per-compaction interval telemetry records
│   │   ├── compaction-tuner.ts      # Nudges the live compaction threshold toward a target interval
│   │   ├── cost-ceiling.ts          # Daily cost ceiling: a day-bucketed spend accumulator
│   │   ├── cost-ceiling-store.ts    # Persistence adapter for the daily cost ceiling
│   │   ├── health-notification.ts   # Pure health-outage predicate and coalescer
│   │   ├── notification-bridge.ts   # Source-agnostic notification submission seam
│   │   ├── quota-notes.ts           # Quota threshold notifications and the perch quota-pause guard
│   │   ├── provider-snapshot.ts     # Neutral vendor-quota snapshot types and fresh Anthropic quota projection (poller lifecycle moved to src/app/quota-poller.ts, wire parsing to src/integrations/utraque + src/integrations/anthropic, #46)
│   │   ├── resume-store.ts          # Role-bound convenience store over session-resume rows
│   │   ├── task-launch-registry.ts  # In-memory registry of background-work launches
│   │   ├── turn-synopsis.ts         # attachTurnSynopsis + SynopsisBudget: THE ONE turn synopsis producer (wired per session in app/sessions.ts)
│   │   ├── synopsis-stream-handler.ts # Per-turn stream handler: dispatches turn_synopsis into the session ledger
│   │   ├── synopsis-generator.ts    # Haiku turn synopsis generator, one per session (P14)
│   │   └── index.ts                 # Long-lived session core barrel
│   ├── hooks/                           # Claude Agent SDK hook callbacks (session lifecycle, task tracking)
│   │   ├── agent-naming.ts          # PreToolUse hook: stamps `Izzy-` onto Agent/Workflow launch names
│   │   ├── boot-bundle.ts           # SessionStart hook: injects the compact-kind boot bundle
│   │   ├── compaction.ts            # PreCompact/PostCompact hooks driving the compaction lifecycle
│   │   ├── lifecycle.ts             # SessionEnd and other lifecycle hook callbacks
│   │   ├── peer-message.ts          # UserPromptSubmit hook adopting cross-session peer messages
│   │   ├── task-launch.ts           # PostToolUse hook recording sub-agent/workflow/background-shell launches
│   │   ├── task-tracking.ts         # TaskCreated/TaskCompleted observational logging hooks
│   │   └── index.ts                 # Hooks module barrel export
│   ├── browser/                         # Browser automation adapter (conversation-role MCP server only, when configured)
│   │   ├── types.ts                 # BrowserAdapter interface and host policy types
│   │   ├── host-guard.ts            # URL allowlist/host guard for browser navigation
│   │   ├── webview-adapter.ts       # BrowserAdapter implementation over Bun.WebView
│   │   └── index.ts                 # Public exports
│   ├── activity-types.ts               # Agent-owned ActivityType vocabulary and typed activity logger
│   ├── types.ts                        # Platform-agnostic message types (MessageContext, PlatformImage)
│   ├── context-builder.ts              # Memory context loading and user message prefix assembly
│   ├── continuation-prompt-builder.ts  # Continuation note built when human-wait escalation interrupts a running turn
│   ├── bsky-mcp-server.ts              # MCP server: Bluesky operations
│   ├── browser-mcp-server.ts           # MCP server: browser automation (conversation role only, when configured)
│   ├── caldav-mcp-server.ts            # MCP server: CalDAV calendar operations
│   ├── zotero-mcp-server.ts            # MCP server: the shared Zotero group library (when ZOTERO_API_KEY is set)
│   ├── zotero/                         # Zotero tool helpers: pinned URL fetch, addPapers, addItems, file upload/download, output shaping
│   ├── claude-retry.ts                 # Retry logic for Claude API calls
│   ├── contacts-mcp-server.ts          # MCP server: contacts/address book operations
│   ├── discord-mcp-server.ts           # MCP server: Discord message history
│   ├── email-mcp-server.ts             # MCP server: email operations
│   ├── event-summarizer.ts             # LLM-based event summarization for context compression
│   ├── health-mcp-server.ts            # MCP server: read-only per-service health status
│   ├── identity-cache.ts               # Write-through in-memory cache for the agent's core identity context
│   ├── discord-inbox-mcp-server.ts     # MCP server: Discord inbox operations
│   ├── discord-ports.ts                # Discord-specific MCP port contracts
│   ├── live-signals.ts                 # LiveSignals aggregator
│   ├── mcp-helpers.ts                  # Shared MCP server utilities
│   ├── media-mcp-server.ts             # MCP server: video/audio media processing
│   ├── memory-mcp-server.ts            # MCP server: memory tools (view, store, search, list)
│   ├── multimodal-message-builder.ts   # Builds multimodal messages with image support
│   ├── person-context-mcp-server.ts    # MCP server: getPersonContext cross-platform person history (wire name user-context)
│   ├── plugin-loader.ts                # Plugin loading for Agent SDK
│   ├── session-cleanup.ts              # Extracts session IDs from SDK stream events
│   ├── skill-agent-loader.ts           # Syncs agents/skills to scratch/.claude/ at startup
│   ├── stream-event-logger.ts          # Per-instance stream-event logger for partial-work capture
│   ├── stream-extractors.ts            # Typed extractors over raw SDK stream frames
│   ├── stream-tracker.ts               # StreamTracker: streaming progress capture
│   ├── task-list-reader.ts             # TaskListReader: reads Claude task list state
│   ├── text-generator.ts               # Lightweight LLM text generation (Haiku)
│   ├── time-header.ts                  # The product's bound time-header formatter
│   ├── wikipedia-mcp-server.ts         # MCP server: Wikipedia article retrieval
│   ├── index.ts                        # Agent module exports
│   ├── prompts/                        # Agent system prompts
│   │   ├── system-prompt.ts         # Main conductor-session system prompt (identity, peer names)
│   │   ├── subagent-prompt.ts       # System prompt every Isambard sub-agent runs under
│   │   ├── shared-sections.ts       # Prompt fragments shared between session and sub-agent prompts
│   │   ├── helpers.ts               # Shared prompt formatting helpers
│   │   └── index.ts                 # Public exports
│   ├── answer-classifier/              # Answer classification subsystem
│   │   ├── types.ts                 # ClassificationResult enum and MessageToClassify interface
│   │   ├── haiku-classifier.ts      # LLM-based classification using Haiku
│   │   ├── classifier.ts            # AnswerClassifier class
│   │   └── index.ts                 # Public exports
│   ├── history-providers/              # Cross-platform history injection
│   │   ├── coordinator.ts           # PersonHistoryCoordinator: aggregates history across platforms
│   │   ├── types.ts                 # HistoryProvider interface and related types
│   │   └── index.ts                 # Public exports
│   ├── question-registry/              # Question lifecycle management
│   │   ├── registry.ts              # QuestionRegistry: pending questions with timeouts
│   │   ├── types.ts                 # Question types and schemas
│   │   └── index.ts                 # Public exports
│   └── perch/                          # Time-based autonomous activity scheduling
│       ├── types.ts                 # PerchSlot, SuggestionLevel, PerchConfig types
│       ├── schedule.ts              # SLOT_CONFIGS and time-based slot lookup
│       ├── prompts.ts               # Slot name/suggestion-level text for perch turn envelopes
│       ├── envelope.ts              # Perch slot/wrap-up envelope builders
│       ├── perch-driver.ts          # Slot turn lifecycle: submit + wrap-up/interrupt timers
│       ├── scheduler.ts             # PerchScheduler: cron-based hourly trigger with jitter
│       ├── index.ts                 # Public exports
│       └── README.md                # Perch time scheduling design documentation
├── integrations/                    # External service integrations
│   ├── discord/                     # Discord bot integration
│   │   ├── bot.ts                   # Discord adapter: client, event/interaction routing, readiness; open/exit/shutdown/recovery live in src/app/runtime.ts
│   │   ├── handlers.ts              # Event handlers (ready, error, messageCreate)
│   │   ├── client.ts                # Discord.js client factory
│   │   ├── types.ts                 # Branded IDs plus ChannelScope/DM_SCOPE and DiscordMessageContext schema
│   │   ├── messages.ts              # Message splitting (2000-char Discord limit)
│   │   ├── message-coordinator.ts   # MessageCoordinator: debounced message queue per channel
│   │   ├── rate-limiter.ts          # DiscordRateLimiter: rate-limited Discord API calls
│   │   ├── retry.ts                 # Retry logic for Discord operations
│   │   ├── button-builder.ts        # Discord ActionRow button components for question options
│   │   ├── content-type.ts          # Image content type inference for attachments
│   │   ├── interactions.ts          # Button interaction handler for question answer routing
│   │   ├── response-sender.ts       # Shared helpers for routing agent responses
│   │   ├── register-commands.ts     # Consolidated slash command registration (bulk PUT)
│   │   ├── capability.ts            # Discord capability definitions
│   │   ├── colors.ts                # Shared embed color constants (change-detector tested)
│   │   ├── ingress-gate.ts          # Gate that opens once boot recovery has resolved before processing live turns
│   │   ├── arrival-order.ts         # Handles the messages of each channel in the order of their arrival
│   │   ├── mentions.ts              # Whether a message text mentions a user
│   │   ├── map-bounded.ts           # Bounded-concurrency async map helper
│   │   ├── outbox-replay.ts         # Replays queued outbox items as Discord sends on reconnect
│   │   ├── contact-commands.ts      # Contact management Discord slash commands
│   │   ├── allowlist-commands.ts    # Person-allowlist Discord slash commands
│   │   ├── allowlist-interaction-handler.ts # Modal/button interactions for the allowlist saga flow
│   │   ├── calendar-commands.ts     # /calendar slash command (CalDAV registry management)
│   │   ├── index.ts                 # Public Discord integration exports
│   │   ├── approvals/               # Discord UI for admin approvals (the only home of this UI)
│   │   │   ├── interaction-handler.ts  # DiscordOutboundApprovalInteractionHandler: ack, reject modal, result embeds
│   │   │   ├── email-adapter.ts        # Outbound email card → EmailOutboundApprovals
│   │   │   ├── bsky-adapter.ts         # Outbound Bluesky reply/DM card → BskyOutboundApprovals (parses embed fields)
│   │   │   ├── email-embeds.ts         # Inbound email review/unsafe/restricted-access embeds
│   │   │   ├── email-review-handler.ts # Inbound email review buttons (trash/junk/allow/allowlist)
│   │   │   ├── bsky-embeds.ts          # Bluesky reply/DM approval card builder
│   │   │   ├── card-edit-gate.ts       # ApprovalCardEditGate: holds a clicked card during write+edit so a pending edit can't land after a fast outcome edit
│   │   │   └── outcome-delivery.ts     # createApprovedActionOutcomeDelivery: notifies Izzy and edits the approval card on a terminal outcome
│   │   ├── history-provider.ts      # Discord history provider for cross-platform context
│   │   ├── setup/                   # Bot initialization setup modules
│   │   │   ├── presence-setup.ts          # Presence manager, per-session status generators, ledger subscriptions + synopsis attachment
│   │   │   ├── perch-setup.ts             # Perch conductor driver + scheduler configuration
│   │   │   ├── catchup-setup.ts           # Boot-time inbox init and merged conductor catch-up envelope submission
│   │   │   ├── reconnect-catchup.ts       # Search for the messages missed while the Discord connection was lost
│   │   │   ├── coordinator-setup.ts       # MessageCoordinator wiring to the conversation conductor; attachment processing
│   │   │   ├── conductor-processor.ts     # Bridges the conversation conductor onto MessageProcessor
│   │   │   ├── discord-envelope-provider.ts # Builds the platform-agnostic DiscordEnvelopeInput a Discord turn hands to the conductor
│   │   │   ├── event-handler-setup.ts     # Channel registry init, message processing, cleanup handlers
│   │   │   ├── email-setup.ts             # Email MCP server init and WildDuck SSE listener lifecycle
│   │   │   ├── bsky-setup.ts              # Bluesky integration setup and approval callbacks (wires src/integrations/bsky/dm-poller.ts)
│   │   │   └── wake-delivery.ts           # Delivers a background-work wake turn's reply to Discord
│   │   ├── presence/                # Dynamic status updates reflecting agent activity
│   │   │   ├── index.ts                    # Barrel: the module's named exports
│   │   │   ├── types.ts                    # PresencePhase types (idle, thinking, responding, tool-use)
│   │   │   ├── manager.ts                  # PresenceManager: debouncing and rate limiting
│   │   │   ├── presence-view.ts            # composePresence: the ledger -> presence-line projection (renders the turn synopsis) + PresenceThrottle
│   │   │   ├── status-generator-active.ts  # Static status labels for active phases
│   │   │   └── status-generator-idle.ts    # LLM-powered idle status text
│   │   ├── task-board/              # Live-edited Discord embed showing sub-agents, workflows and background shell commands
│   │   │   ├── compose.ts                  # composeTaskBoards: ledgers -> one TaskBoardView per (channel, turn)
│   │   │   ├── render.ts                   # renderTaskBoardEmbed: pure TaskBoardView -> Discord embed renderer
│   │   │   ├── manager.ts                  # TaskBoardManager: posts/edits one embed per board on a trailing throttle
│   │   │   ├── setup.ts                    # Subscribes to the session ledgers and wires the manager
│   │   │   └── types.ts                    # Ledger-shaped inputs, view types, and render output types
│   │   ├── message-history/         # Message search and caching for context
│   │   │   ├── types.ts             # Search types (DiscordSearchResult, SearchParams)
│   │   │   ├── snowflake.ts         # Discord snowflake ID utilities
│   │   │   ├── fetcher.ts           # Discord API message fetcher
│   │   │   ├── search.ts            # Message search service
│   │   │   └── summarizer.ts        # Overflow message summarization
│   │   ├── channel-registry/        # SQLite-backed channel registry with in-memory cache
│   │   │   ├── types.ts             # ChannelStorageRecord, ChannelMetadata, WellKnownChannel types
│   │   │   ├── backend.ts           # ChannelRegistryBackend: SQLite CRUD over the discord_channels table (one holder per well-known role)
│   │   │   ├── manager.ts           # ChannelRegistryManager: write-through cache + shouldProcess filtering
│   │   │   ├── discovery.ts         # Guild channel discovery + channelCreate/Update/Delete handlers
│   │   │   ├── dm-tracker.ts        # DMTracker: on-demand DM channel creation by user ID/username
│   │   │   ├── resolve.ts           # Resolves a channel identifier to a numeric channel ID
│   │   │   ├── response-router.ts   # Maps conductor-mode EnvelopeKinds to their well-known channel targets
│   │   │   ├── sentinel.ts          # @@NO_RESPONSE@@ sentinel detection and stripping
│   │   │   └── index.ts             # Public channel-registry exports
│   │   ├── inbox/                   # Unread message tracking with checkpoint persistence
│   │   │   ├── types.ts              # DiscordChannelCheckpoint, UnreadMessage, UnreadOverview schemas
│   │   │   ├── config.ts             # InboxConfig schema with defaults
│   │   │   ├── checkpoint-manager.ts # CheckpointManager: last-seen timestamps per channel
│   │   │   ├── inbox-manager.ts      # InboxManager: unread queue + startup catch-up loading
│   │   │   ├── seen-messages.ts      # SeenMessages: ids of the messages that Izzy got another way
│   │   │   └── index.ts              # Public exports
│   │   └── attachments/             # Image fetching, conversion, and formatting
│   │       ├── types.ts             # AttachmentMetadata, FetchedImage, StoredAttachment types
│   │       ├── converter.ts         # HEIC/HEIF to PNG conversion
│   │       ├── fetcher.ts           # Fetches image attachments from Discord URLs
│   │       ├── formatting.ts        # Byte formatting and attachment info appending
│   │       └── index.ts             # Public attachment utility exports
│   ├── email/                       # Email integration (WildDuck HTTP API + SSE)
│   │   ├── types.ts                     # Email types (EmailFolder, WildDuckMessage, SearchCriteria)
│   │   ├── wildduck-client.ts           # WildDuck HTTP API client (search, flags, drafts, send)
│   │   ├── wildduck-listener.ts         # WildDuck SSE listener with poll fallback
│   │   ├── email-processor.ts           # Email processing pipeline
│   │   ├── outbound-approvals.ts        # EmailOutboundApprovals: approve/reject operations (no Discord)
│   │   ├── draft-review-state.ts        # Persisted review state for a draft awaiting admin approval
│   │   ├── auth-checker.ts              # Authorization checking for outbound email
│   │   ├── classifier.ts                # Email classification
│   │   ├── classifier-prompt.ts         # LLM prompt for email classification
│   │   ├── history-provider.ts          # Email history provider for cross-platform context
│   │   └── index.ts                     # Public exports (error hierarchy lives in src/errors/email.ts; rate limiter in src/services/rate-limiters/)
│   ├── bsky/                          # Bluesky AT Protocol integration
│   │   ├── types.ts                     # Domain types (BskyPost, BskyNotification, BskyConversation, etc.)
│   │   ├── client.ts                    # BlueskyClient: feeds, posts, DMs, follow/unfollow, validation
│   │   ├── classifier.ts                # Error classifier for Bluesky client errors
│   │   ├── embeds.ts                    # Embed types, normalization, and facet support
│   │   ├── history-provider.ts          # Bluesky history provider for cross-platform context
│   │   ├── rejection-backend.ts         # SQLite backend for admin-rejected posts/DMs
│   │   ├── outbound-approvals.ts        # BskyOutboundApprovals: approve/reject reply and DM operations (no Discord)
│   │   ├── dm-poller.ts                 # Health-gated poller raising an accumulate notification for new Bluesky DMs (moved from discord/setup, #41)
│   │   ├── index.ts                     # Public exports (error hierarchy lives in src/errors/bsky.ts)
│   │   └── checkpoint/                  # Notification/feed checkpoint tracking
│   │       ├── types.ts                 # Checkpoint types
│   │       ├── checkpoint-manager.ts    # Checkpoint persistence
│   │       ├── uri-sanitizer.ts         # AT URI sanitization
│   │       └── index.ts                 # Public exports
│   ├── caldav/                        # CalDAV calendar integration
│   │   ├── client.ts                    # CalDAV client via tsdav
│   │   ├── types.ts                     # Calendar domain types, including the CalendarTimeRange union
│   │   ├── formatter.ts                 # Calendar event formatting with timezone support
│   │   ├── time-range.ts                # The one display-zone policy for CalendarTimeRange (formatter, agenda, change list)
│   │   ├── index.ts                     # Public exports (error hierarchy lives in src/errors/caldav.ts)
│   │   └── calendar-registry/           # Per-user/shared calendar registry in SQLite
│   │       ├── backend.ts               # SQLite CRUD for calendar credentials (three calendar tables)
│   │       ├── open.ts                  # openCalendarRegistry: checks the encryption key at start; the registry, or why calendars are off
│   │       ├── password-encryption.ts   # Encrypts plain-text passwords at start and removes their remains from the file
│   │       ├── resolve.ts               # Resolves a server identifier to a CalendarServerEntry
│   │       ├── types.ts                 # CalendarRegistryScope and registry record types
│   │       └── index.ts                 # Public exports
│   ├── zotero/                        # Zotero Web API v3 client pinned to the shared group, Crossref/arXiv/page metadata (#157)
│   ├── utraque/                       # Utraque schema-2 provider-capacity wire adapter (Codex/DeepSeek quota); a declared boundary element
│   │   ├── provider-capacity.ts         # Parses schema-2 provider reports; invalid schema, non-OK status, and thrown transport failures stay distinct
│   │   └── index.ts                     # Public exports
│   └── anthropic/                     # Direct Anthropic OAuth usage fallback; a declared boundary element
│       ├── usage-fallback.ts            # Parses the direct OAuth usage endpoint, separate from SDK rate-limit frames; never receives utraque headers
│       └── index.ts                     # Public exports
├── storage/                         # Izzy's storage: one local SQLite file (docs/storage-operations.md)
│   ├── expiry.ts                    # EpochSeconds branded type and the expiry arithmetic for the expires_at columns
│   ├── activity-log.ts              # Generic ActivityLogger persistence for cross-platform auto-logging
│   ├── person-allowlist.ts          # Person-ID-keyed allowlist gating outbound writes (allowlist table joined to contacts)
│   ├── person-allowlist-types.ts    # Types for the person allowlist
│   ├── sqlite/                      # The shared SQLite module: every store receives the one open Database
│   │   ├── library.ts               # selectSqliteLibrary: Homebrew's libsqlite3 when installed, once per process
│   │   ├── open.ts                  # openDatabase / openExistingDatabase / openDatabaseReadOnly; pragmas, permission and start checks
│   │   ├── schema.ts                # The schema (SCHEMA_V1_SQL), PRAGMA user_version steps, each migration one transaction
│   │   ├── transaction.ts           # immediateTransaction: BEGIN IMMEDIATE, COMMIT, ROLLBACK on any failure
│   │   ├── column-cipher.ts         # ColumnCipher: AES-256-GCM encryption of single column values
│   │   ├── rewrite.ts               # rewriteDatabaseFile: VACUUM and an emptied WAL, to remove deleted text from the file
│   │   ├── expiry-job.ts            # createExpiryJob: deletes expired rows at start and hourly, then wakes the embedding worker
│   │   ├── content-hash.ts          # contentHash: sha256 of path + newline + content, shared by memories and vector bookkeeping
│   │   └── index.ts                 # Public exports
│   ├── contacts/                    # Cross-platform contacts/address book (contacts, contact_identifiers tables)
│   │   ├── backend.ts               # ContactBackend: SQLite CRUD, resolveIdentifier, findOrCreateContact in one transaction
│   │   ├── utils.ts                 # Kebab-case PersonId generation from a display name
│   │   ├── types.ts                 # Contact types, schemas, and identifier-equivalence helpers
│   │   └── index.ts                 # Public exports
│   ├── memory-tool/                 # Three-layer memory system (identity/state/events; memories, memory_tags tables)
│   │   ├── types.ts                 # Zod schemas, branded types, type guards, factory functions
│   │   ├── backend.ts               # MemoryToolBackend: create/get/update/delete/recordMemoryAccess, one transaction per write
│   │   ├── queries.ts               # list, listByLayer, time-range, tag and scored-state queries
│   │   ├── tags.ts                  # Content preview and tag normalization (lower-case, de-duplicated)
│   │   ├── sigmoid.ts               # sigmoidScore(): frequency × recency decay for state prioritization
│   │   └── index.ts                 # Public exports
│   ├── memory-vec/                  # Production embedding library (node-llama-cpp)
│   │   ├── embedder.ts              # Embedder: wraps node-llama-cpp to produce packed binary embeddings
│   │   ├── ubinary.ts               # Sign-bit packing: float32 vectors -> packed binary (ubinary) format
│   │   ├── paths.ts                 # Cache directory resolution and GGUF filename construction
│   │   ├── version-check.ts         # Loaded llama.cpp release validation (upstream, ≥ b8950 / v0.1.0)
│   │   ├── types.ts                 # Types for the memory-vec embedding library
│   │   └── index.ts                 # Public exports
│   ├── memory-vec-store/            # The vector index inside the main database (memory_vec, memory_embeddings)
│   │   ├── vec-tables.ts            # Loads sqlite-vec, creates/drops the two vector tables, the vector-delete hooks
│   │   ├── search.ts                # searchMemoryVectors: exact nearest-neighbour search with expiry, model and layer enforced
│   │   ├── worker.ts                # createEmbeddingWorker: embeds pending memories in finite passes; pending-count helpers
│   │   ├── types.ts                 # Packed-embedding size and the embedder interface the worker needs
│   │   └── index.ts                 # Public exports
│   ├── models/                      # Empty placeholder directory (.gitkeep)
│   ├── session-journal/             # Session-lifecycle journal (session_journal table)
│   │   ├── backend.ts               # SessionJournalBackend: append/readSince
│   │   ├── types.ts                 # Validation schema for journal entries
│   │   └── index.ts                 # Public exports
│   ├── session-resume/              # Claude Agent SDK session ID persistence (session_resume table, role-keyed)
│   │   ├── backend.ts               # SessionResumeBackend: role-keyed store for storing/retrieving session ID
│   │   ├── types.ts                 # SessionId branded type
│   │   └── index.ts                 # Public exports
│   ├── operational-state/           # Integration replay cursors (operational_state table; Discord inbox + Bluesky feed/notification/DM checkpoints, #57)
│   │   ├── backend.ts               # OperationalStateBackend: read/put/listByPrefix over (owner, name)
│   │   ├── decode.ts                # Tolerant decode of one stored content value
│   │   ├── types.ts                 # Operational-state types
│   │   └── index.ts                 # Public exports
│   └── index.ts                     # Public exports
├── app/                             # Application composition root
│   ├── calendar-integration.ts      # createCalendarIntegration: the calendar service and /calendar handler, or the reason why calendars are off
│   ├── database-key.ts              # withholdDatabaseKey: takes the database encryption key out of process.env before a child process can start
│   ├── storage-layer.ts             # createStorageLayer: opens the SQLite database, builds every store on it, the expiry job and the vector worker
│   ├── discord-infrastructure.ts    # createDiscordInfrastructure: client, registry, history, inbox
│   ├── context-layer.ts             # createContextLayer: context builder for memory-aware agent operation
│   ├── mcp-servers.ts               # createMcpSharedDeps + createMcpServerInstances: builds every MCP server set
│   ├── identity-loader.ts           # loadIdentityContext: bot identity from memory for presence
│   ├── sessions.ts                  # Assembles the conversation and perch conductors and their shared session ambience
│   ├── runtime.ts                   # createSessionSupervisor + startSessions: opens both conductors, cross-session shutdown, boot recovery (#41)
│   ├── quota-poller.ts              # createQuotaPoller: process-wide vendor quota polling lifecycle and ledger fan-out (wire parsing lives in src/integrations/utraque + src/integrations/anthropic, #46)
│   ├── startup-chain.ts             # createStartupChain: single-flight guard so a repeated app.start() never reruns startSessions (#113)
│   ├── lifecycle.ts                 # Signal handlers
│   ├── hot-reload-guard.ts          # Hot-reload guard for the composition root (survives Bun --hot)
│   └── index.ts                     # Composition-root barrel: re-exports every factory above
├── errors/                          # Centralized error hierarchy
│   ├── base.ts                      # IsambardError base class with ErrorCode and typed context
│   ├── codes.ts                     # ErrorCode enum (storage, memory, Discord, presence, email, ...)
│   ├── storage.ts                   # StorageError subtree (ItemNotFound, Validation, DatabaseOpenRefused, TransactionRollbackFailed, contacts)
│   ├── discord.ts                   # DiscordError subtree (InvalidToken, Permission, RateLimit, ...)
│   ├── email.ts                     # EmailError subtree (WildDuck, classifier, processing errors)
│   ├── bsky.ts                      # BskyError subtree (AT Protocol auth, rate limit, validation errors)
│   ├── caldav.ts                    # CaldavError subtree (calendar auth, fetch, timeout, ambiguous-match errors)
│   ├── browser.ts                   # BrowserError subtree (navigation timeout errors)
│   ├── zotero.ts                    # ZoteroError subtree (auth, conflict, rate limit, file, URL-fetch, metadata errors)
│   ├── config.ts                    # ConfigValidationError
│   ├── memory-vec.ts                # MemoryVecError: embedding library error hierarchy
│   ├── vector-index.ts              # Error hierarchy for the memory-vec-store module
│   ├── utils.ts                     # PathSecurityError for file path security validation
│   ├── index.ts                     # Barrel: exports every error class from this module
│   └── README.md                    # Error hierarchy diagram, naming conventions, usage patterns
├── services/                        # Service layer and infrastructure
│   ├── health-registry.ts              # ServiceHealthRegistryImpl: registers services, tracks health, sendEvent()
│   ├── lifecycle-orchestrator.ts       # serviceLifecycleMachine: per-service xstate health/reconnect state machine
│   ├── reconnection-loop.ts            # Reconnection handling with exponential backoff
│   ├── error-boundary.ts               # Process-level uncaughtException/unhandledRejection boundary handlers
│   ├── types.ts                        # Service types (ServiceName, HealthState, minimal logger interface)
│   ├── index.ts                        # Public exports
│   ├── outbox/                         # Reliable message delivery (outbox pattern)
│   │   ├── backend.ts                  # SQLite outbox storage; priority-then-queue-order dequeue that deletes malformed rows in the same transaction
│   │   ├── drainer.ts                  # Outbox message drainer
│   │   ├── health-listener.ts          # Triggers an outbox drain when Discord reconnects
│   │   ├── discord-payload.ts          # Discord-api-types-typed outbox payload schemas
│   │   ├── types.ts                    # Outbox types
│   │   └── index.ts                    # Public exports
│   ├── approved-outbound-action/       # Durable records of admin-approved outbound actions
│   │   ├── backend.ts                  # Row storage, assertTransition, guarded state moves (an UPDATE that names the expected state)
│   │   ├── executor.ts                 # Polling executor; transient/permanent failure classification
│   │   ├── outcome-reporter.ts         # Polling reporter that delivers each durable action outcome to Izzy and its approval card
│   │   ├── outcome.ts                  # Builds the approval-card and Izzy notification copy for action outcomes
│   │   ├── send-timeout.ts             # Races an external send against a deadline and clears its timer when settled
│   │   ├── single-flight-loop.ts       # Coalescing, adaptive-polling loop shared by action executor and outcome reporter
│   │   ├── waking-writer.ts            # Writer wrapper that wakes the executor after a durable approval write
│   │   ├── retry-on-reconnect.ts       # Health listener resetting transient failures on reconnect
│   │   ├── types.ts                    # approved/executed/failed schema and writer interface
│   │   └── index.ts                    # Public exports
│   ├── allowlist-saga/                 # Multi-step Discord UI flow for adding a contact to the person allowlist
│   │   ├── backend.ts                  # Saga row storage; each transition is an UPDATE guarded by the expected state
│   │   ├── executor.ts                 # Saga step executor and typed transitions
│   │   ├── types.ts                    # Zod discriminated union of saga states
│   │   └── index.ts                    # Public exports
│   └── rate-limiters/                  # Generic rate limiting primitives
│       ├── token-bucket.ts             # TokenBucketRateLimiter: refill-over-time token bucket
│       └── index.ts                    # Public exports
├── config/                          # Zod-validated configuration
│   ├── .gitkeep                    # Git placeholder file
│   ├── schemas.ts                   # Configuration schemas (including quota thresholds, task board, inbox)
│   ├── loader.ts                    # Configuration loader from environment variables (env-var)
│   ├── retry-config.ts              # Claude retry policy config (imports retryPolicySchema from @/utils)
│   ├── discord-ids.ts               # Branded ChannelId/GuildId/UserId Zod schemas shared by config/services/agent/Discord
│   ├── interaction-routes.ts        # Closed prefix vocabularies for the Discord interaction-route grammar
│   ├── email-folders.ts             # EmailFolder enum (WildDuck top-level folders)
│   └── index.ts                     # Public exports
└── utils/                           # Shared utilities
    ├── .gitkeep                    # Git placeholder file
    ├── http-fetch.ts                # Minimal typed fetch response and request port for quota adapters
    ├── quota-wire.ts                # Narrow runtime decoders for external provider quota-report values
    ├── time.ts                      # Time formatting (formatRelativeTime, getCurrentTimeContext, ...)
    ├── text.ts                      # truncateToWordBoundary and HARD_MAX_STATUS_LENGTH
    ├── filename.ts                  # sanitizeFilename and deduplicateFilename
    ├── path-validator.ts            # validateFilePath: CWD containment + symlink security checks
    ├── safe-async-handler.ts        # safeAsyncHandler: async event handler → void with error logging
    ├── assert-never.ts              # assertNever(): exhaustiveness helper for discriminated union switches
    ├── interaction-route.ts         # CustomId branded type: encodeCustomId/parseCustomId codec
    ├── index.ts                     # Public exports
    ├── media/                       # Media processing utilities
    │   ├── index.ts                 # Public media-processing exports
    │   ├── types.ts                 # Media types and interfaces
    │   ├── fetcher.ts                # Media file fetching
    │   ├── converters/               # Format conversion
    │   │   ├── heic.ts              # HEIC/HEIF to PNG conversion
    │   │   └── index.ts             # Public image-format conversion exports
    │   └── video/                   # Video processing pipeline
    │       ├── processor.ts         # Main video processor
    │       ├── downloader.ts        # Video downloading
    │       ├── frame-extractor.ts   # Frame extraction from video
    │       ├── scene-detector.ts    # Scene change detection
    │       ├── metadata.ts          # Video metadata extraction
    │       ├── spectrogram.ts       # Audio spectrogram generation
    │       ├── subtitle-extractor.ts # Subtitle/transcript extraction
    │       ├── spawn-runner.ts      # ffmpeg process runner
    │       ├── markdown-builder.ts  # Video analysis markdown output
    │       ├── types.ts             # Video processing types
    │       └── index.ts             # Public video-processing exports
    └── retry/                       # Retry utilities with exponential backoff (Discord + Bluesky only — see Cross-Cutting Patterns)
        ├── types.ts                 # Retry configuration types
        ├── classifier.ts            # Error classification for retry decisions
        ├── delay.ts                 # Exponential backoff delay calculation
        ├── defaults.ts               # Validates the retry policy and merges deps with defaults
        ├── retry-async.ts           # Retry wrapper for async functions
        ├── retry-async-generator.ts # Retry wrapper for async generators
        └── index.ts                 # Public retry utility exports
```

## Roadmaps

- [Short-term (Weeks 1-2)](roadmaps/short-term.md) - Foundation
- [Mid-term (Weeks 3-8)](roadmaps/mid-term.md) - Integrations
- [Long-term (Months 3+)](roadmaps/long-term.md) - Production

## License

[Apache-2.0](LICENSE.md)

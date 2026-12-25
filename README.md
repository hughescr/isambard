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
- **Email Integration** - Inbox reading and outbound email via WildDuck HTTP API, with an Inbox check every five minutes and an admin approval workflow
- **Bluesky Integration** - AT Protocol client for feeds, posts, DMs, and social graph with Discord-based approval workflow
- **Calendar Integration** - Read-only CalDAV access with personal/shared calendar registry via Discord slash commands
- **Zotero Library** - Optional access to the shared "Izzy-Craig Collab" Zotero group: search, read, add and edit items and PDFs. Deleting means the group Trash only (see [docs/zotero.md](docs/zotero.md))
- **Contacts System** - Cross-platform address book with identity resolution for unified person references
- **Media Processing** - Video analysis with scene detection, transcription, and spectrogram generation
- **Wikipedia Lookup** - Article retrieval for knowledge context
- **Self-Improvement** - Designed to propose enhancements via PRs (requires human approval)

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

The per-turn provider line combines Codex and DeepSeek data from utraque's provider report with Anthropic windows emitted by the Claude Agent SDK. SDK quota events arrive only while Izzy is active and cannot observe Craig's external Claude spend while Izzy is idle. Percentages are 0–100 values, and estimates of remaining tokens are rough. Calculated API-reference cost is neither an invoice nor a subscription quota weight. See the provider terms for [Claude Max](https://support.claude.com/en/articles/11049741-what-is-the-max-plan), [Codex](https://learn.chatgpt.com/docs/pricing), and [DeepSeek API pricing](https://api-docs.deepseek.com/quick_start/pricing/).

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
   PERCH_INTERRUPT_GRACE_MINUTES=2
   PERCH_TEST_MODE_FORCE_SLOT=
   PERCH_TEST_MODE_TRIGGER_ON_STARTUP=false
   ```

   **CalDAV calendar** credentials are managed per-user via Discord `/calendar` slash commands (stored in the SQLite database's calendar tables, the passwords encrypted with `DATABASE_ENCRYPTION_KEY`), not in the 1Password item.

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
   bun run start   # scripts/start.sh: op run with both env files, then bun --no-env-file src/index.ts
   ```

## Development

See [.claude/CLAUDE.md](.claude/CLAUDE.md) for the development rules (test-first work, quality gates, lint exceptions) and [docs/architecture.md](docs/architecture.md) for how the code is organised.

| Command | Description |
|---------|-------------|
| `bun run deploy:running` | Deploy local `develop` to `running/` and restart Izzy (see below; not a rollback command) |
| `bun run start` | Start Izzy; a changed file takes effect at the next start |
| `bun run test` | Run tests |
| `bun run mutate` | Mutation testing (Stryker), LLM mutator frozen to cached mutants |
| `bun run mutate:discover` | Mutation testing with the LLM mutator unfrozen, growing the cache within its per-run budget — see [docs/mutation-testing.md](docs/mutation-testing.md) |
| `bun run lint` | Lint gate: Oxlint, ESLint on `package.json` only, the ast-grep scan and the Stryker directive checker |
| `bun run check:ast-grep` | The ast-grep scan alone |
| `bun run typecheck` | TypeScript validation (root `tsconfig.json`, then `src/tsconfig.json`) |

### Worktrees and deployment

The project uses git worktrees to separate development from production execution, so that an edit in the main directory does not change the files that the running instance uses:

| Directory | Branch | Purpose |
|-----------|--------|---------|
| `.` (root) | `develop` | Active development |
| `running/` | `running` | Isolated production execution, with its own `isambard.local.env` |
| `scratch/izzy-codebase/` | `izzy-codebase` | Izzy's code access |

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

## License

[Apache-2.0](LICENSE.md)

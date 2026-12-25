# Isambard Architecture

This is the map: the modules, the reasons for their layers, the stores, the order of start and stop, the ways in which something leaves the process, and what a session knows when it starts.

It does not describe behaviour. How a part behaves, and why, is explained once: in the file that owns it, next to the code. The tables below name that file. Change this document only when a module, an import direction, a store or a contract between modules changes.

## Module Map

One row per module of `boundaries.config.mjs`, lowest layer first.

| Module | What it owns | Read first |
|---|---|---|
| `src/utils/` | Functions without application state: time, text, retry, bounded fetch, path containment, delivery codes, media processing | `index.ts` |
| `src/errors/` | One class per kind of failure, all under `IsambardError`, with the context to log | `base.ts` |
| `src/config/` | Zod schemas, the loader of the settings, the environments given to child processes, the `ChannelId` and `UserId` brands | `schemas.ts`, `loader.ts`, `sdk-environment.ts` |
| `src/storage/` | The SQLite file: schema, transactions, expiry, search indexes, and the stores that need nothing above them | `sqlite/schema.ts`, `sqlite/open.ts` |
| `src/services/` | Work that must survive a crash or an outage and belongs to no platform: outbox, approved actions, allowlist saga, service health, reconnection | `outbox/`, `approved-outbound-action/`, `health-registry.ts` |
| `src/agent/` | Izzy: the sessions, the prompts and context, the perch schedule, and every MCP server (tool set) | `session/conductor.ts`, `context-builder.ts`, `prompts/` |
| `src/integrations/email/` | The WildDuck client and listener, the classifier of incoming mail, drafts and their approval state, the preview server | `wildduck-client.ts`, `outbound-approvals.ts` |
| `src/integrations/bsky/` | The Bluesky client, the DM poller, approval state, delivery checks | `client.ts`, `dm-poller.ts` |
| `src/integrations/caldav/` | The CalDAV client and the calendar registry | `client.ts`, `calendar-registry/` |
| `src/integrations/discord/` | The bot, the inbox, sending, the approval cards of every platform, presence, the task board | `bot.ts`, `capability.ts`, `message-coordinator.ts` |
| `src/integrations/zotero/` | The Zotero, Crossref and arXiv clients | `client.ts`, [zotero.md](zotero.md) |
| `src/integrations/typesafe/` | The optional Jev classifier of outbox failures | `jev-outbox-failure-classifier.ts` |
| `src/integrations/utraque/` | Quota numbers from the local model gateway | `provider-capacity.ts` |
| `src/app/` | The composition root: builds the parts, connects them, opens and closes the sessions | `runtime.ts`, `sessions.ts`, `storage-layer.ts` |
| `src/index.ts` | The entry point: `createApp()`, and the order of start and stop | itself |

Outside `src/`: `agents-skills-plugins/` holds the skills and agents that the app copies to `scratch/.claude` at start. `tools/` and `scripts/` hold programs that never run inside Izzy. `scratch/` is Izzy's own working directory and a separate repository.

## Layering

`boundaries.config.mjs` is the list of allowed imports. It denies by default, and `bun run lint` enforces it. The shape is:

```
utils → errors → config → storage → services → agent ⇄ {email, bsky} → {discord, caldav} → app → index.ts
```

It is not one ladder. The reasons for the edges that surprise:

- **`agent` uses the platforms, and the platforms use `agent`.** The MCP servers live in `agent` and call the clients. The approval services and history providers of `email` and `bsky` implement types that `agent` declares. For `email` the policy allows types only, in both directions. The email tools and the perch context need a few of its functions too; each such import carries a one-line exception with its reason.
- **`agent` imports `caldav`, never the reverse.** The calendar is a data source. The session core uses its time functions, so that "today" means one thing.
- **`agent` never imports `discord`.** It declares what it needs in `src/agent/discord-ports.ts`, and `app` supplies it. So the session core runs in tests without a Discord client, and a session can be open while Discord is offline.
- **`discord` imports `email`, `bsky` and `caldav`.** An approval is a question to one person, so the cards, buttons and forms of all platforms live in one place, `src/integrations/discord/approvals/`. The platform modules take ids and decisions, never Discord interactions.
- **`services` and `storage` know no platform.** A service is given the function that sends, so delivery rules are tested without a network. The two session stores take their row types from `agent`, as types only, with an exception at the import.
- **`utils` may import `errors` in the few files that throw typed errors.** The policy file lists them.
- **`app` may import everything, and only `src/index.ts` imports `app`.** Wiring in one place keeps the other modules free of it.

A second fence covers one library. Only `src/integrations/discord` and `src/app` may import `discord.js` and `@discordjs/*` (`no-restricted-imports` in `oxlint.config.ts`). Other code takes the types of the wire format from `discord-api-types/v10`. The one exception is `src/agent/discord-mcp-server.ts`, which hosts the Discord tools beside the other MCP servers and says so at its import.

[adding-a-platform.md](adding-a-platform.md) lists the steps for a new integration.

## Module Boundaries

`boundaries.config.mjs` holds the policy (`modules`, `allow`, `allowTypeOnly`, `exceptions`), and `oxlint.config.ts` extends it. Every file under `src/` must belong to a module. The plugin `@hughescr/oxlint-plugin-module-boundaries` applies four rules, with ids `@hughescr/module-boundaries/*`:

- `dependencies`: an import must follow an allowed edge, only as a type along a type-only edge, and must enter the other module through its `index.ts`.
- `no-internal-in-barrel`: an `index.ts` must not export a symbol tagged `@internal`.
- `no-cross-module-internal`: production code must not import another module's `@internal` symbol.
- `no-star-export-from-non-barrel`: an `index.ts` must not `export *` from a file that is not itself an `index.ts`.

`@internal` marks a symbol that is exported for its own module only. An `index.ts` exports what other modules use and nothing more. `bunx knip --tags=-nosuchtag` lists unused exports, but it can miss an unused `index.ts` entry that another `index.ts` passes on with `export *`. `bun run dead-code` alone does not list them, because the `tags` line in `knip.config.ts` limits it to symbols tagged `@internal`. Tests may import any file directly, so that the public surface does not grow for them.

## Data Layer

All of the application's own data is in one SQLite file. `src/app/storage-layer.ts` opens it once and hands that open `Database` to every store. The path is `storage.dbPath` (`ISAMBARD_DB_PATH`), by default `~/Library/Application Support/Isambard/isambard.sqlite`. [storage-operations.md](storage-operations.md) covers creating, resetting and restoring it. The only copy on another disk is the one that Time Machine makes.

### Stores

| Store | Tables | Owner | Kept |
|---|---|---|---|
| Memories | `memories`, `memory_tags` | `src/storage/memory-tool/` | until deleted; events until they expire |
| Memory revisions | `memory_revisions` | `src/storage/memory-revisions/`, written by triggers | for good |
| Search by words | `memory_fts`, `memory_revisions_fts` | `src/storage/memory-fts/`, `src/storage/memory-revisions/` | derived; rebuilt when missing |
| Search by meaning | `memory_vec`, `memory_embeddings` | `src/storage/memory-vec-store/`, `src/storage/memory-vec/` | derived; only when `vectorIndex` is configured |
| Contacts | `contacts`, `contact_identifiers` | `src/storage/contacts/` | until deleted |
| Allowlist | `allowlist` | `src/storage/person-allowlist.ts` | until revoked |
| Calendars | `calendar_registrations`, `calendar_servers`, `calendar_entries` | `src/integrations/caldav/calendar-registry/` | until removed; passwords encrypted |
| Discord channels | `discord_channels` | `src/integrations/discord/channel-registry/` | until the channel is gone |
| Session journal | `session_journal` | `src/storage/session-journal/` | 30 days |
| Session resume | `session_resume` | `src/storage/session-resume/` | the latest of each session |
| Positions and marks | `operational_state` (owner, name) | `src/storage/operational-state.ts` | until replaced |
| Outbox | `outbox` | `src/services/outbox/` | until delivered; 24 hours by default |
| Approved actions | `approved_actions`, `approved_action_admin_pings` | `src/services/approved-outbound-action/` | 30 days, and longer while an action is open or its outcome is not reported |
| Allowlist changes in progress | `allowlist_sagas` | `src/services/allowlist-saga/` | 30 days |
| Open Bluesky approval requests | `bsky_approval_requests` | `src/integrations/bsky/approval-request-backend.ts` | 7 days |
| Bluesky rejections | `bsky_rejections` | `src/integrations/bsky/rejection-backend.ts` | 30 days |
| Notices to Izzy | `pending_notices` | `src/app/pending-notices.ts` | until a turn that carried them completes |

Three kinds of state live elsewhere. The approval and rejection of an email draft are stored on the draft in WildDuck, so they disappear with it (`src/integrations/email/draft-approval-meta.ts`). The transcripts belong to the Agent SDK, and nothing deletes them. The task list is a set of files that the SDK writes (`src/agent/task-list-reader.ts`).

### Contracts between the stores

- **A missing file is an error.** The application opens only an existing file, because an empty database would look like a healthy Izzy without a memory. Creating one is a separate command.
- **A transaction is synchronous.** `immediateTransaction` runs `BEGIN IMMEDIATE`, and nothing inside it may wait: no network, no model, no timer. A change and the notice about it go into one transaction.
- **A guard is a condition in the `UPDATE`.** "Only if it is still pending" is part of the statement, and the row count is the answer. A read followed by a write is not a guard.
- **What a query can answer is not stored.** The search indexes are the exception, and they can be rebuilt.
- **A second process gets SQLite's own locks and nothing else.** Running two copies of Izzy is not supported: each row stays correct, but both copies would answer.
- **The schema moves in numbered steps** (`src/storage/sqlite/schema.ts`). A released step is never edited. An older build refuses a newer file, and no copy is made before a step.
- **Expiry is a column, and a job deletes.** `src/storage/sqlite/expiry-job.ts` runs at start, before anything can send, and then every hour.
- **Operational rows are not memories.** Positions, journal rows and outbox rows have their own tables, so memory search and scoring never see them.

### Memory paths

`/identity/` is who Izzy is, and goes into the system prompt. `/state/` is what matters now, and its most relevant items go into the context. `/events/` is what happened, and expires. `/users/{userId}/` is about one person, and goes into the turns of that person. `src/storage/memory-tool/` computes relevance, and `src/agent/context-builder.ts` decides what to show.

### Session journal

`session_journal` records what each session was asked and what was delivered (`src/agent/session/journal.ts`). It is for recovery, not for history: `src/agent/session/recovery.ts` reads it at the next start.

Delivery is at least once. The reply is sent first and recorded after, so a crash between the two can send that reply again at the next start. The other order would lose replies. Only the conversation's undelivered replies are sent at the next start. A message in the perch channel whose answer was neither sent nor queued stays unhandled instead, and the next start gives it to the conversation. The summary that a compaction makes is not in the journal; only the SDK's transcript has it.

## Start and Stop

`buildAppLifecycle` in `src/index.ts` builds everything. If a step fails, the owners built so far are closed in the reverse order. The order follows the dependencies:

1. Configuration, health registry, embedding model. The database key is taken out of the environment, so that no child process gets it.
2. Storage: open the file, bring the schema up to date, check the indexes, build the stores.
3. The Discord client and the capability that sends through it; allowlist, approvals, notices.
4. Email, Bluesky, calendars, Zotero. A platform that is down does not stop the build. Email and Bluesky connect here, and a failure starts their reconnection loop. Calendars and Zotero are not contacted until something needs them.
5. The two conductors, built but not opened; the bot; the session supervisor.

`App.start()` runs in this order:

1. The first expiry pass, before anything can send, so that expired rows are normally gone by then. It is not a guarantee: when the cleanup of a table fails, that is logged and the start goes on, and the outbox does not check expiry itself.
2. The session chain, in the background. It waits until the bot is ready.
3. The Discord login. A failure starts the reconnection loop, and the start goes on.
4. The email listener, the slash commands, the executor and reporter of approved actions, the quota poller, the Bluesky poller.

The session chain is `startSessions` in `src/app/runtime.ts`:

1. Open the conversation session: resume the last one, else start a fresh one, with 30 seconds for each attempt. If the fresh one fails too, the process exits with code 1. An identity that cannot be read in two attempts ends the start earlier, before the Discord login, with the same exit code; if only perch cannot read it, Izzy runs without perch. There is no fallback agent, and nothing starts Izzy again but a person.
2. Replay the pending notices.
3. Open the perch session. If this fails, Izzy runs without perch.
4. Connect presence, task board, perch and message handling to the sessions. The bot receives messages before that, from the moment it is ready: it saves the receipt of each one at once, and holds the message at the gate.
5. Recover: read the journal, answer the messages that were received but not handled, then open the gate for live messages. The gate holds those back until then, so that old messages are answered first. `src/agent/session/boot-sequence.ts` owns this order.

A session that is lost later and cannot be opened again has the same result: without the conversation Izzy tells the admin, stops in the order below and exits with code 1; without perch the rest goes on (`sessionLost` in `src/app/runtime.ts`).

`App.stop()` is a list of steps in `src/index.ts`. Each step settles before the next begins, and a failure does not skip the rest. One rule gives the order: **stop what starts work, then finish the work, then close what the work needs.**

1. Session chain, reconnection loops, pollers, drainer, executor, reporter, subscriptions, email listener: no new work.
2. The bot and the sessions together. New messages and clicks are refused, running turns may finish within a limit, their replies go out, and the Discord client closes.
3. Browser, email preview and WildDuck client. They stay open until here, because a running turn may still use them.
4. The storage: expiry job, embedding worker, database last.
5. Health registry.

The stop has one deadline, `session.shutdownDeadlineMs`. Ten seconds after it, the process exits by force (`src/app/lifecycle.ts`). Work that is still running at the deadline is left behind and not cancelled, and the next start may repeat it.

A process starts the application once and stops it once; a start after a stop is an error (`src/app/startup-chain.ts`). A changed file takes effect at the next start of the process.

## Ways to Send Something Out

Three questions separate the rows: does it survive a crash, who approves it, and what happens when the answer to the request is lost. `discord/` stands for `src/integrations/discord/`.

| What | Path | Durable | Approval | When the outcome is unknown |
|---|---|---|---|---|
| Izzy's reply to a turn (message, perch, catch-up, background result) | `Conductor.deliver` → `discord/response-sender.ts` → `DiscordCapability.sendText` | outbox | none | the outbox looks for the delivery code, then retries |
| `sendDiscordMessage`, text only | `DiscordCapability.sendText` | outbox; a definite refusal goes back to Izzy instead | none | the same |
| `sendDiscordMessage` with files or a new thread; `askUserQuestion` | `discord/direct-send.ts` | no | none | looks for the code, then tells Izzy |
| Approval cards and mail notifications | `DiscordCapability.sendToChannel` | outbox | none | the same as for text |
| Email to a person on the allowlist | `src/agent/email-mcp-server.ts` → WildDuck | the draft stays in WildDuck | the allowlist | looks in Sent, then tells Izzy |
| Bluesky reply or DM to a person on the allowlist | `src/agent/bsky-mcp-server.ts` → client | no | the allowlist | Izzy gets the error |
| Email, Bluesky reply or DM to anyone else | draft in WildDuck, or row in `bsky_approval_requests` → approval card → `approved_actions` → `src/services/approved-outbound-action/executor.ts` | row | the admin | looks for the message, never sends again blindly, asks the admin after a day |
| Outcome of an approved action, on its card | `discord/approvals/outcome-delivery.ts` | row | none | edits the card again at the next pass |
| Presence and task board | `discord/presence/`, `discord/task-board/` | no | none | the next update replaces it |
| Zotero changes | `src/agent/zotero/` → client | no | none | Izzy is told that the change may have happened |
| A notice to Izzy (health, discarded message, outcome) | `NotifyFn` of `src/agent/session/notification-bridge.ts`; through `PendingNotices` when it must not be lost | row, if through `PendingNotices` | none | submitted again at the next start |

### Outbox pattern

A message for Discord is one row, whatever its length. The parts of a long message go out in order, and the row records how far it got. Each part carries a code in its text (`src/utils/delivery-code.ts`), so after a lost answer the sender can look in the channel instead of guessing. `src/services/outbox/drainer.ts` owns retry and the attempt limit, and `backend.ts` beside it owns expiry. `src/integrations/discord/outbox-replay.ts` owns how to look.

Izzy gets a notice about a discarded row, except when it held a mail notification for the admin (`src/integrations/discord/outbox-discard-notice.ts`). One limit is an open issue: the attempt limit needs a database that can be written. When the writes of a full batch fail, those rows hold up the ones behind them (#271).

### Approval pattern

The admin decides in Discord, and the decision is recorded as a row that is born `approved`. The executor claims a row before it calls the platform, and settles it after. A lost answer makes the row `unverified`, never `failed`: the executor sends a `failed` row again, for at most three days after its approval, and an `unverified` one only after a check or a decision by the admin. `src/services/approved-outbound-action/types.ts` describes the states. An approval of an email covers the exact draft that was shown, so an edited draft needs a new one (`src/integrations/email/outbound-approvals.ts`).

## Agent Subsystem

- **Context** (`src/agent/context-builder.ts`, `src/agent/session/context-policy.ts`): what is true for the whole session is said once, and a turn of the conversation carries only what changed since. Perch gets its full context in each slot.
- **Prompts** (`src/agent/prompts/`): text only, tested without a call to a model.
- **Tools** (`src/agent/*-mcp-server.ts`): one file per tool set. A tool returns its failure as a result that Izzy can read, and does not throw (`src/agent/mcp-helpers.ts`). A tool whose service is offline in the health registry is refused with the reason.
- **Text without a session** (`src/agent/text-generator.ts`): one short query without tools, for classifiers, status lines and summaries.
- **Perch** (`src/agent/perch/`): the time that Izzy has alone. The table of the slots is in `src/config/perch-slots.ts`.
- **Files** (`src/utils/path-validator.ts`, `src/utils/contained-fs.ts`, `src/utils/media/`): a path that comes from Izzy or from outside is checked against the folder that it must stay in.

## Platform Integrations

Each platform has a client that owns authentication, retry and the types of the wire. What happens after an outage differs:

- Discord, email and Bluesky report to the shared health registry (`src/services/health-registry.ts`), and a reconnection loop brings each one back (`src/services/reconnection-loop.ts`). For Discord the loop is only for a failed login and for a connection that `discord.js` gives up; `discord.js` repairs every other lost connection itself, and the registry does not show it.
- CalDAV reports to the registry too, but has no loop. While it is offline its tools are refused, and the next successful read, normally the one for a session's context, marks it online again.
- Zotero is not in the registry. Each request finds out for itself, and the error goes to Izzy.

The platforms:

- **Discord** is the only place where people talk to Izzy directly, and the only place for approvals. The inbox keeps two positions for each channel, received and handled. What lies between them is answered at the next start (`src/integrations/discord/inbox/inbox-manager.ts`). When a receipt cannot be saved, or a failed lookup leaves open whether a message is for Izzy, Izzy gets the message. Messages that Izzy can have missed while the connection was lost are unread mail: the inbox keeps where each such gap begins and ends, and searches it after every new Discord session (`src/integrations/discord/setup/reconnect-catchup.ts`) and at every start, until the search has succeeded and Izzy has been told, for at most 7 days.
- **Email** uses WildDuck's HTTP API and not IMAP. A UID belongs to one mailbox, and a move or an edit gives a new one, so a message is named by mailbox and UID. A classifier reads incoming mail before Izzy does, and mail that it judges unsafe never reaches a session. [email-preview.md](email-preview.md) covers the preview pages.
- **Bluesky** identifies an account by its DID. Whether Izzy sees it depends on the tool: `listConversations` and `getDirectMessages` turn DIDs into handles; `getProfile`, `getPost`, `getAuthorFeed`, `searchPosts` and `getFeed` return them as they are.
- **CalDAV** is only read. A calendar is personal or shared, and an agenda that could not be read completely says so.
- **Zotero** is one group library. Without `ZOTERO_API_KEY` its tools do not exist. [zotero.md](zotero.md) covers setup and use.

Contacts join the platforms. A person has identifiers on each of them, and an identifier can belong to more than one contact, so a lookup can give several. The ids that only code needs are under `_internal`, and are removed before Izzy sees a contact.

## Configuration

`src/config/loader.ts` reads every setting from the environment. Each variable is on one of two lists there, plain or secret, and `src/config/sdk-environment.ts` keeps the secret ones out of child processes. Other modules take their settings as arguments. A relative path resolves inside `scratch/`, because that is the working directory of the running process.

## Error policy

Choose by asking two questions: is this an MCP tool handler, and can the caller continue without the result?

- **Return a tool error** in an MCP tool handler: `return mcpErrorResult(...)`, with a message that the agent can act on. Do not let the handler throw.
- **Log and degrade** when the caller can safely continue without the result (an optional context section, for example): `logger.warn` with the error, then return `undefined`.
- **Throw** when continuing would be unsafe: authentication, configuration, broken invariants, data integrity.
- Throw a class from `@/errors`, never a plain `Error` (lint refuses it). Extend the nearest domain class (`StorageError`, `EmailError`, ...).
- Add a new class only for a failure that needs its own handling or its own context data; otherwise reuse one.
- The log prints the message and `context` of Isambard's own errors, but only the name, code and status of any other error. So keep credentials and the text of other software out of both: a caught error's text, a response body, program output, a private URL, mail or calendar text. Attach the caught error as `cause` (`withCause`), and give the full text to Izzy or a person with `withReaderText` and `readerText`.
- Log a caught value itself under `error` or `err`, and never put a text of your own under these two keys: the log hides it.

## Testing

- A new case goes into the test file of the source file that it tests: `src/agent/x.ts` has `tests/unit/agent/x.test.ts`. Its title says what the code does.
- A fake that two files need lives in `tests/helpers/`. A test that needs a database uses `tests/helpers/sqlite-test-db.ts`, which has the real schema.
- `tests/unit/` tests one module. `tests/integration/` tests the connections between modules.
- Time is a fake clock. No test calls a model or a live service.
- [mutation-testing.md](mutation-testing.md) covers the mutation gate.

The fake of the Agent SDK cannot show everything that the SDK does. A new way to open a session is tried once against the real one, as `.claude/CLAUDE.md` says.

## Linting

`bun run lint` runs four checks, and all must be clean:

- **Oxlint** (`oxlint.config.ts`) extends `@hughescr/oxlint-config-default`, its `bunTest` export and `boundaries.config.mjs`. It adds the project's own policy: the Discord fence, the import order, the overrides for tests. It must run under Bun and from the root of the repository. Rules that need types use the nearest `tsconfig.json` of each file.
- **ast-grep** (`bun run check:ast-grep`) refuses shapes of syntax. `sgconfig.yml` loads the project's rules from `.ast-grep/` and the shared ones from `node_modules/@hughescr/oxlint-config-default/ast-grep`. The `message` of a rule says what to do instead, and `tests/unit/tools/ast-grep-rules.test.ts` tests the rules. The `sonar-*` and `security-*` rules find literal patterns; they do not follow data.
- **ESLint** (`eslint.package-json.config.mjs`) checks `package.json` and nothing else.
- **The directive checker** (`tools/stryker-directive-check.ts`) checks the comments that exclude a mutant.

**Child processes.** Use `buildChildEnvironment()` for `Bun.spawn` and `Bun.spawnSync`, and do not import `node:child_process`. Give the SDK `options.env` from `buildSdkEnvironment('text')` for a single query and from `buildSdkEnvironment('session')` for a session that runs shell tools. The ast-grep rules scan `src/`, `scripts/` and `tools/`, but see only options that are written at the call. When the options are built elsewhere, test the resulting environment itself.

**Exceptions.** Fix the code first. If an exception is right, put it on the line above, with the rule and the reason:

- Oxlint: `// eslint-disable-next-line <rule> -- <reason>`. Use the id as it is reported. Rules from ESLint plugins have an alias: `eslint-core/…`, `unicorn-js/…`, `import-x-js/…`, `n-js/…`, `jest-js/…`.
- ast-grep: `// ast-grep-ignore: <rule-id> -- <reason>`. A shared rule has one id per language: the base id in TypeScript, `<id>-javascript` in JavaScript (also `.mjs` and `.cjs`), `<id>-tsx` in TSX.

Never use `eslint-enable` or `oxlint-enable`: an exception covers one line, not a region. Under `src/` a whole file can never be excepted. Elsewhere that is allowed only before the first line of code. A comment cannot configure a rule or declare a global; that belongs in `oxlint.config.ts`. Oxlint obeys these directives in `//` comments as well as in `/* */` comments, so the ast-grep rules check both. An unused exception is an error, but not every duplicate is found, for example a line that is excepted in a file that is already excepted.

## Session Architecture

Izzy runs as two long-lived Agent SDK sessions, `conversation` and `perch`. Each stays open for days and is resumed after a restart. There are two so that a person does not wait for work that Izzy started alone. They can write to each other, as `Izzy-main` and `Izzy-perch`.

The files are in `src/agent/session/` unless the table says otherwise.

| Part | File | Contract |
|---|---|---|
| Conductor | `conductor.ts` | The only writer to a session. One turn at a time. It holds the queue while the session is compacted or opened again. It replaces a session that sends nothing for a running turn for 30 minutes. |
| Envelope | `envelope.ts` | The form of everything that enters a session: what it is, who it comes from, and when. |
| Ledger | `ledger.ts` | What is happening now, computed from the SDK's frames. Presence and task board read it. |
| Journal, recovery | `journal.ts`, `recovery.ts` | What must be known after a crash. Never used for live state. |
| Delivery guard | `delivery-guard.ts` | A reply that is recorded as delivered is not sent again. |
| Compaction | `compaction-guard.ts` | The application asks for a compaction between turns, before the SDK would do it in the middle of one. A compaction that fails, whoever started it, stops holding the queue after 5 minutes at the latest. |
| Cost ceiling | `cost-ceiling.ts` | Pauses perch when the cost of the day passes the limit. The conversation goes on. |
| Perch driver | `src/agent/perch/perch-driver.ts` | A slot is never suspended and resumed: it finishes, is interrupted at its time limit, or is withdrawn before its turn starts. The catch-up at start is an ordinary turn too. |

The application does not start every turn. When a background task ends, or the other session writes, the SDK starts a turn itself. The conductor adopts it, so that its reply has a channel and its end is recorded. Such a turn can run ahead of a message that the application has already sent. Its own result then ends it, and the message's turn stays open. The SDK can also put the notice of a task's end into a turn that already runs, so the task gets no turn of its own. The report belongs to the channel that started the task. If the turn was for another channel, the conductor asks Izzy once for the report, in a short turn for the right channel. It waits 5 seconds first, in case the task's own turn still comes. It asks in the same way when the task's turn was interrupted because a person was waiting.

The tool servers are built once per session, because the SDK connects each to one session. What they share, such as clients, locks and stores, is built once (`src/app/mcp-servers.ts`). Only the conversation has the browser.

### What a session start puts into the context

The SDK sends nothing, not even the session id, before it has read a first message. So the conductor opens every session with a short message, `[BOOT]`, and the context travels in it. The SDK calls our hook for a session start only after a compaction (anthropics/claude-agent-sdk-typescript#465), so only that case uses the hook. `src/agent/session/boot-bundle.ts` owns the content.

| Start | When | Conversation | Perch |
|---|---|---|---|
| `fresh` | no session to resume, or the resume failed | state, events of the last 24 hours, task list, channels, recent people, running tasks | task list, the full perch context, lost tasks, undelivered replies |
| `restart_resume` | the process was down and the transcript is there | running tasks; normally nothing | lost tasks, undelivered replies, running tasks |
| `compact` | a summary has just replaced the transcript | state, events since the last mark, task list, running tasks | task list, the full perch context, running tasks |
| `reopen` | the session was replaced while the process ran | nothing; `[BOOT]` names the cause and the lost tasks | the same |

- The lost tasks and undelivered replies of the conversation come with the catch-up turn from Discord, because that turn can answer them.
- A `reopen` whose resume fails gets the `fresh` content, without the parts that its `[BOOT]` already names.
- Every start with content begins with the time, what the other session is doing, and the quota.
- Identity is never in this table. It is in the system prompt, which the SDK fixes when a session opens. A change to it closes and resumes the session (`Conductor.requestReopen`).
- The system prompt is passed with `snapshot: false`. Otherwise a resumed session would keep the prompt and tools that it was first opened with (`src/agent/session/query-options.ts`).

After the start, a turn of the conversation carries only what changed: what is known about the person, new events, the state, the calendar and the health of the services. `src/agent/session/context-policy.ts` keeps the marks. A compaction clears them, except the mark for events and the state that its own start text showed.

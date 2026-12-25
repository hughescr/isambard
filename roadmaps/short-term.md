# Short-Term Roadmap

## Completed: Bluesky Integration (Full Read/Write/DM)
- ✅ AT Protocol client library (`@atproto/api`) integration
- ✅ Read timeline, feeds, and notifications
- ✅ Search posts and profiles
- ✅ Like posts
- ✅ Idempotent `follow` and `unfollow` (split from `toggleFollow`)
- ✅ Write capabilities: `sendPost`, `replyToPost` with allowlist-gated Discord approval workflow
- ✅ DM support: `listConversations`, `getDirectMessages`, `sendDirectMessage` with approval
- ✅ Safety rails: fail-closed guard, DID resolution, self-reply bypass
- ✅ Grapheme-based text validation (`validatePostText`, `validateDMText`)
- ✅ 14 MCP tools: `getFeed`, `getNotifications`, `searchPosts`, `getPost`, `getProfile`, `getAuthorFeed`, `likePost`, `follow`, `unfollow`, `sendPost`, `replyToPost`, `listConversations`, `getDirectMessages`, `sendDirectMessage`
- ✅ Config via environment variables (`BSKY_HANDLE`, `BSKY_APP_PASSWORD`)
- ✅ 100% mutation score

## Completed: Calendar Access (Read-Only)
- ✅ Read-only event queries via `tsdav` (CalDAV)
- ✅ MCP tools: `getCalendarEvents`, `getUpcomingEvents`, `listUserCalendars`
- ✅ Calendar changes included in conversation turns via `ContextPolicy`, with a full agenda in perch turns via `ContextBuilder`

## Completed: Contacts System
- ✅ SQLite-backed contact storage with cross-platform identity resolution
- ✅ Indexed identifier lookups (`contact_identifiers` by platform and normalized value)
- ✅ Discord slash commands: `/contact add`, `/contact list`, `/contact delete` with confirmation buttons
- ✅ Contacts MCP server for agent access (lookupContact, searchContacts, createContact, updateContact, deleteContact)
- ✅ Fuzzy name matching and multi-platform identifier support (Discord, Email, Bluesky)
- ✅ 100% mutation score

## Completed: Cross-Platform History & Activity Logging
- ✅ `PersonHistoryCoordinator` aggregating history from Discord, Email, and Bluesky providers
- ✅ Platform-specific history providers (Discord message history, Bluesky feed, email)
- ✅ Activity auto-logger for recording cross-platform interactions
- ✅ User context MCP server for cross-platform awareness
- ✅ 100% mutation score

## Completed: Video/Media Processing
- ✅ Full video processing pipeline: scene detection, frame extraction, transcription, spectrogram
- ✅ Media MCP server extracted as generic cross-platform tool (analyzeVideoFromUrl, analyzeLocalVideo, getVideoFrames, generateSpectrogramFromAudio)
- ✅ ffmpeg-based processing with spawn runner and timeout protection
- ✅ Video analysis markdown builder for structured output
- ✅ 100% mutation score

## Completed: Service Infrastructure
- ✅ Health registry for service status monitoring
- ✅ Reconnection loop with exponential backoff for external service resilience
- ✅ Lifecycle orchestrator for startup sequencing and graceful shutdown
- ✅ Outbox pattern for reliable message delivery (SQLite-backed with drainer)
- ✅ Approval saga for distributed multi-step approval workflows
- ✅ 100% mutation score

## Current Focus: RSS Feed Aggregation

### RSS Feed Reader
- Configurable feed list (stored in the SQLite database)
- Periodic polling with change detection
- MCP tools: `getFeeds`, `searchArticles`

### Unified Feed Abstraction
- Common feed item type across Bluesky and RSS
- Unified search and filtering
- Integration with perch time for richer autonomous content

## Tech Debt: TypeScript Strictness

- Enable `noUncheckedIndexedAccess` in `tsconfig.json` to get compile-time safety for array/object index access. Will require fixing all sites where TypeScript infers `T | undefined` for array element access.

## Completed: Person-Based Allowlists
- ✅ `PersonAllowlist` in `src/storage/person-allowlist.ts` with SQLite-backed person-ID-based allowlist storage
- ✅ `AllowlistSaga` in `src/services/allowlist-saga/` for multi-step Discord interaction flow
- ✅ Discord `/allowlist` slash commands (add/remove/list) accepting person IDs
- ✅ `AllowlistInteractionHandler` for saga UI flow
- ✅ Email and Bluesky integrations migrated to use `PersonAllowlist` (no more raw address/handle allowlists)
- ✅ Backwards-compatible loading with orphaned person ID handling

## Upcoming: Memory Path Migration: `/users/{discordUserId}/` → `/users/{personId}/`

This is the remaining work from the cross-platform awareness initiative (person-based allowlists are now complete).

Currently per-user memories use Discord numeric user IDs as path keys (e.g. `/users/123456789/`). With the contacts system, migrate to person IDs for platform-agnostic user memory loading.

### Benefits
- Memory survives platform changes — a person's memory doesn't fragment if their Discord ID changes
- Cross-platform: same memory path regardless of whether the message came from Discord, email, or Bluesky
- Human-readable paths (`/users/craig-hughes/` vs `/users/123456789/`)

### Work Items
- Add contact resolver bridge: map incoming Discord user ID → person ID at the point memory paths are constructed
- Write migration script to rename existing `/users/{discordUserId}/` paths to `/users/{personId}/`
- Update `context-builder.ts` to use person ID when loading user memory context
- Update memory MCP server path handling to accept person IDs
- Handle the unmapped case (no contact for a given Discord user ID) gracefully

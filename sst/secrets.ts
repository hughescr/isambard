// SST Secrets for Isambard
// Set values with: bunx sst secret set <name> <value>

// Claude Agent
export const claudeCodeOAuthToken = new sst.Secret('ClaudeCodeOAuthToken');
export const isambardMainModel = new sst.Secret('IsambardMainModel');
// Placeholder default 'sonnet' must stay in sync with the Zod default for
// agentConfigSchema.fallbackModel in src/config/schemas.ts.
export const isambardFallbackModel = new sst.Secret('IsambardFallbackModel', 'sonnet');

// Discord
export const discordBotToken = new sst.Secret('DiscordBotToken');
export const discordHomeGuildId = new sst.Secret('DiscordHomeGuildId');
export const discordApplicationId = new sst.Secret('DiscordApplicationId');

// Discord admin (review channel + admin user; used by email, Bluesky and contact approvals).
// Required at the top level of config regardless of which integrations are enabled.
export const adminDiscordUserId = new sst.Secret('AdminDiscordUserId');
export const adminDiscordChannelId = new sst.Secret('AdminDiscordChannelId');

// Perch Time - configured via environment variables:
// PERCH_ENABLED (default: 'true')
// PERCH_TEST_MODE_FORCE_SLOT (default: undefined)
// PERCH_TEST_MODE_TRIGGER_ON_STARTUP (default: 'false')

// CalDAV uses per-user credentials via Discord /calendar commands (stored in the SQLite database's calendar registry), not SST secrets:
// // Apple Calendar (CalDAV)
// export const caldavUrl = new sst.Secret('CaldavUrl');
// export const caldavUsername = new sst.Secret('CaldavUsername');
// export const caldavPassword = new sst.Secret('CaldavPassword');

// Email (WildDuck)
export const emailUser = new sst.Secret('EmailUser');
export const emailPassword = new sst.Secret('EmailPassword');
export const wildDuckApiUrl = new sst.Secret('WildDuckApiUrl');

// Bluesky (AT Protocol)
export const bskyHandle = new sst.Secret('BskyHandle');
export const bskyAppPassword = new sst.Secret('BskyAppPassword');

// TypeSafe (Jev outbox-failure classifier). No default: same optional-secret shape as
// BskyHandle/BskyAppPassword above — loadConfig treats an empty/unset value as "not configured"
// and the classifier falls back to the deterministic "retry" policy.
export const typesafeApiKey = new sst.Secret('TypesafeApiKey');

// Zotero Web API key for Izzy's own account (#157). The empty placeholder matters: an sst.Secret
// with no placeholder throws SecretMissingError when unset, which stops `sst dev`/`sst shell`/
// `sst deploy`. With it, an unset (or removed) secret resolves to '', which loadConfig treats as
// "not configured", so no Zotero client or MCP server is built. The client only ever addresses
// the shared group library (ZOTERO_GROUP_ID, default 6692257), never /users/.... Craig sets it by
// piping the key on stdin (see docs/zotero.md), so it never appears in a process's argv.
export const zoteroApiKey = new sst.Secret('ZoteroApiKey', '');

// // Box
// export const boxClientId = new sst.Secret('BoxClientId');
// export const boxClientSecret = new sst.Secret('BoxClientSecret');

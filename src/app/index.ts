// App composition root - factory functions for createApp() decomposition

export { createQuotaPoller, DEFAULT_QUOTA_POLL_INTERVAL_MS, DEFAULT_QUOTA_RESULT_DEBOUNCE_MS, DEFAULT_QUOTA_REQUEST_TIMEOUT_MS, type CreateQuotaPollerParams, type QuotaPoller } from './quota-poller';
export { PendingNotices } from './pending-notices';
export { createStorageLayer } from './storage-layer';
export { createContextLayer } from './context-layer';
export { createApprovedActionHandlers, type ApprovedActionClients, type ApprovedActionHandlers } from './approved-action-handlers';
export { createBrowserIntegration, type BrowserIntegration } from './browser-integration';
export { createCalendarIntegration, type CalendarIntegration } from './calendar-integration';
export { withholdDatabaseKey } from './database-key';
export { createDiscordInfrastructure } from './discord-infrastructure';
export { createMcpSharedDeps, createMcpServerInstances } from './mcp-servers';
export type { McpSharedDeps, CreateMcpServerInstancesOptions } from './mcp-servers';
export { loadIdentityContext } from './identity-loader';
export {
    createConversationConductor, type CreateConversationConductorParams, type ConversationConductorResult,
    createPerchConductor, type CreatePerchConductorParams, type PerchConductorResult,
    createSessionAmbience, type CreateSessionAmbienceParams, type SessionAmbience
} from './sessions';
export {
    createSessionSupervisor,
    createProducerJoin,
    startSessions,
    stopSessions,
    CONDUCTOR_OPEN_TIMEOUT_MS,
    type CreateSessionSupervisorParams,
    type SessionSupervisor,
    type SupervisedSession,
    type SessionHost,
    type StartSessionsParams
} from './runtime';
export {
    registerSignalHandlers,
    createDiscordRecoveryHandler,
    type RegisterSignalHandlersParams,
    type CreateDiscordRecoveryHandlerParams
} from './lifecycle';
export {
    registerHotReloadInstance,
    stopPreviousHotReloadInstance,
    launchHotReloadInstance,
    launchHotReloadDetached,
    HOT_RELOAD_KEY,
    type HotReloadInstance,
    type HotReloadLogger,
    type HotReloadEntryLogger
} from './hot-reload-guard';
export { createStartupChain, type StartupChain } from './startup-chain';

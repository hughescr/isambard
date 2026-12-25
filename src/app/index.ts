// App composition root - factory functions for createApp() decomposition

export { PendingNotices } from './pending-notices';
export { createStorageLayer } from './storage-layer';
export { createApprovedActionHandlers } from './approved-action-handlers';
export { createBrowserIntegration } from './browser-integration';
export { createCalendarIntegration } from './calendar-integration';
export { withholdDatabaseKey } from './database-key';
export { createDiscordInfrastructure } from './discord-infrastructure';
export { createMcpSharedDeps } from './mcp-servers';
export { createConversationConductor, createPerchConductor, createSessionAmbience } from './sessions';
export {
    createSessionSupervisor,
    createProducerJoin,
    startSessions,
    stopSessions
} from './runtime';
export { registerSignalHandlers, launchApp } from './lifecycle';
export { logOnlyOwnErrorTexts } from './own-errors';
export { createStartupChain, type StartupChain } from './startup-chain';

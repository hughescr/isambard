/**
 * Long-lived session core barrel.
 *
 * @module agent/session
 */

export type {
    SessionRole,
    TimerHandle,
    Clock,
    SessionQueryFn,
    EnvelopeKind,
    Envelope,
    QueryEnvelope,
    DiscordQueryEnvelope,
    TaskQueryEnvelope,
    DeliverableEnvelope,
    JournalEntry
} from './types';

export { systemClock } from './clock';

export type { ActivityPhase } from './activity-phase';

export {
    type Ledger,
    type LedgerEvent,
    type LedgerStore,
    type LedgerTask,
    type LedgerTaskProgress,
    type LedgerWorkflowAgent,
    type LedgerWorkflowPhase,
    initialLedger,
    reduceLedger,
    createLedgerStore
} from './ledger';

export { type TimeHeaderProvider, composeAmbientLines, withAmbientLines } from './ambient-lines';

export type {
    VendorQuotaKind,
    VendorSnapshot,
    VendorStatus,
    VendorObservation,
    VendorQuota,
    VendorBalance,
    VendorSpendLimit,
    VendorHistory,
    VendorHistoryBlock,
    VendorHistoryModel,
    VendorTokenMix,
    VendorReferencePrice,
    VendorReferencePrices
} from './provider-snapshot';

export { buildSessionQueryOptions, type SessionMcpServers } from './query-options';

export { attachTurnSynopsis, type AttachTurnSynopsisDeps } from './turn-synopsis';

export { createSynopsisGenerator } from './synopsis-generator';

export {
    buildDiscordEnvelope,
    buildPerchEnvelope,
    buildPeerEnvelope,
    buildCatchupEnvelope
} from './envelope';

export type { SessionJournal, ResumeStore, SessionOpenOutcome } from './ports';

export type { BuiltSession, ConversationSession, PerchSession, WakeTurnDelivery } from './built-session';

export { createSessionJournal } from './journal';

export { createCostCeiling, type CostCeilingPersistence } from './cost-ceiling';

export { createCostCeilingStore } from './cost-ceiling-store';

export { computeRecovery, lastKnownAt, type UndeliveredEnvelope } from './recovery';

export {
    createTaskLaunchRegistry,
    launchIdFromToolResponse,
    parseTaskNotification,
    type TaskLaunchRegistry
} from './task-launch-registry';

export {
    createContextPolicy,
    type ContextPolicy,
    type EventsDelta,
    type StateTopSetSource,
    type StateTopSetDelta,
    type StateTopSetRead,
    type CalendarAgendaSource
} from './context-policy';

export {
    createConductor,
    type BootBundleRequest,
    type Conductor,
    type ConductorLifecycle,
    type ConductorStatus,
    type SendOutcome,
    type TurnResult,
    type SubmitOptions
} from './conductor';

export {
    createBootBundleBuilder,
    formatRecoveryOnlyBootBundle,
    type BuildBootBundleInput,
    type CreateBootBundleBuilderParams
} from './boot-bundle';

export { runBootSequence, type BootRecoveryAdapter, type BootRecoveryRuntime } from './boot-sequence';

export { createShutdown, type Shutdown } from './shutdown';

export {
    createNotificationBridge,
    type NotificationBridge,
    type NotifyFn,
    type NotifyParams
} from './notification-bridge';

export { createQuotaNotes } from './quota-notes';

export { createHealthNotifier } from './health-notification';

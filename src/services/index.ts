export type {
    ServiceName,
    ServiceErrorCategory,
    ServiceHealthEntry,
    ServiceHealthChange,
    HealthChangeListener
} from './types';

export type { ServiceHealthRegistry } from './health-registry';
export { ServiceHealthRegistryImpl } from './health-registry';

export type { ReconnectionLoop } from './reconnection-loop';
export { createReconnectionLoop } from './reconnection-loop';

export type { SingleFlightLoop } from './single-flight-loop';
export { createSingleFlightLoop } from './single-flight-loop';

// Outbox
export type { OutboxItem, OutboxItemType, ReportedDiscardReason, OutboxDiscardReporter, OutboxCompletion } from './outbox';
export { serializedDiscordPayloadSchema, OutboxBackend } from './outbox';
export type { OutboxDeliverFn, OutboxDrainer, OutboxFailure, OutboxFailureClassification, OutboxFailureClassifier } from './outbox';
export { createOutboxDrainer, createOutboxDrainListener, OutboxVerificationPendingError, OutboxDiscardRequestedError, OutboxSendRefusedError, OUTBOX_FAILURE_FALLBACK } from './outbox';

// Approved outbound actions
export type {
    ApprovalCardRef,
    ApprovedActionOutcomeDelivery,
    ApprovedActionOutcomeReport,
    ApprovedActionOutcomeReporter,
    ApprovedActionOutcomeTone,
    ApprovedOutboundAction,
    ApprovedOutboundActionWriter,
    ApprovedOutboundActionExecutor,
    ApprovedRequestWriter,
    DeliveryCheck,
    DeliveryCheckInput,
    SendAttempt
} from './approved-outbound-action';
export {
    ApprovedOutboundActionBackend,
    createApprovedActionOutcomeReporter,
    createApprovedOutboundActionExecutor,
    createWakingActionWriter,
    describeApprovedActionOutcome,
    isPastSendWindow,
    isUnverified,
    mayHaveBeenEscalated,
    raceDeadline
} from './approved-outbound-action';

// Allowlist saga
export type { SagaInteractionResult } from './allowlist-saga';
export { AllowlistSagaBackend, AllowlistSagaExecutor } from './allowlist-saga';

// Rate limiters
export { TokenBucketRateLimiter } from './rate-limiters';

// Error boundaries
export { registerErrorBoundaries } from './error-boundary';

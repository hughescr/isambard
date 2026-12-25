/**
 * The long-lived session conductor (design doc section 6): the only writer into a session's
 * {@link InputQueue}. Owns resume-or-fresh session opening, a host-side priority queue of
 * {@link Envelope}s, the one-turn-in-flight invariant, the human-wait/interrupt rows,
 * the host-driven `/compact` submission (via {@link CompactionGuard}), `is_error` retry per the
 * injected `retryPolicy`, and a bounded shutdown sequence. Every timing decision goes through the
 * injected {@link Clock} — this module never reads a real timer.
 *
 * The conductor is the sole writer of compaction ledger events (`compaction_started`,
 * `compaction_completed`, `compaction_failed`), and `Ledger.compaction` is the single "compacting"
 * authority. The guard reports its own `/compact` attempt and failures through the conductor's
 * lifecycle functions; the PreCompact/PostCompact hook sinks (built with the session's `Options`
 * in P9's `src/app/sessions.ts`) report through {@link Conductor.compactionStarted} and
 * {@link Conductor.compactionCompleted}, which also tell the guard; and the conductor
 * completes a compaction itself when it observes a `compact_boundary` frame on its own stream.
 * The post-compaction boot-bundle hook belongs to whoever builds the session's `Options`. This module
 * pushes one opening `[BOOT]` handshake per query it creates (the SDK emits no frame until it has
 * read one), carrying the fresh or restart-resume boot bundle its injected `buildBootBundle`
 * builds for that attempt (#98: the SDK never fires a SessionStart callback for startup/resume in
 * a streaming-input session, anthropics/claude-agent-sdk-typescript#465), and drives the guard from every raw frame it observes,
 * which already covers every frame-observable release path (`compact_boundary`, the end of a turn, a
 * failed `system/status` and the `error-compacting-conversation` notification); a clock ceiling
 * covers the rest, so a failed compaction never holds the queue for good.
 * Compaction summaries are deliberately NOT persisted anywhere (Craig, 2026-09-06): the summary
 * already lives in the transcript and the SDK transcript file, and a memory copy would be
 * embedded and pollute search. The journal keeps only the compaction's metadata.
 *
 * @module agent/session/conductor
 */
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';
import { classifyClaudeError } from '../claude-retry';
import { buildContinuationNote } from '../continuation-prompt-builder';
import { hasSentinel, NO_RESPONSE_SENTINEL } from '../no-response';
import { StreamTracker, type StreamProgress  } from '../stream-tracker';
import type { ChannelId, UserId } from '../types';
import type { BootKind } from './boot-bundle';
import { createCompactionGuard, type CompactionFailureReason, type CompactionGuard } from './compaction-guard';
import { createDeliveryGuard, type DeliveryGuard } from './delivery-guard';
import {
    buildBootEnvelope,
    buildCompactEnvelope,
    buildContinuationEnvelope,
    buildTaskReportEnvelope,
    toSdkUserMessage,
    toSynopsisSeed
} from './envelope';
import { InputQueue } from './input-queue';
import type { LedgerEvent, LedgerStore, LedgerTaskChange, TaskOwner } from './ledger';
import type { SessionJournal, ResumeStore } from './ports';
import { computeRecovery } from './recovery';
import { echoedUserMessageUuids, sdkStartedOrigin, type SdkStartedOrigin } from './result-echo';
import { resultFrameToError } from './result-frame-error';
import { openSession, type SessionHandle } from './session';
import type { TaskLaunch, TaskLaunchRegistry, TaskWake } from './task-launch-registry';
import { createSilenceWatch, TURN_SILENCE_LIMIT_MS } from './turn-silence';
import type {
    AccumulationEnvelope,
    AdoptedPeerEnvelope,
    Clock,
    EnvelopeMeta,
    EnvelopeOrigin,
    QueryEnvelope,
    SessionOpenCause,
    SessionOpenOutcome,
    SessionQueryFn,
    SessionRole,
    TaskQueryEnvelope,
    TimerHandle,
    TurnKind
} from './types';
import type { SessionConfig } from '@/config';
import { InvariantViolationError, SessionError } from '@/errors';
import type { ErrorClassification, RetryPolicy } from '@/utils';

type ResultFrame = Extract<SDKMessage, { type: 'result' }>;

/**
 * How far back {@link createConductor}'s boot-time recovery reads the journal (P8). Deliberately
 * much shorter than the journal's 30-day retention: `readSince` reads and validates every row of
 * the role's window with no `Limit`, so a 30-day window on a long-lived conductor session
 * (several rows per turn) would mean tens of thousands of rows read on every boot. Recovery only
 * actually needs facts from the crashed session's own lifetime (the
 * one journaled `session_opened` right before the crash) — 24 hours comfortably covers that for
 * any realistic outage, while an outage longer than 24 hours degrades to an empty-seeded recovery
 * (logged) rather than never starting the conductor at all (see {@link runBootRecovery}'s
 * try/catch).
 */
const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long one {@link CreateConductorParams.buildBootBundle} call may take, on the injected
 * {@link Clock}, before the open goes ahead without it (#98). A fresh bundle's reads (hot state,
 * events, task list, channels; perch's context also does calendar, mail and Bluesky work) now sit
 * on the session-open path, and a slow read must cost a missing bundle, never a stuck open.
 *
 * This caps the delay the build ADDS before one attempt; {@link OPEN_ATTEMPT_TIMEOUT_MS} runs only
 * from the attempt's query. Losing the race does not cancel the build's reads; their late result
 * is simply ignored.
 */
const BOOT_BUNDLE_BUILD_TIMEOUT_MS = 10_000;

/**
 * How long one attempt to open a session may take from its query to `system/init`. The SDK has no
 * limit of its own: a child that hangs (a sign-in prompt, a stalled network) would leave the open
 * pending for good. A failed resume is followed by a fresh attempt with its own limit, so the
 * longest start is two of these plus two {@link BOOT_BUNDLE_BUILD_TIMEOUT_MS}.
 */
const OPEN_ATTEMPT_TIMEOUT_MS = 30_000;

/** The error `Conductor.open()` rejects with when shutdown began before its session could be kept (#98). */
function shutDownDuringOpenError(): Error {
    return new SessionError('Conductor is shutting down; the session was not opened');
}

/** Caps `turn_completed.responseText` (P8) so an unusually long assistant reply cannot bloat one journal row; `truncated: true` is set when the cap bit. */
const TURN_RESPONSE_TEXT_CAP = 200_000;

/** What the journal keeps of a reply over the cap: its beginning, or only the no-response sentinel when it has one, because recovery would send a beginning without it. */
function cutResponse(response: string): string {
    return hasSentinel(response) ? NO_RESPONSE_SENTINEL : response.slice(0, TURN_RESPONSE_TEXT_CAP);
}

/**
 * How long an announced turn ({@link PendingAdoption}) may wait for its first assistant frame
 * before it is dropped. That frame normally follows the announcement within a second, but the
 * announcement alone does not promise a turn: the SDK can put the notice into a turn that already
 * runs. An announcement that were kept for good would give its channel and author to a later turn
 * that has nothing to do with it. Minutes, not seconds, so that a slow model start does not lose
 * one. Only the wait counts: a result that names exactly the announced run is matched at any age.
 */
const PENDING_WAKE_TTL_MS = 5 * 60 * 1000;

/**
 * How long a requested reopen keeps waiting after the last sign that a background task's result is
 * still on its way to the model (#97): a `task_notification` frame, a background task leaving the
 * running set, or a turn ending after either. The real SDK delivers
 * a finished task's result as a wake — the `task_notification` frame, then the
 * `<task-notification>` UserPromptSubmit hook, then `system/init`, then the woken turn's assistant
 * frames — and a task that finished mid-turn is only woken once that turn has ended. Closing the
 * session in any of those gaps loses the result, and a resumed CLI does not deliver it again.
 *
 * Once the hook has fired, the pending wake adoption itself holds the reopen (see
 * {@link Conductor.adoptWakeTurn}); this window only covers the gaps before the hook. It is a
 * best-effort quiet period, not a guarantee: the SDK promises an order, not a latency, so a wake
 * slower than this can still be lost. That is why it is generous next to the sub-second gaps seen
 * against the real SDK, and it never extends a wait past `reopenTaskWaitMs`. A timing fact of the
 * SDK like {@link PENDING_WAKE_TTL_MS}, not a policy knob, so it is a constant, not config.
 */
const REOPEN_WAKE_SETTLE_MS = 5000;

/**
 * How many unconsumed peer messages may wait for a spontaneous turn at once. A peer message only
 * becomes its own turn when the SDK serves the turn it started, so a burst from a chatty peer can
 * legitimately queue several; past this many the session is not keeping up and the OLDEST is
 * dropped with a warning, because holding an unbounded list of adoptions — each of which pins an
 * envelope and will eventually mislabel a turn — is worse than losing the least relevant one.
 * Generous relative to any real burst (the peer is a single other session, taking turns of its
 * own), so hitting it is a signal, not routine.
 */
const PENDING_PEER_QUEUE_MAX = 8;

/**
 * True only for an assistant frame emitted by the root session. The SDK sets
 * `parent_tool_use_id` to the launching tool id on every subagent assistant frame; those frames
 * remain observable but cannot start or adopt the root session's turn.
 */
function isRootAssistantFrame(frame: SDKMessage): boolean {
    return frame.type === 'assistant' && frame.parent_tool_use_id === null;
}

/** True for a frame that comes before the first assistant message of a turn: SDK 0.3.354 starts each one, also that of a quiet message, with a `system/init`. */
function isSdkAtWork(frame: SDKMessage): boolean {
    return frame.type === 'system' && (frame.subtype === 'init' || frame.subtype === 'thinking_tokens');
}

/**
 * An announcement of a turn that the SDK starts itself: the end of background work (a wake, R2) or
 * a peer message (session-peers block 2).
 *
 * They share ONE queue, consumed strictly oldest-first, because the SDK serves the turns it starts
 * in arrival order and an assistant frame does not say which turn it belongs to. Preferring one
 * kind over the other mislabels BOTH turns whenever the other kind arrived first: the wake's turn
 * is journalled as a peer and, worse, never runs `buildWakeSettledDeferred`, so the background
 * work's result is silently never delivered to the channel that asked for it. The `result` frame
 * does name its task's run, so {@link announcedBy} matches by that.
 *
 * An announcement may never get a turn: the SDK puts a notice that comes while a turn runs into
 * that turn (#263).
 */
interface PendingAnnouncement {
    setAt:          number
    /**
     * Set once the announced turn runs AHEAD of the host's current turn: the host pushed a message
     * after the SDK had started the announced turn, so `currentTurn` is the message's while the
     * frames are still the announced turn's. Holds the announced turn, with its progress.
     */
    ahead?:         EnvelopeTurn
    /**
     * Set once no turn is opened for the announcement any more, but its turn can still end: the
     * hook that announces a turn can overtake frames that the host has not read yet. Only a result
     * that names exactly its run is then its result. Says when that happened, because
     * {@link forgetPassedOver} keeps it until the end of the turn after that.
     */
    passedOver?:    'in-this-turn' | 'in-the-last-turn'
    /** The envelope id of the latest question for the task's report. Only that one may start, so a newer one replaces it, and clearing it withdraws it. */
    question?:      string
    /** Set once a result has named the announcement as part of the turn that it ends or that comes next, so that turn's reply covers it. Without that, the notice only seems to have gone into a turn. */
    namedByResult?: boolean
}

interface PendingWakeAdoption extends PendingAnnouncement {
    kind:      'wake'
    wake:      TaskWake
    /** Where the work was launched, when {@link CreateConductorParams.taskLaunches} knows it. */
    launch?:   TaskLaunch
    /** The run that ended, when the ledger knows it. */
    runId?:    string
    /** True once the question for the report was interrupted and asked again, which happens only once. */
    repeated?: boolean
}

interface PendingPeerAdoption extends PendingAnnouncement {
    kind:     'peer'
    envelope: AdoptedPeerEnvelope
}

type PendingAdoption = PendingWakeAdoption | PendingPeerAdoption;

/** Priority the host queues an envelope at: `'urgent'` before `'normal'` (design section 6). */
type SubmitPriority = 'urgent' | 'normal';

/** Options accepted by {@link Conductor.submit}. */
export interface SubmitOptions {
    priority:             SubmitPriority
    requestingChannelId?: ChannelId
    /**
     * Ties this submission to the caller's abort contract (P9, design section 6): aborting while
     * the envelope is still held host-side (queued behind another turn, or waiting for a retry or
     * a session reopen) withdraws it — `submit()` resolves
     * `{ status: 'withdrawn', cancellationSource: 'caller_signal' }` and no further attempt is
     * sent; aborting while this envelope's own turn is already running interrupts it,
     * scoped to `requestingChannelId` like {@link Conductor.interruptCurrent}, and resolves
     * `{ status: 'interrupted', cancellationSource: 'caller_signal' }` (unless another source had
     * already interrupted that turn — the first source wins); aborting while a DIFFERENT
     * channel's turn is running never interrupts that turn — this envelope is still only queued,
     * so it is withdrawn like any other held envelope.
     */
    signal?:              AbortSignal
    /**
     * Asked each time this envelope is about to leave the queue and start a turn. `false`
     * withdraws it, exactly as an abort of {@link signal} at that moment would.
     */
    canStart?:            () => boolean
}

/** Options accepted by {@link Conductor.interruptCurrent}. */
interface InterruptCurrentOptions {
    requestingChannelId?: ChannelId
    reason?:              string
}

/** Options accepted by {@link Conductor.shutdown}. */
interface ShutdownOptions {
    turnWaitMs: number
    deadlineMs: number
}

/**
 * What asked for a running turn to be interrupted (or, for `'caller_signal'` only, for a queued
 * envelope to be withdrawn). When several sources ask for the same turn, the first one wins.
 *
 * - `'caller_signal'` — the submitter's own {@link SubmitOptions.signal} aborted.
 * - `'human_preempt'` — a `'human'`-priority envelope arrived for the channel whose Discord turn
 *   is running.
 * - `'human_wait'` — a human envelope waited behind a background turn past
 *   `humanWaitTargetMs` (or, while a tool was still pending, `humanWaitCeilingMs`).
 * - `'compaction_ceiling'` — a `/compact` turn outlived the compaction guard's ceiling.
 * - `'interrupt_current'` — an explicit {@link Conductor.interruptCurrent} call.
 * - `'shutdown'` — {@link Conductor.shutdown}'s `turnWaitMs` elapsed with the turn still running;
 *   also used when shutdown's hard deadline closed the session on a running turn before any
 *   interrupt was sent (#120).
 */
type CancellationSource = 'caller_signal' | 'human_preempt' | 'human_wait' | 'compaction_ceiling' | 'interrupt_current' | 'shutdown';

/** The fields every {@link TurnResult} arm carries. */
interface TurnResultBase {
    envelopeId:          string
    sessionId:           string | undefined
    /**
     * The context-usage percentage most recently known to the conductor's ledger at the moment
     * this turn settled (design 3.3/P9: 'every result logs the getContextUsage percentage'). This
     * is the value as of the END of the PREVIOUS turn's {@link CompactionGuard.onTurnEnd} poll,
     * not a fresh poll for this specific turn: that poll always runs after this result has
     * already settled (see `afterResult`), so fetching a same-turn value here would delay every
     * `submit()` resolution on an extra SDK round trip. `0` before any turn has ever completed.
     */
    contextUsagePercent: number
    /**
     * Of an `'interrupted'` or `'withdrawn'` envelope only: what the latest attempt that wrote
     * anything had done. Never empty, but absent when no attempt wrote anything.
     */
    partialWork?:        StreamProgress
}

/** The `status`-discriminated part of a {@link TurnResult}. */
type TurnResultArm
    = | { status: 'completed', response: string }
      | { status: 'failed', response: null, error: Error }
      | { status: 'interrupted', response: null, cancellationSource: CancellationSource }
      | { status: 'withdrawn', response: null, cancellationSource: 'caller_signal' };

/**
 * How one submitted turn ended, resolved by {@link Conductor.submit}, discriminated on `status`:
 *
 * - `'completed'` — the SDK returned a successful result; `response` is its final text.
 * - `'failed'` — an error result that was not (or could no longer be) retried, or a non-success
 *   result the SDK did not flag `is_error`; `error` describes it.
 * - `'interrupted'` — the turn reached the SDK and was interrupted, or was cut off when
 *   {@link Conductor.shutdown} closed its session before its result frame arrived (#120), or when
 *   the session crashed after its caller had aborted it; `cancellationSource` says who asked.
 *   An interrupted turn never carries a reply.
 * - `'withdrawn'` — the envelope was held host-side when the caller's signal aborted, or its
 *   {@link SubmitOptions.canStart} refused the start, so no further attempt is sent. An envelope
 *   held for a retry or a crash reopen had already been attempted.
 *
 * Every arm keeps `response`, so a reader that only wants "the reply, if any" can read it
 * without switching on `status`.
 */
export type TurnResult = TurnResultBase & TurnResultArm;

/**
 * The conductor's lifecycle, as reported by {@link ConductorStatus.lifecycle}. Reuses
 * `session.ts`'s per-handle `SessionState` words where the meanings coincide, and adds the
 * conductor-only states: `'new'` (never opened), `'reopening'` (replacing a session that went
 * away) and `'closing'` (shutdown in progress). See {@link lifecycleAcceptsWork}.
 */
export type ConductorLifecycle = 'new' | 'opening' | 'open' | 'reopening' | 'failed' | 'closing' | 'closed';

/**
 * The single definition of "this conductor can own and buffer work": `'open'`, or `'reopening'`
 * (work is held until the replacement session opens).
 */
export function lifecycleAcceptsWork(lifecycle: ConductorLifecycle): boolean {
    return lifecycle === 'open' || lifecycle === 'reopening';
}

/** A snapshot of the conductor's current state, returned by {@link Conductor.status}. */
export interface ConductorStatus {
    role:        SessionRole
    sessionId:   string | undefined
    /** Where the conductor is in its lifecycle — see {@link ConductorLifecycle} and `Conductor.status`'s projection. */
    lifecycle:   ConductorLifecycle
    queueLength: number
    /** The current turn: the one that a submit or an interrupt now would wait for or stop. */
    turn:        TurnStatus | null
    /** The announced turn of a task or a peer that the SDK runs while {@link ConductorStatus.turn}'s message still waits for it (#263). Work that is done now belongs to this turn. `null` when there is none. */
    turnAhead:   TurnStatus | null
}

/** One running turn, as {@link ConductorStatus} names it. */
interface TurnStatus {
    kind:        TurnKind
    channelId?:  ChannelId
    envelopeId?: string
    /** The turn's originating envelope author (R2) — `undefined` for a bare spontaneous `notification` turn, or a `task` turn whose {@link CreateConductorParams.taskLaunches} lookup found no launch record. */
    authorId?:   UserId
}

/** What {@link CreateConductorParams.buildBootBundle} is asked to build for one open attempt (#98). */
export interface BootBundleRequest {
    /** `restart_resume` only for a boot open resuming a stored session; every other built attempt starts a new transcript. */
    kind:        Extract<BootKind, 'fresh' | 'restart_resume'>
    /** Why this open is happening — `boot`, or the in-process reopen whose resume failed. */
    cause:       SessionOpenCause
    /** Boot-time crash recovery's lost background tasks; always `[]` for a reopen. */
    lostTasks:   string[]
    /** Boot-time crash recovery's envelopes with no delivered response; always `[]` for a reopen. */
    undelivered: string[]
}

/** Dependencies and configuration for {@link createConductor}. */
export interface CreateConductorParams {
    role:                      SessionRole
    queryFn:                   SessionQueryFn
    /**
     * Builds full Agent SDK `Options` for a fresh (`undefined`) or resumed (session id) open, once
     * per query, also for the fresh fallback after a failed resume. So each query gets the prompt
     * that is current when it opens.
     */
    buildOptions:              (resume: string | undefined) => Options
    clock:                     Clock
    ledgerStore:               LedgerStore
    config:                    SessionConfig
    /** `config.retry.claude` — drives `is_error` resubmission, on the injected `clock`. */
    retryPolicy:               RetryPolicy
    journal:                   SessionJournal
    resumeStore:               ResumeStore
    /**
     * Builds the boot bundle carried by the opening `[BOOT]` handshake (#98). The real SDK never
     * invokes an SDK-callback SessionStart hook for `startup` or `resume` in a streaming-input
     * session (anthropics/claude-agent-sdk-typescript#465), but it reliably delivers this first
     * message, so this is the only path by which a fresh or restart-resume bundle reaches the model.
     *
     * Called once per open attempt, just before that attempt's query is created, on the injected
     * clock's {@link BOOT_BUNDLE_BUILD_TIMEOUT_MS} bound:
     *  - `restart_resume`/`boot` before {@link Conductor.open} resumes a stored session;
     *  - `fresh`/`boot` before a fresh boot open, or the fresh fallback after that resume failed;
     *  - `fresh` with the reopen's own cause before an in-process reopen's fresh fallback, with
     *    empty recovery lists (the reopen handshake already names what the reopen cut off).
     * Never called for an in-process reopen whose resume succeeds: that transcript survived, and
     * the #62 reopen handshake alone is pushed.
     *
     * `lostTasks`/`undelivered` are the descriptions from this process's boot-time crash recovery
     * (P8), the same shape P6's boot-bundle builder input takes. An empty result, a rejection or a
     * timeout pushes the bare `[BOOT]` marker instead (a failure goes through
     * {@link renderBootBundleFallback} first).
     */
    buildBootBundle?:          (input: BootBundleRequest) => string | Promise<string>
    /**
     * Renders a small, synchronous, I/O-free boot bundle from the request alone, used only when
     * {@link buildBootBundle} rejects or times out, so recovery the conductor has already journaled
     * as `task_lost` (and will therefore never report again) still reaches the model. `''` (or
     * omitting this) falls back to the bare `[BOOT]` marker. Must not throw.
     */
    renderBootBundleFallback?: (input: BootBundleRequest) => string
    logger:                    Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
    /** Observes every raw frame alongside {@link Conductor.subscribeTurn} subscribers. */
    onTurnFrame?:              (turnId: string, frame: SDKMessage) => void
    /** Classifies an `is_error` result's adapted error. Defaults to `classifyClaudeError`. */
    classifyError?:            (error: unknown) => ErrorClassification
    /**
     * Resolves the launch record for an adopted wake turn (R2) — see
     * {@link Conductor.adoptWakeTurn}. {@link Conductor.open} seeds it from its journal read, so
     * that a launch of the previous process still has its channel. `undefined` (the default) when no
     * launch registry is wired; the adopted turn then carries no channelId/authorId.
     */
    taskLaunches?:             Pick<TaskLaunchRegistry, 'lookup' | 'seed'>
    /**
     * Called once an adopted wake turn (R2) settles, with the synthesized `task`-kind envelope
     * and its {@link TurnResult} — the composition root's hook for delivering that reply to its
     * origin channel (or a fallback, for a turn with no channel). A rejection is caught and
     * logged; it never affects the conductor or any other caller.
     */
    onWakeTurnSettled?:        (envelope: TaskQueryEnvelope, result: TurnResult) => void | Promise<void>
    /**
     * Called once when an open session has gone away and neither a resume nor a fresh open could
     * replace it (#282): every later submit is refused. Not called for a failed {@link Conductor.open},
     * which rejects, nor once {@link Conductor.shutdown} has begun. It may call `shutdown`. Must not throw.
     */
    onSessionLost?:            () => void
}

/** A caller's delivery result, distinguishing durable delivery from intentional non-delivery. */
export type SendOutcome
    = | { kind: 'committed', disposition: 'sent', channelId: ChannelId, messageIds: string[] }
      | { kind: 'committed', disposition: 'queued', channelId: ChannelId, outboxIds: string[] }
      | { kind: 'skipped', reason: string };

/** The outcome of a {@link Conductor.deliver} call. */
interface DeliverResult {
    outcome:      'committed' | 'skipped' | 'already-committed'
    disposition?: 'sent' | 'queued'
}

/** The long-lived session conductor returned by {@link createConductor}. */
export interface Conductor {
    /**
     * Opens the session. `lostTasks` describes the background tasks that ran when the previous
     * process stopped. Only the read that `open` makes before it opens can find them: it journals
     * each as `task_lost`, so a later read finds them settled.
     */
    open:                () => Promise<{ sessionId: string, resumed: boolean, lostTasks: string[] }>
    /** Opens a turn, so it takes only a {@link QueryEnvelope}: an {@link AccumulationEnvelope} belongs on {@link Conductor.appendWithoutTurn}, and an {@link AdoptedPeerEnvelope} on {@link Conductor.adoptPeerTurn} — the SDK already started that turn. */
    submit:              (envelope: QueryEnvelope, options: SubmitOptions) => Promise<TurnResult>
    /**
     * Pushes `envelope` onto the live SDK queue without opening a turn — mirrors the private
     * boot-bundle push (`pushBootBundle`). Returns `true` once the envelope is the conductor's
     * responsibility — either queued on the live session, or held in the reopen buffer while a
     * session is being replaced — and `false` when it could not be accepted at all (no queue yet,
     * because `open()` has not assigned one, or the conductor is shutting down). Callers with
     * their own "already reported" memory (see `notification-bridge.ts`) key off that boolean:
     * burning a dedupe key on a `false` would lose the notification permanently. Never reads or writes
     * {@link ConductorStatus.turn} and never calls `beginTurn`/`processQueue`: this is the
     * accumulate-only seam for {@link AccumulationEnvelope}s (sent `shouldQuery:false`), which the SDK appends to the
     * transcript without an assistant turn. It does answer each one with its own bare `result`
     * frame (`num_turns: 0`, `result: ""` — SDK 0.3.280, verified 2026-09-22), which can arrive
     * after the CLI has read the next querying message; the session's {@link InputQueue} claims
     * it by its echoed wire uuid so it never settles a turn. Routing one through `submit()`
     * instead would open a turn that bare result settles with an empty reply — which is why the
     * two seams take disjoint envelope contracts.
     */
    appendWithoutTurn:   (envelope: AccumulationEnvelope, onConsumed?: () => void) => boolean
    /**
     * Asks for a controlled close-and-resume of the live session.
     *
     * This is the only way to change an SDK `systemPrompt`, which is fixed at `query()` time (it is
     * passed with the SDK's prompt snapshot off, see `buildSessionQueryOptions`, so the resumed session
     * runs the rebuilt prompt and current tool definitions, not the ones recorded in its transcript): the
     * host rebuilds the prompt (today, because the identity behind it changed) and calls this, and
     * the conductor closes the current handle and reopens it with `resume` and freshly built
     * options. The reopen runs at the next idle point — no turn running —
     * once the old session's background work is done (#97):
     * no background task still running, no SDK-started turn still without its first assistant message,
     * and no task finished within the last few seconds (its result may still be on its way; see
     * `REOPEN_WAKE_SETTLE_MS`). Closing the session would kill that work or lose its result. The
     * wait for background work is bounded by `config.reopenTaskWaitMs` from the first request
     * still pending (a later request does not extend it); when it runs out the reopen goes ahead
     * anyway, and the reopen handshake names the tasks still running. The drain is best effort:
     * it cannot promise that every result was delivered. Until the reopen has run NO new queued
     * turn is started (the SDK's own wake turns still run), so the queue waits at most for the
     * turn in flight plus that bound, never for however long it stays busy. Queued envelopes are
     * never dropped: they replay on the replacement session, as do appended envelopes the dying
     * session never read.
     *
     * Recorded rather than discarded when an open or another reopen is already in flight, so an
     * identity change landing in either window is applied afterwards instead of lost — unless
     * that open already built its options from the new prompt, in which case the request is
     * dropped as already satisfied. A no-op only once {@link Conductor.shutdown} has begun.
     *
     * @param reason Short human phrase for the journal, log and boot handshake (e.g. `'an
     *   identity change'`).
     */
    requestReopen:       (reason: string) => void
    /**
     * Adopts a pending wake turn synthesized from background work finishing (R2): the NEXT
     * spontaneous assistant frame — the one the SDK's own `<task-notification>` wake produces —
     * opens a real `task`-kind turn instead of falling through to the bare `notification`
     * fallback. The turn's response text is `input.summary`; when
     * {@link CreateConductorParams.taskLaunches} resolves a launch record for
     * `{ input.taskId, input.toolUseId }`, that record's `channelId`/`authorId` seed the
     * synthesized envelope, so the reply reaches the channel and author that launched the work,
     * exactly like an ordinary turn. A second call before the first pending wake is consumed
     * takes its place — only the most recent call's wake opens a turn.
     *
     * The announced turn can also run ahead of a turn that the host has already pushed. It is then
     * settled by its own result, which names the task's run, while the host's turn stays the
     * current one (#263). And it may never come: the SDK puts a notice into a turn that runs. If
     * that was not for the launching channel, Izzy is asked once for the report, in a turn for it.
     * Whichever wake a turn was opened for, only a result that does not name another run settles it.
     *
     * A crash while the adopted turn runs does not re-send it (the model already read the
     * notification): it settles as failed — so the wake delivery sends nothing — and the reopen
     * handshake tells the model the turn was cut off (#99).
     */
    adoptWakeTurn:       (input: TaskWake) => void
    /**
     * Adopts a pending peer-message turn (session-peers block 2): the NEXT spontaneous assistant
     * frame — the one the SDK's own `<cross-session-message>` delivery produces — opens a real
     * `peer`-kind turn carrying `envelope` instead of falling through to the bare `notification`
     * fallback. Takes an already-built {@link AdoptedPeerEnvelope} (see {@link
     * import('./envelope').buildPeerEnvelope}) rather than the raw `{ from, fromName, text }`
     * triple because the rendering needs a timezone and a time header, neither of which the
     * conductor has — the same division of labour `createNotificationBridge` already uses for
     * `buildNotificationEnvelope`.
     *
     * Nothing is ever pushed to the SDK queue for this turn, for the same reason
     * {@link Conductor.adoptWakeTurn}'s is not: the SDK already started it from the peer's raw
     * prompt. Unlike a wake, an adopted peer turn has no host-side delivery at all — Claude
     * answers a peer by calling `SendMessage` itself, which the envelope's own text instructs.
     * Nor is it re-sent after a crash: it settles as failed, and the reopen handshake names the
     * peer whose message the crash cut off (#99).
     *
     * A peer message that lands while this session is ALREADY mid-turn never reaches here at
     * all: the SDK folds it into the running turn and fires no `UserPromptSubmit` hook (block-0
     * probe P3, 2026-09-09), so no new turn exists for the host to adopt and nothing is recorded
     * — deliberately, rather than reconstructing one from the undeclared `command_lifecycle`
     * frame, which carries neither the sender nor the text and is also emitted for the host's own
     * {@link Conductor.appendWithoutTurn} pushes. Messages whose turns have not started yet wait
     * in a queue, oldest first and at most 8: a ninth drops the oldest and logs a warning.
     */
    adoptPeerTurn:       (envelope: AdoptedPeerEnvelope) => void
    /**
     * Delivers `envelopeId`'s response, deduplicated against confirmed prior deliveries (P8): if
     * the delivery guard already knows this id, `send` is skipped entirely. A committed outcome
     * is journaled before the delivery guard is marked; a skipped outcome is logged
     * at info and intentionally leaves no durable delivery record so a later response can still
     * be delivered. This is at-least-once, not exactly-once: `send` runs before the journal
     * append that marks delivery, so a crash in that window can still cause a redelivery on
     * the next restart (see "Session journal" in `docs/architecture.md`).
     */
    deliver:             (envelopeId: string, send: () => Promise<SendOutcome>) => Promise<DeliverResult>
    interruptCurrent:    (options?: InterruptCurrentOptions) => Promise<void>
    /** Reports every frame with the id of the current turn (`'none'` without one), except those of a turn that the SDK runs ahead of the current turn's message. */
    subscribeTurn:       (handler: (turnId: string, frame: SDKMessage) => void) => () => void
    /** A snapshot of the conductor's state; its `lifecycle` is a projection with a fixed precedence (see `currentLifecycle` in `createConductor`). */
    status:              () => ConductorStatus
    /**
     * Ends the conductor for good; a second call while one is running is a no-op. Rejects every
     * submit still queued, waits up to `turnWaitMs` for a running turn to finish and then
     * interrupts it, joins accepted deliveries, journals `session_ended`/`shutdown`, and closes the session
     * handle — all bounded by `deadlineMs`, after which it closes regardless. A turn still running
     * at the close resolves `status: 'interrupted'` with the source that first asked for an
     * interrupt, or `'shutdown'` (#120); frames the closed handle still forwards are ignored.
     */
    shutdown:            (options: ShutdownOptions) => Promise<void>
    /**
     * The PreCompact hook announced a compaction. Moves the ledger to `'compacting'` (holding the
     * queue until it ends) and lets the compaction guard watch for that end, for five minutes at
     * most; a no-op while one is already in progress — the conductor is the
     * single producer of `compaction_started`, whichever of the guard or the hook reports first.
     */
    compactionStarted:   (trigger?: 'manual' | 'auto') => void
    /**
     * The PostCompact hook reported a compaction finished. Releases the compaction guard as a
     * success and ends the compaction on the ledger (journaling `compaction_completed` and
     * releasing held submits). Idempotent with the conductor's own `compact_boundary`
     * observation: whichever arrives second is a no-op.
     */
    compactionCompleted: () => void
}

/** How a caller's `submit()` promise is settled once its turn is resolved one way or another. */
interface Deferred {
    resolve: (result: TurnResult) => void
    reject:  (error: unknown) => void
}

/** One envelope waiting in the host-side priority queue, or already promoted to the active turn. */
interface QueuedItem {
    /**
     * A submitted, compaction, continuation or task report envelope, or the synthesized/adopted one of a turn
     * the SDK started itself (a `task` wake, an adopted peer). An adopted item is never pushed to
     * the SDK: its turn has no {@link ActiveTurn.wireUuid}, so an error is not retried, and a crash
     * reopen does not re-queue it either (#99) but settles it as failed and names it in the reopen
     * handshake.
     */
    envelope:               QueryEnvelope | AdoptedPeerEnvelope
    priority:               SubmitPriority
    requestingChannelId?:   ChannelId
    /** How often it was sent again after an error; absent until then. */
    retries?:               number
    /** What the latest ended attempt that wrote anything had done; an attempt that wrote nothing leaves it as it is. */
    partialWork?:           StreamProgress
    deferred:               Deferred
    /** The caller's {@link SubmitOptions.canStart}, asked by `processQueue`. */
    canStart?:              () => boolean
    /** Removes this item's `abort` listener from the caller's {@link SubmitOptions.signal}, when one was given. Set by `submit()`, cleared once run so it fires at most once per item — including across retries, which reuse the same `QueuedItem`. */
    abortCleanup?:          () => void
    /**
     * True once `handleSubmitAbort` withdrew this item while it was neither the running turn nor
     * in `pendingQueue` — i.e. waiting out a `scheduleRetry` backoff timer between attempts, or
     * held by a crash reopen that will re-queue it. `submit()`'s abort contract withdraws an
     * envelope that is merely "held" regardless of why it's held, but neither place has a queue
     * entry to remove it from, so the item's own `deferred` is resolved immediately here and this
     * flag tells {@link routeIncoming} (the retry timer's eventual callback) and
     * {@link replaceSession} to drop the item instead of resubmitting a stale envelope whose
     * caller has already been told it was withdrawn.
     */
    withdrawnWhileWaiting?: boolean
    /** Of a turn that the SDK started: the announcement that it was opened for. An assumption, until the result names the cause of the turn. Of a question for a task's report: the announcement of that task. */
    announcement?:          PendingAdoption
}

/** The one turn currently running against the session, if any. */
interface ActiveTurn {
    /**
     * This turn's identity, minted here and reported by {@link turnIdFor} to every
     * `subscribeTurn` subscriber: the submitting envelope's id, or a synthesized
     * `notification-<ms>` for a bare spontaneous turn. The same id is dispatched to the ledger
     * (`turn_submitted`, or `spontaneous_turn_opened`) BEFORE subscribers are notified, so a
     * subscriber that keys off `ledger.turn.id` — the presence synopsis attachment — is already
     * live for this turn's first frame.
     */
    id:               string
    /** `undefined` for a spontaneous SDK-initiated turn nobody submitted. */
    item?:            QueuedItem
    kind:             TurnKind
    channelId?:       ChannelId
    /** The turn's originating envelope author (R2) — see {@link ConductorStatus.turn}. */
    authorId?:        UserId
    /** The turn's originating envelope origin, read by {@link routeIncoming}'s same-channel pre-emption instead of `kind`. */
    origin?:          EnvelopeOrigin
    tracker:          StreamTracker
    /** Who first asked for this turn to be interrupted; `undefined` while nobody has. Set once by {@link interruptCurrentTurnInternal}. */
    interruptSource?: CancellationSource
    /** True once the submitter's own signal aborted during this turn, whoever interrupted it first: a crash must not re-send it. */
    callerAborted?:   boolean
    escalationArmed:  boolean
    escalationTimer?: TimerHandle
    /**
     * The wire uuid {@link InputQueue.push} stamped on this turn's user message — set only for a
     * turn the host pushed (`beginTurn`). `undefined` marks a turn that the CLI started itself:
     * an adopted wake/peer turn or a spontaneous one.
     */
    wireUuid?:        string
    /** Of a turn the host pushed: true once a frame has named its message, so the SDK has begun it. Until then the frames can be those of a turn that the SDK started before it read the message. */
    started?:         boolean
    /** True while this turn must be interrupted again as soon as it has `started`: the SDK said that the interrupt did not reach its message. */
    stopOnStart?:     boolean
    /** Durable quiet appends ahead of this query in the same transcript. */
    quietBefore?:     string[]
}

/** What only a turn with an envelope has. */
type EnvelopeTurn = ActiveTurn & { item: QueuedItem };

/** The turn that runs `item`, not opened yet. */
function turnOf(item: QueuedItem): EnvelopeTurn {
    const { id, kind, channelId, authorId, origin } = item.envelope;
    return { id, item, kind, channelId, authorId, origin, tracker: new StreamTracker(), escalationArmed: false };
}

/** What {@link Conductor.status} says about `turn`. */
function turnStatusOf({ kind, channelId, item, authorId }: ActiveTurn): TurnStatus {
    return { kind, channelId, envelopeId: item?.envelope.id, authorId };
}

/** What `turn` had done or, when it wrote nothing, an earlier attempt at its envelope. `undefined` when there is nothing to tell. */
function partialWorkOf(turn: ActiveTurn): StreamProgress | undefined {
    return turn.tracker.getLastWork() ?? turn.item?.partialWork;
}

/** True for the result of a turn that ended without an error. */
function succeeded(frame: ResultFrame): frame is Extract<ResultFrame, { subtype: 'success' }> {
    return frame.subtype === 'success' && !frame.is_error;
}

/** True when `frame`, which ends `turn`, brings a reply that is not blank. */
function givesReply(turn: ActiveTurn, frame: ResultFrame): boolean {
    return turn.interruptSource === undefined && succeeded(frame) && frame.result.trim() !== '';
}

/** True for the result of a notice that the SDK put into the turn after it, because two tasks ended together: an empty success without a model call. */
function isHandedOn(frame: ResultFrame): boolean {
    return succeeded(frame) && frame.num_turns === 0;
}

/** What a turn that the host pushed fails with when its session has sent nothing for {@link TURN_SILENCE_LIMIT_MS} (#273). */
const SILENT_TURN_ERROR = `The session sent nothing for this turn for ${TURN_SILENCE_LIMIT_MS / 60_000} minutes`;

/** What a `/compact` fails with when its session ends before it does. */
const LOST_COMPACT_ERROR = 'The session process ended during /compact; it is not sent again';

/**
 * The error an SDK-started (adopted) turn settles with when a crash cuts it off (#99). Such a
 * turn is never re-sent to the replacement session — the model already read its input — so it
 * ends here, and the reopen handshake names it instead (see {@link CutOffAdoptedTurn}).
 */
const ADOPTED_TURN_CUT_OFF_ERROR = 'The session process ended during this SDK-started turn; it is not re-sent to the replacement session';

/** How the reopen handshake names a cut-off adopted turn's input: the peer session it came from, or a background-task notification (an adopted wake). */
function describeAdoptedTurn(envelope: QueryEnvelope | AdoptedPeerEnvelope): string {
    if(envelope.mode === 'adopted') {
        return `a message from peer session ${envelope.peer.fromName ?? envelope.peer.from}`;
    }
    return 'a background-task notification';
}

/** An adopted turn a crash cut off (#99), as {@link ReopenHandshake} names it: `description` from {@link describeAdoptedTurn}, and the input `text` a fresh-fallback transcript never saw. */
interface CutOffAdoptedTurn {
    description: string
    text:        string
}

/**
 * The reopen handshake's paragraph for a cut-off adopted turn (#99). A resumed transcript already
 * holds the turn's input, so it is only pointed at; a fresh-fallback transcript never saw it, so
 * it is quoted line by line.
 */
function cutOffTurnParagraph({ description, text }: CutOffAdoptedTurn, resumed: boolean): string {
    const opening = `Your turn answering ${description} was cut off when the previous session process ended`;
    const pickUp = 'If it still needs a response, pick it up at your next turn.';
    if(resumed) {
        return `${opening}. It will not be sent to you again: that input is already in the transcript above. ${pickUp}`;
    }
    const quoted = text.split('\n').map(line => `> ${line}`).join('\n');
    return `${opening}, and this new transcript does not contain it. It will not be sent to you again as a new message; here is what it said:\n${quoted}\n${pickUp}`;
}

/** What a reopen's `[BOOT]` handshake says — rendered per attempt by `reopenHandshakeText`. `cutOffTurn` is set only by a crash reopen that interrupted an adopted turn. */
interface ReopenHandshake {
    why:             string
    backgroundTasks: string[]
    cutOffTurn?:     CutOffAdoptedTurn
}

/** What the start and both kinds of reopen each give to `openResumeElseFresh`. */
interface OpenPlan {
    cause:        SessionOpenCause
    /** The session to resume; without one, or when that fails, a fresh session opens. */
    resumeId:     string | undefined
    /** Renders the opening message of one attempt, just before its query. */
    handshakeFor: (resuming: boolean) => Promise<string>
    /**
     * Gives the new session the work that waited for it, in the same step that makes it current.
     * `sameTranscript` is false for a fresh session and for a resume that came back with another id.
     */
    onOpened?:    (queue: InputQueue, sameTranscript: boolean) => void
}

/** A no-op {@link Deferred} for envelopes the conductor submits to itself (`/compact`, a continuation note). */
function internalDeferred(): Deferred {
    return { resolve: () => undefined, reject: () => undefined };
}

/** Normalises an unknown thrown/rejected value to an `Error`: passes an `Error` through, wraps a non-empty string, and falls back to `fallbackMessage` for anything else (`undefined`, or an object with no reliable string form). */
function toError(error: unknown, fallbackMessage: string): Error {
    if(error instanceof Error) {
        return error;
    }
    if(typeof error === 'string' && error !== '') {
        // Foreign text: a plain Error keeps it out of the log.
        return new Error(error);
    }
    return new SessionError(fallbackMessage);
}

/** `baseDelayMs * backoffMultiplier ^ (attemptNumber - 1)`, capped at `maxDelayMs`. No jitter — determinism for the injected clock beats a few percent of thundering-herd protection here. */
function computeBackoffDelayMs(policy: RetryPolicy, attemptNumber: number): number {
    const raw = policy.baseDelayMs * policy.backoffMultiplier ** (attemptNumber - 1);
    return Math.min(raw, policy.maxDelayMs);
}

/**
 * True for turn kinds that open with no live human waiting synchronously for them: a spontaneous
 * SDK-initiated turn nobody submitted (`'notification'`), an adopted background-work wake turn
 * (`'task'`, R2), or an adopted peer-message turn (`'peer'`, session-peers block 2 — the peer
 * waiting on the reply is Izzy's other session, not Craig). Human pre-emption and escalation
 * (`routeIncoming`) and interrupted-turn continuation-note injection
 * (`injectContinuationNoteIfInterruptedBackgroundTurn`) treat all three identically — enqueue behind
 * them and arm the human-wait escalation, rather than interrupting immediately the way a
 * same-channel human turn is.
 */
function isBackgroundKind(kind: TurnKind): boolean {
    return kind === 'notification' || kind === 'task' || kind === 'peer';
}

/**
 * Creates a long-lived session conductor.
 * @param params See {@link CreateConductorParams}.
 * @returns A {@link Conductor}.
 */
export function createConductor(params: CreateConductorParams): Conductor {
    const {
        role, queryFn, buildOptions, clock, ledgerStore, config, retryPolicy,
        journal, resumeStore, buildBootBundle, renderBootBundleFallback, logger, onTurnFrame, taskLaunches, onWakeTurnSettled, onSessionLost,
    } = params;
    const classifyError = params.classifyError ?? classifyClaudeError;

    let shuttingDown = false;
    const deliveries = new Set<Promise<DeliverResult>>();
    let deliveriesClosed = false;
    /**
     * Where the boot path last stood, for {@link currentLifecycle}: `'new'` before any
     * {@link open} call, `'opening'` from the start of one, `'failed'` once one rejected or a
     * reopen gave up. Deliberately not advanced to `'open'` when {@link open} succeeds: it is
     * reported only while no session handle is current, and a successful open always leaves one.
     */
    let bootPhase: Extract<ConductorLifecycle, 'new' | 'opening' | 'failed'> = 'new';
    /** True once {@link shutdown} has made its final close. */
    let closed = false;
    /** Populated once by {@link runBootRecovery} at the start of {@link open}; guards {@link deliver} against re-sending an envelope a prior process already delivered. */
    let deliveryGuard: DeliveryGuard | undefined;
    /** True from the moment a session goes away until a replacement (resumed or fresh) has opened, or the reopen has failed. Gates {@link processQueue} and {@link appendWithoutTurn}, because there is no session to push to meanwhile. */
    let reopening = false;
    /**
     * Monotonic count of `buildOptions()` calls — i.e. of queries this conductor has created. A
     * requested reopen is redundant once this has moved past the value captured when it was
     * requested, because some query has by then already been created from options built AFTER the
     * request, and therefore already carries whatever the request wanted applied.
     */
    // Stryker disable next-line NumberLiteralValue: only differences from a captured generation are observed, so any fixed initial offset cancels from both sides.
    let openGeneration = 0;
    /**
     * A controlled reopen the host asked for that has not started yet — see {@link requestReopen}.
     * `firstRequestedAt` is when the FIRST of an unbroken run of requests arrived; the
     * `config.reopenTaskWaitMs` bound on waiting for background work runs from it, so a string of
     * later requests cannot put the reopen off indefinitely. `deferralLogged` keeps the deferral
     * log to one line per request.
     */
    let pendingReopen: { reason: string, atGeneration: number, firstRequestedAt: number, deferralLogged: boolean } | undefined;
    /** The single timer that re-evaluates a held {@link pendingReopen} at its next boundary — see {@link maybeStartRequestedReopen}. */
    let reopenRecheckTimer: TimerHandle | undefined;
    /**
     * The last time a background task's result was plausibly set on its way to the model — see
     * {@link REOPEN_WAKE_SETTLE_MS}. `undefined` until the first such sign in the current session;
     * cleared when a new session opens, which has nothing left to wake.
     */
    let wakeSettleFrom: number | undefined;
    /**
     * True from a frame that shows the SDK at work ({@link isSdkAtWork}) until the next result: the
     * SDK works on something, although no assistant message may have come yet. Each open sets it.
     */
    let sdkAtWork: boolean;
    /** True while {@link onLiveFrame} handles a result. */
    let handlingResult = false;
    /**
     * Accumulate-only envelopes appended while a reopen was in flight, flushed onto the
     * replacement session's queue once it opens. Buffered rather than dropped because the caller's
     * dedupe key is burned the moment it hands one over (see `notification-bridge.ts`), so a
     * silent drop here is a permanently lost notification.
     */
    let bufferedAppends: { message: SDKUserMessage, onConsumed?: () => void }[] = [];
    /** Only durable quiet notices have callbacks, indexed by the wire id of this particular push. */
    let quietReceipts = new Map<string, { message: SDKUserMessage, consume: () => void, acknowledged: boolean }>();
    /**
     * The most recent reopen, so {@link shutdown} can await a boot bundle that it is building.
     *
     * Deliberately never cleared on completion, only overwritten by the next reopen: a completing
     * reopen can START the next one before its own promise settles ({@link commitOpen} calls
     * {@link processQueue}, which starts a pending requested reopen), so clearing here would erase
     * the NEWER reopen's promise. Awaiting an already-settled reopen is a no-op, so holding the last one costs nothing.
     */
    let reopenInFlight: Promise<void> = Promise.resolve();
    let currentSessionId: string | undefined;
    /** The one live session and its input queue. Both are set by {@link attemptOpen} and cleared by {@link retireCurrentSession}, always together. */
    let currentHandleRef: SessionHandle | undefined;
    let currentQueue: InputQueue | undefined;
    /** True from the start of a resumed session until its first result — see {@link restoreCostBaseline}. Each open sets it. */
    let costBaselineDue: boolean;
    let currentTurn: ActiveTurn | null = null;
    const pendingQueue: QueuedItem[] = [];
    /** Items waiting out a {@link scheduleRetry} backoff: owned by neither `currentTurn` nor `pendingQueue`, so {@link rejectAllHeld} settles them from here. */
    let pendingRetries: { item: QueuedItem, timer: TimerHandle }[] = [];
    /** The host-pushed turn that a crash interrupted, while its replacement session opens. Also settled by {@link rejectAllHeld}. */
    let interruptedItem: QueuedItem | undefined;
    /** Fails the attempt that is opening a session, which ends its child process. Set by {@link attemptOpen} only while an attempt is pending. */
    let cancelAttempt: (() => void) | undefined;
    const turnSubscribers = new Set<(turnId: string, frame: SDKMessage) => void>();
    const turnEndedWaiters: (() => void)[] = [];
    let previousCompaction = ledgerStore.get().compaction;
    /**
     * The announced turns whose end has not been seen, OLDEST FIRST — see
     * {@link PendingAnnouncement} for why one ordered queue rather than a slot per kind, and
     * {@link adoptPeerTurn} for the cap. `setAt` (clock time) backs the
     * {@link PENDING_WAKE_TTL_MS} limit that {@link nextAnnouncement} applies.
     */
    let pendingAdoptions: PendingAdoption[] = [];
    const silence = createSilenceWatch({ clock, onSilent: handleSilentTurn });

    function now(): Date {
        return new Date(clock.now());
    }

    function resolveTurnEndedWaiters(): void {
        // Stryker disable next-line NumberLiteralValue: turnEndedWaiters holds at most one waiter (only shutdown's single waitForTurnEnd call pushes, behind the shuttingDown guard), so splice(-1) and splice(0) remove the same element
        const waiters = turnEndedWaiters.splice(0);
        for(const waiter of waiters) {
            waiter();
        }
    }

    function waitForTurnEnd(): Promise<void> {
        // The sole caller checks currentTurn synchronously immediately before calling.
        return new Promise((resolve) => {
            // Stryker disable next-line ArrayMethodSwap: shutdown sets shuttingDown before awaiting, so at most one turn-end waiter can exist and either insertion gives the same one-element array.
            turnEndedWaiters.push(resolve);
        });
    }

    /**
     * The id reported to `subscribeTurn`/`onTurnFrame` subscribers. Reads {@link ActiveTurn.id}
     * — never the kind — so a bare spontaneous turn reports the same `notification-<ms>` the
     * ledger holds, rather than the literal `'notification'` that no `turn_synopsis` could ever
     * match.
     */
    function turnIdFor(turn: ActiveTurn | null): string {
        return turn?.id ?? 'none';
    }

    function notifyTurnSubscribers(frame: SDKMessage): void {
        const turnId = turnIdFor(currentTurn);
        for(const handler of turnSubscribers) {
            handler(turnId, frame);
        }
        onTurnFrame?.(turnId, frame);
    }

    /**
     * Journals exactly what the ledger says that `event` did to its tasks. A `session_opened` ends
     * every task because its process is gone, so those rows are `task_lost`; every other end is a
     * `task_finished` with the ledger's outcome. A late `task_notification` that changes the
     * outcome of a finished run writes a second row for it, marked as a correction: the SDK reuses
     * task ids, so without the mark recovery would read it as the end of the run that has the id now.
     */
    function journalTaskChanges(changes: readonly LedgerTaskChange[], event: LedgerEvent): void {
        for(const entry of changes) {
            const base = { at: now(), taskId: entry.task.id, description: entry.task.description };
            if(entry.change === 'started') {
                journal.append({ type: 'task_started', ...base });
            } else if(event.type === 'session_opened') {
                journal.append({ type: 'task_lost', ...base });
            } else {
                journal.append({ type: 'task_finished', ...base, outcome: entry.outcome, ...(entry.change === 'corrected' ? { correction: true } : {}) });
            }
        }
    }

    /**
     * Journals the outcome of a compaction that just transitioned out of `'compacting'`, reading
     * a `compaction_failed` event's `reason` directly rather than losing it to the reducer's
     * write-only ledger state, and starts the queue that the compaction held. On a `'timeout'`
     * failure with the `/compact` turn still running, also interrupts it — releasing the guard's
     * own bookkeeping alone leaves `processQueue` blocked on `currentTurn !== null` forever.
     */
    function noteCompactionEnd(event: LedgerEvent): void {
        // Stryker disable next-line llm: event.type is a string-literal discriminant, so == and === agree
        if(event.type === 'compaction_failed') {
            journal.append({ type: 'compaction_failed', at: now(), error: event.reason ?? 'compaction attempt did not complete' });
            // Stryker disable next-line llm: reason is string | undefined, so == and === agree against a string literal
            if(event.reason === 'timeout' && currentTurn?.kind === 'compact') {
                void interruptCurrentTurnInternal('compaction_ceiling', 'compaction ceiling exceeded');
            }
        } else {
            journal.append({ type: 'compaction_completed', at: now() });
        }
        processQueue();
    }

    /**
     * Feeds a held requested reopen (#97) from ledger changes. A background task that finishes
     * (a `background_tasks_changed` drop, or its `task_notification`) starts (or
     * restarts) the {@link REOPEN_WAKE_SETTLE_MS} window. A `task_notification` frame restarts the window too, but
     * {@link onFrame} sees to that directly, since a ledger subscriber never hears of a notification
     * the ledger ignores. A `session_opened` reset also lands here, but {@link commitOpen} clears
     * the window straight after it.
     *
     * Any background task leaving also re-arms the recheck timer to fire at once, so the hold is
     * re-evaluated against the task set now rather than at the boundary the timer was armed for.
     * Only arms while a request is still pending and shutdown has not begun. A notification that
     * removes nothing needs no re-arm: it can only extend a hold, and the armed timer re-evaluates
     * at the boundary it already holds.
     */
    function noteBackgroundWorkChange(changes: readonly LedgerTaskChange[]): void {
        if(!changes.some(({ change, task }) => change === 'finished' && task.background)) {
            return;
        }
        wakeSettleFrom = clock.now();
        if(pendingReopen !== undefined && !shuttingDown) {
            armReopenRecheck(0);
        }
    }

    // Everything this conductor derives from ledger changes: task rows, and submits held for a compaction.
    ledgerStore.subscribe((ledger, event, taskChanges) => {
        // Advance previousCompaction BEFORE any side effect: the store notifies synchronously and
        // reentrantly, and processQueue's beginTurn below dispatches (turn_submitted). A nested
        // notification that still saw 'compacting' here would journal the same transition twice.
        const compactionEnded = previousCompaction === 'compacting' && ledger.compaction === 'none';
        previousCompaction = ledger.compaction;
        noteBackgroundWorkChange(taskChanges);
        journalTaskChanges(taskChanges, event);

        if(compactionEnded) {
            noteCompactionEnd(event);
        }
    });

    function submitCompact(): Promise<void> {
        if(shuttingDown) {
            return Promise.reject(new SessionError('Conductor is shutting down'));
        }
        // A ledger subscriber that hears the compaction start can start a requested reopen.
        if(currentQueue === undefined) {
            return Promise.reject(new SessionError('Conductor has no active session'));
        }
        try {
            const at = now();
            journal.append({ type: 'compaction_started', at });
            beginTurn({ envelope: buildCompactEnvelope(at), priority: 'normal', deferred: internalDeferred() });
            return Promise.resolve();
        } catch (error) {
            return Promise.reject(toError(error, 'submitCompact failed'));
        }
    }

    /*
     * The compaction lifecycle: these three are the only dispatchers of compaction ledger events.
     * Each reducer is idempotent and the store notifies nobody on an unchanged ledger, so a second
     * start (the guard's `/compact` then the PreCompact hook) or a second completion (the
     * `compact_boundary` frame and the PostCompact hook, in either order) is invisible to every
     * subscriber — the journal and the queue gate hear each fact once.
     */
    function compactionStarted(trigger?: 'manual' | 'auto'): void {
        ledgerStore.dispatch({ type: 'compaction_started', trigger, at: now() });
    }

    function compactionFailed(reason: CompactionFailureReason): void {
        ledgerStore.dispatch({ type: 'compaction_failed', reason, at: now() });
    }

    function getContextUsage(opts?: { detail?: 'summary' | 'full' }): ReturnType<SessionHandle['getContextUsage']> {
        // A ledger subscriber that hears of a turn's end can start a requested reopen at once.
        if(currentHandleRef === undefined) {
            return Promise.reject(new SessionError('Conductor has no active session'));
        }
        return currentHandleRef.getContextUsage(opts);
    }

    const guard: CompactionGuard = createCompactionGuard({
        getContextUsage,
        submitCompact,
        compactionStarted,
        compactionFailed,
        ledgerStore,
        clock,
        thresholdPercent: config.compactThresholdPercent,
        logger,
    });

    /** {@link Conductor.compactionStarted}: the PreCompact hook's report. */
    function compactionReported(trigger?: 'manual' | 'auto'): void {
        // A hook can still report once the session is closed; nothing would end that compaction.
        if(closed) {
            return;
        }
        guard.onCompactionStarted();
        compactionStarted(trigger);
    }

    function compactionCompleted(): void {
        guard.onCompactionFinished();
        ledgerStore.dispatch({ type: 'compaction_completed', at: now() });
    }

    function enqueue(item: QueuedItem): void {
        if(item.priority === 'urgent') {
            const firstOtherIndex = pendingQueue.findIndex(existing => existing.priority !== 'urgent');
            if(firstOtherIndex === -1) {
                pendingQueue.push(item);
            } else {
                // Stryker disable next-line NumberLiteralValue: splice clamps a negative deleteCount to 0, so splice(i, -1, item) inserts exactly like splice(i, 0, item)
                pendingQueue.splice(firstOtherIndex, 0, item);
            }
        } else {
            pendingQueue.push(item);
        }
    }

    function journalSubmitted({ id, kind, channelId }: ActiveTurn, at = now()): void {
        journal.append({ type: 'envelope_submitted', at, envelopeId: id, kind, ...(channelId === undefined ? {} : { channelId }) });
    }

    /** Makes `turn` the current one, whoever started it. The only place where a turn begins. */
    function openTurn(turn: ActiveTurn, at = now()): void {
        currentTurn = turn;
        silence.start();
        if(turn.item === undefined) {
            // One id for `currentTurn` and the ledger's turn: the ledger drops a `turn_synopsis`
            // whose id is not its own turn's. onFrame opens the turn before it tells the turn's
            // subscribers of the frame, so the synopsis producer is live for the very first one.
            ledgerStore.dispatch({ type: 'spontaneous_turn_opened', turnId: turn.id, at });
            return;
        }
        const meta: EnvelopeMeta = {
            id: turn.id, kind: turn.kind, channelId: turn.channelId, seed: turn.item.envelope.synopsisSeed,
        };
        ledgerStore.dispatch({ type: 'turn_submitted', envelope: meta, at });
        journalSubmitted(turn, at);
    }

    /** Takes the current turn out of use, before anything settles it. The only place where a turn ends. */
    function endTurn(): ActiveTurn | null {
        const turn = currentTurn;
        currentTurn = null;
        silence.stop();
        if(turn?.escalationTimer !== undefined) {
            clock.clearTimer(turn.escalationTimer);
        }
        if(turn?.item !== undefined) {
            // For the case that the envelope goes back to wait for another attempt.
            turn.item.partialWork = partialWorkOf(turn);
        }
        resolveTurnEndedWaiters();
        return turn;
    }

    /** Opens `item`'s turn and pushes its message to the SDK. */
    function beginTurn(item: QueuedItem): void {
        const turn = turnOf(item);
        openTurn(turn);
        turn.quietBefore = [...quietReceipts.keys()];
        // Set: processQueue waits while a session is being replaced, nothing is queued without one, and submitCompact refuses.
        turn.wireUuid = currentQueue!.push(toSdkUserMessage(item.envelope));
    }

    function processQueue(): void {
        // `reopening` is deliberately NOT tested here: the check below covers it, and testing it
        // twice would narrow it to `false` for the rest of this function, hiding the fact that
        // `maybeStartRequestedReopen()` can flip it (TypeScript does not reset a `let`'s narrowing
        // across a call). `maybeStartRequestedReopen` is itself a no-op while `reopening`.
        if(currentTurn !== null || handlingResult || shuttingDown) {
            return;
        }
        // A controlled reopen the host is owed outranks starting anything new: the reopen is what
        // applies the new system prompt, and a busy queue -- or the perch driver's next slot,
        // which starts synchronously as the previous one ends -- could otherwise starve it
        // indefinitely. A no-op when nothing is owed.
        maybeStartRequestedReopen();
        if(pendingReopen !== undefined || reopening) {
            // Either still owed (waiting — bounded by config.reopenTaskWaitMs — for the old
            // session's background work to
            // finish and reach the model, #97), already in flight when we got here, or just started
            // by the call above. The SDK's own wake turns still run during that wait; they open
            // through onFrame, not through this queue.
            // Queued items are left untouched and play on the replacement session. Deliberately
            // NOT an early return before that call -- a request an intervening open already
            // satisfied is dropped by it, and the queue that open just refilled (a crash reopen
            // re-queues its interrupted turn) has to be serviced here rather than left to stall
            // until the next submit.
            return;
        }
        if(ledgerStore.get().compaction === 'compacting') {
            return;
        }
        const next = pendingQueue.shift();
        if(next === undefined) {
            return;
        }
        if(next.canStart?.() === false) {
            clearAbortListener(next);
            next.deferred.resolve(withdrawnResult(next));
            processQueue();
            return;
        }
        beginTurn(next);
    }

    /** Interrupts the running turn, recording `source` on it unless another source already asked (the first source wins). */
    async function interruptCurrentTurnInternal(source: CancellationSource, reason: string | undefined): Promise<void> {
        const handle = currentHandleRef;
        const turn = currentTurn;
        if(handle === undefined || turn === null || turn.interruptSource !== undefined) {
            return;
        }
        turn.interruptSource = source;
        logger.debug({ reason, source }, 'Conductor requesting interrupt');
        try {
            const receipt = await handle.interrupt();
            // The SDK stopped a turn of its own that ran ahead of this one's message, which it
            // runs next (#263).
            if(receipt?.still_queued.some(uuid => uuid === turn.wireUuid)) {
                stopOnceStarted(turn, handle);
            }
        } catch (error) {
            logger.error({ error }, 'Conductor interrupt failed');
        }
    }

    /** Interrupts `turn` once more, as soon as the SDK has begun it; {@link noteTurnStart} calls again then. */
    function stopOnceStarted(turn: ActiveTurn, handle: SessionHandle): void {
        turn.stopOnStart = !turn.started;
        if(turn.stopOnStart || turn !== currentTurn) {
            return;
        }
        handle.interrupt().catch((error: unknown) => {
            logger.error({ error }, 'Conductor interrupt failed');
        });
    }

    function armHumanWaitEscalation(): void {
        if(currentTurn === null || currentTurn.escalationArmed) {
            return;
        }
        currentTurn.escalationArmed = true;
        currentTurn.escalationTimer = clock.setTimer(onHumanWaitTargetElapsed, config.humanWaitTargetMs);
    }

    function onHumanWaitTargetElapsed(): void {
        if(currentTurn === null) {
            return;
        }
        const progress = currentTurn.tracker.getProgress();
        if(progress.pendingToolUse !== null) {
            currentTurn.escalationTimer = clock.setTimer(() => {
                void interruptCurrentTurnInternal('human_wait', 'human wait ceiling elapsed');
            }, config.humanWaitCeilingMs - config.humanWaitTargetMs);
            return;
        }
        void interruptCurrentTurnInternal('human_wait', 'human wait target elapsed');
    }

    function routeIncoming(item: QueuedItem): void {
        // Stryker disable next-line llm: `x && true` is truthiness-preserving, so the early-return condition is unchanged
        if(item.withdrawnWhileWaiting) {
            return;
        }
        if(item.announcement !== undefined && currentTurn === null && sdkAtWork) {
            // The SDK has begun a turn, which can be the task's own after all.
            scheduleRetry(item, REOPEN_WAKE_SETTLE_MS);
            return;
        }
        // Stryker disable next-line llm: currentTurn is ActiveTurn | null and is never assigned undefined, so == null and == undefined both match === null
        if(currentTurn === null) {
            enqueue(item);
            processQueue();
            return;
        }
        // Stryker disable next-line llm: `!== undefined` and the truthy test differ only for an empty-string channel id, which no discord caller can produce (both sides are non-empty snowflakes)
        const requestingChannelIsSet = item.requestingChannelId !== undefined;
        if(item.priority === 'urgent' && currentTurn.origin?.role === 'human'
          && requestingChannelIsSet && item.requestingChannelId === currentTurn.channelId) {
            enqueue(item);
            void interruptCurrentTurnInternal('human_preempt', 'human envelope for the running channel');
            return;
        }
        if(item.priority === 'urgent' && isBackgroundKind(currentTurn.kind)) {
            enqueue(item);
            armHumanWaitEscalation();
            return;
        }
        enqueue(item);
    }

    /** Injects a `continuation`-kind envelope ahead of everything else queued when an interrupted background turn (a spontaneous notification, or an adopted R2 task wake) left meaningful partial work behind. */
    function injectContinuationNoteIfInterruptedBackgroundTurn(turn: ActiveTurn, partialWork: StreamProgress | undefined): void {
        const announcement = turn.item?.announcement;
        if(turn.interruptSource === 'human_wait' && announcement?.kind === 'wake' && announcement.launch?.channelId !== undefined) {
            if(announcement.repeated) {
                logger.warn({ taskId: announcement.wake.taskId, channelId: announcement.launch.channelId }, 'The question for the report of a task was interrupted twice; it is not asked again');
                return;
            }
            // The turn of a question is one that the host pushed.
            announcement.repeated = turn.wireUuid !== undefined;
            askForReport(announcement, 'your turn about it was interrupted because a person was waiting', partialWork && buildContinuationNote(partialWork));
            return;
        }
        if(!isBackgroundKind(turn.kind) || turn.interruptSource === undefined || partialWork === undefined) {
            return;
        }
        pendingQueue.unshift({ envelope: buildContinuationEnvelope(buildContinuationNote(partialWork), now()), priority: 'urgent', deferred: internalDeferred() });
    }

    /** Retries `item` after `delayMs` on the injected clock (immediately when `delayMs` is `0`). */
    function scheduleRetry(item: QueuedItem, delayMs: number): void {
        if(delayMs > 0) {
            const timer = clock.setTimer(() => {
                pendingRetries = pendingRetries.filter(retry => retry.item !== item);
                routeIncoming(item);
            }, delayMs);
            pendingRetries.push({ item, timer });
            return;
        }
        routeIncoming(item);
    }

    /** Removes `item`'s abort listener (added by `submit()` when a `signal` was given), a no-op when there is none. Called at every point a `QueuedItem` reaches its FINAL settlement — resolved or rejected — so a caller's `AbortSignal` is never held onto past that item's lifetime. */
    function clearAbortListener(item: QueuedItem): void {
        item.abortCleanup?.();
        item.abortCleanup = undefined;
    }

    /** Resolves `item`'s `submit()` promise as a non-retryable failure and journals `turn_failed`. */
    function failTurn(turn: ActiveTurn, item: QueuedItem, error: Error, contextUsagePercent: number): void {
        clearAbortListener(item);
        journal.append({ type: 'turn_failed', at: now(), envelopeId: item.envelope.id, kind: turn.kind, error: error.message });
        item.deferred.resolve({
            status: 'failed', envelopeId: item.envelope.id, response: null, sessionId: currentSessionId, contextUsagePercent, error,
        });
    }

    /**
     * An `is_error` result: retries per `retryPolicy` when the host pushed the turn's message, the
     * classified error is transient/rate-limited, attempts remain and shutdown has not begun (no
     * retry could ever run after that), else fails the turn. A turn that the SDK started is never
     * retried: that would push its input as a second, unframed user message.
     */
    function settleErroredTurn(turn: ActiveTurn, item: QueuedItem, frame: ResultFrame, contextUsagePercent: number): void {
        const error = resultFrameToError(frame);
        const classification = classifyError(error);
        const attempts = (item.retries ?? 0) + 1;
        // Stryker disable next-line llm: attempts and maxAttempts are both integers (maxAttempts is z.int()), so `< maxAttempts` and `<= maxAttempts - 1` are the same comparison
        const canRetry = (classification.category === 'transient' || classification.category === 'rate_limited') && attempts < retryPolicy.maxAttempts;
        if(!canRetry || turn.wireUuid === undefined || shuttingDown) {
            failTurn(turn, item, error, contextUsagePercent);
            return;
        }
        item.retries = attempts;
        scheduleRetry(item, classification.retryAfterMs ?? computeBackoffDelayMs(retryPolicy, attempts));
    }

    function settleTurn(turn: ActiveTurn, frame: ResultFrame): void {
        const { interruptSource } = turn;
        const partialWork = partialWorkOf(turn);

        injectContinuationNoteIfInterruptedBackgroundTurn(turn, partialWork);

        if(turn.item === undefined) {
            return;
        }
        const { item } = turn;
        // The percentage most recently polled by the compaction guard's OWN onTurnEnd call, from
        // the end of the PREVIOUS turn — that poll for THIS turn always runs after this result has
        // already settled (see afterResult, below), so reading it here (rather than issuing a
        // second, blocking getContextUsage round trip) surfaces per-turn usage on every TurnResult
        // with no extra latency or SDK call.
        const contextUsagePercent = ledgerStore.get().context.percentage;

        if(interruptSource === undefined && frame.is_error) {
            settleErroredTurn(turn, item, frame, contextUsagePercent);
            return;
        }

        clearAbortListener(item);
        const response = interruptSource === undefined && frame.subtype === 'success' ? frame.result : null;
        const truncated = response !== null && response.length > TURN_RESPONSE_TEXT_CAP;
        journal.append({
            // Stryker disable next-line llm: TurnKind is the nonempty EnvelopeKind literal union, so the fallback cannot be selected.
            type: 'turn_completed', at: now(), envelopeId: item.envelope.id, kind: turn.kind,
            ...(response === null ? {} : { responseText: truncated ? cutResponse(response) : response }),
            ...(truncated ? { truncated: true } : {}),
        });
        const settled = { envelopeId: item.envelope.id, sessionId: currentSessionId, contextUsagePercent };
        if(interruptSource !== undefined) {
            item.deferred.resolve({
                ...settled, status: 'interrupted', response: null, partialWork, cancellationSource: interruptSource,
            });
            return;
        }
        if(frame.subtype === 'success') {
            settleQuiet(turn);
            item.deferred.resolve({ ...settled, status: 'completed', response: frame.result });
            return;
        }
        // A non-success result the SDK did not flag `is_error` (an `error_*` subtype): no reply,
        // and nothing retried it — a failure, journaled above as a reply-less `turn_completed`.
        item.deferred.resolve({
            ...settled, status: 'failed', response: null, error: resultFrameToError(frame),
        });
    }

    function afterResult(frame: ResultFrame): void {
        const turn = endTurn();
        withdrawAnsweredQuestions(turn, frame);
        if(wakeSettleFrom !== undefined) {
            // The SDK delivers a wake it deferred behind a running turn right after that turn
            // ends, so a background finish seen earlier in this session makes every turn end a
            // fresh reason for a held reopen (#97) to wait out REOPEN_WAKE_SETTLE_MS.
            wakeSettleFrom = clock.now();
        }
        // Stryker disable llm: turn is ActiveTurn | null, an object type, so `turn !== null` and the truthy check select the same branch for every possible value
        if(turn !== null) {
            settleTurn(turn, frame);
        }
        // Stryker restore llm
        // Nothing waits for the usage query, which may never be answered. A turn can begin, or the
        // session can be replaced, before the answer comes, so the guard asks about both then.
        const handle = currentHandleRef;
        void guard.onTurnEnd({
            isCurrent: () => currentHandleRef === handle,
            isIdle:    () => currentTurn === null && pendingQueue.length === 0,
        });
    }

    /**
     * Settles the turn still running when {@link shutdown} closes the session handle (#120), as
     * `interrupted` with the source that first asked for the interrupt — or `'shutdown'` when the
     * hard deadline closed the session before any interrupt was sent. A no-op when no turn is
     * running, including when the turn's own result frame already settled it through
     * {@link afterResult} during shutdown.
     *
     * Without this the turn never settles: on the real SDK, shutdown's interrupt is acknowledged
     * and the close runs ~2 ms later, before the interrupted turn's result frame arrives (#41
     * Part A, case A6); {@link handleMidLifeClosed} ignores closes while shutting down; and
     * {@link rejectAllHeld} only settles items that are not running. The submitter's promise (or
     * an adopted wake's {@link CreateConductorParams.onWakeTurnSettled}) would stay pending forever.
     *
     * Journals the same reply-less `turn_completed` row an interrupted turn gets when its result
     * arrives in time. {@link endTurn} also clears the turn's timers, so none outlives the
     * conductor, and releases shutdown's own turn-end waiter. Deliberately injects no
     * continuation note: `pendingQueue` never drains again once shutdown has begun.
     */
    function settleTurnCutOffByShutdown(): void {
        const turn = endTurn();
        if(turn === null) {
            return;
        }
        const cancellationSource = turn.interruptSource ?? 'shutdown';
        logger.info({ turnId: turn.id, kind: turn.kind, cancellationSource }, 'Conductor shutdown settled the turn still running as interrupted');
        if(turn.item === undefined) {
            return;
        }
        settleWithoutResult(turn, turn.item, cancellationSource);
    }

    /** Settles a turn whose session ended before its result frame as `interrupted`, journaling the same reply-less `turn_completed` row an in-time interrupt gets. */
    function settleWithoutResult(turn: ActiveTurn, item: QueuedItem, cancellationSource: CancellationSource): void {
        clearAbortListener(item);
        journal.append({ type: 'turn_completed', at: now(), envelopeId: item.envelope.id, kind: turn.kind });
        item.deferred.resolve({
            status:              'interrupted',
            envelopeId:          item.envelope.id,
            response:            null,
            sessionId:           currentSessionId,
            contextUsagePercent: ledgerStore.get().context.percentage,
            partialWork:         partialWorkOf(turn),
            cancellationSource,
        });
    }

    /**
     * The {@link Deferred} for the synthesized {@link QueuedItem} of a task's turn (R2): no
     * external caller is waiting on a promise for this turn, so `resolve` routes the settled
     * {@link TurnResult} to {@link onWakeTurnSettled} instead (when one was provided). The
     * callback is still invoked synchronously, but through `Promise.try`, so a synchronous
     * throw becomes a rejection like an asynchronous one: both are caught and logged, never
     * surfacing as an unhandled rejection — and never escaping `resolve` itself, which a crash
     * reopen calls (via {@link settleCutOffAdoptedTurn}) after setting `reopening`, where a throw
     * would leave the queue wedged with no replacement session (#99 challenge).
     *
     * `reject` is a no-op: only {@link askForReport}'s question ever waits in the queue, and when
     * that is given up, at a shutdown or for want of a session, there is no reply to deliver.
     */
    function buildWakeSettledDeferred(envelope: TaskQueryEnvelope): Deferred {
        return {
            resolve: (result: TurnResult) => {
                if(onWakeTurnSettled === undefined) {
                    return;
                }
                Promise.try(onWakeTurnSettled, envelope, result).catch((error: unknown) => {
                    logger.error({ error }, 'onWakeTurnSettled failed for an adopted wake turn');
                });
            },
            reject: () => undefined,
        };
    }

    /** Consumes `entry`: the turn that it announces, not opened yet, or the one that runs ahead already. */
    function announcedTurn(entry: PendingAdoption): EnvelopeTurn {
        pendingAdoptions = pendingAdoptions.filter(other => other !== entry);
        return entry.ahead ?? buildAnnouncedTurn(entry);
    }

    /**
     * The turn that `entry` announces. Nothing of it is pushed to the SDK, which has already
     * started the turn on its own.
     *
     * A wake (R2) gets a synthesized `task`-kind envelope, with the `channelId`/`authorId` of the
     * launch when it is known. The launch record stays: a resumed task can run, and end, again. For a
     * peer message (session-peers block 2) nobody waits and nothing is delivered: Claude answers a
     * peer with its own `SendMessage` call.
     */
    function buildAnnouncedTurn(entry: PendingAdoption): EnvelopeTurn {
        if(entry.kind === 'peer') {
            return turnOf({ envelope: entry.envelope, priority: 'normal', deferred: internalDeferred(), announcement: entry });
        }
        const { wake, launch } = entry;
        const envelope: TaskQueryEnvelope = {
            id:           crypto.randomUUID(),
            mode:         'query',
            kind:         'task',
            text:         wake.summary,
            channelId:    launch?.channelId,
            authorId:     launch?.authorId,
            createdAt:    now(),
            synopsisSeed: toSynopsisSeed(wake.summary),
        };
        return turnOf({ envelope, priority: 'normal', deferred: buildWakeSettledDeferred(envelope), announcement: entry });
    }

    /** True while the next turn that the SDK starts can be that of `entry`. */
    function isWaiting(entry: PendingAdoption): boolean {
        return entry.ahead === undefined && entry.passedOver === undefined;
    }

    /** Opens no turn for `entries` any more. A wake can still get its reply (see {@link PendingAnnouncement.passedOver}); a peer message has no run to match a later result by, so it is forgotten. */
    function passOver(entries: readonly PendingAdoption[]): void {
        pendingAdoptions = pendingAdoptions.filter(entry => entry.kind === 'wake' || !entries.includes(entry));
        for(const entry of entries) {
            entry.passedOver = 'in-this-turn';
            entry.ahead = undefined;
        }
    }

    /**
     * At the end of a turn (`ended`, when known): forgets the announcements that an earlier one
     * passed over. The SDK runs its turns in order, so theirs cannot come any more. The notices of
     * the others went into `ended`, so their reports are asked for, unless that was for their channel.
     */
    function forgetPassedOver(ended: ActiveTurn | null): void {
        pendingAdoptions = pendingAdoptions.filter(entry => entry.passedOver !== 'in-the-last-turn');
        // No peer message among them: passing one over forgets it.
        for(const entry of pendingAdoptions.filter((other): other is PendingWakeAdoption => other.passedOver !== undefined)) {
            entry.passedOver = 'in-the-last-turn';
            askIfTakenBy(ended, entry);
        }
    }

    /** The notice of `entry` seems to have gone into `taker`: asks for the report, unless that was for its channel. */
    function askIfTakenBy(taker: ActiveTurn | null, entry: PendingWakeAdoption): void {
        if(entry.launch?.channelId !== taker?.channelId) {
            askForReport(entry, 'its notice came during a turn that was not for this channel');
        }
    }

    /**
     * A task's report belongs to the channel that started the task, when that is known. Asks Izzy
     * for it, in a turn of that channel whose reply goes out like that of the task's own turn. The
     * wait covers that own turn, which can still come: once its result has, nothing is asked.
     */
    function askForReport(entry: PendingWakeAdoption, why: string, note?: string): void {
        if(entry.launch?.channelId !== undefined && !shuttingDown) {
            const envelope = buildTaskReportEnvelope(entry.wake, entry.launch, now(), why, note);
            entry.question = envelope.id;
            const canStart = (): boolean => entry.question === envelope.id;
            scheduleRetry({ envelope, priority: 'normal', deferred: buildWakeSettledDeferred(envelope), announcement: entry, canStart }, REOPEN_WAKE_SETTLE_MS);
        }
    }

    /**
     * Only ONE wake waits at a time: a second one before the first has its turn takes its place, since
     * two wakes racing for one spontaneous turn means the first already missed its own. The
     * replacement goes to the BACK of the queue, so its position still
     * reflects when it actually arrived relative to any pending peer message.
     */
    function adoptWakeTurn(input: TaskWake): void {
        const previous = pendingAdoptions.find((entry): entry is PendingWakeAdoption => entry.kind === 'wake' && isWaiting(entry));
        if(previous !== undefined) {
            logger.debug({ previous: { ...previous.wake, setAt: previous.setAt }, next: input }, 'Another task ended before the turn of the previous one began; the next turn that the SDK starts is opened for the later one');
            passOver([previous]);
        }
        const { tasks, finishedTasks } = ledgerStore.get();
        const task = tasks.find(({ id }) => id === input.taskId) ?? finishedTasks.findLast(({ id }) => id === input.taskId);
        pendingAdoptions.push({ kind: 'wake', wake: input, launch: taskLaunches?.lookup(input), runId: task?.runId, setAt: clock.now() });
    }

    /**
     * Peer messages queue rather than overwrite: each one is a distinct message that the SDK has
     * already started a turn for, so dropping the first would erase that message from the ledger
     * and journal AND attach the second envelope to the first message's turn. Only the
     * {@link PENDING_PEER_QUEUE_MAX} cap loses one, oldest first, and says so.
     */
    function adoptPeerTurn(envelope: AdoptedPeerEnvelope): void {
        const peers = pendingAdoptions.filter((entry): entry is PendingPeerAdoption => entry.kind === 'peer');
        const overflowing = peers.length >= PENDING_PEER_QUEUE_MAX ? peers[0] : undefined;
        if(overflowing !== undefined) {
            pendingAdoptions = pendingAdoptions.filter(entry => entry !== overflowing);
            logger.warn({ dropped: overflowing.envelope.id, next: envelope.id, max: PENDING_PEER_QUEUE_MAX }, 'the pending peer queue is full; dropping the oldest peer message that never got a turn of its own');
        }
        pendingAdoptions.push({ kind: 'peer', envelope, setAt: clock.now() });
    }

    /** True once an announced turn has waited for longer than {@link PENDING_WAKE_TTL_MS} — elapsed time, never a raw sum. */
    function isExpired(entry: PendingAdoption): boolean {
        return isWaiting(entry) && clock.now() - entry.setAt > PENDING_WAKE_TTL_MS;
    }

    /** The expiry warning for one swept adoption, naming whichever thing was lost. */
    function warnPendingAdoptionExpired(entry: PendingAdoption): void {
        if(entry.kind === 'wake') {
            logger.warn({ pendingWake: { ...entry.wake, setAt: entry.setAt } }, 'a pending wake turn expired (PENDING_WAKE_TTL_MS) before it could be adopted; a later spontaneous turn will not be misattributed to it');
            return;
        }
        logger.warn({ envelopeId: entry.envelope.id }, 'a pending peer message expired (PENDING_WAKE_TTL_MS) before it could be adopted; a later spontaneous turn will not be misattributed to it');
    }

    /**
     * The announcement that the first frame of a turn of the SDK's own belongs to: the OLDEST that
     * waits, of either kind — see {@link PendingAnnouncement} for why arrival order is the only
     * defensible rule. Passes over those that have waited too long.
     */
    function nextAnnouncement(): PendingAdoption | undefined {
        const expired = pendingAdoptions.filter(entry => isExpired(entry));
        for(const entry of expired) {
            warnPendingAdoptionExpired(entry);
        }
        passOver(expired);
        return pendingAdoptions.find(entry => isWaiting(entry));
    }

    /**
     * Finds whose turn a root assistant `frame` belongs to, and notes what it says about the
     * announced turns:
     * - no turn runs: the SDK has started one, which is opened here — the next announced one, or a
     *   bare notification turn when none is announced;
     * - the host's message still waits, and no announced turn runs yet: the next announced turn
     *   has begun ahead of it;
     * - otherwise the running turn goes on, so the SDK has put every notice that came meanwhile
     *   into it.
     */
    function noteRootAssistantFrame(): void {
        const next = nextAnnouncement();
        if(currentTurn === null) {
            const at = now();
            openTurn(next === undefined
                ? { id: `notification-${at.getTime()}`, kind: 'notification', tracker: new StreamTracker(), escalationArmed: false }
                : announcedTurn(next), at);
        } else if(currentTurn.wireUuid !== undefined && !currentTurn.started && turnAhead() === undefined) {
            if(next !== undefined) {
                next.ahead = buildAnnouncedTurn(next);
            }
        } else {
            passOver(pendingAdoptions.filter(entry => isWaiting(entry)));
        }
    }

    /** The announced turn that runs ahead of the current one — see {@link PendingAnnouncement.ahead}. */
    function turnAhead(): PendingAdoption | undefined {
        return pendingAdoptions.find(entry => entry.ahead !== undefined);
    }

    /** The announcement of the turn that ends with `origin`: the one of exactly that run, or, when one side does not know the run, the oldest of that kind that was not passed over. Its age does not matter. */
    function announcedBy(origin: SdkStartedOrigin): PendingAdoption | undefined {
        if(origin.kind === 'peer') {
            return pendingAdoptions.find(entry => entry.kind === 'peer');
        }
        const wakes = pendingAdoptions.filter(entry => entry.kind === 'wake');
        return wakes.find(entry => entry.runId !== undefined && entry.runId === origin.runId)
          ?? wakes.find(entry => (entry.runId === undefined || origin.runId === undefined) && entry.passedOver === undefined);
    }

    /**
     * Decides, once and before anything else sees it, which turn the result `frame` ends (#263).
     * The first rule that fits applies:
     * 1. It names the current turn's message: it ends that turn, and also the task's turn that the
     *    message was put into, whose report is then asked for ({@link askForReport}).
     * 2. It ends the turn of a background task or another agent: only that turn is settled, and
     *    only the cost is counted. The current turn waits for its own result.
     * 3. It names only other messages: it is ignored.
     * 4. It ends the current turn. That includes every result without a name or an origin, so a
     *    missing echo cannot leave a turn open.
     *
     * Rules 1 to 3 need a current turn that the host pushed. Without one, the result ends the turn
     * that the SDK runs, which {@link nameSdkTurn} opens or names first. The result of a notice that
     * was handed on ends no turn at all: no turn is opened for it any more, and its cost is counted.
     * @returns the turn that `frame` ends: `currentTurn`, also when that is `null` (rules 1 and 4),
     *   or the turn ahead of it (rule 2), `null` when that is not known. `undefined` when it ends none.
     */
    function turnEndedBy(frame: ResultFrame): ActiveTurn | null | undefined {
        const origin = sdkStartedOrigin(frame);
        const turn = currentTurn;
        const echoed = echoedUserMessageUuids(frame);
        const namesTurn = turn?.wireUuid !== undefined && echoed.includes(turn.wireUuid);
        if(origin !== undefined && !namesTurn && isHandedOn(frame)) {
            // It goes into a turn that is still to come, whatever an earlier turn seemed to do with it.
            passOverNoticeOf(origin);
            ledgerStore.dispatch({ type: 'cost_update', cumulativeUsd: frame.total_cost_usd, at: now() });
            return undefined;
        }
        if(turn?.wireUuid === undefined) {
            if(origin !== undefined) {
                nameSdkTurn(origin);
            }
            return currentTurn;
        }
        if(origin !== undefined && !namesTurn) {
            const ahead = settleTurnAhead(turn, frame, announcedBy(origin));
            ledgerStore.dispatch({ type: 'cost_update', cumulativeUsd: frame.total_cost_usd, at: now() });
            return ahead;
        }
        if(echoed.length > 0 && !namesTurn) {
            logger.warn({ echoed, turnId: turn.id }, 'Ignoring a result frame that answers a different message than the current turn');
            return undefined;
        }
        if(origin !== undefined) {
            passOverNoticeOf(origin);
        }
        passOver(pendingAdoptions.filter(entry => entry.ahead !== undefined));
        return turn;
    }

    /** Passes over the notice that `origin`, of a result, names. A question that is already due for it stays until the turn that has it gives a reply ({@link withdrawAnsweredQuestions}). */
    function passOverNoticeOf(origin: SdkStartedOrigin): void {
        const notice = announcedBy(origin);
        if(notice !== undefined) {
            notice.namedByResult = true;
            passOver([notice]);
        }
    }

    /**
     * After `turn` has ended with `frame`: withdraws the questions that its reply answers, that is
     * for the task whose turn it was, and for those whose notices the SDK put into it, when they
     * are of its channel. The reply is the report, also one that asks not to be sent. Without a
     * reply, the question of an earlier turn, or the retry of the question that `turn` ran, must
     * still come. Call it after {@link forgetPassedOver}, which leaves only the notices of `turn`.
     */
    function withdrawAnsweredQuestions(turn: ActiveTurn | null, frame: ResultFrame): void {
        if(turn === null || !givesReply(turn, frame)) {
            return;
        }
        const own = turn.item?.announcement;
        if(own !== undefined) {
            own.question = undefined;
        }
        // No peer message among them: passing one over forgets it.
        for(const entry of pendingAdoptions.filter((other): other is PendingWakeAdoption => other.namedByResult === true)) {
            if(entry.launch?.channelId === turn.channelId) {
                entry.question = undefined;
            }
        }
    }

    /**
     * Gives the turn that the SDK runs, or has run without an assistant message, the announcement
     * that its result names. The turn may have been opened for another one, because an assistant
     * message does not name its cause. That one is then not settled: it gets back its place, and
     * its own result settles it. The turn ends in any case. If it stayed open for the other one,
     * the queue could wait in vain, because the SDK may have put that notice into this very turn.
     */
    function nameSdkTurn(origin: SdkStartedOrigin): void {
        const assumed = currentTurn?.item?.announcement;
        if(assumed !== undefined) {
            pendingAdoptions.unshift(assumed);
        }
        const entry = announcedBy(origin);
        if(entry === assumed) {
            pendingAdoptions = pendingAdoptions.filter(other => other !== assumed);
            return;
        }
        const announced = entry === undefined ? undefined : announcedTurn(entry);
        if(currentTurn === null) {
            // Set: no turn runs, so none was assumed, and an equal `undefined` returned above.
            openTurn(announced!);
            return;
        }
        if(assumed !== undefined) {
            logger.warn({ origin, announced: entry !== undefined }, 'The result of a turn that the SDK started names another cause than the notice that the turn was opened for');
            if(assumed.kind === 'wake') {
                passOver([assumed]);
            }
        }
        // The turn keeps its id, which the ledger and the subscribers know.
        const { item, kind, channelId, authorId }: Pick<ActiveTurn, 'item' | 'kind' | 'channelId' | 'authorId'> = announced ?? { kind: 'notification' };
        Object.assign(currentTurn, { item, kind, channelId, authorId });
        if(announced !== undefined) {
            journalSubmitted(announced);
        }
    }

    /**
     * The turn that ended ahead of the current one was not that of the notice assumed for it: that
     * notice waits again, from now on, because its own turn can only come after this one.
     * @returns the turn opened for it, whose progress is that of the turn that ended
     */
    function takeBackTurnAhead(): EnvelopeTurn | undefined {
        const assumed = turnAhead();
        if(assumed === undefined) {
            return undefined;
        }
        const { ahead } = assumed;
        assumed.ahead = undefined;
        assumed.setAt = clock.now();
        return ahead;
    }

    /** Settles the turn that ran ahead of `turn`, without a trace on the ledger: `turn` stays the current one there. @returns the turn that ended, `null` when it is not known */
    function settleTurnAhead(turn: ActiveTurn, frame: ResultFrame, entry: PendingAdoption | undefined): EnvelopeTurn | null {
        const ahead = entry === undefined ? undefined : announcedTurn(entry);
        if(turn.kind !== 'compact') {
            // A compaction that was reported in the turn that ended is over. The host's own ends with `turn`.
            guard.onFrame(frame);
        }
        // After `entry` is consumed, so a turn that still runs ahead is another one's.
        const assumed = takeBackTurnAhead();
        if(ahead === undefined) {
            return null;
        }
        const displaced = assumed?.item.announcement;
        if(displaced?.kind === 'wake') {
            // It waits for its own turn, but its notice can also have gone into this one.
            askIfTakenBy(ahead, displaced);
        }
        ahead.tracker = assumed?.tracker ?? ahead.tracker;
        if(frame.subtype !== 'success') {
            // An interrupt of the current turn stops the turn that runs.
            ahead.interruptSource = turn.interruptSource;
        }
        journalSubmitted(ahead);
        settleTurn(ahead, frame);
        return ahead;
    }

    /** Notes the frame that names the current turn's message: the SDK has begun that turn. */
    function noteTurnStart(frame: SDKMessage): void {
        if(currentTurn?.wireUuid !== undefined && echoedUserMessageUuids(frame).includes(currentTurn.wireUuid)) {
            currentTurn.started = true;
            if(currentTurn.stopOnStart) {
                // Set: a turn runs only while its session is the current one.
                stopOnceStarted(currentTurn, currentHandleRef!);
            }
        }
    }

    /**
     * The turn that a task belongs to when the SDK has not begun the current turn's message: the one
     * that runs ahead of it, or `null` when none is known. `undefined` when the task is the current turn's.
     */
    function otherTaskOwner(): TaskOwner | null | undefined {
        return currentTurn?.wireUuid === undefined || currentTurn.started ? undefined : turnAhead()?.ahead ?? null;
    }

    /**
     * Adds `frame` to the progress of its turn, and reports it to the subscribers, unless it belongs
     * to a turn that the SDK runs ahead of the current turn's message: they would take it for work
     * on that message. The SDK names the message on the first frames of its own turn, so work
     * without the name is another turn's, also when no announcement of it is known.
     */
    function trackProgress(frame: SDKMessage): void {
        const ahead = turnAhead();
        if(currentTurn?.wireUuid !== undefined && !currentTurn.started && (sdkAtWork || ahead !== undefined)) {
            ahead?.ahead?.tracker.update(frame);
            return;
        }
        currentTurn?.tracker.update(frame);
        notifyTurnSubscribers(frame);
    }

    function onFrame(frame: SDKMessage): void {
        if(frame.type === 'result') {
            sdkAtWork = false;
            restoreCostBaseline(frame);
            const ended = turnEndedBy(frame);
            const endsCurrent = ended === currentTurn;
            consumeNamedQuiet(frame, endsCurrent ? currentTurn : null);
            if(ended !== undefined) {
                forgetPassedOver(ended);
                if(!endsCurrent) {
                    // For the current turn it waits for afterResult: a subscriber can still interrupt that turn on this result.
                    withdrawAnsweredQuestions(ended, frame);
                }
            }
            if(!endsCurrent) {
                return;
            }
        } else {
            sdkAtWork ||= isSdkAtWork(frame);
            noteTurnStart(frame);
        }
        guard.onFrame(frame);
        if(isRootAssistantFrame(frame)) {
            noteRootAssistantFrame();
        }
        // After that, because the frame that opens a turn can already make a tool call.
        silence.onFrame(frame);
        trackProgress(frame);
        if(frame.type === 'system' && frame.subtype === 'task_notification') {
            // Every task_notification (re)starts the REOPEN_WAKE_SETTLE_MS window (#97), including
            // one for a task already finished, with an unchanged status, or whose finished record
            // was evicted past the ledger's cap: the SDK's wake follows the frame, not the ledger's
            // bookkeeping. Set here rather than in a ledger subscriber, which only hears of a
            // notification that changes the ledger.
            wakeSettleFrom = clock.now();
        }
        ledgerStore.dispatch({ type: 'sdk_frame', frame, at: now(), owner: otherTaskOwner() });
        if(frame.type === 'system' && frame.subtype === 'compact_boundary') {
            // After the frame's own fold, so everything that hears of the completion (the journal,
            // processQueue) sees the ledger with this frame applied. The
            // guard has already released through guard.onFrame above, so compactionCompleted's
            // own guard release is a no-op here.
            compactionCompleted();
        }
        if(frame.type === 'result') {
            afterResult(frame);
        }
    }

    /**
     * Handles a frame of the live session. The queue starts nothing while a result is handled,
     * because that result would then be taken for the one of the new turn. It is served once afterwards.
     */
    function onLiveFrame(frame: SDKMessage): void {
        if(frame.type !== 'result') {
            onFrame(frame);
            return;
        }
        handlingResult = true;
        try {
            onFrame(frame);
        } finally {
            handlingResult = false;
            processQueue();
        }
    }

    /**
     * Makes one attempt to open a session: exactly one `queryFn` call. It either makes its session
     * the current one, in the callback of the `system/init` frame, and resolves with the session id;
     * or it ends its own child process and rejects — when the child fails or stops before that
     * frame, when {@link OPEN_ATTEMPT_TIMEOUT_MS} runs out, or as soon as shutdown begins. A failed
     * attempt leaves nothing behind: whatever its child still sends is dropped, like the late
     * frames of a session that was replaced.
     *
     * `handshakeText` is pushed onto the new handle's queue as a `boot`-kind (`shouldQuery:false`)
     * envelope IMMEDIATELY, before any frame is awaited: with a streaming-input prompt the SDK CLI
     * emits nothing at all — not even `system/init`, the frame that carries the session id — until
     * it has read its first user message (verified against SDK 0.3.258 on 2026-09-06: a silent
     * open sat frameless past 30 s; a `shouldQuery:false` first message produced `init` plus a
     * bare `result` in under a second, with no model turn). Without this push, `open()` would
     * never resolve.
     *
     * That bare result is NOT reliably before the next user message: on SDK 0.3.280 it follows
     * init by 0.5-1.7 ms in a separate stdout read, and a querying message pushed in the meantime
     * (a submit right after open, or the held envelope a reopen plays at once) is read by the CLI
     * first. Every `shouldQuery:false` message — this handshake and every
     * {@link Conductor.appendWithoutTurn} — gets such a result, which the handle's
     * {@link InputQueue} claims by its echoed wire uuid before it can reach {@link onFrame} (see
     * `session.ts`); its running cost total is live spend, except where
     * {@link restoreCostBaseline} takes it as the baseline.
     *
     * A `result` frame arriving before `system/init` is dropped: that is how a
     * failed resume reports itself (an `error_during_execution` result with no echo, then the
     * generator throws and `onClosed` rejects), and it is not the result of any turn.
     */
    function attemptOpen(plan: OpenPlan, outcome: SessionOpenOutcome, resumeId: string | undefined, handshakeText: string): Promise<string> {
        return new Promise((resolve, reject) => {
            // Also stops the fresh attempt whose start text was being built as shutdown began.
            if(shuttingDown) {
                reject(shutDownDuringOpenError());
                return;
            }
            /** True until this attempt has started its session or failed. */
            let pending = true;
            const queue = new InputQueue();
            const options = buildOptions(resumeId);
            // Counted here, at the single point where a query's options are actually built, so
            // `maybeStartRequestedReopen` can tell "a query already captured the new prompt" from
            // "every live query predates the request" without comparing handle identities.
            // Stryker disable next-line NumberLiteralValue: openGeneration is only compared with > against earlier snapshots, so any positive step decides identically (see the same reasoning on its initial 0)
            openGeneration += 1;
            queue.push(toSdkUserMessage(buildBootEnvelope(handshakeText, now())));
            const handle = openSession({
                role,
                queryFn,
                options,
                queue,
                onFrame: (frame) => {
                    if(!pending) {
                        if(handle === currentHandleRef) {
                            onLiveFrame(frame);
                        }
                        return;
                    }
                    if(frame.type === 'result') {
                        logger.warn({ subtype: frame.subtype }, 'Session emitted a result before system/init; not a turn result');
                        return;
                    }
                    onFrame(frame);
                    const sessionId = handle.sessionId();
                    // A subscriber that heard this frame can have begun the shutdown, which has
                    // then ended this attempt.
                    if(sessionId === undefined || shuttingDown) {
                        return;
                    }
                    settle();
                    resolve(sessionId);
                    currentQueue = queue;
                    currentHandleRef = handle;
                    commitOpen(plan, outcome, sessionId, queue);
                },
                onAcknowledgement: (frame) => {
                    if(handle === currentHandleRef) {
                        acknowledgeQuiet(frame);
                        restoreCostBaseline(frame);
                        // Live spend: the total includes subagent work that can land between turns.
                        ledgerStore.dispatch({ type: 'cost_update', cumulativeUsd: frame.total_cost_usd, at: now() });
                        sdkAtWork = false;
                        maybeStartRequestedReopen();
                    }
                },
                onClosed: (error) => {
                    if(pending) {
                        fail(toError(error, 'Session closed before it opened'));
                    } else if(handle === currentHandleRef) {
                        handleMidLifeClosed(error);
                    }
                },
            });
            const timer = clock.setTimer(() => {
                fail(new SessionError(`The session did not start within ${OPEN_ATTEMPT_TIMEOUT_MS} ms`));
            }, OPEN_ATTEMPT_TIMEOUT_MS);
            cancelAttempt = () => {
                fail(shutDownDuringOpenError());
            };

            function settle(): void {
                pending = false;
                cancelAttempt = undefined;
                clock.clearTimer(timer);
            }

            function fail(error: Error): void {
                settle();
                reject(error);
                handle.close();
            }
        });
    }

    /**
     * Makes the session that has just started the current one. All of it runs in one synchronous
     * step, so nothing — a crash of the new session, a submit, a shutdown — can meet a session that
     * is only partly recorded. A resume id that cannot be saved costs the next start its
     * transcript, so it is logged and the live session stays.
     */
    function commitOpen({ cause, onOpened }: OpenPlan, outcome: SessionOpenOutcome, sessionId: string, queue: InputQueue): void {
        const sameTranscript = sessionId === currentSessionId;
        currentSessionId = sessionId;
        const at = now();
        journal.append({
            type: 'session_opened', at, role, sessionId, outcome, cause,
        });
        ledgerStore.dispatch({ type: 'session_opened', sessionId, at });
        // After the dispatch, which resets the task list and so would restart the window: the new
        // session has no wake of the old one's left to wait for (#97), and a turn that the old one
        // announced will never start.
        wakeSettleFrom = undefined;
        sdkAtWork = false;
        pendingAdoptions = [];
        costBaselineDue = outcome === 'resumed';
        try {
            resumeStore.save(role, sessionId);
        } catch (error) {
            logger.error({ error }, 'Could not save the session id; the next start may resume an older session');
        }
        reopening = false;
        onOpened?.(queue, sameTranscript);
        // Also starts a reopen that was requested during this one.
        processQueue();
    }

    /**
     * Opens the session that `plan` describes: resumes `plan.resumeId` when there is one, and opens
     * a fresh session when there is none or the resume fails. Rejects when the last attempt fails.
     * Once shutdown has begun, no further attempt is made.
     */
    async function openResumeElseFresh(plan: OpenPlan): Promise<{ sessionId: string, resumed: boolean }> {
        if(plan.resumeId !== undefined) {
            try {
                return { sessionId: await attemptOpen(plan, 'resumed', plan.resumeId, await plan.handshakeFor(true)), resumed: true };
            } catch (error) {
                if(shuttingDown) {
                    throw error;
                }
                logger.warn({ error }, 'Resuming the stored session failed; opening a fresh session');
            }
        }
        const sessionId = await attemptOpen(plan, plan.resumeId === undefined ? 'fresh' : 'resume_fallback', undefined, await plan.handshakeFor(false));
        return { sessionId, resumed: false };
    }

    /**
     * Takes the running `total_cost_usd` of the first result of a resumed session as the cost
     * baseline: it holds what the session cost before (which `session_opened` zeroes), and the
     * daily cost ceiling has booked that already. That result need not be the acknowledgement of
     * the handshake: the SDK first sends one for a task that the old process lost (#263).
     * Whatever is dispatched for `frame` afterwards adds nothing; every later result counts.
     */
    function restoreCostBaseline(frame: ResultFrame): void {
        if(costBaselineDue) {
            costBaselineDue = false;
            ledgerStore.dispatch({ type: 'cost_baseline', cumulativeUsd: frame.total_cost_usd, at: now() });
        }
    }

    /** The opening handshake for {@link open}: `bundle` (this attempt's {@link buildBoundedBundle}) when non-empty, else a bare open/resume marker. */
    function openHandshakeText(resuming: boolean, bundle: string): string {
        if(bundle !== '') {
            return bundle;
        }
        const verb = resuming ? 'resumed' : 'opened';
        return `[BOOT] Session ${verb} at ${now().toISOString()}. No boot context to report. Host handshake — nothing to do, no reply expected.`;
    }

    /**
     * Descriptions of the BACKGROUND tasks the ledger shows running, in start order. Taken
     * synchronously where a reopen starts, before the old handle is discarded or anything is
     * opened: {@link commitOpen} dispatches `session_opened`, which clears the ledger's
     * task list (journaling each as `task_lost`). Foreground tasks are left out — they belong to the
     * turn a crash interrupted, which is either re-queued and re-run (a host-pushed turn) or named
     * in the handshake as cut off (an adopted one, #99) — and a requested reopen only ever starts
     * while idle, when no foreground task is left.
     */
    function runningBackgroundTaskDescriptions(): string[] {
        return ledgerStore.get().tasks.filter(task => task.background).map(task => task.description);
    }

    /**
     * The `[BOOT]` handshake for an in-process reopen. The model cannot see this code, so the text
     * spells the situation out: why the session was replaced, that the host process never stopped
     * (so nothing queued was lost), and — only when there were any — which background tasks the
     * old session process was running, which were most likely terminated with it.
     *
     * The task wording is deliberately cautious ("do not wait for a result from them"): the list is a snapshot,
     * and a task can still finish between the snapshot and the end of its process. What the old
     * session still reports is dropped, so such a task is journaled as lost.
     *
     * When a crash cut off an adopted turn (#99), one more paragraph, right after the continuity
     * one, says so and that it will not be sent again: a resumed transcript already holds its
     * input, while a fresh one never saw it, so the fresh fallback quotes it.
     *
     * @param handshake `why` completes "Session reopened at <time> because …";
     *   `backgroundTasks` is {@link runningBackgroundTaskDescriptions}, taken where the reopen
     *   started; `cutOffTurn` is the adopted turn a crash cut off, when there was one
     * @param resumed Whether this attempt resumes the old transcript, or is the fresh fallback after that failed
     * @param bundle The fresh fallback's boot bundle (#98), appended as the last paragraph after
     *   the #62 explanation; `''` for a resume, or when the fallback's build produced nothing. The
     *   continuity sentence only claims a re-seed when there is one to read.
     */
    function reopenHandshakeText({ why, backgroundTasks, cutOffTurn }: ReopenHandshake, resumed: boolean, bundle = ''): string {
        let continuity = 'This same conversation was resumed, so this was not an offline gap: messages waiting for you were kept and will still be delivered, and no conversation was lost.';
        if(!resumed) {
            const reseed = bundle === ''
                ? 'so this is a new session transcript, and earlier context from it is not available to you.'
                : 'so this is a new session transcript. Your working memory is re-seeded below.';
            continuity = `The previous conversation could not be resumed, ${reseed} It was still not an offline gap: messages waiting for you were kept and will still be delivered.`;
        }
        const paragraphs = [
            `[BOOT] Session reopened at ${now().toISOString()} because ${why}. The host process kept running throughout; only the session process was replaced.`,
            continuity,
        ];
        if(cutOffTurn !== undefined) {
            paragraphs.push(cutOffTurnParagraph(cutOffTurn, resumed));
        }
        if(backgroundTasks.length > 0) {
            paragraphs.push([
                'Background tasks you had started in the previous session process were still running when it ended. They may have been stopped, or may still be running with no way to report back to you — either way, do not wait for a result from them:',
                ...backgroundTasks.map(description => `- ${description}`),
                'If you still need a result from one of them, check whether it finished and re-run it if needed. If one finished just before the reopen, its result may already be in the transcript.',
            ].join('\n'));
        }
        paragraphs.push('Host handshake — no reply expected.');
        if(bundle !== '') {
            paragraphs.push(bundle);
        }
        return paragraphs.join('\n\n');
    }

    function pushQuiet(queue: InputQueue, message: SDKUserMessage, onConsumed?: () => void): void {
        const uuid = queue.push(message);
        if(onConsumed) {
            quietReceipts.set(uuid, { message, consume: onConsumed, acknowledged: false });
        }
    }

    /** Restore drained notices first, then unread appends in queue order, then arrivals during reopen. */
    function restoreQuietAppends(queue: InputQueue, carryOver: SDKUserMessage[], keepAcknowledged: boolean): void {
        const previousReceipts = quietReceipts;
        quietReceipts = new Map();
        const unread = new Set<string>(carryOver.map(message => message.uuid!));
        for(const [uuid, receipt] of previousReceipts) {
            if(unread.has(uuid)) {
                continue;
            }
            // Only a controlled resume of this transcript can rely on an acknowledged append.
            if(keepAcknowledged && receipt.acknowledged) {
                quietReceipts.set(uuid, receipt);
            } else {
                pushQuiet(queue, receipt.message, receipt.consume);
            }
        }
        // A querying message belongs to the crashed turn; re-queueing that turn pushes it once.
        for(const message of carryOver.filter(carried => carried.shouldQuery === false)) {
            pushQuiet(queue, message, previousReceipts.get(message.uuid!)?.consume);
        }
        for(const { message, onConsumed } of bufferedAppends) {
            pushQuiet(queue, message, onConsumed);
        }
        bufferedAppends = [];
    }

    /** An acknowledgement proves an append, not that a model turn has read it or that resume will recover it. */
    function acknowledgeQuiet(frame: ResultFrame): void {
        for(const uuid of echoedUserMessageUuids(frame)) {
            const receipt = quietReceipts.get(uuid);
            if(!succeeded(frame)) {
                quietReceipts.delete(uuid);
            } else if(receipt) {
                receipt.acknowledged = true;
            }
        }
    }

    /** A completed query consumes the earlier acknowledged appends. */
    function settleQuiet({ kind, quietBefore }: ActiveTurn): void {
        if(kind === 'compact' || quietBefore === undefined) {
            return;
        }
        for(const uuid of quietBefore) {
            if(quietReceipts.get(uuid)?.acknowledged) {
                consumeQuiet(uuid);
            }
        }
    }

    /** A successful result of a model call (so not that of a `/compact`) consumes the appends that it names, whoever started that turn; `ended` is the current turn, when the result ends it. */
    function consumeNamedQuiet(frame: ResultFrame, ended: ActiveTurn | null): void {
        if(!succeeded(frame) || frame.num_turns === 0 || ended?.interruptSource !== undefined) {
            return;
        }
        for(const uuid of echoedUserMessageUuids(frame)) {
            consumeQuiet(uuid);
        }
    }

    function consumeQuiet(uuid: string): void {
        const receipt = quietReceipts.get(uuid);
        quietReceipts.delete(uuid);
        receipt?.consume();
    }

    function appendWithoutTurn(envelope: AccumulationEnvelope, onConsumed?: () => void): boolean {
        // Tested BEFORE `reopening`: a shutting-down conductor must refuse rather than buffer,
        // because the buffer a reopen unwinding into `shutdown` discards is exactly the
        // "reported accepted, then silently dropped" loss the boolean exists to prevent.
        if(shuttingDown) {
            return false;
        }
        if(reopening) {
            // Held, not dropped, and reported as accepted: the caller burns its dedupe key on a
            // `true`, and a session being replaced is a transient state the envelope should
            // survive. Flushed onto the replacement queue by {@link restoreQuietAppends}.
            bufferedAppends.push({ message: toSdkUserMessage(envelope), onConsumed });
            return true;
        }
        // Stryker disable llm: currentQueue is InputQueue | undefined and never null, so === undefined and == null match the same values
        if(currentQueue === undefined) {
            return false;
        }
        // Stryker restore llm
        pushQuiet(currentQueue, toSdkUserMessage(envelope), onConsumed);
        return true;
    }

    /**
     * Boot-time crash recovery (P8), run once at the start of {@link open}: reads the journal
     * window ending now, derives {@link import('./recovery').computeRecovery}'s lost tasks and
     * undelivered envelopes, journals a `task_lost` entry for each lost task (the process that
     * started them never got to), seeds {@link deliveryGuard} from the recovered
     * `deliveredEnvelopeIds` so {@link deliver} cannot re-send anything a prior process already
     * confirmed sent, seeds {@link taskLaunches} with the launches of that process, and returns the
     * recovered lost-task/undelivered descriptions for each open attempt's {@link buildBoundedBundle}
     * and for the caller of {@link open}.
     *
     * Builds no bundle itself (#98): a builder failure must never reach this function's catch,
     * which would replace the recovery-seeded guard with an empty one and reopen the double-send
     * hole the guard exists to close.
     *
     * Never throws: a `journal.readSince` failure (the database unreadable) is logged and
     * degrades to an empty-seeded {@link deliveryGuard} and empty recovery lists — the
     * conductor still opens rather than never starting at all. The accepted risk is a possible
     * double-send for whatever the crashed process had already delivered; that is far preferable
     * to Izzy not starting.
     */
    function runBootRecovery(): Pick<BootBundleRequest, 'lostTasks' | 'undelivered'> {
        try {
            const entries = journal.readSince(clock.now() - RECOVERY_WINDOW_MS);
            // Stryker disable next-line llm: computeRecovery is a pure readonly fold, so a shallow entries copy is unobservable
            const recovery = computeRecovery(entries);

            for(const lostTask of recovery.lostTasks) {
                journal.append({
                    type: 'task_lost', at: now(), taskId: lostTask.taskId, description: lostTask.description,
                });
            }

            deliveryGuard = createDeliveryGuard(recovery.deliveredEnvelopeIds);
            taskLaunches?.seed(entries);

            return {
                // eslint-disable-next-line typescript/prefer-nullish-coalescing -- an empty description is as useless as a missing one, so it also falls back to the task id
                lostTasks:   recovery.lostTasks.map(task => task.description || task.taskId),
                // Stryker disable next-line llm: an unused shallow copy before this read-only map cannot affect output
                undelivered: recovery.undelivered.map(envelope => envelope.responseText),
            };
        } catch (error) {
            logger.error({ error }, 'Conductor boot recovery failed; opening with an empty-seeded delivery guard');
            deliveryGuard = createDeliveryGuard([]);
            return { lostTasks: [], undelivered: [] };
        }
    }

    /**
     * Runs {@link buildBootBundle} for one open attempt, bounded by
     * {@link BOOT_BUNDLE_BUILD_TIMEOUT_MS} on the injected clock (#98). Never rejects: a rejection,
     * a synchronous throw or the timeout is logged and answered with
     * {@link renderBootBundleFallback}'s recovery-only text, or `''` (the bare marker). The timer is
     * cleared as soon as the build settles; a result arriving after the timeout is ignored.
     */
    async function buildBoundedBundle(request: BootBundleRequest): Promise<string> {
        if(buildBootBundle === undefined) {
            return '';
        }
        const build = buildBootBundle;
        let timer!: TimerHandle;
        const timedOut = new Promise<never>((_resolve, reject) => {
            // Promise executors run synchronously, so this is assigned before the race below.
            timer = clock.setTimer(() => {
                reject(new SessionError(`Boot bundle build did not finish within ${BOOT_BUNDLE_BUILD_TIMEOUT_MS} ms`));
            }, BOOT_BUNDLE_BUILD_TIMEOUT_MS);
        });
        try {
            // The async wrapper turns a synchronous throw from `build` into a rejection.
            return await Promise.race([(async () => build(request))(), timedOut]);
        } catch (error) {
            logger.warn({ error, kind: request.kind, cause: request.cause }, 'Boot bundle build failed or timed out; opening with the recovery-only fallback');
            return renderBootBundleFallback?.(request) ?? '';
        } finally {
            clock.clearTimer(timer);
        }
    }

    /** Rejects every item no turn is running for: the turn a crash interrupted, then those in `pendingQueue`, in queue order, then those waiting out a retry backoff, whose timers it cancels so none fires with no session left to run on. */
    function rejectAllHeld(error: Error): void {
        const interrupted = interruptedItem === undefined ? [] : [interruptedItem];
        const queued = pendingQueue.splice(0);
        const retries = pendingRetries;
        pendingRetries = [];
        for(const { timer } of retries) {
            clock.clearTimer(timer);
        }
        for(const item of [...interrupted, ...queued, ...retries.map(retry => retry.item)]) {
            clearAbortListener(item);
            item.deferred.reject(error);
        }
    }

    /**
     * Takes the live session out of use and ends its child process — also after a crash, because a
     * stream can end while its process still runs. The references go first, so the handle's own
     * `onClosed` is not read as a crash, and its late frames and usage answers are dropped: a real
     * SDK stream can still hold frames buffered behind the close.
     * @returns what the session's queue had not delivered yet
     */
    function retireCurrentSession(): SDKUserMessage[] {
        // Set: every caller has a live session.
        const undelivered = currentQueue!.takePending();
        const handle = currentHandleRef!;
        currentHandleRef = undefined;
        currentQueue = undefined;
        handle.close();
        return undelivered;
    }

    /**
     * Ends the live session and opens its replacement — resuming the old id, falling back
     * to a fresh session when the resume fails, and giving up (rejecting the in-flight, queued and
     * retrying work, and reporting the loss, #282) when both fail. Shared by the crash path
     * ({@link handleMidLifeClosed}) and the
     * controlled path ({@link startRequestedReopen}); the caller has already set `reopening` and
     * cleared any running turn. Never rejects.
     *
     * Carries over whatever the dying queue never delivered: messages still sitting in the old
     * {@link InputQueue} were by construction never read by the SDK (the iterator only hands one
     * out by shifting it off), and accumulate-only appends made during the reopen are buffered —
     * both are pushed onto the replacement's queue after its boot handshake, so a notification is
     * neither lost nor delivered twice.
     *
     * @param handshake What the `[BOOT]` text pushed onto the replacement's queue before any frame
     *   is awaited says — mandatory, because the SDK emits nothing at all (not even `system/init`)
     *   until it has read a first user message. Rendered per attempt by {@link reopenHandshakeText},
     *   so the fresh fallback does not claim the conversation was resumed; `backgroundTasks` is the
     *   caller's {@link runningBackgroundTaskDescriptions} snapshot, taken before any close or open,
     *   and `cutOffTurn` the adopted turn a crash already settled as failed (#99), if any.
     *   Only the fresh fallback builds a boot bundle (#98), after the resume has failed, and
     *   appends it to its handshake; if shutdown began during that build, nothing is spawned.
     * @param inFlightItem The host-pushed turn a crash interrupted, re-queued ahead of
     *   everything else on success, unless its caller withdrew it meanwhile, and rejected by
     *   {@link rejectAllHeld} if the reopen is abandoned or shutdown overtakes it; `undefined` for an
     *   adopted or spontaneous turn (the SDK started those itself, so they are never re-sent —
     *   #99), for a turn its caller had already aborted, when nothing was running, and on the
     *   controlled path, which only ever runs while idle.
     * @param cause Which of the two paths this is, journaled on the replacement's `session_opened`.
     */
    async function replaceSession(handshake: ReopenHandshake, inFlightItem: QueuedItem | undefined, cause: 'crash_reopen' | 'requested_reopen'): Promise<void> {
        const carryOver = retireCurrentSession();
        // First, because a listener to the end of the compaction can start a shutdown.
        interruptedItem = inFlightItem;
        // A compaction ended with its process, whoever reported its start.
        guard.onSessionReplaced();
        try {
            await openResumeElseFresh({
                cause,
                resumeId:     currentSessionId,
                // Only the fresh fallback needs a bundle: a resumed transcript has its context. The
                // reopen handshake already names what the reopen cut off, so no recovery.
                handshakeFor: async resuming => (resuming
                    ? reopenHandshakeText(handshake, true)
                    : reopenHandshakeText(handshake, false, await buildBoundedBundle({ kind: 'fresh', cause, lostTasks: [], undelivered: [] }))),
                onOpened: (queue, sameTranscript) => {
                    restoreQuietAppends(queue, carryOver, cause === 'requested_reopen' && sameTranscript);
                    interruptedItem = undefined;
                    if(inFlightItem !== undefined && !inFlightItem.withdrawnWhileWaiting) {
                        pendingQueue.unshift(inFlightItem);
                    }
                },
            });
        } catch (reopenError) {
            if(shuttingDown) {
                // shutdown() has already rejected the work that waited for this reopen.
                return;
            }
            reopening = false;
            bootPhase = 'failed';
            const failure = toError(reopenError, 'Conductor failed to reopen the session');
            logger.error({ error: failure }, 'Conductor could not reopen the session after it closed unexpectedly; giving up');
            rejectAllHeld(failure);
            logger.warn({ dropped: carryOver.length + bufferedAppends.length }, 'Giving up on a reopen; dropping input the dead session never delivered');
            bufferedAppends = [];
            // Last, because it can start a shutdown.
            onSessionLost?.();
        }
    }

    /**
     * The item a crash reopen re-queues from the turn it interrupted: only a turn the host pushed
     * itself (`beginTurn` set its {@link ActiveTurn.wireUuid}), whose input the replacement
     * session must be sent again. `undefined` when nothing was running, for a bare spontaneous
     * turn, for a turn {@link settleCrashedAbortedTurn} settles instead, and for an adopted
     * wake/peer turn (#99) — `mode`/`kind` cannot tell these apart, since an adopted wake's
     * envelope is a `mode: 'query'`, `kind: 'task'` one like a submitted task's.
     */
    function itemToResend(turn: ActiveTurn | null): QueuedItem | undefined {
        return turn?.wireUuid === undefined || turn.callerAborted ? undefined : turn.item;
    }

    /**
     * Settles a turn whose caller had already aborted it when the session crashed, as the
     * `interrupted` result the crash pre-empted: its caller no longer wants the reply, so
     * re-sending the prompt would only repeat its side effects. A no-op for any other turn.
     */
    function settleCrashedAbortedTurn(turn: ActiveTurn | null): void {
        if(turn?.item === undefined || !turn.callerAborted) {
            return;
        }
        // The abort itself asked for an interrupt, and a submitted turn only ever runs on a live
        // session (`reopening` holds it otherwise), so some source is always recorded.
        const cancellationSource = turn.interruptSource!;
        logger.info({ envelopeId: turn.item.envelope.id, kind: turn.kind, cancellationSource }, 'A session crash cut off a turn its caller had already aborted; settling it as interrupted instead of re-sending it');
        settleWithoutResult(turn, turn.item, cancellationSource);
    }

    /** The announced turn that a crash cut off while it ran ahead of the host's message (#304), consumed and journaled as begun. The message is still sent again. */
    function takeTurnAhead(): EnvelopeTurn | undefined {
        const entry = turnAhead();
        if(entry === undefined) {
            return undefined;
        }
        const ahead = announcedTurn(entry);
        journalSubmitted(ahead);
        return ahead;
    }

    /**
     * Settles an adopted (SDK-started) turn a crash cut off (#99): the model already read its
     * input, so re-sending it would hand the model the same text a second time. It fails instead
     * (journaled `turn_failed`; an adopted wake's delivery sees a reply-less failure and sends
     * nothing), and the returned description goes into the reopen handshake. A no-op returning
     * `undefined` when nothing was running, for a bare spontaneous turn (no item to settle), and
     * for a host-pushed turn, which {@link itemToResend} re-queues instead.
     */
    function settleCutOffAdoptedTurn(turn: ActiveTurn | null): CutOffAdoptedTurn | undefined {
        if(turn?.item === undefined || turn.wireUuid !== undefined) {
            return undefined;
        }
        const { item } = turn;
        logger.warn({ envelopeId: item.envelope.id, kind: turn.kind }, 'A session crash cut off an SDK-started turn; settling it as failed and naming it in the reopen handshake instead of re-sending it');
        failTurn(turn, item, new SessionError(ADOPTED_TURN_CUT_OFF_ERROR), ledgerStore.get().context.percentage);
        return { description: describeAdoptedTurn(item.envelope), text: item.envelope.text };
    }

    function handleMidLifeClosed(error: unknown): void {
        if(shuttingDown) {
            return;
        }
        logger.error({ error }, 'Session ended unexpectedly; reopening');
        replaceLostSession('the previous session process ended unexpectedly (it crashed or was killed)');
    }

    /**
     * The current turn's session has sent nothing for it for {@link TURN_SILENCE_LIMIT_MS} (#273):
     * ends the turn as failed and replaces the session as a crash would. The prompt is not sent
     * again, because nobody knows how much of its work was done. Shutdown has limits of its own.
     */
    function handleSilentTurn(): void {
        if(shuttingDown) {
            return;
        }
        logger.error({ turnId: turnIdFor(currentTurn) }, 'The session sent nothing for the running turn for too long; ending the turn and reopening');
        replaceLostSession('the previous session process stopped answering and the host closed it', SILENT_TURN_ERROR);
    }

    /**
     * Settles what the lost session was running and opens its replacement.
     * @param why See {@link ReopenHandshake}
     * @param failure What the turn that the host pushed fails with, instead of being sent again. A
     *   `/compact` always fails: the guard asks for one again when it is still needed.
     */
    function replaceLostSession(why: string, failure?: string): void {
        reopening = true;
        const interrupted = endTurn();
        const error = failure ?? (interrupted?.kind === 'compact' ? LOST_COMPACT_ERROR : undefined);
        // Before any open: commitOpen clears the ledger's task list. An
        // adopted turn is settled here, before any reopen attempt, so neither an abandoned reopen
        // nor a shutdown can leave it pending (#99).
        const handshake: ReopenHandshake = {
            why,
            backgroundTasks: runningBackgroundTaskDescriptions(),
            cutOffTurn:      settleCutOffAdoptedTurn(takeTurnAhead() ?? interrupted),
        };
        settleCrashedAbortedTurn(interrupted);
        let item = itemToResend(interrupted);
        if(item !== undefined && error !== undefined) {
            // Set: the item is that of the interrupted turn.
            failTurn(interrupted!, item, new SessionError(error), ledgerStore.get().context.percentage);
            item = undefined;
        }
        reopenInFlight = replaceSession(handshake, item, 'crash_reopen');
    }

    /** Runs a requested reopen. `reopening` is set first so nothing is pushed into the dying session's queue. */
    function startRequestedReopen(reason: string): void {
        reopening = true;
        logger.info({ reason }, 'Reopening the session on request');
        reopenInFlight = replaceSession(
            { why: `the host deliberately closed the previous session process to apply ${reason}`, backgroundTasks: runningBackgroundTaskDescriptions() },
            undefined,
            'requested_reopen'
        );
    }

    /** (Re)arms the single {@link reopenRecheckTimer} to run {@link maybeStartRequestedReopen} after `delayMs`, replacing any timer already armed. */
    function armReopenRecheck(delayMs: number): void {
        clearReopenRecheck();
        reopenRecheckTimer = clock.setTimer(maybeStartRequestedReopen, delayMs);
    }

    function clearReopenRecheck(): void {
        // Stryker disable next-line ConditionalExpression: clearing with no timer armed is a no-op on every Clock (clearTimeout(undefined) and the fake's unknown-id lookup both do nothing), so an always-true guard is indistinguishable
        if(reopenRecheckTimer !== undefined) {
            clock.clearTimer(reopenRecheckTimer);
        }
    }

    /** Announced turns not yet past {@link PENDING_WAKE_TTL_MS}, oldest first: the SDK has most likely started each. */
    function freshPendingAdoptions(): PendingAdoption[] {
        return pendingAdoptions.filter(entry => isWaiting(entry) && !isExpired(entry));
    }

    /** When the {@link REOPEN_WAKE_SETTLE_MS} window opened by {@link wakeSettleFrom} ends; `-Infinity` (so never running) before any sign in this session. The window is running while `now < ` this. */
    function wakeSettleEnd(): number {
        return (wakeSettleFrom ?? Number.NEGATIVE_INFINITY) + REOPEN_WAKE_SETTLE_MS;
    }

    /**
     * When a requested reopen should next be re-evaluated, or `undefined` if nothing holds it any
     * more (#97). Until `config.reopenTaskWaitMs` after the first request, it is held while any of:
     * - a background task is still running (released by the task leaving, which re-arms the recheck at once);
     * - a pending wake or peer adoption is still fresh: the SDK has started that turn but its first
     *   assistant frame has not arrived, and closing now would kill it (released when it goes stale,
     *   at `setAt + PENDING_WAKE_TTL_MS + 1`, the first instant {@link isExpired} is true);
     * - the {@link REOPEN_WAKE_SETTLE_MS} window is running (released when it ends);
     * - {@link sdkAtWork}: a turn may have begun whose announcement is not known (released by the
     *   assistant message that opens the turn, or by the next result).
     *
     * Returns the EARLIEST of the active holds' boundaries, clamped to the deadline, so the one
     * recheck timer never fires later than the deadline; each recheck recomputes from scratch. A
     * hold that is not active contributes the deadline itself, which the clamp absorbs.
     */
    function reopenHoldUntil(pending: NonNullable<typeof pendingReopen>): number | undefined {
        const at = clock.now();
        const deadline = pending.firstRequestedAt + config.reopenTaskWaitMs;
        if(at >= deadline) {
            return undefined;
        }
        const tasksRunning = runningBackgroundTaskDescriptions().length > 0;
        const [oldestAdoption] = freshPendingAdoptions();
        const settleEnd = wakeSettleEnd();
        const settling = at < settleEnd;
        if(!tasksRunning && oldestAdoption === undefined && !settling && !sdkAtWork) {
            return undefined;
        }
        return Math.min(
            deadline,
            oldestAdoption === undefined ? deadline : oldestAdoption.setAt + PENDING_WAKE_TTL_MS + 1,
            settling ? settleEnd : deadline
        );
    }

    /** One line per adoption for {@link warnIfReopenCutsWorkShort}'s log. */
    function describeAdoption(entry: PendingAdoption): Record<string, string | number> {
        if(entry.kind === 'wake') {
            return { kind: 'wake', ...entry.wake, setAt: entry.setAt };
        }
        return { kind: 'peer', envelopeId: entry.envelope.id, setAt: entry.setAt };
    }

    /**
     * Logs what a requested reopen starting now cuts short. Anything listed here only survives to
     * this point because `config.reopenTaskWaitMs` ran out ({@link reopenHoldUntil} holds for all of
     * it before then). Running background tasks are also named in the reopen handshake; a result
     * still on its way (a fresh pending adoption, or a task that finished within
     * {@link REOPEN_WAKE_SETTLE_MS}) is not, since the task itself is no longer running, so the log
     * is the only record of it.
     */
    function warnIfReopenCutsWorkShort(pending: NonNullable<typeof pendingReopen>): void {
        const at = clock.now();
        const waitedMs = at - pending.firstRequestedAt;
        const tasks = runningBackgroundTaskDescriptions();
        if(tasks.length > 0) {
            logger.warn({ reason: pending.reason, tasks, waitedMs }, 'Reopening the session with background tasks still running: the wait for them (reopenTaskWaitMs) ran out, so the reopen handshake lists them as cut off');
        }
        const adoptions = freshPendingAdoptions();
        const settling = at < wakeSettleEnd() || sdkAtWork;
        if(adoptions.length > 0 || settling) {
            logger.warn(
                { reason: pending.reason, waitedMs, pendingAdoptions: adoptions.map(entry => describeAdoption(entry)), settling },
                'Reopening the session although a result may not have reached the model yet: the wait (reopenTaskWaitMs) ran out while a background task\'s wake or a peer message was still pending adoption, or within REOPEN_WAKE_SETTLE_MS of a task finishing; the reopen handshake does not mention it'
            );
        }
    }

    /**
     * Starts a pending controlled reopen if the session is idle and still needs one. Called from
     * {@link requestReopen}, from {@link processQueue} — which is where every completed open
     * and every turn end land — and from the recheck timer.
     *
     * An idle session can still hold the reopen for its background work (#97; see
     * {@link reopenHoldUntil}): the recheck timer is then armed for the next boundary, and no new
     * turn starts meanwhile ({@link processQueue} keeps its gate), so this is a bounded
     * best-effort drain, not a guarantee that every result was delivered. Every call that gets past
     * the idle check clears the timer first, so none is left armed once the request is started,
     * dropped or re-held.
     */
    function maybeStartRequestedReopen(): void {
        const pending = pendingReopen;
        if(pending === undefined || currentTurn !== null || shuttingDown || reopening) {
            return;
        }
        clearReopenRecheck();
        if(openGeneration > pending.atGeneration) {
            // A query has already been created from options built after the request — the initial
            // open, or a crash reopen that overtook it — so it already carries what was asked for.
            pendingReopen = undefined;
            logger.debug({ reason: pending.reason }, 'Dropping a requested reopen an intervening open already satisfied');
            return;
        }
        if(currentHandleRef === undefined) {
            // Not open yet; commitOpen calls back here.
            return;
        }
        const holdUntil = reopenHoldUntil(pending);
        if(holdUntil !== undefined) {
            // The end can have passed since it was worked out, when the process was paused.
            armReopenRecheck(Math.max(0, holdUntil - clock.now()));
            if(!pending.deferralLogged) {
                pending.deferralLogged = true;
                logger.info(
                    { reason: pending.reason, tasks: runningBackgroundTaskDescriptions(), waitAtMostMs: pending.firstRequestedAt + config.reopenTaskWaitMs - clock.now() },
                    'Deferring a requested reopen until the old session\'s background work has finished and its result has had a chance to reach the model (bounded by reopenTaskWaitMs)'
                );
            }
            return;
        }
        warnIfReopenCutsWorkShort(pending);
        pendingReopen = undefined;
        startRequestedReopen(pending.reason);
    }

    function requestReopen(reason: string): void {
        if(shuttingDown) {
            return;
        }
        // Overwrites any earlier pending request rather than branching on one: a later request is
        // strictly newer, and its own generation is what decides redundancy. The wait bound keeps
        // running from the first request still pending (#97).
        pendingReopen = {
            reason, atGeneration: openGeneration, firstRequestedAt: pendingReopen?.firstRequestedAt ?? clock.now(), deferralLogged: false,
        };
        journal.append({ type: 'session_reopen_requested', at: now(), role, reason });
        maybeStartRequestedReopen();
    }

    /**
     * The start (#98): each attempt builds its own bundle just before its query — `restart_resume`
     * for the stored session, `fresh` for a fresh open or the fallback after that resume failed, so
     * a brand-new transcript is never handed a resume-only bundle.
     */
    async function open(): Promise<{ sessionId: string, resumed: boolean, lostTasks: string[] }> {
        bootPhase = 'opening';
        try {
            const recovery = runBootRecovery();
            const opened = await openResumeElseFresh({
                cause:        'boot',
                resumeId:     resumeStore.load(role),
                handshakeFor: async resuming => openHandshakeText(resuming, await buildBoundedBundle({ kind: resuming ? 'restart_resume' : 'fresh', cause: 'boot', ...recovery })),
            });
            return { ...opened, lostTasks: recovery.lostTasks };
        } catch (error) {
            bootPhase = 'failed';
            throw error;
        }
    }

    /** The `status: 'withdrawn'` {@link TurnResult} for an envelope whose `signal` aborted while it was held, or whose `canStart` returned `false`: no further attempt is sent, and only the caller can have withdrawn it. */
    function withdrawnResult(item: QueuedItem): TurnResult {
        return {
            status:              'withdrawn',
            envelopeId:          item.envelope.id,
            response:            null,
            sessionId:           currentSessionId,
            contextUsagePercent: ledgerStore.get().context.percentage,
            partialWork:         item.partialWork,
            cancellationSource:  'caller_signal',
        };
    }

    /**
     * Handles `item`'s `signal` firing `abort` (see {@link SubmitOptions.signal}): when `item` is
     * the turn currently running, interrupts it with source `'caller_signal'` (scoped to
     * `requestingChannelId` like any other interrupt), so {@link settleTurn} reports
     * `status: 'interrupted'` once it ends — unless another source interrupted it first, which
     * then stays the reported source; otherwise `item` is still only queued (whether idle, behind
     * this envelope's own channel's prior turn, or behind an unrelated channel's turn — the abort
     * contract withdraws rather than interrupting in every one of those cases) — removed from
     * `pendingQueue` and resolved `status: 'withdrawn'`, with no further attempt sent.
     * A no-op if `item` has already settled by some other path (its listener is removed the
     * moment it does, so this only runs for an item still genuinely in flight).
     */
    function handleSubmitAbort(item: QueuedItem): void {
        clearAbortListener(item);
        if(currentTurn?.item === item) {
            currentTurn.callerAborted = true;
            void interruptCurrentTurnInternal('caller_signal', 'submit() signal aborted');
            return;
        }
        // Stryker disable next-line llm: a QueuedItem is enqueued at most once at a time (shifted out before beginTurn, re-queued only after), so indexOf === lastIndexOf over a queue of distinct references
        const index = pendingQueue.indexOf(item);
        // Stryker disable next-line llm: indexOf returns -1 or a non-negative integer, where `!== -1` and `> -1` agree
        if(index !== -1) {
            pendingQueue.splice(index, 1);
            item.deferred.resolve(withdrawnResult(item));
            return;
        }
        // Neither the running turn nor queued: either already settled by some other path (a
        // harmless no-op — resolving an already-settled deferred a second time is a no-op),
        // waiting out a scheduleRetry backoff timer between attempts, or held by a crash reopen.
        // Mark it so routeIncoming (the timer's eventual callback) or the reopen drops it instead
        // of resubmitting a stale envelope whose caller has already been told it was withdrawn.
        item.withdrawnWhileWaiting = true;
        item.deferred.resolve(withdrawnResult(item));
    }

    function submit(envelope: QueryEnvelope, options: SubmitOptions): Promise<TurnResult> {
        if(shuttingDown) {
            return Promise.reject(new SessionError('Conductor is shutting down'));
        }
        if(!lifecycleAcceptsWork(currentLifecycle())) {
            return Promise.reject(new SessionError('Conductor is not open'));
        }
        return new Promise<TurnResult>((resolve, reject) => {
            const item: QueuedItem = {
                // Stryker disable next-line llm: priority is a required SubmitPriority and is only ever compared with 'urgent', which 0 (like undefined) never matches
                envelope, priority: options.priority, requestingChannelId: options.requestingChannelId, deferred: { resolve, reject }, canStart: options.canStart,
            };
            const { signal } = options;
            if(signal !== undefined) {
                // Stryker disable next-line llm: guarded by `signal !== undefined` two lines above, so the optional chain and `?? false` can never engage
                if(signal.aborted) {
                    resolve(withdrawnResult(item));
                    return;
                }
                const onAbort = (): void => {
                    handleSubmitAbort(item);
                };
                signal.addEventListener('abort', onAbort, { once: true });
                item.abortCleanup = () => {
                    signal.removeEventListener('abort', onAbort);
                };
            }
            routeIncoming(item);
        });
    }

    function refuseLateDelivery(envelopeId: string): DeliverResult {
        logger.warn({ envelopeId }, 'Conductor.deliver: shutdown closed delivery; no marker recorded');
        return { outcome: 'skipped' };
    }

    async function deliver(envelopeId: string, send: () => Promise<SendOutcome>): Promise<DeliverResult> {
        if(deliveriesClosed) {
            return refuseLateDelivery(envelopeId);
        }
        const pending = commitDelivery(envelopeId, send);
        deliveries.add(pending);
        try {
            return await pending;
        } finally {
            deliveries.delete(pending);
        }
    }

    async function commitDelivery(envelopeId: string, send: () => Promise<SendOutcome>): Promise<DeliverResult> {
        if(deliveryGuard === undefined) {
            throw new InvariantViolationError('conductor.deliver', 'called before open() completed its boot recovery, which initialises the delivery guard');
        }
        if(deliveryGuard.alreadyDelivered(envelopeId)) {
            logger.info({ envelopeId }, 'Conductor.deliver: envelope already delivered; skipping send');
            return { outcome: 'already-committed' };
        }
        const outcome = await send();
        // A send still pending when the deadline won must never append after shutdown.
        if(deliveriesClosed) {
            return refuseLateDelivery(envelopeId);
        }
        if(outcome.kind === 'skipped') {
            logger.info({ envelopeId, reason: outcome.reason }, 'Conductor.deliver: response skipped; not committing delivery');
            return { outcome: 'skipped' };
        }
        journal.append({
            type:        'response_delivered', at:          now(), envelopeId, channelId:   outcome.channelId,
            messageIds:  outcome.disposition === 'sent' ? outcome.messageIds : [], disposition: outcome.disposition,
        });
        deliveryGuard.markDelivered(envelopeId);
        return { outcome: 'committed', disposition: outcome.disposition };
    }

    async function interruptCurrent(options: InterruptCurrentOptions = {}): Promise<void> {
        if(currentTurn === null) {
            return;
        }
        if(options.requestingChannelId !== undefined && currentTurn.channelId !== undefined && currentTurn.channelId !== options.requestingChannelId) {
            logger.warn({ requestingChannelId: options.requestingChannelId, turnChannelId: currentTurn.channelId }, 'interruptCurrent ignored: requesting channel does not own the running turn');
            return;
        }
        await interruptCurrentTurnInternal('interrupt_current', options.reason);
    }

    function subscribeTurn(handler: (turnId: string, frame: SDKMessage) => void): () => void {
        turnSubscribers.add(handler);
        return () => {
            turnSubscribers.delete(handler);
        };
    }

    /**
     * The {@link ConductorLifecycle} this conductor is in — a documented PROJECTION of its state,
     * not a state machine that forbids overlaps. Precedence, first match wins:
     *
     * 1. `'closed'` — {@link shutdown} has made its final close.
     * 2. `'closing'` — {@link shutdown} has begun. It can overtake a reopen still in flight, so
     *    it outranks `'reopening'`.
     * 3. `'reopening'` — a replacement for a session that went away is being opened.
     * 4. `'open'` — a session is live, so work can be owned. {@link submit} reads the same answer,
     *    so a caller that sees `'open'` (the notification bridge) never burns a dedupe key on a
     *    submit that rejects.
     * 5. {@link bootPhase} — `'new'`, `'opening'`, or `'failed'` (the last open rejected with no
     *    live handle, or a reopen gave up). `'failed'` is recoverable: calling {@link open}
     *    again moves it back through `'opening'`.
     */
    function currentLifecycle(): ConductorLifecycle {
        if(closed) {
            return 'closed';
        }
        if(shuttingDown) {
            return 'closing';
        }
        if(reopening) {
            return 'reopening';
        }
        if(currentHandleRef !== undefined) {
            return 'open';
        }
        return bootPhase;
    }

    function status(): ConductorStatus {
        const lifecycle = currentLifecycle();
        const ahead = turnAhead()?.ahead;
        return {
            role,
            sessionId:   currentSessionId,
            lifecycle,
            queueLength: pendingQueue.length,
            turn:        currentTurn === null ? null : turnStatusOf(currentTurn),
            // Once the SDK works on the message, it has put it into the turn that ran ahead.
            turnAhead:   ahead === undefined || currentTurn?.started ? null : turnStatusOf(ahead),
        };
    }

    /** Resolves after `ms` on `clock`, or as soon as `promise` settles — whichever comes first. */
    function raceAgainstTimeout(promise: Promise<void>, ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = clock.setTimer(resolve, ms);
            void promise.then(() => {
                clock.clearTimer(timer);
                resolve();
                return undefined;
            });
        });
    }

    async function shutdown(options: ShutdownOptions): Promise<void> {
        if(shuttingDown) {
            return;
        }
        shuttingDown = true;
        // A requested reopen still waiting for background work (#97) never starts now; drop its
        // recheck so no timer outlives the conductor. Nothing re-arms it once shuttingDown is set.
        clearReopenRecheck();
        // Nothing still waiting in pendingQueue, for a retry or for a reopen will ever run —
        // processQueue() now early-returns on shuttingDown forever — so settle those submit()
        // promises now rather than leaving them pending for the life of the process.
        rejectAllHeld(new SessionError('Conductor is shutting down'));
        // Nothing can use a session that is still opening either. Its child ends here, because it
        // may never answer, and the host can exit as soon as this shutdown resolves.
        cancelAttempt?.();

        let deadlineTimer!: TimerHandle;
        const deadline = new Promise<void>((resolve) => {
            // Promise executors run synchronously, so this is assigned before the race below.
            deadlineTimer = clock.setTimer(() => {
                deliveriesClosed = true;
                resolve();
            }, options.deadlineMs);
        });

        const graceful = (async (): Promise<void> => {
            // The latest reopen may still be building a boot bundle, which reads the host's
            // storage; it opens nothing any more. Settled when no reopen ever ran, or when the
            // last one is already done.
            await reopenInFlight;
            if(currentTurn !== null) {
                await raceAgainstTimeout(waitForTurnEnd(), options.turnWaitMs);
                // Does nothing when the turn has ended.
                await interruptCurrentTurnInternal('shutdown', 'shutdown turn-wait elapsed');
            }
            // A turn that completes in the grace period still owns its reply, but its submitter
            // only starts the delivery some promise steps after the turn ended, or after an earlier
            // delivery of its channel (#281). One turn of the event loop runs all those steps, so
            // give it one after each batch, and close admission in the same synchronous step as the
            // empty check.
            while(!deliveriesClosed) {
                // eslint-disable-next-line no-await-in-loop -- the next snapshot must follow settlement of this batch
                await Promise.allSettled(deliveries);
                // eslint-disable-next-line no-await-in-loop -- the check below must follow this turn of the event loop
                await new Promise<void>((resolve) => {
                    setImmediate(resolve);
                });
                deliveriesClosed ||= deliveries.size === 0;
            }
        })();

        // Only the winner owns the terminal entries. A late interrupt, reopen or delivery can
        // finish the wait above but cannot re-enter this path.
        await Promise.race([graceful, deadline]);
        if(currentSessionId !== undefined) {
            journal.append({ type: 'session_ended', at: now(), sessionId: currentSessionId });
        }
        journal.append({ type: 'shutdown', at: now() });
        clock.clearTimer(deadlineTimer);
        // Before settling, so nothing the closed session still sends can open or settle a turn, or
        // write to the ledger or the journal, after this point.
        if(currentHandleRef !== undefined) {
            retireCurrentSession();
        }
        closed = true;
        guard.cancel();
        settleTurnCutOffByShutdown();
    }

    return {
        open, submit, appendWithoutTurn, requestReopen, adoptWakeTurn, adoptPeerTurn, deliver, interruptCurrent, subscribeTurn, status, shutdown, compactionStarted: compactionReported, compactionCompleted,
    };
}

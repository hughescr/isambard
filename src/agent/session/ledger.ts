/**
 * The long-lived session ledger: a pure, structurally-shared, clock-free reducer over raw SDK
 * frames and conductor-stamped events (design doc section 7). Every {@link LedgerEvent} carries
 * `at: Date`, stamped by the caller (the conductor, driven by a {@link Clock} from ./clock.ts);
 * this module never calls `Date.now()`/`new Date()` itself. {@link reduceLedger} returns the
 * exact same `Ledger` reference when an event changes nothing, and otherwise a new object that
 * shares every untouched sub-object with the input, so a subscriber (or React-style consumer)
 * can diff with `===`. The one exception to "pure" is a single `logger.debug` line in
 * {@link applyTaskProgress}, emitted once per task id for the first `workflow_progress` frame it
 * sees; it observes, never decides.
 *
 * @module agent/session/ledger
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { logger, type Logger } from '@hughescr/logger';
import type { ChannelId } from '../types';
import { type ActivityPhase, phaseFromFrame } from './activity-phase';
import type { ContextUsageSummary, EnvelopeKind, EnvelopeMeta, SessionRole, TaskFinishedOutcome } from './types';

/**
 * How many finished tasks a {@link Ledger} keeps. The task board renders finished rows from them,
 * so a handful of boards' worth is plenty and the list must not grow without bound across a boot.
 */
const FINISHED_TASKS_CAP = 20;

/** One in-flight turn: opened by `turn_submitted`, or spontaneously by an unsolicited assistant frame. */
export interface LedgerTurn {
    /** Stable id for this turn: the submitting envelope's `id`, or a synthesized id for a spontaneously-opened notification turn. Matched against a {@link LedgerEvent} `turn_synopsis`'s `turnId` so a stale synopsis (from a turn that has since ended) is dropped rather than misapplied to whatever turn is open now. */
    id:          string
    kind:        EnvelopeKind
    startedAt:   Date
    envelopeId?: string
    channelId?:  ChannelId
    phase:       ActivityPhase | null
    /** The submitting envelope's {@link import('./types').Envelope.synopsisSeed} — header-free, capped content the turn synopsis producer (`turn-synopsis.ts`) seeds its first Haiku generation from. Absent for a spontaneously-opened notification turn (no envelope exists) and for a seedless envelope. */
    seed?:       string
    /**
     * The turn synopsis: a one-line Haiku description of what this turn is doing, set by a
     * matching `turn_synopsis` event (`turn-synopsis.ts`'s producer). It is a turn-level fact, so
     * phase flips and compaction never touch it; a new turn starts without one. Read by Discord
     * presence (the custom status) and by the OTHER session's ambient line ("working on …").
     */
    synopsis?:   string
}

/** The turn that a new task belongs to. */
export type TaskOwner = Pick<LedgerTurn, 'id' | 'channelId'>;

/** The latest `task_progress` payload for a task, plus the final `usage` a `task_notification` carries. */
export interface LedgerTaskProgress {
    summary?:      string
    lastToolName?: string
    totalTokens?:  number
    toolUses?:     number
    durationMs?:   number
    at:            Date
}

/** One declared phase of a running workflow, from a `workflow_phase` entry of `workflow_progress`. */
export interface LedgerWorkflowPhase {
    index: number
    title: string
}

/** One agent of a running workflow, from a `workflow_agent` entry of `workflow_progress`. */
export interface LedgerWorkflowAgent {
    index:      number
    label:      string
    phaseIndex: number
    state:      'running' | 'done' | 'error'
    tokens:     number
    toolCalls:  number
}

/** A workflow task's shape, derived from the `workflow_progress` array of each `task_progress`. */
export interface LedgerTaskWorkflow {
    phases: LedgerWorkflowPhase[]
    agents: LedgerWorkflowAgent[]
}

/**
 * One tracked task — foreground or background — from `task_started`, advanced by `task_progress`,
 * and finished by a `task_notification`, a `tool_result` for its `toolUseId` (foreground only), or
 * disappearing from `background_tasks_changed`.
 */
export interface LedgerTask {
    id:          string
    /**
     * The SDK's `run_id` of the run this record tracks, from the first frame that named one (the
     * SDK reuses a task id across runs, and a late frame of an older run can still arrive). Absent
     * until some frame carries one — from CLIs that predate it, or for a task this process did not
     * register — and then adopted from the first frame that does. See {@link runRelation}.
     */
    runId?:      string
    /** The `tool_use_id` of the Task tool call that launched this task; the join key for a foreground task's finishing `tool_result`. */
    toolUseId?:  string
    kind:        'subagent' | 'workflow' | 'shell' | 'monitor' | 'other'
    description: string
    /** `subagent_type` for sub-agents, `workflow_name` for workflows. */
    label?:      string
    /** True when the SDK registered the task in the background (`is_backgrounded`); a foreground task blocks its spawning tool call. */
    background:  boolean
    /** Channel of the turn that was open when the task started; undefined for perch or turn-less launches. */
    channelId?:  ChannelId
    /** Id of the turn that was open at `task_started` — groups tasks into one board. */
    turnId?:     string
    startedAt:   Date
    /** Latest `task_progress` payload, when any has arrived. */
    progress?:   LedgerTaskProgress
    /** Workflows only: derived from `workflow_progress` on each `task_progress`. */
    workflow?:   LedgerTaskWorkflow
    status:      'running' | 'completed' | 'failed' | 'stopped'
    finishedAt?: Date
}

/**
 * One rate-limit window as the ledger holds it. `utilization` is normalised to a 0-100 PERCENT:
 * the SDK reports a 0-1 fraction (seen in a probe of 2026-09-09 — the CLI reads the
 * `anthropic-ratelimit-unified-*-utilization` headers through `n => Math.min(1, n)`), and the
 * ledger is the place that conversion happens exactly once.
 */
export interface QuotaWindow {
    /** Percent of the window consumed, 0-100. */
    utilization: number
    resetsAt?:   Date
}

/**
 * The unified rate-limit windows one `rate_limit_event` can carry. Every member is optional: a
 * frame may name only one, and {@link reduceLedger} merges per window rather than replacing the
 * whole set, so a partial update never erases a window an earlier frame established.
 */
interface QuotaWindows {
    fiveHour?: QuotaWindow
    sevenDay?: QuotaWindow
}

/**
 * One window as the ledger holds it, plus when it was observed. `observedAt` is the `at` the
 * caller attached to the `rate_limit_event` frame at which this window's value last changed. A
 * repeat reading that says exactly the same thing (same `utilization`, same `resetsAt`) leaves
 * `observedAt` untouched, so it promises "last actually moved", not "last reported" — see
 * {@link foldWindow}. Each window carries its OWN `observedAt` rather than one stamp for the whole
 * {@link LedgerQuota}, because a frame naming only the window that tripped it genuinely ages the
 * two windows independently — one shared stamp would make a retained, untouched window silently
 * inherit a newer sibling's freshness.
 */
export type QuotaWindowObservation = QuotaWindow & { observedAt: Date };

/** {@link Ledger.quota}: the last known windows, each dated independently. */
export interface LedgerQuota {
    fiveHour?: QuotaWindowObservation
    sevenDay?: QuotaWindowObservation
}

/** The full session ledger state, folded from a stream of {@link LedgerEvent}s by {@link reduceLedger}. */
export interface Ledger {
    role:             SessionRole
    sessionId?:       string
    turn:             LedgerTurn | null
    /** Every task still running, foreground and background alike. */
    tasks:            LedgerTask[]
    /** The {@link FINISHED_TASKS_CAP} most recently finished tasks, newest last. */
    finishedTasks:    LedgerTask[]
    compaction:       'none' | 'compacting'
    context:          { percentage: number }
    cost:             { cumulativeUsd: number }
    /** Subscription rate-limit utilization; absent until the first `rate_limit_event`. */
    quota?:           LedgerQuota
    /**
     * When the last open turn closed (the `result` frame's own `at`), or absent while this
     * session has never finished a turn on this process. Read by the ambient other-session line
     * (./ambient-lines.ts) to render `idle since HH:mm`; a bare `result` that closes no turn
     * never touches it.
     */
    lastTurnEndedAt?: Date
}

/** Every fact the conductor can fold into a {@link Ledger}. Every member carries `at: Date`. */
export type LedgerEvent
    /*
     * `owner` is the running turn, when that is not {@link Ledger.turn}: `null` when nothing is
     * known of it. A task that starts then never takes the turn or the channel of `Ledger.turn`.
     */
    = | { type: 'sdk_frame', frame: SDKMessage, at: Date, owner?: TaskOwner | null }
      | { type: 'turn_submitted', envelope: EnvelopeMeta, at: Date }
      /*
       * The three compaction lifecycle events. The conductor is their only dispatcher (its
       * `compactionStarted`/`compactionCompleted`/`compactionFailed`), and each reducer is
       * idempotent: a start while already `'compacting'`, or a completion/failure while already
       * `'none'`, returns the ledger by reference, so a second observation of the same fact
       * notifies nobody.
       */
      | { type: 'compaction_started', trigger?: 'manual' | 'auto', at: Date }
      | { type: 'compaction_completed', at: Date }
      | { type: 'compaction_failed', reason?: string, at: Date }
      | { type: 'context_usage_polled', usage: ContextUsageSummary, at: Date }
      | { type: 'session_opened', sessionId: string, at: Date }
      /**
       * The running `total_cost_usd` of a resumed session, as reported by each result up to the one
       * that acknowledges the opening `[BOOT]` handshake (`conductor.ts`'s `restoreCostBaseline`).
       * It sets only `cost.cumulativeUsd` and never closes a turn. It is how the restored total
       * (which `session_opened` zeroed) comes back; the daily cost
       * ceiling re-baselines on it rather than booking it.
       */
      | { type: 'cost_baseline', cumulativeUsd: number, at: Date }
      /**
       * The session's running `total_cost_usd` as reported by the bare result that acknowledges
       * any `shouldQuery:false` message, or by a result that ends no turn of the host's. Reduced exactly like `cost_baseline`,
       * but it is live spend — `total_cost_usd` includes background subagent work that can land
       * between turns — so the daily cost ceiling books its delta.
       */
      | { type: 'cost_update', cumulativeUsd: number, at: Date }
      /**
       * A bare spontaneous turn the conductor just opened (`conductor.ts`'s
       * `openTurn`), dispatched BEFORE it notifies turn subscribers so the turn
       * synopsis producer already has a handler — carrying the conductor's own turn id — by the
       * time the first frame arrives. The conductor is the sole minter of that id; `turnId` is
       * what every later `turn_synopsis` for this turn must match. Ignored (ledger returned by
       * reference) when a turn is already open.
       */
      | { type: 'spontaneous_turn_opened', turnId: string, at: Date }
      /**
       * A turn synopsis generated for the currently-open turn (`synopsis-stream-handler.ts`'s
       * `createSynopsisStreamHandler`). Sets `turn.synopsis` when `turnId` matches `turn.id`, and
       * is matched on `turnId` ONLY; dropped when it does not match (design doc section 8) — a
       * synopsis resolving after its turn ended must never overwrite an unrelated turn's. It
       * describes the turn's recent activity as a whole, so it lives on the turn: phase flips
       * (thinking<->using_tool every few seconds, while a Haiku generation takes about five) and
       * compaction never touch it, and it stays until a fresher synopsis replaces it.
       */
      | { type: 'turn_synopsis', turnId: string, text: string, at: Date };

/** A fresh {@link Ledger} for `role`, with every field at its zero value. */
export function initialLedger(role: SessionRole): Ledger {
    return {
        role,
        turn:          null,
        tasks:         [],
        finishedTasks: [],
        compaction:    'none',
        context:       { percentage: 0 },
        cost:          { cumulativeUsd: 0 },
    };
}

/** `task_type` -> ledger task kind. Everything not explicitly recognised is `'other'`. */
function taskKindFor(taskType: string | undefined): LedgerTask['kind'] {
    // Stryker disable next-line llm: taskType is string | undefined, where == and === agree against a string literal
    if(taskType === 'local_agent') {
        return 'subagent';
    }
    if(taskType === 'local_workflow') {
        return 'workflow';
    }
    if(taskType === 'local_bash') {
        return 'shell';
    }
    if(taskType === 'monitor' || taskType === 'local_monitor') {
        return 'monitor';
    }
    return 'other';
}

type ResultFrame = Extract<SDKMessage, { type: 'result' }>;
type AssistantFrame = Extract<SDKMessage, { type: 'assistant' }>;
type UserFrame = Extract<SDKMessage, { type: 'user' }>;
type TaskStartedFrame = Extract<SDKMessage, { type: 'system', subtype: 'task_started' }>;
type TaskProgressFrame = Extract<SDKMessage, { type: 'system', subtype: 'task_progress' }>;
type TaskNotificationFrame = Extract<SDKMessage, { type: 'system', subtype: 'task_notification' }>;
type BackgroundTasksChangedFrame = Extract<SDKMessage, { type: 'system', subtype: 'background_tasks_changed' }>;

/**
 * A `task_progress` frame with the `workflow_progress` that a workflow is expected to add. The SDK
 * `.d.ts` does not declare the field, so it is read as `unknown` and parsed defensively by
 * {@link parseWorkflowProgress} — never cast into an assumed shape.
 *
 * Expected, from reading the CLI of SDK 0.3.258: an array of entries, each with a `type`. This is
 * UNVERIFIED against a real frame, and no recorded fixture holds one.
 * - `workflow_phase`: `{ index, title, kind }`; every declared phase is announced up front.
 * - `workflow_agent`: `{ index, label, phaseIndex, phaseTitle, state, agentType?, model?, tokens?,
 *   toolCalls?, startedAt?, lastProgressAt?, queuedAt?, cached?, error?, blocked? }`, with `state`
 *   `'start' | 'done' | 'error'`.
 * - `workflow_log`: ignored.
 */
type TaskProgressWithWorkflow = TaskProgressFrame & { workflow_progress?: unknown };

/** `task_notification`'s `usage`, and `task_progress`'s, read as all-optional: the CLI has shipped frames without it. */
interface OptionalTaskUsage {
    total_tokens?: number
    tool_uses?:    number
    duration_ms?:  number
}

/**
 * A `result` frame of any subtype closes an open turn and folds `total_cost_usd` into
 * `cost.cumulativeUsd`. Closing the turn also finishes every running
 * FOREGROUND task: a foreground sub-agent blocks its spawning tool call, so it cannot outlive the
 * turn, and an interrupted turn ends without the `tool_result` that would otherwise finish it, and
 * stamps {@link Ledger.lastTurnEndedAt} with this frame's own `at` (a bare result, closing no
 * turn, leaves it at whatever the last real turn-close set).
 */
function reduceResultFrame(ledger: Ledger, frame: ResultFrame, at: Date): Ledger {
    const costed = reduceCostBaseline(ledger, frame.total_cost_usd);
    if(costed.turn === null) {
        return costed;
    }
    return { ...stopForegroundTasks(costed, at), turn: null, lastTurnEndedAt: at };
}

/**
 * Sets `cost.cumulativeUsd` to `cumulativeUsd`, leaving the turn alone; returns `ledger` by
 * reference when it already holds that total. Shared by every `result` frame and by the
 * `cost_baseline` and `cost_update` events.
 */
function reduceCostBaseline(ledger: Ledger, cumulativeUsd: number): Ledger {
    if(cumulativeUsd === ledger.cost.cumulativeUsd) {
        return ledger;
    }
    return { ...ledger, cost: { cumulativeUsd } };
}

/**
 * Moves every running foreground task onto `finishedTasks` as `'stopped'`, leaving background
 * tasks (which do outlive their turn) running. Returns `ledger` by reference when there is no
 * foreground task to stop, so the common case shares `tasks` and `finishedTasks`.
 */
function stopForegroundTasks(ledger: Ledger, at: Date): Ledger {
    const foreground = ledger.tasks.filter(task => !task.background);
    if(foreground.length === 0) {
        return ledger;
    }
    return {
        ...ledger,
        tasks:         ledger.tasks.filter(task => task.background),
        finishedTasks: appendAllStopped(ledger.finishedTasks, foreground, at),
    };
}

/**
 * A ROOT assistant frame with no turn open spontaneously opens a `'notification'` turn. A child
 * assistant frame (`parent_tool_use_id` non-null) cannot open the root ledger's turn: subagents
 * can emit their final assistant frame while the session is idle immediately before the native
 * task-notification wake starts its root turn. With a turn open, child and root assistant frames
 * both update `turn.phase` (see {@link applyPhaseToOpenTurn}).
 *
 * The null-turn branch is now a defensive backstop rather than a routine path: `conductor.ts`
 * dispatches `spontaneous_turn_opened` before the assistant frame of a turn that starts unbidden
 * reaches this reducer. Do not delete
 * it: a ledger fed frames by anything that does not observe that protocol (a future driver, a
 * replay) would otherwise silently drop the whole turn, and the phase it mints here is what
 * keeps presence honest in that case.
 */
function reduceAssistantFrame(ledger: Ledger, frame: AssistantFrame, at: Date): Ledger {
    if(ledger.turn === null && frame.parent_tool_use_id === null) {
        const phase = phaseFromFrame(frame, null, at);
        return { ...ledger, turn: { id: `notification-${at.getTime()}`, kind: 'notification', startedAt: at, phase } };
    }
    return applyPhaseToOpenTurn(ledger, frame, at);
}

/** `subagent_type` for sub-agents, `workflow_name` for workflows, nothing for shells and monitors. */
function taskLabelFor(kind: LedgerTask['kind'], frame: { subagent_type?: string, workflow_name?: string }): string | undefined {
    if(kind === 'workflow') {
        return frame.workflow_name;
    }
    if(kind === 'subagent') {
        return frame.subagent_type;
    }
    return undefined;
}

/**
 * Appends every task of `tasks` to `finished` as `'stopped'`, in order. `finished` comes back by
 * reference when `tasks` is empty, so a caller that stops nothing shares its finished list. No
 * reducer shortens the list: {@link reduceLedger} does, after it has read what changed.
 */
function appendAllStopped(finished: LedgerTask[], tasks: readonly LedgerTask[], at: Date): LedgerTask[] {
    return tasks.length === 0 ? finished : [...finished, ...tasks.map(task => ({ ...task, status: 'stopped' as const, finishedAt: at }))];
}

/** Moves `finished` (already stamped with its terminal status) out of `tasks` and onto `finishedTasks`. */
function moveToFinished(ledger: Ledger, finished: LedgerTask): Ledger {
    return {
        ...ledger,
        tasks:         ledger.tasks.filter(task => task.id !== finished.id),
        finishedTasks: [...ledger.finishedTasks, finished],
    };
}

/**
 * How a task frame's `run_id` relates to the run a {@link LedgerTask} record tracks. The SDK
 * (`sdk.d.ts`, `run_id` on every `task_*` frame and `background_tasks_changed` entry) reuses a task
 * id across runs, gives each run its own id, and promises only that the run ids of one task sort,
 * by plain string comparison, in the order the runs opened — "a frame that names a run sorting
 * before the one a reader shows is late".
 *
 * - `'same'`: the frame belongs to the record — it names no run (so the match is by task id alone,
 *   as it was before run ids existed), or names exactly the record's.
 * - `'adopt'`: the frame names a run and the record knows none yet; it belongs to the record,
 *   which takes the run id.
 * - `'older'`: the frame names an earlier run than the record's: late, applied to nothing.
 * - `'newer'`: the frame names a later run than the record's: a new run of the same task id.
 *
 * The contract (#240): a frame of an OLDER run of a task id never changes a NEWER run's record, and
 * a frame naming no run behaves as it did before run ids existed. It assumes that within one run
 * `task_started` precedes that run's other frames, that only queued `task_notification`s arrive
 * late, that a `background_tasks_changed` listing may be unordered against start and notification
 * frames, and that a CLI either sends run ids or does not. Deliberately NOT handled: a notification
 * or progress frame of a NEWER run arriving before that run's start; a start frame or listing of a
 * run older than an already FINISHED run; records without a run id meeting frames with one, beyond
 * the single rule that an exact finished run match beats adoption by a running record without a
 * run id; and any history beyond the finished-tasks cap.
 */
type RunRelation = 'same' | 'adopt' | 'older' | 'newer';

/** See {@link RunRelation}. The comparison order puts the equal case last so each operator is observable. */
function runRelation(recordRunId: string | undefined, frameRunId: string | undefined): RunRelation {
    if(frameRunId === undefined) {
        return 'same';
    }
    if(recordRunId === undefined) {
        // Stryker disable next-line LlmString: 'adopt' and 'same' are never told apart — belongsToRun, applyTaskStarted and applyBackgroundTasksChanged test only 'older'/'newer' or treat 'same' and 'adopt' alike, and the adoption itself is adoptRunId's `??`, so 'same' here changes no result; no other LlmString mutant sits on this line
        return 'adopt';
    }
    if(frameRunId < recordRunId) {
        return 'older';
    }
    if(frameRunId > recordRunId) {
        return 'newer';
    }
    return 'same';
}

/** True when a frame naming `frameRunId` (or none) may be applied to `task`: the frame is for its run, or the task knows no run yet. */
function belongsToRun(task: LedgerTask, frameRunId: string | undefined): boolean {
    const relation = runRelation(task.runId, frameRunId);
    return relation === 'same' || relation === 'adopt';
}

/** `task` with the frame's run id filled in when the task knew none; a known run id, or a frame naming none, changes nothing. */
function adoptRunId(task: LedgerTask, frameRunId: string | undefined): LedgerTask {
    return { ...task, runId: task.runId ?? frameRunId };
}

/**
 * Logs, at debug level, a frame that names a different run than the record it matched by task id
 * and so was applied to nothing (#240). Observes only; the fold stays pure.
 */
function logStaleTaskFrame(subtype: string, taskId: string, frameRunId: string | undefined, recordRunId: string | undefined): void {
    logger.debug({ taskId, frameRunId, recordRunId, subtype }, 'Ledger: dropped a task frame that names a different run than the tracked record');
}

/**
 * The finished record a frame naming `runId` belongs to: the latest record of `taskId` with that
 * exact run id, else the latest record of `taskId` that knows no run id (the frame then adopts
 * into it), else nothing. A frame naming no run takes the latest record of the id, as it always did.
 */
function findFinishedRecord(finished: readonly LedgerTask[], taskId: string, runId: string | undefined): LedgerTask | undefined {
    if(runId === undefined) {
        return finished.findLast(task => task.id === taskId);
    }
    const exact = finished.findLast(task => task.id === taskId && task.runId === runId);
    return exact ?? finished.findLast(task => task.id === taskId && task.runId === undefined);
}

/** The fields a `task_started` can contribute to a task another frame created first. */
const TASK_STARTED_FIELDS = ['runId', 'toolUseId', 'label', 'channelId', 'turnId', 'background'] as const;

/**
 * A `task_started` for an id that is already tracked — `background_tasks_changed` can create the
 * entry a tick earlier, carrying only what that payload holds — fills in the fields only the start
 * frame knows, and overwrites nothing already recorded (the payload's description, kind and
 * `startedAt` stay). `background` is the exception: the start frame is authoritative about it.
 * A task that has a turn already keeps that turn's channel, also when it has none.
 * Returns `ledger` by reference when there is nothing to add, so a plain duplicate frame is a
 * no-op.
 */
function enrichStartedTask(ledger: Ledger, current: LedgerTask, frame: TaskStartedFrame, owner: TaskOwner | null): Ledger {
    const kind = taskKindFor(frame.task_type);
    const enriched: LedgerTask = {
        ...current,
        // Stryker disable next-line LlmNullish: enrichStartedTask is reached only when applyTaskStarted found the relation neither 'older' nor 'newer', i.e. the frame names no run, the record names none, or both name the same run; in each case `current.runId ?? frame.run_id` and `frame.run_id ?? current.runId` agree; the sibling LogicalOperator (`&&`) mutant on this line is pinned by 'enrichment adopts the run id of a record that had none' (ledger.test.ts, task_started matching), and no other LlmNullish mutant sits here
        runId:      current.runId ?? frame.run_id,
        toolUseId:  current.toolUseId ?? frame.tool_use_id,
        label:      current.label ?? taskLabelFor(kind, frame),
        channelId:  current.turnId === undefined ? owner?.channelId : current.channelId,
        turnId:     current.turnId ?? owner?.id,
        background: frame.is_backgrounded === true,
    };
    if(!TASK_STARTED_FIELDS.some(field => current[field] !== enriched[field])) {
        return ledger;
    }
    return { ...ledger, tasks: ledger.tasks.map(task => (task.id === enriched.id ? enriched : task)) };
}

/** A fresh running record for the run a `task_started` announces, stamped with its `owner` and `at`. */
function startedTaskOf(frame: TaskStartedFrame, at: Date, owner: TaskOwner | null): LedgerTask {
    const kind = taskKindFor(frame.task_type);
    return {
        id:          frame.task_id,
        runId:       frame.run_id,
        toolUseId:   frame.tool_use_id,
        kind,
        description: frame.description,
        label:       taskLabelFor(kind, frame),
        background:  frame.is_backgrounded === true,
        channelId:   owner?.channelId,
        turnId:      owner?.id,
        startedAt:   at,
        status:      'running',
    };
}

/**
 * A `task_started` naming a LATER run than the one `current` tracks: the SDK reused the task id
 * for a new run and the old one's end was never seen, so the old record finishes as `'stopped'`
 * (the way a task vanishing from `background_tasks_changed` does) and the new run takes its place
 * in the list.
 */
function replaceStartedRun(ledger: Ledger, current: LedgerTask, frame: TaskStartedFrame, at: Date, owner: TaskOwner | null): Ledger {
    const replacement = startedTaskOf(frame, at, owner);
    return {
        ...ledger,
        tasks:         ledger.tasks.map(task => (task === current ? replacement : task)),
        finishedTasks: appendAllStopped(ledger.finishedTasks, [current], at),
    };
}

/**
 * Adds a non-ambient task — foreground or background — exactly once (enriching a repeated
 * `task_id` of the same run). A frame naming an OLDER run than the tracked one is dropped; one
 * naming a NEWER run replaces the tracked record (see {@link replaceStartedRun}).
 */
function applyTaskStarted(ledger: Ledger, frame: TaskStartedFrame, at: Date, owner: TaskOwner | null): Ledger {
    if(frame.ambient === true) {
        return ledger;
    }
    const current = ledger.tasks.find(task => task.id === frame.task_id);
    if(current === undefined) {
        return { ...ledger, tasks: [...ledger.tasks, startedTaskOf(frame, at, owner)] };
    }
    const relation = runRelation(current.runId, frame.run_id);
    if(relation === 'older') {
        logStaleTaskFrame(frame.subtype, frame.task_id, frame.run_id, current.runId);
        return ledger;
    }
    if(relation === 'newer') {
        return replaceStartedRun(ledger, current, frame, at, owner);
    }
    return enrichStartedTask(ledger, current, frame, owner);
}

/** The usage numbers of a `task_progress`/`task_notification` frame, in {@link LedgerTaskProgress} terms. */
function usageFields(usage: OptionalTaskUsage | undefined): Pick<LedgerTaskProgress, 'totalTokens' | 'toolUses' | 'durationMs'> {
    return { totalTokens: usage?.total_tokens, toolUses: usage?.tool_uses, durationMs: usage?.duration_ms };
}

/** Reads `key` off `source` when `source` is a non-null object, assuming nothing else about its shape. */
function readField(source: unknown, key: string): unknown {
    if(source === null || typeof source !== 'object') {
        // Stryker disable next-line llm: every caller reads the result through a typeof check, an === comparison or a `!== null && typeof === 'object'` guard, none of which tells null from undefined
        return undefined;
    }
    // Stryker disable next-line LlmNullish: the `?? null` proposal is equivalent because every caller treats a missing key, null and undefined alike (see above); the other nullish fallbacks (`?? 0`) are pinned by the index-less workflow_progress entries
    return (source as Record<string, unknown>)[key];
}

/** `source[key]` when it is a string, otherwise undefined. */
function readString(source: unknown, key: string): string | undefined {
    // Stryker disable next-line llm: both callers (parseWorkflowProgress's title and label) apply `?? ''`, so a missing field reads as the empty string whether this yields undefined or ''
    const value = readField(source, key);
    // Stryker disable next-line llm: both callers apply `?? ''`, so an empty string and undefined are interchangeable results
    return typeof value === 'string' ? value : undefined;
}

/** `source[key]` when it is a number, otherwise 0 — a malformed entry is defaulted, never thrown on. */
function readNumber(source: unknown, key: string): number {
    const value = readField(source, key);
    return typeof value === 'number' ? value : 0;
}

/**
 * `source[key]` when it is a finite number, otherwise undefined. Phases and agents are keyed by
 * their index, so an entry with no usable one cannot be filed: defaulting it to 0 (as this once
 * did) silently overwrote the real phase or agent 0.
 */
function readIndex(source: unknown, key: string): number | undefined {
    const value = readField(source, key);
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `workflow_agent`'s `state`: `'done'`/`'error'` map through, and anything else (`'start'`, an unknown string, a missing field) is running. */
function workflowAgentState(state: unknown): LedgerWorkflowAgent['state'] {
    if(state === 'done') {
        return 'done';
    }
    if(state === 'error') {
        return 'error';
    }
    return 'running';
}

/**
 * Parses the CLI's `workflow_progress` array into {@link LedgerTaskWorkflow}. Everything is
 * optional and defensively read: a non-array payload yields undefined (leaving whatever the task
 * already had), and an entry that is not a recognised object is skipped rather than thrown on.
 * Phases and agents are keyed by `index`, so a later announcement of the same index replaces the
 * earlier one; both keep first-seen order. An entry whose `index` is not a finite number cannot be
 * keyed at all and is skipped; every other field still falls back to its default.
 */
function parseWorkflowProgress(raw: unknown): LedgerTaskWorkflow | undefined {
    if(!Array.isArray(raw)) {
        return undefined;
    }
    const phases = new Map<number, LedgerWorkflowPhase>();
    const agents = new Map<number, LedgerWorkflowAgent>();
    for(const entry of raw) {
        const type = readField(entry, 'type');
        const index = readIndex(entry, 'index');
        if(index === undefined) {
            continue;
        }
        if(type === 'workflow_phase') {
            phases.set(index, { index, title: readString(entry, 'title') ?? '' });
        }
        if(type === 'workflow_agent') {
            agents.set(index, {
                index,
                label:      readString(entry, 'label') ?? '',
                phaseIndex: readNumber(entry, 'phaseIndex'),
                state:      workflowAgentState(readField(entry, 'state')),
                tokens:     readNumber(entry, 'tokens'),
                toolCalls:  readNumber(entry, 'toolCalls'),
            });
        }
    }
    return { phases: [...phases.values()], agents: [...agents.values()] };
}

/**
 * Records the latest `task_progress` on a running task; an unknown `task_id` is ignored (progress
 * never creates a task). Workflow frames additionally refresh {@link LedgerTask.workflow}, and the
 * first `workflow_progress` array seen for a task id is logged raw at debug level so the shape the
 * CLI actually emits can be checked against {@link TaskProgressWithWorkflow} on a real run. That
 * one debug line (plus the stale-run drop below) is this module's only side effect; the fold itself
 * stays pure. A frame naming a different run than the tracked record's is dropped (#240); one
 * naming a run for a record that knows none yet gives the record that run id.
 */
function applyTaskProgress(ledger: Ledger, frame: TaskProgressWithWorkflow, at: Date): Ledger {
    const current = ledger.tasks.find(task => task.id === frame.task_id);
    if(current === undefined) {
        return ledger;
    }
    if(!belongsToRun(current, frame.run_id)) {
        logStaleTaskFrame(frame.subtype, frame.task_id, frame.run_id, current.runId);
        return ledger;
    }
    const workflow = parseWorkflowProgress(frame.workflow_progress);
    const progress: LedgerTaskProgress = { summary: frame.summary, lastToolName: frame.last_tool_name, ...usageFields(frame.usage), at };
    const advance = (task: LedgerTask): LedgerTask => {
        if(workflow !== undefined && task.workflow === undefined) {
            logger.debug({ taskId: frame.task_id, frame }, 'Ledger: first workflow_progress frame for a task');
        }
        // Stryker disable next-line LlmNullish: workflow is parseWorkflowProgress's result, an object or undefined and never another falsy value, so || and ?? agree here.
        return { ...task, progress, workflow: workflow ?? task.workflow };
    };
    // Stryker disable next-line LlmMethod,LlmIdentifier: `advance` (spreads progress and workflow) and `adoptRunId` (spreads runId) touch disjoint fields so they commute (`advance(adoptRunId(task))` and `adoptRunId(advance(task))` are deep-equal, and advance's log reads only task.workflow), and inside the `task === current` branch `task` and `current` are the same object. Siblings on this line are pinned by tests/unit/agent/session/ledger.test.ts: dropping advance by 'task_notification merges its final usage into progress, keeping the last summary', dropping adoptRunId by 'adopts the frame's run id onto a record that had none', `task === task` by 'task_progress only touches the task it names'
    return { ...ledger, tasks: ledger.tasks.map(task => (task === current ? advance(adoptRunId(task, frame.run_id)) : task)) };
}

/** A `task_notification`'s terminal status, defaulting to `'completed'` for a missing or unrecognised value. */
function finishedStatusOf(status: string | undefined): TaskFinishedOutcome {
    if(status === 'failed') {
        return 'failed';
    }
    if(status === 'stopped') {
        return 'stopped';
    }
    return 'completed';
}

/** The frame's final usage merged into the task's progress; the progress so far when it carries none. */
function notifiedProgress(task: LedgerTask, frame: TaskNotificationFrame, at: Date): LedgerTaskProgress | undefined {
    if(frame.usage === undefined) {
        return task.progress;
    }
    return { ...task.progress, ...usageFields(frame.usage), at };
}

/**
 * A `task_notification` for a task that already left `tasks` — `background_tasks_changed` can drop
 * it from the payload a tick before the notification arrives, and a closing turn or a new session
 * stops it outright — corrects that finished row in place: the frame's status wins and its final
 * usage merges into `progress`, while `finishedAt` keeps the moment the task actually stopped.
 * The SDK can reuse a task id, so only ONE finished record with that id is corrected, and earlier
 * or later records keep their own description, status and progress: the record of the notice's
 * own run when it names one (a late notice for an older run corrects that run's record, #240), else
 * a record that knows no run yet (which adopts the notice's), and for a notice naming no run the
 * MOST RECENT record of the id (the notice belongs to the run that finished last; see
 * {@link findFinishedRecord}). An id in neither list is ignored (returned by reference); an id
 * whose records all belong to other runs drops the notice, logging it. `running` is the tracked
 * running record of the id when the caller found one that this notice does not belong to.
 */
function correctFinishedTask(ledger: Ledger, frame: TaskNotificationFrame, at: Date, running: LedgerTask | undefined): Ledger {
    const current = findFinishedRecord(ledger.finishedTasks, frame.task_id, frame.run_id);
    if(current === undefined) {
        const known = running ?? ledger.finishedTasks.findLast(task => task.id === frame.task_id);
        if(known !== undefined) {
            logStaleTaskFrame(frame.subtype, frame.task_id, frame.run_id, known.runId);
        }
        return ledger;
    }
    const corrected: LedgerTask = { ...adoptRunId(current, frame.run_id), progress: notifiedProgress(current, frame, at), status: finishedStatusOf(frame.status) };
    return { ...ledger, finishedTasks: ledger.finishedTasks.map(task => (task === current ? corrected : task)) };
}

/**
 * True when `running` knows no run id (so it would adopt the notice's) while a FINISHED record of
 * the same task id carries exactly the run id the notice names: the notice is then that record's
 * late correction, not the end of the running record.
 */
function hasFinishedRunMatch(ledger: Ledger, running: LedgerTask, frame: TaskNotificationFrame): boolean {
    return running.runId === undefined && frame.run_id !== undefined && ledger.finishedTasks.some(task => task.id === frame.task_id && task.runId === frame.run_id);
}

/**
 * Moves a task to `finishedTasks` with the frame's status and its final usage, or corrects it
 * there. A notice naming a different run than the running record's does not finish that record:
 * it is a late notice of an older run, so it falls through to the finished list. So does a notice
 * naming a run that a finished record of the id already carries, even when the running record
 * knows no run yet and would otherwise adopt the notice.
 */
function applyTaskNotification(ledger: Ledger, frame: TaskNotificationFrame, at: Date): Ledger {
    const current = ledger.tasks.find(task => task.id === frame.task_id);
    if(current === undefined || !belongsToRun(current, frame.run_id) || hasFinishedRunMatch(ledger, current, frame)) {
        return correctFinishedTask(ledger, frame, at, current);
    }
    return moveToFinished(ledger, { ...adoptRunId(current, frame.run_id), progress: notifiedProgress(current, frame, at), status: finishedStatusOf(frame.status), finishedAt: at });
}

/**
 * REPLACE semantics for the BACKGROUND subset only: the background tasks become exactly the
 * payload (minus ambient entries), while foreground tasks — which never appear in this frame —
 * are kept untouched. `startedAt` (and everything else already recorded) is preserved for an id
 * already tracked; a newly-seen id is stamped `at`. A tracked background task that vanishes from
 * the payload without a `task_notification` is finished as `'stopped'` rather than dropped. A
 * task id repeated within one payload counts once, from its first non-ambient listing.
 *
 * An entry carries the `run_id` of the run it lists (#240). One naming the tracked record's run
 * (or naming none, or meeting a record that knows no run, which adopts it) refreshes the record. One
 * naming a LATER run is the SDK reusing the task id for a new run whose predecessor's end was never
 * seen: the old record finishes as `'stopped'` and the new run is listed in its place. One naming
 * an EARLIER run is late and is dropped (logged), leaving the record exactly as it was. An ambient
 * entry is not background activity and never lists a record, but one naming an EARLIER run than a
 * tracked record's marks the whole listing stale for that id: the record is left as it was (logged)
 * rather than stopped for being absent.
 */
function applyBackgroundTasksChanged(ledger: Ledger, frame: BackgroundTasksChangedFrame, at: Date, owner: TaskOwner | null): Ledger {
    const byId = new Map<string, BackgroundTasksChangedFrame['tasks'][number]>();
    for(const entry of frame.tasks) {
        // A task id listed twice in one payload is one task: the FIRST listing wins, as it does for
        // `task_progress`'s `find`. Ambient listings are skipped before they can claim the id.
        if(entry.ambient !== true && !byId.has(entry.task_id)) {
            byId.set(entry.task_id, entry);
        }
    }
    const entries = [...byId.values()];
    const tasks: LedgerTask[] = [];
    const stopped: LedgerTask[] = [];
    for(const task of ledger.tasks) {
        const entry = byId.get(task.id);
        const relation = runRelation(task.runId, entry?.run_id);
        if(entry === undefined) {
            // No non-ambient entry names this id, so any listing of it in the payload is an ambient one.
            const staleAmbient = frame.tasks.find(listed => listed.task_id === task.id && runRelation(task.runId, listed.run_id) === 'older');
            if(staleAmbient !== undefined) {
                // An ambient listing of an OLDER run says nothing about this run: the payload is stale for the id.
                logStaleTaskFrame(frame.subtype, task.id, staleAmbient.run_id, task.runId);
                tasks.push(task);
            } else if(task.background) {
                stopped.push(task);
            } else {
                tasks.push(task);
            }
        } else if(relation === 'older') {
            logStaleTaskFrame(frame.subtype, task.id, entry.run_id, task.runId);
            tasks.push(task);
        } else if(relation === 'newer') {
            stopped.push(task);
        } else {
            // Present in the payload: refresh from it, and mark it background — a foreground task
            // that was later backgrounded reaches us only through this frame.
            tasks.push({ ...adoptRunId(task, entry.run_id), background: true, kind: taskKindFor(entry.task_type), description: entry.description });
        }
    }
    const keptIds = new Set(tasks.map(task => task.id));
    for(const entry of entries) {
        if(!keptIds.has(entry.task_id)) {
            tasks.push({
                id:          entry.task_id,
                runId:       entry.run_id,
                kind:        taskKindFor(entry.task_type),
                description: entry.description,
                background:  true,
                channelId:   owner?.channelId,
                turnId:      owner?.id,
                startedAt:   at,
                status:      'running',
            });
        }
    }
    return { ...ledger, tasks, finishedTasks: appendAllStopped(ledger.finishedTasks, stopped, at) };
}

/** One content block of a `user` frame's `MessageParam` (its `content` is `string | ContentBlockParam[]`). */
type UserContentBlock = Exclude<UserFrame['message']['content'], string>[number];
type ToolResultBlock = Extract<UserContentBlock, { type: 'tool_result' }>;

/**
 * A `tool_result` block, narrowed by reading `type` off the value rather than trusting its static
 * type: `content` may be a bare string, which flattens to one non-object element here, and
 * {@link readField} answers undefined for it just as it does for any other unrecognised block.
 */
function isToolResultBlock(block: string | UserContentBlock): block is ToolResultBlock {
    return readField(block, 'type') === 'tool_result';
}

/**
 * A foreground task ends when the `user` frame carrying the `tool_result` for its `toolUseId`
 * arrives (`is_error` on that block means it failed). A backgrounded task's `tool_result` is the
 * immediate placeholder the CLI writes while the task keeps running, so background tasks are
 * deliberately never finished here — they end on their `task_notification`.
 *
 * `[content].flat()` normalises the `string | ContentBlockParam[]` union without branching on it:
 * a string content becomes a single element that {@link isToolResultBlock} rejects.
 */
function applyToolResults(ledger: Ledger, frame: UserFrame, at: Date): Ledger {
    let next = ledger;
    for(const block of [frame.message.content].flat()) {
        if(isToolResultBlock(block)) {
            next = finishForegroundTask(next, block.tool_use_id, block.is_error === true, at);
        }
    }
    return next;
}

function isForegroundTask(task: LedgerTask): boolean {
    // Stryker disable next-line LlmNegate: LedgerTask.background is a boolean on every construction path (=== true, or the literal true), never undefined, so `!background` and `background === false` coincide
    return !task.background;
}

/** Finishes the running foreground task launched by `toolUseId`, if any is tracked. */
function finishForegroundTask(ledger: Ledger, toolUseId: string, failed: boolean, at: Date): Ledger {
    const current = ledger.tasks.find(task => isForegroundTask(task) && task.toolUseId === toolUseId);
    if(current === undefined) {
        return ledger;
    }
    return moveToFinished(ledger, { ...current, status: failed ? 'failed' : 'completed', finishedAt: at });
}

/**
 * Normalises one raw rate-limit window into a {@link QuotaWindow}: `utilization` is a 0-1 fraction
 * scaled to 0-100, and `resetsAt` is unix SECONDS (as in the `rate_limit_event` of the probe),
 * not milliseconds; anything but a finite number is no stamp at all. Both arguments are `unknown`
 * because they can come off a payload the SDK does not declare; a window with no usable utilization
 * is no window at all.
 *
 * A value outside 0-1 is REJECTED rather than clamped: an 87 clamped to 100 is not a degraded
 * reading but a fabricated one — it would pause perch at `perchPauseAtPercent`, fire the 75%/90%
 * threshold notes, and leave no trace of having been invented. The SDK always delivers a 0-1
 * fraction (the CLI reads the `anthropic-ratelimit-unified-*-utilization` headers through
 * `n => Math.min(1, n)`), so nothing legitimate is lost. `NaN` needs no separate test: it satisfies
 * neither comparison.
 * @param utilization Raw 0-1 utilization fraction
 * @param resetsAt Raw reset stamp in unix seconds, when the frame carries one
 * @returns The normalised window, or undefined when `utilization` is missing, unusable or out of range
 */
function toQuotaWindow(utilization: unknown, resetsAt: unknown): QuotaWindow | undefined {
    if(typeof utilization !== 'number' || !(utilization >= 0 && utilization <= 1)) {
        return undefined;
    }
    const percent = utilization * 100;
    if(typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) {
        return { utilization: percent };
    }
    return { utilization: percent, resetsAt: new Date(resetsAt * 1000) };
}

/**
 * Files one normalised window into {@link QuotaWindows} under the slot its raw rate-limit type
 * names: `five_hour` or `seven_day`. Anything else (a per-model `seven_day_*` window, `overage`, an
 * unknown future type) is dropped, returning `windows` by reference.
 */
function fileQuotaWindow(windows: QuotaWindows, type: string, window: QuotaWindow): QuotaWindows {
    if(type === 'five_hour') {
        return { ...windows, fiveHour: window };
    }
    if(type === 'seven_day') {
        return { ...windows, sevenDay: window };
    }
    return windows;
}

type RateLimitFrame = Extract<SDKMessage, { type: 'rate_limit_event' }>;

/**
 * Reads both unified windows off a `rate_limit_event`. `rate_limit_info.unifiedWindows` is undeclared
 * in `sdk.d.ts` (so it is read defensively, never cast into an assumed shape) but was present on
 * every frame that the probe observed and carries BOTH windows, so one frame refreshes the
 * whole picture. The top-level `rateLimitType`/`utilization`/`resetsAt` names only the window
 * that tripped the emit, and is applied last so it wins for that one window.
 */
function quotaWindowsFromFrame(frame: RateLimitFrame): QuotaWindows {
    const info = frame.rate_limit_info;
    let windows: QuotaWindows = {};
    const unified = readField(info, 'unifiedWindows');
    if(unified !== null && typeof unified === 'object') {
        for(const [type, raw] of Object.entries(unified)) {
            const window = toQuotaWindow(readField(raw, 'utilization'), readField(raw, 'resetsAt'));
            if(window !== undefined) {
                windows = fileQuotaWindow(windows, type, window);
            }
        }
    }
    const { rateLimitType } = info;
    if(rateLimitType !== undefined) {
        const window = toQuotaWindow(info.utilization, info.resetsAt);
        if(window !== undefined) {
            windows = fileQuotaWindow(windows, rateLimitType, window);
        }
    }
    return windows;
}

/**
 * Two readings of one window carry the same VALUE when both numbers and the rollover stamp
 * agree. Deliberately excludes `observedAt`, which {@link foldWindow} stamps separately, so this is
 * purely "did the number the window reports change".
 */
function sameQuotaValue(previous: QuotaWindow | undefined, next: QuotaWindow): boolean {
    return previous?.utilization === next.utilization && previous.resetsAt?.getTime() === next.resetsAt?.getTime();
}

/**
 * Folds one window of a frame into its tracked {@link QuotaWindowObservation} — see that type's
 * docstring for the dedupe rule this implements. Returns `previous` BY REFERENCE when the frame
 * does not carry the window or reports the SAME value again, which is what lets
 * {@link reduceQuota} detect "this window didn't move" with a `===` check rather than a deep
 * comparison.
 */
function foldWindow(previous: QuotaWindowObservation | undefined, next: QuotaWindow | undefined, observedAt: Date): QuotaWindowObservation | undefined {
    if(next === undefined || sameQuotaValue(previous, next)) {
        return previous;
    }
    return { ...next, observedAt };
}

/**
 * Merges `windows` into `ledger.quota` window by window — a frame that names only one window leaves
 * the other EXACTLY as it was, including its already-stamped `observedAt` (see {@link foldWindow}),
 * so `ambient-lines.ts`'s cross-ledger freshness merge never prefers a stale retained reading over
 * a fresher one from the other ledger.
 *
 * Returns `ledger` by reference when the fold MOVED nothing: the frame named only untracked window
 * types, or repeated what the ledger already holds. Every quota subscriber (`quota-notes.ts`,
 * presence) is woken by a changed ledger reference, so re-allocating on an identical reading is
 * pure noise.
 */
function reduceQuota(ledger: Ledger, windows: QuotaWindows, observedAt: Date): Ledger {
    const previous = ledger.quota;
    const fiveHour = foldWindow(previous?.fiveHour, windows.fiveHour, observedAt);
    const sevenDay = foldWindow(previous?.sevenDay, windows.sevenDay, observedAt);
    if(fiveHour === previous?.fiveHour && sevenDay === previous?.sevenDay) {
        return ledger;
    }
    return { ...ledger, quota: { fiveHour, sevenDay } };
}

/**
 * Frame-type-specific effects that never depend on the open turn: tasks and quota. A
 * `compact_boundary` frame is deliberately not reduced here — the conductor observes it and
 * dispatches `compaction_completed`, the one event that ends a compaction.
 */
function applyFrameSideEffects(ledger: Ledger, frame: SDKMessage, at: Date, owner: TaskOwner | null): Ledger {
    if(frame.type === 'user') {
        return applyToolResults(ledger, frame, at);
    }
    if(frame.type === 'system' && frame.subtype === 'task_started') {
        return applyTaskStarted(ledger, frame, at, owner);
    }
    if(frame.type === 'system' && frame.subtype === 'task_progress') {
        return applyTaskProgress(ledger, frame, at);
    }
    if(frame.type === 'system' && frame.subtype === 'task_notification') {
        return applyTaskNotification(ledger, frame, at);
    }
    if(frame.type === 'system' && frame.subtype === 'background_tasks_changed') {
        return applyBackgroundTasksChanged(ledger, frame, at, owner);
    }
    if(frame.type === 'rate_limit_event') {
        return reduceQuota(ledger, quotaWindowsFromFrame(frame), at);
    }
    return ledger;
}

/**
 * Runs {@link phaseFromFrame} against the open turn. With no turn open, or for a no-op frame
 * (phase returned by reference), the ledger reference is unchanged.
 */
function applyPhaseToOpenTurn(ledger: Ledger, frame: SDKMessage, at: Date): Ledger {
    if(ledger.turn === null) {
        return ledger;
    }
    const phase = phaseFromFrame(frame, ledger.turn.phase, at);
    if(phase === ledger.turn.phase) {
        return ledger;
    }
    return { ...ledger, turn: { ...ledger.turn, phase } };
}

function reduceSdkFrame(ledger: Ledger, { frame, at, owner = ledger.turn }: Extract<LedgerEvent, { type: 'sdk_frame' }>): Ledger {
    if(frame.type === 'result') {
        return reduceResultFrame(ledger, frame, at);
    }
    if(frame.type === 'assistant') {
        return reduceAssistantFrame(ledger, frame, at);
    }
    const afterSideEffects = applyFrameSideEffects(ledger, frame, at, owner);
    return applyPhaseToOpenTurn(afterSideEffects, frame, at);
}

/**
 * Opens the bare notification turn the conductor just minted an id for. Returns `ledger` by
 * reference when a turn is already open: the conductor's one-turn-in-flight invariant makes that
 * unreachable from there, but a ledger fed by anything else can have
 * opened a turn through {@link reduceAssistantFrame} already — in which case the ledger's turn
 * (which presence reads) stays authoritative and the newer id is simply unused.
 */
function reduceSpontaneousTurnOpened(ledger: Ledger, turnId: string, at: Date): Ledger {
    if(ledger.turn !== null) {
        return ledger;
    }
    return { ...ledger, turn: { id: turnId, kind: 'notification', startedAt: at, phase: null } };
}

function reduceTurnSubmitted(ledger: Ledger, envelope: EnvelopeMeta, at: Date): Ledger {
    const turn: LedgerTurn = {
        id:         envelope.id,
        kind:       envelope.kind,
        startedAt:  at,
        envelopeId: envelope.id,
        channelId:  envelope.channelId,
        phase:      null,
        seed:       envelope.seed,
    };
    return { ...ledger, turn };
}

/**
 * A compaction started. Touches only `compaction` — never `turn.phase`: `Ledger.compaction` is
 * the single "compacting" authority. A no-op (same reference) when one is already in progress.
 */
function reduceCompactionStarted(ledger: Ledger): Ledger {
    if(ledger.compaction === 'compacting') {
        return ledger;
    }
    return { ...ledger, compaction: 'compacting' };
}

/** A compaction completed or failed: back to `'none'`. A no-op (same reference) when none is in progress. */
function reduceCompactionEnded(ledger: Ledger): Ledger {
    if(ledger.compaction === 'none') {
        return ledger;
    }
    return { ...ledger, compaction: 'none' };
}

function reduceContextUsagePolled(ledger: Ledger, { percentage }: ContextUsageSummary): Ledger {
    if(ledger.context.percentage === percentage) {
        return ledger;
    }
    return { ...ledger, context: { percentage } };
}

/**
 * A new session id means nothing the old session was running can ever report again, so every
 * tracked task — foreground and background alike — is finished as `'stopped'` rather than dropped:
 * the board still shows how the interrupted work ended. Any open `turn` is closed too (#99) — even
 * when the session id is unchanged, as after a crash reopen that resumes — since the process that
 * would have sent its result is gone; a re-sent turn opens again with its own `turn_submitted`.
 */
function reduceSessionOpened(ledger: Ledger, sessionId: string, at: Date): Ledger {
    if(ledger.sessionId === sessionId && ledger.tasks.length === 0 && ledger.cost.cumulativeUsd === 0 && ledger.turn === null) {
        return ledger;
    }
    return {
        ...ledger,
        sessionId,
        // A new session process has no turn in flight: one the dead process left open (a crash
        // mid-turn never sees that turn's result) would otherwise read as busy forever (#99).
        turn:          null,
        tasks:         [],
        finishedTasks: appendAllStopped(ledger.finishedTasks, ledger.tasks, at),
        cost:          { cumulativeUsd: 0 },
    };
}

/**
 * Sets `turn.synopsis` from a `turn_synopsis` event when the event's `turnId` matches the
 * currently open turn's `id`. Returns `ledger` unchanged by reference when the event is stale (its
 * turn ended, or none is open yet) and when the text is what the turn already carries, so a
 * repeated synopsis notifies no subscriber. The phase is never touched (see the `turn_synopsis`
 * doc on {@link LedgerEvent}).
 */
function reduceTurnSynopsis(ledger: Ledger, event: Extract<LedgerEvent, { type: 'turn_synopsis' }>): Ledger {
    const { turn } = ledger;
    if(turn === null) {
        return ledger;
    }
    if(turn.id !== event.turnId) {
        return ledger;
    }
    if(turn.synopsis === event.text) {
        return ledger;
    }
    return { ...ledger, turn: { ...turn, synopsis: event.text } };
}

/** Folds one event into `ledger`, leaving in `finishedTasks` every task that the event finished, however many. */
function foldEvent(ledger: Ledger, event: LedgerEvent): Ledger {
    switch(event.type) {
        case 'sdk_frame': {
            return reduceSdkFrame(ledger, event);
        }
        case 'turn_submitted': {
            return reduceTurnSubmitted(ledger, event.envelope, event.at);
        }
        case 'compaction_started': {
            return reduceCompactionStarted(ledger);
        }
        case 'compaction_completed':
        case 'compaction_failed': {
            return reduceCompactionEnded(ledger);
        }
        case 'context_usage_polled': {
            return reduceContextUsagePolled(ledger, event.usage);
        }
        case 'session_opened': {
            return reduceSessionOpened(ledger, event.sessionId, event.at);
        }
        case 'cost_baseline':
        case 'cost_update': {
            return reduceCostBaseline(ledger, event.cumulativeUsd);
        }
        case 'spontaneous_turn_opened': {
            return reduceSpontaneousTurnOpened(ledger, event.turnId, event.at);
        }
        case 'turn_synopsis': {
            return reduceTurnSynopsis(ledger, event);
        }
    }
}

/**
 * One thing that an event did to a task: it `'started'` (or a new run took over its id), a run
 * `'finished'`, or a late frame `'corrected'` the outcome of a run that had already finished.
 */
export type LedgerTaskChange
    = | { change: 'started', task: LedgerTask }
      | { change: 'finished' | 'corrected', task: LedgerTask, outcome: TaskFinishedOutcome };

/** What {@link reduceLedger} returns: the next ledger, and what the event did to its tasks. */
export interface LedgerReduction {
    ledger:      Ledger
    taskChanges: LedgerTaskChange[]
}

/**
 * The task changes between two ledgers one event apart. The reducers change finished records only in
 * place and append new ones at the end, so the first `before.finishedTasks.length` records of
 * `after` are the old ones. Ends come before starts, because the SDK reuses a task id for a new run
 * and one event can end the old run and start the new one.
 */
function taskChangesBetween(before: Ledger, after: Ledger): LedgerTaskChange[] {
    const ended = after.finishedTasks.flatMap((task, index): LedgerTaskChange[] => {
        const change = index < before.finishedTasks.length ? 'corrected' : 'finished';
        return task.status === before.finishedTasks[index]?.status ? [] : [{ change, task, outcome: finishedStatusOf(task.status) }];
    });
    const endedIds = new Set(ended.filter(({ change }) => change === 'finished').map(({ task }) => task.id));
    const runningBefore = new Set(before.tasks.map(task => task.id).filter(id => !endedIds.has(id)));
    return [...ended, ...after.tasks.filter(task => !runningBefore.has(task.id)).map((task): LedgerTaskChange => ({ change: 'started', task }))];
}

/**
 * Folds one {@link LedgerEvent} into `ledger`, pure and clock-free: `event.at` is the only source
 * of time. The returned ledger is `ledger` itself, by reference, when the event changes nothing.
 * `taskChanges` names every task that the event touched, also those that the
 * {@link FINISHED_TASKS_CAP} leaves no room for in `finishedTasks`.
 */
export function reduceLedger(ledger: Ledger, event: LedgerEvent): LedgerReduction {
    const folded = foldEvent(ledger, event);
    const taskChanges = taskChangesBetween(ledger, folded);
    if(folded.finishedTasks.length <= FINISHED_TASKS_CAP) {
        return { ledger: folded, taskChanges };
    }
    return { ledger: { ...folded, finishedTasks: folded.finishedTasks.slice(-FINISHED_TASKS_CAP) }, taskChanges };
}

/** Called after every ledger change with the new ledger, the event that caused it and what it did to the tasks. */
export type LedgerListener = (ledger: Ledger, event: LedgerEvent, taskChanges: readonly LedgerTaskChange[]) => void;

/** Dependencies {@link createLedgerStore} needs beyond the reducer itself. */
export interface LedgerStoreDeps {
    logger: Pick<Logger, 'error'>
}

/** A minimal store wrapping {@link reduceLedger} with subscriber notification. */
export interface LedgerStore {
    /** Folds `event` into the current ledger and, if it changed, notifies every subscriber. */
    dispatch:  (event: LedgerEvent) => void
    /** The current ledger. */
    get:       () => Ledger
    /**
     * Registers `listener` to be called on every change (see {@link LedgerListener}); returns an
     * unsubscribe function. The causing event and the task changes tell a listener facts that the
     * resulting `Ledger` snapshot alone cannot (for example: a task that ended because of a
     * `session_opened` reset, versus a normal `task_notification` frame).
     */
    subscribe: (listener: LedgerListener) => () => void
}

/**
 * Wraps {@link reduceLedger} in a tiny store: `dispatch` notifies subscribers only when the
 * ledger reference actually changed. A throwing subscriber is caught and logged via
 * `deps.logger.error({ error }, 'Ledger subscriber threw')` — once per throw — without blocking
 * the remaining subscribers (same isolation pattern as `state/manager.ts`'s notifySubscribers).
 */
export function createLedgerStore(role: SessionRole, deps: LedgerStoreDeps): LedgerStore {
    let ledger = initialLedger(role);
    const listeners = new Set<LedgerListener>();

    return {
        dispatch(event: LedgerEvent): void {
            const { ledger: next, taskChanges } = reduceLedger(ledger, event);
            if(next === ledger) {
                return;
            }
            ledger = next;
            // Snapshot before notifying: a subscriber may dispatch reentrantly, which reassigns
            // the `ledger` closure variable above before this loop reaches its later listeners.
            // Notifying from `snapshot` (fixed at this dispatch's outcome) rather than the mutable
            // `ledger` variable keeps every listener's delivery for THIS dispatch consistent, so a
            // listener that diffs consecutive ledgers by `===` never misses an intermediate state.
            const snapshot = ledger;
            for(const listener of listeners) {
                try {
                    listener(snapshot, event, taskChanges);
                } catch (error) {
                    deps.logger.error({ error }, 'Ledger subscriber threw');
                }
            }
        },
        get(): Ledger {
            return ledger;
        },
        subscribe(listener: LedgerListener): () => void {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
}

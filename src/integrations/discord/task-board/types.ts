import type { LedgerTask, LedgerTaskProgress, LedgerWorkflowAgent, LedgerWorkflowPhase } from '@/agent';

/** Task kinds the board can render. */
export type BoardTaskKind = LedgerTask['kind'];

/** Task lifecycle, as the ledger records it. */
export type BoardTaskStatus = LedgerTask['status'];

/** A board is running until every task settles, then failed if any task failed or was stopped. */
export type TaskBoardState = 'running' | 'done' | 'failed';

/** One declared workflow phase, as announced up front on the first `task_progress`. */
export type BoardWorkflowPhaseInput = Readonly<LedgerWorkflowPhase>;

/** One workflow agent. Unknown SDK states are normalised to `'running'` by the ledger. */
export type BoardWorkflowAgentInput = Readonly<LedgerWorkflowAgent>;

/** Workflow shape derived from `workflow_progress`; workflow tasks only. */
export interface BoardWorkflowInput {
    readonly phases: readonly BoardWorkflowPhaseInput[]
    readonly agents: readonly BoardWorkflowAgentInput[]
}

/** The latest `task_progress` payload for a task, when any has arrived. */
export type BoardTaskProgressInput = Readonly<LedgerTaskProgress>;

/** The subset of the ledger task the board reads, without requiring branded channel IDs. */
export type BoardTaskInput = Readonly<Pick<LedgerTask, 'id' | 'kind' | 'description' | 'label' | 'turnId' | 'startedAt' | 'status' | 'finishedAt'>> & {
    readonly channelId?: string
    readonly progress?:  BoardTaskProgressInput
    readonly workflow?:  BoardWorkflowInput
};

/** The subset of `Ledger` the board reads. */
export interface BoardLedgerInput {
    readonly role:          string
    /** Running tasks. */
    readonly tasks:         readonly BoardTaskInput[]
    /** Settled tasks, most recent last, capped by the ledger. */
    readonly finishedTasks: readonly BoardTaskInput[]
}

/** A workflow task's progress, with the meter fraction the renderer draws. */
export interface TaskBoardWorkflow extends BoardWorkflowInput {
    /** Agents done over agents seen; 0 when none has been seen yet. */
    readonly meterFraction: number
}

/** One row of a board: everything the renderer needs about a single task. */
export interface TaskBoardTask {
    readonly id:          string
    readonly kind:        BoardTaskKind
    readonly label?:      string
    readonly description: string
    readonly status:      BoardTaskStatus
    readonly startedAt:   Date
    readonly finishedAt?: Date
    /** `(finishedAt ?? now) - startedAt`. */
    readonly elapsedMs:   number
    readonly summary?:    string
    readonly totalTokens: number
    readonly toolUses:    number
    readonly workflow?:   TaskBoardWorkflow
}

/** One Discord message's worth of board: the tasks launched by a single turn in a single channel. */
export interface TaskBoardView {
    /** `${channelId}:${turnId}`. */
    readonly key:         string
    readonly channelId:   string
    readonly turnId:      string
    /** Launch order (`startedAt`, then id); never reordered. */
    readonly tasks:       readonly TaskBoardTask[]
    readonly state:       TaskBoardState
    /** The earliest task start on the board. */
    readonly startedAt:   Date
    /** The latest task finish, once no task is running. */
    readonly finishedAt?: Date
}

/** One embed field, as Discord's `EmbedBuilder.addFields` takes it. */
export interface RenderedEmbedField {
    name:  string
    value: string
}

/** The plain object the Discord layer maps onto an `EmbedBuilder`. */
export interface RenderedEmbed {
    title:  string
    color:  number
    fields: RenderedEmbedField[]
    footer: string
}

/** Rendering knobs the wiring layer supplies from config. */
export interface RenderTaskBoardOptions {
    /** IANA zone for the footer clock; defaults to `'UTC'`. */
    readonly timeZone?: string
}

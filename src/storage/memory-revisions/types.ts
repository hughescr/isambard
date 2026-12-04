import type { MemoryPath } from '../memory-tool/types';

/** Why a revision was recorded: the memory's content (or content type) was replaced, or its row was removed. */
export type RevisionCause = 'update' | 'delete';

/** One revision as {@link listRevisions} lists it: no content, tags or metadata, only a preview. */
export interface RevisionSummary {
    readonly id:              number
    readonly path:            MemoryPath
    readonly cause:           RevisionCause
    /** When the change that made this a revision happened (ISO time, milliseconds, UTC). */
    readonly supersededAt:    string
    /** The memory's last recorded update (`updatedAt`) just before that change. */
    readonly sourceUpdatedAt: string
    readonly contentType:     string
    /** The first 200 code points of the content, then `...` when cut; the bounded matching excerpt when searched. */
    readonly preview:         string
    /** A memory exists at the path now and has not expired. */
    readonly liveExists:      boolean
}

/** One revision whole: the memory as it was just before the change that recorded it. */
export interface MemoryRevision {
    readonly id:              number
    readonly path:            MemoryPath
    readonly content:         string
    readonly contentType:     string
    /** Lower-case, as stored; empty when the memory had none. */
    readonly tags:            Set<string>
    readonly metadata:        Record<string, unknown>
    /** The memory's `createdAt`. */
    readonly createdAt:       string
    /** The memory's `updatedAt` just before the change. */
    readonly sourceUpdatedAt: string
    readonly supersededAt:    string
    readonly cause:           RevisionCause
}

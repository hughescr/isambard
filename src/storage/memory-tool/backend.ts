/**
 * The memory store on SQLite (#155): tables `memories` and `memory_tags`. Every write
 * is one `BEGIN IMMEDIATE` transaction covering the memory and its tag rows; after-commit effects
 * (the identity reload callback and the embedding worker's wake) run only once it has committed.
 *
 * Rules:
 * - An expired row (`expires_at <= now`, epoch seconds) reads as absent everywhere; `create`
 *   overwrites one that the expiry job has not yet pruned.
 * - `create` over an existing path replaces the old tag rows and resets the access counters.
 * - Tags are stored lower-case only; `item.tags` reads back lower-case.
 * - The access counters are the columns `access_count` and `last_accessed_at`, never part of the
 *   stored `metadata`: on write the two keys `accessCount` and `lastAccessed` in caller-supplied
 *   metadata are ignored, on read they are added back from the columns, and `update` keeps them.
 *
 * The listing and search operations are added beside these, on top of {@link memoriesFromRows}
 * and {@link NOT_EXPIRED_SQL}.
 */
import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { getRevision } from '../memory-revisions/get-revision';
import type { MemoryRevision } from '../memory-revisions/types';
import { contentHash, immediateTransaction } from '../sqlite';
import {
    getStateItemsScored,
    listByLayer,
    listDirectory,
    listMemoriesIn,
    listSubdirectories,
    listTagCounts,
    searchByTags,
    searchByTimeRange,
    type MemoryQuerySource,
    type TagSearchItem
} from './queries';
import { normalizeTags } from './tags';
import {
    classifyMemoryPath,
    memoryPathControlError,
    memoryToolItemSchema,
    type CreateMemoryToolItemInput,
    type DirectoryListing,
    type DirectoryListOptions,
    type IndexLayer,
    type LayerName,
    type ListOptions,
    type ListResult,
    type MemoryPath,
    type MemoryToolItemData,
    type ScoredMemoryItem,
    type SubdirectorySummary,
    type UpdateMemoryToolItemInput
} from './types';
import { ItemNotFoundError, ValidationError } from '@/errors';

/**
 * Deletes the vector row of the memory about to be deleted, synchronously, inside the delete's
 * transaction and before the row delete: the vector table is virtual, so no foreign key reaches it.
 */
export type DeleteMemoryVector = (db: Database, memoryId: number) => undefined;

/** Tells the embedding worker that a memory's content changed. Never awaited. */
export type WakeEmbeddingWorker = () => void;

export interface MemoryToolBackendDeps {
    /** Called after commit by an identity-layer create, update of content or tags, tag change or delete. */
    readonly onIdentityWrite?:     () => void
    /** The current time; the real clock when absent. */
    readonly now?:                 () => Date
    /** Without it, no vector statement runs. */
    readonly deleteMemoryVector?:  DeleteMemoryVector
    /** Called after commit by every write that changes content. */
    readonly wakeEmbeddingWorker?: WakeEmbeddingWorker
}

/** The tag change the `updateTags` tool asks for. Tags compare lower-cased. */
export interface UpdateTagsInput {
    readonly addTags?:    readonly string[]
    readonly removeTags?: readonly string[]
}

/** The memory's tags before and after {@link MemoryToolBackend.updateTags}, lower-case. */
export interface UpdateTagsResult {
    readonly before: Set<string>
    readonly after:  Set<string>
}

/**
 * A `memories` row as {@link MEMORY_ROW_COLUMNS} selects it.
 * @internal
 */
export interface MemoryRow {
    id:               number
    path:             string
    content:          string
    content_type:     string
    metadata:         string
    access_count:     number
    last_accessed_at: string | null
    created_at:       string
    updated_at:       string
    expires_at:       number | null
}

/**
 * The select list that yields a {@link MemoryRow}.
 * @internal
 */
export const MEMORY_ROW_COLUMNS = 'id, path, content, content_type, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at';

/**
 * The `memories` condition that a row has not expired, bound as `{ nowSeconds }` (see {@link epochSecondsOf}).
 * @internal
 */
export const NOT_EXPIRED_SQL = '(expires_at IS NULL OR expires_at > $nowSeconds)';

/**
 * A time as whole epoch seconds, floored: the unit of `expires_at`.
 * @internal
 */
export function epochSecondsOf(date: Date): number {
    return Math.floor(date.getTime() / 1000);
}

interface AccessColumns {
    readonly access_count:     number
    readonly last_accessed_at: string | null
}

const NEVER_ACCESSED: AccessColumns = { access_count: 0, last_accessed_at: null };

/** The caller metadata that is stored: everything but the two keys the access columns own. */
function withoutAccessKeys(metadata: Record<string, unknown>): Record<string, unknown> {
    const { accessCount: _accessCount, lastAccessed: _lastAccessed, ...stored } = metadata;
    return stored;
}

/** Stored metadata plus the access keys the columns imply: `accessCount` and `lastAccessed` when set, never stored in `metadata` itself. */
function withAccessStats(metadata: Record<string, unknown>, access: AccessColumns): Record<string, unknown> {
    if(access.last_accessed_at !== null) {
        return { ...metadata, accessCount: access.access_count, lastAccessed: access.last_accessed_at };
    }
    // Stryker disable next-line llm: the memories table declares CHECK (access_count >= 0), so a stored count is never negative and `!== 0` and `> 0` agree.
    if(access.access_count !== 0) {
        return { ...metadata, accessCount: access.access_count };
    }
    return metadata;
}

/** The domain value of a validated item whose metadata holds no access keys. */
function domainItem(data: MemoryToolItemData, access: AccessColumns, tags: Set<string>): MemoryToolItemData {
    const item: MemoryToolItemData = {
        ...data,
        metadata: withAccessStats(data.metadata, access),
    };
    return tags.size > 0 ? { ...item, tags } : item;
}

/** Validates a candidate item before it is written. */
function validateItem(candidate: Record<string, unknown>): MemoryToolItemData {
    const result = memoryToolItemSchema.safeParse(candidate);
    if(!result.success) {
        throw new ValidationError(result.error.issues);
    }
    return result.data;
}

/** Parses the stored metadata text; text that is not JSON becomes `null`, which validation rejects. */
function parseMetadata(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch{
        return null;
    }
}

/**
 * The domain value of a validated item as a later read finds it: metadata comes from the stored
 * JSON text, so values JSON changes (`undefined` in an array, a `Date`) read the same either way.
 */
function storedItem(data: MemoryToolItemData, metadataText: string, access: AccessColumns, tags: Set<string>): MemoryToolItemData {
    return domainItem(validateItem({ ...data, metadata: parseMetadata(metadataText) }), access, tags);
}

/** Tag rows of the given memories, read in one statement, each memory's tags in tag order. */
function readTagsByMemoryId(db: Database, memoryIds: readonly number[]): Map<number, Set<string>> {
    const rows = db.query<{ memory_id: number, tag: string }, { ids: string }>(
        'SELECT memory_id, tag FROM memory_tags WHERE memory_id IN (SELECT value FROM json_each($ids)) ORDER BY memory_id, tag'
    ).all({ ids: JSON.stringify(memoryIds) });
    const tagsById = new Map<number, Set<string>>();
    for(const row of rows) {
        const tags = tagsById.get(row.memory_id) ?? new Set<string>();
        tags.add(row.tag);
        tagsById.set(row.memory_id, tags);
    }
    return tagsById;
}

/** One row as a domain item, or undefined (logged) when it fails validation. */
function memoryFromRow(row: MemoryRow, tags: Set<string>): MemoryToolItemData | undefined {
    const result = memoryToolItemSchema.safeParse({
        path:        row.path,
        content:     row.content,
        contentType: row.content_type,
        metadata:    parseMetadata(row.metadata),
        createdAt:   row.created_at,
        updatedAt:   row.updated_at,
    });
    if(!result.success) {
        logger.warn({ path: row.path, issues: result.error.issues }, 'MemoryToolBackend: stored row failed schema validation, skipping');
        return undefined;
    }
    return domainItem(result.data, row, tags);
}

/**
 * Rows as domain items, in row order, with their tags read in one batch; a row that fails
 * validation is logged and left out.
 * @internal
 */
export function memoriesFromRows(db: Database, rows: readonly MemoryRow[]): MemoryToolItemData[] {
    const tagsById = readTagsByMemoryId(db, rows.map(row => row.id));
    return rows.flatMap((row) => {
        const item = memoryFromRow(row, tagsById.get(row.id) ?? new Set<string>());
        return item === undefined ? [] : [item];
    });
}

const memoryQuerySource: MemoryQuerySource = {
    columns:      MEMORY_ROW_COLUMNS,
    notExpired:   NOT_EXPIRED_SQL,
    epochSeconds: epochSecondsOf,
    hydrate:      memoriesFromRows,
};

function isIdentity(path: MemoryPath): boolean {
    return classifyMemoryPath(path).namespace === 'identity';
}

/** Replaces a memory's tag rows with `tags` (already lower-case). */
function replaceTags(db: Database, path: MemoryPath, tags: Set<string>): void {
    db.query('DELETE FROM memory_tags WHERE memory_id = (SELECT id FROM memories WHERE path = $path)').run({ path });
    db.query('INSERT INTO memory_tags (tag, memory_id) SELECT value, (SELECT id FROM memories WHERE path = $path) FROM json_each($tags)')
        .run({ path, tags: JSON.stringify([...tags]) });
}

/**
 * Writes a memory afresh, inside the caller's transaction: inserts it, or over an existing (or
 * expired) row at the path replaces every writable column and the tags and resets the access
 * counters. Returns the item as a later read finds it.
 */
function writeFresh(db: Database, data: MemoryToolItemData, metadataText: string, tags: Set<string>, expiresAt: number | null): MemoryToolItemData {
    const pathError = memoryPathControlError(data.path);
    if(pathError !== undefined) {
        throw new ValidationError([{ path: ['path'], message: pathError }]);
    }
    db.query(`
        INSERT INTO memories (path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at)
        VALUES ($path, $content, $contentType, $contentHash, $metadata, 0, NULL, $createdAt, $updatedAt, $expiresAt)
        ON CONFLICT(path) DO UPDATE SET
            content = excluded.content, content_type = excluded.content_type, content_hash = excluded.content_hash,
            metadata = excluded.metadata, access_count = 0, last_accessed_at = NULL,
            created_at = excluded.created_at, updated_at = excluded.updated_at, expires_at = excluded.expires_at
    `).run({
        path:        data.path,
        content:     data.content,
        contentType: data.contentType,
        contentHash: contentHash(data.path, data.content),
        metadata:    metadataText,
        createdAt:   data.createdAt,
        updatedAt:   data.updatedAt,
        expiresAt,
    });
    replaceTags(db, data.path, tags);
    return storedItem(data, metadataText, NEVER_ACCESSED, tags);
}

/**
 * What a restore did to the memory at the revision's path:
 * - `recreated`: no live memory was there, so a fresh one was created from the revision;
 * - `replaced`: a live memory was there and its content or content type differed, so the displaced
 *   text was recorded as a new revision;
 * - `unchanged-content`: a live memory was there with the same content and content type, so only its
 *   tags and `updatedAt` were written and no revision was recorded.
 */
export type RestoreRevisionOutcome = 'recreated' | 'replaced' | 'unchanged-content';

/** What {@link MemoryToolBackend.restoreRevision} returns: the memory as stored, and what the restore did. */
export interface RestoredRevision {
    readonly item:    MemoryToolItemData
    readonly outcome: RestoreRevisionOutcome
}

/** What a restore wrote: the result, and whether the content is new to the embedding worker. */
interface RestoreWrite extends RestoredRevision {
    readonly contentChanged: boolean
}

/** Restores a revision where no live memory sits: a fresh create of its content, content type, tags and metadata. */
function recreate(db: Database, revision: MemoryRevision, now: string): RestoreWrite {
    const data = validateItem({
        path:        revision.path,
        content:     revision.content,
        contentType: revision.contentType,
        metadata:    revision.metadata,
        createdAt:   now,
        updatedAt:   now,
    });
    const metadataText = JSON.stringify(withoutAccessKeys(data.metadata));
    return { item: writeFresh(db, data, metadataText, revision.tags, null), outcome: 'recreated', contentChanged: true };
}

/** Restores a revision over a live row: its content, content type and tags, with the row's created time, counters, metadata and expiry kept. */
function replaceLive(db: Database, revision: MemoryRevision, live: MemoryRow, now: string): RestoreWrite {
    const data = validateItem({
        path:        revision.path,
        content:     revision.content,
        contentType: revision.contentType,
        metadata:    parseMetadata(live.metadata),
        createdAt:   live.created_at,
        updatedAt:   now,
    });
    db.query('UPDATE memories SET content = $content, content_type = $contentType, content_hash = $contentHash, updated_at = $updatedAt WHERE id = $id').run({
        id:          live.id,
        content:     data.content,
        contentType: data.contentType,
        contentHash: contentHash(data.path, data.content),
        updatedAt:   data.updatedAt,
    });
    replaceTags(db, data.path, revision.tags);
    const contentChanged = data.content !== live.content;
    // The capture trigger records the displaced row exactly when the content or the content type changes.
    const outcome = contentChanged || data.contentType !== live.content_type ? 'replaced' : 'unchanged-content';
    return { item: storedItem(data, live.metadata, live, revision.tags), outcome, contentChanged };
}

/** A live row and its domain value (undefined when the row fails validation). */
interface LiveMemory {
    readonly row:  MemoryRow
    readonly item: MemoryToolItemData | undefined
}

/**
 * The memory store's backend on SQLite.
 */
export class MemoryToolBackend {
    private readonly onIdentityWrite:     (() => void) | undefined;
    private readonly now:                 () => Date;
    private readonly deleteMemoryVector:  DeleteMemoryVector | undefined;
    private readonly wakeEmbeddingWorker: WakeEmbeddingWorker | undefined;

    constructor(private readonly db: Database, deps: MemoryToolBackendDeps = {}) {
        this.onIdentityWrite     = deps.onIdentityWrite;
        this.now                 = deps.now ?? (() => new Date());
        this.deleteMemoryVector  = deps.deleteMemoryVector;
        this.wakeEmbeddingWorker = deps.wakeEmbeddingWorker;
    }

    /** The row at `path` unless absent or expired at `now`. */
    private readLiveRow(path: MemoryPath, now: Date): MemoryRow | undefined {
        return this.db.query<MemoryRow, { path: string, nowSeconds: number }>(
            `SELECT ${MEMORY_ROW_COLUMNS} FROM memories WHERE path = $path AND ${NOT_EXPIRED_SQL}`
        ).get({ path, nowSeconds: epochSecondsOf(now) }) ?? undefined;
    }

    /** The row at `path` unless absent or expired at `now`, with its domain value. */
    private readLive(path: MemoryPath, now: Date): LiveMemory | undefined {
        const row = this.readLiveRow(path, now);
        if(row === undefined) {
            return undefined;
        }
        return { row, item: memoriesFromRows(this.db, [row])[0] };
    }

    /** Wakes the embedding worker after a commit that changed content; a failure is logged, never thrown. */
    private wake(path: MemoryPath): void {
        try {
            this.wakeEmbeddingWorker?.();
        } catch (error) {
            logger.warn({ error, path }, 'MemoryToolBackend: waking the embedding worker failed, ignoring');
        }
    }

    /** Writes a memory, replacing every writable column, the tags and the access counters of an existing (or expired) row at the path. */
    async create(input: CreateMemoryToolItemInput): Promise<MemoryToolItemData> {
        const now = this.now().toISOString();
        const data = validateItem({
            path:        input.path,
            content:     input.content,
            contentType: input.contentType,
            metadata:    input.metadata,
            createdAt:   now,
            updatedAt:   now,
        });
        const metadataText = JSON.stringify(withoutAccessKeys(data.metadata));
        const tags = normalizeTags(input.tags);

        const item = immediateTransaction(this.db, () => writeFresh(this.db, data, metadataText, tags, input.ttl ?? null));

        this.wake(data.path);
        if(isIdentity(data.path)) {
            this.onIdentityWrite?.();
        }
        return item;
    }

    /** The memory at `path`, or undefined when absent, expired or unreadable. */
    async get(path: MemoryPath): Promise<MemoryToolItemData | undefined> {
        return this.readLive(path, this.now())?.item;
    }

    /** The live memories directly in `directoryPath`, oldest created first. */
    async list(directoryPath: string): Promise<{ items: MemoryToolItemData[] }> {
        return { items: listDirectory(this.db, this.now(), memoryQuerySource, directoryPath) };
    }

    /** The live memories of `layer` at any depth, newest `updatedAt` first: the newest `limit`, or all of them. */
    async listByLayer(layer: LayerName, options?: { limit?: number }): Promise<{ items: MemoryToolItemData[] }> {
        return { items: listByLayer(this.db, this.now(), memoryQuerySource, layer, options?.limit) };
    }

    /**
     * The immediate child directories of `directoryPath` that hold a live memory below them within the date
     * window, by name, each with its memory count (at any depth) and latest `updatedAt`. Paths carry no trailing slash.
     */
    async listSubdirectories(directoryPath: string, options?: ListOptions): Promise<SubdirectorySummary[]> {
        return listSubdirectories(this.db, this.now(), memoryQuerySource, directoryPath, options);
    }

    /**
     * The live memories directly in `directoryPath` (or at any depth below it with `recursive`), within the
     * date window, newest `updatedAt` first. A direct listing carries the `total` across pages.
     */
    async listMemoriesIn(directoryPath: string, options?: DirectoryListOptions): Promise<DirectoryListing> {
        return listMemoriesIn(this.db, this.now(), memoryQuerySource, directoryPath, options);
    }

    async searchByTimeRange(startTime: string, endTime: string, layer?: LayerName, options?: { limit?: number }): Promise<MemoryToolItemData[]> {
        return searchByTimeRange(this.db, this.now(), memoryQuerySource, startTime, endTime, layer, options?.limit);
    }

    async searchSince(startTime: string, layer?: LayerName, options?: { limit?: number }): Promise<MemoryToolItemData[]> {
        return searchByTimeRange(this.db, this.now(), memoryQuerySource, startTime, undefined, layer, options?.limit);
    }

    async getStateItemsScored(options?: { maxItems?: number, now?: Date }): Promise<ScoredMemoryItem[]> {
        return getStateItemsScored(this.db, this.now(), memoryQuerySource, options);
    }

    async searchByTags(tags: Set<string>, layer?: IndexLayer, options?: ListOptions): Promise<ListResult<TagSearchItem>> {
        return searchByTags(this.db, this.now(), memoryQuerySource, tags, layer, options);
    }

    async listTagCounts(): Promise<{ tag: string, count: number }[]> {
        return listTagCounts(this.db);
    }

    /**
     * Changes the given fields of a live memory; `ItemNotFoundError` when absent or expired. The
     * expiry is carried forward unless given, an empty tag set clears the tags, and the access
     * counters are kept.
     */
    async update(path: MemoryPath, input: UpdateMemoryToolItemInput): Promise<MemoryToolItemData> {
        const { item, contentChanged } = immediateTransaction(this.db, () => {
            // Sampled once the write lock is held, so liveness is judged at the time the write applies.
            const now = this.now();
            const live = this.readLive(path, now);
            if(live?.item === undefined) {
                throw new ItemNotFoundError(path);
            }
            const current = live.item;
            const data = validateItem({
                path:        current.path,
                content:     input.content ?? current.content,
                contentType: current.contentType,
                createdAt:   current.createdAt,
                metadata:    input.metadata ?? current.metadata,
                updatedAt:   input.preserveUpdatedAt ? current.updatedAt : now.toISOString(),
            });
            const metadataText = JSON.stringify(withoutAccessKeys(data.metadata));
            const tags = input.tags === undefined ? current.tags ?? new Set<string>() : normalizeTags(input.tags);

            this.db.query(`
                UPDATE memories SET content = $content, content_hash = $contentHash, metadata = $metadata, updated_at = $updatedAt, expires_at = $expiresAt
                WHERE id = $id
            `).run({
                id:          live.row.id,
                content:     data.content,
                contentHash: contentHash(path, data.content),
                metadata:    metadataText,
                updatedAt:   data.updatedAt,
                expiresAt:   input.ttl ?? live.row.expires_at,
            });
            if(input.tags !== undefined) {
                replaceTags(this.db, path, tags);
            }
            // Stryker disable next-line llm: current is memoryFromRow(live.row), whose content is live.row.content passed through a z.string() with no transform, so the two operands are the same string.
            return { item: storedItem(data, metadataText, live.row, tags), contentChanged: data.content !== current.content };
        });

        if(contentChanged) {
            this.wake(path);
        }
        // Metadata-only updates skip the identity reload: only content and tags reach the rendered identity.
        if((input.content !== undefined || input.tags !== undefined) && isIdentity(path)) {
            this.onIdentityWrite?.();
        }
        return item;
    }

    /**
     * Deletes the memory at `path` with its tags and its vector row, expired or not; returns the
     * prior item, or undefined when absent, expired or unreadable.
     */
    async delete(path: MemoryPath): Promise<MemoryToolItemData | undefined> {
        const deleted = immediateTransaction(this.db, () => {
            // Sampled once the write lock is held, so liveness is judged at the time the delete applies.
            const nowSeconds = epochSecondsOf(this.now());
            const row = this.db.query<MemoryRow & { live: number }, { path: string, nowSeconds: number }>(
                `SELECT ${MEMORY_ROW_COLUMNS}, ${NOT_EXPIRED_SQL} AS live FROM memories WHERE path = $path`
            ).get({ path, nowSeconds });
            if(row === null) {
                return undefined;
            }
            const prior = row.live === 1 ? memoriesFromRows(this.db, [row])[0] : undefined;
            this.deleteMemoryVector?.(this.db, row.id);
            this.db.query('DELETE FROM memories WHERE id = $id').run({ id: row.id });
            return prior;
        });

        if(isIdentity(path)) {
            this.onIdentityWrite?.();
        }
        return deleted;
    }

    /**
     * Puts the memory a revision recorded back, in one transaction; `ItemNotFoundError` when there is
     * no such revision. Whether it was recorded by an update or a delete makes no difference. Over a
     * live memory at the revision's path it replaces the content, content type and tags and stamps
     * `updatedAt`, keeping the live created time, access counters, metadata and expiry; the displaced
     * text is recorded as a revision in turn. With no live memory there (absent, or expired and not
     * yet pruned) it creates one exactly as `create` does, with the revision's content, content
     * type, tags and metadata. Returns the memory as stored and what the restore did (see
     * {@link RestoreRevisionOutcome}).
     */
    async restoreRevision(id: number): Promise<RestoredRevision> {
        const { item, outcome, contentChanged } = immediateTransaction(this.db, () => {
            const revision = getRevision(this.db, id);
            if(revision === undefined) {
                throw new ItemNotFoundError(`revision ${id}`);
            }
            // Sampled once the write lock is held, so liveness is judged at the time the restore applies.
            const now = this.now();
            const live = this.readLiveRow(revision.path, now);
            return live === undefined ? recreate(this.db, revision, now.toISOString()) : replaceLive(this.db, revision, live, now.toISOString());
        });

        if(contentChanged) {
            this.wake(item.path);
        }
        if(isIdentity(item.path)) {
            this.onIdentityWrite?.();
        }
        return { item, outcome };
    }

    /** Counts one access per listed path (a path listed twice counts twice) and stamps its last access, never its `updatedAt`; absent or expired paths are skipped. */
    async recordMemoryAccess(paths: MemoryPath[], now: Date): Promise<void> {
        const timestamp = now.toISOString();
        const nowSeconds = epochSecondsOf(now);
        const skipped = immediateTransaction(this.db, () => {
            const record = this.db.query<never, { path: string, now: string, nowSeconds: number }>(
                `UPDATE memories SET access_count = access_count + 1, last_accessed_at = $now WHERE path = $path AND ${NOT_EXPIRED_SQL}`
            );
            return paths.filter(path => record.run({ path, now: timestamp, nowSeconds }).changes === 0);
        });
        for(const path of skipped) {
            logger.debug({ path, msg: 'Memory access skipped: item no longer exists' });
        }
    }

    /**
     * Adds then removes tags on a live memory in one transaction, comparing lower-cased, and keeps
     * its updatedAt; returns the tags before and after, or undefined when absent or expired.
     */
    async updateTags(path: MemoryPath, change: UpdateTagsInput): Promise<UpdateTagsResult | undefined> {
        const result = immediateTransaction(this.db, () => {
            // Sampled once the write lock is held, so liveness is judged at the time the change applies.
            const current = this.readLive(path, this.now())?.item;
            if(current === undefined) {
                return undefined;
            }
            const before = current.tags ?? new Set<string>();
            const after = new Set([...before, ...normalizeTags(new Set(change.addTags))]);
            for(const tag of normalizeTags(new Set(change.removeTags))) {
                after.delete(tag);
            }
            replaceTags(this.db, path, after);
            return { before, after };
        });

        if(result !== undefined && isIdentity(path)) {
            this.onIdentityWrite?.();
        }
        return result;
    }
}

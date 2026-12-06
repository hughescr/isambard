import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { createEpochSeconds, type EpochSeconds } from '../expiry';
import type { MemoryRow, epochSecondsOf, memoriesFromRows } from './backend';
import { sigmoidScore } from './sigmoid';
import { generateContentPreview, normalizeTags } from './tags';
import {
    createLayerName,
    decodeMemoryAccessStats,
    LAYER_NAMES,
    memoryToolItemSchema,
    type DirectoryListing,
    type DirectoryListOptions,
    type IndexLayer,
    type LayerName,
    type ListOptions,
    type ListResult,
    type MemoryToolItemData,
    type ScoredMemoryItem,
    type SubdirectorySummary
} from './types';
import { ValidationError } from '@/errors';

/** One tag-search hit: the memory's path, layer, updatedAt, tags and content preview, read by a join. */
export interface TagSearchItem {
    memoryPath:     string
    layer:          string
    updatedAt:      string
    tags:           Set<string>
    contentPreview: string
    TTL?:           EpochSeconds
}

/** The façade supplies its shared row helpers without a runtime import cycle. @internal */
export interface MemoryQuerySource {
    readonly columns:      string
    readonly notExpired:   string
    readonly epochSeconds: typeof epochSecondsOf
    readonly hydrate:      typeof memoriesFromRows
}

/**
 * A cursor is `[...scope, ...position]`: the scope names the listing it belongs to (so a cursor
 * from another directory, layer, filter or date window starts over instead of skipping rows), the
 * position is the sort key of the last row returned. Timestamp keys are stored as text; a cursor
 * must be able to advance past even a row whose timestamp failed domain validation and was
 * skipped when building the result items.
 */
type CursorPart = string | number | null;
const cursorParts = z.array(z.union([z.string(), z.number(), z.null()]));
const rowId = z.int().positive();
const timestampPosition = z.tuple([z.string(), rowId]);
const pathPosition = z.tuple([z.string()]);

function parseJson(text: string): unknown {
    // Stryker disable next-line BlockStatement: an unreadable cursor and a cursor the schema rejects are the same restart; an emptied catch falls through to the same undefined.
    try { return JSON.parse(text); } catch{ return undefined; } // eslint-disable-line @stylistic/max-statements-per-line -- one line so the Stryker next-line directive covers the catch block
}

function decodeCursor<T extends readonly CursorPart[]>(cursor: string | undefined, scope: readonly CursorPart[], position: z.ZodType<T>): T | undefined {
    if(cursor === undefined) {
        return undefined;
    }
    // Stryker disable next-line llm: Bun's 'base64' and 'base64url' decoders both accept either alphabet, padded or not (checked over 200,000 random strings), so they decode every cursor to the same bytes; the re-encode check below is what fixes the accepted spelling.
    const text = Buffer.from(cursor, 'base64url').toString();
    // Buffer's decoder accepts junk, padding, the regular base64 alphabet and invalid UTF-8. Only the
    // canonical encoding produced here re-encodes to itself, so a malformed cursor starts a new listing.
    if(Buffer.from(text).toString('base64url') !== cursor) {
        return undefined;
    }
    const parts = cursorParts.safeParse(parseJson(text)).data;
    if(parts === undefined || scope.some((part, index) => parts[index] !== part)) {
        return undefined;
    }
    return position.safeParse(parts.slice(scope.length)).data;
}

/** A LIMIT no table reaches, for an unlimited query. */
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

/** Fetch one extra row to distinguish exactly one full page from a page with a successor. */
function pageLimit(limit: number | undefined): number {
    if(!limit) {
        // Stryker disable next-line LlmArithmetic: NO_LIMIT is already Number.MAX_SAFE_INTEGER, far above the row count of any table, so a LIMIT one larger or smaller returns the same rows and SQLite binds both.
        return NO_LIMIT;
    }
    return limit + 1;
}

function page<T, Item>(rows: T[], limit: number | undefined, keyOf: (row: T) => readonly CursorPart[], read: (rows: T[]) => Item[]): ListResult<Item> {
    if(limit && rows.length > limit) {
        rows.pop();
        const cursor = keyOf(rows[limit - 1]!);
        return { items: read(rows), nextCursor: Buffer.from(JSON.stringify(cursor)).toString('base64url') };
    }
    return { items: read(rows) };
}

const MIN_DATE = '1970-01-01T00:00:00.000Z';
const MAX_DATE = '9999-12-31T23:59:59.999Z';

/** The date window applies only when a bound was given; bound unconditionally, as `$bounded`, `$start`, `$end`. */
const DATE_WINDOW_SQL = '($unbounded OR updated_at BETWEEN $start AND $end)';

function dateBindings(options: ListOptions | undefined): { unbounded: boolean, start: string, end: string } {
    return {
        unbounded: options?.startDate === undefined && options?.endDate === undefined,
        start:     options?.startDate ?? MIN_DATE,
        end:       options?.endDate ?? MAX_DATE,
    };
}

/** Direct children only; creation order is global, not local to each page. @internal */
export function listDirectory(db: Database, now: Date, source: MemoryQuerySource, dir: string, options?: ListOptions): ListResult<MemoryToolItemData> {
    const scope = ['dir', dir];
    const cursor = decodeCursor(options?.cursor, scope, timestampPosition);
    const rows = db.query<MemoryRow, Record<string, string | number | boolean | null>>(`
        SELECT ${source.columns} FROM memories
        WHERE dir = $dir AND ${source.notExpired}
          AND ($timestamp IS NULL OR (created_at, id) > ($timestamp, $id))
        ORDER BY created_at, id
        LIMIT $limit
    `).all({ dir, nowSeconds: source.epochSeconds(now), limit: pageLimit(options?.limit), timestamp: cursor?.[0] ?? null, id: cursor?.[1] ?? null });
    return page(rows, options?.limit, row => [...scope, row.created_at, row.id], selected => source.hydrate(db, selected));
}

/** All paths in the namespace, including nested paths, newest first. @internal */
export function listByLayer(db: Database, now: Date, source: MemoryQuerySource, layer: LayerName, options?: ListOptions): ListResult<MemoryToolItemData> {
    const scope = ['layer', layer, options?.startDate ?? null, options?.endDate ?? null];
    const cursor = decodeCursor(options?.cursor, scope, timestampPosition);
    const rows = db.query<MemoryRow, Record<string, string | number | boolean | null>>(`
        SELECT ${source.columns} FROM memories
        WHERE namespace = $layer AND ${source.notExpired}
          AND ${DATE_WINDOW_SQL}
          AND ($timestamp IS NULL OR (updated_at, id) < ($timestamp, $id))
        ORDER BY updated_at DESC, id DESC
        LIMIT $limit
    `).all({
        layer, nowSeconds: source.epochSeconds(now), limit: pageLimit(options?.limit), ...dateBindings(options), timestamp: cursor?.[0] ?? null, id: cursor?.[1] ?? null,
    });
    return page(rows, options?.limit, row => [...scope, row.updated_at, row.id], selected => source.hydrate(db, selected));
}

/**
 * The path prefix of every memory below `dir`, and the first string after all strings with that prefix
 * (`/` is the character just below `0`). Stored `dir` and `path` values are compared against this range,
 * never against a pattern, so no character of `dir` is special. The root `/` is the prefix of every path.
 */
function descendantRange(dir: string): { prefix: string, upper: string } {
    const base = dir === '/' ? '' : dir;
    return { prefix: `${base}/`, upper: `${base}0` };
}

interface SubdirectoryRow {
    name:   string
    count:  number
    latest: string
}

/**
 * The immediate child directories of `dir` that hold at least one live memory below them within the
 * date window, by name: how many such memories (at any depth) and the latest `updated_at` among them.
 * Candidate rows are a range of the `memories_dir` index; a memory directly in `dir` belongs to no child.
 * @internal
 */
export function listSubdirectories(db: Database, now: Date, source: MemoryQuerySource, dir: string, options?: ListOptions): SubdirectorySummary[] {
    const { prefix, upper } = descendantRange(dir);
    const rows = db.query<SubdirectoryRow, Record<string, string | number | boolean | null>>(`
        WITH below AS (
            SELECT substr(dir, length($prefix) + 1) AS rest, updated_at FROM memories
            WHERE dir > $prefix AND dir < $upper AND ${source.notExpired}
              AND ${DATE_WINDOW_SQL}
        ), named AS (
            SELECT CASE WHEN instr(rest, '/') = 0 THEN rest ELSE substr(rest, 1, instr(rest, '/') - 1) END AS name, updated_at
            FROM below
        )
        SELECT name, count(*) AS count, max(updated_at) AS latest FROM named GROUP BY name ORDER BY name
    `).all({ prefix, upper, nowSeconds: source.epochSeconds(now), ...dateBindings(options) });
    return rows.map(row => ({ path: `${prefix}${row.name}`, count: row.count, latestUpdatedAt: row.latest }));
}

interface DirectoryMemoryRow {
    id:         number
    path:       string
    updated_at: string
}

/** A directory listing's cursor scope: its directory, mode and date window, so a cursor from any other listing starts over. */
function directoryScope(dir: string, recursive: boolean, options: ListOptions | undefined): CursorPart[] {
    return ['in', dir, recursive ? 'below' : 'direct', options?.startDate ?? null, options?.endDate ?? null];
}

/** The condition and its bound values that select the memories directly in `dir`, or at any depth below it. */
function directoryPlace(dir: string, recursive: boolean): { place: string, placement: Record<string, string> } {
    return recursive
        ? { place: 'path >= $prefix AND path < $upper', placement: descendantRange(dir) }
        : { place: 'dir = $dir', placement: { dir } };
}

/**
 * The live memories directly in `dir`, or with `options.recursive` at any depth below it, within the date
 * window and newest `updated_at` first (newest id first among equals). A direct listing reads the
 * `memories_dir` index and reports `total`, the number of such memories across all pages; a recursive one
 * reads a range of the unique `path` index and reports no total. Rows are paths and update times only.
 * @internal
 */
export function listMemoriesIn(db: Database, now: Date, source: MemoryQuerySource, dir: string, options?: DirectoryListOptions): DirectoryListing {
    const recursive = options?.recursive ?? false;
    const scope = directoryScope(dir, recursive, options);
    const cursor = decodeCursor(options?.cursor, scope, timestampPosition);
    const { place, placement } = directoryPlace(dir, recursive);
    const rows = db.query<DirectoryMemoryRow, Record<string, string | number | boolean | null>>(`
        SELECT id, path, updated_at FROM memories
        WHERE ${place} AND ${source.notExpired}
          AND ${DATE_WINDOW_SQL}
          AND ($timestamp IS NULL OR (updated_at, id) < ($timestamp, $id))
        ORDER BY updated_at DESC, id DESC
        LIMIT $limit
    `).all({
        ...placement,
        nowSeconds: source.epochSeconds(now),
        // Stryker disable next-line LlmNullish: pageLimit treats an absent limit and a limit of 0 alike (both falsy mean no limit), so `?? 0` cannot change the result.
        limit:      pageLimit(options?.limit),
        ...dateBindings(options),
        timestamp:  cursor?.[0] ?? null,
        id:         cursor?.[1] ?? null,
    });
    const listing = page(rows, options?.limit, row => [...scope, row.updated_at, row.id], selected => selected.map(row => ({ path: row.path, updatedAt: row.updated_at })));
    return recursive ? listing : { ...listing, total: countDirectMemories(db, now, source, dir, options) };
}

/** How many live memories lie directly in `dir` within the date window. */
function countDirectMemories(db: Database, now: Date, source: MemoryQuerySource, dir: string, options: ListOptions | undefined): number {
    return db.query<{ total: number }, Record<string, string | number | boolean | null>>(`
        SELECT count(*) AS total FROM memories
        WHERE dir = $dir AND ${source.notExpired}
          AND ${DATE_WINDOW_SQL}
    `).get({ dir, nowSeconds: source.epochSeconds(now), ...dateBindings(options) })!.total; // an aggregate without GROUP BY always returns one row
}

/** Selects the newest memory rows across the requested layers in one query, then reverses them. @internal */
export function searchByTimeRange(
    db: Database,
    now: Date,
    source: MemoryQuerySource,
    start: string,
    end: string | undefined,
    layer: LayerName | undefined,
    limit: number | undefined
): MemoryToolItemData[] {
    const namespaces = JSON.stringify(layer === undefined ? LAYER_NAMES : [layer]);
    const rowLimit = limit === undefined || limit === 0 ? NO_LIMIT : limit;
    const rows = db.query<MemoryRow, Record<string, string | number | boolean | null>>(`
        SELECT ${source.columns} FROM memories
        WHERE namespace IN (SELECT value FROM json_each($namespaces)) AND ${source.notExpired}
          AND updated_at >= $start
          AND ($end IS NULL OR updated_at <= $end)
        ORDER BY updated_at DESC, id DESC
        LIMIT $limit
    `).all({ namespaces, nowSeconds: source.epochSeconds(now), start, end: end ?? null, limit: rowLimit });
    return source.hydrate(db, rows).toReversed();
}

const STATE = createLayerName('state');
const DEFAULT_MAX_STATE_ITEMS = 50;
const updatedAtSchema = memoryToolItemSchema.shape.updatedAt;

/** What scoring needs of a state row: no body, no tags. */
interface ScoringRow {
    id:               number
    access_count:     number
    last_accessed_at: string | null
    updated_at:       string
}

interface RankedCandidate {
    id:    number
    score: number
}

/**
 * Every candidate by descending score; ties keep row order. A row whose `updated_at` is not a valid
 * timestamp cannot become an item, so it is never ranked.
 */
function rankStateRows(rows: readonly ScoringRow[], nowMs: number): RankedCandidate[] {
    return rows.flatMap((row) => {
        if(!updatedAtSchema.safeParse(row.updated_at).success) {
            return [];
        }
        const { accessCount, lastAccessedAt } = decodeMemoryAccessStats(row.access_count, row.last_accessed_at, row.updated_at);
        const lastTouchedMs = Math.max(Date.parse(lastAccessedAt), Date.parse(row.updated_at));
        return [{ id: row.id, score: sigmoidScore(accessCount, nowMs - lastTouchedMs) }];
    }).toSorted((a, b) => b.score - a.score);
}

/** The candidates' rows, read and hydrated in two batched statements, in the candidates' order; a row that is gone or fails validation is left out. */
function loadCandidates(db: Database, source: MemoryQuerySource, candidates: readonly RankedCandidate[]): ScoredMemoryItem[] {
    const rows = db.query<MemoryRow, { ids: string }>(
        `SELECT ${source.columns} FROM memories WHERE id IN (SELECT value FROM json_each($ids))`
    ).all({ ids: JSON.stringify(candidates.map(({ id }) => id)) });
    const rowById = new Map(rows.map(row => [row.id, row]));
    const found = candidates.flatMap(({ id, score }) => {
        const row = rowById.get(id);
        // Stryker disable next-line llm: score comes from RankedCandidate.score, a number, so `score === undefined` is never true and only the row check can decide.
        return row === undefined ? [] : [{ row, score }];
    });
    const itemByPath = new Map<string, MemoryToolItemData>(source.hydrate(db, found.map(({ row }) => row)).map(item => [item.path, item]));
    return found.flatMap(({ row, score }) => {
        const item = itemByPath.get(row.path);
        return item === undefined ? [] : [{ item, score }];
    });
}

/**
 * Scores every live state memory from compact rows and returns the best `maxItems` (default 50),
 * best first; ties keep their order in the layer listing. A memory's recency is measured from the
 * later of its last access and its `updatedAt`, so an edit counts as recent as much as a read does,
 * and a never-read memory is measured from `updatedAt`. Only the winners' bodies and tags are
 * loaded; a winner that fails validation or vanishes is replaced by the next-ranked candidate.
 * @throws {ValidationError} If `maxItems` is not a non-negative integer
 * @internal
 */
export function getStateItemsScored(db: Database, now: Date, source: MemoryQuerySource, options?: { maxItems?: number, now?: Date }): ScoredMemoryItem[] {
    const maxItems = options?.maxItems ?? DEFAULT_MAX_STATE_ITEMS;
    if(!Number.isInteger(maxItems) || maxItems < 0) {
        throw new ValidationError([{ path: ['maxItems'], message: `maxItems must be a non-negative integer, got ${maxItems}` }]);
    }
    if(maxItems === 0) {
        return [];
    }
    const rows = db.query<ScoringRow, { layer: string, nowSeconds: number }>(`
        SELECT id, access_count, last_accessed_at, updated_at FROM memories
        WHERE namespace = $layer AND ${source.notExpired}
        ORDER BY updated_at DESC, id DESC
    `).all({ layer: STATE, nowSeconds: source.epochSeconds(now) });
    const ranked = rankStateRows(rows, (options?.now ?? now).getTime());
    const winners: ScoredMemoryItem[] = [];
    let next = 0;
    while(winners.length < maxItems && next < ranked.length) {
        const wanted = maxItems - winners.length;
        winners.push(...loadCandidates(db, source, ranked.slice(next, next + wanted)));
        next += wanted;
    }
    return winners;
}

interface TagSearchRow {
    path:       string
    namespace:  string
    updated_at: string
    expires_at: number | null
    content:    string
    tags:       string
}

const tagArray = z.array(z.string());

function tagSearchItem(row: TagSearchRow): TagSearchItem {
    const item = {
        memoryPath:     row.path,
        layer:          row.namespace,
        updatedAt:      row.updated_at,
        contentPreview: generateContentPreview(row.content),
        // ast-grep-ignore: no-unwrapped-json-parse -- SQLite produced this valid JSON array from the non-null tag column in the same query.
        tags:           new Set(tagArray.parse(JSON.parse(row.tags))),
    };
    return row.expires_at === null ? item : { ...item, TTL: createEpochSeconds(row.expires_at) };
}

/** Pages the filtered matches, then joins all of each hit's tags within the same statement. @internal */
export function searchByTags(db: Database, now: Date, source: MemoryQuerySource, tags: Set<string>, layer?: IndexLayer, options?: ListOptions): ListResult<TagSearchItem> {
    // An empty request matches nothing: no memory has a tag group of size 0, so the query returns no rows.
    const normalized = normalizeTags(tags);
    const scope = ['tag', JSON.stringify([...normalized].toSorted((a, b) => a.localeCompare(b))), layer ?? null, options?.startDate ?? null, options?.endDate ?? null];
    const cursor = decodeCursor(options?.cursor, scope, pathPosition);
    const rows = db.query<TagSearchRow, Record<string, string | number | boolean | null>>(`
        WITH hits AS (
            SELECT id, path, namespace, updated_at, expires_at, content
            FROM memories
            WHERE ${source.notExpired}
              AND id IN (
                  SELECT memory_id FROM memory_tags
                  WHERE tag IN (SELECT value FROM json_each($tags))
                  GROUP BY memory_id
                  HAVING count(*) = $tagCount
              )
              AND ($layer IS NULL OR namespace = $layer)
              AND ${DATE_WINDOW_SQL}
              AND ($path IS NULL OR path > $path)
            ORDER BY path
            LIMIT $limit
        )
        SELECT hits.path, hits.namespace, hits.updated_at, hits.expires_at, hits.content,
               json_group_array(memory_tags.tag) AS tags
        FROM hits JOIN memory_tags ON memory_tags.memory_id = hits.id
        GROUP BY hits.id
        ORDER BY hits.path
    `).all({
        tags:       JSON.stringify([...normalized]),
        tagCount:   normalized.size,
        nowSeconds: source.epochSeconds(now),
        limit:      pageLimit(options?.limit),
        ...dateBindings(options),
        layer:      layer ?? null,
        path:       cursor?.[0] ?? null,
    });
    return page(
        rows,
        options?.limit,
        row => [...scope, row.path],
        // Stryker disable next-line LlmIdentifier: page passes this very `rows` array (after popping the extra row) to the read callback, so `selected` and `rows` are the same array.
        selected => selected.map(row => tagSearchItem(row))
    );
}

/** Exact permanent-memory counts, in the legacy locale order with binary order for ties. @internal */
export function listTagCounts(db: Database): { tag: string, count: number }[] {
    return db.query<{ tag: string, count: number }, []>(`
        SELECT tag, count(*) AS count
        FROM memory_tags JOIN memories ON memories.id = memory_tags.memory_id
        WHERE memories.expires_at IS NULL
        GROUP BY tag
        ORDER BY tag
    `).all().toSorted((a, b) => a.tag.localeCompare(b.tag));
}

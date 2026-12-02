import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { createEpochSeconds, type EpochSeconds } from '../expiry';
import { sigmoidScore } from './sigmoid';
import type { MemoryRow, epochSecondsOf, memoriesFromRows } from './sqlite-backend';
import { generateContentPreview, normalizeTags } from './tags';
import {
    createLayerName,
    decodeMemoryAccessStats,
    LAYER_NAMES,
    type IndexLayer,
    type LayerName,
    type ListOptions,
    type ListResult,
    type MemoryToolItemData,
    type ScoredMemoryItem
} from './types';

/** The joined tag-search preview, with no DynamoDB keys and no missing preview. */
export interface SqliteTagSearchItem {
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
    return limit ? limit + 1 : NO_LIMIT;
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

/** Legacy bounded candidate set and scoring; ties keep their order in the layer listing. @internal */
export function getStateItemsScored(db: Database, now: Date, source: MemoryQuerySource, options?: { maxItems?: number, now?: Date }): ScoredMemoryItem[] {
    const maxItems = options?.maxItems ?? 50;
    const nowMs = (options?.now ?? now).getTime();
    const { items } = listByLayer(db, now, source, STATE, { limit: maxItems * 2 });
    return items.map((item) => {
        const { accessCount, lastAccessedAt } = decodeMemoryAccessStats(item.metadata, item.updatedAt);
        const timeSinceLastAccessMs = nowMs - Date.parse(lastAccessedAt);
        return { item, score: sigmoidScore(accessCount, timeSinceLastAccessMs) };
    }).toSorted((a, b) => b.score - a.score).slice(0, maxItems);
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

function tagSearchItem(row: TagSearchRow): SqliteTagSearchItem {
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
export function searchByTags(db: Database, now: Date, source: MemoryQuerySource, tags: Set<string>, layer?: IndexLayer, options?: ListOptions): ListResult<SqliteTagSearchItem> {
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
    return page(rows, options?.limit, row => [...scope, row.path], selected => selected.map(row => tagSearchItem(row)));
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

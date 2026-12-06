import type { Database } from 'bun:sqlite';
import { compileMatchQuery } from '../memory-fts/query';
import { boundExcerpt, SNIPPET_BINDINGS } from '../memory-fts/search';
import { NOT_EXPIRED_SQL } from '../memory-tool/backend';
import type { MemoryPath } from '../memory-tool/types';
import type { RevisionCause, RevisionSummary } from './types';

export interface ListRevisionsOptions {
    /** Only the revisions of this exact path. */
    readonly path?:      string
    /** Izzy's free text; compiled to a safe MATCH expression. Omitted means browse; text with no usable term matches nothing. */
    readonly query?:     string
    readonly limit:      number
    /** Epoch seconds, the time `liveExists` is judged at. */
    readonly nowSeconds: number
}

/** Longest browse preview, in Unicode code points, before the `...` that marks a cut. */
export const PREVIEW_MAX_CHARS = 200;

interface SummaryRow {
    id:                number
    path:              MemoryPath
    cause:             RevisionCause
    superseded_at:     string
    source_updated_at: string
    content_type:      string
    live_exists:       number
}

const SUMMARY_COLUMNS = `r.id, r.path, r.cause, r.superseded_at, r.source_updated_at, r.content_type,
    EXISTS (SELECT 1 FROM memories WHERE memories.path = r.path AND ${NOT_EXPIRED_SQL}) AS live_exists`;

/** The one path condition, with the path bound as `$path`; added to a statement only when a path is given. */
const PATH_CONDITION = 'r.path = $path';

/**
 * The first {@link PREVIEW_MAX_CHARS} code points of `content`, then `...` when it is longer. Cut here
 * rather than in SQL because `length()` of a text stops at an embedded NUL, so a SQL bound would let
 * such content through whole. The first N code points span at most 2N UTF-16 units, so only the
 * first 2N + 1 units are spread; a lone surrogate there can only be a code point past the bound.
 */
function previewOf(content: string): string {
    // Stryker disable next-line NumberLiteralValue,MethodExpression: the slice only bounds how much text is spread; a window wider than 2N + 1 units (or none) still holds the first N code points and the cut below counts code points, so only a narrower window is observable (and killed)
    const head = content.slice(0, (2 * PREVIEW_MAX_CHARS) + 1);
    // eslint-disable-next-line typescript/no-misused-spread -- code points are the intent: a cut must not split a surrogate pair
    const points = [...head];
    return points.length > PREVIEW_MAX_CHARS ? `${points.slice(0, PREVIEW_MAX_CHARS).join('')}...` : content;
}

function summary({ id, path, cause, superseded_at, source_updated_at, content_type, live_exists }: SummaryRow, preview: string): RevisionSummary {
    return {
        id, path, cause, preview,
        supersededAt:    superseded_at,
        sourceUpdatedAt: source_updated_at,
        contentType:     content_type,
        liveExists:      live_exists === 1,
    };
}

/**
 * The revision history, newest first (by id). Browsing lists every revision, or those of one path,
 * with a preview of the content. A `query` lists only the revisions whose path or content match its
 * words, best match first (BM25 with the path weighted over the content), the newest first among
 * equals, with the bounded matching excerpt as the preview. A query with no usable term, or a limit
 * that is not a positive safe integer, returns nothing without querying: never the whole history.
 */
export function listRevisions(db: Database, options: ListRevisionsOptions): RevisionSummary[] {
    const { path, query, limit, nowSeconds } = options;
    const expression = query === undefined ? undefined : compileMatchQuery(query);
    if((query !== undefined && expression === undefined) || !(Number.isSafeInteger(limit) && limit >= 1)) {
        return [];
    }
    // The path condition is a fixed code-owned fragment, present only when a path is given (so the
    // planner can seek `memory_revisions(path, id)`); the path itself is only ever a bound parameter.
    const bindings: Record<string, string | number> = { nowSeconds, limit, ...path === undefined ? {} : { path } };
    if(expression === undefined) {
        // Stryker disable next-line llm: the proposed `path !== undefined ? WHERE : ''` flips the comparison and swaps the arms, so it selects the same string for every path; it is the same expression written the other way round.
        const where = path === undefined ? '' : `WHERE ${PATH_CONDITION}`;
        return db.query<SummaryRow & { content: string }, typeof bindings>(`
            SELECT ${SUMMARY_COLUMNS}, r.content
            FROM memory_revisions r
            ${where}
            ORDER BY r.id DESC
            LIMIT $limit`)
            .all(bindings)
            .map(({ content, ...row }) => summary(row, previewOf(content)));
    }
    const and = path === undefined ? '' : `AND ${PATH_CONDITION}`;
    return db.query<SummaryRow & { snippet: string }, typeof bindings>(`
        SELECT ${SUMMARY_COLUMNS},
            snippet(memory_revisions_fts, -1, $open, $close, $ellipsis, $tokens) AS snippet
        FROM memory_revisions_fts JOIN memory_revisions r ON r.id = memory_revisions_fts.rowid
        WHERE memory_revisions_fts MATCH $expression ${and}
        ORDER BY bm25(memory_revisions_fts, 2.0, 1.0), r.id DESC
        LIMIT $limit`)
        .all({ ...bindings, expression, ...SNIPPET_BINDINGS })
        .map(({ snippet, ...row }) => summary(row, boundExcerpt(snippet)));
}

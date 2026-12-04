import type { Database } from 'bun:sqlite';
import { NOT_EXPIRED_SQL } from '../memory-tool/backend';
import type { IndexLayer, MemoryPath } from '../memory-tool/types';
import { compileMatchQuery } from './query';

export interface KeywordSearchOptions {
    /** Izzy's free text; compiled to a safe MATCH expression, never passed to FTS5 as written. */
    readonly query:      string
    readonly limit:      number
    readonly namespace?: string
    readonly nowSeconds: number
}

/** Mirrors `MemoryVectorHit` where it fits, and adds the memory id and the excerpt, so two result lists can be fused by id or path. */
export interface MemoryKeywordHit {
    id:        number
    path:      MemoryPath
    namespace: IndexLayer
    content:   string
    /** Where the query matched, at most {@link EXCERPT_MAX_CHARS} code points, the ellipsis marks for cut text included. */
    excerpt:   string
}

/** Longest excerpt, in Unicode code points, the ellipsis marks included. */
export const EXCERPT_MAX_CHARS = 200;

/**
 * The strings SQLite's snippet() wraps a match in. Each is a fixed run of three code points from
 * the supplementary private-use planes, which no ordinary text holds, so a collision with stored
 * text is made negligible, not impossible: text holding a whole marker would shift the excerpt.
 * Only whole markers are located and stripped; a lone private-use character of the stored text is kept.
 */
export const MATCH_OPEN = '\u{10F410}\u{10F411}\u{10F412}';
export const MATCH_CLOSE = '\u{10F420}\u{10F421}\u{10F422}';
const ELLIPSIS = '…';
/** Tokens of context SQLite's snippet() may return around the match, its maximum. */
// Stryker disable next-line NumberLiteralValue,llm: equivalent for 65 and above; SQLite clamps snippet()'s token count to its maximum of 64 (checked: 64, 65, 100 and 1000 return the same 64 tokens).
const SNIPPET_TOKENS = 64;

/** The values every `snippet($open, $close, $ellipsis, $tokens)` call is bound with; {@link boundExcerpt} reads what it returns. */
export const SNIPPET_BINDINGS = { open: MATCH_OPEN, close: MATCH_CLOSE, ellipsis: ELLIPSIS, tokens: SNIPPET_TOKENS };

/** The code points of `text` with the markers removed; code points, so a cut never splits a surrogate pair. */
function withoutMarkers(text: string): string[] {
    // eslint-disable-next-line typescript/no-misused-spread -- code points are the intent: a cut must not split a surrogate pair
    return [...text.replaceAll(MATCH_OPEN, '').replaceAll(MATCH_CLOSE, '')];
}

/**
 * Where a window of `room` code points starts so the first match, which opens at UTF-16 index
 * `open` of the snippet, sits in its middle; a match longer than the window starts the window.
 * The match runs to its close marker, or to the end when the snippet never closes it. A window that
 * would start so late it overshoots the text is not clamped here: {@link boundExcerpt} places a window
 * that reaches the end of the text against that end whatever `from` says.
 */
function windowStart(snippet: string, open: number, room: number): number {
    const matchStart = withoutMarkers(snippet.slice(0, open)).length;
    // The text up to the first close marker after `open`, or all the rest when there is none; a one-element array stringifies to its element.
    const matchLength = withoutMarkers(snippet.slice(open).split(MATCH_CLOSE, 1).toString()).length;
    const spare = room - Math.min(matchLength, room);
    return Math.max(0, matchStart - Math.floor(spare / 2));
}

/**
 * The text of an FTS5 snippet bounded to {@link EXCERPT_MAX_CHARS} code points, ellipsis marks
 * included, around the first match, with the match markers removed. One giant token next to the
 * match cannot make it longer. A window that reaches an end of the text needs no mark there, and
 * takes that mark's place.
 */
export function boundExcerpt(snippet: string): string {
    const chars = withoutMarkers(snippet);
    if(chars.length <= EXCERPT_MAX_CHARS) {
        return chars.join('');
    }
    const room = EXCERPT_MAX_CHARS - 2;
    const open = snippet.indexOf(MATCH_OPEN);
    const from = open === -1 ? 0 : windowStart(snippet, open, room);
    const to = Math.max(from, 1) + room;
    const begin = to < chars.length ? from : chars.length - room - 1;
    return `${begin > 0 ? ELLIPSIS : ''}${chars.slice(begin, to).join('')}${to < chars.length ? ELLIPSIS : ''}`;
}

interface KeywordRow {
    id:        number
    path:      MemoryPath
    namespace: IndexLayer
    content:   string
    snippet:   string
}

/**
 * Keyword search over the memories, best match first: the query is OR-ed terms and phrases (see
 * {@link compileMatchQuery}), ranked by BM25 with the path weighted over the content, ties broken by
 * memory id. The namespace and expiry filters apply in the same statement, before the limit. Text
 * with no usable term, or a limit that is not a positive safe integer, returns nothing without querying.
 */
export function searchMemoryKeywords(db: Database, options: KeywordSearchOptions): MemoryKeywordHit[] {
    const { query, limit, namespace, nowSeconds } = options;
    const expression = compileMatchQuery(query);
    if(expression === undefined || !(Number.isSafeInteger(limit) && limit >= 1)) {
        return [];
    }
    // `expires_at` is unambiguous: the FTS table has only `path` and `content`.
    return db.query<KeywordRow, [{ expression: string, namespace: string | null, nowSeconds: number, limit: number, open: string, close: string, ellipsis: string, tokens: number }]>(`
        SELECT m.id, m.path, m.namespace, m.content, snippet(memory_fts, -1, $open, $close, $ellipsis, $tokens) AS snippet
        FROM memory_fts JOIN memories m ON m.id = memory_fts.rowid
        WHERE memory_fts MATCH $expression AND ($namespace IS NULL OR m.namespace = $namespace) AND ${NOT_EXPIRED_SQL}
        ORDER BY bm25(memory_fts, 2.0, 1.0), m.id
        LIMIT $limit`)
        .all({ expression, namespace: namespace ?? null, nowSeconds, limit, ...SNIPPET_BINDINGS })
        .map(({ snippet, ...row }) => ({ ...row, excerpt: boundExcerpt(snippet) }));
}

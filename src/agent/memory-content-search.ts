import { tool, type createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpTextResult } from './mcp-helpers';
import {
    createSearchableNamespace, encodeOne, searchMemoryVectors, SEARCHABLE_NAMESPACE_VALUES,
    type EmbedderLike, type IndexLayer, type KeywordSearchOptions, type MemoryKeywordHit, type MemoryPath, type MemoryVectorHit, type VecDatabase
} from '@/storage';

/** What semantic search needs from the vector store: the connection with sqlite-vec loaded and the model whose vectors count. */
export interface MemorySearchVectors {
    readonly db:          VecDatabase
    /** `ggufFilename(embedder.slug, embedder.quant)`, the same value the embedding worker writes. */
    readonly activeModel: string
}

/** The keyword read. Synchronous on purpose: the handler must run it and the vector read back to back with no `await` between them. */
export type MemoryKeywordSearch = (options: KeywordSearchOptions) => MemoryKeywordHit[];

/** What `search_content` reads from and writes to. Without `vectors` and `embedder` it searches by words only. */
export interface ContentSearchDeps {
    readonly keywordSearch: MemoryKeywordSearch
    readonly recordAccess?: (paths: MemoryPath[]) => Promise<void>
    readonly vectors?:      MemorySearchVectors
    readonly embedder?:     EmbedderLike
}

type McpToolDefinition = NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']>[number];

/** The description of the optional `layer` filter, shared by `search` and `search_content`. */
export const SEARCH_LAYER_FILTER_DESCRIPTION = 'Optional filter: a memory layer (identity, state, events), or users for per-person memories';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
/** Each side is asked for this many candidates per wanted result, so fusion has room to reorder, and never fewer than {@link MIN_CANDIDATES}. */
const CANDIDATES_PER_RESULT = 4;
const MIN_CANDIDATES = 20;
/** The reciprocal-rank constant: a hit at rank r on one side adds 1 / (60 + r). */
const RANK_CONSTANT = 60;
const PREVIEW_LIMIT = 200;
const MODES = ['hybrid', 'keyword', 'semantic'] as const;
type ContentSearchMode = (typeof MODES)[number];

const SEMANTIC_RANKING_UNAVAILABLE_NOTICE = 'Semantic ranking was unavailable; these results are keyword matches only.';

const DESCRIPTION = 'Search memory content by words and by meaning. Keyword matching searches memory paths and content, matching whole words and ignoring case and Latin accents; results are ranked by relevance. Use "quoted phrase" to require words side by side and term* for words starting with term. Results combine both kinds of match; mode keyword or semantic uses only one. Semantic matching works best on a statement a matching memory would make rather than a question. Use search to find memories by tag.';

/** One fused result: the memory path and its summed reciprocal-rank score. */
export interface FusedRank<T extends string> {
    path:  T
    score: number
}

/**
 * Two scores closer than this are the same score. Sums of reciprocals that are equal in exact
 * arithmetic (1/66 + 1/99 and 1/72 + 1/88 are both 5/198) can differ in the last digit of a
 * float; distinct sums of the ranks in play differ by far more, at least about 10^-10.
 */
const SCORE_TOLERANCE = 1e-12;

/** Best score first; scores within {@link SCORE_TOLERANCE} are tied, and tied paths go in code-unit order. */
export function compareFusedRanks<T extends string>(a: FusedRank<T>, b: FusedRank<T>): number {
    if(Math.abs(a.score - b.score) > SCORE_TOLERANCE) {
        return b.score - a.score;
    }
    if(a.path < b.path) {
        return -1;
    }
    return a.path > b.path ? 1 : 0;
}

/**
 * Reciprocal-rank fusion of ranked lists of paths: a path's score is the sum, over the lists it
 * appears in, of 1 / (60 + rank) with ranks starting at 1. Best score first; equal scores in
 * path order (UTF-16 code units); at most `limit` kept.
 */
export function fuseByReciprocalRank<T extends string>(rankings: readonly (readonly T[])[], limit: number): FusedRank<T>[] {
    const scores = new Map<T, number>();
    for(const ranking of rankings) {
        for(const [index, path] of ranking.entries()) {
            scores.set(path, (scores.get(path) ?? 0) + 1 / (RANK_CONSTANT + index + 1));
        }
    }
    return [...scores].map(([path, score]) => ({ path, score }))
        .toSorted(compareFusedRanks)
        .slice(0, limit);
}

/** What is known about one path across the two lists. */
interface Candidate {
    namespace: IndexLayer
    content:   string
    /** Where the words matched; present when the keyword side returned the memory. */
    excerpt?:  string
    /** Hamming distance of the meaning match; present when the vector side returned the memory. */
    distance?: number
}

/** The query embedded, with the vector store it will be searched in. */
interface VectorQuery {
    readonly db:          VecDatabase
    readonly activeModel: string
    readonly query:       Uint8Array
}

/** Embeds the query for the vector side, or says why it cannot: the vector index is off, or the embedding failed. */
async function embedQuery({ vectors, embedder }: ContentSearchDeps, text: string): Promise<VectorQuery | string> {
    if(!vectors || !embedder) {
        return 'the vector index is not enabled';
    }
    try {
        return { db: vectors.db, activeModel: vectors.activeModel, query: await encodeOne(embedder, text) };
    } catch (error) {
        logger.warn({ error, msg: 'Query embedding failed; semantic ranking unavailable' });
        return error instanceof Error ? error.message : String(error);
    }
}

function describeMatch({ excerpt, distance }: Candidate): string {
    const label = [excerpt === undefined ? undefined : 'keyword', distance === undefined ? undefined : 'semantic']
        .filter(kind => kind !== undefined)
        .join(' + ');
    return distance === undefined ? label : `${label} (distance ${distance})`;
}

/** The first {@link PREVIEW_LIMIT} code points of the content, then `...` when there are more; never splits a surrogate pair. */
function previewOf(content: string): string {
    // A code point is at most two UTF-16 units, so this many units hold PREVIEW_LIMIT + 1 code points
    // whenever the content has that many: a long memory is not scanned to count it.
    // Stryker disable next-line MethodExpression,NumberLiteralValue: the slice only bounds the scan; the result reads at most PREVIEW_LIMIT + 1 code points, and any bound of 2 * PREVIEW_LIMIT + 1 units or more still holds them (a cut trailing surrogate still spreads as one element), so dropping it, widening it (2 to 3, +2 to 3) or trimming the +2 to +1 gives the same preview
    const head = content.slice(0, 2 * PREVIEW_LIMIT + 2);
    // eslint-disable-next-line typescript/no-misused-spread -- code points are the intent: a cut must not split a surrogate pair
    const points = [...head];
    return points.length > PREVIEW_LIMIT ? `${points.slice(0, PREVIEW_LIMIT).join('')}...` : points.join('');
}

function formatHit(path: string, candidate: Candidate): string {
    return `${path} [layer: ${candidate.namespace}, matched: ${describeMatch(candidate)}]\n${candidate.excerpt ?? previewOf(candidate.content)}`;
}

/** Records access, and logs a warning rather than failing when the callback throws or its promise rejects. */
async function recordAccessSafely(recordAccess: NonNullable<ContentSearchDeps['recordAccess']>, paths: MemoryPath[]): Promise<void> {
    try {
        await recordAccess(paths);
    } catch (error) {
        logger.warn({ error, paths, msg: 'Failed to record memory access from search_content' });
    }
}

/** Fire-and-forget: records access for the state-layer memories among the paths (scoring). Nothing it does can affect the result. */
function recordStateAccess(recordAccess: ContentSearchDeps['recordAccess'], paths: MemoryPath[]): void {
    const statePaths = paths.filter(path => path.startsWith('/state/'));
    // Stryker disable next-line llm: statePaths.length is always a nonnegative integer, so > 0 and >= 1 are identical here.
    if(recordAccess && statePaths.length > 0) {
        void recordAccessSafely(recordAccess, statePaths);
    }
}

interface ContentSearchArgs {
    query:  string
    layer?: string
    limit?: number
    mode?:  ContentSearchMode
}

interface CandidateLists {
    keywordHits: MemoryKeywordHit[]
    vectorHits:  MemoryVectorHit[]
}

/**
 * The two reads, back to back. Both are synchronous and share one `nowSeconds`, so nothing may be
 * awaited between them. Semantic mode skips the keyword read; the vector read runs only when the query was embedded.
 */
function readCandidates(deps: ContentSearchDeps, args: ContentSearchArgs, mode: ContentSearchMode, vectorQuery: VectorQuery | undefined, candidates: number): CandidateLists {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const namespace = args.layer ? createSearchableNamespace(args.layer) : undefined;
    const keywordHits = mode === 'semantic' ? [] : deps.keywordSearch({ query: args.query, limit: candidates, namespace, nowSeconds });
    const vectorHits = vectorQuery
        ? searchMemoryVectors(vectorQuery.db, { query: vectorQuery.query, limit: candidates, namespace, activeModel: vectorQuery.activeModel, nowSeconds })
        : [];
    return { keywordHits, vectorHits };
}

/** What each path is known by, from whichever lists it appears in. */
function mergeCandidates({ keywordHits, vectorHits }: CandidateLists): Map<MemoryPath, Candidate> {
    const byPath = new Map<MemoryPath, Candidate>();
    for(const hit of vectorHits) {
        byPath.set(hit.path, { namespace: hit.namespace, content: hit.content, distance: hit.distance });
    }
    for(const hit of keywordHits) {
        byPath.set(hit.path, { ...byPath.get(hit.path), namespace: hit.namespace, content: hit.content, excerpt: hit.excerpt });
    }
    return byPath;
}

/**
 * The `search_content` flow. The query is embedded first, awaited before any database read; then
 * the keyword and vector reads run back to back, each asking for more candidates than wanted.
 * Reciprocal-rank fusion picks the best `limit` of both lists.
 */
async function searchContent(deps: ContentSearchDeps, args: ContentSearchArgs): Promise<CallToolResult> {
    try {
        const limit = args.limit ?? DEFAULT_LIMIT;
        const mode = args.mode ?? 'hybrid';
        const embedding = mode === 'keyword' ? undefined : await embedQuery(deps, args.query);
        const vectorQuery = typeof embedding === 'object' ? embedding : undefined;
        const unavailable = typeof embedding === 'string' ? embedding : undefined;
        if(mode === 'semantic' && unavailable !== undefined) {
            return { content: [{ type: 'text' as const, text: `Semantic search is unavailable: ${unavailable}` }], isError: true };
        }

        const lists = readCandidates(deps, args, mode, vectorQuery, Math.max(CANDIDATES_PER_RESULT * limit, MIN_CANDIDATES));
        const fused = fuseByReciprocalRank([lists.keywordHits.map(hit => hit.path), lists.vectorHits.map(hit => hit.path)], limit);
        recordStateAccess(deps.recordAccess, fused.map(({ path }) => path));

        const byPath = mergeCandidates(lists);
        const body = fused.length === 0
            ? 'No matching memories found'
            : fused.map(({ path }) => formatHit(path, byPath.get(path)!)).join('\n\n');
        // Only a hybrid search can reach here with the meaning side unavailable: semantic mode returned above, keyword mode never asks for it.
        return mcpTextResult(unavailable === undefined ? body : `${body}\n\n${SEMANTIC_RANKING_UNAVAILABLE_NOTICE}`);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text' as const, text: `Error searching memory content: ${message}` }], isError: true };
    }
}

/**
 * The `search_content` MCP tool: memory content by words and by meaning, always registered.
 * Vectors and embedder are optional; without them the meaning side is skipped.
 */
export function createContentSearchTool(deps: ContentSearchDeps): McpToolDefinition {
    return tool(
        'search_content',
        DESCRIPTION,
        {
            query: z.string().describe('Words, "quoted phrases" and term* prefixes to look for; for meaning, a statement a matching memory would make'),
            layer: z.enum(SEARCHABLE_NAMESPACE_VALUES).optional().describe(SEARCH_LAYER_FILTER_DESCRIPTION),
            // `.optional()`, not `.default()`: the SDK's bundled zod rejects defaulted fields, so the handler applies the defaults.
            limit: z.number().int().positive().max(MAX_LIMIT).optional().describe(`Maximum number of results to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT})`),
            mode:  z.enum(MODES).optional().describe('hybrid (default): words and meaning combined; keyword: words only; semantic: meaning only'),
        },
        async (args): Promise<CallToolResult> => searchContent(deps, args),
        { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } }
    );
}

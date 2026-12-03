import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpTextResult } from './mcp-helpers';
import { type MemoryToolBackend, type LayerName, type MemoryPath, createMemoryPath, createContentType, createSearchableNamespace, LAYER_NAMES, SELF_LAYER_NAME_VALUES, SEARCHABLE_NAMESPACE_VALUES, encodeOne, searchMemoryVectors, type EmbedderLike, type VecDatabase } from '@/storage';

/** What semantic search needs from the vector store: the connection with sqlite-vec loaded and the model whose vectors count. */
export interface MemorySearchVectors {
    readonly db:          VecDatabase
    /** `ggufFilename(embedder.slug, embedder.quant)`, the same value the embedding worker writes. */
    readonly activeModel: string
}

const SEARCH_LAYER_FILTER_DESCRIPTION = 'Optional filter: a memory layer (identity, state, events), or users for per-person memories';

/**
 * Upserts a memory at the given path: updates if it exists, creates if it does not.
 * Returns the memory path string for use in success messages.
 */
async function upsertMemory(
    backend: MemoryToolBackend,
    path: MemoryPath,
    content: string,
    tags: string[] | undefined
): Promise<MemoryPath> {
    const existing = await backend.get(path);
    await (existing
        ? backend.update(path, { content, tags: tags ? new Set(tags) : undefined })
        : backend.create({
            path,
            content,
            contentType: createContentType('text/plain'),
            tags:        tags ? new Set(tags) : undefined,
        }));
    return path;
}

/**
 * Appends cursor pagination info to a formatted results string when a next page exists.
 */
function appendCursorInfo(formatted: string, nextCursor: string | undefined): string {
    if(nextCursor) {
        return `${formatted}\n\n---\nMore results available. Use cursor: ${nextCursor}`;
    }
    return formatted;
}

/**
 * Creates an MCP server for memory operations.
 *
 * Provides tools for:
 * - Viewing memories by path
 * - Storing self memories (identity/state layers)
 * - Storing user memories (per-user context)
 * - Logging events (events layer)
 * - Searching memories by tag with optional layer/limit filters
 *
 * This server wraps the SQLite memory backend for use with the Claude Agent SDK.
 */
export function createMemoryMCPServer(
    backend: MemoryToolBackend,
    options?: {
        recordAccess?: (paths: MemoryPath[]) => Promise<void>
        /** Optional vector store for semantic search */
        vectors?:      MemorySearchVectors
        /** Optional embedder for encoding semantic search queries */
        embedder?:     EmbedderLike
    }
) {
    // Build semantic_search tool only when both vector deps are present.
    // When absent, the tool is not registered at all (not even as a stub that errors).
    const semanticSearchTools: NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']> = options?.vectors && options.embedder
        ? [
            tool(
                'semantic_search',
                'Semantic search over memories by content similarity. Use the `search` tool for tag-based filtering instead. The query is embedded the same way memory content is, so phrase it in the form a matching memory would take — declarative statements rather than questions.',
                {
                    query: z.string().describe('Natural language query to search for semantically similar memories'),
                    layer: z.enum(SEARCHABLE_NAMESPACE_VALUES).optional().describe(SEARCH_LAYER_FILTER_DESCRIPTION),
                    limit: z.number().int().positive().default(5).describe('Maximum number of results to return (default: 5)'),
                },
                // eslint-disable-next-line @stylistic/no-extra-parens -- Babel 8 needs this disambiguation in Stryker's ternary array parser.
                (async (args): Promise<CallToolResult> => {
                    // At this point options.vectors and options.embedder are guaranteed non-null
                    // because this tool is only registered when both are present.
                    const vectors  = options.vectors!;
                    const embedder = options.embedder!;
                    try {
                        const queryVec = await encodeOne(embedder, args.query);

                        // Nearest neighbours, each with its memory's content (no per-hit re-read)
                        const namespace = args.layer ? createSearchableNamespace(args.layer) : undefined;
                        const hits = searchMemoryVectors(vectors.db, {
                            query:       queryVec,
                            limit:       args.limit,
                            namespace,
                            activeModel: vectors.activeModel,
                            nowSeconds:  Math.floor(Date.now() / 1000),
                        });

                        // Fire-and-forget: record access for state-layer memories (scoring)
                        if(options.recordAccess) {
                            const statePaths = hits
                                .filter(hit => hit.path.startsWith('/state/'))
                                .map(hit => hit.path);
                            // Stryker disable next-line llm: statePaths.length is always a nonnegative integer, so > 0 and >= 1 are identical here.
                            if(statePaths.length > 0) {
                                options.recordAccess(statePaths).catch((error: unknown) => {
                                    logger.warn({ error, paths: statePaths, msg: 'Failed to record memory access from semantic_search' });
                                });
                            }
                        }

                        // Format results: 200-char preview with '...' suffix for longer content, joined by blank lines
                        const PREVIEW_LIMIT = 200;
                        const ELLIPSIS = '...';
                        const RESULT_SEPARATOR = '\n\n';
                        // Empty string for the else branch of the ellipsis ternary (no suffix when content fits)
                        const NO_ELLIPSIS = '';
                        const formatted = hits
                            .map((hit) => {
                                // Truncate content to PREVIEW_LIMIT chars; suffix is ELLIPSIS if truncated, otherwise nothing
                                const { content } = hit;
                                const preview = content.slice(0, PREVIEW_LIMIT);
                                const isTruncated = content.length > PREVIEW_LIMIT;
                                const ellipsis = isTruncated ? ELLIPSIS : NO_ELLIPSIS;
                                return `${hit.path} [distance: ${hit.distance}, layer: ${hit.namespace}]\n${preview}${ellipsis}`;
                            })
                            .join(RESULT_SEPARATOR);

                        // Stryker disable next-line llm: formatted is always a string, so !formatted and formatted.length === 0 select only the empty string.
                        if(!formatted) {
                            return mcpTextResult('No semantically similar memories found');
                        }
                        return mcpTextResult(formatted);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error in semantic search: ${message}` }],
                            isError: true,
                        };
                    }
                }),
                // Tool annotations: semantic_search is read-only, non-destructive, non-idempotent (results vary by index state), closed-world
                {
                    annotations: {
                        readOnlyHint:    true,
                        destructiveHint: false,
                        idempotentHint:  false,
                        openWorldHint:   false,
                    },
                }
            ),
        ]
        : [];

    return createSdkMcpServer({
        name:       'memory',
        version:    '1.0.0',
        // Memory tools are used on every turn: never defer them behind ToolSearch.
        alwaysLoad: true,
        tools:      [
            tool(
                'view',
                'View memory by path',
                {
                    path: z.string().describe('Memory path (e.g., /identity/core-values, /users/{userId}/name, /events/{type}/{timestamp})'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const memoryPath = createMemoryPath(args.path);
                        const result = await backend.get(memoryPath);
                        if(!result) {
                            return {
                                content: [{ type: 'text' as const, text: 'Memory not found' }],
                                isError: true,
                            };
                        }
                        // Fire-and-forget: record access for state-layer memories (scoring)
                        // Stryker disable next-line llm: options is an object or undefined, so optional chaining and `&&` agree.
                        if(args.path.startsWith('/state/') && options?.recordAccess) {
                            options.recordAccess([memoryPath]).catch((error: unknown) => {
                                logger.warn({ error, path: args.path, msg: 'Failed to record memory access' });
                            });
                        }
                        return mcpTextResult(result.content);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error viewing memory: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } }
            ),

            tool(
                'storeSelf',
                'Store self-knowledge in identity or state layer. Saving with the same name will replace existing content.',
                {
                    layer:   z.enum(SELF_LAYER_NAME_VALUES).describe('Layer: identity (core beliefs/values) or state (current context)'),
                    name:    z.string().describe('Memory name (e.g., core-values, current-goals)'),
                    content: z.string().describe('Memory content to store'),
                    tags:    z.array(z.string()).optional().describe('Optional tags for categorization'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const path = createMemoryPath(`/${args.layer}/${args.name}`);
                        await upsertMemory(backend, path, args.content, args.tags);
                        return mcpTextResult(`Memory stored at ${path}`);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error storing self memory: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } }
            ),

            tool(
                'storeUserMemory',
                'Store user-specific memory. Saving with the same userId and name will replace existing content.',
                {
                    userId:  z.string().describe('User identifier'),
                    name:    z.string().describe('Memory name (e.g., preferences, history)'),
                    content: z.string().describe('Memory content to store'),
                    tags:    z.array(z.string()).optional().describe('Optional tags for categorization'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const path = createMemoryPath(`/users/${args.userId}/${args.name}`);
                        await upsertMemory(backend, path, args.content, args.tags);
                        return mcpTextResult(`User memory stored at ${path}`);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error storing user memory: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } }
            ),

            tool(
                'logEvent',
                'Log an event to the events layer',
                {
                    eventType: z.string().describe('Type of event (e.g., conversation, decision, learning)'),
                    summary:   z.string().describe('Brief summary of the event'),
                    details:   z.string().optional().describe('Optional detailed content'),
                    tags:      z.array(z.string()).optional().describe('Optional tags for categorization'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        // Stryker disable next-line llm: adding the hyphen to the class only replaces each ISO-date hyphen with itself, so the timestamp is unchanged.
                        const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
                        const path = createMemoryPath(`/events/${args.eventType}/${timestamp}`);
                        const content = args.details
                            ? `${args.summary}\n\n${args.details}`
                            : args.summary;
                        await backend.create({
                            path,
                            content,
                            contentType: createContentType('text/plain'),
                            tags:        args.tags ? new Set(args.tags) : undefined,
                        });
                        return mcpTextResult(`Event logged at ${path}`);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error logging event: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } }
            ),

            tool(
                'search',
                'Search memories by tag with optional filters',
                {
                    tags:      z.array(z.string()).min(1).describe('Tags to search for (AND semantics — items must have all tags)'),
                    layer:     z.enum(SEARCHABLE_NAMESPACE_VALUES).optional().describe(SEARCH_LAYER_FILTER_DESCRIPTION),
                    limit:     z.number().int().positive().optional().describe('Optional result limit'),
                    cursor:    z.string().optional().describe('Pagination cursor from previous response'),
                    startDate: z.iso.datetime().optional().describe('Filter: items updated on or after this ISO8601 datetime'),
                    endDate:   z.iso.datetime().optional().describe('Filter: items updated on or before this ISO8601 datetime'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        // Build queryOptions object only if filter params provided
                        const queryOptions = (args.limit ?? args.cursor ?? args.startDate ?? args.endDate)
                            ? { limit: args.limit, cursor: args.cursor, startDate: args.startDate, endDate: args.endDate }
                            : undefined;
                        const results = await backend.searchByTags(
                            new Set(args.tags),
                            args.layer ? createSearchableNamespace(args.layer) : undefined,
                            queryOptions
                        );
                        // Stryker disable next-line llm: array length is always nonnegative, so === 0 and <= 0 are identical here.
                        if(results.items.length === 0) {
                            return mcpTextResult(appendCursorInfo('No memories found matching tags', results.nextCursor));
                        }
                        const formatted = results.items.map((r) => {
                            const preview = r.contentPreview;
                            // Stryker disable next-line llm: fixed nonnegative ordered bounds make slice(0, 200) and substring(0, 200) identical.
                            return `${r.memoryPath}: ${preview.slice(0, 200)}${preview.length > 200 ? '...' : ''}`;
                        }).join('\n\n');
                        return mcpTextResult(appendCursorInfo(formatted, results.nextCursor));
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error searching memories: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
            ),

            // semantic_search tool is conditionally included above (see semanticSearchTools).
            // It is only registered when both the vector store and the embedder are present.
            ...semanticSearchTools,

            tool(
                'list',
                'List memories in a directory',
                {
                    path:      z.string().optional().describe('Directory path (e.g., /, /identity, /users). Defaults to root /'),
                    limit:     z.number().int().positive().optional().describe('Maximum number of results to return'),
                    cursor:    z.string().optional().describe('Pagination cursor from previous response'),
                    startDate: z.iso.datetime().optional().describe('Filter: items updated on or after this ISO8601 datetime'),
                    endDate:   z.iso.datetime().optional().describe('Filter: items updated on or before this ISO8601 datetime'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const rawPath = args.path ?? '/';
                        // Normalize: strip trailing slash (except for root)
                        let dirPath = rawPath;
                        while(dirPath !== '/' && dirPath.endsWith('/')) {
                            dirPath = dirPath.slice(0, -1);
                        }

                        // Build queryOptions object only if filter params provided
                        // Stryker disable next-line llm: the expression is only a truthiness test, where undefined and false select the same branch.
                        const queryOptions = (args.limit ?? args.cursor ?? args.startDate ?? args.endDate)
                            ? { limit: args.limit, cursor: args.cursor, startDate: args.startDate, endDate: args.endDate }
                            : undefined;

                        // Check if path is a layer root - use listByLayer, which reads the layer index
                        const layerPaths: Record<string, LayerName> = Object.fromEntries(LAYER_NAMES.map(layer => [`/${layer}`, layer]));
                        const layer = layerPaths[dirPath];

                        const results = layer
                            ? (logger.debug({ layer, dirPath, msg: 'Using listByLayer for layer path' }), await backend.listByLayer(layer, queryOptions))
                            : (logger.debug({ dirPath, msg: 'Using directory list for non-layer path' }), await backend.list(dirPath, queryOptions));

                        if(results.items.length === 0) {
                            return mcpTextResult('Directory is empty');
                        }
                        const formatted = results.items.map(item => item.path).join('\n');
                        return mcpTextResult(appendCursorInfo(formatted, results.nextCursor));
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error listing directory: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
            ),

            tool(
                'listTags',
                'List tags with their usage counts. Counts cover permanent memories only: auto-expiring entries (such as auto-logged activity) are not counted, so a tag used only by expiring entries is not listed; `search` still finds those entries.',
                {},
                async (): Promise<CallToolResult> => {
                    try {
                        const tagCounts = await backend.listTagCounts();
                        // Stryker disable next-line llm: tagCounts is a defined array, so === 0, !length, and optional-chained length === 0 are identical.
                        if(tagCounts.length === 0) {
                            return mcpTextResult('No tags found');
                        }
                        // Sort by count descending
                        const sortedCounts = tagCounts.toSorted((a, b) => b.count - a.count);
                        const formatted = sortedCounts.map(({ tag, count }) => `${tag}: ${count}`).join('\n');
                        return mcpTextResult(formatted);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error listing tags: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
            ),

            tool(
                'deleteMemory',
                'Delete a memory at the specified path. Returns the deleted content as confirmation.',
                {
                    path: z.string().describe('Memory path to delete (e.g., /identity/old-values, /state/outdated)'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const result = await backend.delete(createMemoryPath(args.path));
                        if(!result) {
                            return {
                                content: [{ type: 'text' as const, text: `Memory not found at path: ${args.path}` }],
                                isError: true,
                            };
                        }
                        // Stryker disable next-line llm: Set.size is always a nonnegative integer, so > 0 and >= 1 are identical here.
                        const tags = result.tags && result.tags.size > 0 ? [...result.tags].join(', ') : 'none';
                        return mcpTextResult(`Deleted memory at ${result.path}\nTags: ${tags}\nLast updated: ${result.updatedAt}\n\n${result.content}`);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error deleting memory: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } }
            ),
            tool(
                'updateTags',
                'Add or remove tags on an existing memory without changing its content.',
                {
                    path:       z.string().describe('Memory path to update tags on'),
                    addTags:    z.array(z.string()).optional().describe('Tags to add to the memory'),
                    removeTags: z.array(z.string()).optional().describe('Tags to remove from the memory'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        const addTags = args.addTags ?? [];
                        const removeTags = args.removeTags ?? [];
                        if(addTags.length === 0 && removeTags.length === 0) {
                            return {
                                content: [{ type: 'text' as const, text: 'Must provide at least one of addTags or removeTags (non-empty)' }],
                                isError: true,
                            };
                        }

                        // One transaction reads the tags, applies the change (tags compare lower-cased) and writes them back.
                        const changed = await backend.updateTags(createMemoryPath(args.path), { addTags, removeTags });
                        if(!changed) {
                            return {
                                content: [{ type: 'text' as const, text: `Memory not found at path: ${args.path}` }],
                                isError: true,
                            };
                        }

                        const { before: beforeTags, after: newTags } = changed;
                        // Stryker disable next-line llm: Set.size is a non-negative integer, so `> 0` and `!== 0` agree.
                        const beforeStr = beforeTags.size > 0 ? [...beforeTags].toSorted((a, b) => a.localeCompare(b)).join(', ') : '(none)';
                        const afterStr = newTags.size > 0 ? [...newTags].toSorted((a, b) => a.localeCompare(b)).join(', ') : '(none)';
                        return mcpTextResult(`Updated tags on ${args.path}\nBefore: ${beforeStr}\nAfter: ${afterStr}`);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return {
                            content: [{ type: 'text' as const, text: `Error updating tags: ${message}` }],
                            isError: true,
                        };
                    }
                },
                { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
            ),
        ],
    });
}

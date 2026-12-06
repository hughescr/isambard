import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpTextResult } from './mcp-helpers';
import { createContentSearchTool, SEARCH_LAYER_FILTER_DESCRIPTION, type ContentSearchDeps } from './memory-content-search';
import { createRevisionTools, type MemoryRevisionPorts } from './memory-revision-tools';
import { type DirectoryListing, type MemoryToolBackend, type MemoryPath, type SubdirectorySummary, createMemoryPath, createContentType, createSearchableNamespace, SELF_LAYER_NAME_VALUES, SEARCHABLE_NAMESPACE_VALUES } from '@/storage';

/** What the memory server needs besides its backend: the content search deps, and optionally the revision-history reads. */
export interface MemoryServerOptions extends ContentSearchDeps {
    readonly revisions?: MemoryRevisionPorts
}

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

const LIST_DESCRIPTION = [
    'Browse the memory tree one directory at a time.',
    'Shows the subdirectories of `path` (default /), each with the number of live memories anywhere below it and the time of the latest update among them, sorted by name (first page only),',
    'then the memories directly in `path`, newest update first, with their total (paged with `limit` and `cursor`).',
    'Set `recursive` to true for one flat list of every memory at any depth below `path`, newest update first, with no subdirectory section.',
    '`startDate` and `endDate` apply in every mode, to the memories and to the subdirectory counts.',
    'A layer root such as /events is browsed like any other directory; use `recursive` to list the whole layer.',
    'Use `view` to read a memory.',
].join(' ');

/**
 * A date bound in the form the store writes `updated_at` (`Date.toISOString()`). The store compares
 * dates as text, so a valid bound like `2026-12-01T10:00:00Z` would sort after the stored
 * `2026-12-01T10:00:00.000Z` of the same instant. Digits below the millisecond are dropped.
 */
function canonicalBound(bound: string | undefined): string | undefined {
    // Stryker disable next-line LlmComparison: bound is z.string().optional() input, which rejects null before the handler runs, so `bound == null` selects the same branch as `bound === undefined` for every reachable value. The serialization proposals for this line (toUTCString, toJSON) and the empty-string one are pinned by the canonical-bound and unparseable-bound tests.
    return bound === undefined ? undefined : new Date(bound).toISOString();
}

/** What a listing with no rows answers: past the first page the directory may well have content, only none is left. */
function emptyListing(cursor: string | undefined): CallToolResult {
    return mcpTextResult(cursor === undefined ? 'Directory is empty' : 'No more memories');
}

/** One line per subdirectory: its path with a trailing slash, the memories below it, and the latest update among them. */
function formatSubdirectories(dirPath: string, subdirectories: readonly SubdirectorySummary[]): string {
    const lines = subdirectories.map(({ path, count, latestUpdatedAt }) => `${path}/  ${count}  ${latestUpdatedAt}`);
    return [`Subdirectories of ${dirPath} (memories below, latest update):`, ...lines].join('\n');
}

/** The memories directly in the directory, one path per line, under a header with their total across all pages. */
function formatDirectMemories(dirPath: string, memories: DirectoryListing): string {
    return [`Memories in ${dirPath} (${memories.total} total, newest first):`, ...memories.items.map(item => item.path)].join('\n');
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
 * - Searching memory content by words and by meaning (`search_content`, see `memory-content-search.ts`)
 *
 * This server wraps the SQLite memory backend for use with the Claude Agent SDK.
 *
 * `options.keywordSearch` is required: the word search needs only the database connection, so the
 * content search tool is always registered. `vectors` and `embedder` together add the meaning side.
 * `options.revisions` adds the revision-history tools (`listRevisions`, `viewRevision` and
 * `restoreRevision`, see `memory-revision-tools.ts`); without it they are not registered.
 */
export function createMemoryMCPServer(
    backend: MemoryToolBackend,
    options: MemoryServerOptions
) {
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
                        if(args.path.startsWith('/state/') && options.recordAccess) {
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
                        const startDate = canonicalBound(args.startDate);
                        const endDate = canonicalBound(args.endDate);
                        const queryOptions = (args.limit ?? args.cursor ?? startDate ?? endDate)
                            ? { limit: args.limit, cursor: args.cursor, startDate, endDate }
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

            createContentSearchTool(options),

            tool(
                'list',
                LIST_DESCRIPTION,
                {
                    path:      z.string().optional().describe('Directory to browse, as an absolute path starting with / (e.g., /, /identity, /events, /users/{userId}). Defaults to root /. A trailing slash is ignored'),
                    limit:     z.number().int().positive().optional().describe('Maximum number of memories to return per page; subdirectories are not limited'),
                    cursor:    z.string().optional().describe('Pagination cursor from previous response; use it only with the same path, recursive and dates as the request that returned it'),
                    startDate: z.iso.datetime().optional().describe('Filter: only memories updated on or after this ISO8601 datetime; also limits what the subdirectory counts include'),
                    endDate:   z.iso.datetime().optional().describe('Filter: only memories updated on or before this ISO8601 datetime; also limits what the subdirectory counts include'),
                    recursive: z.boolean().optional().describe('true: list every memory at any depth below path as one flat list, newest update first, with no subdirectory section. Default false: list the subdirectories and the memories directly in path'),
                },
                async (args): Promise<CallToolResult> => {
                    try {
                        // An empty path is the root. Normalize: strip trailing slashes (except for root)
                        // eslint-disable-next-line typescript/prefer-nullish-coalescing -- an empty string must give the root too, which `??` would keep
                        const given = args.path || '/';
                        let dirPath = given;
                        while(dirPath !== '/' && dirPath.endsWith('/')) {
                            dirPath = dirPath.slice(0, -1);
                        }
                        if(!dirPath.startsWith('/') || dirPath.includes('//')) {
                            return {
                                content: [{ type: 'text' as const, text: `Invalid path "${given}": it must be an absolute path starting with / and containing no empty segments (//)` }],
                                isError: true,
                            };
                        }
                        const dates = { startDate: canonicalBound(args.startDate), endDate: canonicalBound(args.endDate) };
                        const page = { limit: args.limit, cursor: args.cursor, ...dates, recursive: args.recursive };

                        if(args.recursive) {
                            const everything = await backend.listMemoriesIn(dirPath, page);
                            if(everything.items.length === 0) {
                                return emptyListing(args.cursor);
                            }
                            return mcpTextResult(appendCursorInfo(everything.items.map(item => item.path).join('\n'), everything.nextCursor));
                        }

                        // Subdirectories are one short unpaged list: shown with the first page only.
                        const [subdirectories, memories] = await Promise.all([
                            args.cursor === undefined ? backend.listSubdirectories(dirPath, dates) : [],
                            backend.listMemoriesIn(dirPath, page),
                        ]);
                        const sections = [
                            ...(subdirectories.length === 0 ? [] : [formatSubdirectories(dirPath, subdirectories)]),
                            ...(memories.items.length === 0 ? [] : [formatDirectMemories(dirPath, memories)]),
                        ];
                        if(sections.length === 0) {
                            return emptyListing(args.cursor);
                        }
                        return mcpTextResult(appendCursorInfo(sections.join('\n\n'), memories.nextCursor));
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
                'Delete a memory at the specified path. Returns the deleted content as confirmation. A deleted identity, state or user memory can be recovered later: listRevisions finds it and restoreRevision brings it back.',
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

            ...(options.revisions ? createRevisionTools(backend, options.revisions) : []),
        ],
    });
}

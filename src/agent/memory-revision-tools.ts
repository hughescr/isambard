import { tool, type createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { mcpTextResult } from './mcp-helpers';
import { ItemNotFoundError } from '@/errors';
import type { ListRevisionsOptions, MemoryRevision, MemoryToolBackend, RestoreRevisionOutcome, RevisionCause, RevisionSummary } from '@/storage';

type McpToolDefinition = NonNullable<Parameters<typeof createSdkMcpServer>[0]['tools']>[number];

/** What the revision tools read: the history of the identity, state and users memories. Synchronous, over the storage layer's one connection. */
export interface MemoryRevisionPorts {
    readonly listRevisions: (options: ListRevisionsOptions) => RevisionSummary[]
    readonly getRevision:   (id: number) => MemoryRevision | undefined
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const LIST_DESCRIPTION = 'List earlier versions of memories. Earlier versions are kept for identity, state and user memories whenever their text is replaced or the memory is deleted. path always narrows the list to that exact memory path. Without query, results are newest first; with neither path nor query, that is the most recent changes across all memories, which is how to find a memory that was deleted. With query, searches the text of earlier versions by keyword (same syntax as search_content: whole words, "quoted phrase", term*) and orders the results by relevance, best match first, also when path is given. Earlier versions never appear in search, search_content or list. Use viewRevision to read one in full and restoreRevision to bring one back.';
const VIEW_DESCRIPTION = 'Read one earlier version of a memory in full, by the revision number that listRevisions shows: its path, when and why it was replaced or deleted, content type, tags and complete content.';
const RESTORE_DESCRIPTION = 'Restore an earlier version of a memory, by the revision number that listRevisions shows: its content and tags go back to its path and replace what is there now, or recreate the memory if none exists there (for example, it was deleted). Restoring over an existing memory keeps that memory\'s read counts, metadata and expiry. If the restore replaces different content, the replaced content is kept as a new revision, and restoring that revision undoes the restore. If the memory did not exist, undoing the restore means deleting it. If the content already matches, only the tags are set and no new revision is recorded. The result says which of these happened.';

/** What the restore confirmation says happened, and so what undoing it takes, by outcome. */
const RESTORE_CONSEQUENCE: Record<RestoreRevisionOutcome, string> = {
    replaced:            'The text it replaced was kept as a new revision (find it with listRevisions and that path); restoring that revision undoes this restore.',
    recreated:           'No memory existed there, so it was recreated from the revision; to undo this, delete the memory.',
    'unchanged-content': 'The text already matched, so only the tags were set to the revision\'s tags; no new revision was recorded.',
};

const REVISION_ID_DESCRIPTION = 'Revision number, as listRevisions shows it';

function errorResult(text: string): CallToolResult {
    return { content: [{ type: 'text' as const, text }], isError: true };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The word for what happened to the memory: its text was overwritten, or the memory was removed. */
function causeWord(cause: RevisionCause): string {
    return cause === 'delete' ? 'deleted' : 'replaced';
}

function formatSummary({ id, path, cause, supersededAt, liveExists, preview }: RevisionSummary): string {
    return `revision ${id}  ${path}  [${causeWord(cause)} at ${supersededAt}; memory ${liveExists ? 'exists now' : 'does not exist now'}]\n${preview}`;
}

function formatRevision({ id, path, cause, supersededAt, sourceUpdatedAt, createdAt, contentType, tags, content }: MemoryRevision): string {
    const tagList = tags.size > 0 ? [...tags].toSorted((a, b) => a.localeCompare(b)).join(', ') : 'none';
    return [
        `revision ${id}  ${path}`,
        `${cause === 'delete' ? 'Deleted' : 'Replaced'} at: ${supersededAt}`,
        `Memory last updated before that: ${sourceUpdatedAt}`,
        `Memory created: ${createdAt}`,
        `Content type: ${contentType}`,
        `Tags: ${tagList}`,
        '',
        content,
    ].join('\n');
}

interface ListArgs {
    path?:  string
    query?: string
    limit?: number
}

function listRevisionsTool(ports: MemoryRevisionPorts): McpToolDefinition {
    return tool(
        'listRevisions',
        LIST_DESCRIPTION,
        {
            path:  z.string().optional().describe('Memory path (e.g., /state/current-goals): list only that memory\'s earlier versions'),
            query: z.string().optional().describe('Words, "quoted phrases" and term* prefixes to look for in earlier versions\' paths and text'),
            // `.optional()`, not `.default()`: the SDK's bundled zod rejects defaulted fields, so the handler applies the default.
            limit: z.number().int().positive().max(MAX_LIMIT).optional().describe(`Maximum number of revisions to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT})`),
        },
        async (args: ListArgs): Promise<CallToolResult> => {
            try {
                // Stryker disable next-line LlmNullish: the limit schema is z.number().int().positive(), which rejects 0 before the handler runs, so `args.limit || DEFAULT_LIMIT` and `args.limit ?? DEFAULT_LIMIT` pick the same value for every reachable input.
                const revisions = ports.listRevisions({ path: args.path, query: args.query, limit: args.limit ?? DEFAULT_LIMIT, nowSeconds: Math.floor(Date.now() / 1000) });
                return mcpTextResult(revisions.length === 0 ? 'No revisions found' : revisions.map(revision => formatSummary(revision)).join('\n\n'));
            } catch (error) {
                return errorResult(`Error listing revisions: ${messageOf(error)}`);
            }
        },
        { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
    );
}

function viewRevisionTool(ports: MemoryRevisionPorts): McpToolDefinition {
    return tool(
        'viewRevision',
        VIEW_DESCRIPTION,
        { revision: z.number().int().positive().describe(REVISION_ID_DESCRIPTION) },
        async (args): Promise<CallToolResult> => {
            try {
                const found = ports.getRevision(args.revision);
                return found ? mcpTextResult(formatRevision(found)) : errorResult(`Revision ${args.revision} not found`);
            } catch (error) {
                return errorResult(`Error viewing revision: ${messageOf(error)}`);
            }
        },
        { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
    );
}

function restoreRevisionTool(backend: MemoryToolBackend): McpToolDefinition {
    return tool(
        'restoreRevision',
        RESTORE_DESCRIPTION,
        { revision: z.number().int().positive().describe(REVISION_ID_DESCRIPTION) },
        async (args): Promise<CallToolResult> => {
            try {
                const { item, outcome } = await backend.restoreRevision(args.revision);
                return mcpTextResult(`Restored revision ${args.revision} to ${item.path}. ${RESTORE_CONSEQUENCE[outcome]}`);
            } catch (error) {
                return errorResult(error instanceof ItemNotFoundError ? `Revision ${args.revision} not found` : `Error restoring revision: ${messageOf(error)}`);
            }
        },
        { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } }
    );
}

/**
 * The three revision-history MCP tools of the memory server: `listRevisions`, `viewRevision` and
 * `restoreRevision`. Reads go through the injected ports; the restore is `MemoryToolBackend.restoreRevision`.
 */
export function createRevisionTools(backend: MemoryToolBackend, ports: MemoryRevisionPorts): McpToolDefinition[] {
    return [listRevisionsTool(ports), viewRevisionTool(ports), restoreRevisionTool(backend)];
}

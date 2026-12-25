import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMemoryMCPServer } from '../../../src/agent/memory-mcp-server';
import type { MemoryRevisionPorts } from '../../../src/agent/memory-revision-tools';
import type { MemoryToolBackend, RestoredRevision } from '../../../src/storage/memory-tool/backend';
import type { MemoryToolItemData } from '../../../src/storage/memory-tool/types';
import { noKeywordSearch } from '../../helpers/no-keyword-search';
import { callSdkTool } from '../../helpers/sdk-mcp-client';
import { ItemNotFoundError, withReaderText } from '@/errors';
import { createMemoryPath, type MemoryRevision, type RevisionSummary } from '@/storage';

interface RegisteredTool {
    handler:     (args: Record<string, unknown>) => Promise<CallToolResult>
    description: string
    annotations: Record<string, boolean>
    inputSchema: { shape: Record<string, { safeParse: (value: unknown) => { success: boolean } }> }
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool | undefined> }

const now = new Date('2026-03-18T12:00:00.999Z');
const nowSeconds = 1_773_835_200;

function textResult(text: string): CallToolResult {
    return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): CallToolResult {
    return { ...textResult(text), isError: true };
}

function summary(id: number, path: string, extra: Partial<RevisionSummary> = {}): RevisionSummary {
    return {
        id,
        path:            createMemoryPath(path),
        cause:           'update',
        supersededAt:    '2026-03-17T10:00:00.000Z',
        sourceUpdatedAt: '2026-03-16T09:00:00.000Z',
        contentType:     'text/plain',
        preview:         `preview of ${path}`,
        liveExists:      true,
        ...extra,
    };
}

function restored(outcome: RestoredRevision['outcome']): RestoredRevision {
    return { item: { path: createMemoryPath('/state/goals') } as MemoryToolItemData, outcome };
}

function revision(extra: Partial<MemoryRevision> = {}): MemoryRevision {
    return {
        id:              12,
        path:            createMemoryPath('/state/goals'),
        content:         'Old goals\nsecond line',
        contentType:     'text/plain',
        tags:            new Set(['work', 'active']),
        metadata:        {},
        createdAt:       '2026-03-01T08:00:00.000Z',
        sourceUpdatedAt: '2026-03-16T09:00:00.000Z',
        supersededAt:    '2026-03-17T10:00:00.000Z',
        cause:           'update',
        ...extra,
    };
}

const LIST_DESCRIPTION = 'List earlier versions of memories. Earlier versions are kept for identity, state and user memories whenever their text is replaced or the memory is deleted. path always narrows the list to that exact memory path. Without query, results are newest first; with neither path nor query, that is the most recent changes across all memories, which is how to find a memory that was deleted. With query, searches the text of earlier versions by keyword (same syntax as search_content: whole words, "quoted phrase", term*) and orders the results by relevance, best match first, also when path is given. Earlier versions never appear in search, search_content or list. Use viewRevision to read one in full and restoreRevision to bring one back.';
const VIEW_DESCRIPTION = 'Read one earlier version of a memory in full, by the revision number that listRevisions shows: its path, when and why it was replaced or deleted, content type, tags and complete content.';
const RESTORE_DESCRIPTION = 'Restore an earlier version of a memory, by the revision number that listRevisions shows: its content and tags go back to its path and replace what is there now, or recreate the memory if none exists there (for example, it was deleted). Restoring over an existing memory keeps that memory\'s read counts, metadata and expiry. If the restore replaces different content, the replaced content is kept as a new revision, and restoring that revision undoes the restore. If the memory did not exist, undoing the restore means deleting it. If the content already matches, only the tags are set and no new revision is recorded. The result says which of these happened.';

describe('revision history MCP tools', () => {
    let ports: { listRevisions: ReturnType<typeof mock<MemoryRevisionPorts['listRevisions']>>, getRevision: ReturnType<typeof mock<MemoryRevisionPorts['getRevision']>> };
    let restoreRevision: ReturnType<typeof mock<MemoryToolBackend['restoreRevision']>>;
    let backend: MemoryToolBackend;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(now);
        ports = { listRevisions: mock<MemoryRevisionPorts['listRevisions']>(() => []), getRevision: mock<MemoryRevisionPorts['getRevision']>(() => undefined) };
        restoreRevision = mock<MemoryToolBackend['restoreRevision']>(async () => restored('replaced'));
        backend = { restoreRevision } as unknown as MemoryToolBackend;
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    function server(withPorts = true): ReturnType<typeof createMemoryMCPServer> {
        return createMemoryMCPServer(backend, { keywordSearch: noKeywordSearch, revisions: withPorts ? ports : undefined });
    }

    function tool(name: string): RegisteredTool {
        const found = (server().instance as unknown as RegisteredToolInstance)._registeredTools[name];
        if(!found) {
            throw new Error(`${name} is not registered`);
        }
        return found;
    }

    describe('registration', () => {
        test('registers the three tools with the ports and none without them', () => {
            const withPorts = (server().instance as unknown as RegisteredToolInstance)._registeredTools;
            const without = (server(false).instance as unknown as RegisteredToolInstance)._registeredTools;

            for(const name of ['listRevisions', 'viewRevision', 'restoreRevision']) {
                expect(withPorts[name]).toBeDefined();
                expect(without[name]).toBeUndefined();
            }
            expect(without.view).toBeDefined();
            expect(without.search_content).toBeDefined();
        });

        test('documents each tool and annotates reads as read-only and the restore as a write', () => {
            expect(tool('listRevisions').description).toBe(LIST_DESCRIPTION);
            expect(tool('viewRevision').description).toBe(VIEW_DESCRIPTION);
            expect(tool('restoreRevision').description).toBe(RESTORE_DESCRIPTION);
            expect(tool('listRevisions').annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
            expect(tool('viewRevision').annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
            expect(tool('restoreRevision').annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
        });

        test('validates path, query, limit and revision', () => {
            const { path, query, limit } = tool('listRevisions').inputSchema.shape;
            for(const value of [undefined, '/state/goals']) {
                expect(path.safeParse(value).success).toBe(true);
            }
            expect(path.safeParse(5).success).toBe(false);
            for(const value of [undefined, 'sqlite "x y"']) {
                expect(query.safeParse(value).success).toBe(true);
            }
            expect(query.safeParse(5).success).toBe(false);
            for(const value of [undefined, 1, 20, 50]) {
                expect(limit.safeParse(value).success).toBe(true);
            }
            for(const value of [0, -1, 51, 1.5, '5']) {
                expect(limit.safeParse(value).success).toBe(false);
            }
            for(const name of ['viewRevision', 'restoreRevision']) {
                const { revision: id } = tool(name).inputSchema.shape;
                for(const value of [1, 12]) {
                    expect(id.safeParse(value).success).toBe(true);
                }
                for(const value of [undefined, 0, -3, 1.5, '12']) {
                    expect(id.safeParse(value).success).toBe(false);
                }
            }
        });

        test('through the SDK validator, accepts no arguments for the list and rejects a limit above 50', async () => {
            const sdk = server();

            expect(await callSdkTool(sdk, 'listRevisions', {})).toEqual(textResult('No revisions found'));
            expect(ports.listRevisions).toHaveBeenCalledWith({ path: undefined, query: undefined, limit: 20, nowSeconds });

            ports.listRevisions.mockClear();
            const overCap = await callSdkTool(sdk, 'listRevisions', { limit: 51 });
            const noSuchNumber = await callSdkTool(sdk, 'viewRevision', { revision: 0 });
            const missing = await callSdkTool(sdk, 'restoreRevision', {});
            expect([overCap.isError, noSuchNumber.isError, missing.isError]).toEqual([true, true, true]);
            expect(ports.listRevisions).not.toHaveBeenCalled();
            expect(ports.getRevision).not.toHaveBeenCalled();
            expect(restoreRevision).not.toHaveBeenCalled();
        });
    });

    describe('listRevisions', () => {
        test('makes one port call with the parsed limit and the current time as whole epoch seconds', async () => {
            await tool('listRevisions').handler({ limit: 20 });

            expect(ports.listRevisions).toHaveBeenCalledTimes(1);
            expect(ports.listRevisions).toHaveBeenCalledWith({ path: undefined, query: undefined, limit: 20, nowSeconds });
        });

        test('passes path, query and limit through', async () => {
            await tool('listRevisions').handler({ path: '/state/goals', query: '"old goals" plan*', limit: 3 });

            expect(ports.listRevisions).toHaveBeenCalledWith({ path: '/state/goals', query: '"old goals" plan*', limit: 3, nowSeconds });
        });

        test('prints one block per revision: header with cause and whether the memory exists, then the preview', async () => {
            ports.listRevisions.mockReturnValue([
                summary(12, '/state/goals'),
                summary(9, '/identity/values', { cause: 'delete', liveExists: false, supersededAt: '2026-03-10T00:00:00.000Z', preview: 'first line\nsecond line' }),
            ]);

            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(textResult([
                'revision 12  /state/goals  [replaced at 2026-03-17T10:00:00.000Z; memory exists now]\npreview of /state/goals',
                'revision 9  /identity/values  [deleted at 2026-03-10T00:00:00.000Z; memory does not exist now]\nfirst line\nsecond line',
            ].join('\n\n')));
        });

        test('says so when there are no revisions', async () => {
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(textResult('No revisions found'));
        });

        test('returns a failure from the port as an error result', async () => {
            ports.listRevisions.mockImplementation(() => {
                throw withReaderText(new Error('own words'), 'database is locked');
            });
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(errorResult('Error listing revisions: database is locked'));

            ports.listRevisions.mockImplementation(() => {
                throw 'plain failure';
            });
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(errorResult('Error listing revisions: plain failure'));
        });

        test('reports a failure message exactly as thrown, whitespace and non-string values included', async () => {
            ports.listRevisions.mockImplementation(() => {
                throw new Error('  spaced out \n');
            });
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(errorResult('Error listing revisions:   spaced out \n'));

            ports.listRevisions.mockImplementation(() => {
                throw '  padded failure ';
            });
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(errorResult('Error listing revisions:   padded failure '));

            ports.listRevisions.mockImplementation(() => {
                throw Symbol('odd failure');
            });
            expect(await tool('listRevisions').handler({ limit: 20 })).toEqual(errorResult('Error listing revisions: Symbol(odd failure)'));
        });
    });

    describe('viewRevision', () => {
        test('prints the path, cause, times, content type, sorted tags and the whole content', async () => {
            ports.getRevision.mockReturnValue(revision());

            expect(await tool('viewRevision').handler({ revision: 12 })).toEqual(textResult([
                'revision 12  /state/goals',
                'Replaced at: 2026-03-17T10:00:00.000Z',
                'Memory last updated before that: 2026-03-16T09:00:00.000Z',
                'Memory created: 2026-03-01T08:00:00.000Z',
                'Content type: text/plain',
                'Tags: active, work',
                '',
                'Old goals\nsecond line',
            ].join('\n')));
            expect(ports.getRevision).toHaveBeenCalledWith(12);
        });

        test('says deleted for a deletion and none for no tags', async () => {
            ports.getRevision.mockReturnValue(revision({ cause: 'delete', tags: new Set(), contentType: 'text/markdown' }));

            const result = await tool('viewRevision').handler({ revision: 12 });
            const text = (result.content[0] as { text: string }).text;

            expect(text).toContain('Deleted at: 2026-03-17T10:00:00.000Z');
            expect(text).toContain('Content type: text/markdown');
            expect(text).toContain('Tags: none\n');
            expect(text).not.toContain('Replaced at');
        });

        test('lists a single tag', async () => {
            ports.getRevision.mockReturnValue(revision({ tags: new Set(['solo']) }));

            const result = await tool('viewRevision').handler({ revision: 12 });

            expect((result.content[0] as { text: string }).text).toContain('Tags: solo\n');
        });

        test('says the revision was not found', async () => {
            expect(await tool('viewRevision').handler({ revision: 7 })).toEqual(errorResult('Revision 7 not found'));
            expect(ports.getRevision).toHaveBeenCalledWith(7);
        });

        test('returns a failure from the port as an error result', async () => {
            ports.getRevision.mockImplementation(() => {
                throw withReaderText(new Error('own words'), 'database is locked');
            });
            expect(await tool('viewRevision').handler({ revision: 7 })).toEqual(errorResult('Error viewing revision: database is locked'));

            ports.getRevision.mockImplementation(() => {
                throw 'plain failure';
            });
            expect(await tool('viewRevision').handler({ revision: 7 })).toEqual(errorResult('Error viewing revision: plain failure'));
        });
    });

    describe('restoreRevision', () => {
        test('restores through the backend and, for a replaced memory, says the replaced text was kept as a revision that undoes it', async () => {
            expect(await tool('restoreRevision').handler({ revision: 12 })).toEqual(textResult(
                'Restored revision 12 to /state/goals. The text it replaced was kept as a new revision (find it with listRevisions and that path); restoring that revision undoes this restore.'
            ));
            expect(restoreRevision).toHaveBeenCalledTimes(1);
            expect(restoreRevision).toHaveBeenCalledWith(12);
        });

        test('for a recreated memory, says no memory existed and that undoing means deleting it', async () => {
            restoreRevision.mockResolvedValue(restored('recreated'));

            expect(await tool('restoreRevision').handler({ revision: 12 })).toEqual(textResult(
                'Restored revision 12 to /state/goals. No memory existed there, so it was recreated from the revision; to undo this, delete the memory.'
            ));
        });

        test('for matching content, says only the tags were set and no revision was recorded', async () => {
            restoreRevision.mockResolvedValue(restored('unchanged-content'));

            expect(await tool('restoreRevision').handler({ revision: 12 })).toEqual(textResult(
                'Restored revision 12 to /state/goals. The text already matched, so only the tags were set to the revision\'s tags; no new revision was recorded.'
            ));
        });

        test('says the revision was not found', async () => {
            restoreRevision.mockRejectedValue(new ItemNotFoundError('revision 7'));

            expect(await tool('restoreRevision').handler({ revision: 7 })).toEqual(errorResult('Revision 7 not found'));
        });

        test('returns any other failure as an error result', async () => {
            restoreRevision.mockRejectedValue(withReaderText(new Error('own words'), 'database is locked'));
            expect(await tool('restoreRevision').handler({ revision: 7 })).toEqual(errorResult('Error restoring revision: database is locked'));

            restoreRevision.mockRejectedValue('plain failure');
            expect(await tool('restoreRevision').handler({ revision: 7 })).toEqual(errorResult('Error restoring revision: plain failure'));
        });
    });
});

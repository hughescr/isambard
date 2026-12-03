import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMemoryMCPServer, type MemorySearchVectors } from '../../../src/agent/memory-mcp-server';
import { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import { createIndexLayer, createMemoryPath } from '../../../src/storage/memory-tool/types';
import { ensureVecTables, loadVecExtension } from '../../../src/storage/memory-vec-store/vec-tables';
import { callSdkTool } from '../../helpers/sdk-mcp-client';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';
import * as storage from '@/storage';

interface RegisteredTool {
    handler:     (args: { query: string, limit: number, layer?: string }) => Promise<CallToolResult>
    description: string
    annotations: Record<string, boolean>
    inputSchema: {
        shape: {
            layer: { unwrap: () => { safeParse: (value: unknown) => { success: boolean } } }
        }
    }
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool | undefined> }

function registeredTool(server: ReturnType<typeof createMemoryMCPServer>): RegisteredTool | undefined {
    return (server.instance as unknown as RegisteredToolInstance)._registeredTools.semantic_search;
}

const now = new Date('2026-03-18T12:00:00.999Z');
const nowSeconds = 1_773_835_200;
const activeModel = 'current-model';
const query = new Uint8Array(128);
query[0] = 3;
const args = { query: 'The project uses SQLite', limit: 4 };

function resultText(text: string): CallToolResult {
    return { content: [{ type: 'text', text }] };
}

describe('semantic_search MCP tool', () => {
    let db: ReturnType<typeof createTestDatabase>;
    let backend: MemoryToolBackend;
    let vectors: MemorySearchVectors;
    const embedder = {
        encode: mock<storage.EmbedderLike['encode']>(),
        close:  mock(async () => {}),
    };

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(now);
        mockLogger.warn.mockClear();
        db = createTestDatabase();
        backend = new MemoryToolBackend(db);
        const ready = loadVecExtension(db);
        if(!ready.ok) {
            throw ready.error;
        }
        ensureVecTables(ready);
        vectors = { db: ready, activeModel };
        const packed = new Uint8Array(129);
        packed.set(query);
        packed[128] = 255;
        embedder.encode.mockReset();
        embedder.encode.mockResolvedValue({ data: packed });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
    });

    function seed(id: number, path: string, content: string, byte: number, expiry: number | null = null, model = activeModel): void {
        db.run(`INSERT INTO memories(id,path,content,content_type,content_hash,created_at,updated_at,expires_at)
                VALUES(?,?,?,'text','new hash','created','updated',?)`, [id, path, content, expiry]);
        const bytes = new Uint8Array(128);
        bytes[0] = byte;
        db.run('INSERT INTO memory_vec SELECT id, namespace, vec_bit(?) FROM memories WHERE id=?', [bytes, id]);
        db.run("INSERT INTO memory_embeddings VALUES (?, 'old hash', ?)", [id, model]);
    }

    function searchTool(recordAccess?: (paths: storage.MemoryPath[]) => Promise<void>): RegisteredTool {
        const tool = registeredTool(createMemoryMCPServer(backend, { vectors, embedder, recordAccess }));
        if(!tool) {
            throw new Error('semantic_search is not registered');
        }
        return tool;
    }

    test('does not register semantic search without both vector store and embedder', () => {
        expect(registeredTool(createMemoryMCPServer(backend))).toBeUndefined();
        expect(registeredTool(createMemoryMCPServer(backend, { vectors }))).toBeUndefined();
        expect(registeredTool(createMemoryMCPServer(backend, { embedder }))).toBeUndefined();
    });

    test('registers the documented search metadata and validates searchable layers', () => {
        const tool = searchTool();
        expect(tool.description).toBe('Semantic search over memories by content similarity. Use the `search` tool for tag-based filtering instead. The query is embedded the same way memory content is, so phrase it in the form a matching memory would take — declarative statements rather than questions.');
        expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
        const layer = tool.inputSchema.shape.layer.unwrap();
        for(const name of ['identity', 'state', 'events', 'users']) {
            expect(layer.safeParse(name).success).toBe(true);
        }
        expect(layer.safeParse('').success).toBe(false);
        expect(layer.safeParse('unknown').success).toBe(false);
    });

    test('through the SDK validator, defaults to five hits and forwards the packed query and epoch seconds', async () => {
        const search = spyOn(storage, 'searchMemoryVectors');
        const server = createMemoryMCPServer(backend, { vectors, embedder });

        const result = await callSdkTool(server, 'semantic_search', { query: args.query });

        expect(result).toEqual(resultText('No semantically similar memories found'));
        expect(embedder.encode).toHaveBeenCalledTimes(1);
        expect(embedder.encode).toHaveBeenCalledWith([args.query]);
        expect(search).toHaveBeenCalledTimes(1);
        expect(search).toHaveBeenCalledWith(vectors.db, { query, limit: 5, namespace: undefined, activeModel, nowSeconds });
    });

    test('searches live vectors for the active model, keeping distance order and current content without per-hit reads', async () => {
        seed(1, '/state/changed', 'current stored text', 1, nowSeconds + 1);
        seed(2, '/users/alice/note', 'per-person note', 3);
        seed(3, '/state/expired', 'expired text', 3, nowSeconds);
        seed(4, '/state/retired', 'retired model', 3, null, 'retired-model');
        db.run("INSERT INTO memory_vec VALUES (5, 'state', vec_bit(?))", [query]);
        const get = spyOn(backend, 'get');
        const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {});
        const handler = searchTool(recordAccess).handler;

        expect(await handler(args)).toEqual(resultText(
            '/users/alice/note [distance: 0, layer: users]\nper-person note\n\n/state/changed [distance: 1, layer: state]\ncurrent stored text'
        ));
        expect(get).not.toHaveBeenCalled();
        expect(recordAccess).toHaveBeenCalledTimes(1);
        expect(recordAccess).toHaveBeenCalledWith(['/state/changed']);
    });

    test('restricts results to the requested namespace and respects an explicit limit', async () => {
        seed(1, '/identity/closer', 'identity', 3);
        seed(2, '/users/alice/near', 'near', 1);
        seed(3, '/users/alice/far', 'far', 0);
        const handler = searchTool().handler;

        expect(await handler({ ...args, layer: 'users', limit: 1 })).toEqual(resultText('/users/alice/near [distance: 1, layer: users]\nnear'));
        expect(await handler({ ...args, layer: 'state' })).toEqual(resultText('No semantically similar memories found'));
    });

    test.each([0, 199, 200, 201])('renders a %i-character preview using the namespace on the hit', async (size) => {
        const content = 'x'.repeat(size);
        const hit = { path: createMemoryPath('/state/unusual'), content, namespace: createIndexLayer('users'), distance: 17 };
        spyOn(storage, 'searchMemoryVectors').mockReturnValue([hit]);
        const preview = size === 201 ? `${'x'.repeat(200)}...` : content;

        expect(await searchTool().handler(args)).toEqual(resultText(`/state/unusual [distance: 17, layer: users]\n${preview}`));
    });

    test('records only exact state paths together, logs a rejected write, and still returns hits', async () => {
        seed(1, '/state/one', 'one', 3);
        seed(2, '/states/near', 'other prefix', 3);
        seed(3, '/events/state/nested', 'nested segment', 3);
        seed(4, '/state/two', 'two', 3);
        const error = new Error('access write failed');
        const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {
            throw error;
        });
        const paths = ['/state/one', '/state/two'];

        const result = await searchTool(recordAccess).handler(args);

        expect(result).toEqual(resultText([
            '/state/one [distance: 0, layer: state]\none',
            '/states/near [distance: 0, layer: states]\nother prefix',
            '/events/state/nested [distance: 0, layer: events]\nnested segment',
            '/state/two [distance: 0, layer: state]\ntwo',
        ].join('\n\n')));
        expect(recordAccess).toHaveBeenCalledTimes(1);
        expect(recordAccess).toHaveBeenCalledWith(paths);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ error, paths, msg: 'Failed to record memory access from semantic_search' });
    });

    test('does not record an empty access batch even when non-state results exist', async () => {
        seed(1, '/states/not-state', 'other prefix', 3);
        const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {});
        const handler = searchTool(recordAccess).handler;

        expect(await handler(args)).toEqual(resultText('/states/not-state [distance: 0, layer: states]\nother prefix'));
        expect(await handler({ ...args, layer: 'state' })).toEqual(resultText('No semantically similar memories found'));
        expect(recordAccess).not.toHaveBeenCalled();
    });

    test('returns state hits when access recording is not configured', async () => {
        seed(1, '/state/hit', 'state', 3);

        expect(await searchTool().handler(args)).toEqual(resultText('/state/hit [distance: 0, layer: state]\nstate'));
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test.each([
        [new Error('embedding failed'), 'embedding failed'],
        [Symbol('embedding failed'), 'Symbol(embedding failed)'],
    ])('reports a failed embed without searching', async (error, message) => {
        embedder.encode.mockRejectedValueOnce(error);
        const search = spyOn(storage, 'searchMemoryVectors');

        expect(await searchTool().handler(args)).toEqual({ ...resultText(`Error in semantic search: ${message}`), isError: true });
        expect(search).not.toHaveBeenCalled();
    });

    test('reports a short embedding without searching, and searches with the first 128 bytes of a long one', async () => {
        embedder.encode.mockResolvedValueOnce({ data: new Uint8Array(storage.PACKED_EMBEDDING_BYTES - 1) });
        const search = spyOn(storage, 'searchMemoryVectors').mockReturnValue([]);

        expect(await searchTool().handler(args)).toEqual({ ...resultText('Error in semantic search: Embedding must be at least 128 bytes; got 127'), isError: true });
        expect(search).not.toHaveBeenCalled();

        const long = new Uint8Array(storage.PACKED_EMBEDDING_BYTES + 1).fill(3);
        embedder.encode.mockResolvedValueOnce({ data: long });
        await searchTool().handler(args);
        expect(search.mock.calls[0]?.[1].query).toEqual(new Uint8Array(storage.PACKED_EMBEDDING_BYTES).fill(3));
    });

    test('reports a failed vector query', async () => {
        spyOn(storage, 'searchMemoryVectors').mockImplementation(() => {
            throw new Error('vector query failed');
        });

        expect(await searchTool().handler(args)).toEqual({ ...resultText('Error in semantic search: vector query failed'), isError: true });
    });
});

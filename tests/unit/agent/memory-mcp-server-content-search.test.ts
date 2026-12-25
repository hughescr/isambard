import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { MemorySearchVectors } from '../../../src/agent/memory-content-search';
import { createMemoryMCPServer } from '../../../src/agent/memory-mcp-server';
import type { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import { createIndexLayer, createMemoryPath } from '../../../src/storage/memory-tool/types';
import { callSdkTool } from '../../helpers/sdk-mcp-client';
import { mockLogger } from '../../setup';
import { withReaderText } from '@/errors';
import * as storage from '@/storage';

interface SearchArgs { query: string, layer?: string, limit: number, mode: string }
interface RegisteredTool {
    handler:     (args: SearchArgs) => Promise<CallToolResult>
    description: string
    annotations: Record<string, boolean>
    inputSchema: {
        shape: Record<'layer' | 'limit' | 'mode', { safeParse: (value: unknown) => { success: boolean } }>
    }
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool | undefined> }
type KeywordSearch = (options: storage.KeywordSearchOptions) => storage.MemoryKeywordHit[];

function registeredTools(server: ReturnType<typeof createMemoryMCPServer>): RegisteredToolInstance['_registeredTools'] {
    return (server.instance as unknown as RegisteredToolInstance)._registeredTools;
}

const now = new Date('2026-03-18T12:00:00.999Z');
const nowSeconds = 1_773_835_200;
const activeModel = 'current-model';
const query = new Uint8Array(128);
query[0] = 3;
const args = { query: 'The project uses SQLite', limit: 5, mode: 'hybrid' };
const NOTICE = 'Semantic ranking was unavailable; these results are keyword matches only.';

/** Lets every microtask already queued, and those they queue in turn, run. */
async function flush(count = 20): Promise<void> {
    for(let index = 0; index < count; index += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask drain, not a real async loop
        await Promise.resolve();
    }
}

function resultText(text: string): CallToolResult {
    return { content: [{ type: 'text', text }] };
}

function errorText(text: string): CallToolResult {
    return { ...resultText(text), isError: true };
}

function keywordHit(path: string, excerpt: string, extra: { namespace?: string, content?: string } = {}): storage.MemoryKeywordHit {
    return {
        id:        1,
        path:      createMemoryPath(path),
        namespace: createIndexLayer(extra.namespace ?? path.split('/')[1]),
        content:   extra.content ?? excerpt,
        excerpt,
    };
}

function vectorHit(path: string, distance: number, extra: { namespace?: string, content?: string } = {}): storage.MemoryVectorHit {
    return {
        path:      createMemoryPath(path),
        namespace: createIndexLayer(extra.namespace ?? path.split('/')[1]),
        content:   extra.content ?? `content of ${path}`,
        distance,
    };
}

const DESCRIPTION = 'Search memory content by words and by meaning. Keyword matching searches memory paths and content, matching whole words and ignoring case and Latin accents; results are ranked by relevance. Use "quoted phrase" to require words side by side and term* for words starting with term. Results combine both kinds of match; mode keyword or semantic uses only one. Semantic matching works best on a statement a matching memory would make rather than a question. Use search to find memories by tag.';

describe('search_content MCP tool', () => {
    let backend: MemoryToolBackend;
    let vectors: MemorySearchVectors;
    let keywordSearch: ReturnType<typeof mock<KeywordSearch>>;
    let embedder: { encode: ReturnType<typeof mock<storage.EmbedderLike['encode']>>, close: ReturnType<typeof mock<() => Promise<void>>> };
    let vectorSearch: ReturnType<typeof spyOn<typeof storage, 'searchMemoryVectors'>>;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(now);
        mockLogger.warn.mockClear();
        backend = {} as MemoryToolBackend;
        vectors = { db: { db: {} } as unknown as storage.VecDatabase, activeModel };
        keywordSearch = mock<KeywordSearch>(() => []);
        const packed = new Uint8Array(129);
        packed.set(query);
        packed[128] = 255;
        embedder = { encode: mock<storage.EmbedderLike['encode']>(async () => ({ data: packed })), close: mock(async () => {}) };
        vectorSearch = spyOn(storage, 'searchMemoryVectors').mockReturnValue([]);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        mockLogger.warn.mockClear();
    });

    function toolWith(extra: { recordAccess?: (paths: storage.MemoryPath[]) => Promise<void>, withVectors?: boolean } = {}): RegisteredTool {
        const withVectors = extra.withVectors ?? true;
        const server = createMemoryMCPServer(backend, {
            keywordSearch,
            recordAccess: extra.recordAccess,
            vectors:      withVectors ? vectors : undefined,
            embedder:     withVectors ? embedder : undefined,
        });
        const found = registeredTools(server).search_content;
        if(!found) {
            throw new Error('search_content is not registered');
        }
        return found;
    }

    describe('registration', () => {
        test('is registered with or without vectors and embedder, and semantic_search is gone', () => {
            for(const options of [{}, { vectors }, { embedder }, { vectors, embedder }]) {
                const tools = registeredTools(createMemoryMCPServer(backend, { keywordSearch, ...options }));
                expect(tools.search_content).toBeDefined();
                expect(tools.semantic_search).toBeUndefined();
                expect(tools.search).toBeDefined();
            }
        });

        test('registers the documented metadata and validates layer, limit and mode', () => {
            const tool = toolWith();
            expect(tool.description).toBe(DESCRIPTION);
            expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
            const { layer, limit, mode } = tool.inputSchema.shape;
            for(const name of ['identity', 'state', 'events', 'users']) {
                expect(layer.safeParse(name).success).toBe(true);
            }
            expect(layer.safeParse('').success).toBe(false);
            expect(layer.safeParse('unknown').success).toBe(false);
            for(const value of [undefined, 1, 5, 50]) {
                expect(limit.safeParse(value).success).toBe(true);
            }
            for(const value of [0, -1, 51, 1.5, '5']) {
                expect(limit.safeParse(value).success).toBe(false);
            }
            for(const value of [undefined, 'hybrid', 'keyword', 'semantic']) {
                expect(mode.safeParse(value).success).toBe(true);
            }
            for(const value of ['', 'Hybrid', 'both']) {
                expect(mode.safeParse(value).success).toBe(false);
            }
        });

        test('through the SDK validator, accepts only the query and rejects a limit above 50', async () => {
            const server = createMemoryMCPServer(backend, { keywordSearch });

            expect(await callSdkTool(server, 'search_content', { query: 'sqlite' })).toEqual(resultText(`No matching memories found\n\n${NOTICE}`));
            expect(keywordSearch).toHaveBeenCalledWith({ query: 'sqlite', limit: 20, namespace: undefined, nowSeconds });

            keywordSearch.mockClear();
            const rejected = await callSdkTool(server, 'search_content', { query: 'sqlite', limit: 51 });
            expect(rejected.isError).toBe(true);
            expect(keywordSearch).not.toHaveBeenCalled();
        });
    });

    describe('modes', () => {
        test('hybrid with vectors runs both sides, fuses them and adds no notice', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/both', 'both words'), keywordHit('/state/kw', 'kw words')]);
            vectorSearch.mockReturnValue([vectorHit('/state/both', 2, { content: 'both text' }), vectorHit('/state/vec', 5, { content: 'vec text' })]);

            expect(await toolWith().handler(args)).toEqual(resultText([
                '/state/both [layer: state, matched: keyword + semantic (distance 2)]\nboth words',
                '/state/kw [layer: state, matched: keyword]\nkw words',
                '/state/vec [layer: state, matched: semantic (distance 5)]\nvec text',
            ].join('\n\n')));
            expect(embedder.encode).toHaveBeenCalledTimes(1);
            expect(embedder.encode).toHaveBeenCalledWith([args.query]);
            expect(keywordSearch).toHaveBeenCalledWith({ query: args.query, limit: 20, namespace: undefined, nowSeconds });
            expect(vectorSearch).toHaveBeenCalledWith(vectors.db, { query, limit: 20, namespace: undefined, activeModel, nowSeconds });
        });

        test('an explicit hybrid mode behaves as the default', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/kw', 'kw words')]);
            vectorSearch.mockReturnValue([vectorHit('/state/vec', 5, { content: 'vec text' })]);

            const server = createMemoryMCPServer(backend, { keywordSearch, vectors, embedder });
            expect(await callSdkTool(server, 'search_content', { query: args.query })).toEqual(await toolWith().handler(args));
            expect(keywordSearch).toHaveBeenCalledTimes(2);
            expect(vectorSearch).toHaveBeenCalledTimes(2);
        });

        test('hybrid with no vectors and no embedder continues with keywords only and says so', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/kw', 'kw words')]);

            expect(await toolWith({ withVectors: false }).handler(args)).toEqual(resultText(`/state/kw [layer: state, matched: keyword]\nkw words\n\n${NOTICE}`));
            expect(embedder.encode).not.toHaveBeenCalled();
            expect(vectorSearch).not.toHaveBeenCalled();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test.each([
            ['only vectors', { vectors }],
            ['only an embedder', { embedder }],
        ])('hybrid with %s is keywords only, with the notice', async (_title, options) => {
            keywordSearch.mockReturnValue([keywordHit('/state/kw', 'kw words')]);
            const tool = registeredTools(createMemoryMCPServer(backend, { keywordSearch, ...options })).search_content!;

            expect(await tool.handler(args)).toEqual(resultText(`/state/kw [layer: state, matched: keyword]\nkw words\n\n${NOTICE}`));
            expect(embedder.encode).not.toHaveBeenCalled();
            expect(vectorSearch).not.toHaveBeenCalled();
        });

        test.each([
            ['with vectors', true],
            ['without vectors', false],
        ])('keyword mode %s reads only the keyword index, embeds nothing and adds no notice', async (_title, withVectors) => {
            keywordSearch.mockReturnValue([keywordHit('/state/kw', 'kw words')]);

            expect(await toolWith({ withVectors }).handler({ ...args, mode: 'keyword' })).toEqual(resultText('/state/kw [layer: state, matched: keyword]\nkw words'));
            expect(embedder.encode).not.toHaveBeenCalled();
            expect(vectorSearch).not.toHaveBeenCalled();
        });

        test('semantic mode with vectors reads only the vector index', async () => {
            vectorSearch.mockReturnValue([vectorHit('/state/vec', 5, { content: 'vec text' })]);

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(resultText('/state/vec [layer: state, matched: semantic (distance 5)]\nvec text'));
            expect(keywordSearch).not.toHaveBeenCalled();
            expect(vectorSearch).toHaveBeenCalledWith(vectors.db, { query, limit: 20, namespace: undefined, activeModel, nowSeconds });
        });

        test('semantic mode without vectors or embedder is an error and reads nothing', async () => {
            expect(await toolWith({ withVectors: false }).handler({ ...args, mode: 'semantic' })).toEqual(
                errorText('Semantic search is unavailable: the vector index is not enabled')
            );
            expect(embedder.encode).not.toHaveBeenCalled();
            expect(keywordSearch).not.toHaveBeenCalled();
            expect(vectorSearch).not.toHaveBeenCalled();
        });

        test('keyword and semantic modes keep their own order and cut it to the limit', async () => {
            keywordSearch.mockReturnValue(['/state/k3', '/state/k1', '/state/k2'].map(path => keywordHit(path, path)));
            vectorSearch.mockReturnValue(['/state/v2', '/state/v3', '/state/v1'].map((path, index) => vectorHit(path, index, { content: path })));

            expect(await toolWith().handler({ ...args, mode: 'keyword', limit: 2 })).toEqual(resultText([
                '/state/k3 [layer: state, matched: keyword]\n/state/k3',
                '/state/k1 [layer: state, matched: keyword]\n/state/k1',
            ].join('\n\n')));
            expect(await toolWith().handler({ ...args, mode: 'semantic', limit: 2 })).toEqual(resultText([
                '/state/v2 [layer: state, matched: semantic (distance 0)]\n/state/v2',
                '/state/v3 [layer: state, matched: semantic (distance 1)]\n/state/v3',
            ].join('\n\n')));
        });
    });

    describe('when the query cannot be embedded', () => {
        test.each([
            [withReaderText(new Error('own words'), 'embedding failed'), 'embedding failed'],
            [Symbol('embedding failed'), 'Symbol(embedding failed)'],
        ])('hybrid falls back to keywords with the notice and logs a warning', async (error) => {
            embedder.encode.mockRejectedValueOnce(error);
            keywordSearch.mockReturnValue([keywordHit('/state/kw', 'kw words')]);

            expect(await toolWith().handler(args)).toEqual(resultText(`/state/kw [layer: state, matched: keyword]\nkw words\n\n${NOTICE}`));
            expect(vectorSearch).not.toHaveBeenCalled();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error, msg: 'Query embedding failed; semantic ranking unavailable' });
        });

        test.each([
            [withReaderText(new Error('own words'), 'embedding failed'), 'embedding failed'],
            [Symbol('embedding failed'), 'Symbol(embedding failed)'],
        ])('semantic mode is an error that names the reason and reads nothing', async (error, message) => {
            embedder.encode.mockRejectedValueOnce(error);

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(errorText(`Semantic search is unavailable: ${message}`));
            expect(keywordSearch).not.toHaveBeenCalled();
            expect(vectorSearch).not.toHaveBeenCalled();
        });

        test('a short embedding counts as a failed embedding, a long one is cut to 128 bytes', async () => {
            embedder.encode.mockResolvedValueOnce({ data: new Uint8Array(storage.PACKED_EMBEDDING_BYTES - 1) });

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(errorText('Semantic search is unavailable: Embedding must be at least 128 bytes; got 127'));

            embedder.encode.mockResolvedValueOnce({ data: new Uint8Array(storage.PACKED_EMBEDDING_BYTES + 1).fill(3) });
            await toolWith().handler({ ...args, mode: 'semantic' });
            expect(vectorSearch.mock.calls[0]?.[1].query).toEqual(new Uint8Array(storage.PACKED_EMBEDDING_BYTES).fill(3));
        });
    });

    describe('limit and candidates', () => {
        test.each([
            [1, 20],
            [5, 20],
            [6, 24],
            [10, 40],
            [50, 200],
        ])('with limit %i both sides are asked for %i candidates', async (limit, candidates) => {
            await toolWith().handler({ ...args, limit });

            expect(keywordSearch).toHaveBeenCalledWith({ query: args.query, limit: candidates, namespace: undefined, nowSeconds });
            expect(vectorSearch).toHaveBeenCalledWith(vectors.db, { query, limit: candidates, namespace: undefined, activeModel, nowSeconds });
        });

        test('with no limit and no vectors, asks for 20 candidates and returns the best five', async () => {
            const hits = Array.from({ length: 30 }, (_unused, index) => keywordHit(`/state/m${String(index).padStart(2, '0')}`, `hit ${index}`));
            keywordSearch.mockReturnValue(hits);

            const result = await toolWith({ withVectors: false }).handler(args);

            expect(keywordSearch).toHaveBeenCalledWith({ query: args.query, limit: 20, namespace: undefined, nowSeconds });
            expect(result).toEqual(resultText(`${hits.slice(0, 5).map(hit => `${hit.path} [layer: state, matched: keyword]\n${hit.excerpt}`).join('\n\n')}\n\n${NOTICE}`));
        });

        test('hybrid fuses the candidate lists by reciprocal rank and keeps the best limit', async () => {
            keywordSearch.mockReturnValue(['/state/a', '/state/b', '/state/c'].map(path => keywordHit(path, `kw ${path}`)));
            vectorSearch.mockReturnValue(['/state/c', '/state/b', '/state/d'].map((path, index) => vectorHit(path, index, { content: `vec ${path}` })));

            expect(await toolWith().handler({ ...args, limit: 3 })).toEqual(resultText([
                '/state/c [layer: state, matched: keyword + semantic (distance 0)]\nkw /state/c',
                '/state/b [layer: state, matched: keyword + semantic (distance 1)]\nkw /state/b',
                '/state/a [layer: state, matched: keyword]\nkw /state/a',
            ].join('\n\n')));
        });

        test('equal fused scores are ordered by path', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/z', 'kw z')]);
            vectorSearch.mockReturnValue([vectorHit('/state/a', 4, { content: 'vec a' })]);

            expect(await toolWith().handler(args)).toEqual(resultText([
                '/state/a [layer: state, matched: semantic (distance 4)]\nvec a',
                '/state/z [layer: state, matched: keyword]\nkw z',
            ].join('\n\n')));
        });
    });

    describe('ordering and time', () => {
        test('embeds first, then reads keywords and vectors back to back with the one nowSeconds taken after the embedding', async () => {
            const events: string[] = [];
            embedder.encode.mockImplementation(async () => {
                events.push('embed');
                // The clock moves only after the embedder has yielded, so a read that sampled it while embedding was pending would see the old time.
                await Promise.resolve();
                jest.setSystemTime(new Date(now.getTime() + 5000));
                events.push('embedded');
                return { data: new Uint8Array(128) };
            });
            keywordSearch.mockImplementation((options) => {
                events.push(`keyword ${options.nowSeconds}`);
                jest.setSystemTime(new Date(now.getTime() + 9000));
                // A microtask queued by the first read runs before the second read only if the handler awaits in between.
                void Promise.resolve().then(() => events.push('tick'));
                return [];
            });
            vectorSearch.mockImplementation((_db, options) => {
                events.push(`vector ${options.nowSeconds}`);
                return [];
            });

            await toolWith().handler(args);

            expect(events).toEqual(['embed', 'embedded', `keyword ${nowSeconds + 5}`, `vector ${nowSeconds + 5}`, 'tick']);
        });
    });

    describe('layer filter', () => {
        test('passes the same namespace to both sides', async () => {
            await toolWith().handler({ ...args, layer: 'users' });

            expect(keywordSearch).toHaveBeenCalledWith({ query: args.query, limit: 20, namespace: 'users', nowSeconds });
            expect(vectorSearch).toHaveBeenCalledWith(vectors.db, { query, limit: 20, namespace: 'users', activeModel, nowSeconds });
        });

        test('omits the namespace when no layer is given', async () => {
            await toolWith().handler(args);

            expect(keywordSearch.mock.calls[0]?.[0].namespace).toBeUndefined();
            expect(vectorSearch.mock.calls[0]?.[1].namespace).toBeUndefined();
        });
    });

    describe('output', () => {
        test.each([
            [0, ''],
            [199, 'x'.repeat(199)],
            [200, 'x'.repeat(200)],
            [201, `${'x'.repeat(200)}...`],
        ])('previews a semantic-only hit of %i characters as its first 200 characters', async (size, preview) => {
            vectorSearch.mockReturnValue([vectorHit('/state/unusual', 17, { content: 'x'.repeat(size), namespace: 'users' })]);

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(resultText(`/state/unusual [layer: users, matched: semantic (distance 17)]\n${preview}`));
        });

        test.each([
            ['199 ASCII and one astral character, 200 code points', `${'x'.repeat(199)}😀`, `${'x'.repeat(199)}😀`],
            ['200 ASCII and one astral character, 201 code points', `${'x'.repeat(200)}😀`, `${'x'.repeat(200)}...`],
            ['an astral character at the cut, 201 code points', `${'x'.repeat(199)}😀x`, `${'x'.repeat(199)}😀...`],
            ['200 astral characters, 400 UTF-16 units', '😀'.repeat(200), '😀'.repeat(200)],
            ['201 astral characters', '😀'.repeat(201), `${'😀'.repeat(200)}...`],
        ])('previews a semantic-only hit of %s without splitting a surrogate pair', async (_title, content, preview) => {
            vectorSearch.mockReturnValue([vectorHit('/state/astral', 3, { content })]);

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(resultText(`/state/astral [layer: state, matched: semantic (distance 3)]\n${preview}`));
        });

        test('shows the keyword excerpt, never the content, for a hit that matched by keyword', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/long', '…the match…', { content: 'x'.repeat(500) })]);
            vectorSearch.mockReturnValue([vectorHit('/state/long', 9, { content: 'y'.repeat(500) })]);

            expect(await toolWith().handler(args)).toEqual(resultText('/state/long [layer: state, matched: keyword + semantic (distance 9)]\n…the match…'));
            expect(await toolWith().handler({ ...args, mode: 'keyword' })).toEqual(resultText('/state/long [layer: state, matched: keyword]\n…the match…'));
        });

        test('uses the namespace on the hit', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/unusual', 'excerpt', { namespace: 'users' })]);

            expect(await toolWith().handler({ ...args, mode: 'keyword' })).toEqual(resultText('/state/unusual [layer: users, matched: keyword]\nexcerpt'));
        });

        test('a hit on distance zero still shows its distance', async () => {
            vectorSearch.mockReturnValue([vectorHit('/state/exact', 0, { content: 'same' })]);

            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(resultText('/state/exact [layer: state, matched: semantic (distance 0)]\nsame'));
        });

        test('with no hits says so, and in the keyword fallback still adds the notice', async () => {
            expect(await toolWith().handler(args)).toEqual(resultText('No matching memories found'));
            expect(await toolWith().handler({ ...args, mode: 'keyword' })).toEqual(resultText('No matching memories found'));
            expect(await toolWith().handler({ ...args, mode: 'semantic' })).toEqual(resultText('No matching memories found'));
            expect(await toolWith({ withVectors: false }).handler(args)).toEqual(resultText(`No matching memories found\n\n${NOTICE}`));
        });
    });

    describe('access recording', () => {
        test('records the distinct state paths of the final hits once, and nothing wider than the limit', async () => {
            keywordSearch.mockReturnValue(['/state/one', '/states/near', '/events/state/nested', '/state/two', '/state/cut'].map(path => keywordHit(path, path)));
            vectorSearch.mockReturnValue([vectorHit('/state/one', 1), vectorHit('/state/two', 2), vectorHit('/state/vec-cut', 3)]);
            const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {});

            await toolWith({ recordAccess }).handler({ ...args, limit: 4 });

            expect(recordAccess).toHaveBeenCalledTimes(1);
            expect(recordAccess).toHaveBeenCalledWith(['/state/one', '/state/two']);
        });

        test('does not record when the final hits include no state path, or when there are no hits', async () => {
            keywordSearch.mockReturnValue([keywordHit('/states/not-state', 'x'), keywordHit('/events/state/nested', 'y')]);
            const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {});
            const tool = toolWith({ recordAccess });

            await tool.handler(args);
            keywordSearch.mockReturnValue([]);
            await tool.handler(args);

            expect(recordAccess).not.toHaveBeenCalled();
        });

        test('logs a warning for a rejected write and still returns the hits', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/one', 'one'), keywordHit('/state/two', 'two')]);
            const error = new Error('access write failed');
            const recordAccess = mock(async (_paths: storage.MemoryPath[]) => {
                throw error;
            });

            const result = await toolWith({ recordAccess }).handler({ ...args, mode: 'keyword' });
            await Promise.resolve();

            expect(result).toEqual(resultText('/state/one [layer: state, matched: keyword]\none\n\n/state/two [layer: state, matched: keyword]\ntwo'));
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error, paths: ['/state/one', '/state/two'], msg: 'Failed to record memory access from search_content' });
        });

        test('a callback that throws synchronously still returns the hits and logs the warning', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/one', 'one')]);
            const error = new Error('access callback threw');
            const recordAccess = mock((_paths: storage.MemoryPath[]): Promise<void> => {
                throw error;
            });

            const result = await toolWith({ recordAccess }).handler({ ...args, mode: 'keyword' });
            await Promise.resolve();

            expect(result).toEqual(resultText('/state/one [layer: state, matched: keyword]\none'));
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error, paths: ['/state/one'], msg: 'Failed to record memory access from search_content' });
        });

        test('settles the result while the access write is still pending, and logs nothing when it later succeeds', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/one', 'one')]);
            let release = (): void => { /* Replaced by the pending promise. */ };
            const recordAccess = mock((_paths: storage.MemoryPath[]) => new Promise<void>((resolve) => {
                release = resolve;
            }));
            let settled: CallToolResult | undefined;
            void toolWith({ recordAccess }).handler({ ...args, mode: 'keyword' }).then((result) => {
                settled = result;
                return result;
            });

            await flush();

            expect(recordAccess).toHaveBeenCalledTimes(1);
            expect(settled).toEqual(resultText('/state/one [layer: state, matched: keyword]\none'));
            release();
            await Promise.resolve();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('returns state hits when access recording is not configured', async () => {
            keywordSearch.mockReturnValue([keywordHit('/state/one', 'one')]);

            expect(await toolWith().handler({ ...args, mode: 'keyword' })).toEqual(resultText('/state/one [layer: state, matched: keyword]\none'));
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('errors', () => {
        test.each([
            [withReaderText(new Error('own words'), 'keyword read failed'), 'keyword read failed'],
            [Symbol('keyword read failed'), 'Symbol(keyword read failed)'],
        ])('reports a failed keyword read', async (error, message) => {
            keywordSearch.mockImplementation(() => {
                throw error;
            });

            expect(await toolWith().handler(args)).toEqual(errorText(`Error searching memory content: ${message}`));
            expect(vectorSearch).not.toHaveBeenCalled();
        });

        test('reports a failed vector read', async () => {
            vectorSearch.mockImplementation(() => {
                throw new Error('vector query failed');
            });

            expect(await toolWith().handler(args)).toEqual(errorText('Error searching memory content: vector query failed'));
        });
    });
});

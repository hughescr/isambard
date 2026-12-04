import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { callSdkTool, listSdkTools } from '../helpers/sdk-mcp-client';
import { mockAppDatabase, TEST_APP_DB_PATH } from '../helpers/sqlite-test-db';
import * as memoryMcp from '@/agent/memory-mcp-server';
import { createChannelId } from '@/agent/types';
import * as appModule from '@/app';
import * as configLoader from '@/config/loader';
import { sessionConfigSchema, type Config } from '@/config/schemas';
import { createApp, type App } from '@/index';
import * as discordBot from '@/integrations/discord/bot';
import * as discordClient from '@/integrations/discord/client';
import * as discordCommands from '@/integrations/discord/register-commands';
import { createGuildId } from '@/integrations/discord/types';
import * as storage from '@/storage';

const vectorConfig = { enabled: true, modelSlug: '4b', modelQuant: 'Q4_K_M' } as const;
const path = storage.createMemoryPath('/state/vector-test');
const firstContent = 'A memory that can be found by semantic search.';
const updatedContent = 'The same memory with revised text.';
const contentType = storage.createContentType('text/plain');
const encode = (texts: readonly string[]): Promise<storage.EmbedResult> => Promise.resolve({
    data:        new Uint8Array(texts.length * storage.PACKED_EMBEDDING_BYTES).fill(7),
    shape:       [texts.length, storage.PACKED_EMBEDDING_BYTES],
    dtype:       'uint8',
    vectorBytes: 128,
    vectorBits:  1024,
});

const revisionPorts = { listRevisions: expect.any(Function), getRevision: expect.any(Function) };

const appConfig: Config = {
    app:     { nodeEnv: 'test', logLevel: 'info', port: 3000 },
    agent:   { oauthToken: 'test-oauth-token', mainModel: 'sonnet', fallbackModel: 'sonnet', quota: { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] } },
    session: sessionConfigSchema.parse({}),
    storage: { dbPath: TEST_APP_DB_PATH },
    discord: {
        botToken:      'test-bot-token',
        applicationId: '123456789012345678',
        homeGuildId:   createGuildId('111222333444555666'),
    },
    adminDiscordUserId:    '123456789',
    adminDiscordChannelId: createChannelId('987654321098765432'),
    vectorIndex:           vectorConfig,
};

describe('Vector feature wiring', () => {
    let app: App | undefined;
    let originalToken: string | undefined;
    let originalDbPath: string | undefined;
    let originalVectorFlag: string | undefined;
    const realLoadConfig = configLoader.loadConfig;

    beforeEach(() => {
        jest.useFakeTimers();
        app = undefined;
        originalToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
        originalDbPath = process.env.ISAMBARD_DB_PATH;
        originalVectorFlag = process.env.VECTOR_INDEX_ENABLED;
        process.env.ISAMBARD_DB_PATH = TEST_APP_DB_PATH;
        delete process.env.VECTOR_INDEX_ENABLED;
        mockAppDatabase();
        spyOn(discordClient, 'createDiscordClient').mockReturnValue({
            destroy: mock(async () => undefined),
        } as unknown as ReturnType<typeof discordClient.createDiscordClient>);
        spyOn(discordCommands, 'registerAllCommands').mockResolvedValue(undefined);
        spyOn(discordBot, 'createDiscordBot').mockReturnValue({
            start:           mock(async () => undefined),
            stop:            mock(async () => undefined),
            triggerCatchUp:  mock(async () => undefined),
            ready:           new Promise(() => { /* Never opens real SDK sessions. */ }),
            attachSessions:  mock(async () => undefined),
            stopIngress:     mock(() => undefined),
            recoveryAdapter: { recover: mock(async () => undefined) },
        });
    });

    afterEach(async () => {
        await Promise.allSettled([app?.stop()]);
        jest.restoreAllMocks();
        jest.useRealTimers();
        for(const [key, value] of [
            ['CLAUDE_CODE_OAUTH_TOKEN', originalToken],
            ['ISAMBARD_DB_PATH', originalDbPath],
            ['VECTOR_INDEX_ENABLED', originalVectorFlag],
        ] as const) {
            if(value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('loadConfig enables vector search by default on the explicitly configured database', () => {
        const environment = {
            NODE_ENV:                 'test',
            LOG_LEVEL:                'info',
            PORT:                     '3000',
            CLAUDE_CODE_OAUTH_TOKEN:  'tok',
            ISAMBARD_MAIN_MODEL:      'sonnet',
            ISAMBARD_FALLBACK_MODEL:  'sonnet',
            DISCORD_BOT_TOKEN:        appConfig.discord.botToken,
            DISCORD_APPLICATION_ID:   appConfig.discord.applicationId,
            DISCORD_HOME_GUILD_ID:    appConfig.discord.homeGuildId,
            ADMIN_DISCORD_USER_ID:    appConfig.adminDiscordUserId,
            ADMIN_DISCORD_CHANNEL_ID: appConfig.adminDiscordChannelId,
            ISAMBARD_DB_PATH:         TEST_APP_DB_PATH,
        };
        const config = realLoadConfig(environment);
        expect(config.vectorIndex).toEqual({ enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' });
        expect(config.storage.dbPath).toBe(TEST_APP_DB_PATH);
    });

    it('loads the configured model, wakes after writes and searches real vectors through the app MCP server', async () => {
        spyOn(configLoader, 'loadConfig').mockReturnValue(appConfig);
        const embedder = { slug: '4b', quant: 'Q4_K_M', encode: mock(encode), close: mock(async () => undefined) };
        const load = spyOn(storage, 'loadEmbedder').mockResolvedValue(embedder as unknown as storage.Embedder);
        const makeStorage = spyOn(appModule, 'createStorageLayer');
        const makeMemoryMcp = spyOn(memoryMcp, 'createMemoryMCPServer');
        app = await createApp();
        expect(load.mock.calls).toEqual([[{ slug: '4b', quant: 'Q4_K_M' }]]);
        const layer = await (makeStorage.mock.results[0].value as ReturnType<typeof appModule.createStorageLayer>);
        const vectors = layer.vectors!;
        const wake = spyOn(vectors.worker, 'wake');
        expect(makeMemoryMcp.mock.calls[0]).toEqual([layer.memoryBackend, { keywordSearch: expect.any(Function), revisions: revisionPorts, vectors, embedder, recordAccess: expect.any(Function) }]);
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;

        await layer.memoryBackend.create({ path, content: firstContent, contentType });
        expect(wake).toHaveBeenCalledTimes(1);
        await vectors.worker.runPass();
        const query = { query: 'A matching memory.', layer: 'state', limit: 3 };
        await expect(callSdkTool(server, 'search_content', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [layer: state, matched: keyword + semantic (distance 0)]\n${firstContent}` }],
        });
        await expect(callSdkTool(server, 'search_content', { ...query, mode: 'semantic' })).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [layer: state, matched: semantic (distance 0)]\n${firstContent}` }],
        });

        await layer.memoryBackend.update(path, { content: updatedContent });
        expect(wake).toHaveBeenCalledTimes(2);
        await vectors.worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[[`${path}\n${firstContent}`]], [[query.query]], [[query.query]], [[`${path}\n${updatedContent}`]]]);
        await expect(callSdkTool(server, 'search_content', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [layer: state, matched: keyword + semantic (distance 0)]\n${updatedContent}` }],
        });

        await layer.memoryBackend.delete(path);
        expect(layer.db.query('SELECT memory_id FROM memory_vec').values()).toEqual([]);
        expect(layer.db.query('SELECT memory_id FROM memory_embeddings').values()).toEqual([]);
        await expect(callSdkTool(server, 'search_content', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: 'No matching memories found' }],
        });
        await app.stop();
        expect(embedder.close).toHaveBeenCalledTimes(1);
        expect(() => layer.db.query('SELECT 1').get()).toThrow('closed');
    });

    it('fuses the real keyword index with real vector hits across layers, and records the state hit once', async () => {
        spyOn(configLoader, 'loadConfig').mockReturnValue(appConfig);
        const embedder = { slug: '4b', quant: 'Q4_K_M', encode: mock(encode), close: mock(async () => undefined) };
        spyOn(storage, 'loadEmbedder').mockResolvedValue(embedder as unknown as storage.Embedder);
        const makeStorage = spyOn(appModule, 'createStorageLayer');
        const makeMemoryMcp = spyOn(memoryMcp, 'createMemoryMCPServer');
        app = await createApp();
        const layer = await (makeStorage.mock.results[0].value as ReturnType<typeof appModule.createStorageLayer>);
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;
        const stateNotes = storage.createMemoryPath('/state/notes');
        const aliceNote = storage.createMemoryPath('/users/alice/note');
        const values = storage.createMemoryPath('/identity/values');
        await layer.memoryBackend.create({ path: stateNotes, content: 'The project uses SQLite for storage', contentType });
        await layer.memoryBackend.create({ path: values, content: 'Curiosity above comfort', contentType });
        await layer.memoryBackend.create({ path: aliceNote, content: 'Alice likes sqlite too', contentType });
        await layer.vectors!.worker.runPass();

        const result = await callSdkTool(server, 'search_content', { query: 'sqlite', limit: 3 });
        await Promise.resolve();

        const text = (result.content[0] as { text: string }).text;
        const byName = (a: string, b: string): number => a.localeCompare(b);
        expect(text.split('\n\n').map(block => block.split(' [')[0]).toSorted(byName)).toEqual([values, stateNotes, aliceNote].toSorted(byName));
        expect(text).toContain(`${stateNotes} [layer: state, matched: keyword + semantic (distance 0)]\nThe project uses SQLite for storage`);
        expect(text).toContain(`${aliceNote} [layer: users, matched: keyword + semantic (distance 0)]\nAlice likes sqlite too`);
        expect(text).toContain(`${values} [layer: identity, matched: semantic (distance 0)]\nCuriosity above comfort`);
        expect(layer.db.query('SELECT path, access_count FROM memories WHERE path LIKE ? ORDER BY path').values('/state/%')).toEqual([[stateNotes, 1]]);
    });

    it('feature off: does not load an embedder, and search_content still finds memories by words through the real keyword index', async () => {
        spyOn(configLoader, 'loadConfig').mockReturnValue({ ...appConfig, vectorIndex: { ...vectorConfig, enabled: false } });
        const load = spyOn(storage, 'loadEmbedder');
        const makeStorage = spyOn(appModule, 'createStorageLayer');
        const makeMemoryMcp = spyOn(memoryMcp, 'createMemoryMCPServer');
        app = await createApp();
        expect(load).not.toHaveBeenCalled();
        expect(makeMemoryMcp.mock.calls[0]?.[1]).toEqual({ keywordSearch: expect.any(Function), revisions: revisionPorts, vectors: undefined, embedder: undefined, recordAccess: expect.any(Function) });
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;
        const tools = await listSdkTools(server);
        expect(tools.map(tool => tool.name)).toContain('search_content');
        expect(tools.map(tool => tool.name)).not.toContain('semantic_search');
        expect(tools.map(tool => tool.name)).toContain('search');
        const layer = await (makeStorage.mock.results[0].value as ReturnType<typeof appModule.createStorageLayer>);
        await layer.memoryBackend.create({ path, content: firstContent, contentType });

        await expect(callSdkTool(server, 'search_content', { query: 'semantic', mode: 'keyword' })).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [layer: state, matched: keyword]\n${firstContent}` }],
        });
        await expect(callSdkTool(server, 'search_content', { query: 'semantic' })).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [layer: state, matched: keyword]\n${firstContent}\n\nSemantic ranking was unavailable; these results are keyword matches only.` }],
        });
        await expect(callSdkTool(server, 'search_content', { query: 'semantic', mode: 'semantic' })).resolves.toMatchObject({
            isError: true,
            content: [{ type: 'text', text: 'Semantic search is unavailable: the vector index is not enabled' }],
        });
    });

    it('revision tools: the injected ports read the real history and the restore goes through the real backend', async () => {
        spyOn(configLoader, 'loadConfig').mockReturnValue({ ...appConfig, vectorIndex: { ...vectorConfig, enabled: false } });
        const makeStorage = spyOn(appModule, 'createStorageLayer');
        const makeMemoryMcp = spyOn(memoryMcp, 'createMemoryMCPServer');
        app = await createApp();
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;
        const layer = await (makeStorage.mock.results[0].value as ReturnType<typeof appModule.createStorageLayer>);
        await layer.memoryBackend.create({ path, content: firstContent, contentType });
        await layer.memoryBackend.update(path, { content: updatedContent });
        const textOf = (result: Awaited<ReturnType<typeof callSdkTool>>): string => (result.content[0] as { text: string }).text;

        expect(textOf(await callSdkTool(server, 'listRevisions', {}))).toMatch(new RegExp(`^revision 1  ${path}  \\[replaced at \\d{4}-[^;]+; memory exists now\\]\\n${firstContent}$`));
        expect(textOf(await callSdkTool(server, 'listRevisions', { query: 'semantic', path }))).toContain(`revision 1  ${path}`);
        expect(textOf(await callSdkTool(server, 'viewRevision', { revision: 1 }))).toEndWith(`\n\n${firstContent}`);

        expect(textOf(await callSdkTool(server, 'restoreRevision', { revision: 1 }))).toStartWith(`Restored revision 1 to ${path}.`);
        const restored = await layer.memoryBackend.get(path);
        expect(restored?.content).toBe(firstContent);
        expect(textOf(await callSdkTool(server, 'listRevisions', { query: 'revised' }))).toContain(`revision 2  ${path}`);

        expect(await callSdkTool(server, 'viewRevision', { revision: 99 })).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Revision 99 not found' }] });
        expect(await callSdkTool(server, 'restoreRevision', { revision: 99 })).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Revision 99 not found' }] });
    });
});

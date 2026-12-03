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
        const resources = {
            NodeEnv:               { value: 'test' },
            LogLevel:              { value: 'info' },
            Port:                  { value: '3000' },
            ClaudeCodeOAuthToken:  { value: 'tok' },
            IsambardMainModel:     { value: 'sonnet' },
            IsambardFallbackModel: { value: 'sonnet' },
            DiscordBotToken:       { value: appConfig.discord.botToken },
            DiscordApplicationId:  { value: appConfig.discord.applicationId },
            DiscordHomeGuildId:    { value: appConfig.discord.homeGuildId },
            AdminDiscordUserId:    { value: appConfig.adminDiscordUserId },
            AdminDiscordChannelId: { value: appConfig.adminDiscordChannelId },
            EmailUser:             { value: undefined },
            EmailPassword:         { value: undefined },
            WildDuckApiUrl:        { value: undefined },
            BskyHandle:            { value: undefined },
            BskyAppPassword:       { value: undefined },
            TypesafeApiKey:        { value: undefined },
            ZoteroApiKey:          { value: undefined },
        };
        const config = realLoadConfig(resources);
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
        expect(makeMemoryMcp.mock.calls[0]).toEqual([layer.memoryBackend, { vectors, embedder, recordAccess: expect.any(Function) }]);
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;

        await layer.memoryBackend.create({ path, content: firstContent, contentType });
        expect(wake).toHaveBeenCalledTimes(1);
        await vectors.worker.runPass();
        const query = { query: 'A matching memory.', layer: 'state', limit: 3 };
        await expect(callSdkTool(server, 'semantic_search', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [distance: 0, layer: state]\n${firstContent}` }],
        });

        await layer.memoryBackend.update(path, { content: updatedContent });
        expect(wake).toHaveBeenCalledTimes(2);
        await vectors.worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[[`${path}\n${firstContent}`]], [[query.query]], [[`${path}\n${updatedContent}`]]]);
        await expect(callSdkTool(server, 'semantic_search', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: `${path} [distance: 0, layer: state]\n${updatedContent}` }],
        });

        await layer.memoryBackend.delete(path);
        expect(layer.db.query('SELECT memory_id FROM memory_vec').values()).toEqual([]);
        expect(layer.db.query('SELECT memory_id FROM memory_embeddings').values()).toEqual([]);
        await expect(callSdkTool(server, 'semantic_search', query)).resolves.toMatchObject({
            content: [{ type: 'text', text: 'No semantically similar memories found' }],
        });
        await app.stop();
        expect(embedder.close).toHaveBeenCalledTimes(1);
        expect(() => layer.db.query('SELECT 1').get()).toThrow('closed');
    });

    it('feature off: does not load an embedder and reports semantic_search as unavailable', async () => {
        spyOn(configLoader, 'loadConfig').mockReturnValue({ ...appConfig, vectorIndex: { ...vectorConfig, enabled: false } });
        const load = spyOn(storage, 'loadEmbedder');
        const makeMemoryMcp = spyOn(memoryMcp, 'createMemoryMCPServer');
        app = await createApp();
        expect(load).not.toHaveBeenCalled();
        expect(makeMemoryMcp.mock.calls[0]?.[1]).toEqual({ vectors: undefined, embedder: undefined, recordAccess: expect.any(Function) });
        const server = makeMemoryMcp.mock.results[0].value as ReturnType<typeof memoryMcp.createMemoryMCPServer>;
        const tools = await listSdkTools(server);
        expect(tools.map(tool => tool.name)).not.toContain('semantic_search');
        expect(tools.map(tool => tool.name)).toContain('search');
        await expect(callSdkTool(server, 'semantic_search', { query: 'not indexed', limit: 3 })).resolves.toMatchObject({
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining('semantic_search') }],
        });
    });
});

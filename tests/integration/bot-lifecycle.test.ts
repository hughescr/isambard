import type { Database } from 'bun:sqlite';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import type { Client } from 'discord.js';
import { createTestDatabase, mockAppDatabase, TEST_APP_DB_PATH } from '../helpers/sqlite-test-db';
import '../setup'; // the shared test mocks are applied via side effects
import type { CompactionTelemetry, Conductor, ContextPolicy, LedgerStore } from '@/agent';
import * as agentIndexModule from '@/agent';
import * as contextBuilder from '@/agent/context-builder';
import type { ContextBuilder } from '@/agent/context-builder';
import * as memoryMcpServer from '@/agent/memory-mcp-server';
import type { createMemoryMCPServer } from '@/agent/memory-mcp-server';
import * as appModule from '@/app';
import * as mcpServersModule from '@/app/mcp-servers';
import * as runtimeModule from '@/app/runtime';
import * as sessionsModule from '@/app/sessions';
import * as configLoader from '@/config/loader';
import { sessionConfigSchema, type DiscordConfig, type AgentConfig, type Config, type SessionConfig } from '@/config/schemas';
import { DatabaseOpenRefusedError } from '@/errors';
import { createApp as createUntrackedApp, type App } from '@/index';
import * as discordBot from '@/integrations/discord/bot';
import type { DiscordBot } from '@/integrations/discord/bot';
import * as channelRegistryBackendModule from '@/integrations/discord/channel-registry/backend';
import * as channelRegistryManagerModule from '@/integrations/discord/channel-registry/manager';
import * as discordClientModule from '@/integrations/discord/client';
import * as registerCommandsModule from '@/integrations/discord/register-commands';
import { createGuildId } from '@/integrations/discord/types';
import * as servicesModule from '@/services';
import * as storageModule from '@/storage';

/**
 * Integration tests for bot lifecycle and component wiring with Agent SDK.
 *
 * These tests verify that:
 * 1. All components are correctly wired together via createApp()
 * 2. Configuration flows through the system properly
 * 3. Start/stop lifecycle works correctly
 * 4. Optional components (memory system) are handled gracefully
 * 5. Error conditions are handled appropriately
 */
/**
 * The #41 session-host members of a mocked DiscordBot. `ready` never resolves, so app.start()'s
 * `startSessions` never opens a conductor (no real SDK/CLI during tests).
 */
function pendingSessionHost() {
    const ready = new Promise<void>(() => {
        // Deliberately never resolves: the bot never signals readiness in these tests.
    });
    return {
        ready,
        attachSessions:  mock(async () => undefined),
        stopIngress:     mock(() => undefined),
        recoveryAdapter: { recover: mock(async () => undefined) },
    };
}

/** Every {@link App} a test in this file builds, so `afterEach` can stop it (#181). */
const builtApps: App[] = [];

/**
 * `createApp()`, recording the app so `afterEach` closes its database and cancels pending work.
 * @returns The created app
 */
async function createApp(): Promise<App> {
    const app = await createUntrackedApp();
    builtApps.push(app);
    return app;
}

/**
 * Every real discord.js client createDiscordInfrastructure() builds during a test. The bot is a
 * mock here, so nothing in app.stop() reaches `Client.destroy()`, and each client's REST sweeper
 * intervals (4 h and 1 h) would otherwise stay pending after the test.
 */
const builtClients: Client[] = [];
const realCreateDiscordClient = discordClientModule.createDiscordClient;
const realCreateStorageLayer = appModule.createStorageLayer;
const realCreateExecutor = servicesModule.createApprovedOutboundActionExecutor;

/** Stops (and forgets) every app built by the test that just finished, then destroys their discord clients. */
async function stopBuiltApps(): Promise<void> {
    await Promise.all(builtApps.splice(0).map(async (app) => {
        try {
            await app.stop();
        } catch{
            // Teardown only: a test that cares how stop() settles asserts it itself, and
            // stop() runs every shutdown step even when an earlier one fails.
        }
    }));
    await Promise.all(builtClients.splice(0).map(async (client) => {
        try {
            await client.destroy();
        } catch{
            // Teardown only: a client app.stop() already destroyed may refuse a second destroy.
        }
    }));
}

describe('Bot Lifecycle Integration', () => {
    const spies: ReturnType<typeof spyOn>[] = [];
    let mockDiscordConfig: DiscordConfig;
    let mockAgentConfig: AgentConfig;
    let mockSessionConfig: SessionConfig;
    let openAppDatabase: ReturnType<typeof mockAppDatabase>;
    let mockDiscordBot: DiscordBot;
    let originalEnv: string | undefined;

    beforeEach(() => {
        jest.useFakeTimers();
        // Save original OAuth token env var
        originalEnv = process.env.CLAUDE_CODE_OAUTH_TOKEN;
        process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-oauth-token-1234567890';

        // Mock Discord configuration
        mockDiscordConfig = {
            botToken:      'MTIzNDU2Nzg5MDEyMzQ1Njc4.GHIJKL.abcdefghijklmnopqrstuvwxyz0123456789AB',
            applicationId: '123456789012345678',
            homeGuildId:   createGuildId('111222333444555666'),
        };

        // Mock Agent configuration
        mockAgentConfig = {
            oauthToken:    'test-oauth-token-1234567890',
            mainModel:     'sonnet',
            fallbackModel: 'sonnet',
            // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
            quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
        };

        // Mock Session configuration. P13b: the `mode` flag is gone — the conductor is the only
        // path, built unconditionally in createApp() for every test in this file.
        mockSessionConfig = { ...sessionConfigSchema.parse({}) };

        openAppDatabase = mockAppDatabase();
        spies.push(openAppDatabase);

        // Mock Discord Bot
        mockDiscordBot = {
            start:          mock(async () => undefined),
            stop:           mock(async () => undefined),
            triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
        };

        // Mock ChannelRegistryBackend and ChannelRegistryManager
        const mockChannelRegistryBackend = {
            warmCache:     mock(async () => undefined),
            getChannel:    mock(async () => null),
            upsertChannel: mock(async () => undefined),
            listChannels:  mock(async () => []),
            deleteChannel: mock(async () => undefined),
        };
        const mockChannelRegistryManager = {
            shouldProcess:      mock(() => true),
            getChannel:         mock(() => null),
            warmCache:          mock(async () => undefined),
            getUnmutedChannels: mock(async () => []),
            getAllChannels:     mock(() => []),
        };

        spies.push(
            // Record the real discord.js clients so afterEach can destroy their sweeper intervals
            spyOn(discordClientModule, 'createDiscordClient').mockImplementation((config) => {
                const client = realCreateDiscordClient(config);
                builtClients.push(client);
                return client;
            }),
            // Mock slash command registration (avoids real HTTP requests to Discord API on app.start())
            spyOn(registerCommandsModule, 'registerAllCommands').mockResolvedValue(undefined),
            // @ts-expect-error - Mocking class constructor
            spyOn(channelRegistryBackendModule, 'ChannelRegistryBackend').mockReturnValue(mockChannelRegistryBackend as unknown as InstanceType<typeof channelRegistryBackendModule.ChannelRegistryBackend>),
            // @ts-expect-error - Mocking class constructor
            spyOn(channelRegistryManagerModule, 'ChannelRegistryManager').mockReturnValue(mockChannelRegistryManager as unknown as InstanceType<typeof channelRegistryManagerModule.ChannelRegistryManager>)
        );
    });

    afterEach(async () => {
        // Stop the apps first: their shutdown steps call into the spies restored below.
        await stopBuiltApps();

        // Restore all spies
        for(const spy of spies) {
            spy.mockRestore();
        }
        spies.length = 0;
        jest.useRealTimers();

        // Restore environment
        if(originalEnv === undefined) {
            delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
        } else {
            process.env.CLAUDE_CODE_OAUTH_TOKEN = originalEnv;
        }
    });

    describe('Component Wiring', () => {
        it('should create App with start and stop methods', async () => {
            // Mock all dependencies
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            const app: App = await createApp();

            expect(app).toBeDefined();
            expect(typeof app.start).toBe('function');
            expect(typeof app.stop).toBe('function');
        });

        it('should load the config once', async () => {
            const loadConfigSpy = spyOn(configLoader, 'loadConfig').mockReturnValue({
                discord: mockDiscordConfig,
                agent:   mockAgentConfig,
                session: mockSessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
            } as unknown as Config);
            spies.push(
                loadConfigSpy,
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            await createApp();

            expect(loadConfigSpy).toHaveBeenCalledTimes(1);
            expect(loadConfigSpy.mock.calls[0]).toEqual([]);
        });

        it('should set OAuth token environment variable', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            await createApp();

            expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('test-oauth-token-1234567890');
        });

        it('should call createMcpSharedDeps exactly once during app creation', async () => {
            const createMcpSharedDepsSpy = spyOn(mcpServersModule, 'createMcpSharedDeps');
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot),
                createMcpSharedDepsSpy
            );

            await createApp();

            expect(createMcpSharedDepsSpy).toHaveBeenCalledTimes(1);
        });

        it('builds the conversation conductor with SQLite storage configured', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config)
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor');
            spies.push(createConversationConductorSpy, spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot));

            await createApp();

            expect(createConversationConductorSpy).toHaveBeenCalled();
        });

        it('should create Discord bot with config (no more agent field on DiscordBotOptions)', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config)
            );
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(createDiscordBotSpy);

            await createApp();

            expect(createDiscordBotSpy).toHaveBeenCalled();
            const botOptions = createDiscordBotSpy.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
            expect(botOptions).not.toHaveProperty('agent');
            expect(createDiscordBotSpy).toHaveBeenCalledWith(expect.objectContaining({
                config:           mockDiscordConfig,
                identityContext:  expect.any(String),
                questionRegistry: expect.objectContaining({
                    register:            expect.any(Function),
                    resolveWithAnswer:   expect.any(Function),
                    findPendingQuestion: expect.any(Function),
                    getQuestion:         expect.any(Function),
                    cancel:              expect.any(Function),
                    stop:                expect.any(Function),
                }),
                channelRegistry: expect.any(Object),
            }));
        });
    });

    describe('Memory System Integration', () => {
        it('creates the memory system on the configured database', async () => {
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config)
            );
            const createContextBuilderSpy = spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder);
            const createMemoryMCPServerSpy = spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>);
            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            }));
            spies.push(
                createContextBuilderSpy,
                createMemoryMCPServerSpy,
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot),
                PersonAllowlistSpy
            );

            await createApp();

            expect(openAppDatabase.mock.calls).toEqual([[TEST_APP_DB_PATH]]);
            expect(createContextBuilderSpy).toHaveBeenCalled();
            expect(createMemoryMCPServerSpy).toHaveBeenCalled();
        });

        it('refuses to create the app when the database cannot open', async () => {
            const refusal = new DatabaseOpenRefusedError(TEST_APP_DB_PATH, 'quick-check-failed', 'unreadable');
            openAppDatabase.mockImplementationOnce(() => {
                throw refusal;
            });
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            await expect(createApp()).rejects.toBe(refusal);
            expect(openAppDatabase.mock.calls).toEqual([[TEST_APP_DB_PATH]]);
        });
    });

    describe('Conductor mode component wiring (P9, P13b: the only path)', () => {
        it('builds (but never opens) the conversation conductor and hands it to createDiscordBot, unopened', async () => {
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};
            const fakeOpen = mock(async () => ({ sessionId: 'sess-1', resumed: false }));
            const fakeConductor = { open: fakeOpen, submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder),
                spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>),
                // @ts-expect-error - Mocking constructor
                spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({ load: mock(async () => {}) }))
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(createConversationConductorSpy, createDiscordBotSpy);

            await createApp();

            expect(createConversationConductorSpy).toHaveBeenCalledTimes(1);
            expect(fakeOpen).not.toHaveBeenCalled();
            const botOptions = createDiscordBotSpy.mock.calls[0]?.[0] as unknown as { conversationConductor?: unknown };
            expect(botOptions.conversationConductor).toBe(fakeConductor);
        });
    });

    describe('Perch conductor component wiring (P12, P13b: the only path)', () => {
        const mockPerchConfig = {
            enabled: true, timezone: 'UTC', intervalMinutes: 60, slotWindowMinutes: 45, wrapUpLeadMinutes: 5, interruptGraceMinutes: 2,
        };

        function fakeConductor(sessionId: string): Conductor {
            return { open: mock(async () => ({ sessionId, resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
        }

        it('perch enabled: builds both conductors (after identity loading) and hands both to createDiscordBot, both unopened', async () => {
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};
            const conversationOpen = mock(async () => ({ sessionId: 'conv-sess', resumed: false }));
            const perchOpen = mock(async () => ({ sessionId: 'perch-sess', resumed: false }));
            const fakeConversationConductor = { open: conversationOpen, submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
            const fakePerchConductor = { open: perchOpen, submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                    perch:   mockPerchConfig,
                } as unknown as Config),
                spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder),
                spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>),
                // @ts-expect-error - Mocking constructor
                spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({ load: mock(async () => {}) }))
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConversationConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(sessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakePerchConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createDiscordBotSpy);

            await createApp();

            expect(createConversationConductorSpy).toHaveBeenCalledTimes(1);
            expect(createPerchConductorSpy).toHaveBeenCalledTimes(1);
            expect(conversationOpen).not.toHaveBeenCalled();
            expect(perchOpen).not.toHaveBeenCalled();

            const botOptions = createDiscordBotSpy.mock.calls[0]?.[0] as unknown as { conversationConductor?: unknown, perchConductor?: unknown };
            expect(botOptions.conversationConductor).toBe(fakeConversationConductor);
            expect(botOptions.perchConductor).toBe(fakePerchConductor);

            // The perch conductor is built strictly after the conversation conductor.
            const conversationOrder = createConversationConductorSpy.mock.invocationCallOrder[0];
            const perchOrder = createPerchConductorSpy.mock.invocationCallOrder[0];
            expect(conversationOrder).toBeLessThan(perchOrder);
        });

        it('two distinct role-keyed journals and two distinct resume-store roles are passed to the two conductor factories', async () => {
            const db = createTestDatabase();
            openAppDatabase.mockImplementationOnce((path) => {
                expect(path).toBe(TEST_APP_DB_PATH);
                return db;
            });
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                    perch:   mockPerchConfig,
                } as unknown as Config),
                spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder),
                spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>),
                // @ts-expect-error - Mocking constructor
                spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({ load: mock(async () => {}) }))
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(sessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            const createSessionSupervisorSpy = spyOn(runtimeModule, 'createSessionSupervisor');
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createDiscordBotSpy, createSessionSupervisorSpy);

            await createApp();

            const conversationJournal = createConversationConductorSpy.mock.calls[0]?.[0].journal;
            const perchJournal = createPerchConductorSpy.mock.calls[0]?.[0].journal;
            const conversationResumeStore = createConversationConductorSpy.mock.calls[0]?.[0].resumeStore;
            const perchResumeStore = createPerchConductorSpy.mock.calls[0]?.[0].resumeStore;

            expect(conversationJournal).toBeDefined();
            expect(perchJournal).toBeDefined();
            expect(perchJournal).not.toBe(conversationJournal);
            expect(conversationResumeStore).toBeDefined();
            expect(perchResumeStore).toBeDefined();
            expect(perchResumeStore).not.toBe(conversationResumeStore);

            // Each role-bound resume store persists a separate row.
            const conversationSessionId = '11111111-1111-4111-8111-111111111111';
            const perchSessionId = '22222222-2222-4222-8222-222222222222';
            await conversationResumeStore.save('conversation', conversationSessionId);
            await perchResumeStore.save('perch', perchSessionId);

            expect(db.query('SELECT role, session_id FROM session_resume ORDER BY role').values()).toEqual([
                ['conversation', conversationSessionId],
                ['perch', perchSessionId],
            ]);

            // #41: the same two journals reach the session supervisor, paired with their conductors.
            const supervisorParams = createSessionSupervisorSpy.mock.calls[0][0];
            expect(supervisorParams.conversation?.journal).toBe(conversationJournal);
            expect(supervisorParams.perch?.journal).toBe(perchJournal);
        });

        it('passes a working isPerchPaused function into createDiscordBot (Q3 / B4)', async () => {
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: { ...mockSessionConfig, dailyCostCeilingUsd: 1 },
                    storage: { dbPath: TEST_APP_DB_PATH },
                    perch:   mockPerchConfig,
                } as unknown as Config),
                spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder),
                spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>),
                // @ts-expect-error - Mocking constructor
                spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({ load: mock(async () => {}) }))
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(sessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createDiscordBotSpy);

            await createApp();

            const botOptions = createDiscordBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            expect(typeof botOptions.isPerchPaused).toBe('function');
            expect(botOptions.isPerchPaused!()).toBe(false);
        });

        it('passes a working notify function into createDiscordBot, reaching the real conductor once attached (Q5 / B1)', async () => {
            const mockContextBuilder = {} as ContextBuilder;
            const mockMemoryMcp = {};
            const conductor = { open: mock(async () => ({ sessionId: 'conv-sess', resumed: false })), submit: mock(async () => ({})), appendWithoutTurn: mock(() => undefined), status: mock(() => ({ sessionId: undefined, lifecycle: 'open' })) } as unknown as Conductor & { submit: ReturnType<typeof mock>, appendWithoutTurn: ReturnType<typeof mock> };

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                    perch:   mockPerchConfig,
                } as unknown as Config),
                spyOn(contextBuilder, 'createContextBuilder').mockReturnValue(mockContextBuilder),
                spyOn(memoryMcpServer, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcp as unknown as ReturnType<typeof createMemoryMCPServer>),
                // @ts-expect-error - Mocking constructor
                spyOn(storageModule, 'PersonAllowlist').mockImplementation(() => ({ load: mock(async () => {}) }))
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(sessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createDiscordBotSpy = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createDiscordBotSpy);

            await createApp();

            const botOptions = createDiscordBotSpy.mock.calls[0]?.[0] as unknown as { notify?: (params: { source: string, text: string, wake: boolean, key: string }) => void };
            expect(typeof botOptions.notify).toBe('function');

            botOptions.notify!({ source: 'test', text: 'hello', wake: true, key: 'bot-lifecycle-key' });
            expect(conductor.submit).toHaveBeenCalledTimes(1);
            expect(conductor.submit.mock.calls[0]?.[1]).toEqual({ priority: 'normal' });
        });

        it('config.perch.enabled: false — opens no perch conductor', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                    perch:   { ...mockPerchConfig, enabled: false },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );
            const createConversationConductorSpy = spyOn(sessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(sessionsModule, 'createPerchConductor');
            spies.push(createConversationConductorSpy, createPerchConductorSpy);

            await createApp();

            expect(createPerchConductorSpy).not.toHaveBeenCalled();
        });
    });

    describe('Startup Sequence', () => {
        it('should call bot.start when app.start is called', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            const app = await createApp();
            await app.start();

            expect(mockDiscordBot.start).toHaveBeenCalled();
            expect(mockDiscordBot.start).toHaveBeenCalledTimes(1);
        });

        it('runs the expiry job\'s first pass before Discord can come online and drain the outbox', async () => {
            const order: string[] = [];
            const db = createTestDatabase();
            // An expired queued post: the first pass must delete it before any drain can send it.
            db.run(`INSERT INTO outbox(service, priority, dedupe_key, next_attempt_at, item, expires_at)
                    VALUES('discord', 1, 'expired-post', NULL, '{}', 0)`);
            openAppDatabase.mockImplementationOnce(() => db);
            const realSendEvent = servicesModule.ServiceHealthRegistryImpl.prototype.sendEvent;
            mockDiscordBot.start = mock(async () => {
                order.push(`bot.start (queued: ${db.query<{ count: number }, []>('SELECT count(*) AS count FROM outbox').get()!.count})`);
            });
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot),
                spyOn(servicesModule.ServiceHealthRegistryImpl.prototype, 'sendEvent').mockImplementation(function(this: servicesModule.ServiceHealthRegistryImpl, service, event) {
                    if(service === 'discord') {
                        order.push(`discord ${event.type}`);
                    }
                    realSendEvent.call(this, service, event);
                }),
                spyOn(appModule, 'createStorageLayer').mockImplementation(async (options) => {
                    const layer = await realCreateStorageLayer(options);
                    return {
                        ...layer,
                        expiryJob: {
                            ...layer.expiryJob,
                            start: () => {
                                layer.expiryJob.start();
                                order.push('expiry first pass done');
                            },
                        },
                    };
                })
            );

            const app = await createApp();
            expect(order).toEqual([]);
            await app.start();

            expect(order).toEqual([
                'expiry first pass done',
                'discord CONFIGURE',
                'bot.start (queued: 0)',
                'discord CONNECT_SUCCESS',
            ]);
        });

        it('should start reconnection loop instead of throwing when bot.start fails', async () => {
            const mockErrorBot: DiscordBot = {
                start: mock(async () => {
                    throw new Error('Login failed');
                }),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            };

            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockErrorBot)
            );

            const app = await createApp();

            // Discord startup failure is now non-fatal: app.start() resolves and starts
            // a reconnection loop in the background instead of throwing.
            await expect(app.start()).resolves.toBeUndefined();

            // Clean up
            await app.stop();
        });
    });

    describe('Shutdown Sequence', () => {
        it.each([
            { failedStart: false, workerEnabled: true, closeRejects: false },
            { failedStart: false, workerEnabled: true, closeRejects: true },
            { failedStart: false, workerEnabled: false, closeRejects: false },
            { failedStart: true, workerEnabled: true, closeRejects: true },
            { failedStart: true, workerEnabled: false, closeRejects: false },
        ])('orders producers, journal flush, storage and embedder cleanup (%j)', async ({ failedStart, workerEnabled, closeRejects }) => {
            const order: string[] = [];
            const startupError = new Error('bot construction failed');
            const closeError = new Error('embedder close failed');
            const db = createTestDatabase();
            const flushStarted = Promise.withResolvers<void>();
            const flushFinished = Promise.withResolvers<void>();
            // Leave one expired row to prove expiry starts with a pass, not just a timer.
            db.run(`INSERT INTO memories(path,content,content_hash,content_type,created_at,updated_at,expires_at)
                    VALUES('/state/old','old','old-hash','text/plain','old','old',0)`);
            openAppDatabase.mockImplementationOnce((path) => {
                expect(path).toBe(TEST_APP_DB_PATH);
                return db;
            });
            const dbClose = db.close.bind(db);
            const embedder = {
                slug:   '0.6b',
                quant:  'Q8_0',
                encode: mock(),
                close:  mock(() => {
                    order.push('embedder');
                    return closeRejects ? Promise.reject(closeError) : Promise.resolve();
                }),
            };
            if(!workerEnabled) {
                spies.push(spyOn(storageModule, 'loadVecExtension').mockReturnValue({ ok: false, error: new Error('extension unavailable') }));
            }
            const botFactory = spyOn(discordBot, 'createDiscordBot').mockImplementation(() => {
                if(failedStart) {
                    throw startupError;
                }
                return mockDiscordBot;
            });
            mockDiscordBot.stop = mock(async () => {
                order.push('Discord bot');
            });
            const startExpiry = mock();
            spies.push(
                botFactory,
                spyOn(db, 'close').mockImplementation(() => {
                    order.push('database');
                    dbClose();
                }),
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord:     mockDiscordConfig,
                    agent:       mockAgentConfig,
                    session:     mockSessionConfig,
                    storage:     { dbPath: TEST_APP_DB_PATH },
                    vectorIndex: { enabled: true, modelSlug: '0.6b', modelQuant: 'Q8_0' },
                } as Config),
                spyOn(storageModule, 'loadEmbedder').mockResolvedValue(embedder as unknown as storageModule.Embedder),
                spyOn(servicesModule, 'createApprovedOutboundActionExecutor').mockImplementation((...args) => {
                    const executor = realCreateExecutor(...args);
                    return {
                        ...executor,
                        stop: () => {
                            order.push('approval executor');
                            return executor.stop();
                        },
                    };
                }),
                spyOn(appModule, 'createStorageLayer').mockImplementation(async (options) => {
                    const layer = await realCreateStorageLayer(options);
                    return {
                        ...layer,
                        expiryJob: {
                            ...layer.expiryJob,
                            start: () => {
                                startExpiry();
                                layer.expiryJob.start();
                            },
                        },
                        flushJournals: async () => {
                            order.push('flush journals');
                            flushStarted.resolve();
                            await flushFinished.promise;
                            await layer.flushJournals();
                        },
                        close: () => {
                            order.push('close storage');
                            return layer.close();
                        },
                    };
                })
            );

            let stopping: Promise<unknown>;
            if(failedStart) {
                stopping = createApp();
            } else {
                const app = await createApp();
                expect(startExpiry).not.toHaveBeenCalled();
                expect(db.query('SELECT path FROM memories').values()).toEqual([['/state/old']]);
                await app.start();
                expect(startExpiry).toHaveBeenCalledTimes(1);
                expect(db.query('SELECT path FROM memories').values()).toEqual([]);
                const stop = app.stop();
                expect(app.stop()).toBe(stop);
                stopping = stop;
            }
            const outcome = stopping.then(value => ({ value })).catch((error: unknown) => ({ error }));
            const producers = failedStart ? ['approval executor'] : ['approval executor', 'Discord bot'];
            try {
                await Promise.race([flushStarted.promise, outcome]);
                expect(order).toEqual([...producers, 'flush journals']);
            } finally {
                flushFinished.resolve();
            }
            if(failedStart) {
                await expect(outcome).resolves.toEqual({ error: startupError });
            } else if(closeRejects) {
                await expect(outcome).resolves.toEqual({ error: closeError });
            } else {
                await expect(outcome).resolves.toEqual({ value: undefined });
            }
            const closeOrder = workerEnabled ? ['embedder', 'database'] : ['database', 'embedder'];
            expect(order).toEqual([...producers, 'flush journals', 'close storage', ...closeOrder]);
            expect(embedder.close).toHaveBeenCalledTimes(1);
            expect(() => db.query('SELECT 1').get()).toThrow('closed');
        });

        it('cleans a failed second construction and can rebuild again without reclosing old owners', async () => {
            const constructionFailure = new Error('second bot construction failed');
            const dbs: Database[] = [];
            const dbCloses: ReturnType<typeof spyOn<Database, 'close'>>[] = [];
            openAppDatabase.mockImplementation((path) => {
                expect(path).toBe(TEST_APP_DB_PATH);
                const db = createTestDatabase();
                dbs.push(db);
                const close = spyOn(db, 'close');
                dbCloses.push(close);
                spies.push(close);
                return db;
            });

            const bots: DiscordBot[] = [];
            let botBuilds = 0;
            const createBot = spyOn(discordBot, 'createDiscordBot').mockImplementation(() => {
                botBuilds += 1;
                if(botBuilds === 2) {
                    throw constructionFailure;
                }
                const bot: DiscordBot = {
                    start:          mock(async () => undefined),
                    stop:           mock(async () => undefined),
                    triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
                };
                bots.push(bot);
                return bot;
            });
            const healthStop = spyOn(servicesModule.ServiceHealthRegistryImpl.prototype, 'stop');
            const outboxOwners: { stop: ReturnType<typeof mock> }[] = [];
            const sagaOwners: { stop: ReturnType<typeof mock> }[] = [];
            const createOutbox = spyOn(servicesModule, 'createOutboxDrainer').mockImplementation(() => {
                const owner = {
                    drain: mock(async () => ({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 })),
                    stop:  mock(async () => undefined),
                };
                outboxOwners.push(owner);
                return owner;
            });
            const createSaga = spyOn(servicesModule, 'createApprovedOutboundActionExecutor').mockImplementation(() => {
                const owner = {
                    start:       mock(() => undefined),
                    stop:        mock(async () => undefined),
                    wake:        mock(() => undefined),
                    executeOnce: mock(async () => ({ executed: 0, failed: 0, unverified: 0 })),
                };
                sagaOwners.push(owner);
                return owner;
            });
            const reporterOwners: { start: ReturnType<typeof mock>, stop: ReturnType<typeof mock> }[] = [];
            const createReporter = spyOn(servicesModule, 'createApprovedActionOutcomeReporter').mockImplementation(() => {
                const owner = {
                    start:      mock(() => undefined),
                    stop:       mock(async () => undefined),
                    wake:       mock(() => undefined),
                    reportOnce: mock(async () => ({ delivered: 0, pending: 0 })),
                };
                reporterOwners.push(owner);
                return owner;
            });
            spies.push(
                createBot,
                healthStop,
                createOutbox,
                createSaga,
                createReporter,
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config)
            );

            const app = await createApp();
            await app.start();
            await app.stop();
            expect(reporterOwners[0].start).toHaveBeenCalledTimes(1);
            expect(reporterOwners[0].stop).toHaveBeenCalledTimes(1);
            expect(dbCloses.map(close => close.mock.calls.length)).toEqual([1]);
            expect(() => dbs[0].query('SELECT 1').get()).toThrow('closed');

            await expect(app.start()).rejects.toBe(constructionFailure);
            expect(dbCloses.map(close => close.mock.calls.length)).toEqual([1, 1]);
            expect(() => dbs[1].query('SELECT 1').get()).toThrow('closed');
            expect(healthStop).toHaveBeenCalledTimes(2);
            expect(outboxOwners[0].stop).toHaveBeenCalledTimes(1);
            expect(outboxOwners[1].stop).toHaveBeenCalledTimes(1);
            expect(sagaOwners[0].stop).toHaveBeenCalledTimes(1);
            expect(sagaOwners[1].stop).toHaveBeenCalledTimes(1);
            expect(reporterOwners[1].stop).toHaveBeenCalledTimes(1);
            expect(bots[0].stop).toHaveBeenCalledTimes(1);

            await app.start();
            await app.stop();
            expect(createBot).toHaveBeenCalledTimes(3);
            expect(dbCloses.map(close => close.mock.calls.length)).toEqual([1, 1, 1]);
            expect(outboxOwners[2].stop).toHaveBeenCalledTimes(1);
            expect(sagaOwners[2].stop).toHaveBeenCalledTimes(1);
            expect(reporterOwners[2].stop).toHaveBeenCalledTimes(1);
            expect(bots[0].stop).toHaveBeenCalledTimes(1);
            expect(bots[1].stop).toHaveBeenCalledTimes(1);
        });

        it('releases later owners after bot.stop rejects without repeating teardown', async () => {
            const stopFailure = new Error('Discord shutdown failed');
            mockDiscordBot.stop = mock(async () => {
                throw stopFailure;
            });
            const healthStop = spyOn(servicesModule.ServiceHealthRegistryImpl.prototype, 'stop');
            const db = createTestDatabase();
            const dbClose = spyOn(db, 'close');
            openAppDatabase.mockImplementationOnce((path) => {
                expect(path).toBe(TEST_APP_DB_PATH);
                return db;
            });
            const createBot = spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot);
            spies.push(
                healthStop,
                dbClose,
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                createBot
            );

            const app = await createApp();
            const firstStop = app.stop();
            expect(app.stop()).toBe(firstStop);
            await expect(firstStop).rejects.toBe(stopFailure);
            expect(dbClose).toHaveBeenCalledTimes(1);
            expect(healthStop).toHaveBeenCalledTimes(1);

            const repeatedStop = app.stop();
            expect(repeatedStop).toBe(firstStop);
            await expect(repeatedStop).rejects.toBe(stopFailure);
            expect(mockDiscordBot.stop).toHaveBeenCalledTimes(1);
            expect(dbClose).toHaveBeenCalledTimes(1);
            expect(healthStop).toHaveBeenCalledTimes(1);
            await expect(app.start()).rejects.toBe(stopFailure);
            expect(app.stop()).toBe(firstStop);
            expect(createBot).toHaveBeenCalledTimes(1);
        });

        it('waits for the outbox drainer, approval executor and outcome reporter to settle before flushing journals and closing storage', async () => {
            const order: string[] = [];
            const drainerStopped = Promise.withResolvers<undefined>();
            const executorStopped = Promise.withResolvers<undefined>();
            const reporterStopped = Promise.withResolvers<undefined>();
            /** A stop that records its call, then resolves only when the test says so. */
            function gatedStop(name: string, gate: PromiseWithResolvers<undefined>) {
                return mock(async () => {
                    order.push(`${name} stopping`);
                    await gate.promise;
                    order.push(`${name} stopped`);
                });
            }
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot),
                spyOn(servicesModule, 'createOutboxDrainer').mockReturnValue({
                    drain: mock(async () => ({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 })),
                    stop:  gatedStop('outbox drainer', drainerStopped),
                }),
                spyOn(servicesModule, 'createApprovedOutboundActionExecutor').mockReturnValue({
                    start:       mock(() => undefined),
                    stop:        gatedStop('approval executor', executorStopped),
                    wake:        mock(() => undefined),
                    executeOnce: mock(async () => ({ executed: 0, failed: 0, unverified: 0 })),
                }),
                spyOn(servicesModule, 'createApprovedActionOutcomeReporter').mockReturnValue({
                    start:      mock(() => undefined),
                    stop:       gatedStop('outcome reporter', reporterStopped),
                    wake:       mock(() => undefined),
                    reportOnce: mock(async () => ({ delivered: 0, pending: 0 })),
                }),
                spyOn(appModule, 'createStorageLayer').mockImplementation(async (options) => {
                    const layer = await realCreateStorageLayer(options);
                    return {
                        ...layer,
                        flushJournals: async () => {
                            order.push('flush journals');
                            await layer.flushJournals();
                        },
                        close: () => {
                            order.push('close storage');
                            return layer.close();
                        },
                    };
                })
            );

            /** Enough microtask turns for shutdown to reach its next waiting step. */
            async function settle(): Promise<void> {
                for(let turn = 0; turn < 50; turn++) {
                    // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the shutdown chain.
                    await Promise.resolve();
                }
            }

            const app = await createApp();
            await app.start();
            const stopping = app.stop();
            await settle();
            expect(order).toEqual(['outbox drainer stopping']);
            drainerStopped.resolve(undefined);
            await settle();
            expect(order.at(-1)).toBe('approval executor stopping');
            executorStopped.resolve(undefined);
            await settle();
            expect(order.at(-1)).toBe('outcome reporter stopping');
            reporterStopped.resolve(undefined);
            await stopping;

            expect(order).toEqual([
                'outbox drainer stopping',
                'outbox drainer stopped',
                'approval executor stopping',
                'approval executor stopped',
                'outcome reporter stopping',
                'outcome reporter stopped',
                'flush journals',
                'close storage',
            ]);
        });

        it.each([
            { stopBeforeStartSettles: true },
            { stopBeforeStartSettles: false },
        ])('a stop after a failed start tears that lifecycle down once, with no deadlock on the failed transition (%j)', async ({ stopBeforeStartSettles }) => {
            const startFailure = new Error('executor start failed');
            const db = createTestDatabase();
            const dbClose = spyOn(db, 'close');
            openAppDatabase.mockImplementationOnce(() => db);
            spies.push(
                dbClose,
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot),
                spyOn(servicesModule, 'createApprovedOutboundActionExecutor').mockImplementation((...args) => ({
                    ...realCreateExecutor(...args),
                    start: () => {
                        throw startFailure;
                    },
                }))
            );

            const app = await createApp();
            const starting = app.start();
            const early = stopBeforeStartSettles ? app.stop() : undefined;
            await expect(starting).rejects.toBe(startFailure);
            // The hot-reload guard's path: the start transition has settled before its stop.
            const stopping = early ?? app.stop();
            await stopping;

            expect(dbClose).toHaveBeenCalledTimes(1);
            expect(mockDiscordBot.stop).toHaveBeenCalledTimes(1);
            expect(app.stop()).toBe(stopping);
        });

        it('should call bot.stop when app.stop is called', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );

            const app = await createApp();
            await app.stop();

            expect(mockDiscordBot.stop).toHaveBeenCalled();
            expect(mockDiscordBot.stop).toHaveBeenCalledTimes(1);
        });

        it('should allow multiple start/stop cycles', async () => {
            const bots: DiscordBot[] = [];
            const firstConfig = {
                discord: mockDiscordConfig,
                agent:   mockAgentConfig,
                session: mockSessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
            } as unknown as Config;
            const nextConfig = {
                ...firstConfig,
                session: { ...mockSessionConfig, shutdownDeadlineMs: mockSessionConfig.shutdownDeadlineMs + 1000 },
            };
            let configLoads = 0;
            const createBot = spyOn(discordBot, 'createDiscordBot').mockImplementation(() => {
                const bot: DiscordBot = {
                    start:          mock(async () => undefined),
                    stop:           mock(async () => undefined),
                    triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
                };
                bots.push(bot);
                return bot;
            });
            spies.push(
                spyOn(configLoader, 'loadConfig').mockImplementation(() => {
                    configLoads += 1;
                    return configLoads === 1 ? firstConfig : nextConfig;
                }),
                createBot
            );

            const app = await createApp();
            expect(app.config).toBe(firstConfig);

            await app.start();
            await app.stop();
            const secondStart = app.start();
            expect(app.start()).toBe(secondStart);
            const secondStop = app.stop();
            await secondStart;
            expect(app.config).toBe(nextConfig);
            await secondStop;

            expect(createBot).toHaveBeenCalledTimes(2);
            expect(bots[0]).not.toBe(bots[1]);
            for(const bot of bots) {
                expect(bot.start).toHaveBeenCalledTimes(1);
                expect(bot.stop).toHaveBeenCalledTimes(1);
            }
        });
    });

    describe('Health-outage notification wiring (Q6)', () => {
        it('subscribes the health-outage notification listener once during createApp() and survives a full start/stop cycle', async () => {
            spies.push(
                spyOn(configLoader, 'loadConfig').mockReturnValue({
                    discord: mockDiscordConfig,
                    agent:   mockAgentConfig,
                    session: mockSessionConfig,
                    storage: { dbPath: TEST_APP_DB_PATH },
                } as unknown as Config),
                spyOn(discordBot, 'createDiscordBot').mockReturnValue(mockDiscordBot)
            );
            // Deliberately no mockImplementation: this calls through to the real factory, so the
            // assertion below proves the composition root actually reaches it (not just that the
            // call was skipped) while still counting invocations.
            const createListenerSpy = spyOn(agentIndexModule, 'createHealthNotificationListener');
            spies.push(createListenerSpy);

            const app = await createApp();

            expect(createListenerSpy).toHaveBeenCalledTimes(1);

            await app.start();
            await app.stop();

            // The real health-outage listener/coalescer/bridge chain completes a full
            // start/stop cycle against in-memory storage and a stub Discord bot.
            expect(mockDiscordBot.stop).toHaveBeenCalledTimes(1);
        });
    });
});

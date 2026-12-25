import { describe, test, expect, beforeEach, afterEach, spyOn, mock, jest } from 'bun:test';
import type { Message, TextChannel } from 'discord.js';
import { createTestDatabase, mockAppDatabase, TEST_APP_DB_PATH } from '../helpers/sqlite-test-db';
import { mockLogger } from '../setup';
// Static (file-scope) imports used throughout this file's tests instead of per-test
// `await import(...)`. spyOn() still intercepts these exports before createApp() calls
// them, since ESM re-exports are live bindings — a per-test dynamic import is not required
// for that to work, and Bun's dynamic import has real per-call overhead (~0.6ms even for
// an already-cached module — measured via local benchmark), which on a slow CI runner was
// pushing tests close enough to the 60ms CI timeout cap to risk a mid-test timeout (see CI
// failure: "should throw fatal error when ChannelRegistryBackend construction fails" at
// 64.40ms on macOS).
import {
    initialLedger,
    createNotificationBridge as importedCreateNotificationBridge,
    createHealthOutageCoalescer as importedCreateHealthOutageCoalescer,
    createHealthNotificationListener as importedCreateHealthNotificationListener,
    shouldNotifyHealthChange,
    systemClock,
    type CompactionTelemetry,
    type Conductor,
    type ContextPolicy,
    type Ledger,
    type LedgerEvent,
    type LedgerStore,
    type NotificationBridge,
    type NotifyFn
} from '@/agent';
import * as staticAgentIndexModule from '@/agent';
import * as staticContextBuilderModule from '@/agent/context-builder';
import * as staticDiscordInboxMcpModule from '@/agent/discord-inbox-mcp-server';
import * as staticDiscordMcpModule from '@/agent/discord-mcp-server';
import * as staticMemoryMcpModule from '@/agent/memory-mcp-server';
import * as staticPluginLoaderModule from '@/agent/plugin-loader';
import * as staticQuestionRegistryModule from '@/agent/question-registry';
import { createChannelId } from '@/agent/types';
import * as staticAppModule from '@/app';
import * as staticApprovedActionHandlersModule from '@/app/approved-action-handlers';
import * as staticAppLifecycleModule from '@/app/lifecycle';
import * as staticMcpServersModule from '@/app/mcp-servers';
import * as staticRuntimeModule from '@/app/runtime';
import { createSessionAmbience as importedCreateSessionAmbience } from '@/app/sessions';
import * as staticSessionsModule from '@/app/sessions';
import type { SessionConfig } from '@/config';
import * as staticConfigModule from '@/config/loader';
import type { App } from '@/index';
import * as staticIndexModule from '@/index';
import * as staticBskyModule from '@/integrations/bsky';
import { CalendarCommandHandler, ContactApprovalHandler, UnavailableCalendarCommandHandler } from '@/integrations/discord';
import * as staticDiscordIndexModule from '@/integrations/discord';
import * as staticDiscordModule from '@/integrations/discord/bot';
import { DiscordCapabilityImpl } from '@/integrations/discord/capability';
import * as staticChannelRegistryModule from '@/integrations/discord/channel-registry';
import * as staticDiscordClientModule from '@/integrations/discord/client';
import * as staticCheckpointModule from '@/integrations/discord/inbox';
import * as staticMessageFetcherModule from '@/integrations/discord/message-history/fetcher';
import * as staticMessageSearchModule from '@/integrations/discord/message-history/search';
import * as staticMessageSummarizerModule from '@/integrations/discord/message-history/summarizer';
import * as staticBskySetupModule from '@/integrations/discord/setup/bsky-setup';
import * as staticEmailSetupModule from '@/integrations/discord/setup/email-setup';
import { createGuildId } from '@/integrations/discord/types';
import * as staticWildDuckClientModule from '@/integrations/email';
import * as staticJevModule from '@/integrations/typesafe';
import * as staticZoteroModule from '@/integrations/zotero';
import type { ZoteroDeps } from '@/integrations/zotero';
import type { HealthChangeListener } from '@/services';
import * as staticServicesModule from '@/services';
import * as staticStorageModule from '@/storage';
import * as staticMemoryToolModule from '@/storage/memory-tool';
import { createMemoryPath } from '@/storage/memory-tool/types';
import type { OperationalStateStore } from '@/storage/operational-state';
import * as staticOperationalStateModule from '@/storage/operational-state';
import * as staticSessionResumeModule from '@/storage/session-resume';

// Captured as a plain variable (not a live ES-module binding) at file-load time, before any
// spyOn() call ever runs — mirrors tests/setup.ts's "capture functions as local variables
// BEFORE mock.module()" pattern. spyOn(staticAgentIndexModule, 'createNotificationBridge')
// mutates the module's live export binding; a `mockImplementation` that called the *imported*
// name (a live binding to that same export) would recurse into its own spy forever. This copy
// is a normal value, immune to that later mutation.
const realCreateNotificationBridge = importedCreateNotificationBridge;
const realCreateHealthOutageCoalescer = importedCreateHealthOutageCoalescer;
const realCreateHealthNotificationListener = importedCreateHealthNotificationListener;
const realCreateSessionAmbience = importedCreateSessionAmbience;
const realCreateApp = staticIndexModule.createApp;

/**
 * The #41 session-host members of a mocked DiscordBot. `ready` NEVER resolves, so app.start()'s
 * `startSessions` never opens a conductor: wireHappyPath builds a REAL conversation conductor over
 * the real SDK `query`, and opening it would spawn the real Claude CLI during `bun test`.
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

const sessionConfig: SessionConfig = {
    compactThresholdPercent: 60,
    humanWaitTargetMs:       10_000,
    humanWaitCeilingMs:      30_000,
    bootEventsWindowMs:      24 * 60 * 60 * 1000,
    shutdownTurnWaitMs:      60_000,
    shutdownDeadlineMs:      120_000,
    reopenTaskWaitMs:        120_000,
    debounceMs:              250,
    timezone:                'UTC',
};

/** Top-level `config.adminDiscordChannelId` (the admin review channel) used by `wireHappyPath`. */
const ADMIN_REVIEW_CHANNEL_ID = createChannelId('987654321098765432');
const ZOTERO_CONFIG = { apiKey: 'test-zotero-key', groupId: 6_692_257, userId: 21_862_647, maxStoredFileBytes: 52_428_800 };

/** Default `config.perch` for `wireHappyPath` — perch enabled, matching production defaults. `perchOverrides` lets a test disable it (`{ enabled: false }`) or tweak a field. */
const defaultPerchConfig = {
    enabled:               true,
    timezone:              'UTC',
    intervalMinutes:       60,
    slotWindowMinutes:     45,
    interruptGraceMinutes: 2,
};

/**
 * Wires the same full happy-path mock set the "Plugin loading path" test uses — storage layer
 * constructed for real on an in-memory SQLite connection, with Discord/agent/email-side stubs —
 * so `createApp()` can run to completion. Used by the majority of `createApp()` tests below.
 * `sessionOverrides` lets each test tweak a `session` field; `perchOverrides` lets a test disable
 * perch or tweak a field (P12). `bskyEnabled` (Q8) additionally configures `config.bsky`, mocks
 * `BlueskyClient` (constructor + no-op `login`) and `setupBsky` (resolving with a stubbed
 * `dmPoller`, captured via the returned `dmPollerStart`/`dmPollerStop` mocks) so the bsky
 * composition-root block actually runs. `emailEnabled` (default true) set to false omits
 * `config.email`, so tests can prove the admin review channel wiring does not depend on email.
 * `typesafeEnabled` (default false) additionally configures `config.typesafe.apiKey`, so tests
 * can prove the Jev outbox classifier receives it. `jevClassifierSpy` is always returned (spying,
 * not mocking — the real factory has no side effects) so every test can assert its call args.
 * `zoteroEnabled` (default false) additionally configures `config.zotero`, as a set `ZOTERO_API_KEY`
 * would.
 */
function wireHappyPath(spies: ReturnType<typeof spyOn>[], sessionOverrides: Partial<SessionConfig> = {}, perchOverrides: Partial<typeof defaultPerchConfig> = {}, bskyEnabled = false, emailEnabled = true, typesafeEnabled = false, zoteroEnabled = false): {
    createBotSpy:       ReturnType<typeof spyOn>
    recordMemoryAccess: ReturnType<typeof mock>
    emailSetupSpy:      ReturnType<typeof spyOn>
    emailListenerStart: ReturnType<typeof mock>
    emailListenerWake:  ReturnType<typeof mock>
    emailListenerStop:  ReturnType<typeof mock>
    bskySetupSpy?:      ReturnType<typeof spyOn>
    dmPollerStart:      ReturnType<typeof mock>
    dmPollerStop:       ReturnType<typeof mock>
    jevClassifierSpy:   ReturnType<typeof spyOn>
} {
    const recordMemoryAccess = mock(async () => {});
    const getSessionIdForRole = mock(async (_role: 'conversation' | 'perch') => undefined as string | undefined);
    const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
        start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
    });
    // Spied, not mocked: the real factory is a pure synchronous constructor with no side effects,
    // so letting it run for real while capturing its call args is cheaper and closer to production
    // than stubbing it.
    const jevClassifierSpy = spyOn(staticJevModule, 'createJevOutboxFailureClassifier');
    const emailListenerStart = mock(() => undefined);
    const emailListenerWake = mock(() => undefined);
    const emailListenerStop = mock(async () => {});
    const emailSetupSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
        listener:                     { start: emailListenerStart, wake: emailListenerWake, stop: emailListenerStop },
        reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
        emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
        outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
        wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
        allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
        approvalCards:                {} as never,
        createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
    });

    const dmPollerStart = mock(() => undefined);
    const dmPollerStop  = mock(async () => undefined);
    const bskySetupSpy  = bskyEnabled
        ? spyOn(staticBskySetupModule, 'setupBsky').mockResolvedValue({
            client:                  {} as unknown as Awaited<ReturnType<typeof staticBskySetupModule.setupBsky>>['client'],
            allowlist:               {} as unknown as Awaited<ReturnType<typeof staticBskySetupModule.setupBsky>>['allowlist'],
            rateLimiter:             {} as unknown as Awaited<ReturnType<typeof staticBskySetupModule.setupBsky>>['rateLimiter'],
            rejectionBackend:        {} as unknown as Awaited<ReturnType<typeof staticBskySetupModule.setupBsky>>['rejectionBackend'],
            outboundApprovalHandler: {} as unknown as Awaited<ReturnType<typeof staticBskySetupModule.setupBsky>>['outboundApprovalHandler'],
            sendApprovalRequest:     mock(async () => {}),
            sendDMApprovalRequest:   mock(async () => {}),
            dmPoller:                { start: dmPollerStart, stop: dmPollerStop },
        })
        : undefined;

    if(bskyEnabled) {
        spies.push(
            // @ts-expect-error - Mocking constructor
            spyOn(staticBskyModule, 'BlueskyClient').mockImplementation(() => ({
                login: mock(async () => {}),
            } as unknown as InstanceType<typeof staticBskyModule.BlueskyClient>)),
            bskySetupSpy!
        );
    }

    spies.push(
        jevClassifierSpy,
        spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]),
        createBotSpy,
        spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>),
        spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>),
        spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>),
        spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>),
        spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>),
        spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>),
        // @ts-expect-error - Mocking constructor
        spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({ recordMemoryAccess } as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
            load: mock(async () => {}),
        } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>)),
        spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({} as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>),
        spyOn(staticDiscordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordInboxMcpModule.createDiscordInboxMCPServer>),
        // @ts-expect-error - Mocking constructor
        spyOn(staticCheckpointModule, 'CheckpointManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.CheckpointManager>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticCheckpointModule, 'InboxManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.InboxManager>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticSessionResumeModule, 'SessionResumeBackend').mockImplementation(() => ({
            getSessionIdForRole, setSessionIdForRole: mock(async () => undefined), clearSessionIdForRole: mock(async () => undefined),
        } as unknown as InstanceType<typeof staticSessionResumeModule.SessionResumeBackend>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryBackend>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryManager>)),
        // @ts-expect-error - Mocking constructor
        spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
            init: mock(async () => {}),
        } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>)),
        emailSetupSpy,
        spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
            app: {
                nodeEnv:  'development',
                logLevel: 'info',
                port:     3000,
            },
            agent: {
                oauthToken:    'test-oauth-token-123',
                mainModel:     'configured-main',
                fallbackModel: 'configured-fallback',
                // Off, because the default gateway is a real server on this computer that is asked for the quota at the start.
                gateway:       { enabled: false, baseUrl: 'http://gateway.test', reportRequestTimeoutMs: 1000 },
                // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
            },
            session: { ...sessionConfig, ...sessionOverrides },
            storage: { dbPath: TEST_APP_DB_PATH },
            ...(emailEnabled
                ? {
                    email: {
                        user:                           'user@example.com',
                        password:                       'emailpass',
                        maxBodySizeBytes:               50_000,
                        wildDuckApiUrl:                 'https://wildduck.example.com',
                        sendReservoirCapacity:          24,
                        sendReservoirRefillRatePerHour: 1,
                    },
                }
                : {}),
            discord: {
                botToken:      'bot-token-123',
                applicationId: 'app-id-456',
                homeGuildId:   createGuildId('111222333444555666'),
                presence:      {
                    updateThrottleMs:      2000,
                    idleTimeoutMs:         60_000,
                    idleRefreshIntervalMs: 300_000,
                },
            },
            perch:                 { ...defaultPerchConfig, ...perchOverrides },
            adminDiscordUserId:    '423276934781468692',
            adminDiscordChannelId: ADMIN_REVIEW_CHANNEL_ID,
            ...(bskyEnabled
                ? { bsky: { handle: 'isambard.bsky.social', appPassword: 'app-password', serviceUrl: 'https://bsky.social' } }
                : {}),
            ...(typesafeEnabled
                ? { typesafe: { apiKey: 'test-typesafe-key' } }
                : {}),
            ...(zoteroEnabled
                ? { zotero: ZOTERO_CONFIG }
                : {}),
        })
    );

    return {
        createBotSpy, recordMemoryAccess, emailSetupSpy, emailListenerStart, emailListenerWake, emailListenerStop, bskySetupSpy, dmPollerStart, dmPollerStop, jevClassifierSpy,
    };
}

describe('createApp', () => {
    let spies: ReturnType<typeof spyOn>[];
    /** Every app a test builds, so afterEach can stop it (#181). */
    const builtApps: App[] = [];
    let originalDbPath: string | undefined;
    let openAppDatabase: ReturnType<typeof mockAppDatabase>;

    beforeEach(() => {
        jest.useFakeTimers();
        originalDbPath = process.env.ISAMBARD_DB_PATH;
        process.env.ISAMBARD_DB_PATH = TEST_APP_DB_PATH;
        openAppDatabase = mockAppDatabase();
        spies = [openAppDatabase];
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();
        // Calls through to the real createApp, recording each app so afterEach can stop it.
        // Stop each app to close its database and cancel process-global work before the next test.
        spies.push(spyOn(staticIndexModule, 'createApp').mockImplementation(async () => {
            const app = await realCreateApp();
            builtApps.push(app);
            return app;
        }));
    });

    afterEach(async () => {
        // Stop the apps first: their shutdown steps call into the spies restored below.
        await Promise.all(builtApps.splice(0).map(async (app) => {
            try {
                await app.stop();
            } catch{
                // Teardown only: a test that cares how stop() settles asserts it itself, and
                // stop() runs every shutdown step even when an earlier one fails.
            }
        }));
        for(const spy of spies) {
            try {
                spy.mockRestore();
            } catch{
                // Ignore errors - spy may already be restored
            }
        }
        spies.length = 0;
        jest.useRealTimers();
        if(originalDbPath === undefined) {
            delete process.env.ISAMBARD_DB_PATH;
        } else {
            process.env.ISAMBARD_DB_PATH = originalDbPath;
        }
    });

    test('logs and continues after a best-effort email-listener shutdown failure', async () => {
        const { emailListenerStop } = wireHappyPath(spies);
        emailListenerStop.mockRejectedValueOnce(new Error('listener stop failed'));

        const app = await staticIndexModule.createApp();

        await expect(app.stop()).resolves.toBeUndefined();
        expect(mockLogger.error).toHaveBeenCalledWith({
            error: 'listener stop failed',
            msg:   'Best-effort shutdown failed: email listener',
        });
    });

    test('opens only the explicitly configured test database and wires no storage health service', async () => {
        wireHappyPath(spies);
        const reconnect = spyOn(staticServicesModule, 'createReconnectionLoop');
        const events = spyOn(staticServicesModule.ServiceHealthRegistryImpl.prototype, 'sendEvent');
        const discordInfra = spyOn(staticAppModule, 'createDiscordInfrastructure');
        spies.push(reconnect, events, discordInfra);

        await staticIndexModule.createApp();

        expect(openAppDatabase.mock.calls).toEqual([[TEST_APP_DB_PATH]]);
        expect(discordInfra).toHaveBeenCalledTimes(1);
        const discordOptions = discordInfra.mock.calls[0][0];
        expect(discordOptions.db).toBe(openAppDatabase.mock.results[0].value as ReturnType<typeof createTestDatabase>);
        expect(discordOptions).not.toHaveProperty('docClient');
        expect(discordOptions).not.toHaveProperty('tableName');
        expect(reconnect.mock.calls.map(([options]) => options.service)).toEqual(['email', 'discord']);
        expect(events.mock.calls.map(([service]) => service)).not.toContain('dynamodb');
    });

    test.each([
        ['on with the database encryption key', Buffer.alloc(32, 7).toString('base64'), CalendarCommandHandler],
        ['off without it, and the application still starts', undefined, UnavailableCalendarCommandHandler],
    ])('calendars are %s', async (_name, key, handler) => {
        const { createBotSpy } = wireHappyPath(spies);
        const contextBuilder = spyOn(staticContextBuilderModule, 'createContextBuilder');
        const mcpDeps = spyOn(staticAppModule, 'createMcpSharedDeps');
        const loaded = staticConfigModule.loadConfig();
        const config = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({ ...loaded, storage: { ...loaded.storage, encryptionKey: key } });
        spies.push(mcpDeps, config);

        await staticIndexModule.createApp();

        expect(createBotSpy.mock.calls[0][0].calendarHandler).toBeInstanceOf(handler);
        expect(contextBuilder).toHaveBeenCalledTimes(1);
        expect(contextBuilder.mock.calls[0][0]).not.toHaveProperty('summarizeEventBatches');
        expect(staticAppModule).not.toHaveProperty('createContextLayer');
        const { calendarService: service } = contextBuilder.mock.calls[0][0];
        expect(service === undefined).toBe(key === undefined);
        expect(mcpDeps.mock.calls[0][0].caldavClient).toBe(service?.client);
        expect(mcpDeps.mock.calls[0][0].caldavRegistry).toBe(service?.registry);
    });

    test('takes the database encryption key out of the environment before anything can start a child process', async () => {
        wireHappyPath(spies);
        const withhold = spyOn(staticAppModule, 'withholdDatabaseKey');
        spies.push(withhold);

        const app = await staticIndexModule.createApp();

        expect(withhold.mock.calls).toHaveLength(1);
        // Compared as booleans: a failed comparison of the objects would print the environment.
        expect(withhold.mock.calls[0][0] === globalThis).toBe(true);
        expect(withhold.mock.calls[0][1] === process.env).toBe(true);
        expect(withhold.mock.results[0].value === app.config).toBe(true);
    });

    test('continues cleanup after a best-effort failure and propagates a later fatal failure', async () => {
        const { createBotSpy, emailListenerStop } = wireHappyPath(spies);
        const fallback = Promise.withResolvers<void>();
        const stopSends = spyOn(DiscordCapabilityImpl.prototype, 'stop').mockReturnValue(fallback.promise);
        spies.push(stopSends);
        const botStopError = new Error('bot stop failed');
        const botStop = mock(async () => {
            throw botStopError;
        });
        createBotSpy.mockReturnValueOnce({
            start: mock(async () => undefined), stop: botStop, triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
        });
        emailListenerStop.mockRejectedValueOnce(new Error('listener stop failed'));

        const app = await staticIndexModule.createApp();

        const db = openAppDatabase.mock.results[0].value as ReturnType<typeof createTestDatabase>;
        const close = spyOn(db, 'close');
        spies.push(close);
        const stopping = app.stop();
        try {
            for(let turn = 0; turn < 100; turn++) {
                // eslint-disable-next-line no-await-in-loop -- let the failed host stop reach the no-session fallback
                await Promise.resolve();
            }
            expect(stopSends).toHaveBeenCalledTimes(1);
            expect(close).not.toHaveBeenCalled();
        } finally {
            fallback.resolve();
            await expect(stopping).rejects.toBe(botStopError);
        }
        expect(close).toHaveBeenCalledTimes(1);
        expect(botStop).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith({
            error: 'listener stop failed',
            msg:   'Best-effort shutdown failed: email listener',
        });
    });

    test('closes the eager WildDuck client after setupEmail fails', async () => {
        const { emailSetupSpy, createBotSpy } = wireHappyPath(spies);
        emailSetupSpy.mockRejectedValueOnce(new Error('email wiring failed'));
        const closeBrowser = mock(async () => undefined);
        spies.push(spyOn(staticAppModule, 'createBrowserIntegration').mockReturnValue({ browserAdapter: { close: closeBrowser } as never, browserPolicy: {} }));
        const init = mock(async () => undefined);
        const shutdown = mock(async () => undefined);
        // @ts-expect-error - Test replaces the constructor with a client that records shutdown
        const wildDuckSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
            init, shutdown,
        } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
        spies.unshift(wildDuckSpy);

        const app = await staticIndexModule.createApp();
        expect(emailSetupSpy).toHaveBeenCalledTimes(1);
        expect(init).toHaveBeenCalledTimes(1);
        await app.stop();
        const host = createBotSpy.mock.results[0].value as staticDiscordModule.DiscordBot;
        expect(shutdown).toHaveBeenCalledTimes(1);
        expect(host.stop).toHaveBeenCalledBefore(shutdown);
        expect(host.stop).toHaveBeenCalledBefore(closeBrowser);
    });

    test.each([undefined, new Error('tailscale failed')])('a normal stop cleans up the draft preview once, and closes the WildDuck client only after that has settled (failure: %p)', async (failure) => {
        const { createBotSpy } = wireHappyPath(spies);
        const cleanup = Promise.withResolvers<void>();
        const cleanUp = mock(() => cleanup.promise);
        const shutdown = mock(async () => undefined);
        spies.unshift(
            spyOn(staticWildDuckClientModule, 'startDraftPreview').mockImplementation((_config, deps) => {
                deps.registerCleanup({ name: 'email preview server', run: cleanUp });
                return { urlFor: () => undefined, inboundUrlFor: () => undefined, ready: Promise.resolve(true) };
            }),
            // @ts-expect-error - Test replaces the constructor with a client that records shutdown
            spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => undefined), shutdown,
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>))
        );

        const app = await staticIndexModule.createApp();
        mockLogger.error.mockClear();
        const stopping = app.stop();
        for(let turn = 0; turn < 200; turn++) {
            // eslint-disable-next-line no-await-in-loop -- lets the stop run until it waits for the preview
            await Promise.resolve();
        }
        expect(cleanUp).toHaveBeenCalledTimes(1);
        const host = createBotSpy.mock.results[0].value as staticDiscordModule.DiscordBot;
        expect(host.stop).toHaveBeenCalledBefore(cleanUp);
        expect(shutdown).not.toHaveBeenCalled();
        if(failure === undefined) {
            cleanup.resolve();
        } else {
            cleanup.reject(failure);
        }
        await expect(stopping).resolves.toBeUndefined();

        expect(shutdown).toHaveBeenCalledTimes(1);
        expect(cleanUp).toHaveBeenCalledTimes(1);
        expect(mockLogger.error.mock.calls).toEqual(failure === undefined ? [] : [[{ error: 'tailscale failed', msg: 'Best-effort shutdown failed: email preview server' }]]);
    });

    test('waits for an in-flight email reconnect before closing its client', async () => {
        const { emailSetupSpy } = wireHappyPath(spies);
        emailSetupSpy.mockRejectedValueOnce(new Error('email wiring failed'));
        let resolveRetry: (() => void) | undefined;
        let signalRetry: (() => void) | undefined;
        const retryStarted = new Promise<void>((resolve) => {
            signalRetry = resolve;
        });
        let attempts = 0;
        let authenticated = false;
        const init = mock((): Promise<void> => {
            attempts += 1;
            if(attempts === 1) {
                return Promise.reject(new Error('initial auth failed'));
            }
            signalRetry?.();
            return new Promise<void>((resolve) => {
                resolveRetry = () => {
                    authenticated = true;
                    resolve();
                };
            });
        });
        const shutdown = mock(async () => {
            authenticated = false;
        });
        // @ts-expect-error - Test replaces the constructor with a client that records shutdown
        const wildDuckSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
            init, shutdown,
        } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
        spies.unshift(wildDuckSpy);

        const app = await staticIndexModule.createApp();
        await retryStarted;
        const stop = app.stop();
        await Promise.resolve();
        expect(shutdown).not.toHaveBeenCalled();
        resolveRetry?.();
        await stop;
        expect(init).toHaveBeenCalledTimes(2);
        expect(shutdown).toHaveBeenCalledTimes(1);
        expect(authenticated).toBe(false);
    });

    test('construction rollback waits for an in-flight email reconnect before closing its client', async () => {
        const { emailSetupSpy } = wireHappyPath(spies);
        emailSetupSpy.mockRejectedValueOnce(new Error('email wiring failed'));
        const constructionError = new Error('context wiring failed');
        let signalRetry: (() => void) | undefined;
        const retryStarted = new Promise<void>((resolve) => {
            signalRetry = resolve;
        });
        let rejectRetry: ((error: Error) => void) | undefined;
        let attempts = 0;
        const init = mock((): Promise<void> => {
            attempts += 1;
            if(attempts === 1) {
                return Promise.reject(new Error('initial auth failed'));
            }
            signalRetry?.();
            return new Promise<void>((_resolve, reject) => {
                rejectRetry = reject;
            });
        });
        const shutdown = mock(async () => undefined);
        // @ts-expect-error - Test replaces the constructor with a client that records shutdown
        const wildDuckSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
            init, shutdown,
        } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
        const contextSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockImplementation(() => {
            throw constructionError;
        });
        spies.unshift(wildDuckSpy, contextSpy);

        const building = staticIndexModule.createApp();
        await retryStarted;
        let settled = false;
        void building.finally(() => {
            settled = true;
        }).catch(() => undefined);
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(shutdown).not.toHaveBeenCalled();
        rejectRetry?.(new Error('retry mailbox creation failed'));
        await expect(building).rejects.toBe(constructionError);
        expect(shutdown).toHaveBeenCalledTimes(1);
    });

    test('awaits Discord client disposal when construction fails after acquisition', async () => {
        wireHappyPath(spies);
        const constructionError = new Error('registry construction failed');
        let signalDestroy: (() => void) | undefined;
        const destroyStarted = new Promise<void>((resolve) => {
            signalDestroy = resolve;
        });
        let finishDestroy: (() => void) | undefined;
        const destroy = mock((): Promise<void> => {
            signalDestroy?.();
            return new Promise<void>((resolve) => {
                finishDestroy = resolve;
            });
        });
        const clientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({
            destroy,
        } as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
        // @ts-expect-error - Deliberately failing manager constructor after client acquisition
        const managerSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => {
            throw constructionError;
        });
        spies.unshift(clientSpy, managerSpy);

        const building = staticIndexModule.createApp();
        await destroyStarted;
        let settled = false;
        void building.finally(() => {
            settled = true;
        }).catch(() => undefined);
        await Promise.resolve();
        expect(settled).toBe(false);
        finishDestroy?.();
        await expect(building).rejects.toBe(constructionError);
        expect(destroy).toHaveBeenCalledTimes(1);
    });

    describe('Jev outbox failure classifier wiring (TypesafeApiKey)', () => {
        test('wires the configured TypesafeApiKey into the Jev outbox failure classifier', async () => {
            const { jevClassifierSpy } = wireHappyPath(spies, {}, {}, false, true, true);

            const app = await staticIndexModule.createApp();
            await app.stop();

            expect(jevClassifierSpy).toHaveBeenCalledWith({ apiKey: 'test-typesafe-key' });
        });

        test('leaves the Jev outbox failure classifier without an API key when TypesafeApiKey is not configured', async () => {
            const { jevClassifierSpy } = wireHappyPath(spies);

            const app = await staticIndexModule.createApp();
            await app.stop();

            expect(jevClassifierSpy).toHaveBeenCalledWith({ apiKey: undefined });
        });
    });

    describe('Zotero wiring (ZoteroApiKey)', () => {
        test('builds the Zotero deps once from config.zotero and hands them to the MCP servers', async () => {
            wireHappyPath(spies, {}, {}, false, true, false, true);
            const createZoteroDepsSpy = spyOn(staticZoteroModule, 'createZoteroDeps');
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            spies.push(createZoteroDepsSpy, createMcpSharedDepsSpy);

            const app = await staticIndexModule.createApp();
            await app.stop();

            expect(createZoteroDepsSpy).toHaveBeenCalledTimes(1);
            expect(createZoteroDepsSpy).toHaveBeenCalledWith(ZOTERO_CONFIG);
            const zotero = createMcpSharedDepsSpy.mock.calls[0][0].zotero;
            expect(zotero).toBe(createZoteroDepsSpy.mock.results[0].value as ZoteroDeps);
            expect(zotero?.client).toBeInstanceOf(staticZoteroModule.ZoteroClient);
            expect(zotero?.izzyUserId).toBe(21_862_647);
        });

        test('leaves Zotero out when ZoteroApiKey is not configured', async () => {
            wireHappyPath(spies);
            const createZoteroDepsSpy = spyOn(staticZoteroModule, 'createZoteroDeps');
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            spies.push(createZoteroDepsSpy, createMcpSharedDepsSpy);

            const app = await staticIndexModule.createApp();
            await app.stop();

            expect(createZoteroDepsSpy).not.toHaveBeenCalled();
            expect(createMcpSharedDepsSpy.mock.calls[0][0].zotero).toBeUndefined();
        });
    });

    describe('Memory initialization failure handling', () => {
        test('should throw fatal error when memory backend initialization fails', async () => {
            // Mock MemoryToolBackend to throw error (now REQUIRED, not optional)
            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => {
                throw new Error('Memory backend initialization failed');
            });
            spies.push(MemoryToolBackendSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp - should throw raw error from factory
            const { createApp } = staticIndexModule;
            await expect(createApp()).rejects.toThrow('Memory backend initialization failed');
        });

        test('should handle non-Error exceptions in memory initialization', async () => {
            // Mock MemoryToolBackend to throw a string (non-Error)
            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => {
                throw 'String error thrown';
            });
            spies.push(MemoryToolBackendSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp - should throw raw string error
            const { createApp } = staticIndexModule;
            await expect(createApp()).rejects.toThrow('String error thrown');
        });
    });

    describe('Plugin loading path', () => {
        test('should call loadPlugins with absolute path to agents-skills-plugins/plugins', async () => {
            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock all required systems to succeed
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({} as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const createInboxMcpSpy = spyOn(staticDiscordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordInboxMcpModule.createDiscordInboxMCPServer>);
            spies.push(createInboxMcpSpy);

            // @ts-expect-error - Mocking constructor
            const CheckpointManagerSpy = spyOn(staticCheckpointModule, 'CheckpointManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.CheckpointManager>));
            spies.push(CheckpointManagerSpy);
            // @ts-expect-error - Mocking constructor
            const InboxManagerSpy = spyOn(staticCheckpointModule, 'InboxManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.InboxManager>));
            spies.push(InboxManagerSpy);

            // @ts-expect-error - Mocking constructor
            const SessionResumeBackendSpy = spyOn(staticSessionResumeModule, 'SessionResumeBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticSessionResumeModule.SessionResumeBackend>));
            spies.push(SessionResumeBackendSpy);

            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryBackend>));
            spies.push(ChannelRegistryBackendSpy);
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryManagerSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryManager>));
            spies.push(ChannelRegistryManagerSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            await createApp();

            // Kills mutant: Verify loadPlugins was called with absolute path to agents-skills-plugins/plugins
            expect(loadPluginsSpy).toHaveBeenCalledWith(expect.stringMatching(/\/agents-skills-plugins\/plugins$/));
            expect(loadPluginsSpy).toHaveBeenCalledTimes(1);

            // P13b: loadPlugins' result is threaded into the conductor build (the one-shot
            // agent it used to feed is gone) — plugins load happens before the conductor is built.
            expect(createConversationConductorSpy).toHaveBeenCalledTimes(1);
            const conductorCallOptions = createConversationConductorSpy.mock.calls[0]?.[0];
            expect(conductorCallOptions.plugins).toEqual([]);
        });
    });

    describe('Session supervisor wiring (#41)', () => {
        test('passes config.session.shutdownTurnWaitMs and shutdownDeadlineMs to the session supervisor, so an operator-configured budget reaches the cross-session shutdown', async () => {
            wireHappyPath(spies, {
                shutdownTurnWaitMs: 5000,
                shutdownDeadlineMs: 30_000,
            });
            const supervisorSpy = spyOn(staticRuntimeModule, 'createSessionSupervisor');
            spies.push(supervisorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(supervisorSpy).toHaveBeenCalledTimes(1);
            expect(supervisorSpy).toHaveBeenCalledWith(expect.objectContaining({
                turnWaitMs: 5000,
                deadlineMs: 30_000,
            }));
        });

        test('supervises the built conversation and perch conductors with their journals; the bot no longer receives journals or the shutdown budget', async () => {
            const { createBotSpy } = wireHappyPath(spies);
            const conversationConductor = { open: mock(async () => ({ sessionId: 'conv', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
            const perchConductor = { open: mock(async () => ({ sessionId: 'perch', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
            spies.push(
                spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: conversationConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                }),
                spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                    conductor: perchConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
                })
            );
            const supervisorSpy = spyOn(staticRuntimeModule, 'createSessionSupervisor');
            spies.push(supervisorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const supervisorParams = supervisorSpy.mock.calls[0][0];
            expect(supervisorParams.conversation?.conductor).toBe(conversationConductor);
            expect(typeof supervisorParams.conversation?.journal.flush).toBe('function');
            expect(supervisorParams.perch?.conductor).toBe(perchConductor);
            expect(typeof supervisorParams.perch?.journal.flush).toBe('function');
            const botOptions = createBotSpy.mock.calls[0]?.[0] as Record<string, unknown>;
            expect('journal' in botOptions).toBe(false);
            expect('perchJournal' in botOptions).toBe(false);
            expect('shutdownTurnWaitMs' in botOptions).toBe(false);
            expect('exit' in botOptions).toBe(false);
        });

        test('app.start() launches startSessions with the bot as host, and opens nothing while the bot is not ready', async () => {
            const { createBotSpy } = wireHappyPath(spies);
            const open = mock(async () => ({ sessionId: 'conv', resumed: false }));
            spies.push(spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: { open, submit: mock(), status: mock(() => ({ sessionId: undefined })), shutdown: mock(async () => undefined) } as unknown as Conductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            }));
            const startSessionsSpy = spyOn(staticRuntimeModule, 'startSessions');
            spies.push(startSessionsSpy);

            const { createApp } = staticIndexModule;
            const app = await createApp();
            expect(startSessionsSpy).not.toHaveBeenCalled();

            await app.start();

            expect(startSessionsSpy).toHaveBeenCalledTimes(1);
            expect(startSessionsSpy.mock.calls[0][0].host).toBe(createBotSpy.mock.results[0]!.value);
            expect(open).not.toHaveBeenCalled();
            await app.stop();
        });

        test('app.start() starts the email listener and wakes it, so the first mail check does not wait for the interval', async () => {
            const { emailListenerStart, emailListenerWake } = wireHappyPath(spies);
            const { createApp } = staticIndexModule;
            const app = await createApp();
            expect(emailListenerStart).not.toHaveBeenCalled();

            await app.start();

            expect(emailListenerStart).toHaveBeenCalledTimes(1);
            expect(emailListenerWake).toHaveBeenCalledTimes(1);
            // A wake before the start does nothing.
            expect(emailListenerStart.mock.invocationCallOrder[0]).toBeLessThan(emailListenerWake.mock.invocationCallOrder[0]);
            expect(mockLogger.info).toHaveBeenCalledWith({ msg: 'Email listener started' });
        });

        test('a repeated app.start() without an intervening stop reuses the lifecycle startSessions chain instead of launching a second one', async () => {
            wireHappyPath(spies);
            const startSessionsSpy = spyOn(staticRuntimeModule, 'startSessions');
            spies.push(
                spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: { open: mock(async () => ({ sessionId: 'conv', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })), shutdown: mock(async () => undefined) } as unknown as Conductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                }),
                startSessionsSpy
            );

            const { createApp } = staticIndexModule;
            const app = await createApp();

            await app.start();
            await app.start();

            expect(startSessionsSpy).toHaveBeenCalledTimes(1);
            await app.stop();
        });

        test('an app.start() after an app.stop() is an error, builds nothing and launches no second startSessions chain', async () => {
            wireHappyPath(spies);
            const startSessionsSpy = spyOn(staticRuntimeModule, 'startSessions');
            spies.push(
                spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: { open: mock(async () => ({ sessionId: 'conv', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })), shutdown: mock(async () => undefined) } as unknown as Conductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                }),
                startSessionsSpy
            );

            const { createApp } = staticIndexModule;
            const app = await createApp();

            await app.start();
            await app.stop();
            await expect(app.start()).rejects.toThrow('a start after a stop');

            expect(startSessionsSpy).toHaveBeenCalledTimes(1);
            expect(openAppDatabase).toHaveBeenCalledTimes(1);
        });
    });

    describe('Conversation conductor build (P9, P13b: the only path)', () => {
        test('createConversationConductor is called once, after the OAuth env write, and its (unopened) conductor is handed to createDiscordBot before it is created', async () => {
            wireHappyPath(spies);

            let oauthTokenAtCallTime: string | undefined;
            const fakeOpen = mock(async () => ({ sessionId: 'sess-1', resumed: false }));
            const fakeConductor = { open: fakeOpen, submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockImplementation(async () => {
                oauthTokenAtCallTime = process.env.CLAUDE_CODE_OAUTH_TOKEN;
                return { conductor: fakeConductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined) };
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(createConversationConductorSpy).toHaveBeenCalledTimes(1);
            expect(oauthTokenAtCallTime).toBe('test-oauth-token-123');
            expect(fakeOpen).not.toHaveBeenCalled();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { conversationConductor?: unknown };
            expect(botOptions.conversationConductor).toBe(fakeConductor);

            const conductorOrder = createConversationConductorSpy.mock.invocationCallOrder[0];
            const botOrder = createBotSpy.mock.invocationCallOrder[0];
            expect(conductorOrder).toBeDefined();
            expect(botOrder).toBeDefined();
            expect(conductorOrder).toBeLessThan(botOrder);
        });
    });

    describe('Perch conductor build (P12, P13b: the only path)', () => {
        function fakeConductor(sessionId: string): Conductor {
            return { open: mock(async () => ({ sessionId, resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
        }

        test('perch enabled: createPerchConductor is called once, AFTER createConversationConductor, and its (unopened) conductor is handed to createDiscordBot as perchConductor', async () => {
            wireHappyPath(spies);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const fakePerch = fakeConductor('perch-sess');
            const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakePerch, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(createPerchConductorSpy).toHaveBeenCalledTimes(1);
            // Both sessions must take their models from config (ISAMBARD_MAIN_MODEL / ISAMBARD_FALLBACK_MODEL).
            const configuredModels = { mainModel: 'configured-main', fallbackModel: 'configured-fallback' };
            expect(createConversationConductorSpy.mock.calls[0]?.[0]).toMatchObject(configuredModels);
            expect(createPerchConductorSpy.mock.calls[0]?.[0]).toMatchObject(configuredModels);
            const conversationOrder = createConversationConductorSpy.mock.invocationCallOrder[0];
            const perchOrder = createPerchConductorSpy.mock.invocationCallOrder[0];
            expect(conversationOrder).toBeDefined();
            expect(perchOrder).toBeDefined();
            expect(conversationOrder).toBeLessThan(perchOrder);

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { perchConductor?: unknown };
            expect(botOptions.perchConductor).toBe(fakePerch);
        });

        test('perch DISABLED (config.perch.enabled: false): createPerchConductor is never called', async () => {
            wireHappyPath(spies, {}, { enabled: false });
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor');
            spies.push(createConversationConductorSpy, createPerchConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(createPerchConductorSpy).not.toHaveBeenCalled();
        });

        test('passes a role-keyed journal/resume store distinct from the conversation conductor\'s own', async () => {
            wireHappyPath(spies);
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            spies.push(createConversationConductorSpy, createPerchConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const conversationJournalArg = createConversationConductorSpy.mock.calls[0]?.[0].journal;
            const perchJournalArg = createPerchConductorSpy.mock.calls[0]?.[0].journal;
            expect(conversationJournalArg).toBeDefined();
            expect(perchJournalArg).toBeDefined();
            expect(perchJournalArg).not.toBe(conversationJournalArg);
        });
    });

    describe('Daily cost ceiling (Q3 / B4)', () => {
        function fakeConductor(sessionId: string): Conductor {
            return { open: mock(async () => ({ sessionId, resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor;
        }

        /**
         * A controllable `LedgerStore` double: `emit` synchronously fires EVERY listener passed to
         * `subscribe`, matching the real store — the composition root subscribes several
         * consumers (the daily cost ceiling and, since session-peers block 5, the quota notes) to
         * the same store, and a single-listener double would silently hide all but the last.
         */
        function fakeLedgerStoreWithEmit(): LedgerStore & { emit: (ledger: Ledger, event: LedgerEvent) => void } {
            const listeners = new Set<(ledger: Ledger, event: LedgerEvent) => void>();
            return {
                get:       mock(() => initialLedger('conversation')),
                dispatch:  mock(() => undefined),
                subscribe: mock((cb: (ledger: Ledger, event: LedgerEvent) => void) => {
                    listeners.add(cb);
                    return () => {
                        listeners.delete(cb);
                    };
                }),
                emit(ledger: Ledger, event: LedgerEvent) {
                    for(const listener of listeners) {
                        listener(ledger, event);
                    }
                },
            };
        }

        /** Any ledger event: the subscribers under test read the ledger, not the event. */
        function anyEvent(): LedgerEvent {
            return { type: 'compaction_failed', at: new Date() };
        }

        test("hands the bot the admin's Discord user id, without which it would refuse every approval click", async () => {
            wireHappyPath(spies);
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            await staticIndexModule.createApp();

            expect(createBotSpy.mock.calls[0]?.[0].adminDiscordUserId).toBe('423276934781468692');
        });

        test('an allowlist that cannot be read stops the start', async () => {
            wireHappyPath(spies);
            const damaged = new Error('damaged contact');
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot');
            // @ts-expect-error - Mocking constructor
            spies.push(createBotSpy, spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: () => {
                    throw damaged;
                },
            })));

            await expect(staticIndexModule.createApp()).rejects.toBe(damaged);

            expect(createBotSpy).not.toHaveBeenCalled();
        });

        test('passes a working isPerchPaused function into createDiscordBot, initially false', async () => {
            wireHappyPath(spies, { dailyCostCeilingUsd: 1, timezone: 'UTC' });
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            expect(typeof botOptions.isPerchPaused).toBe('function');
            expect(botOptions.isPerchPaused!()).toBe(false);
        });

        test('a conversation ledger event crossing dailyCostCeilingUsd pauses isPerchPaused()', async () => {
            wireHappyPath(spies, { dailyCostCeilingUsd: 1, timezone: 'UTC' });
            const conversationLedgerStore = fakeLedgerStoreWithEmit();
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: conversationLedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            // The very first record() for a store baselines rather than booking its prior spend
            // (cost-ceiling.ts's own doc) — emit a $0 baseline event first, matching production
            // (the ledger starts at $0 when the ceiling subscribes at boot), then the delta that
            // actually crosses the ceiling.
            conversationLedgerStore.emit({ ...initialLedger('conversation'), cost: { cumulativeUsd: 0 } }, anyEvent());
            conversationLedgerStore.emit({ ...initialLedger('conversation'), cost: { cumulativeUsd: 2 } }, anyEvent());

            expect(botOptions.isPerchPaused!()).toBe(true);
        });

        test('a perch ledger event crossing dailyCostCeilingUsd also pauses isPerchPaused() — the shared ceiling folds both stores', async () => {
            wireHappyPath(spies, { dailyCostCeilingUsd: 1, timezone: 'UTC' });
            const perchLedgerStore = fakeLedgerStoreWithEmit();
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: perchLedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createPerchConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            perchLedgerStore.emit({ ...initialLedger('perch'), cost: { cumulativeUsd: 0 } }, anyEvent());
            perchLedgerStore.emit({ ...initialLedger('perch'), cost: { cumulativeUsd: 2 } }, anyEvent());

            expect(botOptions.isPerchPaused!()).toBe(true);
        });

        test('dailyCostCeilingUsd left undefined: isPerchPaused() stays false regardless of ledger spend', async () => {
            wireHappyPath(spies);
            const conversationLedgerStore = fakeLedgerStoreWithEmit();
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: conversationLedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            conversationLedgerStore.emit({ ...initialLedger('conversation'), cost: { cumulativeUsd: 1000 } }, anyEvent());

            expect(botOptions.isPerchPaused!()).toBe(false);
        });

        test('restores a previously-persisted paused snapshot from the conversation journal at boot, before any ledger event', async () => {
            wireHappyPath(spies, { dailyCostCeilingUsd: 1, timezone: 'UTC' });
            const db = createTestDatabase();
            await new staticStorageModule.SessionJournalBackend(db).append('conversation', {
                at: new Date('2026-09-05T00:00:00.000Z'), type: 'cost_ceiling_snapshot', dateKey: '2026-09-05', totalUsd: 5, paused: true,
            });
            openAppDatabase.mockImplementationOnce((path) => {
                expect(path).toBe(TEST_APP_DB_PATH);
                return db;
            });
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createConversationConductorSpy, createBotSpy);

            // Fixes "now" inside the restored snapshot's own local day so the boot-time
            // rollover check does not immediately clear it as stale.
            const fixedNow = new Date('2026-09-05T12:00:00.000Z');
            jest.setSystemTime(fixedNow);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
            expect(botOptions.isPerchPaused!()).toBe(true);
        });

        test('a boot-time journal read failure is logged and tolerated, never blocking startup', async () => {
            wireHappyPath(spies, { dailyCostCeilingUsd: 1, timezone: 'UTC' });
            const journalReadError = new Error('SQLite journal read failed');
            spies.push(spyOn(staticStorageModule.SessionJournalBackend.prototype, 'readSince').mockRejectedValue(journalReadError));
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const { createApp } = staticIndexModule;

            await expect(createApp()).resolves.toBeDefined();
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }), expect.any(String));
        });

        // Session-peers block 5: the quota ceiling rides the SAME isPerchPaused predicate, so the
        // perch scheduler's skip and presence's paused marker need no new plumbing.
        describe('Quota ceiling (session-peers block 5)', () => {
            const RESETS_AT = new Date('2026-09-09T22:30:00.000Z');

            /** A ledger carrying one five-hour quota reading, as a `rate_limit_event` would leave it. */
            function ledgerAtFiveHour(role: 'conversation' | 'perch', utilization: number): Ledger {
                const observedAt = new Date('2026-09-09T20:00:00.000Z');
                return {
                    ...initialLedger(role),
                    quota: { fiveHour: { utilization, resetsAt: RESETS_AT, observedAt } },
                };
            }

            test('a five-hour window at agent.quota.perchPauseAtPercent pauses isPerchPaused(), with no daily cost ceiling configured at all', async () => {
                wireHappyPath(spies, { dailyCostCeilingUsd: undefined, timezone: 'UTC' });
                const conversationLedgerStore = fakeLedgerStoreWithEmit();
                const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: fakeConductor('conv-sess'), ledgerStore: conversationLedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                });
                const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                    start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
                });
                spies.push(createConversationConductorSpy, createBotSpy);

                const { createApp } = staticIndexModule;
                await createApp();

                const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
                conversationLedgerStore.emit(ledgerAtFiveHour('conversation', 89), anyEvent());
                expect(botOptions.isPerchPaused!()).toBe(false);

                conversationLedgerStore.emit(ledgerAtFiveHour('conversation', 90), anyEvent());
                expect(botOptions.isPerchPaused!()).toBe(true);
            });

            test('the perch ledger feeds the same quota ceiling', async () => {
                wireHappyPath(spies, { dailyCostCeilingUsd: undefined, timezone: 'UTC' });
                const perchLedgerStore = fakeLedgerStoreWithEmit();
                const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                });
                const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                    conductor: fakeConductor('perch-sess'), ledgerStore: perchLedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: mock(() => undefined), slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
                });
                const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                    start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
                });
                spies.push(createConversationConductorSpy, createPerchConductorSpy, createBotSpy);

                const { createApp } = staticIndexModule;
                await createApp();

                const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { isPerchPaused?: () => boolean };
                perchLedgerStore.emit(ledgerAtFiveHour('perch', 95), anyEvent());

                expect(botOptions.isPerchPaused!()).toBe(true);
            });

            test('sends no credential to the provider report when no gateway token is configured', async () => {
                wireHappyPath(spies, { timezone: 'UTC' });
                const ambienceSpy = spyOn(staticSessionsModule, 'createSessionAmbience');
                spies.push(ambienceSpy);

                const { createApp } = staticIndexModule;
                await createApp();

                const quota = ambienceSpy.mock.calls[0]?.[0].quota;
                expect(quota.headers?.()).toEqual({});
            });

            test('the shared quota poller\'s recurring timer is armed by app.start() and cancelled by app.stop()', async () => {
                // Without this the configured agent.quota.pollIntervalMs is dead config and an
                // idle process never notices quota Craig's own sessions spent.
                wireHappyPath(spies, { timezone: 'UTC' });
                const pollerStart = mock(() => undefined);
                const pollerStop = mock(() => undefined);
                spies.push(
                    spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                        conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                    }),
                    spyOn(staticSessionsModule, 'createSessionAmbience').mockImplementation(ambienceParams => ({
                        ...realCreateSessionAmbience(ambienceParams),
                        quotaPoller: { start: pollerStart, stop: pollerStop, noteResult: mock(() => undefined), poll: mock(async () => undefined) },
                    }))
                );

                const { createApp } = staticIndexModule;
                const app = await createApp();
                expect(pollerStart).not.toHaveBeenCalled();

                await app.start();
                expect(pollerStart).toHaveBeenCalledTimes(1);
                expect(pollerStop).not.toHaveBeenCalled();

                await app.stop();
                expect(pollerStop).toHaveBeenCalledTimes(1);
            });

            test('createQuotaNotes is built from config.agent.quota and the shared notification bridge\'s notify', async () => {
                wireHappyPath(spies, { timezone: 'UTC' });
                const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: fakeConductor('conv-sess'), ledgerStore: fakeLedgerStoreWithEmit(), contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                });
                const createQuotaNotesSpy = spyOn(staticAgentIndexModule, 'createQuotaNotes');
                spies.push(createConversationConductorSpy, createQuotaNotesSpy);

                const { createApp } = staticIndexModule;
                await createApp();

                expect(createQuotaNotesSpy).toHaveBeenCalledTimes(1);
                const [notesParams] = createQuotaNotesSpy.mock.calls[0];
                expect(notesParams.notifyAtPercents).toEqual([75, 90]);
                expect(notesParams.perchPauseAtPercent).toBe(90);
                expect(typeof notesParams.notify).toBe('function');
            });
        });
    });

    describe('Notification bridge composition (Q5 / plan amendment B1)', () => {
        function fakeConductor(sessionId: string): Conductor & { submit: ReturnType<typeof mock>, appendWithoutTurn: ReturnType<typeof mock> } {
            return {
                open:              mock(async () => ({ sessionId, resumed: false })),
                submit:            mock(async () => ({})),
                appendWithoutTurn: mock(() => undefined),
                // lifecycle 'open' — these tests model a conductor whose open() has already
                // resolved; the "attached but cannot accept work" cases have their own dedicated
                // coverage in notification-bridge.test.ts.
                status:            mock(() => ({ sessionId: undefined, lifecycle: 'open' })),
            } as unknown as Conductor & { submit: ReturnType<typeof mock>, appendWithoutTurn: ReturnType<typeof mock> };
        }

        test('is constructed before setupEmail and before createConversationConductor', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => realCreateNotificationBridge(bridgeParams)
            );
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createBridgeSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const bridgeOrder = createBridgeSpy.mock.invocationCallOrder[0];
            const emailOrder = emailSetupSpy.mock.invocationCallOrder[0];
            const conductorOrder = createConversationConductorSpy.mock.invocationCallOrder[0];
            expect(bridgeOrder).toBeDefined();
            expect(emailOrder).toBeDefined();
            expect(conductorOrder).toBeDefined();
            expect(bridgeOrder).toBeLessThan(emailOrder);
            expect(bridgeOrder).toBeLessThan(conductorOrder);
        });

        test('threads notificationBridge.notify into setupEmail and the approval presenter into replay (#160)', async () => {
            let capturedBridge: NotificationBridge | undefined;
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => {
                    const bridge = realCreateNotificationBridge(bridgeParams);
                    capturedBridge = bridge;
                    return bridge;
                }
            );
            const { emailSetupSpy } = wireHappyPath(spies);
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const createReplaySpy = spyOn(staticDiscordIndexModule, 'createOutboxReplayDeliverFn');
            spies.push(createBridgeSpy, createConversationConductorSpy, createReplaySpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(capturedBridge).toBeDefined();
            const emailOptions = emailSetupSpy.mock.calls[0]?.[0] as { notify?: NotifyFn };
            expect(emailOptions.notify).toBe(capturedBridge!.notify);
            expect(emailOptions).toMatchObject({ personAllowlist: expect.any(Object), approvedActions: expect.any(Object), approvedActionReader: expect.any(Object) });
            expect(emailOptions).not.toHaveProperty('docClient');
            expect(emailOptions).not.toHaveProperty('tableName');
            const emailSetup = await emailSetupSpy.mock.results[0].value;
            expect(createReplaySpy.mock.calls[0][0].emailApprovalCards).toBe(emailSetup.approvalCards);
        });

        test('threads operationalStateStore, healthRegistry, and notificationBridge.notify into setupBsky\'s options (Q8)', async () => {
            let capturedBridge: NotificationBridge | undefined;
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => {
                    const bridge = realCreateNotificationBridge(bridgeParams);
                    capturedBridge = bridge;
                    return bridge;
                }
            );
            const { bskySetupSpy } = wireHappyPath(spies, {}, {}, true);
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            const operationalStateStore = { read: mock(), put: mock(), listByOwner: mock() } as unknown as OperationalStateStore;
            // @ts-expect-error - Mocking constructor
            const storeBackendSpy = spyOn(staticOperationalStateModule, 'OperationalStateBackend').mockImplementation(() => operationalStateStore);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            spies.push(createBridgeSpy, createConversationConductorSpy, storeBackendSpy, createMcpSharedDepsSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(capturedBridge).toBeDefined();
            const bskyOptions = bskySetupSpy!.mock.calls[0]?.[0] as Parameters<typeof staticBskySetupModule.setupBsky>[0];
            expect(bskyOptions.db).toBe(openAppDatabase.mock.results[0].value as ReturnType<typeof createTestDatabase>);
            expect(bskyOptions).not.toHaveProperty('docClient');
            expect(bskyOptions).not.toHaveProperty('tableName');
            expect(bskyOptions.notify).toBe(capturedBridge!.notify);
            expect(bskyOptions.operationalStateStore).toBe(operationalStateStore);
            expect(bskyOptions.healthRegistry).toBeDefined();
            // The same store reaches the Discord inbox checkpoint manager and the MCP shared deps.
            const checkpointManagerSpy = staticCheckpointModule.CheckpointManager as unknown as ReturnType<typeof spyOn>;
            expect(checkpointManagerSpy.mock.calls[0]?.[0]).toEqual({ store: operationalStateStore });
            expect(createMcpSharedDepsSpy.mock.calls[0]?.[0].operationalStateStore).toBe(operationalStateStore);
        });

        test('bsky present, email absent: safety rails are built and Bluesky stays enabled', async () => {
            const { bskySetupSpy, emailSetupSpy, createBotSpy } = wireHappyPath(spies, {}, {}, true, false);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createMcpSharedDepsSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            expect(emailSetupSpy).not.toHaveBeenCalled();
            expect(bskySetupSpy).toHaveBeenCalledTimes(1);
            const bskyOptions = bskySetupSpy!.mock.calls[0]?.[0] as { adminDiscordChannelId?: unknown };
            expect(bskyOptions.adminDiscordChannelId).toBe(ADMIN_REVIEW_CHANNEL_ID);
            expect(mockLogger.warn).not.toHaveBeenCalledWith({ msg: 'Bluesky client available but safety rails not configured — disabling Bluesky writes for this session' });

            expect(createMcpSharedDepsSpy).toHaveBeenCalledTimes(1);
            const mcpOptions = createMcpSharedDepsSpy.mock.calls[0][0];
            expect(mcpOptions.bskyClient).toBeDefined();
            expect(mcpOptions.discordCapability).toBeInstanceOf(DiscordCapabilityImpl);
            expect(mcpOptions.contacts?.backend).toBeDefined();
            expect(mcpOptions.contacts?.sendApprovalRequest).toEqual(expect.any(Function));

            const botOptions = createBotSpy.mock.calls[0]?.[0] as { adminReviewChannelId?: unknown };
            expect(botOptions.adminReviewChannelId).toBe(ADMIN_REVIEW_CHANNEL_ID);
        });

        test('a queued Discord send wakes the outbox drainer and logs a failed drain', async () => {
            wireHappyPath(spies);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            const drainFailure = new Error('dequeue failed');
            const drain = mock(async () => {
                throw drainFailure;
            });
            const createOutboxDrainerSpy = spyOn(staticServicesModule, 'createOutboxDrainer').mockReturnValue({ drain, stop: mock(async () => undefined) });
            spies.push(createMcpSharedDepsSpy, createOutboxDrainerSpy);
            await staticIndexModule.createApp();

            const capability = createMcpSharedDepsSpy.mock.calls[0]?.[0].discordCapability as unknown as { deps: { onQueued: () => void } };
            capability.deps.onQueued();
            await Promise.resolve();
            await Promise.resolve();

            expect(drain).toHaveBeenCalledTimes(1);
            expect(drain).toHaveBeenCalledWith('discord');
            expect(mockLogger.error).toHaveBeenCalledWith({ error: drainFailure }, 'Outbox drain after a queued Discord send failed');
        });

        test('recordAccess callback delegates state touches to storage backend', async () => {
            const { recordMemoryAccess } = wireHappyPath(spies);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            spies.push(createMcpSharedDepsSpy);
            await staticIndexModule.createApp();
            const recordAccess = createMcpSharedDepsSpy.mock.calls[0][0].recordAccess!;
            const path = createMemoryPath('/state/access.md');
            await recordAccess([path]);
            expect(recordMemoryAccess).toHaveBeenCalledTimes(1);
            expect(recordMemoryAccess.mock.calls[0][0]).toEqual([path]);
            expect(recordMemoryAccess.mock.calls[0][1]).toBeInstanceOf(Date);
        });

        test('email absent: contact approval requests post to the top-level admin review channel', async () => {
            wireHappyPath(spies, {}, {}, false, false);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            const sendToChannelSpy = spyOn(DiscordCapabilityImpl.prototype, 'sendToChannel').mockResolvedValue({ status: 'sent' });
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createMcpSharedDepsSpy, sendToChannelSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const sendApprovalRequest = createMcpSharedDepsSpy.mock.calls[0][0].contacts!.sendApprovalRequest;
            await sendApprovalRequest({ action: 'create', displayName: 'Alice', addIdentifiers: [{ platform: 'email', value: 'alice@example.com' }] });

            expect(sendToChannelSpy).toHaveBeenCalledTimes(1);
            const [channelId, , sendOptions] = sendToChannelSpy.mock.calls[0];
            expect(channelId).toBe(ADMIN_REVIEW_CHANNEL_ID);
            expect(sendOptions).toEqual({ priority: 'high', type: 'contact_approval' });
        });

        test('a contact approval request that was not sent fails and leaves no pending request', async () => {
            wireHappyPath(spies, {}, {}, false, false);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            const sendToChannelSpy = spyOn(DiscordCapabilityImpl.prototype, 'sendToChannel').mockResolvedValue({ status: 'unavailable' });
            const storeSpy = spyOn(ContactApprovalHandler.prototype, 'storePendingRequest');
            const discardSpy = spyOn(ContactApprovalHandler.prototype, 'discardPendingRequest');
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createMcpSharedDepsSpy, sendToChannelSpy, storeSpy, discardSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const sendApprovalRequest = createMcpSharedDepsSpy.mock.calls[0][0].contacts!.sendApprovalRequest;
            await expect(sendApprovalRequest({ action: 'create', displayName: 'Alice', addIdentifiers: [] })).rejects.toThrow(`Discord channel not accessible: ${ADMIN_REVIEW_CHANNEL_ID}`);

            expect(storeSpy).toHaveBeenCalledTimes(1);
            expect(discardSpy.mock.calls).toEqual([[storeSpy.mock.calls[0][0]]]);
        });

        test('a contact approval request with notes too long for its card is posted, and stored in full', async () => {
            wireHappyPath(spies, {}, {}, false, false);
            const createMcpSharedDepsSpy = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            const sendToChannelSpy = spyOn(DiscordCapabilityImpl.prototype, 'sendToChannel').mockResolvedValue({ status: 'sent' });
            const storeSpy = spyOn(ContactApprovalHandler.prototype, 'storePendingRequest');
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createMcpSharedDepsSpy, sendToChannelSpy, storeSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const sendApprovalRequest = createMcpSharedDepsSpy.mock.calls[0][0].contacts!.sendApprovalRequest;
            // Discord allows 1024 characters in an embed field; the card shortens the notes, the request does not.
            const details = { action: 'create' as const, displayName: 'Alice', addIdentifiers: [], notes: 'n'.repeat(1025) };
            await sendApprovalRequest(details);

            expect(storeSpy.mock.calls).toEqual([[expect.any(String), details]]);
            expect(sendToChannelSpy).toHaveBeenCalledTimes(1);
        });

        test('threads the top-level admin review channel into setupEmail\'s options', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const emailOptions = emailSetupSpy.mock.calls[0]?.[0] as { adminDiscordChannelId?: unknown };
            expect(emailOptions.adminDiscordChannelId).toBe(ADMIN_REVIEW_CHANNEL_ID);
        });

        test('starts the draft preview from the email config over the WildDuck client and threads its URL builder into setupEmail (#158)', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            spies.push(spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            }));
            const previewUrlFor = (uid: number, token: string): string => `https://mac.ts.net/d/${uid}/${token}`;
            const startPreviewSpy = spyOn(staticWildDuckClientModule, 'startDraftPreview').mockReturnValue({ urlFor: previewUrlFor, inboundUrlFor: () => undefined, ready: Promise.resolve(true) });
            spies.push(startPreviewSpy);
            const boundedRun = mock(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
            spies.push(spyOn(staticWildDuckClientModule, 'createBoundedRunner').mockReturnValue(boundedRun));

            await staticIndexModule.createApp();

            const [previewConfig, deps] = startPreviewSpy.mock.calls[0];
            expect(previewConfig).toBeUndefined();
            expect(deps.wildDuckClient).toBeDefined();
            expect(typeof deps.serve).toBe('function');
            expect(typeof deps.registerCleanup).toBe('function');
            expect(deps.tailscale.run).toBe(boundedRun);
            expect(typeof deps.tailscale.which).toBe('function');
            expect(typeof deps.tailscale.fileExists).toBe('function');
            expect(deps.tailscale.timeoutMs).toBe(5000);
            const emailOptions = emailSetupSpy.mock.calls[0]?.[0] as { wildDuckClient?: unknown, previewUrlFor?: unknown };
            expect(emailOptions.previewUrlFor).toBe(previewUrlFor);
            expect(emailOptions.wildDuckClient).toBe(deps.wildDuckClient);
        });

        test('threads the inbound preview URL builder into setupEmail beside the draft one (#158)', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            const inboundUrlFor = (folder: string, uid: number, token: string): string => `https://mac.ts.net/i/${folder}/${uid}/${token}`;
            spies.push(
                spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                }),
                spyOn(staticWildDuckClientModule, 'startDraftPreview').mockReturnValue({ urlFor: () => undefined, inboundUrlFor, ready: Promise.resolve(true) })
            );

            await staticIndexModule.createApp();

            const emailOptions = emailSetupSpy.mock.calls[0]?.[0] as { inboundPreviewUrlFor?: unknown };
            expect(emailOptions.inboundPreviewUrlFor).toBe(inboundUrlFor);
        });

        test('hands setupEmail no inbound preview URL builder when the preview is off (#158)', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            spies.push(
                spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                    conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
                }),
                spyOn(staticWildDuckClientModule, 'startDraftPreview').mockReturnValue(undefined)
            );

            await staticIndexModule.createApp();

            expect(emailSetupSpy.mock.calls[0]?.[0]).toHaveProperty('inboundPreviewUrlFor', undefined);
        });

        test('hands setupEmail no preview URL builder when the draft preview is off or failed to bind (#158)', async () => {
            const { emailSetupSpy } = wireHappyPath(spies);
            spies.push(spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            }));
            const startPreviewSpy = spyOn(staticWildDuckClientModule, 'startDraftPreview').mockReturnValue(undefined);
            spies.push(startPreviewSpy);

            await staticIndexModule.createApp();

            expect(startPreviewSpy).toHaveBeenCalledTimes(1);
            const emailOptions = emailSetupSpy.mock.calls[0]?.[0] as Record<string, unknown>;
            expect(emailOptions).toHaveProperty('previewUrlFor', undefined);
        });

        test('starts the dmPoller during app.start() and stops it during app.stop() (Q8)', async () => {
            const { dmPollerStart, dmPollerStop, createBotSpy } = wireHappyPath(spies, {}, {}, true);
            const tick = Promise.withResolvers<void>();
            const send = Promise.withResolvers<void>();
            const interaction = Promise.withResolvers<void>();
            const mcpSharedDeps = spyOn(staticMcpServersModule, 'createMcpSharedDeps');
            spies.push(mcpSharedDeps);
            const stoppingSends = spyOn(DiscordCapabilityImpl.prototype, 'stop').mockReturnValue(send.promise);
            const supervisor = spyOn(staticRuntimeModule, 'createSessionSupervisor');
            spies.push(stoppingSends, supervisor);
            dmPollerStop.mockReturnValue(tick.promise);
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            const app = await createApp();
            expect(dmPollerStart).not.toHaveBeenCalled();

            await app.start();
            expect(dmPollerStart).toHaveBeenCalledTimes(1);
            expect(dmPollerStop).not.toHaveBeenCalled();

            const db = openAppDatabase.mock.results[0].value as ReturnType<typeof createTestDatabase>;
            const close = spyOn(db, 'close');
            spies.push(close);
            const options = createBotSpy.mock.calls[0][0] as staticDiscordModule.DiscordBotOptions;
            const host = createBotSpy.mock.results[0].value as staticDiscordModule.DiscordBot;
            host.stop = mock(async () => {
                options.producerDrain?.begin(interaction.promise);
                await options.producerDrain?.finish();
            });
            // A turn that shutdown still waits for can send directly until the producer join.
            const { verifiedSender } = mcpSharedDeps.mock.calls[0][0];
            const sent = { id: 'sent' } as Message;
            const sendDirectly = async (): Promise<Message> => verifiedSender.sendMessage({} as TextChannel, 'iztoken', async () => sent);
            const stopHost = host.stop;
            host.stop = mock(async () => {
                await expect(sendDirectly()).resolves.toBe(sent);
                await stopHost();
            });
            const stopping = app.stop();
            async function settle(): Promise<void> {
                for(let turn = 0; turn < 100; turn++) {
                    // eslint-disable-next-line no-await-in-loop -- advance the shutdown chain to its next blocked join
                    await Promise.resolve();
                }
            }
            try {
                await settle();
                expect(dmPollerStop).toHaveBeenCalledTimes(1);
                expect(options.producerDrain).toBeDefined();
                expect(options.producerDrain?.finish).toBe(supervisor.mock.calls[0][0].joinProducers);
                expect(stoppingSends).toHaveBeenCalledTimes(1);
                await expect(sendDirectly()).rejects.toThrow('shutting down');
                expect(close).not.toHaveBeenCalled();
                interaction.resolve();
                send.resolve();
                await settle();
                expect(close).not.toHaveBeenCalled();
            } finally {
                interaction.resolve();
                send.resolve();
                tick.resolve();
            }
            await stopping;
            expect(close).toHaveBeenCalledTimes(1);
        });

        test('notify() called while createConversationConductor is still resolving is a safe no-op; once attached (after resolution) it reaches the real conductor via the createDiscordBot options', async () => {
            wireHappyPath(spies);
            let capturedBridge: NotificationBridge | undefined;
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => {
                    const bridge = realCreateNotificationBridge(bridgeParams);
                    capturedBridge = bridge;
                    return bridge;
                }
            );
            const conductor = fakeConductor('conv-sess');
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockImplementation(async () => {
                // The bridge is constructed before this call (per B1) but attachConductor only
                // runs after this promise resolves — a notify() here must be a safe no-op.
                capturedBridge?.notify({ source: 'mid-boot', text: 'mid-boot text', wake: true, key: 'mid-boot-key' });
                return { conductor, ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined) };
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            const supervisor = spyOn(staticRuntimeModule, 'createSessionSupervisor');
            const discardReporter = spyOn(staticDiscordIndexModule, 'createOutboxDiscardReporter');
            const createDrainer = spyOn(staticServicesModule, 'createOutboxDrainer');
            const outcomeDelivery = spyOn(staticDiscordIndexModule, 'createApprovedActionOutcomeDelivery');
            spies.push(createBridgeSpy, createConversationConductorSpy, createBotSpy, supervisor, discardReporter, createDrainer, outcomeDelivery);

            const { createApp } = staticIndexModule;
            await createApp();

            // Mid-boot notify() (before attachConductor ran) never reached the conductor.
            expect(conductor.submit).not.toHaveBeenCalled();

            // The bridge's notify is threaded through createDiscordBot's options...
            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as { notify?: NotifyFn };
            expect(typeof botOptions.notify).toBe('function');

            // ...and, now that the conductor has resolved and been attached, reaches it for real.
            botOptions.notify!({ source: 'post-boot', text: 'post-boot text', wake: true, key: 'post-boot-key' });
            expect(conductor.submit).toHaveBeenCalledTimes(1);
            expect(conductor.submit.mock.calls[0]?.[1]).toEqual({ priority: 'normal' });

            const db = openAppDatabase.mock.results[0].value as ReturnType<typeof createTestDatabase>;
            // Both producers must commit a row, even before the supervisor starts replay.
            const id = 'aaaaaaaa-1111-4222-8333-444444444444';
            const createdAt = '2026-09-25T12:00:00.000Z';
            const item: staticServicesModule.OutboxItem = {
                id,
                createdAt,
                type:        'agent_response',
                service:     'discord',
                destination: ADMIN_REVIEW_CHANNEL_ID,
                payload:     { text: 'queued' },
                priority:    'high',
                dedupeKey:   'queued',
                progress:    { attemptCount: 1 },
                epoch:       1,
            };
            const action: staticServicesModule.ApprovedOutboundAction = {
                id,
                createdAt,
                firstClaimedAt:       createdAt,
                updatedAt:            createdAt,
                state:                'executed',
                type:                 'email_send',
                params:               { uid: 42 },
                approvalCard:         { channelId: '111', messageId: '222' },
                outcomeReportPending: true,
            };
            await new staticServicesModule.OutboxBackend(db).enqueue(item);
            await new staticServicesModule.ApprovedOutboundActionBackend(db).create(action);
            jest.setSystemTime(new Date('2026-09-25T12:34:00Z'));
            const discard = discardReporter.mock.calls[0][0];
            const { queueOutcome } = outcomeDelivery.mock.calls[0][0];
            discard(item, { source: 'discord-outbox', key: id, text: 'saved notice', wake: true }, 'permanent_error');
            expect(db.query("SELECT json_extract(notice, '$.text') FROM pending_notices").values()).toEqual([['saved notice']]);
            // Expiry reports through the same store, and the backend the drainer's batches are held in.
            const { outboxBackend } = createDrainer.mock.calls[0][0];
            const expired = { ...item, ttl: staticStorageModule.createEpochSeconds(1) };
            await outboxBackend.enqueue(expired);
            expect(outboxBackend.deleteExpired(staticStorageModule.createEpochSeconds(1))).toBe(1);
            expect(db.query("SELECT json_extract(notice, '$.text') FROM pending_notices ORDER BY id DESC LIMIT 1").values()).toEqual([[expect.stringContaining('it expired 24 hours after it was queued or last tried')]]);
            db.run('DELETE FROM pending_notices WHERE id = (SELECT max(id) FROM pending_notices)');
            queueOutcome(action, { source: 'email-approval', key: id, text: 'saved outcome', wake: true });
            expect(db.query("SELECT json_extract(notice, '$.text') FROM pending_notices ORDER BY id").values()).toEqual([['saved notice'], ['saved outcome']]);
            jest.setSystemTime(new Date('2026-10-25T01:00:00Z'));
            supervisor.mock.calls[0][0].replayNotices!();
            expect(conductor.submit).toHaveBeenCalledTimes(3);
            expect(conductor.submit.mock.calls[1][0].text).toContain('saved notice');
            expect(conductor.submit.mock.calls[2][0].text).toContain('[NOTIFICATION · email-approval · 2026-09-25 12:34 UTC]');
            expect(conductor.submit.mock.calls[2][0].text).toContain('saved outcome');
        });

        test('app.stop() detaches the notification bridge from the conductor', async () => {
            wireHappyPath(spies);
            let attachSpy: ReturnType<typeof spyOn>;
            let detachSpy: ReturnType<typeof spyOn>;
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => {
                    const bridge = realCreateNotificationBridge(bridgeParams);
                    attachSpy = spyOn(bridge, 'attachConductor');
                    detachSpy = spyOn(bridge, 'detach');
                    return bridge;
                }
            );
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createBridgeSpy, createConversationConductorSpy);

            const { createApp } = staticIndexModule;
            const app = await createApp();

            expect(attachSpy).toHaveBeenCalledTimes(1);
            expect(detachSpy).not.toHaveBeenCalled();

            await app.stop();

            expect(detachSpy).toHaveBeenCalledTimes(1);
        });

        test('R2: threads notificationBridge, and both conductors\' own setWakeTurnDelivery, into createDiscordBot\'s options', async () => {
            wireHappyPath(spies);
            const conversationSetWakeTurnDelivery = mock(() => undefined);
            const perchSetWakeTurnDelivery = mock(() => undefined);
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => realCreateNotificationBridge(bridgeParams)
            );
            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor: fakeConductor('conv-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, contextPolicy: {} as ContextPolicy, compactionTelemetry: {} as CompactionTelemetry, bootLostTasks: [], setWakeTurnDelivery: conversationSetWakeTurnDelivery,
            });
            const createPerchConductorSpy = spyOn(staticSessionsModule, 'createPerchConductor').mockResolvedValue({
                conductor: fakeConductor('perch-sess'), ledgerStore: { subscribe: mock(() => () => undefined) } as unknown as LedgerStore, compactionTelemetry: {} as CompactionTelemetry, setWakeTurnDelivery: perchSetWakeTurnDelivery, slotHooks: { onSlotStart: () => undefined, onSlotEnd: () => undefined },
            });
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start: mock(async () => undefined), stop: mock(async () => undefined), triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBridgeSpy, createConversationConductorSpy, createPerchConductorSpy, createBotSpy);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0] as unknown as {
                notificationBridge?:       { attachReplyDelivery: (fn: unknown) => void }
                setWakeTurnDelivery?:      typeof conversationSetWakeTurnDelivery
                setPerchWakeTurnDelivery?: typeof perchSetWakeTurnDelivery
            };
            expect(botOptions.notificationBridge).toBe(createBridgeSpy.mock.results[0]?.value as typeof botOptions.notificationBridge);
            expect(botOptions.setWakeTurnDelivery).toBe(conversationSetWakeTurnDelivery);
            expect(botOptions.setPerchWakeTurnDelivery).toBe(perchSetWakeTurnDelivery);
        });
    });

    describe('Health-outage notification source (Q6)', () => {
        test('subscribes exactly once to healthRegistry with a listener built from the real predicate, coalescer, and bridge notify; unsubscribes on stop()', async () => {
            wireHappyPath(spies);
            let capturedBridge: NotificationBridge | undefined;
            const createBridgeSpy = spyOn(staticAgentIndexModule, 'createNotificationBridge').mockImplementation(
                (bridgeParams: Parameters<typeof realCreateNotificationBridge>[0]) => {
                    const bridge = realCreateNotificationBridge(bridgeParams);
                    capturedBridge = bridge;
                    return bridge;
                }
            );

            const coalescerReturns: ReturnType<typeof realCreateHealthOutageCoalescer>[] = [];
            const createCoalescerSpy = spyOn(staticAgentIndexModule, 'createHealthOutageCoalescer').mockImplementation(
                (coalescerParams: Parameters<typeof realCreateHealthOutageCoalescer>[0]) => {
                    const coalescer = realCreateHealthOutageCoalescer(coalescerParams);
                    coalescerReturns.push(coalescer);
                    return coalescer;
                }
            );

            const listenerReturns: HealthChangeListener[] = [];
            const createListenerSpy = spyOn(staticAgentIndexModule, 'createHealthNotificationListener').mockImplementation(
                (listenerParams: Parameters<typeof realCreateHealthNotificationListener>[0]) => {
                    const listener = realCreateHealthNotificationListener(listenerParams);
                    listenerReturns.push(listener);
                    return listener;
                }
            );

            const subscribedListeners: HealthChangeListener[] = [];
            const subscriptionUnsubscribes: ReturnType<typeof mock>[] = [];
            const subscribeSpy = spyOn(staticServicesModule.ServiceHealthRegistryImpl.prototype, 'subscribe').mockImplementation(
                (listener: HealthChangeListener) => {
                    subscribedListeners.push(listener);
                    const unsubscribe = mock(() => undefined);
                    subscriptionUnsubscribes.push(unsubscribe);
                    return unsubscribe;
                }
            );

            spies.push(createBridgeSpy, createCoalescerSpy, createListenerSpy, subscribeSpy);

            const { createApp } = staticIndexModule;
            const app = await createApp();

            // The coalescer is constructed exactly once, from systemClock and the bridge's own
            // notify function (plan amendments B1-B2) — not a hand-rolled closure.
            expect(createCoalescerSpy).toHaveBeenCalledTimes(1);
            // toMatchObject ignores function-valued expectations, so each member is pinned by reference.
            const coalescerParams = createCoalescerSpy.mock.calls[0]?.[0];
            expect(coalescerParams.clock).toBe(systemClock);
            expect(coalescerParams.notify).toBe(capturedBridge!.notify);

            // The listener is built from the real (unmocked) shouldNotifyHealthChange predicate,
            // the coalescer just constructed, and the bridge's notify — never a hand-rolled
            // closure over the conductor.
            expect(createListenerSpy).toHaveBeenCalledTimes(1);
            const listenerParams = createListenerSpy.mock.calls[0]?.[0];
            expect(listenerParams.shouldNotifyHealthChange).toBe(shouldNotifyHealthChange);
            expect(listenerParams.notify).toBe(capturedBridge!.notify);
            expect(listenerParams.coalescer).toBe(coalescerReturns[0]);

            // Subscribed exactly once, at the same unconditional composition-root scope as
            // unsubscribeOutboxDrain/unsubscribeSagaRetry.
            const ourListener = listenerReturns[0];
            const subscriptionIndex = subscribedListeners.indexOf(ourListener);
            expect(subscribedListeners.filter(listener => listener === ourListener)).toHaveLength(1);

            const unsubscribeHealthNotifications = subscriptionUnsubscribes[subscriptionIndex];
            expect(unsubscribeHealthNotifications).not.toHaveBeenCalled();

            await app.stop();

            expect(unsubscribeHealthNotifications).toHaveBeenCalledTimes(1);
        });
    });

    describe('Approved outbound action retry wiring', () => {
        test('a service that comes online wakes the executor, and no other change does', async () => {
            wireHappyPath(spies);
            const listeners: HealthChangeListener[] = [];
            spies.push(spyOn(staticServicesModule.ServiceHealthRegistryImpl.prototype, 'subscribe').mockImplementation(
                (listener: HealthChangeListener) => {
                    listeners.push(listener);
                    return () => undefined;
                }
            ));
            const wake = mock(() => undefined);
            spies.push(spyOn(staticServicesModule, 'createApprovedOutboundActionExecutor')
                .mockReturnValue({ start: mock(), stop: mock(async () => undefined), wake, executeOnce: mock() }));

            await staticIndexModule.createApp();

            const change = { service: 'email', previousState: 'offline', epoch: 1, timestamp: new Date('2026-09-12T00:00:00.000Z') } as const;
            for(const listener of listeners) {
                listener({ ...change, newState: 'recovering' });
            }
            expect(wake).not.toHaveBeenCalled();

            for(const listener of listeners) {
                listener({ ...change, newState: 'online' });
            }
            expect(wake).toHaveBeenCalledTimes(1);
        });
    });

    describe('Approved outbound action executor wiring', () => {
        test('sends through the clients that the app built, and a recorded approval wakes it', async () => {
            const { emailSetupSpy } = wireHappyPath(spies, {}, {}, true);
            const wake = mock(() => undefined);
            const createHandlersSpy = spyOn(staticApprovedActionHandlersModule, 'createApprovedActionHandlers');
            const createExecutorSpy = spyOn(staticServicesModule, 'createApprovedOutboundActionExecutor')
                .mockReturnValue({ start: mock(), stop: mock(async () => undefined), wake, executeOnce: mock() });
            spies.push(createHandlersSpy, createExecutorSpy, spyOn(staticServicesModule.ApprovedOutboundActionBackend.prototype, 'create').mockResolvedValue(true));

            await staticIndexModule.createApp();

            const { bskyClient, emailSetup } = createHandlersSpy.mock.calls[0][0];
            expect(bskyClient).toBe((staticBskyModule.BlueskyClient as unknown as ReturnType<typeof mock>).mock.results[0].value);
            expect(emailSetup).toBe(await emailSetupSpy.mock.results[0].value);
            expect(createExecutorSpy.mock.calls[0][0]).toMatchObject(createHandlersSpy.mock.results[0].value as object);

            const { approvedActions } = emailSetupSpy.mock.calls[0][0] as Parameters<typeof staticEmailSetupModule.setupEmail>[0];
            await approvedActions.create({} as Parameters<typeof approvedActions.create>[0]);
            expect(wake).toHaveBeenCalledTimes(1);
        });
    });

    describe('Lifecycle seams (P10, P13b: no more mode)', () => {
        test('app.config exposes the resolved config createApp() was built from', async () => {
            wireHappyPath(spies);

            const { createApp } = staticIndexModule;
            const app = await createApp();

            const loadConfigSpy = staticConfigModule.loadConfig as unknown as ReturnType<typeof spyOn>;
            expect(app.config).toBe(loadConfigSpy.mock.results[0].value);
        });

        test('createDiscordBot is called without a botStateManager option (P14: the state/ directory is gone)', async () => {
            const { createBotSpy } = wireHappyPath(spies);

            const { createApp } = staticIndexModule;
            await createApp();

            const botOptions = createBotSpy.mock.calls[0]?.[0];
            expect(botOptions).not.toHaveProperty('botStateManager');
        });

        test('app.start() wires createDiscordRecoveryHandler as the health registry\'s discord subscriber, with no mode field (P13b removed it from CreateDiscordRecoveryHandlerParams)', async () => {
            wireHappyPath(spies);
            const fakeHandler = mock(() => undefined);
            const createDiscordRecoveryHandlerSpy = spyOn(staticAppLifecycleModule, 'createDiscordRecoveryHandler').mockReturnValue(fakeHandler);
            spies.push(createDiscordRecoveryHandlerSpy);

            const { createApp } = staticIndexModule;
            const app = await createApp();
            await app.start();

            expect(createDiscordRecoveryHandlerSpy).toHaveBeenCalledTimes(1);
            const handlerParams = createDiscordRecoveryHandlerSpy.mock.calls[0]?.[0];
            expect(handlerParams).not.toHaveProperty('mode');
            expect(handlerParams).not.toHaveProperty('botStateManager');
            expect(handlerParams).not.toHaveProperty('bot');
            expect(typeof handlerParams.warmCache).toBe('function');
            expect(typeof handlerParams.submitCatchUp).toBe('function');

            // start() now arms the shared quota poller's real `pollIntervalMs` timer; stop()
            // cancels it, so the suite leaves no five-minute wall-clock timer behind.
            await app.stop();
        });
    });

    describe('Identity context loading branches', () => {
        test('should use fallback when oauthToken is falsy (empty string)', async () => {
            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock all required systems to succeed
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({} as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const createInboxMcpSpy = spyOn(staticDiscordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordInboxMcpModule.createDiscordInboxMCPServer>);
            spies.push(createInboxMcpSpy);

            // @ts-expect-error - Mocking constructor
            const CheckpointManagerSpy = spyOn(staticCheckpointModule, 'CheckpointManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.CheckpointManager>));
            spies.push(CheckpointManagerSpy);
            // @ts-expect-error - Mocking constructor
            const InboxManagerSpy = spyOn(staticCheckpointModule, 'InboxManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.InboxManager>));
            spies.push(InboxManagerSpy);

            // @ts-expect-error - Mocking constructor
            const SessionResumeBackendSpy = spyOn(staticSessionResumeModule, 'SessionResumeBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticSessionResumeModule.SessionResumeBackend>));
            spies.push(SessionResumeBackendSpy);

            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryBackend>));
            spies.push(ChannelRegistryBackendSpy);
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryManagerSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryManager>));
            spies.push(ChannelRegistryManagerSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig with empty oauthToken
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    '', // Empty string (falsy)
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            await createApp();

            // Kills mutant on line 216: When oauthToken is falsy, identityContext should stay undefined
            // Verify createDiscordBot was called with undefined identityContext
            expect(createBotSpy).toHaveBeenCalled();
            const botCallArgs = createBotSpy.mock.calls[0][0];
            expect(botCallArgs.identityContext).toBeUndefined();
        });

        test('should call loadCoreIdentity when oauthToken is truthy and contextBuilder exists', async () => {
            // Mock context builder with loadCoreIdentity
            const mockLoadCoreIdentity = mock(async () => 'Test Identity from Memory');
            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({
                loadCoreIdentity: mockLoadCoreIdentity,
            } as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock MCP server factories
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig with valid oauthToken
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123', // Truthy
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            await createApp();

            // Kills mutant on lines 130-134: Verify loadCoreIdentity was called
            expect(mockLoadCoreIdentity).toHaveBeenCalled();

            // Verify createDiscordBot was called with the identity from loadCoreIdentity
            expect(createBotSpy).toHaveBeenCalled();
            const botCallArgs = createBotSpy.mock.calls[0][0];
            expect(botCallArgs.identityContext).toBe('Test Identity from Memory');
        });

        test('should use fallback when loadCoreIdentity returns empty string', async () => {
            // Mock context builder with loadCoreIdentity returning empty string
            const mockLoadCoreIdentity = mock(async () => ''); // Empty string (falsy)
            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({
                loadCoreIdentity: mockLoadCoreIdentity,
            } as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock MCP server factories (same as previous test)
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig with valid oauthToken
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123', // Truthy
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            await createApp();

            // Kills mutant on line 134: When loadCoreIdentity returns empty string, should use fallback
            expect(mockLoadCoreIdentity).toHaveBeenCalled();

            // Verify createDiscordBot was called with the fallback identity
            expect(createBotSpy).toHaveBeenCalled();
            const botCallArgs = createBotSpy.mock.calls[0][0];
            expect(botCallArgs.identityContext).toBe('Isambard - AI Assistant');
        });

        test('should catch error from loadCoreIdentity, log it, and use fallback', async () => {
            mockLogger.warn.mockClear();

            // Mock context builder with loadCoreIdentity throwing error
            const mockLoadCoreIdentity = mock(async () => {
                throw new Error('Failed to read identity from SQLite');
            });
            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({
                loadCoreIdentity: mockLoadCoreIdentity,
            } as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mock(async () => undefined),
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock MCP server factories
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig with valid oauthToken
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123', // Truthy
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            await createApp();

            // Kills mutant on lines 136-140: Verify error was caught and logged
            expect(mockLogger.warn).toHaveBeenCalled();
            const warnCalls = mockLogger.warn.mock.calls;
            const identityWarning = warnCalls.find((call: unknown[]) => typeof call[0] === 'string' && call[0].includes('Failed to load identity context'));
            expect(identityWarning).toBeDefined();
            expect(identityWarning![0]).toContain('Failed to read identity from SQLite');

            // Verify createDiscordBot was called with the fallback identity
            expect(createBotSpy).toHaveBeenCalled();
            const botCallArgs = createBotSpy.mock.calls[0][0];
            expect(botCallArgs.identityContext).toBe('Isambard - AI Assistant');
        });
    });

    describe('ChannelRegistry initialization failure handling', () => {
        test('should throw fatal error when ChannelRegistryBackend construction fails', async () => {
            // Mock ChannelRegistryBackend constructor to throw error
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => {
                throw new Error('Channel registry storage failed');
            });
            spies.push(ChannelRegistryBackendSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp - should throw raw error from factory
            const { createApp } = staticIndexModule;
            await expect(createApp()).rejects.toThrow('Channel registry storage failed');
        });

        test('should throw fatal error when ChannelRegistryManager construction fails', async () => {
            // Mock ChannelRegistryBackend to succeed
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryBackend>));
            spies.push(ChannelRegistryBackendSpy);

            // Mock ChannelRegistryManager constructor to throw error
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryManagerSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => {
                throw new Error('Invalid configuration');
            });
            spies.push(ChannelRegistryManagerSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp - should throw raw error from factory
            const { createApp } = staticIndexModule;
            await expect(createApp()).rejects.toThrow('Invalid configuration');
        });

        test('should handle non-Error exceptions in ChannelRegistry initialization', async () => {
            // Mock ChannelRegistryBackend to throw non-Error exception
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => {
                throw 'String error in channel registry';
            });
            spies.push(ChannelRegistryBackendSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp - should throw raw string error
            const { createApp } = staticIndexModule;
            await expect(createApp()).rejects.toThrow('String error in channel registry');
        });
    });

    describe('App stop idempotency', () => {
        test('should only call bot.stop() once when stop() is called multiple times', async () => {
            const loadPluginsSpy = spyOn(staticPluginLoaderModule, 'loadPlugins').mockResolvedValue([]);
            spies.push(loadPluginsSpy);

            const createConversationConductorSpy = spyOn(staticSessionsModule, 'createConversationConductor').mockResolvedValue({
                conductor:           { open: mock(async () => ({ sessionId: 'sess-1', resumed: false })), submit: mock(), status: mock(() => ({ sessionId: undefined })) } as unknown as Conductor,
                ledgerStore:         { subscribe: mock(() => () => undefined) } as unknown as LedgerStore,
                contextPolicy:       {} as ContextPolicy,
                compactionTelemetry: {} as CompactionTelemetry,
                bootLostTasks:       [], setWakeTurnDelivery: mock(() => undefined),
            });
            spies.push(createConversationConductorSpy);

            // Mock bot with trackable stop method
            const mockBotStop = mock(async () => undefined);
            const createBotSpy = spyOn(staticDiscordModule, 'createDiscordBot').mockReturnValue({
                start:          mock(async () => undefined),
                stop:           mockBotStop,
                triggerCatchUp: mock(async () => undefined), ...pendingSessionHost(),
            });
            spies.push(createBotSpy);

            // Mock all required systems to succeed
            const createMemoryMcpSpy = spyOn(staticMemoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticMemoryMcpModule.createMemoryMCPServer>);
            spies.push(createMemoryMcpSpy);

            const createDiscordMcpSpy = spyOn(staticDiscordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordMcpModule.createDiscordMCPServer>);
            spies.push(createDiscordMcpSpy);

            const createDiscordClientSpy = spyOn(staticDiscordClientModule, 'createDiscordClient').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordClientModule.createDiscordClient>);
            spies.push(createDiscordClientSpy);

            const createFetcherSpy = spyOn(staticMessageFetcherModule, 'createMessageFetcher').mockReturnValue({} as unknown as ReturnType<typeof staticMessageFetcherModule.createMessageFetcher>);
            spies.push(createFetcherSpy);

            const createSummarizerSpy = spyOn(staticMessageSummarizerModule, 'createMessageSummarizer').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSummarizerModule.createMessageSummarizer>);
            spies.push(createSummarizerSpy);

            const createSearchSpy = spyOn(staticMessageSearchModule, 'createMessageSearchService').mockReturnValue({} as unknown as ReturnType<typeof staticMessageSearchModule.createMessageSearchService>);
            spies.push(createSearchSpy);

            // @ts-expect-error - Mocking constructor
            const QuestionRegistrySpy = spyOn(staticQuestionRegistryModule, 'QuestionRegistry').mockImplementation(() => ({} as unknown as InstanceType<typeof staticQuestionRegistryModule.QuestionRegistry>));
            spies.push(QuestionRegistrySpy);

            // @ts-expect-error - Mocking constructor
            const MemoryToolBackendSpy = spyOn(staticMemoryToolModule, 'MemoryToolBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticMemoryToolModule.MemoryToolBackend>));
            spies.push(MemoryToolBackendSpy);

            // @ts-expect-error - Mocking constructor
            const PersonAllowlistSpy = spyOn(staticStorageModule, 'PersonAllowlist').mockImplementation(() => ({
                load: mock(async () => {}),
            } as unknown as InstanceType<typeof staticStorageModule.PersonAllowlist>));
            spies.push(PersonAllowlistSpy);

            const createContextBuilderSpy = spyOn(staticContextBuilderModule, 'createContextBuilder').mockReturnValue({} as unknown as ReturnType<typeof staticContextBuilderModule.createContextBuilder>);
            spies.push(createContextBuilderSpy);

            const createInboxMcpSpy = spyOn(staticDiscordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as ReturnType<typeof staticDiscordInboxMcpModule.createDiscordInboxMCPServer>);
            spies.push(createInboxMcpSpy);

            // @ts-expect-error - Mocking constructor
            const CheckpointManagerSpy = spyOn(staticCheckpointModule, 'CheckpointManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.CheckpointManager>));
            spies.push(CheckpointManagerSpy);
            // @ts-expect-error - Mocking constructor
            const InboxManagerSpy = spyOn(staticCheckpointModule, 'InboxManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticCheckpointModule.InboxManager>));
            spies.push(InboxManagerSpy);

            // @ts-expect-error - Mocking constructor
            const SessionResumeBackendSpy = spyOn(staticSessionResumeModule, 'SessionResumeBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticSessionResumeModule.SessionResumeBackend>));
            spies.push(SessionResumeBackendSpy);

            // @ts-expect-error - Mocking constructor
            const ChannelRegistryBackendSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryBackend').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryBackend>));
            spies.push(ChannelRegistryBackendSpy);
            // @ts-expect-error - Mocking constructor
            const ChannelRegistryManagerSpy = spyOn(staticChannelRegistryModule, 'ChannelRegistryManager').mockImplementation(() => ({} as unknown as InstanceType<typeof staticChannelRegistryModule.ChannelRegistryManager>));
            spies.push(ChannelRegistryManagerSpy);

            // Mock WildDuckClient to prevent real HTTP calls in email setup
            // @ts-expect-error - Mocking constructor
            const WildDuckClientSpy = spyOn(staticWildDuckClientModule, 'WildDuckClient').mockImplementation(() => ({
                init: mock(async () => {}),
            } as unknown as InstanceType<typeof staticWildDuckClientModule.WildDuckClient>));
            spies.push(WildDuckClientSpy);

            // Mock setupEmail to prevent real email integration setup
            const setupEmailSpy = spyOn(staticEmailSetupModule, 'setupEmail').mockResolvedValue({
                listener:                     { start: mock(() => undefined), wake: mock(() => undefined), stop: mock(async () => undefined) },
                reviewHandler:                {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['reviewHandler'],
                emailMcpServer:               {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'],
                outboundApprovalHandler:      {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['outboundApprovalHandler'],
                wildDuckClient:               { init: mock(async () => {}) } as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['wildDuckClient'],
                allowlist:                    {} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['allowlist'],
                approvalCards:                {} as never,
                createEmailMcpServerInstance: mock(() => ({} as unknown as Awaited<ReturnType<typeof staticEmailSetupModule.setupEmail>>['emailMcpServer'])),
            });
            spies.push(setupEmailSpy);

            // Mock loadConfig
            const loadConfigSpy = spyOn(staticConfigModule, 'loadConfig').mockReturnValue({
                app: {
                    nodeEnv:  'development',
                    logLevel: 'info',
                    port:     3000,
                },
                agent: {
                    oauthToken:    'test-oauth-token-123',
                    mainModel:     'sonnet',
                    fallbackModel: 'sonnet',
                    // Session-peers block 5: the quotaConfigSchema defaults, verbatim.
                    quota:         { pollIntervalMs: 300_000, perchPauseAtPercent: 90, notifyAtPercents: [75, 90] },
                },
                session: sessionConfig,
                storage: { dbPath: TEST_APP_DB_PATH },
                email:   {
                    user:                           'user@example.com',
                    password:                       'emailpass',
                    maxBodySizeBytes:               50_000,
                    wildDuckApiUrl:                 'https://wildduck.example.com',
                    sendReservoirCapacity:          24,
                    sendReservoirRefillRatePerHour: 1,
                },
                discord: {
                    botToken:      'bot-token-123',
                    applicationId: 'app-id-456',
                    homeGuildId:   createGuildId('111222333444555666'),
                    presence:      {
                        updateThrottleMs:      2000,
                        idleTimeoutMs:         60_000,
                        idleRefreshIntervalMs: 300_000,
                    },
                },
                adminDiscordUserId:    '423276934781468692',
                adminDiscordChannelId: createChannelId('987654321098765432'),
            });
            spies.push(loadConfigSpy);

            // Import and call createApp
            const { createApp } = staticIndexModule;
            const app = await createApp();

            // Call stop twice
            await app.stop();
            await app.stop();

            // Verify bot.stop() was only called once (idempotent)
            expect(mockBotStop).toHaveBeenCalledTimes(1);
        });
    });
});

/**
 * Behavioural tests for {@link createConversationConductor} (P9): assembles the conversation
 * conductor's Options-building dependencies (MCP servers, system prompt, hooks, context policy)
 * and returns a Conductor that BUILDS but does not open. Uses P3's {@link fakeQueryFn}/
 * {@link FakeQuery}, {@link FakeClock}, and the P3/P7 in-memory port doubles ({@link FakeJournal},
 * {@link FakeResumeStore}).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { PostToolUseHookInput, UserPromptSubmitHookInput } from '@anthropic-ai/claude-agent-sdk';
import { FakeClock } from '../../helpers/fake-clock';
import { makeHealthRegistry } from '../../helpers/fake-health-registry';
import { FakeJournal } from '../../helpers/fake-journal';
import { fakeQueryFn, type FakeQuery } from '../../helpers/fake-query';
import { FakeResumeStore } from '../../helpers/fake-resume-store';
import * as frames from '../../helpers/sdk-frames';
import { mockGenerateTextWithSystemPrompt, mockLogger, originalGenerateTextWithSystemPrompt } from '../../setup';
import { DEFAULT_STEP_PERCENT, createLedgerStore, formatTimeHeader, type AttachTurnSynopsisDeps, type ContextBuilder, type DiscordQueryEnvelope, type Envelope, type QueryEnvelope, type TimeHeaderProvider } from '@/agent';
import * as turnSynopsisModule from '@/agent/session/turn-synopsis';
import type { JournalEntry } from '@/agent/session/types';
import { createChannelId, createUserId, type UserId } from '@/agent/types';
import * as mcpServersModule from '@/app/mcp-servers';
import type { McpSharedDeps } from '@/app/mcp-servers';
import { createConversationConductor, createPerchConductor, createSessionAmbience, type CreateConversationConductorParams, type CreatePerchConductorParams, type SessionAmbience } from '@/app/sessions';
import { sessionConfigSchema, type SessionConfig } from '@/config/schemas';
import type { QuotaFetch, QuotaFetchResponse } from '@/utils';

type MCPServers = ReturnType<typeof mcpServersModule.createMcpServerInstances>;

// #39: both factories attach the session core's turn synopsis producer. Stubbed for every test
// here (each describe's own afterEach restoreAllMocks undoes it), so no test but the dedicated
// wiring ones below starts Haiku work — stray async generations would leak mock-logger calls
// into other files. The wiring describe re-spies, or restores the real one, per test.
beforeEach(() => {
    jest.spyOn(turnSynopsisModule, 'attachTurnSynopsis').mockReturnValue(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

/**
 * Flushes enough microtask ticks for promise chains to settle — including a fresh boot bundle's
 * concurrent context reads, which `open()` now awaits before creating its query (#98).
 */
async function flush(): Promise<void> {
    for(let i = 0; i < 40; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

/**
 * The system prompt text a fake query was opened with. Sessions pass it in the SDK's custom-object form
 * with the prompt snapshot off (so a resumed session sees the live prompt), which this asserts on the way.
 */
function systemPromptOf(instance: FakeQuery | undefined): string {
    const systemPrompt = instance?.receivedParams?.options.systemPrompt;
    expect(systemPrompt).toEqual({ type: 'custom', prompt: expect.any(String), snapshot: false });
    if(typeof systemPrompt === 'object' && 'prompt' in systemPrompt && typeof systemPrompt.prompt === 'string') {
        return systemPrompt.prompt;
    }
    return '';
}

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void, reject: (error: unknown) => void } {
    let resolveDeferred!: (value: T) => void;
    let rejectDeferred!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

async function waitUntil(predicate: () => boolean, description: string): Promise<void> {
    for(let attempt = 0; attempt < 100; attempt += 1) {
        if(predicate()) {
            return;
        }
        // eslint-disable-next-line no-await-in-loop -- bounded condition wait; assertions never depend on a particular tick count
        await Promise.resolve();
    }
    throw new Error(`Timed out waiting for ${description}`);
}

/**
 * The text of the `[BOOT]` handshake `instance` consumed first — where the fresh and
 * restart-resume boot bundles now travel (#98), since the real SDK never fires the SessionStart
 * callback for `startup`/`resume` (anthropics/claude-agent-sdk-typescript#465).
 */
function handshakeOf(instance: FakeQuery): string {
    const content = instance.consumedPrompts[0]?.message.content;
    return Array.isArray(content) ? content.map(block => (block.type === 'text' ? block.text : '')).join('') : String(content);
}

/** Waits until query `index` exists and has consumed its opening handshake, however many ticks its bundle build took. */
async function waitForHandshake(instances: FakeQuery[], index: number): Promise<void> {
    await waitUntil(() => (instances[index]?.consumedPrompts.length ?? 0) > 0, `query ${index}'s handshake`);
}

/**
 * Fires `instance`'s SessionStart boot-bundle hook (always the first SessionStart matcher) for
 * `source`, returning the `additionalContext` it injected — `undefined` when it injected none.
 * The real SDK only fires it for `compact`; `startup`/`resume` exercise the #465 tripwire.
 */
async function bootContextOf(instance: FakeQuery, source: 'startup' | 'resume' | 'compact'): Promise<string | undefined> {
    const hookFn = instance.receivedParams?.options.hooks?.SessionStart?.[0]?.hooks[0];
    if(hookFn === undefined) {
        throw new Error('No SessionStart boot-bundle hook on this instance');
    }
    const result = await hookFn({ source } as never, undefined, undefined as never);
    return (result as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
}

const FAKE_MCP_SERVERS: MCPServers = {
    memoryMcpServer:    { name: 'memory' } as unknown as MCPServers['memoryMcpServer'],
    discordMcpServer:   { name: 'discord' } as unknown as MCPServers['discordMcpServer'],
    inboxMcpServer:     { name: 'inbox' } as unknown as MCPServers['inboxMcpServer'],
    wikipediaMcpServer: { name: 'wikipedia' } as unknown as MCPServers['wikipediaMcpServer'],
    mediaMcpServer:     { name: 'media' } as unknown as MCPServers['mediaMcpServer'],
};

type FakeMcpServerConfig = MCPServers['memoryMcpServer'];

/** All thirteen server slots populated, each with a distinguishable value, for asserting the exact key mapping onto `SessionMcpServers`. */
const FULL_MCP_SERVERS: Required<MCPServers> = {
    memoryMcpServer:        { name: 'memory' } as unknown as FakeMcpServerConfig,
    discordMcpServer:       { name: 'discord' } as unknown as FakeMcpServerConfig,
    inboxMcpServer:         { name: 'inbox' } as unknown as FakeMcpServerConfig,
    bskyMcpServer:          { name: 'bsky' } as unknown as FakeMcpServerConfig,
    caldavMcpServer:        { name: 'caldav' } as unknown as FakeMcpServerConfig,
    wikipediaMcpServer:     { name: 'wikipedia' } as unknown as FakeMcpServerConfig,
    contactsMcpServer:      { name: 'contacts' } as unknown as FakeMcpServerConfig,
    personContextMcpServer: { name: 'user-context' } as unknown as FakeMcpServerConfig,
    mediaMcpServer:         { name: 'media' } as unknown as FakeMcpServerConfig,
    browserMcpServer:       { name: 'browser' } as unknown as FakeMcpServerConfig,
    emailMcpServer:         { name: 'email' } as unknown as FakeMcpServerConfig,
    healthMcpServer:        { name: 'health' } as unknown as FakeMcpServerConfig,
    zoteroMcpServer:        { name: 'zotero' } as unknown as FakeMcpServerConfig,
};

const DEFAULT_CONFIG: SessionConfig = sessionConfigSchema.parse({});

function fakeContextBuilder(overrides: Partial<ContextBuilder> = {}): Pick<ContextBuilder, 'loadHotState' | 'loadRecentEventsSince' | 'loadStateTopSet' | 'buildPerchContext' | 'loadCalendarAgenda'> {
    return {
        loadHotState:          jest.fn(() => Promise.resolve('')),
        loadRecentEventsSince: jest.fn(() => Promise.resolve([])),
        loadStateTopSet:       jest.fn(() => Promise.resolve([])),
        buildPerchContext:     jest.fn(() => Promise.resolve('')),
        loadCalendarAgenda:    jest.fn(() => Promise.resolve({ events: [], failed: [], unread: [] })),
        ...overrides,
    };
}

/**
 * The `IdentitySource` half of a fake `IdentityCache`: change listeners, a revision counter, and a
 * `fireIdentityChange()` that models an identity write (bump the revision, then notify), plus a
 * `setRevision` for tests that need to move the revision from INSIDE a `get()` — the shape of a
 * second write landing mid-load.
 */
function fakeIdentitySource(): {
    onChange:           ReturnType<typeof jest.fn>
    revision:           ReturnType<typeof jest.fn>
    fireIdentityChange: () => void
    setRevision:        (value: number) => void
} {
    const listeners: (() => void)[] = [];
    let revisionValue = 0;
    return {
        onChange: jest.fn((listener: () => void) => {
            listeners.push(listener);
            return () => {
                listeners.splice(listeners.indexOf(listener), 1);
            };
        }),
        revision:           jest.fn(() => revisionValue),
        fireIdentityChange: () => {
            revisionValue += 1;
            for(const listener of listeners) {
                listener();
            }
        },
        setRevision: (value: number) => { revisionValue = value; },
    };
}

function build(overrides: Partial<CreateConversationConductorParams> = {}) {
    const { queryFn, instances } = fakeQueryFn();
    const clock = new FakeClock(0);
    const journal = new FakeJournal();
    const resumeStore = new FakeResumeStore();
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const identityGet = jest.fn(() => Promise.resolve('I am Izzy'));
    const identitySource = fakeIdentitySource();
    const { onChange: identityOnChange, revision: identityRevision, fireIdentityChange } = identitySource;
    const contextBuilder = fakeContextBuilder();
    const taskListReader = { buildTaskListSummary: jest.fn(() => Promise.resolve(undefined)) };
    const channelListProvider = jest.fn(() => Promise.resolve('#general'));

    const params: CreateConversationConductorParams = {
        config:        DEFAULT_CONFIG,
        queryFn,
        mcpShared:     {} as McpSharedDeps,
        mainModel:     'configured-main',
        fallbackModel: 'configured-fallback',
        contextBuilder,
        identityCache: { get: identityGet, onChange: identityOnChange, revision: identityRevision },
        taskListReader,
        journal,
        resumeStore,
        channelListProvider,
        clock,
        logger,
        ...overrides,
    };

    return {
        params, instances, clock, journal, resumeStore, logger, identityGet, identityOnChange, identityRevision, fireIdentityChange,
        setIdentityRevision: identitySource.setRevision,
        contextBuilder, taskListReader, channelListProvider,
    };
}

describe('createConversationConductor', () => {
    let createInstancesSpy: ReturnType<typeof jest.spyOn>;

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('builds MCP server instances exactly once, with role \'conversation\' and the given emailServerFactory', async () => {
        const h = build();
        createInstancesSpy = jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const emailServerFactory = jest.fn();

        await createConversationConductor({ ...h.params, emailServerFactory });

        expect(createInstancesSpy).toHaveBeenCalledTimes(1);
        expect(createInstancesSpy).toHaveBeenCalledWith(h.params.mcpShared, { role: 'conversation', emailServerFactory, inNotificationTurn: expect.any(Function) });
    });

    it('tells its MCP servers whether the live conductor is in a notification turn, so tool sends in one are marked', async () => {
        const h = build();
        createInstancesSpy = jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const { inNotificationTurn } = createInstancesSpy.mock.calls[0][1] as { inNotificationTurn: () => boolean };
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        expect(inNotificationTurn()).toBe(false);

        const notificationResult = conductor.submit({ id: 'env-n', mode: 'query', kind: 'notification', text: 'dropped', createdAt: new Date(0) }, { priority: 'normal' });
        await flush();
        expect(inNotificationTurn()).toBe(true);
        h.instances[0].emit(frames.resultSuccess());
        await notificationResult;

        const discordResult = conductor.submit(
            {
                id: 'env-d', mode: 'query', kind: 'discord', text: 'hi', channelId: createChannelId('chan-1'), authorId: createUserId('user-42'), origin: { role: 'human', platform: 'discord' }, createdAt: new Date(0),
            },
            { priority: 'urgent', requestingChannelId: createChannelId('chan-1') }
        );
        await flush();
        expect(inNotificationTurn()).toBe(false);
        h.instances[0].emit(frames.resultSuccess());
        await discordResult;
    });

    it('reports the process resident set size, not its heap use, to the ledger when a turn ends', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        jest.spyOn(process, 'memoryUsage').mockReturnValue({ rss: 123_456_789, heapTotal: 3, heapUsed: 2, external: 4, arrayBuffers: 5 });

        const { conductor, ledgerStore } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        const turn = conductor.submit({ id: 'env-rss', mode: 'query', kind: 'notification', text: 'tick', createdAt: new Date(0) }, { priority: 'normal' });
        await flush();
        h.instances[0].emit(frames.resultSuccess());
        await turn;

        expect(ledgerStore.get().process.rssBytes).toBe(123_456_789);
    });

    it('builds the system prompt once at construction, and not again per open', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        expect(h.identityGet).toHaveBeenCalledTimes(1);

        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(h.identityGet).toHaveBeenCalledTimes(1);
        expect(systemPromptOf(h.instances[0])).toContain('I am Izzy');
        expect(h.instances[0].receivedParams?.options.model).toBe('configured-main');
        expect(h.instances[0].receivedParams?.options.fallbackModel).toBe('configured-fallback');
    });

    it('rebuilds the system prompt and reopens the session when the identity changes', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockResolvedValue('I am Izzy, revised');
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(2);
        expect(systemPromptOf(h.instances[1])).toContain('I am Izzy, revised');
        // The dead session keeps the prompt it was born with — the SDK fixes it at query() time.
        expect(systemPromptOf(h.instances[0])).not.toContain('revised');
        expect(h.journal.byKind('session_reopen_requested').at(-1)).toMatchObject({ reason: 'an identity change' });
    });

    it('the refreshed identity reaches the effort sub-agent definitions too', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockResolvedValue('I am Izzy, revised');
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances[1].receivedParams?.options.agents?.high.prompt).toContain('I am Izzy, revised');
    });

    it('an identity change that renders the same prompt reopens nothing', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        // Not every identity-layer write changes what loadCoreIdentity renders.
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
    });

    it('a failing identity reload is logged and reopens nothing', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockRejectedValue(new Error('database throttled'));
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
        expect(h.logger.error).toHaveBeenCalledWith(
            { error: expect.any(Error) }, 'Rebuilding the conversation system prompt after an identity change failed'
        );
    });

    it('two identity changes in a row rebuild in order; the reopened session carries the last', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockResolvedValue('identity one');
        h.fireIdentityChange();
        h.identityGet.mockResolvedValue('identity two');
        h.fireIdentityChange();
        await flush();
        await flush();
        h.instances[1].emit(frames.init('sess-1'));
        await flush();
        await flush();

        expect(systemPromptOf(h.instances.at(-1))).toContain('identity two');
    });

    it('a load superseded mid-flight is discarded — its stale text never reaches a prompt', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        // The revision moves DURING the get(), exactly as a second write landing mid-load would:
        // this value is already superseded, and the newer change queues its own refresh.
        h.identityGet.mockImplementation(() => {
            h.setIdentityRevision(99);
            return Promise.resolve('stale identity');
        });
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
    });

    it('an identity write landing between the startup read and the subscription is still picked up', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        // The revision the factory captured before its own await no longer matches by the time it
        // subscribes — a write landed in that window and fired no listener anybody had registered.
        h.identityGet.mockImplementation(() => {
            h.setIdentityRevision(7);
            return Promise.resolve('I am Izzy');
        });

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        expect(h.identityGet.mock.calls.length).toBeGreaterThan(1);
    });

    it('registers the effort sub-agent tiers, each carrying the Isambard sub-agent prompt built from the same identity', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const agents = h.instances[0].receivedParams?.options.agents;
        expect(Object.keys(agents ?? {})).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'general-purpose', 'luna-medium', 'deepseek-flash-low']));
        expect(agents?.high.prompt).toContain('I am Izzy');
        expect(agents?.high.prompt).toContain('sub-agent of Isambard');
        // One identity read feeds both prompts — the sub-agent prompt is not a second load.
        expect(h.identityGet).toHaveBeenCalledTimes(1);
    });

    it('passes the stored resume id through to the SDK options on open()', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        await h.resumeStore.save('conversation', 'sess-stored');

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-stored'));
        await openPromise;

        expect(h.instances[0].receivedParams?.options.resume).toBe('sess-stored');
    });

    it('does not invoke channelListProvider at build time — only lazily, at hook time', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        await createConversationConductor(h.params);

        expect(h.channelListProvider).not.toHaveBeenCalled();
    });

    it('a fresh boot open carries the full fresh conversation bundle in its [BOOT] handshake (#98), and builds nothing into the SessionStart callback for startup', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        (h.contextBuilder.loadHotState as ReturnType<typeof jest.fn>).mockResolvedValue('Planning the garden');
        h.taskListReader.buildTaskListSummary.mockResolvedValue('- water the beans' as never);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await waitForHandshake(h.instances, 0);
        const handshake = handshakeOf(h.instances[0]);
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshake.startsWith('[BOOT BUNDLE · conversation · fresh]')).toBe(true);
        expect(handshake).toContain('## Current focus\nPlanning the garden');
        expect(handshake).toContain('## Task list\n- water the beans');
        expect(handshake).toContain('## Channels\n#general');
        expect(h.channelListProvider).toHaveBeenCalledTimes(1);
        expect(h.contextBuilder.loadRecentEventsSince).toHaveBeenCalledWith(24 * 60 * 60 * 1000, expect.any(Number), new Date(0));

        // The SDK callback never builds for startup: fired anyway (as #465's fix would), it adds nothing.
        await expect(bootContextOf(h.instances[0], 'startup')).resolves.toBeUndefined();
        expect(h.channelListProvider).toHaveBeenCalledTimes(1);
    });

    it('the compaction bundle comes from the SessionStart callback and carries no recentUsers, per R1\'s per-kind section set', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const submitPromise = conductor.submit(
            {
                id: 'env-1', mode: 'query', kind: 'discord', text: 'hi', channelId: createChannelId('chan-1'), authorId: createUserId('user-42'), origin: { role: 'human', platform: 'discord' }, createdAt: new Date(0),
            },
            { priority: 'urgent', requestingChannelId: createChannelId('chan-1') }
        );
        await flush();
        h.instances[0].emit(frames.resultSuccess());
        await submitPromise;

        // 'compact' renders no recentUsers section at all (R1's per-kind contract) — nothing was
        // lost across a compaction, so who Izzy was recently talking to is not re-seeded here.
        const compactContext = await bootContextOf(h.instances[0], 'compact');
        expect(compactContext).toContain('[BOOT BUNDLE · conversation · compact]');
        expect(compactContext).not.toContain('user-42');
    });

    it('a failed fresh build opens with the bare marker: conversation wires no recovery-only fallback, since the catch-up owns lost tasks', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
        ]);
        h.taskListReader.buildTaskListSummary.mockRejectedValue(new Error('task list unavailable'));

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await waitForHandshake(h.instances, 0);
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
    });

    it('a fresh build that times out opens with the bare marker after exactly 10 000 ms', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.channelListProvider.mockImplementation(() => deferred<string>().promise);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.clock.advance(9999);
        await flush();
        expect(h.instances).toHaveLength(0);
        h.clock.advance(1);
        await waitForHandshake(h.instances, 0);
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:10.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
    });

    it('PreCompact starts a compaction through the conductor; PostCompact completes it through the conductor and resets the context policy', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore, contextPolicy } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        const compactionEvents: unknown[] = [];
        ledgerStore.subscribe((_ledger, event) => {
            if(event.type.startsWith('compaction_')) {
                compactionEvents.push(event);
            }
        });

        contextPolicy.markInjected('user-1', 'block text');
        expect(contextPolicy.shouldInjectUserMemory('user-1', 'block text')).toBe(false);

        const options = h.instances[0].receivedParams?.options;
        const preCompact = options?.hooks?.PreCompact?.[0]?.hooks[0];
        const postCompact = options?.hooks?.PostCompact?.[0]?.hooks[0];
        expect(preCompact).toBeDefined();
        expect(postCompact).toBeDefined();

        await preCompact?.({ trigger: 'auto', session_id: 'sess-1', hook_event_name: 'PreCompact' } as never, undefined, undefined as never);
        expect(ledgerStore.get().compaction).toBe('compacting');

        await postCompact?.({ compact_summary: 'summary text', session_id: 'sess-1', hook_event_name: 'PostCompact' } as never, undefined, undefined as never);

        expect(ledgerStore.get().compaction).toBe('none');
        expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
        expect(compactionEvents).toEqual([
            { type: 'compaction_started', trigger: 'auto', at: expect.any(Date) },
            { type: 'compaction_completed', at: expect.any(Date) },
        ]);
        expect(contextPolicy.shouldInjectUserMemory('user-1', 'block text')).toBe(true);
    });

    it('R1: a boot restart resume renders NO lost-task/undelivered content and, with a new empty ledger, pushes the bare resume marker without a single context fetch — lost tasks are the merged Discord boot envelope\'s exclusive responsibility (sourced instead from the returned bootLostTasks)', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
        ]);
        await h.resumeStore.save('conversation', 'sess-1');

        const { conductor, bootLostTasks } = await createConversationConductor(h.params);
        expect(bootLostTasks).toEqual(['Summarize last week']);

        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session resumed at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
        expect(h.contextBuilder.loadHotState).not.toHaveBeenCalled();
        expect(h.contextBuilder.loadRecentEventsSince).not.toHaveBeenCalled();
        expect(h.taskListReader.buildTaskListSummary).not.toHaveBeenCalled();
        expect(h.channelListProvider).not.toHaveBeenCalled();
        // Fired anyway (as #465's fix would), the callback adds nothing for resume.
        await expect(bootContextOf(h.instances[0], 'resume')).resolves.toBeUndefined();
    });

    it('a lost task whose description is the empty string is listed by its task id, not as a blank line', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: '' },
        ]);

        const { bootLostTasks } = await createConversationConductor(h.params);

        expect(bootLostTasks).toEqual(['task-orphan']);
    });

    it('R1: a fresh boot bundle renders no lost tasks either, though the conductor offers its recovery', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
            { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-no-text', kind: 'discord' },
            { type: 'turn_completed', at: new Date(1), envelopeId: 'env-no-text', kind: 'discord', responseText: 'an unsent reply' },
        ]);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const handshake = handshakeOf(h.instances[0]);
        expect(handshake).toContain('[BOOT BUNDLE · conversation · fresh]');
        expect(handshake).not.toContain('Summarize last week');
        expect(handshake).not.toContain('an unsent reply');
    });

    it('R1: degrades to an empty recovery section (and logs a warning) when the journal readSince read fails', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSinceRejection(new Error('database unavailable'));

        const { conductor, bootLostTasks } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const startupContext = handshakeOf(h.instances[0]);

        expect(startupContext).toContain('[BOOT BUNDLE · conversation · fresh]');
        expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'Conversation boot-bundle recovery read failed; continuing with an empty recovery section');
        // Pins the catch branch's degrade-to-empty return value exactly — not some other
        // "falsy-looking" placeholder a mutant could substitute.
        expect(bootLostTasks).toEqual([]);
    });

    it('R1: loadBootRecovery reads the journal from exactly 24h (RECOVERY_WINDOW_MS) before the clock\'s current time', async () => {
        const h = build();
        h.clock.advance(100_000);
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const readSinceSpy = jest.spyOn(h.journal, 'readSince');

        await createConversationConductor(h.params);

        expect(readSinceSpy).toHaveBeenCalledWith(100_000 - 24 * 60 * 60 * 1000);
    });

    it('R1: a "compact" boot bundle falls back to the 24h default window (DEFAULT_BOOT_EVENTS_WINDOW_MS) when no events mark has ever been seeded', async () => {
        const h = build();
        h.clock.advance(5000);
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        // The fresh bundle built at open() reads events over config.bootEventsWindowMs (also 24h),
        // so clear that call: only the compaction's own read may satisfy the assertion below.
        const loadRecentEventsSince = h.contextBuilder.loadRecentEventsSince as ReturnType<typeof jest.fn>;
        loadRecentEventsSince.mockClear();

        const options = h.instances[0].receivedParams?.options;
        const hookFn = options?.hooks?.SessionStart?.[0]?.hooks[0];
        await hookFn?.({ source: 'compact' } as never, undefined, undefined as never);

        expect(loadRecentEventsSince.mock.calls).toEqual([[86_400_000, expect.any(Number), new Date(5000)]]);
    });

    it.each([false, true])('R1: markEventsSeen is never called for a non-compact boot kind (stored session: %p)', async (stored) => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        if(stored) {
            await h.resumeStore.save('conversation', 'sess-1');
        }

        const { conductor, contextPolicy, ledgerStore } = await createConversationConductor(h.params);
        // A live task makes the restart_resume bundle non-empty, so it is really built.
        ledgerStore.dispatch({
            type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-1', description: 'Refactor the widget', is_backgrounded: true }), at: new Date(0),
        });
        const markEventsSeenSpy = jest.spyOn(contextPolicy, 'markEventsSeen');
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toContain(stored ? '[BOOT BUNDLE · conversation · restart_resume]' : '[BOOT BUNDLE · conversation · fresh]');
        expect(markEventsSeenSpy).not.toHaveBeenCalled();
    });

    it('R1: a \'compact\' boot bundle renders events since the context policy\'s current mark, then advances the mark once the bundle is built', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.clock.advance(10_000);
        const eventsStarted = Promise.withResolvers<void>();
        const eventsGate = Promise.withResolvers<unknown>();
        const events = [
            { path: 'state/foo.md', content: 'Foo happened', contentPreview: 'Foo happened', updatedAt: new Date(9000) },
        ];

        const { conductor, contextPolicy } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        // Gated only now: the fresh bundle built at open() reads events too (#98).
        (h.contextBuilder.loadRecentEventsSince as ReturnType<typeof jest.fn>).mockClear().mockImplementation(() => {
            eventsStarted.resolve();
            return eventsGate.promise;
        });

        contextPolicy.markEventsSeenAt(5000);
        expect(contextPolicy.eventsSinceMs()).toBe(5000);

        const options = h.instances[0].receivedParams?.options;
        const hookFn = options?.hooks?.SessionStart?.[0]?.hooks[0];
        const compactResultPromise = hookFn?.({ source: 'compact' } as never, undefined, undefined as never);
        let compactResult: Awaited<typeof compactResultPromise>;
        try {
            await eventsStarted.promise;
            // The current mark remains the committed boundary until every section of the bundle
            // has finished loading. Advancing it sooner could omit events from a concurrent retry.
            expect(contextPolicy.eventsSinceMs()).toBe(5000);
        } finally {
            // #270: the rest of the bundle takes a while, and an event written meanwhile is not in it.
            h.clock.advance(3000);
            eventsGate.resolve(events);
            compactResult = await compactResultPromise;
        }
        const compactContext = (compactResult as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';

        expect(h.contextBuilder.loadRecentEventsSince).toHaveBeenCalledWith(10_000 - 5000, expect.any(Number), new Date(10_000));
        expect(compactContext).toContain('Foo happened');
        // The mark has advanced to the time of the read (10_000), not the end of the build (13_000) —
        // a later compaction's window starts from here rather than replaying this same event.
        expect(contextPolicy.eventsSinceMs()).toBe(10_000);
    });

    describe('state memories around a compaction in the middle of a turn (#270)', () => {
        /** Opens a session whose state memory `/state/plan` is at `version`, which the test moves as perch would. */
        async function openWithState() {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            const world = { version: 'v0' };
            const loadStateTopSet = h.contextBuilder.loadStateTopSet as ReturnType<typeof jest.fn>;
            const loadHotState = h.contextBuilder.loadHotState as ReturnType<typeof jest.fn>;
            loadStateTopSet.mockImplementation(() => Promise.resolve([{ path: '/state/plan', contentFingerprint: world.version }]));
            loadHotState.mockImplementation(() => Promise.resolve(`plan ${world.version}`));
            const { conductor, contextPolicy } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            const postCompact = async () => {
                await h.instances[0].receivedParams?.options.hooks?.PostCompact?.[0]?.hooks[0]({ compact_summary: 'summary' } as never, undefined, undefined as never);
            };
            return { h, world, loadStateTopSet, loadHotState, contextPolicy, postCompact };
        }

        it.each(['before', 'after'])('a change written after the bundle showed the state is reported to the next turn (bundle built %s PostCompact)', async (bundleRuns) => {
            const { h, world, contextPolicy, postCompact } = await openWithState();
            const turnRead = await contextPolicy.stateTopSetDelta();
            world.version = 'v1';

            if(bundleRuns === 'after') {
                await postCompact();
            }
            const bundle = await bootContextOf(h.instances[0], 'compact');
            world.version = 'v2';
            if(bundleRuns === 'before') {
                await postCompact();
            }
            contextPolicy.markStateTopSetSeen(turnRead);

            const { delta } = await contextPolicy.stateTopSetDelta();
            expect(bundle).toContain('plan v1');
            expect(delta).toEqual({ added: [], removed: [], changed: ['/state/plan'] });
        });

        it('a change written while the bundle is rendered is reported, since the fingerprints are read before the text', async () => {
            const { h, world, loadHotState, contextPolicy, postCompact } = await openWithState();
            loadHotState.mockImplementation(() => {
                world.version = 'v1';
                return Promise.resolve('plan v0');
            });

            await bootContextOf(h.instances[0], 'compact');
            await postCompact();

            const { delta } = await contextPolicy.stateTopSetDelta();
            expect(delta.changed).toEqual(['/state/plan']);
        });

        it('a failed state read injects no bundle and moves no mark', async () => {
            const { h, world, loadStateTopSet, contextPolicy, postCompact } = await openWithState();
            contextPolicy.markEventsSeenAt(-5000);
            loadStateTopSet.mockImplementationOnce(() => Promise.reject(new Error('database is locked')));

            expect(await bootContextOf(h.instances[0], 'compact')).toBeUndefined();
            await postCompact();
            world.version = 'v1';

            const { delta } = await contextPolicy.stateTopSetDelta();
            expect(contextPolicy.eventsSinceMs()).toBe(-5000);
            expect(delta.changed).toEqual([]);
        });
    });

    it('R1: mutation guard — a restart_resume boot bundle never queries events, even when the context policy already carries an events mark (only \'compact\' reads the mark)', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        await h.resumeStore.save('conversation', 'sess-1');

        const { conductor, contextPolicy } = await createConversationConductor(h.params);
        // A mark set before the open — if the `kind === 'compact'` guard were ever weakened
        // (e.g. mutated to `true`), the restart_resume bundle would start reading events against
        // this mark instead of rendering none at all.
        contextPolicy.markEventsSeenAt(5000);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(h.contextBuilder.loadRecentEventsSince).not.toHaveBeenCalled();
    });

    it('R1: a fresh boot bundle ignores an events mark and reads the rolling 24h window', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.clock.advance(100_000);

        const { conductor, contextPolicy } = await createConversationConductor(h.params);
        contextPolicy.markEventsSeenAt(5000);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(h.contextBuilder.loadRecentEventsSince).toHaveBeenCalledTimes(1);
        expect(h.contextBuilder.loadRecentEventsSince).toHaveBeenCalledWith(24 * 60 * 60 * 1000, expect.any(Number), new Date(100_000));
    });

    describe('#62: the boot kind follows the open cause, not only the SDK source', () => {
        /** Opens a conversation conductor that resumes a stored `sess-1`, with one background task on the ledger. */
        async function openResumedWithTask(h: ReturnType<typeof build>) {
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            await h.resumeStore.save('conversation', 'sess-1');
            const result = await createConversationConductor(h.params);
            const openPromise = result.conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            await flush();
            result.ledgerStore.dispatch({
                type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-1', description: 'Refactor the widget', is_backgrounded: true }), at: new Date(0),
            });
            return result;
        }

        it('a boot-time resume with a live task on the ledger renders restart_resume with that task in its handshake', async () => {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            await h.resumeStore.save('conversation', 'sess-1');
            const { conductor, ledgerStore } = await createConversationConductor(h.params);
            ledgerStore.dispatch({
                type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-1', description: 'Refactor the widget', is_backgrounded: true }), at: new Date(0),
            });

            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const bootContext = handshakeOf(h.instances[0]);
            expect(bootContext).toContain('[BOOT BUNDLE · conversation · restart_resume]');
            expect(bootContext).toContain('## Background tasks\nRefactor the widget');
        });

        it('the identity reopen\'s resume pushes only the #62 reopen text, with no bundle', async () => {
            const h = build();
            await openResumedWithTask(h);
            h.identityGet.mockResolvedValue('I am Izzy, revised');
            h.fireIdentityChange();
            await flush();
            // #97: the reopen first waits out reopenTaskWaitMs for the still-running task.
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            await flush();
            expect(h.instances).toHaveLength(2);

            const handshake = handshakeOf(h.instances[1]);
            expect(handshake.startsWith('[BOOT] Session reopened at ')).toBe(true);
            expect(handshake).not.toContain('[BOOT BUNDLE');
        });

        it('a crash reopen\'s resume pushes no bundle either, though the ledger held a task at the crash', async () => {
            const h = build();
            await openResumedWithTask(h);

            h.instances[0].fail(new Error('worker crashed'));
            await flush();
            expect(h.instances).toHaveLength(2);

            expect(handshakeOf(h.instances[1])).not.toContain('[BOOT BUNDLE');
        });

        it('a compaction inside a reopened session still renders the compact bundle with the live tasks and advances the events mark', async () => {
            const h = build();
            const { ledgerStore, contextPolicy } = await openResumedWithTask(h);
            h.identityGet.mockResolvedValue('I am Izzy, revised');
            h.fireIdentityChange();
            await flush();
            await flush();
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            await flush();
            h.instances[1].emit(frames.init('sess-1'));
            await flush();

            ledgerStore.dispatch({
                type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-2', description: 'Fresh work', is_backgrounded: true }), at: new Date(0),
            });
            const markEventsSeenSpy = jest.spyOn(contextPolicy, 'markEventsSeen');

            const compactContext = await bootContextOf(h.instances[1], 'compact');

            expect(compactContext).toContain('[BOOT BUNDLE · conversation · compact]');
            expect(compactContext).toContain('## Background tasks\nFresh work');
            expect(markEventsSeenSpy).toHaveBeenCalledTimes(1);
        });

        it('a reopen that falls back to a fresh session appends the full fresh bundle to its reopen handshake, without the old session\'s tasks', async () => {
            const h = build();
            const { ledgerStore } = await openResumedWithTask(h);
            h.identityGet.mockResolvedValue('I am Izzy, revised');
            h.fireIdentityChange();
            await flush();
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            await flush();
            h.instances[1].fail(new Error('resume rejected by CLI'));
            await waitForHandshake(h.instances, 2);

            // The bundle was built before the replacement's init, while the ledger still listed
            // the old task; the reopen handshake already reported it as probably terminated, so
            // the fresh bundle must not call it running.
            expect(ledgerStore.get().tasks.map(task => task.description)).toEqual(['Refactor the widget']);
            const [explanation, bundle] = handshakeOf(h.instances[2]).split('Host handshake — no reply expected.\n\n');
            expect(explanation).toContain('Your working memory is re-seeded below.');
            expect(explanation).toContain('- Refactor the widget');
            expect(bundle.startsWith('[BOOT BUNDLE · conversation · fresh]')).toBe(true);
            expect(bundle).toContain('## Channels\n#general');
            expect(bundle).not.toContain('Refactor the widget');
            expect(bundle).not.toContain('## Background tasks');
        });
    });

    it('returns a LedgerStore for role \'conversation\'', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const result = await createConversationConductor(h.params);

        expect(result.ledgerStore.get().role).toBe('conversation');
    });

    it('Q12: threads a supplied healthRegistry into the context policy\'s healthNote gate', async () => {
        const healthRegistry = makeHealthRegistry({ summary: 'Email is offline.' });
        const h = build({ healthRegistry });
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { contextPolicy } = await createConversationConductor(h.params);

        expect(contextPolicy.healthNote()?.text).toBe('Email is offline.');
    });

    it('Q12: healthNote() always returns undefined when no healthRegistry is supplied', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { contextPolicy } = await createConversationConductor(h.params);

        expect(contextPolicy.healthNote()).toBeUndefined();
    });

    it('returns a compactionTelemetry subscribed to the ledgerStore, recording a compaction_started/compaction_completed pair as one completed record', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { ledgerStore, compactionTelemetry } = await createConversationConductor(h.params);

        ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(5) });
        ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(10) });

        expect(compactionTelemetry.getRecords()).toEqual([
            { startedAt: new Date(5), thresholdAtStart: DEFAULT_CONFIG.compactThresholdPercent, finishedAt: new Date(10) },
        ]);
    });

    it('compactionTelemetry reads the conductor\'s live threshold at each compaction_started, not a value cached at construction', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore, compactionTelemetry } = await createConversationConductor(h.params);
        conductor.setCompactionThresholdPercent(77);

        ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(0) });

        expect(compactionTelemetry.getRecords()).toHaveLength(1);
        expect(compactionTelemetry.getRecords()[0].thresholdAtStart).toBe(77);
    });

    // Q11: createConversationConductor wires createCompactionThresholdTuner to the ledgerStore
    // (and Q4's compactionTelemetry), so observed compaction intervals move the guard's live
    // threshold once a band is configured -- and the wrapped conductor object (the `submit`
    // spread wrapper) still exposes the change through its own getCompactionThresholdPercent.
    it('constructs a compaction threshold tuner that adjusts the wrapped conductor\'s threshold once a band is configured', async () => {
        const h = build({
            config: {
                ...DEFAULT_CONFIG,
                compactThresholdMinPercent: 10,
                compactThresholdMaxPercent: 90,
                compactTargetIntervalMs:    100,
            },
        });
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createConversationConductor(h.params);
        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent);

        // Three compaction cycles 1000ms apart -- far longer than the 100ms target -- give the
        // tuner two observed intervals, enough to take one bounded step down.
        for(let i = 0; i < 3; i += 1) {
            ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(i * 1000) });
            ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(i * 1000 + 500) });
        }

        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent - DEFAULT_STEP_PERCENT);
    });

    it('with all three tuner band fields unset, the guard threshold never leaves compactThresholdPercent across many observed compactions', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createConversationConductor(h.params);

        for(let i = 0; i < 5; i += 1) {
            ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(i * 1000) });
            ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(i * 1000 + 1) });
        }

        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent);
    });

    it('wires all thirteen MCP server instances into the session\'s SDK options, correctly keyed', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FULL_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(h.instances[0].receivedParams?.options.mcpServers).toEqual({
            memory:         FULL_MCP_SERVERS.memoryMcpServer,
            discord:        FULL_MCP_SERVERS.discordMcpServer,
            inbox:          FULL_MCP_SERVERS.inboxMcpServer,
            bsky:           FULL_MCP_SERVERS.bskyMcpServer,
            caldav:         FULL_MCP_SERVERS.caldavMcpServer,
            wikipedia:      FULL_MCP_SERVERS.wikipediaMcpServer,
            contacts:       FULL_MCP_SERVERS.contactsMcpServer,
            'user-context': FULL_MCP_SERVERS.personContextMcpServer,
            media:          FULL_MCP_SERVERS.mediaMcpServer,
            browser:        FULL_MCP_SERVERS.browserMcpServer,
            email:          FULL_MCP_SERVERS.emailMcpServer,
            health:         FULL_MCP_SERVERS.healthMcpServer,
            zotero:         FULL_MCP_SERVERS.zoteroMcpServer,
        });
    });

    it('carries the ledger\'s live task descriptions as activeTasks in the boot bundle', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createConversationConductor(h.params);
        ledgerStore.dispatch({
            type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-1', description: 'Refactor the widget' }), at: new Date(0),
        });
        expect(ledgerStore.get().tasks.map(task => task.description)).toContain('Refactor the widget');

        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toContain('## Background tasks\nRefactor the widget');
    });

    describe('recentUsers in a fresh bundle (reached through a crash reopen whose resume fails)', () => {
        /** Opens a conversation conductor and returns submit helpers against instance 0. */
        async function openForAuthors(h: ReturnType<typeof build>) {
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            const { conductor } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            async function submitDiscord(authorId: UserId | undefined, envelopeId: string): Promise<void> {
                const submitPromise = conductor.submit(
                    {
                        // Replayed Discord envelopes can lack the historical author's ID;
                        // this pins recordRecentAuthor's undefined guard.
                        id: envelopeId, mode: 'query', kind: 'discord', text: 'hi', channelId: createChannelId('chan-1'), authorId, origin: { role: 'human', platform: 'discord' }, createdAt: new Date(0),
                    },
                    { priority: 'urgent', requestingChannelId: createChannelId('chan-1') }
                );
                await flush();
                h.instances[0].emit(frames.resultSuccess());
                await submitPromise;
            }

            async function submitNonDiscord(envelopeId: string): Promise<void> {
                const submitPromise = conductor.submit(
                    {
                        // `task` is the one non-discord contract that carries an author.
                        id: envelopeId, mode: 'query', kind: 'task', text: 'note', authorId: createUserId('user-NON-DISCORD'), createdAt: new Date(0),
                    },
                    { priority: 'normal' }
                );
                await flush();
                h.instances[0].emit(frames.resultSuccess());
                await submitPromise;
            }

            /** Crashes instance 0, fails the resume, and returns the fresh fallback's bundle paragraph. */
            async function freshFallbackBundle(): Promise<string> {
                h.instances[0].fail(new Error('worker crashed'));
                await flush();
                h.instances[1].fail(new Error('resume rejected by CLI'));
                await waitForHandshake(h.instances, 2);
                const [, bundle] = handshakeOf(h.instances[2]).split('Host handshake — no reply expected.\n\n');
                expect(bundle.startsWith('[BOOT BUNDLE · conversation · fresh]')).toBe(true);
                return bundle;
            }

            return { submitDiscord, submitNonDiscord, freshFallbackBundle };
        }

        it('dedupes, and ignores non-discord and undefined authors', async () => {
            const h = build();
            const { submitDiscord, submitNonDiscord, freshFallbackBundle } = await openForAuthors(h);

            // 'user-A' appears twice — dedupe should keep it once, most recent.
            await submitDiscord(createUserId('user-A'), 'env-A1');
            await submitDiscord(createUserId('user-B'), 'env-B1');
            await submitDiscord(createUserId('user-A'), 'env-A2');
            // A non-discord envelope must not be recorded as a recent author.
            await submitNonDiscord('env-notify-1');
            // An undefined authorId must not blow up or be recorded.
            await submitDiscord(undefined, 'env-anon');

            const bundle = await freshFallbackBundle();
            // The whole section, exactly: nothing else rides along in the list (not even an
            // entry the list started with before any submit).
            expect(bundle.split('\n\n')).toContain('## Recently talking to\nuser-A\nuser-B');
            expect(bundle.match(/user-A/g)).toHaveLength(1);
            expect(bundle.match(/user-B/g)).toHaveLength(1);
            expect(bundle).not.toContain('user-NON-DISCORD');
        });

        it('caps at the ten most recent authors', async () => {
            const h = build();
            const { submitDiscord, freshFallbackBundle } = await openForAuthors(h);

            await submitDiscord(createUserId('user-A'), 'env-A1');
            await submitDiscord(createUserId('user-B'), 'env-B1');
            // Fill past the 10-entry cap.
            for(let i = 0; i < 10; i += 1) {
                // eslint-disable-next-line no-await-in-loop -- sequential submits against one fake session, deliberately serialised
                await submitDiscord(createUserId(`user-${i}`), `env-${i}`);
            }

            const bundle = await freshFallbackBundle();
            // Most-recent-first, deduped, capped at 10 — 'user-B' and 'user-A' (both submitted before
            // the fill loop) have been pushed out by the 10 later authors.
            expect(bundle).toContain('user-9');
            expect(bundle).toContain('user-0');
            expect(bundle).not.toContain('user-A');
            expect(bundle).not.toContain('user-B');
            expect(bundle).not.toContain('Stryker was here');
        });
    });

    it('classifies the SDK\'s "Operation aborted" stderr as an error, never debug — the session has no per-open interrupt flag threaded into isInterrupting', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();

        const { conductor } = await createConversationConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const options = h.instances[0].receivedParams?.options;
        options?.stderr?.('Operation aborted\nstack trace...');

        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).not.toHaveBeenCalled();
    });

    describe('R2: background-work wake-turn delivery wiring', () => {
        const BASE_HOOK_FIELDS = { session_id: 'sess-1', transcript_path: '/tmp/transcript', cwd: '/tmp' };

        function discordEnvelope(overrides: Partial<DiscordQueryEnvelope> = {}): DiscordQueryEnvelope {
            return {
                id: 'discord-1', mode: 'query', kind: 'discord', text: 'hello', channelId: createChannelId('chan-C'), authorId: createUserId('user-U'), origin: { role: 'human', platform: 'discord' }, createdAt: new Date(0), ...overrides,
            };
        }

        function postToolUseInput(overrides: Partial<PostToolUseHookInput> = {}): PostToolUseHookInput {
            return {
                ...BASE_HOOK_FIELDS, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { description: 'run a background thing' }, tool_response: { agentId: 'agent-X', status: 'async_launched' }, tool_use_id: 'tool-T', ...overrides,
            };
        }

        function userPromptSubmitInput(overrides: Partial<UserPromptSubmitHookInput> = {}): UserPromptSubmitHookInput {
            return {
                ...BASE_HOOK_FIELDS, hook_event_name: 'UserPromptSubmit', prompt: '<task-notification><task-id>agent-X</task-id><tool-use-id>tool-T</tool-use-id><output-file></output-file>done here</task-notification>', ...overrides,
            };
        }

        it('merges createTaskLaunchHooks with the live conductor/registry: a PostToolUse launch recorded during a real discord turn is adopted by its UserPromptSubmit wake, opening a channel-addressed task turn, and warns-and-drops before setWakeTurnDelivery is attached', async () => {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const options = h.instances[0].receivedParams?.options;
            const postToolUseHook = options?.hooks?.PostToolUse?.[0]?.hooks[0];
            const userPromptSubmitHook = options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
            expect(postToolUseHook).toBeDefined();
            expect(userPromptSubmitHook).toBeDefined();

            const discordResult = conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-C') });
            await flush();

            await postToolUseHook?.(postToolUseInput(), undefined, { signal: new AbortController().signal });

            h.instances[0].emit(frames.resultSuccess({ result: 'LAUNCHED' }));
            await discordResult;
            await flush();

            expect(h.journal.byKind('task_launched')).toEqual([
                expect.objectContaining({ taskId: 'agent-X', toolUseId: 'tool-T', channelId: createChannelId('chan-C'), authorId: createUserId('user-U') }),
            ]);

            await userPromptSubmitHook?.(userPromptSubmitInput(), undefined, { signal: new AbortController().signal });
            h.instances[0].emit(frames.assistantText('done here'));
            await flush();

            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'task', channelId: createChannelId('chan-C') });

            h.instances[0].emit(frames.resultSuccess({ result: 'done here' }));
            await flush();

            expect(h.journal.byKind('turn_completed').at(-1)).toMatchObject({ kind: 'task', responseText: 'done here' });
            expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ envelopeId: expect.any(String) }), 'wake turn settled before delivery was attached');
        });

        it('seeds the task-launch registry from task_launched rows read at boot, so a wake for a launch recorded by a PRIOR process still resolves its channel/author', async () => {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            h.journal.scriptReadSince([
                { type: 'task_launched', at: new Date(0), taskId: 'seed-task', toolUseId: 'seed-tool', toolName: 'Agent', envelopeId: 'seed-env', kind: 'discord', channelId: createChannelId('seeded-chan'), authorId: createUserId('seeded-user') },
            ]);

            const { conductor } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            conductor.adoptWakeTurn({ taskId: 'seed-task', toolUseId: 'seed-tool', summary: 'seeded summary' });
            h.instances[0].emit(frames.assistantText('seeded summary'));
            await flush();

            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'task', channelId: createChannelId('seeded-chan') });
        });

        it('setWakeTurnDelivery(fn) delivers a settled wake turn to the attached function instead of warning', async () => {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor, setWakeTurnDelivery } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const delivery = jest.fn(async () => undefined);
            setWakeTurnDelivery(delivery);

            conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'summary text' });
            h.instances[0].emit(frames.assistantText('summary text'));
            await flush();
            h.instances[0].emit(frames.resultSuccess({ result: 'summary text' }));
            await flush();

            expect(delivery).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', text: 'summary text' }), expect.objectContaining({ response: 'summary text' }));
            expect(h.logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'wake turn settled before delivery was attached');
        });
    });

    describe('session-peers block 2: peer-message hook wiring', () => {
        const PEER_PROMPT = '<cross-session-message from="uds:/tmp/cc-socks/94548.sock" from-name="Izzy-perch" from-mode="bypass">\nhow is the PR going?\n</cross-session-message>';

        it('registers createPeerMessageHooks alongside the task-launch UserPromptSubmit hook: a cross-session message opens a real peer turn on the live conductor', async () => {
            const h = build();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor } = await createConversationConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const matchers = h.instances[0].receivedParams?.options.hooks?.UserPromptSubmit;
            expect(matchers).toHaveLength(2);
            const peerHook = matchers?.[1]?.hooks[0];

            await peerHook?.({
                session_id: 'sess-1', transcript_path: '/tmp/transcript', cwd: '/tmp', hook_event_name: 'UserPromptSubmit', prompt: PEER_PROMPT,
            }, undefined, { signal: new AbortController().signal });
            h.instances[0].emit(frames.assistantText('going well'));
            await flush();

            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'peer' });

            h.instances[0].emit(frames.resultSuccess({ result: 'going well' }));
            await flush();

            expect(h.journal.byKind('turn_completed').at(-1)).toMatchObject({ kind: 'peer', responseText: 'going well' });
        });
    });
});

function buildPerch(overrides: Partial<CreatePerchConductorParams> = {}) {
    const { queryFn, instances } = fakeQueryFn();
    const clock = new FakeClock(0);
    const journal = new FakeJournal();
    const resumeStore = new FakeResumeStore();
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const identityGet = jest.fn(() => Promise.resolve('I am Izzy'));
    const identitySource = fakeIdentitySource();
    const { onChange: identityOnChange, revision: identityRevision, fireIdentityChange } = identitySource;
    const contextBuilder = fakeContextBuilder();
    const taskListReader = { buildTaskListSummary: jest.fn(() => Promise.resolve(undefined)) };

    const params: CreatePerchConductorParams = {
        config:        DEFAULT_CONFIG,
        queryFn,
        mcpShared:     {} as McpSharedDeps,
        mainModel:     'configured-main',
        fallbackModel: 'configured-fallback',
        contextBuilder,
        identityCache: { get: identityGet, onChange: identityOnChange, revision: identityRevision },
        taskListReader,
        journal,
        resumeStore,
        clock,
        logger,
        ...overrides,
    };

    return {
        params, instances, clock, journal, resumeStore, logger, identityGet, identityOnChange, identityRevision, fireIdentityChange,
        setIdentityRevision: identitySource.setRevision,
        contextBuilder, taskListReader,
    };
}

describe('createPerchConductor', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('builds MCP server instances exactly once, with role \'perch\' — distinct from conversation\'s \'conversation\' role', async () => {
        const h = buildPerch();
        const createInstancesSpy = jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        await createPerchConductor(h.params);

        expect(createInstancesSpy).toHaveBeenCalledTimes(1);
        expect(createInstancesSpy).toHaveBeenCalledWith(h.params.mcpShared, { role: 'perch' });
    });

    it('gets its own MCP server instance set, distinct from a conversation conductor built alongside it', async () => {
        const createInstancesSpy = jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const conversation = build();
        const perch = buildPerch();

        await createConversationConductor(conversation.params);
        await createPerchConductor(perch.params);

        expect(createInstancesSpy).toHaveBeenCalledTimes(2);
        expect(createInstancesSpy).toHaveBeenNthCalledWith(1, conversation.params.mcpShared, { role: 'conversation', inNotificationTurn: expect.any(Function) });
        expect(createInstancesSpy).toHaveBeenNthCalledWith(2, perch.params.mcpShared, { role: 'perch' });
    });

    it('passes the given emailServerFactory through to the perch instance set (unified tool set: perch triages the inbox too)', async () => {
        const h = buildPerch();
        const createInstancesSpy = jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FULL_MCP_SERVERS);
        const emailServerFactory = jest.fn();

        const { conductor } = await createPerchConductor({ ...h.params, emailServerFactory });
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(createInstancesSpy).toHaveBeenCalledWith(h.params.mcpShared, { role: 'perch', emailServerFactory });
        const mcpServersOption = h.instances[0].receivedParams?.options.mcpServers as Record<string, unknown>;
        expect(mcpServersOption.email).toBe(FULL_MCP_SERVERS.emailMcpServer);
        expect(h.instances[0].receivedParams?.options.allowedTools).toContain('mcp__email__*');
    });

    it('reports the process resident set size, not its heap use, to the ledger when a turn ends', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        jest.spyOn(process, 'memoryUsage').mockReturnValue({ rss: 987_654_321, heapTotal: 3, heapUsed: 2, external: 4, arrayBuffers: 5 });

        const { conductor, ledgerStore } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        const turn = conductor.submit({ id: 'env-rss', mode: 'query', kind: 'notification', text: 'tick', createdAt: new Date(0) }, { priority: 'normal' });
        await flush();
        h.instances[0].emit(frames.resultSuccess());
        await turn;

        expect(ledgerStore.get().process.rssBytes).toBe(987_654_321);
    });

    it('wires no browser MCP server for perch (the single WebView belongs to conversation), but does wire email, health and zotero', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FULL_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const mcpServersOption = h.instances[0].receivedParams?.options.mcpServers as Record<string, unknown>;
        expect(mcpServersOption.browser).toBeUndefined();
        expect(mcpServersOption.email).toBe(FULL_MCP_SERVERS.emailMcpServer);
        expect(mcpServersOption.memory).toBe(FULL_MCP_SERVERS.memoryMcpServer);
        expect(mcpServersOption.wikipedia).toBe(FULL_MCP_SERVERS.wikipediaMcpServer);
        expect(mcpServersOption.health).toBe(FULL_MCP_SERVERS.healthMcpServer);
        expect(mcpServersOption.zotero).toBe(FULL_MCP_SERVERS.zoteroMcpServer);
        expect(h.instances[0].receivedParams?.options.allowedTools).toContain('mcp__zotero__*');
    });

    it('defers an identity reopen until the open perch slot ends', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, slotHooks } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        slotHooks.onSlotStart();
        h.identityGet.mockResolvedValue('I am Izzy, revised');
        h.fireIdentityChange();
        await flush();
        await flush();

        // Mid-slot: the perch is thinking out loud on a clock, and a reopen would cut it off.
        expect(h.instances).toHaveLength(1);

        slotHooks.onSlotEnd();
        await flush();

        expect(h.instances).toHaveLength(2);
        expect(systemPromptOf(h.instances[1])).toContain('I am Izzy, revised');
    });

    it('reopens immediately when no slot is open', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockResolvedValue('I am Izzy, revised');
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(2);
        expect(h.journal.byKind('session_reopen_requested').at(-1)).toMatchObject({ reason: 'an identity change' });
    });

    it('reopens carrying the rebuilt perch prompt composed verbatim from the new identity text', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        // The identity blob is arbitrary memory text, so whitespace it carries belongs to the
        // prompt: the rebuild must pass the composer's own output through unmodified.
        const revised = 'I am Izzy, revised\n';
        h.identityGet.mockResolvedValue(revised);
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(2);
        expect(systemPromptOf(h.instances[1]).endsWith(revised)).toBe(true);
    });

    it('an identity change that renders the same prompt reopens nothing (perch)', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        // Not every identity-layer write changes what loadCoreIdentity renders.
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
    });

    it('a failing perch identity reload is logged, reopens nothing, and leaves the previous prompt in place', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        h.identityGet.mockRejectedValue(new Error('database throttled'));
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
        expect(h.journal.byKind('session_reopen_requested')).toHaveLength(0);
        expect(h.logger.error).toHaveBeenCalledWith(
            { error: expect.any(Error) }, 'Rebuilding the perch system prompt after an identity change failed'
        );

        // The half-finished rebuild must not have left a torn prompt behind: whatever opens next
        // (here a crash reopen) still carries the identity the failed reload never replaced.
        h.instances[0].fail(new Error('worker crashed'));
        await flush();

        expect(systemPromptOf(h.instances[1])).toContain('I am Izzy');
    });

    it('a load superseded mid-flight is discarded — its stale text never reaches a perch prompt', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        // The revision moves DURING the get(), exactly as a second write landing mid-load would:
        // this value is already superseded, and the newer change queues its own refresh.
        h.identityGet.mockImplementation(() => {
            h.setIdentityRevision(99);
            return Promise.resolve('stale identity');
        });
        h.fireIdentityChange();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
    });

    it('a perch identity write landing between the startup read and the subscription is still picked up', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        // The revision the factory captured before its own await no longer matches by the time it
        // subscribes — a write landed in that window and fired no listener anybody had registered.
        h.identityGet.mockImplementation(() => {
            h.setIdentityRevision(7);
            return Promise.resolve('I am Izzy');
        });

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        expect(h.identityGet.mock.calls.length).toBeGreaterThan(1);
    });

    it('two identity changes during one slot yield a single reopen at slot end', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, slotHooks } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        slotHooks.onSlotStart();
        h.identityGet.mockResolvedValue('identity one');
        h.fireIdentityChange();
        await flush();
        h.identityGet.mockResolvedValue('identity two');
        h.fireIdentityChange();
        await flush();
        await flush();

        slotHooks.onSlotEnd();
        await flush();

        expect(h.instances).toHaveLength(2);
        expect(systemPromptOf(h.instances[1])).toContain('identity two');

        // The pending flag must have been cleared by that reopen: a later slot with no new
        // identity change must not fire a redundant second reopen.
        slotHooks.onSlotStart();
        slotHooks.onSlotEnd();
        await flush();

        expect(h.instances).toHaveLength(2);
    });

    it('the deferred reopen is asked for exactly once, even after the reopen it fired has completed', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, slotHooks } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        slotHooks.onSlotStart();
        h.identityGet.mockResolvedValue('I am Izzy, revised');
        h.fireIdentityChange();
        await flush();
        await flush();

        slotHooks.onSlotEnd();
        await flush();
        expect(h.journal.byKind('session_reopen_requested')).toHaveLength(1);

        // Let the replacement finish opening. Until it does, the conductor swallows any further
        // request as "already reopening", which would hide a pending flag that was never cleared.
        h.instances[1].emit(frames.init('sess-2'));
        await flush();
        await flush();

        slotHooks.onSlotStart();
        slotHooks.onSlotEnd();
        await flush();

        // Nothing new has changed identity, so the second slot must ask for no reopen at all —
        // a still-set pending flag would journal a second request and churn the session.
        expect(h.journal.byKind('session_reopen_requested')).toHaveLength(1);
        expect(h.instances).toHaveLength(2);
    });

    it('a slot ending with no identity change pending reopens nothing', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, slotHooks } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;
        await flush();

        slotHooks.onSlotStart();
        slotHooks.onSlotEnd();
        await flush();
        await flush();

        expect(h.instances).toHaveLength(1);
    });

    it('builds the perch system prompt once from IdentityCache', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        expect(h.identityGet).toHaveBeenCalledTimes(1);

        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(systemPromptOf(h.instances[0])).toContain('I am Izzy');
        expect(systemPromptOf(h.instances[0])).toContain('This session: perch');
        expect(h.instances[0].receivedParams?.options.model).toBe('configured-main');
        expect(h.instances[0].receivedParams?.options.fallbackModel).toBe('configured-fallback');
    });

    it('registers the effort sub-agent tiers for perch too, carrying the Isambard sub-agent prompt', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const agents = h.instances[0].receivedParams?.options.agents;
        expect(Object.keys(agents ?? {})).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'general-purpose', 'luna-medium', 'deepseek-flash-low']));
        expect(agents?.high.prompt).toContain('I am Izzy');
        expect(agents?.high.prompt).toContain('sub-agent of Isambard');
    });

    it('passes the stored resume id through to the SDK options on open() — a distinct role-keyed resume store from conversation', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        await h.resumeStore.save('perch', 'sess-stored-perch');

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-stored-perch'));
        await openPromise;

        expect(h.instances[0].receivedParams?.options.resume).toBe('sess-stored-perch');
    });

    it('returns a LedgerStore for role \'perch\'', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const result = await createPerchConductor(h.params);

        expect(result.ledgerStore.get().role).toBe('perch');
    });

    it('returns a compactionTelemetry subscribed to the ledgerStore, recording a compaction_started/compaction_completed pair as one completed record', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { ledgerStore, compactionTelemetry } = await createPerchConductor(h.params);

        ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(5) });
        ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(10) });

        expect(compactionTelemetry.getRecords()).toEqual([
            { startedAt: new Date(5), thresholdAtStart: DEFAULT_CONFIG.compactThresholdPercent, finishedAt: new Date(10) },
        ]);
    });

    it('compactionTelemetry reads the conductor\'s live threshold at each compaction_started, not a value cached at construction', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore, compactionTelemetry } = await createPerchConductor(h.params);
        conductor.setCompactionThresholdPercent(88);

        ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(0) });

        expect(compactionTelemetry.getRecords()).toHaveLength(1);
        expect(compactionTelemetry.getRecords()[0].thresholdAtStart).toBe(88);
    });

    // Q11: createPerchConductor also wires createCompactionThresholdTuner (see the identical
    // createConversationConductor tests above for the reasoning).
    it('constructs a compaction threshold tuner that adjusts the conductor\'s threshold once a band is configured', async () => {
        const h = buildPerch({
            config: {
                ...DEFAULT_CONFIG,
                compactThresholdMinPercent: 10,
                compactThresholdMaxPercent: 90,
                compactTargetIntervalMs:    100,
            },
        });
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createPerchConductor(h.params);
        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent);

        for(let i = 0; i < 3; i += 1) {
            ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(i * 1000) });
            ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(i * 1000 + 500) });
        }

        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent - DEFAULT_STEP_PERCENT);
    });

    it('with all three tuner band fields unset, the guard threshold never leaves compactThresholdPercent across many observed compactions', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createPerchConductor(h.params);

        for(let i = 0; i < 5; i += 1) {
            ledgerStore.dispatch({ type: 'compaction_started', trigger: 'auto', at: new Date(i * 1000) });
            ledgerStore.dispatch({ type: 'compaction_completed', at: new Date(i * 1000 + 1) });
        }

        expect(conductor.getCompactionThresholdPercent()).toBe(DEFAULT_CONFIG.compactThresholdPercent);
    });

    it('a fresh boot open carries the perch fresh bundle (task list and perch context) in its [BOOT] handshake, and the SessionStart callback builds nothing for startup', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        (h.contextBuilder.buildPerchContext as ReturnType<typeof jest.fn>).mockResolvedValue('## Perch context\nQuiet night.');

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const startupContext = handshakeOf(h.instances[0]);
        expect(startupContext).toContain('[BOOT BUNDLE · perch · fresh]');
        expect(startupContext).toContain('Quiet night.');
        expect(startupContext).not.toContain('Stryker was here');
        expect(h.contextBuilder.buildPerchContext).toHaveBeenCalledTimes(1);

        await expect(bootContextOf(h.instances[0], 'startup')).resolves.toBeUndefined();
        expect(h.contextBuilder.buildPerchContext).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['rejects', () => Promise.reject(new Error('CalDAV unavailable'))],
        ['never settles', () => deferred<string>().promise],
    ] as const)('when the perch context build %s, the handshake still carries the recovery the conductor already journaled as lost', async (_label, perchContext) => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
            { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-no-text', kind: 'discord' },
            { type: 'turn_completed', at: new Date(1), envelopeId: 'env-no-text', kind: 'discord', responseText: 'an unsent reply' },
        ]);
        (h.contextBuilder.buildPerchContext as ReturnType<typeof jest.fn>).mockImplementation(perchContext);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.clock.advance(10_000);
        await waitForHandshake(h.instances, 0);
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toBe([
            '[BOOT BUNDLE · perch · fresh · recovery only]',
            'The rest of this boot context could not be loaded in time, so only what was lost at restart is listed here. Use your tools to look up anything else you need.',
            '## Background tasks lost at restart\nSummarize last week',
            '## Envelopes without a delivered response\nan unsent reply',
        ].join('\n\n'));
        expect(h.journal.byKind('task_lost').map(entry => entry.taskId)).toEqual(['task-orphan']);
    });

    it('when the perch build fails and nothing was lost, the handshake is the bare marker', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        (h.contextBuilder.buildPerchContext as ReturnType<typeof jest.fn>).mockRejectedValue(new Error('CalDAV unavailable'));

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
    });

    it('reports lost perch-started background tasks (recovery from the perch journal) in its boot bundle', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
        ]);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const startupContext = handshakeOf(h.instances[0]);

        expect(startupContext).toContain('Summarize last week');
    });

    it('falls back to the taskId when a lost task has no description', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            // A `task_started` row missing `description` cannot be constructed as a well-typed
            // `JournalEntry` (the field is required there) — this simulates real-world data that
            // predates the field or was written by a misbehaving caller, at the deserialization
            // boundary `readSince` actually returns through.
            { type: 'task_started', at: new Date(0), taskId: 'task-no-description' } as unknown as JournalEntry,
        ]);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const startupContext = handshakeOf(h.instances[0]);

        expect(startupContext).toContain('task-no-description');
    });

    it('a reply-less completed turn is not listed as an undelivered response in the perch handshake', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSince([
            { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-no-text', kind: 'discord' },
            { type: 'turn_completed', at: new Date(1), envelopeId: 'env-no-text', kind: 'discord' },
        ]);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const startupContext = handshakeOf(h.instances[0]);

        expect(startupContext).not.toContain('Envelopes without a delivered response');
        expect(startupContext).not.toContain('env-no-text');
    });

    it('a compaction bundle\'s own recovery read lists only the undelivered envelope that has response text', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        h.journal.scriptReadSince([
            { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-no-text', kind: 'discord' },
            { type: 'turn_completed', at: new Date(1), envelopeId: 'env-no-text', kind: 'discord' },
            { type: 'envelope_submitted', at: new Date(2), envelopeId: 'env-with-text', kind: 'discord' },
            { type: 'turn_completed', at: new Date(3), envelopeId: 'env-with-text', kind: 'discord', responseText: 'an unsent reply' },
        ]);
        const compactContext = await bootContextOf(h.instances[0], 'compact');

        expect(compactContext?.split('\n\n')).toContain('## Envelopes without a delivered response\nan unsent reply');
        expect(compactContext).not.toContain('env-no-text');
    });

    it('a compaction whose recovery read fails renders neither recovery section, and logs the degrade', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        h.journal.scriptReadSinceRejection(new Error('database unavailable'));
        const compactContext = await bootContextOf(h.instances[0], 'compact');

        expect(compactContext).toContain('[BOOT BUNDLE · perch · compact]');
        expect(compactContext).not.toContain('Background tasks lost at restart');
        expect(compactContext).not.toContain('Envelopes without a delivered response');
        expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'Perch boot-bundle recovery read failed; continuing with an empty recovery section');
    });

    it('R1: loadBootRecovery reads the perch journal from exactly 24h (RECOVERY_WINDOW_MS) before the clock\'s current time, at construction', async () => {
        const h = buildPerch();
        h.clock.advance(100_000);
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const readSinceSpy = jest.spyOn(h.journal, 'readSince');

        await createPerchConductor(h.params);

        expect(readSinceSpy).toHaveBeenCalledWith(100_000 - 24 * 60 * 60 * 1000);
    });

    it('the boot bundle takes its recovery from the conductor\'s own read, so a boot open reads the journal only at construction and in open() itself; a compaction reads fresh, from the clock\'s current time at that point', async () => {
        const h = buildPerch();
        h.clock.advance(100_000);
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const readSinceSpy = jest.spyOn(h.journal, 'readSince');

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        expect(handshakeOf(h.instances[0])).toContain('[BOOT BUNDLE · perch · fresh]');
        // One at construction (the task-launch seed), one in the conductor's boot recovery.
        expect(readSinceSpy).toHaveBeenCalledTimes(2);
        readSinceSpy.mockClear();

        h.clock.advance(5000);
        const compactContext = await bootContextOf(h.instances[0], 'compact');
        expect(compactContext).toContain('[BOOT BUNDLE · perch · compact]');
        expect(readSinceSpy.mock.calls).toEqual([[105_000 - 24 * 60 * 60 * 1000]]);
    });

    it('degrades to an empty recovery section (and logs a warning) when the journal readSince read fails', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        h.journal.scriptReadSinceRejection(new Error('database unavailable'));

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await expect(openPromise).resolves.toBeDefined();

        const startupContext = handshakeOf(h.instances[0]);

        expect(startupContext).toContain('[BOOT BUNDLE · perch · fresh]');
        expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), 'Perch boot-bundle recovery read failed; continuing with an empty recovery section');
        // Pins the catch branch's degrade-to-empty return value exactly (both `lostTasks` and
        // `undelivered`) — not just that the log fired: neither section header renders when both
        // lists are actually `[]`, catching an ArrayDeclaration mutant on either literal.
        expect(startupContext).not.toContain('Background tasks lost at restart');
        expect(startupContext).not.toContain('Envelopes without a delivered response');
    });

    describe('#62: the perch boot kind follows the open cause, not only the SDK source', () => {
        /** Opens a perch conductor (resuming `sess-1` when `stored`) over a journal that recovers one orphaned task, then spies `readSince`. */
        async function openPerchWithOrphan(h: ReturnType<typeof buildPerch>, stored: boolean) {
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-orphan', description: 'Summarize last week' },
            ]);
            if(stored) {
                await h.resumeStore.save('perch', 'sess-1');
            }
            const result = await createPerchConductor(h.params);
            const openPromise = result.conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            await flush();
            // Isolates the SessionStart hooks' own recovery reads from construction's and open()'s.
            const readSinceSpy = jest.spyOn(h.journal, 'readSince');
            return { ...result, readSinceSpy };
        }

        async function reopenForIdentity(h: ReturnType<typeof buildPerch>): Promise<void> {
            h.identityGet.mockResolvedValue('I am Izzy, revised');
            h.fireIdentityChange();
            await flush();
            await flush();
        }

        it('a boot resume renders restart_resume with the conductor\'s recovery in its handshake; a reopen\'s resume pushes only the #62 text and reads no journal', async () => {
            const h = buildPerch();
            const { readSinceSpy } = await openPerchWithOrphan(h, true);

            const bootContext = handshakeOf(h.instances[0]);
            expect(bootContext).toContain('[BOOT BUNDLE · perch · restart_resume]');
            expect(bootContext).toContain('## Background tasks lost at restart\nSummarize last week');
            expect(h.contextBuilder.buildPerchContext).not.toHaveBeenCalled();

            await reopenForIdentity(h);
            expect(h.instances).toHaveLength(2);
            const reopenHandshake = handshakeOf(h.instances[1]);
            expect(reopenHandshake.startsWith('[BOOT] Session reopened at ')).toBe(true);
            expect(reopenHandshake).not.toContain('[BOOT BUNDLE');
            expect(readSinceSpy).not.toHaveBeenCalled();
        });

        it('a boot resume with a live active task on the ledger renders it as a background task', async () => {
            const h = buildPerch();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            await h.resumeStore.save('perch', 'sess-1');
            const { conductor, ledgerStore } = await createPerchConductor(h.params);
            ledgerStore.dispatch({
                type: 'sdk_frame', frame: frames.taskStarted({ task_id: 'task-live', description: 'Watch the perch channel', is_backgrounded: true }), at: new Date(0),
            });

            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const bootContext = handshakeOf(h.instances[0]);
            expect(bootContext).toContain('[BOOT BUNDLE · perch · restart_resume]');
            expect(bootContext).toContain('## Background tasks\nWatch the perch channel');
        });

        it('a reopen that falls back to a fresh session re-seeds perch fully but renders no recovery and reads no journal', async () => {
            const h = buildPerch();
            (h.contextBuilder.buildPerchContext as ReturnType<typeof jest.fn>).mockResolvedValue('## Perch context\nQuiet night.');
            const { readSinceSpy } = await openPerchWithOrphan(h, true);
            await reopenForIdentity(h);
            h.instances[1].fail(new Error('resume rejected by CLI'));
            await waitForHandshake(h.instances, 2);

            const [explanation, bundle] = handshakeOf(h.instances[2]).split('Host handshake — no reply expected.\n\n');
            expect(explanation).toContain('Your working memory is re-seeded below.');
            expect(bundle.startsWith('[BOOT BUNDLE · perch · fresh]')).toBe(true);
            expect(bundle).toContain('Quiet night.');
            expect(bundle).not.toContain('Summarize last week');
            expect(bundle).not.toContain('## Background tasks lost at restart');
            expect(bundle).not.toContain('## Envelopes without a delivered response');
            expect(readSinceSpy).not.toHaveBeenCalled();
        });

        it('a compaction whose recovery read fails still builds, with an empty recovery section and the perch warning', async () => {
            const h = buildPerch();
            const { readSinceSpy } = await openPerchWithOrphan(h, false);
            h.logger.warn.mockClear();
            readSinceSpy.mockRejectedValue(new Error('database unavailable'));

            const compactContext = await bootContextOf(h.instances[0], 'compact');

            expect(compactContext).toContain('[BOOT BUNDLE · perch · compact]');
            expect(compactContext).not.toContain('Summarize last week');
            expect(h.logger.warn.mock.calls).toEqual([
                [expect.objectContaining({ err: expect.any(Error) }), 'Perch boot-bundle recovery read failed; continuing with an empty recovery section'],
            ]);
        });

        it('a compaction inside a reopened perch session still re-derives recovery from the journal', async () => {
            const h = buildPerch();
            const { readSinceSpy } = await openPerchWithOrphan(h, false);
            await reopenForIdentity(h);
            h.instances[1].emit(frames.init('sess-1'));
            await flush();

            const compactContext = await bootContextOf(h.instances[1], 'compact');

            expect(compactContext).toContain('[BOOT BUNDLE · perch · compact]');
            expect(compactContext).toContain('## Background tasks lost at restart\nSummarize last week');
            expect(readSinceSpy).toHaveBeenCalledTimes(1);
        });
    });

    it('PreCompact starts a compaction through the conductor; PostCompact completes it through the conductor', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor, ledgerStore } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const options = h.instances[0].receivedParams?.options;
        const preCompact = options?.hooks?.PreCompact?.[0]?.hooks[0];
        const postCompact = options?.hooks?.PostCompact?.[0]?.hooks[0];
        expect(preCompact).toBeDefined();
        expect(postCompact).toBeDefined();

        await preCompact?.({ trigger: 'auto', session_id: 'sess-1', hook_event_name: 'PreCompact' } as never, undefined, undefined as never);
        expect(ledgerStore.get().compaction).toBe('compacting');

        // PostCompact ends the compaction through the conductor even with no compact_boundary
        // frame (this test never emits one); perch has no ContextPolicy to reset.
        await expect(postCompact?.({ compact_summary: 'summary text', session_id: 'sess-1', hook_event_name: 'PostCompact' } as never, undefined, undefined as never)).resolves.toBeDefined();
        expect(ledgerStore.get().compaction).toBe('none');
        expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
    });

    it('classifies the SDK\'s "Operation aborted" stderr as an error, never debug — like conversation, perch has no per-open interrupt flag threaded into isInterrupting', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();

        const { conductor } = await createPerchConductor(h.params);
        const openPromise = conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const options = h.instances[0].receivedParams?.options;
        options?.stderr?.('Operation aborted\nstack trace...');

        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).not.toHaveBeenCalled();
    });

    describe('R2: background-work wake-turn delivery wiring', () => {
        const PERCH_BASE_HOOK_FIELDS = { session_id: 'sess-1', transcript_path: '/tmp/transcript', cwd: '/tmp' };

        function perchPostToolUseInput(overrides: Partial<PostToolUseHookInput> = {}): PostToolUseHookInput {
            return {
                ...PERCH_BASE_HOOK_FIELDS, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { description: 'run a background thing' }, tool_response: { agentId: 'agent-X', status: 'async_launched' }, tool_use_id: 'tool-T', ...overrides,
            };
        }

        function perchUserPromptSubmitInput(overrides: Partial<UserPromptSubmitHookInput> = {}): UserPromptSubmitHookInput {
            return {
                ...PERCH_BASE_HOOK_FIELDS, hook_event_name: 'UserPromptSubmit', prompt: '<task-notification><task-id>agent-X</task-id><tool-use-id>tool-T</tool-use-id><output-file></output-file>done here</task-notification>', ...overrides,
            };
        }

        it('merges createTaskLaunchHooks with the LIVE perch conductor (not just the registry): a PostToolUse launch recorded during a real perch turn is looked up and adopted through the actual captured hook callbacks, proving taskLaunchConductor\'s status()/adoptWakeTurn() pass-through actually reaches the real conductor', async () => {
            const h = buildPerch();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor } = await createPerchConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const options = h.instances[0].receivedParams?.options;
            const postToolUseHook = options?.hooks?.PostToolUse?.[0]?.hooks[0];
            const userPromptSubmitHook = options?.hooks?.UserPromptSubmit?.[0]?.hooks[0];
            expect(postToolUseHook).toBeDefined();
            expect(userPromptSubmitHook).toBeDefined();

            const perchEnvelope: QueryEnvelope = {
                id: 'perch-1', mode: 'query', kind: 'perch', text: 'perch turn', createdAt: new Date(0),
            };
            const perchResultPromise = conductor.submit(perchEnvelope, { priority: 'normal' });
            await flush();

            await postToolUseHook?.(perchPostToolUseInput(), undefined, { signal: new AbortController().signal });

            h.instances[0].emit(frames.resultSuccess({ result: 'LAUNCHED' }));
            await perchResultPromise;
            await flush();

            // taskLaunchConductor.status() only sees this launching turn's envelopeId/kind when
            // its call actually reaches the real, already-assigned conductor — the module doc's
            // "narrow window before conductorRef is assigned" fallback is never taken here.
            expect(h.journal.byKind('task_launched')).toEqual([
                expect.objectContaining({ taskId: 'agent-X', toolUseId: 'tool-T', kind: 'perch' }),
            ]);

            await userPromptSubmitHook?.(perchUserPromptSubmitInput(), undefined, { signal: new AbortController().signal });
            h.instances[0].emit(frames.assistantText('done here'));
            await flush();

            // taskLaunchConductor.adoptWakeTurn() likewise reached the real conductor: the wake
            // opened a genuine task turn, not a no-op.
            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'task' });

            h.instances[0].emit(frames.resultSuccess({ result: 'done here' }));
            await flush();
        });

        it('seeds the task-launch registry from task_launched rows read at boot, merges createTaskLaunchHooks, and rewrites the settled envelope\'s kind to \'perch\' before calling the attached delivery function', async () => {
            const h = buildPerch();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
            h.journal.scriptReadSince([
                {
                    type: 'task_launched', at: new Date(0), taskId: 'seed-task', toolUseId: 'seed-tool', toolName: 'Agent', envelopeId: 'seed-env', kind: 'perch', channelId: createChannelId('seeded-chan'), authorId: createUserId('seeded-user'),
                },
            ]);

            const { conductor, setWakeTurnDelivery } = await createPerchConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const options = h.instances[0].receivedParams?.options;
            expect(options?.hooks?.PostToolUse?.[0]?.hooks[0]).toBeDefined();
            expect(options?.hooks?.UserPromptSubmit?.[0]?.hooks[0]).toBeDefined();

            const delivery = jest.fn(async () => undefined);
            setWakeTurnDelivery(delivery);

            conductor.adoptWakeTurn({ taskId: 'seed-task', toolUseId: 'seed-tool', summary: 'perch task done' });
            h.instances[0].emit(frames.assistantText('perch task done'));
            await flush();
            h.instances[0].emit(frames.resultSuccess({ result: 'perch task done' }));
            await flush();

            // The seeded author proves the lookup happened; only the delivery projection drops
            // the seeded launch channel so an origin-first router still sends to perch-time.
            expect(delivery).toHaveBeenCalledWith(
                expect.objectContaining({
                    kind: 'perch', text: 'perch task done', authorId: createUserId('seeded-user'),
                }),
                expect.objectContaining({ response: 'perch task done' })
            );
            const delivered = delivery.mock.calls as unknown as [Record<string, unknown>][];
            expect(delivered[0]?.[0]).not.toHaveProperty('channelId');
        });

        it('warns and drops a settled wake turn before setWakeTurnDelivery is attached', async () => {
            const h = buildPerch();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor } = await createPerchConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'summary text' });
            h.instances[0].emit(frames.assistantText('summary text'));
            await flush();
            h.instances[0].emit(frames.resultSuccess({ result: 'summary text' }));
            await flush();

            expect(h.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ envelopeId: expect.any(String) }), 'wake turn settled before delivery was attached');
        });
    });

    describe('session-peers block 2: peer-message hook wiring', () => {
        const PEER_PROMPT = '<cross-session-message from="uds:/tmp/cc-socks/94548.sock" from-name="Izzy-main" from-mode="bypass">\nanything worth surfacing?\n</cross-session-message>';

        it('registers createPeerMessageHooks on the perch role too: a cross-session message opens a real peer turn on the live perch conductor', async () => {
            const h = buildPerch();
            jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

            const { conductor } = await createPerchConductor(h.params);
            const openPromise = conductor.open();
            await flush();
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            const matchers = h.instances[0].receivedParams?.options.hooks?.UserPromptSubmit;
            expect(matchers).toHaveLength(2);
            const peerHook = matchers?.[1]?.hooks[0];

            await peerHook?.({
                session_id: 'sess-1', transcript_path: '/tmp/transcript', cwd: '/tmp', hook_event_name: 'UserPromptSubmit', prompt: PEER_PROMPT,
            }, undefined, { signal: new AbortController().signal });
            h.instances[0].emit(frames.assistantText('nothing yet'));
            await flush();

            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'peer' });

            h.instances[0].emit(frames.resultSuccess({ result: 'nothing yet' }));
            await flush();

            expect(h.journal.byKind('turn_completed').at(-1)).toMatchObject({ kind: 'peer', responseText: 'nothing yet' });
        });
    });
});

/**
 * Block 4 (docs/plans/session-peers-and-quota.md): the composition root's ambient-line wiring —
 * ONE quota poller subscribed to both ledgers, and one memoized time-header provider per role
 * that appends the ambient lines composed from its own ledger and the other role's.
 */
describe('createSessionAmbience', () => {
    const TIMEZONE = 'America/Los_Angeles';
    /** The shape the poller's parser is built against (block 3's own `unifiedWindows`). */
    const USAGE_BODY = { five_hour: { utilization: 42 }, seven_day: { utilization: 61 } };

    function okResponse(body: unknown): QuotaFetchResponse {
        return { ok: true, status: 200, json: async () => body };
    }

    function ambienceHarness(overrides: {
        fetch?:                QuotaFetch
        anthropicQuotaSource?: 'provider' | 'sdk'
        preferVendorReport?:   boolean
        clockAt?:              number
    } = {}) {
        const clock = new FakeClock(overrides.clockAt ?? 0);
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
        const fetch = jest.fn<QuotaFetch>(overrides.fetch ?? (async () => okResponse(USAGE_BODY)));
        const ambience = createSessionAmbience({
            timezone: TIMEZONE, clock, logger,
            quota:    {
                fetch,
                preferVendorReport:   overrides.preferVendorReport ?? false,
                anthropicQuotaSource: overrides.anthropicQuotaSource,
            },
        });
        const conversation = createLedgerStore('conversation', { logger });
        const perch = createLedgerStore('perch', { logger });
        return { clock, logger, fetch, ambience, conversation, perch };
    }

    // formatTimeHeader reads the real clock at millisecond precision, and these tests compare
    // whole rendered headers — so the system time is pinned rather than raced.
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-09-09T22:07:00Z'));
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('dispatches one poll\'s quota into every registered ledger, including one registered after construction', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);
        h.ambience.register(h.perch);

        await h.ambience.quotaPoller.poll();

        expect(h.conversation.get().quota).toMatchObject({
            fiveHour: { utilization: 42, source: 'poll' }, sevenDay: { utilization: 61, source: 'poll' },
        });
        expect(h.perch.get().quota).toMatchObject({ fiveHour: { utilization: 42, source: 'poll' } });
    });

    it('requests a debounced follow-up poll only when a registered ledger sees a result frame', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);
        await h.ambience.quotaPoller.poll();
        h.clock.advance(30_000);

        h.conversation.dispatch({ type: 'turn_submitted', envelope: { id: 'e1', kind: 'discord', queuedAt: new Date(0) }, at: new Date(0) });
        h.conversation.dispatch({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.01 }), at: new Date(0) });
        await flush();

        expect(h.fetch).toHaveBeenCalledTimes(2);
    });

    it('does not poll for a non-result SDK frame, nor for a non-frame ledger event', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);
        await h.ambience.quotaPoller.poll();
        h.clock.advance(30_000);

        h.conversation.dispatch({ type: 'turn_submitted', envelope: { id: 'e1', kind: 'discord', queuedAt: new Date(0) }, at: new Date(0) });
        h.conversation.dispatch({ type: 'sdk_frame', frame: frames.assistantText('hello'), at: new Date(0) });
        await flush();

        expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('returns the plain time header for a role whose ledger has not been registered', () => {
        const h = ambienceHarness();

        expect(h.ambience.timeHeaderFor('conversation')()).toBe(formatTimeHeader());
    });

    it('passes the caller\'s user timezone straight through to formatTimeHeader', () => {
        const h = ambienceHarness();

        expect(h.ambience.timeHeaderFor('conversation')('Europe/London')).toBe(formatTimeHeader('Europe/London'));
    });

    it('appends the other role\'s ambient line to the header, from the other role\'s ledger', () => {
        const h = ambienceHarness();
        h.ambience.register(h.conversation);
        h.ambience.register(h.perch);

        expect(h.ambience.timeHeaderFor('conversation')()).toBe(`${formatTimeHeader()}\n- Perch: idle`);
        expect(h.ambience.timeHeaderFor('perch')()).toBe(`${formatTimeHeader()}\n- Conversation: idle`);
    });

    it('appends the quota line, with the shared-subscription note only on the first header that carries one', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);
        await h.ambience.quotaPoller.poll();

        const first = h.ambience.timeHeaderFor('conversation')();
        const second = h.ambience.timeHeaderFor('conversation')();

        expect(first).toContain('- Quota: \n```json');
        expect(first).toContain('"source": "direct_anthropic"');
        expect(first).toContain('Subscription quotas are shared; provider balances are separate.');
        expect(second).toContain('- Quota: \n```json');
        expect(second).toContain('"source": "direct_anthropic"');
        expect(second).not.toContain('Subscription quotas are shared; provider balances are separate.');
    });

    it('renders an SDK-only Anthropic estimate from provider history without exposing its skipped lookup', async () => {
        const generated = '2026-09-09T22:07:00Z';
        const reset = '2026-09-10T01:07:00Z';
        const tokenFields = {
            input_tokens: 100, output_tokens: 200, cache_creation_tokens: 300, cache_read_tokens: 400, total_tokens: 1000,
        };
        const report = {
            schema_version: 2,
            generated_at:   generated,
            providers:      [{
                provider:         'anthropic', status:           'partial', last_attempt:     generated,
                source_freshness: { cached: false, stale: false, age_seconds: 0 },
                errors:           [{ section: 'quota', code: 'credential_unavailable', retryable: false, message: 'report source unavailable' }],
                history:          {
                    collector:   'ccusage', coverage:    'local_only', cost_basis:  'calculated_api_reference_usd',
                    started_at:  generated, finished_at: generated,
                    seven_days:  {
                        since:  '2026-09-03T00:00:00Z', until:  '2026-09-09T00:00:00Z',
                        models: [{
                            log_source:  'claude', model:       'claude-sonnet-5', provider:    'anthropic', ...tokenFields,
                            cost_usd:    0.001, cost_status: 'available',
                        }],
                    },
                    blocks: [{
                        id:              'current', source:          'claude', start_time:      '2026-09-09T20:07:00Z', end_time:        reset,
                        actual_end_time: generated, is_active:       true, is_gap:          false, mixed_provider:  false, entries:         1,
                        ...tokenFields, cost_usd:        0.001, cost_status:     'available',
                        models:          [{ model: 'claude-sonnet-5', provider: 'anthropic' }],
                    }],
                },
                reference_prices: {
                    catalog:     'models.dev', observed_at: generated, unit:        'usd_per_million_tokens',
                    models:      [{ model: 'claude-haiku-4-5-20251001', input: 1, output: 1, cache_read: 1, cache_write: 1, eligible: true }],
                },
            }],
        };
        const h = ambienceHarness({
            anthropicQuotaSource: 'sdk', preferVendorReport:   true,
            clockAt:              Date.parse(generated), fetch:                async () => okResponse(report),
        });
        h.ambience.register(h.conversation);
        h.ambience.quotaPoller.start();
        await h.ambience.quotaPoller.poll();
        h.conversation.dispatch({
            type:  'sdk_frame', at:    new Date(generated),
            frame: {
                type:            'rate_limit_event',
                rate_limit_info: {
                    status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.2, resetsAt: Date.parse(reset) / 1000,
                },
                uuid:       '222a99c1-0000-4000-8000-000000000000',
                session_id: '9301c9ba-0000-4000-8000-000000000000',
            },
        });

        const header = h.ambience.timeHeaderFor('conversation')();
        expect(header).toContain('"quota_values": {');
        expect(header).toContain('"status": "ok"');
        expect(header).toContain('"last_update_source": "sdk_rate_limit_event"');
        expect(header).toContain('"estimate_tokens_remaining": 4000');
        expect(header).toContain('"estimate_model": "claude-haiku-4-5-20251001"');
        expect(header).toContain('"coverage": "local_only"');
        expect(header).not.toContain('"quota_lookup"');
        expect(header).not.toContain('credential_unavailable');
    });

    it('does not spend the one-time note on a header rendered before any quota is known', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);

        expect(h.ambience.timeHeaderFor('conversation')()).not.toContain('Subscription quotas are shared; provider balances are separate.');

        await h.ambience.quotaPoller.poll();

        expect(h.ambience.timeHeaderFor('conversation')()).toContain('Subscription quotas are shared; provider balances are separate.');
    });

    it('does not spend the one-time note on an ambient line that merely CONTAINS the quota prefix', async () => {
        const h = ambienceHarness();
        h.ambience.quotaPoller.start();
        h.ambience.register(h.conversation);
        h.ambience.register(h.perch);
        // The perch slot label is the only free text that can reach an ambient line, so it is what
        // distinguishes the quota line's PREFIX from a mere substring: a label that happens to read
        // 'Quota: ...' mid-line is not a quota reading and must not burn the one-time note.
        h.perch.dispatch({
            type:     'turn_submitted',
            at:       new Date(0),
            envelope: { id: 'env-perch', kind: 'perch', queuedAt: new Date(0), perch: { slot: 'Quota: reset imminent', endsAt: new Date(0) } },
        });

        const beforeQuota = h.ambience.timeHeaderFor('conversation')();
        expect(beforeQuota).toContain('Perch: slot "Quota: reset imminent"');
        expect(beforeQuota).not.toContain('Subscription quotas are shared; provider balances are separate.');

        await h.ambience.quotaPoller.poll();

        expect(h.ambience.timeHeaderFor('conversation')()).toContain('Subscription quotas are shared; provider balances are separate.');
    });

    it('renders a window whose reset is still 1ms in the future as open, on the session clock exactly', () => {
        const h = ambienceHarness({ clockAt: 1000 });
        h.ambience.register(h.conversation);
        h.ambience.register(h.perch);
        // A reset one millisecond after the session clock: still open. Any offset applied to
        // clock.now() before the render makes this window read as already expired.
        h.perch.dispatch({ type: 'quota_polled', quota: { fiveHour: { utilization: 42, resetsAt: new Date(1001) } }, at: new Date(0) });

        const header = h.ambience.timeHeaderFor('conversation')();

        expect(header).toContain('"resets_at": "1970-01-01T00:00:01.001Z"');
        expect(header).not.toContain('"status": "expired"');
    });

    it('returns the same provider instance for a role every time, so the one-time note is per session, not per producer', () => {
        const h = ambienceHarness();

        expect(h.ambience.timeHeaderFor('conversation')).toBe(h.ambience.timeHeaderFor('conversation'));
        expect(h.ambience.timeHeaderFor('perch')).not.toBe(h.ambience.timeHeaderFor('conversation'));
    });
});

describe('session lifecycle await boundaries', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it.each(['conversation', 'perch'] as const)('%s serializes deferred identity reloads so the latest identity wins', async (role) => {
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const h = role === 'conversation' ? build() : buildPerch();
        const first = deferred<string>();
        const second = deferred<string>();
        let secondStarted = false;
        let conductor: Awaited<ReturnType<typeof createConversationConductor>>['conductor'] | undefined;

        try {
            const created = role === 'conversation'
                ? await createConversationConductor(h.params as CreateConversationConductorParams)
                : await createPerchConductor(h.params);
            conductor = created.conductor;
            const openPromise = conductor.open();
            await waitUntil(() => h.instances.length === 1, `${role} initial query`);
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            h.identityGet
                .mockImplementationOnce(() => first.promise)
                .mockImplementationOnce(() => {
                    secondStarted = true;
                    return second.promise;
                });

            h.fireIdentityChange();
            await waitUntil(() => h.identityGet.mock.calls.length === 2, `${role} first identity reload`);
            h.fireIdentityChange();
            await new Promise<void>((resolve) => {
                // ast-grep-ignore: no-test-set-immediate -- stable event-loop checkpoint proves the second read stays gated
                setImmediate(resolve);
            });

            expect(secondStarted).toBe(false);

            first.resolve('identity one');
            await waitUntil(() => secondStarted, `${role} second identity reload`);
            second.resolve('identity two');
            await waitUntil(() => h.instances.length === 2, `${role} identity reopen`);

            expect(systemPromptOf(h.instances[1])).toContain('identity two');
        } finally {
            first.resolve('identity one');
            second.resolve('identity two');
            await Promise.allSettled([first.promise, second.promise]);
            try {
                const replacement = h.instances.at(1);
                if(replacement !== undefined) {
                    replacement.emit(frames.init('sess-2'));
                    await waitUntil(() => conductor?.status().sessionId === 'sess-2', `${role} replacement query cleanup`);
                }
            } finally {
                await conductor?.shutdown({ turnWaitMs: 0, deadlineMs: 1000 });
            }
        }
    });

    it.each(['conversation', 'perch'] as const)('%s retains ownership of a rejecting adopted-wake delivery', async (role) => {
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const h = role === 'conversation' ? build() : buildPerch();
        const delivery = deferred<void>();
        // Observe this promise independently so an AwaitDrop mutant cannot turn the test itself
        // into an unhandled-rejection test; the public contract is the conductor's own error log.
        void delivery.promise.catch(() => undefined);
        let conductor: Awaited<ReturnType<typeof createConversationConductor>>['conductor'] | undefined;

        try {
            const created = role === 'conversation'
                ? await createConversationConductor(h.params as CreateConversationConductorParams)
                : await createPerchConductor(h.params);
            conductor = created.conductor;
            const openPromise = conductor.open();
            await waitUntil(() => h.instances.length === 1, `${role} initial query`);
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            let deliveredKind: Envelope['kind'] | undefined;
            created.setWakeTurnDelivery((envelope) => {
                deliveredKind = envelope.kind;
                return delivery.promise;
            });

            conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background result' });
            h.instances[0].emit(frames.assistantText('background result'));
            h.instances[0].emit(frames.resultSuccess({ result: 'background result' }));
            await waitUntil(() => deliveredKind !== undefined, `${role} adopted-wake delivery`);

            delivery.reject(new Error('delivery failed'));
            await new Promise<void>((resolve) => {
                // ast-grep-ignore: no-test-set-immediate -- stable event-loop checkpoint lets the conductor observe the rejection
                setImmediate(resolve);
            });

            expect(deliveredKind).toBe(role === 'conversation' ? 'task' : 'perch');
            expect(h.logger.error).toHaveBeenCalledWith(
                { error: expect.objectContaining({ message: 'delivery failed' }) },
                'onWakeTurnSettled failed for an adopted wake turn'
            );
        } finally {
            delivery.reject(new Error('delivery cleanup'));
            await delivery.promise.catch(() => undefined);
            await conductor?.shutdown({ turnWaitMs: 0, deadlineMs: 1000 });
        }
    });
});

describe('ambient-line wiring on the conductors', () => {
    function fakeAmbience(): { ambience: SessionAmbience, provider: ReturnType<typeof jest.fn> } {
        const provider = jest.fn(() => '## Current Time\n- Perch: idle');
        const ambience: SessionAmbience = {
            register:      jest.fn(),
            timeHeaderFor: jest.fn(() => provider as TimeHeaderProvider),
            quotaPoller:   { start: jest.fn(), stop: jest.fn(), noteResult: jest.fn(), poll: jest.fn(async () => undefined) },
        };
        return { ambience, provider };
    }

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('registers the conversation ledger and takes its peer-message time header from the conversation provider', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const { ambience, provider } = fakeAmbience();

        const result = await createConversationConductor({ ...h.params, ambience });

        expect(ambience.register).toHaveBeenCalledWith(result.ledgerStore);
        expect(ambience.timeHeaderFor).toHaveBeenCalledWith('conversation');

        // The peer hook asks the provider for a fresh header per message, in the session's own timezone.
        const openPromise = result.conductor.open();
        await flush();
        h.instances[0].emit(frames.init('sess-1'));
        await openPromise;

        const matchers = h.instances[0].receivedParams?.options.hooks?.UserPromptSubmit;
        await matchers?.[1]?.hooks[0]?.({
            session_id:      'sess-1', transcript_path: '/tmp/t', cwd:             '/tmp', hook_event_name: 'UserPromptSubmit',
            prompt:          '<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="Izzy-perch" from-mode="bypass">\nping\n</cross-session-message>',
        }, undefined, { signal: new AbortController().signal });

        expect(provider).toHaveBeenCalledWith(DEFAULT_CONFIG.timezone);
    });

    it('registers the perch ledger and asks for the perch provider', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const { ambience } = fakeAmbience();

        const result = await createPerchConductor({ ...h.params, ambience });

        expect(ambience.register).toHaveBeenCalledWith(result.ledgerStore);
        expect(ambience.timeHeaderFor).toHaveBeenCalledWith('perch');
    });

    /** Opens the conductor fresh and returns the boot bundle its `[BOOT]` handshake carried (#98). */
    async function bootBundleText(conductor: { open: () => Promise<unknown> }, instances: FakeQuery[]): Promise<string> {
        const openPromise = conductor.open();
        await flush();
        instances[0].emit(frames.init('sess-1'));
        await openPromise;

        return handshakeOf(instances[0]);
    }

    it('opens the conversation boot bundle with the ambient header, in the session\'s own timezone', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const { ambience, provider } = fakeAmbience();

        const { conductor } = await createConversationConductor({ ...h.params, ambience });
        const text = await bootBundleText(conductor, h.instances);

        expect(text).toContain('## Current Time\n- Perch: idle');
        expect(provider).toHaveBeenCalledWith(DEFAULT_CONFIG.timezone);
    });

    it('opens the perch boot bundle with the ambient header, in the session\'s own timezone', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const { ambience, provider } = fakeAmbience();

        const { conductor } = await createPerchConductor({ ...h.params, ambience });
        const text = await bootBundleText(conductor, h.instances);

        expect(text).toContain('## Current Time\n- Perch: idle');
        expect(provider).toHaveBeenCalledWith(DEFAULT_CONFIG.timezone);
    });

    it('falls back to the bare time header in the boot bundle when no ambience is wired', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);

        const { conductor } = await createConversationConductor(h.params);
        const text = await bootBundleText(conductor, h.instances);

        // Compared structurally rather than against a fresh formatTimeHeader() call: that reads
        // the real clock at millisecond precision (see the note above createSessionAmbience's
        // tests), so an exact-text comparison races the header the bundle already rendered.
        const sections = text.split('\n\n');
        expect(sections[2]?.startsWith('## Current Time\n- UTC: ')).toBe(true);
        expect(sections[2]).not.toContain('\n- Perch:');
    });
});

describe('#39: each conductor factory wires its own turn synopsis producer', () => {
    beforeEach(() => {
        // #117: a setup-module mock retains calls from earlier files; counts must start at this test.
        mockGenerateTextWithSystemPrompt.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        mockGenerateTextWithSystemPrompt.mockReset();
        mockGenerateTextWithSystemPrompt.mockImplementation(originalGenerateTextWithSystemPrompt);
    });

    /** Replaces the file-level stub with a capturing one; returns every deps object it was attached with. */
    function captureAttachments(): AttachTurnSynopsisDeps[] {
        const captured: AttachTurnSynopsisDeps[] = [];
        jest.spyOn(turnSynopsisModule, 'attachTurnSynopsis').mockImplementation((deps: AttachTurnSynopsisDeps) => {
            captured.push(deps);
            return () => undefined;
        });
        return captured;
    }

    it('createConversationConductor attaches exactly once, to its own ledger and conductor, clock and thinking-content callback', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();
        const onThinkingContentUpdate = jest.fn();

        const result = await createConversationConductor({ ...h.params, onThinkingContentUpdate });

        expect(captured).toHaveLength(1);
        expect(captured[0]?.ledgerStore).toBe(result.ledgerStore);
        expect(captured[0]?.clock).toBe(h.clock);
        expect(captured[0]?.onThinkingContentUpdate).toBe(onThinkingContentUpdate);
        // The inner conductor: the wrapper result.conductor shares its subscribeTurn.
        expect(captured[0]?.conductor.subscribeTurn).toBe(result.conductor.subscribeTurn);
    });

    it('createPerchConductor attaches exactly once, to its own ledger and conductor, clock and thinking-content callback', async () => {
        const h = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();
        const onThinkingContentUpdate = jest.fn();

        const result = await createPerchConductor({ ...h.params, onThinkingContentUpdate });

        expect(captured).toHaveLength(1);
        expect(captured[0]?.ledgerStore).toBe(result.ledgerStore);
        expect(captured[0]?.conductor).toBe(result.conductor);
        expect(captured[0]?.clock).toBe(h.clock);
        expect(captured[0]?.onThinkingContentUpdate).toBe(onThinkingContentUpdate);
    });

    it('P14: the two sessions get distinct generator and budget instances', async () => {
        const conversation = build();
        const perch = buildPerch();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();

        await createConversationConductor(conversation.params);
        await createPerchConductor(perch.params);

        expect(captured).toHaveLength(2);
        expect(captured[0]?.generator).not.toBe(captured[1]?.generator);
        expect(captured[0]?.budget).not.toBe(captured[1]?.budget);
    });

    it('the attached budget reads the session clock: spent at once, open again after 12 s of clock time', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();

        await createConversationConductor(h.params);
        const budget = captured[0].budget;

        expect(budget.shouldGenerate()).toBe(true);
        expect(budget.shouldGenerate()).toBe(false);
        h.clock.advance(11_999);
        expect(budget.shouldGenerate()).toBe(false);
        h.clock.advance(1);
        expect(budget.shouldGenerate()).toBe(true);
    });

    it('the attached generator speaks with the identity read at construction', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();
        mockGenerateTextWithSystemPrompt.mockResolvedValueOnce('Chasing the thread');

        await createConversationConductor(h.params);
        const synopsis = await captured[0].generator.generateSynopsis({ phase: 'thinking', userMessage: 'what next' });

        expect(synopsis).toBe('Chasing the thread');
        const systemPrompt = mockGenerateTextWithSystemPrompt.mock.calls.at(-1)?.[0] as string[];
        expect(systemPrompt[0]).toContain('I am Izzy');
    });

    it('#106: the attached generator reads the session clock, not the wall clock', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        const captured = captureAttachments();
        mockGenerateTextWithSystemPrompt.mockResolvedValue('status');

        await createConversationConductor(h.params);
        const { generator } = captured[0];

        await generator.generateSynopsis({ phase: 'thinking', userMessage: 'first' });
        expect(mockGenerateTextWithSystemPrompt).toHaveBeenCalledTimes(1);

        // Still within the generator's 2s Haiku cooldown on h.clock — served from cache, not a new call.
        h.clock.advance(1999);
        await generator.generateSynopsis({ phase: 'thinking', userMessage: 'second' });
        expect(mockGenerateTextWithSystemPrompt).toHaveBeenCalledTimes(1);

        // Past the cooldown on h.clock — a new Haiku call fires. This fails if sessions.ts wired
        // Date.now() (or any clock other than h.clock) into the generator's `now`.
        h.clock.advance(2);
        await generator.generateSynopsis({ phase: 'thinking', userMessage: 'third' });
        expect(mockGenerateTextWithSystemPrompt).toHaveBeenCalledTimes(2);
    });

    it('end to end: a seeded turn on the conversation ledger gets its synopsis from the real producer', async () => {
        const h = build();
        jest.spyOn(mcpServersModule, 'createMcpServerInstances').mockReturnValue(FAKE_MCP_SERVERS);
        (turnSynopsisModule.attachTurnSynopsis as unknown as { mockRestore: () => void }).mockRestore();
        mockGenerateTextWithSystemPrompt.mockResolvedValue('Chasing the thread');

        const { ledgerStore } = await createConversationConductor(h.params);
        ledgerStore.dispatch({
            type: 'turn_submitted', envelope: { id: 'env-1', kind: 'discord', queuedAt: new Date(0), seed: 'find the bug' }, at: new Date(0),
        });
        await flush();

        expect(ledgerStore.get().turn?.synopsis).toBe('Chasing the thread');
    });
});

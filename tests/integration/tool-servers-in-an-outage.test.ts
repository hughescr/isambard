/**
 * What the tools of every tool server do while a service is down. The servers are the ones that
 * the real conductors hand to the SDK, under the names that Izzy sees.
 */
import { beforeEach, describe, expect, jest, test } from 'bun:test';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { FakeClock } from '../helpers/fake-clock';
import { makeHealthEntry, makeHealthRegistry } from '../helpers/fake-health-registry';
import { FakeJournal } from '../helpers/fake-journal';
import { fakeQueryFn } from '../helpers/fake-query';
import { FakeResumeStore } from '../helpers/fake-resume-store';
import { noKeywordSearch } from '../helpers/no-keyword-search';
import { noRevisions } from '../helpers/no-revisions';
import * as frames from '../helpers/sdk-frames';
import { mockLogger, textContent } from '../setup';
import { PersonHistoryCoordinator, type PlatformHistoryProvider, type SessionRole } from '@/agent';
import { createMcpSharedDeps, type MCPServersOptions } from '@/app/mcp-servers';
import { createConversationConductor, createPerchConductor, type CreateConversationConductorParams } from '@/app/sessions';
import { sessionConfigSchema } from '@/config/schemas';
import { setupEmail, type EmailSetupOptions } from '@/integrations/discord/setup/email-setup';
import type { ReconnectionLoop } from '@/services';
import type { ContactBackend } from '@/storage';

type Service = 'discord' | 'bsky' | 'email' | 'caldav';
type ToolHandler = (args: Record<string, unknown>) => Promise<CallToolResult>;

/**
 * Every server and every tool, written out by hand. A new one fails here until somebody decides
 * what it does in an outage: a server needs a `service`, or a reason why it needs none.
 */
const SERVERS: Record<string, { tools: string[] } & ({ service: Service, doNotRefuse?: string[] } | { noService: string })> = {
    discord: {
        service:     'discord',
        tools:       ['searchMessages', 'getRecentMessages', 'getMessageById', 'sendDiscordMessage', 'askUserQuestion', 'addReaction', 'muteChannel', 'unmuteChannel', 'listChannels'],
        doNotRefuse: ['sendDiscordMessage'], // a plain message waits in the outbox instead
    },
    inbox: {
        service: 'discord',
        tools:   ['getUnreadOverview', 'getChannelSummary', 'fetchMessages', 'markAsRead', 'markChannelRead'],
    },
    bsky: {
        service: 'bsky',
        tools:   ['getFeed', 'getNotifications', 'searchPosts', 'getPost', 'getProfile', 'getAuthorFeed', 'likePost', 'follow', 'unfollow', 'sendPost', 'replyToPost', 'listConversations', 'getDirectMessages', 'sendDirectMessage', 'listRejectedPosts', 'clearRejection', 'clearAllRejections'],
    },
    email: {
        service: 'email',
        tools:   ['checkInbox', 'getEmailContent', 'getEmailThread', 'archiveEmail', 'searchEmail', 'sendEmail', 'replyToEmail', 'deleteDraft', 'amendAndResubmitDraft', 'getRejectedDrafts'],
    },
    caldav: {
        service: 'caldav',
        tools:   ['getCalendarEvents', 'getUpcomingEvents', 'listUserCalendars'],
    },
    memory: {
        noService: 'the local database',
        tools:     ['view', 'storeSelf', 'storeUserMemory', 'logEvent', 'search', 'search_content', 'list', 'listTags', 'deleteMemory', 'updateTags', 'listRevisions', 'viewRevision', 'restoreRevision'],
    },
    contacts: {
        noService: 'the local database; its approval cards wait in the outbox',
        tools:     ['lookupContact', 'lookupContactId', 'requestContactCreate', 'requestContactUpdate', 'listContacts'],
    },
    'user-context': {
        noService: 'answers from the platforms that are up, and names those that are not',
        tools:     ['getPersonContext'],
    },
    health: {
        noService: 'reports the outage itself',
        tools:     ['getServiceHealth'],
    },
    wikipedia: {
        noService: 'a public site that the health registry does not watch',
        tools:     ['getRandomArticle', 'getArticle'],
    },
    zotero: {
        noService: 'a public site that the health registry does not watch',
        tools:     ['searchLibrary', 'getItems', 'listCollections', 'addPapers', 'addItems', 'attachPdfs', 'downloadAttachments', 'updateItems', 'writeNotes', 'manageCollections', 'trashOrRestore'],
    },
    media: {
        noService: 'local programs',
        tools:     ['analyzeVideoFromUrl', 'analyzeLocalVideo', 'getVideoFrames', 'generateSpectrogramFromAudio'],
    },
    browser: {
        noService: 'a local browser',
        tools:     ['navigate', 'reload', 'goBack', 'goForward', 'getState', 'getBodyText', 'getFullHTML', 'getLinks', 'click', 'type', 'press', 'scrollBy', 'scrollTo', 'screenshot', 'evaluate', 'resize', 'waitForSelector', 'getConsoleLogs', 'closeBrowser'],
    },
};

/** Tools that can end in an approval card in Discord, so they refuse while Discord is down. */
const MAY_NEED_APPROVAL = { bsky: ['replyToPost', 'sendDirectMessage'], email: ['sendEmail', 'replyToEmail', 'amendAndResubmitDraft'] };

/** NOT a rule: these never ask for approval, but today their guard refuses while Discord is down. Remove a name here when its guard is repaired. */
const REFUSES_TODAY_WITHOUT_NEED = { bsky: ['sendPost'], email: [] };

/** Arguments that satisfy the tools that run; a tool that refuses never looks at them. */
const ARGUMENTS = { channelId: '800000000000000001', content: 'Hello', text: 'Hello' };

/** Alice, whom Izzy can reach on every platform. */
const ALICE = {
    personId:    'alice',
    displayName: 'Alice',
    identifiers: [{ platform: 'discord', value: 'alice#1' }, { platform: 'email', value: 'alice@example.com' }, { platform: 'bsky', value: 'alice.bsky.social' }],
};

async function flush(): Promise<void> {
    for(let turn = 0; turn < 60; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
    }
}

describe('the tools of a session in an outage', () => {
    /** Every call that reached a service, by the name of the method. */
    const reached: string[] = [];
    const loops = { discord: { triggerNow: jest.fn() }, bsky: { triggerNow: jest.fn() }, email: { triggerNow: jest.fn() } };
    const sendText = jest.fn(async () => ({ status: 'queued' as const, outboxId: 'outbox-1', mayBePosted: false, sentMessageIds: [], chunkCount: 1 }));

    beforeEach(() => {
        reached.length = 0;
        jest.clearAllMocks();
    });

    /** Stands for the connection to a service: each method only records that it was called. */
    function connection<T>(): T {
        return new Proxy({}, { get: (_target, method) => () => void reached.push(String(method)) }) as T;
    }

    /** The history of a person on `platform`: one line, and a record of the read. */
    function historyOn(platform: PlatformHistoryProvider['platform']): PlatformHistoryProvider {
        return {
            platform,
            fetchHistory: async () => {
                reached.push(`history on ${platform}`);
                return { platform, entries: [{ platform, timestamp: '2026-12-01T12:00:00Z', summary: `lunch, says ${platform}`, direction: 'inbound' }], coverage: 'complete', truncated: false, failures: [] };
            },
        };
    }

    /** The tool servers in the SDK options of a session of `role`, while only the services in `up` work. */
    async function serversWith(up: Partial<Record<Service, boolean>>, role: SessionRole = 'conversation'): Promise<Record<string, McpServerConfig>> {
        const healthRegistry = makeHealthRegistry({
            available: up,
            entries:   Object.fromEntries(Object.entries(up).map(([service, works]) => [service, makeHealthEntry({ state: works ? 'online' : 'offline' })])),
        });
        const loop = (service: keyof typeof loops): ReconnectionLoop => loops[service] as unknown as ReconnectionLoop;
        const email = await setupEmail({
            emailConfig:      { sendReservoirCapacity: 10, sendReservoirRefillRatePerHour: 10 },
            wildDuckClient:   connection(),
            healthRegistry,
            reconnectionLoop: loop('email'),
        } as unknown as EmailSetupOptions); // boundary cast: only the parts that the email tools use
        const historyCoordinator = new PersonHistoryCoordinator({
            contactBackend: { fuzzyLookup: async () => [ALICE] } as unknown as ContactBackend, // boundary cast: the only method that a look-up by name uses
            providers:      [historyOn('discord'), historyOn('email'), historyOn('bsky')],
        });
        const mcpShared = createMcpSharedDeps({
            memoryBackend:             connection(),
            memoryKeywordSearch:       noKeywordSearch,
            memoryRevisions:           noRevisions,
            messageSearchService:      connection(),
            discordClient:             connection(),
            discordCapability:         { isReady: () => up.discord === true, sendText },
            verifiedSender:            connection(),
            channelRegistry:           { getCachedChannels: () => [] },
            inboxManager:              connection(),
            bskyClient:                connection(),
            bskyRejectionBackend:      connection(),
            caldavClient:              connection(),
            caldavRegistry:            connection(),
            contacts:                  {},
            historyCoordinator,
            browserAdapter:            {},
            browserMaxScreenshotBytes: 1,
            browserMaxTextBytes:       1,
            zotero:                    {},
            healthRegistry,
            discordReconnectionLoop:   loop('discord'),
            bskyReconnectionLoop:      loop('bsky'),
            emailReconnectionLoop:     loop('email'),
        } as unknown as MCPServersOptions); // boundary cast: only the parts that a tool reaches in these cases

        const { queryFn, instances } = fakeQueryFn();
        const params = {
            config:              sessionConfigSchema.parse({}),
            queryFn,
            mcpShared,
            emailServerFactory:  email.createEmailMcpServerInstance,
            mainModel:           'main',
            fallbackModel:       'fallback',
            contextBuilder:      { loadHotState: async () => '', loadRecentEventsSince: async () => [], loadStateTopSet: async () => [], buildPerchContext: async () => '', loadCalendarAgenda: async () => ({ events: [], failed: [], unread: [] }) },
            identityCache:       { get: async () => 'I am Izzy', onChange: () => () => undefined, revision: () => 0 },
            taskListReader:      { buildTaskListSummary: async () => undefined },
            channelListProvider: async () => '#general',
            journal:             new FakeJournal(),
            resumeStore:         new FakeResumeStore(),
            clock:               new FakeClock(),
            logger:              mockLogger,
        } as unknown as CreateConversationConductorParams; // boundary cast: the context builder is a partial fake
        const { conductor } = role === 'perch' ? await createPerchConductor(params) : await createConversationConductor(params);
        const opened = conductor.open();
        await flush();
        instances[0].emit(frames.init('session'));
        await opened;
        return instances[0].receivedParams!.options.mcpServers!;
    }

    /** The registered tools of `server`, by name. */
    function toolsOf(server: McpServerConfig): Record<string, ToolHandler> {
        const { instance } = server as unknown as { instance: { _registeredTools: Record<string, { handler: ToolHandler }> } };
        return Object.fromEntries(Object.entries(instance._registeredTools).map(([name, { handler }]) => [name, handler]));
    }

    /** Which of the `expected` tools of `server` answer a call with an error that contains `reason`. */
    async function refusing(server: McpServerConfig, expected: string[], reason: string): Promise<string[]> {
        const tools = toolsOf(server);
        const answers = await Promise.all(expected.map(async name => ({ name, answer: await tools[name](ARGUMENTS) })));
        return answers.filter(({ answer }) => answer.isError === true && textContent(answer.content[0]).includes(reason)).map(({ name }) => name);
    }

    test.each([
        ['conversation', Object.keys(SERVERS)],
        ['perch', Object.keys(SERVERS).filter(name => name !== 'browser')], // one browser, so only one session has it
    ] as const)('the %s session has exactly the servers and tools that are listed here', async (role, names) => {
        const servers = await serversWith({}, role);
        const found = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, new Set(Object.keys(toolsOf(server)))]));
        expect(found).toEqual(Object.fromEntries(names.map(name => [name, new Set(SERVERS[name].tools)])));
    });

    const guarded = Object.entries(SERVERS).flatMap(([name, server]) => ('service' in server ? [[name, server] as const] : []));

    test.each(guarded)('%s: its tools refuse, reach nothing, and ask for a reconnection', async (name, { service, tools, doNotRefuse = [] }) => {
        const servers = await serversWith({ discord: true, bsky: true, email: true, caldav: true, [service]: false });
        const refuse = tools.filter(tool => !doNotRefuse.includes(tool));

        expect(await refusing(servers[name], tools, `The ${service} service is currently offline.`)).toEqual(refuse);
        expect(reached).toEqual([]);
        // The calendar has no reconnection loop: every call opens its own connection.
        expect(Object.values(loops).map(({ triggerNow }) => triggerNow.mock.calls.length))
            .toEqual(['discord', 'bsky', 'email'].map(loop => (loop === service ? refuse.length : 0)));
    });

    test.each(['bsky', 'email'] as const)('%s: while Discord is down, only what may need an approval refuses, and what refuses today without need', async (name) => {
        const servers = await serversWith({ discord: false, bsky: true, email: true });
        const refuse = await refusing(servers[name], SERVERS[name].tools, `The ${name} service is online, but discord (needed for admin approval) is currently offline.`);
        expect(new Set(refuse)).toEqual(new Set([...MAY_NEED_APPROVAL[name], ...REFUSES_TODAY_WITHOUT_NEED[name]]));
    });

    test('a plain Discord message is queued while Discord is down; one with a thread, which cannot wait, is refused', async () => {
        const { discord } = await serversWith({});
        const { sendDiscordMessage: send } = toolsOf(discord);

        const queued = await send(ARGUMENTS);
        expect(queued.isError).toBeUndefined();
        expect(JSON.parse(textContent(queued.content[0]))).toMatchObject({ status: 'queued', delivered: false, outboxId: 'outbox-1' });
        expect(sendText).toHaveBeenCalledWith(ARGUMENTS.channelId, 'Hello', { replyToMessageId: undefined, priority: 'high', type: 'agent_response' });

        const refused = await send({ ...ARGUMENTS, createThread: true, threadName: 'Plans' });
        expect(refused.isError).toBe(true);
        expect(textContent(refused.content[0])).toContain('The discord service is currently offline.');
        expect(sendText).toHaveBeenCalledTimes(1);
        expect(reached).toEqual([]);
    });

    test("a person's history is read from the platform that is up, and names the others", async () => {
        const servers = await serversWith({ discord: true, email: false, bsky: false });
        const answer = await toolsOf(servers['user-context']).getPersonContext({ identifier: 'Alice', timeRange: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-02T00:00:00Z' } });

        expect(reached).toEqual(['history on discord']);
        const { history, coverage } = JSON.parse(textContent(answer.content[0])) as { history: string, coverage: object };
        expect(history).toContain('lunch, says discord');
        expect(coverage).toMatchObject({ queried: ['discord'], unavailable: ['email', 'bsky'], notConfigured: [] });
    });
});

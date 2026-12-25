import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { Client, Message, TextChannel } from 'discord.js';
import { makeHealthRegistry } from '../../helpers/fake-health-registry';
import { noKeywordSearch } from '../../helpers/no-keyword-search';
import { noRevisions } from '../../helpers/no-revisions';
import type { BrowserAdapter, PersonHistoryCoordinator, QuestionRegistry } from '@/agent';
import * as browserMcpModule from '@/agent/browser-mcp-server';
import * as bskyMcpModule from '@/agent/bsky-mcp-server';
import * as caldavMcpModule from '@/agent/caldav-mcp-server';
import * as contactsMcpModule from '@/agent/contacts-mcp-server';
import * as discordInboxMcpModule from '@/agent/discord-inbox-mcp-server';
import * as discordMcpModule from '@/agent/discord-mcp-server';
import * as healthMcpModule from '@/agent/health-mcp-server';
import * as mediaMcpModule from '@/agent/media-mcp-server';
import * as memoryMcpModule from '@/agent/memory-mcp-server';
import * as personContextMcpModule from '@/agent/person-context-mcp-server';
import { createChannelId } from '@/agent/types';
import * as wikipediaMcpModule from '@/agent/wikipedia-mcp-server';
import * as zoteroMcpModule from '@/agent/zotero-mcp-server';
import { createMcpServerInstances, createMcpSharedDeps, type MCPServersOptions } from '@/app/mcp-servers';
import * as bskyCheckpointModule from '@/integrations/bsky/checkpoint';
import type { BskyCheckpointManager } from '@/integrations/bsky/checkpoint/checkpoint-manager';
import type { BlueskyClient } from '@/integrations/bsky/client';
import type { CalDAVClient, CalendarRegistryBackend } from '@/integrations/caldav';
import * as channelRegistryModule from '@/integrations/discord/channel-registry';
import type { DMTracker } from '@/integrations/discord/channel-registry/dm-tracker';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import { splitMessage } from '@/integrations/discord/messages';
import type { ZoteroDeps } from '@/integrations/zotero';
import type { ReconnectionLoop, TokenBucketRateLimiter } from '@/services';
import type { ContactBackend, PersonAllowlist } from '@/storage';
import type { MemoryToolBackend } from '@/storage/memory-tool/backend';
import type { OperationalStateStore } from '@/storage/operational-state';

/** The servers that every session has, whatever is configured. */
const ALWAYS = ['memory', 'discord', 'inbox', 'wikipedia', 'media', 'health'];

describe('createMcpServerInstances', () => {
    const dmTracker = { resolveUserByName: mock(async () => ({ status: 'not_found' as const })) } as unknown as DMTracker;
    const checkpointManager = {} as unknown as BskyCheckpointManager;
    const healthRegistry = makeHealthRegistry();
    const reconnectionLoop = {} as unknown as ReconnectionLoop;

    /** Replaces the builder of a server by one that returns a new object with the server's name at each call. */
    const fake = (name: string) => () => ({ name }) as unknown as McpSdkServerConfigWithInstance;
    const spies = {
        dmTracker:  spyOn(channelRegistryModule, 'DMTracker'),
        checkpoint: spyOn(bskyCheckpointModule, 'BskyCheckpointManager'),
        memory:     spyOn(memoryMcpModule, 'createMemoryMCPServer'),
        discord:    spyOn(discordMcpModule, 'createDiscordMCPServer'),
        inbox:      spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer'),
        bsky:       spyOn(bskyMcpModule, 'createBskyMCPServer'),
        caldav:     spyOn(caldavMcpModule, 'createCaldavMCPServer'),
        wikipedia:  spyOn(wikipediaMcpModule, 'createWikipediaMCPServer'),
        contacts:   spyOn(contactsMcpModule, 'createContactsMCPServer'),
        person:     spyOn(personContextMcpModule, 'createPersonContextMCPServer'),
        media:      spyOn(mediaMcpModule, 'createMediaMCPServer'),
        browser:    spyOn(browserMcpModule, 'createBrowserMCPServer'),
        health:     spyOn(healthMcpModule, 'createHealthMCPServer'),
        zotero:     spyOn(zoteroMcpModule, 'createZoteroMCPServer'),
    };

    let options: MCPServersOptions;

    /** Everything that is optional. */
    const optional = {
        bsky:               { client: {} as BlueskyClient, allowlist: {} as PersonAllowlist, rateLimiter: {} as TokenBucketRateLimiter, sendApprovalRequest: mock(async () => undefined), reconnectionLoop },
        calendar:           { client: {} as CalDAVClient, registry: {} as CalendarRegistryBackend },
        contacts:           { backend: {} as ContactBackend, sendContactApprovalRequest: mock(async () => undefined) },
        historyCoordinator: {} as PersonHistoryCoordinator,
        browser:            { adapter: {} as BrowserAdapter, policy: { allowlist: ['example.com'] }, maxScreenshotBytes: 2_000_000, maxTextBytes: 100_000 },
        zotero:             { ...{} as ZoteroDeps, izzyUserId: 21_862_647, hostPolicy: { allowlist: ['example.org'] } },
    } satisfies Partial<MCPServersOptions>;

    beforeEach(() => {
        // @ts-expect-error - Mocking constructor: the default call-through drops `new.target`, which throws for a class
        spies.dmTracker.mockImplementation(() => dmTracker);
        // @ts-expect-error - Mocking constructor
        spies.checkpoint.mockImplementation(() => checkpointManager);
        spies.memory.mockImplementation(fake('memory'));
        spies.discord.mockImplementation(fake('discord'));
        spies.inbox.mockImplementation(fake('inbox'));
        spies.bsky.mockImplementation(fake('bsky'));
        spies.caldav.mockImplementation(fake('caldav'));
        spies.wikipedia.mockImplementation(fake('wikipedia'));
        spies.contacts.mockImplementation(fake('contacts'));
        spies.person.mockImplementation(fake('user-context'));
        spies.media.mockImplementation(fake('media'));
        spies.browser.mockImplementation(fake('browser'));
        spies.health.mockImplementation(fake('health'));
        spies.zotero.mockImplementation(fake('zotero'));

        options = {
            healthRegistry,
            operationalStateStore: {} as OperationalStateStore,
            memory:                { backend: {} as MemoryToolBackend, keywordSearch: noKeywordSearch, revisions: noRevisions, recordAccess: mock(async () => undefined) },
            discord:               {
                client:               {} as Client,
                messageSearchService: {} as MessageSearchService,
                capability:           { isReady: mock(() => true), sendText: mock(async () => ({ status: 'sent' as const, messageIds: [], chunkCount: 0 })) },
                verifiedSender:       { sendMessage: mock(async () => ({}) as Message), startThread: mock(async () => ({ id: 'thread' })) },
                questionRegistry:     {} as QuestionRegistry,
                channelRegistry:      {} as ChannelRegistryManager,
                inboxManager:         {} as InboxManager,
                timezone:             'America/New_York',
                personAllowlist:      {} as PersonAllowlist,
                reconnectionLoop,
            },
        };
    });

    afterEach(() => {
        for(const spy of Object.values(spies)) {
            spy.mockReset();
        }
    });

    /** The servers of one session, each under its SDK name, by the name that its own builder gave it. */
    function names(given: Partial<MCPServersOptions>, params: Parameters<typeof createMcpServerInstances>[1]): Record<string, string | undefined> {
        const servers = createMcpServerInstances(createMcpSharedDeps({ ...options, ...given }), params);
        return Object.fromEntries((Object.entries(servers) as [string, { name: string } | undefined][]).map(([key, server]) => [key, server?.name]));
    }

    const sameName = (keys: string[]) => Object.fromEntries(keys.map(key => [key, key]));

    test('gives the conversation every configured server, each under its SDK name', () => {
        expect(names(optional, { role: 'conversation', emailServerFactory: fake('email') }))
            .toEqual(sameName([...ALWAYS, 'bsky', 'caldav', 'contacts', 'user-context', 'browser', 'zotero', 'email']));
    });

    test('gives perch the same servers without the browser, which only one session can use', () => {
        expect(names(optional, { role: 'perch', emailServerFactory: fake('email') }))
            .toEqual(sameName([...ALWAYS, 'bsky', 'caldav', 'contacts', 'user-context', 'zotero', 'email']));
        expect(spies.browser).not.toHaveBeenCalled();
    });

    test('leaves out each server that is not configured', () => {
        expect(names({}, { role: 'conversation' })).toEqual(sameName(ALWAYS));
        for(const spy of [spies.bsky, spies.caldav, spies.contacts, spies.person, spies.browser, spies.zotero]) {
            expect(spy).not.toHaveBeenCalled();
        }
    });

    test.each(['memory', 'discord', 'inbox'] as const)('fails when the %s server cannot be built, instead of leaving it out', (name) => {
        spies[name].mockImplementation(() => {
            throw new Error(`no ${name} server`);
        });

        expect(() => names(optional, { role: 'conversation' })).toThrow(`no ${name} server`);
    });

    test('builds new servers for each session, from one direct-message tracker and one Bluesky reading position', () => {
        const shared = createMcpSharedDeps({ ...options, ...optional });
        const first = createMcpServerInstances(shared, { role: 'conversation', emailServerFactory: fake('email') });
        const second = createMcpServerInstances(shared, { role: 'conversation', emailServerFactory: fake('email') });

        for(const [name, server] of Object.entries(first)) {
            expect(second[name as keyof typeof second]).not.toBe(server);
        }
        expect(spies.dmTracker).toHaveBeenCalledTimes(1);
        expect(spies.dmTracker).toHaveBeenCalledWith(options.discord.channelRegistry, options.discord.client);
        expect(spies.checkpoint).toHaveBeenCalledTimes(1);
        expect(spies.checkpoint).toHaveBeenCalledWith({ store: options.operationalStateStore });
    });

    test('builds each server from its own group and the shared health registry', async () => {
        const { backend, ...memoryOptions } = options.memory;
        names(optional, { role: 'conversation' });

        expect(spies.memory.mock.calls).toEqual([[backend, memoryOptions]]);
        expect(spies.memory.mock.calls[0][0]).toBe(backend);
        expect(spies.inbox.mock.calls).toEqual([[options.discord.inboxManager, options.discord.channelRegistry, healthRegistry, reconnectionLoop]]);
        expect(spies.inbox.mock.calls[0][1]).toBe(options.discord.channelRegistry);
        expect(spies.bsky.mock.calls).toEqual([[{ ...optional.bsky, checkpointManager, healthRegistry }]]);
        expect(spies.bsky.mock.calls[0][0].checkpointManager).toBe(checkpointManager);
        expect(spies.contacts.mock.calls).toEqual([[optional.contacts]]);
        expect(spies.person.mock.calls).toEqual([[{ coordinator: optional.historyCoordinator, healthRegistry }]]);
        expect(spies.browser.mock.calls).toEqual([[optional.browser]]);
        expect(spies.zotero.mock.calls).toEqual([[optional.zotero]]);
        expect(spies.health.mock.calls).toEqual([[{ healthRegistry }]]);
        expect(spies.wikipedia.mock.calls).toEqual([[]]);
        expect(spies.media.mock.calls).toEqual([[]]);

        const [calendar] = spies.caldav.mock.calls[0];
        expect(calendar).toEqual({ ...optional.calendar, healthRegistry, resolveUser: expect.any(Function) });
        expect(await calendar.resolveUser('Alice')).toEqual({ status: 'not_found' });
        expect(dmTracker.resolveUserByName).toHaveBeenCalledWith('Alice');
    });

    test('builds the Discord server from the Discord group and its shared senders', async () => {
        names({}, { role: 'conversation' });

        const [given] = spies.discord.mock.calls[0];
        const { discord } = options;
        expect(given.client).toBe(discord.client);
        expect(given.searchService).toBe(discord.messageSearchService);
        expect(given.questionRegistry).toBe(discord.questionRegistry);
        expect(given.channelRegistry).toBe(discord.channelRegistry);
        expect(given.dmTracker).toBe(dmTracker);
        expect(given.verifiedSender).toBe(discord.verifiedSender);
        expect(given.personAllowlist).toBe(discord.personAllowlist);
        expect(given.healthRegistry).toBe(healthRegistry);
        expect(given.reconnectionLoop).toBe(reconnectionLoop);
        expect(given.timezone).toBe('America/New_York');
        expect(given.messageSplitter.splitMessage('a'.repeat(3000), 100)).toEqual(splitMessage('a'.repeat(3000), 100));
        expect(given.buttonBuilder.buildQuestionButtons({ questionId: 'q1', options: [{ label: 'Yes', value: 'yes' }] })).toHaveLength(1);
        expect(await given.retryHelper.withRetry(async () => 'done')).toBe('done');
        await given.verifiedSender.startThread({} as Message, 'Plans');
        await given.verifiedSender.sendMessage({} as TextChannel, 'token', async () => ({}) as Message);
        expect(discord.verifiedSender.startThread).toHaveBeenCalledTimes(1);
        expect(discord.verifiedSender.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('sends plain text through the Discord capability, and asks it each time whether it is ready', async () => {
        const queued = { status: 'queued' as const, outboxId: 'outbox-1', mayBePosted: true, sentMessageIds: [], chunkCount: 1 };
        let ready = true;
        const capability = { isReady: mock(() => ready), sendText: mock(async () => queued) };
        names({ discord: { ...options.discord, capability } }, { role: 'conversation' });

        const { outboundSender } = spies.discord.mock.calls[0][0];
        expect(await outboundSender.sendText(createChannelId('ch-1'), 'hello', { replyToMessageId: 'r-1' })).toBe(queued);
        expect(capability.sendText.mock.calls as unknown[]).toStrictEqual([['ch-1', 'hello', { replyToMessageId: 'r-1', type: 'agent_response' }]]);
        expect(outboundSender.isReady()).toBe(true);
        ready = false;
        expect(outboundSender.isReady()).toBe(false);
    });

    test('marks a send that is made during a notification turn, and only then', async () => {
        let notificationTurn = true;
        names({}, { role: 'conversation', inNotificationTurn: () => notificationTurn });

        const { outboundSender } = spies.discord.mock.calls[0][0];
        await outboundSender.sendText(createChannelId('ch-1'), 'during', {});
        notificationTurn = false;
        await outboundSender.sendText(createChannelId('ch-1'), 'after', {});
        expect((options.discord.capability.sendText as ReturnType<typeof mock>).mock.calls).toStrictEqual([
            ['ch-1', 'during', { replyToMessageId: undefined, type: 'agent_response', origin: 'notification' }],
            ['ch-1', 'after', { replyToMessageId: undefined, type: 'agent_response' }],
        ]);
    });
});

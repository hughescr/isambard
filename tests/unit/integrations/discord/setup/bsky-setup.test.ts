/** Tests for bsky-setup.ts: the approval cards it sends, and what it wires together. */
import type { Database } from 'bun:sqlite';
import { describe, it, expect, mock, beforeEach, jest, afterEach } from 'bun:test';
import { makeHealthRegistry } from '../../../../helpers/fake-health-registry';
import { createFakeOperationalStateStore, type FakeOperationalStateStore } from '../../../../helpers/fake-operational-state-store';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import type { NotifyParams } from '@/agent';
import { createChannelId } from '@/agent/types';
import { ChannelNotAccessibleError } from '@/errors';
import { createAtUri, createCid, type BlueskyClient } from '@/integrations/bsky';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { setupBsky, type BskySetupOptions } from '@/integrations/discord/setup/bsky-setup';
import type { ApprovedOutboundActionBackend } from '@/services';
import type { PersonAllowlist } from '@/storage';

describe('setupBsky', () => {
    let options: BskySetupOptions;
    let db: Database;

    beforeEach(() => {
        mockLogger.info.mockClear();
        db = createTestDatabase();
        options = {
            bskyClient:            { getPost: mock(async () => { throw new Error('no post'); }) } as unknown as BlueskyClient,
            db,
            discordCapability:     { sendToChannel: mock(async () => ({ status: 'sent' as const })) },
            adminDiscordChannelId: createChannelId('admin-channel-id'),
            approvedActions:       {} as unknown as ApprovedOutboundActionBackend,
            personAllowlist:       {
                isAllowed:       mock((_platform: string, _value: string) => false),
                isPersonAllowed: mock(() => false),
                addPerson:       mock(async () => {}),
                removePerson:    mock(async () => {}),
                load:            mock(async () => {}),
                list:            mock(async () => []),
                refreshPerson:   mock(async () => {}),
            } as unknown as PersonAllowlist,
            allowlistInteractionHandler: {
                startFromApproval: mock(async () => ({ allowlistSuffix: '' })),
                handleButton:      mock(async () => {}),
                handleModalSubmit: mock(async () => {}),
            } as unknown as AllowlistInteractionHandler,
            operationalStateStore: createFakeOperationalStateStore(),
            healthRegistry:        makeHealthRegistry({ available: { bsky: true } }),
            notify:                mock((_params: NotifyParams) => true),
        };
    });

    afterEach(() => {
        db.close();
    });

    it('sends the reply and DM approval cards to the admin channel, with the text of the parent post', async () => {
        const sendToChannel = mock(async () => ({ status: 'sent' as const }));
        options.discordCapability = { sendToChannel };
        (options.bskyClient.getPost as ReturnType<typeof mock>).mockResolvedValue({ text: 'Parent preview ✓' });
        const result = await setupBsky(options);

        await result.sendApprovalRequest('reply text', '@user.bsky.social', { parent: { uri: createAtUri('at://parent'), cid: createCid('cid') } });
        await result.sendDMApprovalRequest('dm text', ['@first.bsky.social', '@second.bsky.social'], 'convo');

        expect(sendToChannel).toHaveBeenCalledTimes(2);
        const calls = sendToChannel.mock.calls as unknown as [string, { embeds: { toJSON(): { fields?: { name: string, value: string }[] } }[], components: { components: unknown[] }[] }, unknown][];
        for(const call of calls) {
            expect(call[0]).toBe('admin-channel-id');
            expect(call[1].embeds).toHaveLength(1);
            expect(call[1].components).toHaveLength(1);
            expect(call[1].components[0]?.components).toHaveLength(3);
            expect(call[2]).toEqual({ type: 'bsky_approval' });
        }
        expect((options.bskyClient.getPost as ReturnType<typeof mock>).mock.calls as unknown[]).toEqual([['at://parent']]);
        const replyFields = calls[0]?.[1].embeds[0]?.toJSON().fields;
        expect(replyFields?.find(field => field.name === 'Replying to')?.value).toBe('@user.bsky.social');
        expect(replyFields?.find(field => field.name === 'Parent Post')?.value).toBe('Parent preview ✓');
        expect(calls[1]?.[1].embeds[0]?.toJSON().fields?.find(field => field.name === 'Recipients')?.value)
            .toBe(JSON.stringify(['@first.bsky.social', '@second.bsky.social']));
    });

    it('stores each request before it posts the card, whose buttons carry the id of the stored request', async () => {
        const storedAtSend: unknown[] = [];
        const sendToChannel = mock(async (_channel: unknown, card: { components: { toJSON(): { components: { custom_id: string }[] } }[] }) => {
            const [prefix, id] = card.components[0].toJSON().components[0].custom_id.split(':');
            const row = db.query<{ request: string }, [string]>('SELECT request FROM bsky_approval_requests WHERE id = ?').get(id);
            storedAtSend.push([prefix, row && JSON.parse(row.request)]);
            return { status: 'sent' as const };
        });
        options.discordCapability = { sendToChannel } as unknown as BskySetupOptions['discordCapability']; // boundary cast: only the parts of a card that the test reads
        const parent = { uri: createAtUri('at://parent'), cid: createCid('cid') };
        const result = await setupBsky(options);

        await result.sendApprovalRequest('reply *text*', '@user.bsky.social', { parent });
        await result.sendDMApprovalRequest('dm text', ['@first.bsky.social'], 'convo');

        expect(storedAtSend).toEqual([
            ['bsky-request-send-approve', { type: 'reply', text: 'reply *text*', targetHandle: '@user.bsky.social', reply: { parent } }],
            ['bsky-request-dm-approve', { type: 'dm', text: 'dm text', recipientHandles: ['@first.bsky.social'], convoId: 'convo' }],
        ]);
    });

    it('posts no card for a request that cannot be stored', async () => {
        const sendToChannel = mock(async () => ({ status: 'sent' as const }));
        options.discordCapability = { sendToChannel };
        db.run('PRAGMA query_only = ON');
        const result = await setupBsky(options);

        await expect(result.sendApprovalRequest('reply text', '@user.bsky.social', { parent: { uri: createAtUri('at://parent'), cid: createCid('cid') } }))
            .rejects.toThrow('attempt to write a readonly database');
        await expect(result.sendDMApprovalRequest('dm text', ['@first.bsky.social'], 'convo')).rejects.toThrow('attempt to write a readonly database');
        expect(sendToChannel).not.toHaveBeenCalled();
    });

    it('rejects reply and DM approval requests that the capability neither sent nor queued', async () => {
        options.discordCapability = { sendToChannel: mock(async () => ({ status: 'unavailable' as const })) };
        const result = await setupBsky(options);

        await expect(result.sendApprovalRequest('reply text', '@user.bsky.social', { parent: { uri: createAtUri('at://parent'), cid: createCid('cid') } }))
            .rejects.toBeInstanceOf(ChannelNotAccessibleError);
        await expect(result.sendDMApprovalRequest('dm text', ['@first.bsky.social'], 'convo'))
            .rejects.toBeInstanceOf(ChannelNotAccessibleError);
    });

    it('sends the reply approval card without a preview when the parent post cannot be read', async () => {
        const sendToChannel = mock(async () => ({ status: 'sent' as const }));
        options.discordCapability = { sendToChannel };
        const result = await setupBsky(options);

        await result.sendApprovalRequest('reply text', '@user.bsky.social', { parent: { uri: createAtUri('at://parent'), cid: createCid('cid') } });

        const [[, card]] = sendToChannel.mock.calls as unknown as [string, { embeds: { toJSON(): { fields?: { name: string }[] } }[] }][];
        expect(card.embeds[0]?.toJSON().fields?.map(field => field.name)).not.toContain('Parent Post');
    });

    it('rejects reply and DM approval requests whose send fails', async () => {
        const failure = new Error('outbox write failed');
        options.discordCapability = { sendToChannel: mock(() => Promise.reject(failure)) };
        const result = await setupBsky(options);

        await expect(result.sendApprovalRequest('reply text', '@user.bsky.social', { parent: { uri: createAtUri('at://parent'), cid: createCid('cid') } }))
            .rejects.toBe(failure);
        await expect(result.sendDMApprovalRequest('dm text', ['@first.bsky.social'], 'convo')).rejects.toBe(failure);
    });

    it('starts the outbound rate limiter at its documented 24-message capacity', async () => {
        const { rateLimiter } = await setupBsky(options);
        expect(rateLimiter.tokensRemaining()).toBe(24);
    });

    it('logs successful integration initialization', async () => {
        await setupBsky(options);

        expect(mockLogger.info).toHaveBeenCalledWith({ msg: 'Bluesky integration initialized' });
    });

    it('builds the rejection backend on the database it was given', async () => {
        const { rejectionBackend } = await setupBsky(options);

        await rejectionBackend.recordRejection(() => ({
            type:             'dm',
            uuid:             'aaaaaaaa-1111-4222-8333-444444444444',
            text:             'hello',
            recipientHandles: ['@first.bsky.social'],
            convoId:          'convo',
            reason:           'too forward',
            rejectedAt:       '2026-01-01T00:00:00.000Z',
        }));

        expect(db.query('SELECT uuid FROM bsky_rejections').all()).toEqual([{ uuid: 'aaaaaaaa-1111-4222-8333-444444444444' }]);
        expect(await rejectionBackend.listRejections()).toHaveLength(1);
    });
});

describe('setupBsky — Q8 DM poller and notify threading', () => {
    let options: BskySetupOptions;
    let db: Database;

    beforeEach(() => {
        jest.useFakeTimers();
        db = createTestDatabase();
        options = {
            bskyClient: {
                getPost:           mock(async () => { throw new Error('no post'); }),
                listConversations: mock(async () => ({ conversations: [] })),
            } as unknown as BlueskyClient,
            db,
            discordCapability:     { sendToChannel: mock(async () => ({ status: 'sent' as const })) },
            adminDiscordChannelId: createChannelId('admin-channel-id'),
            approvedActions:       {} as unknown as ApprovedOutboundActionBackend,
            personAllowlist:       {
                isAllowed:       mock((_platform: string, _value: string) => false),
                isPersonAllowed: mock(() => false),
                addPerson:       mock(async () => {}),
                removePerson:    mock(async () => {}),
                load:            mock(async () => {}),
                list:            mock(async () => []),
                refreshPerson:   mock(async () => {}),
            } as unknown as PersonAllowlist,
            allowlistInteractionHandler: {
                startFromApproval: mock(async () => ({ allowlistSuffix: '' })),
                handleButton:      mock(async () => {}),
                handleModalSubmit: mock(async () => {}),
            } as unknown as AllowlistInteractionHandler,
            operationalStateStore: createFakeOperationalStateStore(),
            healthRegistry:        makeHealthRegistry({ available: { bsky: true } }),
            notify:                mock((_params: NotifyParams) => true),
        };
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
    });

    it('returns a dmPoller that is not already started', async () => {
        const result = await setupBsky(options);

        jest.advanceTimersByTime(10 * 60 * 1000);
        await Promise.resolve();

        expect(options.bskyClient.listConversations).not.toHaveBeenCalled();
        expect(result.dmPoller).toBeDefined();
    });

    it('threads options.notify into the returned dmPoller so a started tick can notify', async () => {
        options.dmPollIntervalMs = 1000;
        (options.bskyClient.listConversations as ReturnType<typeof mock>).mockImplementation(async () => ({
            conversations: [{
                id:          'c1', rev:         'r1', members:     [], muted:       false, unreadCount: 1,
                lastMessage: { id: 'msg-1', rev: 'r', text: 'hi', senderDid: 'did:plc:x', sentAt: '2026-01-01T00:00:00.000Z' },
            }],
        }));
        const result = await setupBsky(options);

        result.dmPoller.start();
        await jest.advanceTimersByTimeAsync(1000);
        for(let i = 0; i < 5; i++) {
            // eslint-disable-next-line no-await-in-loop -- sequential microtask flush by design
            await Promise.resolve();
        }

        expect(options.notify).toHaveBeenCalledTimes(1);
        expect((options.notify as ReturnType<typeof mock>).mock.calls[0]?.[0]).toMatchObject({
            source: 'bsky-dm', text: '1 new unread Bluesky conversation(s)', wake: false, key: '["msg-1"]',
        });
        // The poller's DM checkpoint persists through options.operationalStateStore.
        expect((options.operationalStateStore as FakeOperationalStateStore).stored({ owner: 'bsky', name: 'dm/checkpoint' }))
            .toMatchObject({ processedMessageIds: ['msg-1'] });

        await result.dmPoller.stop();
    });

    it('honours an explicit poll interval of 0 instead of falling back to the default', async () => {
        options.dmPollIntervalMs = 0;
        const result = await setupBsky(options);

        result.dmPoller.start();
        jest.advanceTimersByTime(1);
        await Promise.resolve();

        expect(options.bskyClient.listConversations).toHaveBeenCalledTimes(1);

        await result.dmPoller.stop();
    });

    it('threads options.notify into the Bluesky approval operations behind the adapter', async () => {
        const result = await setupBsky(options);
        await result.sendDMApprovalRequest('hello', ['@user.bsky.social'], 'convo');
        const { id } = db.query<{ id: string }, []>('SELECT id FROM bsky_approval_requests').get()!; // the request above stored it
        const interaction = {
            customId:    `bsky-request-dm-reject-reason:${id}`,
            message:     { embeds: [] },
            fields:      { getTextInputValue: mock(() => 'not appropriate') },
            deferUpdate: mock(async () => {}),
            editReply:   mock(async () => {}),
        };

        await result.outboundApprovalHandler.handleModalSubmit(interaction as unknown as Parameters<typeof result.outboundApprovalHandler.handleModalSubmit>[0]);

        expect(options.notify).toHaveBeenCalledTimes(1);
        expect((options.notify as ReturnType<typeof mock>).mock.calls[0]?.[0]).toMatchObject({
            source: 'bsky-approval', wake: true,
        });
    });
});

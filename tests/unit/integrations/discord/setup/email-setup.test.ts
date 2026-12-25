/**
 * Tests for isSendableChannel type guard in email-setup.ts.
 *
 * The guard `isSendableChannel` is module-private — tested indirectly through the
 * `sendApprovalRequest` callback exposed in EmailSetupResult. These tests verify
 * the guard correctly rejects non-object values (killing the ConditionalExpression
 * mutant on `typeof channel === 'object'`).
 *
 * The `_deps.sleep` override eliminates retryAsync backoff delays in tests.
 */
import { describe, it, expect, mock, beforeEach, afterEach, spyOn, jest } from 'bun:test';
import type { ButtonInteraction, Client } from 'discord.js';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { mockLogger } from '../../../../setup';
import type { NotifyParams } from '@/agent';
import { createChannelId } from '@/agent/types';
import { ChannelNotAccessibleError } from '@/errors';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { approvalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import type { EmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { EmailApprovalCardPresenter } from '@/integrations/discord/approvals/email-approval-cards';
import { buildReviewEmbed, buildUnsafeAlert } from '@/integrations/discord/approvals/email-embeds';
import { setupEmail, buildEmailApprovalCardTransport, buildEmailProcessorCallbacks, prepareInboundCard, type EmailSetupOptions, type PrepareInboundCardDeps } from '@/integrations/discord/setup/email-setup';
import { EmailProcessor, EmailClassifier, type EmailMetadata, type ClassifierVerdict, type WildDuckEmailMetadata, WildDuckClient, ClassifierVerdictType, EmailFolder  } from '@/integrations/email';
import type { ApprovedOutboundActionBackend } from '@/services';
import type { PersonAllowlist } from '@/storage';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

/** Minimal valid NotifyFn mock — always reports delivery succeeded. */
function makeNotify() {
    return mock((_params: NotifyParams) => true);
}

/** Minimal EmailMetadata fixture — only the fields the callbacks under test read. */
function makeEmail(overrides: Partial<EmailMetadata> = {}): EmailMetadata {
    return {
        uid:      42,
        from:     { address: 'sender@example.com', name: 'Sender' },
        to:       [],
        cc:       [],
        subject:  'Test subject',
        date:     new Date('2026-01-01T00:00:00Z'),
        bodyText: 'body',
        headers:  {},
        ...overrides,
    };
}

/** Minimal ClassifierVerdict fixture. */
function makeVerdict(
    overrides: Partial<Pick<ClassifierVerdict, 'verdict' | 'confidence' | 'reason'>> = {}
): ClassifierVerdict {
    const verdict = overrides.verdict ?? ClassifierVerdictType.Uncertain;
    const fields = {
        confidence: overrides.confidence ?? 0.5,
        reason:     overrides.reason ?? 'test reason',
    };

    return { verdict, ...fields };
}

/** No-op sleep for instant retry in tests. */
async function noopSleep(_ms: number): Promise<void> {
    // no-op: eliminates retryAsync backoff delays in tests
}

/** A rejected promise: what a failing WildDuck call returns. */
function failure(message: string): Promise<never> {
    return Promise.reject(new Error(message));
}

/** A synchronous failure. */
function throwNow(message: string): never {
    throw new Error(message);
}

/** What Izzy's tool reads for a message:`makeEmail` plus the attachment list `getFullMessage` adds. */
function makeFullMessage(overrides: Partial<WildDuckEmailMetadata> = {}): WildDuckEmailMetadata {
    return { ...makeEmail(), attachmentMeta: [], ...overrides };
}

type CardWildDuck = PrepareInboundCardDeps['wildDuckClient'];

interface CardDepsOverrides {
    wildDuckClient?:       Partial<Record<keyof CardWildDuck, unknown>>
    inboundPreviewUrlFor?: PrepareInboundCardDeps['inboundPreviewUrlFor']
    sleep?:                (ms: number) => Promise<void>
}

/** Deps for `prepareInboundCard` (and the callbacks): a healthy WildDuck, no preview URL, instant sleep. */
function cardDeps(overrides: CardDepsOverrides = {}): PrepareInboundCardDeps {
    return {
        wildDuckClient: {
            getFullMessage:        mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => makeFullMessage()),
            getMessage:            mock(async (_folder: string, _uid: number) => ({ id: 1, metaData: {} })),
            updateMessageMetadata: mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined),
            ...overrides.wildDuckClient,
        } as unknown as CardWildDuck,
        inboundPreviewUrlFor: overrides.inboundPreviewUrlFor,
        retryDeps:            { deps: { sleep: overrides.sleep ?? noopSleep } },
    };
}

function makeDeferred(): { promise: Promise<void>, resolve: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, resolve: release };
}

const MINIMAL_EMAIL_CONFIG = {
    user:                           'test@example.com',
    password:                       'secret',
    maxBodySizeBytes:               50_000,
    wildDuckApiUrl:                 'http://localhost:8080',
    sendReservoirCapacity:          24,
    sendReservoirRefillRatePerHour: 1,
};

/** The admin review channel — top-level config, handed to setupEmail as its own option (not via emailConfig). */
const ADMIN_REVIEW_CHANNEL_ID = createChannelId('review-7');

interface RegisteredTool {
    handler:     (...args: unknown[]) => Promise<{ content: unknown[], isError?: boolean }>
    inputSchema: { parseAsync: (args: unknown) => Promise<unknown> }
}

function getToolHandler(result: Awaited<ReturnType<typeof setupEmail>>, toolName: string): (args: unknown) => Promise<{ content: unknown[], isError?: boolean }> {
    const registered = (result.emailMcpServer as unknown as { instance: { _registeredTools: Record<string, RegisteredTool> } }).instance
        ._registeredTools[toolName];
    return async (args: unknown) => registered.handler(await registered.inputSchema.parseAsync(args));
}

describe('setupEmail — isSendableChannel type guard', () => {
    let options: EmailSetupOptions;

    beforeEach(async () => {
        mockLogger.info.mockClear();
        options = {
            emailConfig:           MINIMAL_EMAIL_CONFIG,
            client:                {} as unknown as Client,
            adminDiscordUserId:    'admin-user-id',
            adminDiscordChannelId: ADMIN_REVIEW_CHANNEL_ID,
            // Provide a pre-created wildDuckClient so WildDuck init() is skipped
            wildDuckClient:        {
                getUserAddresses:   mock(async () => []),
                getMessages:        mock(async () => ({ messages: [], nextCursor: undefined })),
                uploadMessage:      mock(async () => ({ id: 'msg-id', uid: 1 })),
                submitMessage:      mock(async () => undefined),
                updateMessageFlags: mock(async () => undefined),
                getMessage:         mock(async () => null),
            } as unknown as WildDuckClient,
            approvedActions:      {} as unknown as ApprovedOutboundActionBackend,
            approvedActionReader: { get: mock(async () => undefined) },
            personAllowlist:      {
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
            _deps:  { sleep: noopSleep },
            notify: makeNotify(),
        };
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('exposes the approval card presenter, wired to the email tools', async () => {
        const getMessage = mock(async () => null);
        options.wildDuckClient = { ...options.wildDuckClient, getMessage } as unknown as WildDuckClient;
        const result = await setupEmail(options);

        expect(result.approvalCards).toBeInstanceOf(EmailApprovalCardPresenter);
        expect(await result.approvalCards.present(9)).toBe('missing');
        expect(getMessage).toHaveBeenCalledWith('Drafts', 9);
    });

    it('gives cards a preview link only when a preview URL builder is passed', async () => {
        const token = 'A'.repeat(43);
        const sendToChannel = mock(async (_channelId: string, _payload: { components: { toJSON(): { components: { url?: string }[] } }[] }) => ({ status: 'queued', outboxId: 'o' }));
        options.discordCapability = { sendToChannel } as never;
        options.wildDuckClient = { ...options.wildDuckClient, getMessage: mock(async () => ({ id: 3, draft: true, metaData: { previewToken: token } })) } as unknown as WildDuckClient;
        const linkUrls = (): (string | undefined)[] => sendToChannel.mock.calls.at(-1)![1].components.flatMap(row => row.toJSON().components.map(c => c.url)).filter(url => url !== undefined);

        const withoutPreview = await setupEmail(options);
        await withoutPreview.approvalCards.present(3);
        expect(linkUrls()).toEqual([]);

        options.previewUrlFor = (uid, t) => `https://mac.ts.net/d/${uid}/${t}`;
        const withPreview = await setupEmail(options);
        await withPreview.approvalCards.present(3);
        expect(linkUrls()).toEqual([`https://mac.ts.net/d/3/${token}`]);
    });

    it('decides clicks under the process-wide card gate, on the draft\'s key after the card\'s', async () => {
        const getMessage = mock(async () => ({ id: 5, draft: true, messageId: '<m@x>', date: '2026-09-27T00:00:00.000Z', metaData: {} }));
        const create = mock(async () => true);
        options.wildDuckClient = { ...options.wildDuckClient, getMessage, updateMessageMetadata: mock(async () => undefined) } as unknown as WildDuckClient;
        options.approvedActions = { create };
        const result = await setupEmail(options);
        const interaction = {
            customId:    'email-send-approve:5',
            message:     { id: 'card-5', channelId: 'admin', fetch: mock(async () => ({ components: [{ components: [{ customId: 'email-send-approve:5' }] }] })) },
            deferUpdate: mock(async () => ({})),
            editReply:   mock(async () => ({})),
            followUp:    mock(async () => ({})),
        } as unknown as ButtonInteraction;
        const releaseDraft = inspectCardEditGate(approvalCardEditGate).hold('email-draft:5');

        const clicking = result.outboundApprovalHandler.handleButton(interaction);
        await drainMicrotasks();
        expect(inspectCardEditGate(approvalCardEditGate).pendingEdit('card-5')).toBeDefined();
        expect(getMessage).not.toHaveBeenCalled();

        releaseDraft();
        await clicking;
        expect(create).toHaveBeenCalledTimes(1);
        expect(inspectCardEditGate(approvalCardEditGate).pendingEdit('card-5')).toBeUndefined();
    });

    it('deletes a draft on the process-wide gate\'s draft key, so it waits for an admin decision in flight', async () => {
        const getMessage = mock(async () => ({ id: 8, draft: true, metaData: {} }));
        const deleteMessage = mock(async (_folder: string, _uid: number, _signal?: AbortSignal) => undefined);
        options.wildDuckClient = { ...options.wildDuckClient, getMessage, deleteMessage } as unknown as WildDuckClient;
        const result = await setupEmail(options);
        const releaseDraft = inspectCardEditGate(approvalCardEditGate).hold('email-draft:8');

        const deleting = getToolHandler(result, 'deleteDraft')({ message: 'Drafts:8' });
        await drainMicrotasks(50);
        expect(getMessage).not.toHaveBeenCalled();

        releaseDraft();
        const response = await deleting;
        expect(deleteMessage.mock.calls).toEqual([['Drafts', 8, expect.any(AbortSignal)]]);
        expect((response.content[0] as { text: string }).text).toBe('Draft Drafts:8 deleted.');
    });

    it('reads the approved-action row through the configured reader, refusing a click on a completed approval', async () => {
        const getMessage = mock(async () => ({ id: 6, draft: true, messageId: '<m@x>', date: '2026-09-27T00:00:00.000Z', metaData: { approval: { actionId: 'act-6', at: 'x' } } }));
        const get = mock(async (_id: string) => ({ id: 'act-6' }));
        const create = mock(async () => true);
        options.wildDuckClient = { ...options.wildDuckClient, getMessage } as unknown as WildDuckClient;
        options.approvedActions = { create };
        options.approvedActionReader = { get } as unknown as EmailSetupOptions['approvedActionReader'];
        const result = await setupEmail(options);
        const followUp = mock(async () => ({}));
        const interaction = {
            customId:    'email-send-approve:6',
            message:     { id: 'card-6', channelId: 'admin', fetch: mock(async () => ({ components: [{ components: [{ customId: 'email-send-approve:6' }] }] })) },
            deferUpdate: mock(async () => ({})),
            editReply:   mock(async () => ({})),
            followUp,
        } as unknown as ButtonInteraction;

        await result.outboundApprovalHandler.handleButton(interaction);

        expect(get.mock.calls).toEqual([['act-6']]);
        expect(create).not.toHaveBeenCalled();
        expect(followUp).toHaveBeenCalledWith({ content: 'This draft was already approved or rejected.', flags: 64 });
    });

    it('marks an amended draft superseded through the approvals when neither delete worked', async () => {
        const getMessage = mock(async () => ({ id: 42, draft: true, to: [{ address: 'a@example.com' }], references: [], metaData: {} }));
        const updateMessageMetadata = mock(async () => undefined);
        options.wildDuckClient = {
            ...options.wildDuckClient,
            getUserAddresses:     mock(async () => [{ address: 'formal@example.com', tags: ['formal'] }]),
            getMessage,
            updateMessageMetadata,
            uploadReplacingDraft: mock(async () => ({ id: 55, previousDeleted: false })),
            deleteMessage:        mock(async () => {
                throw new Error('delete failed');
            }),
        } as unknown as WildDuckClient;
        options.discordCapability = { sendToChannel: mock(async () => ({ status: 'queued', outboxId: 'o' })) } as never;
        const result = await setupEmail(options);

        const response = await getToolHandler(result, 'amendAndResubmitDraft')({ message: 'Drafts:42' });

        expect(updateMessageMetadata).toHaveBeenCalledWith('Drafts', 42, { supersededBy: 55 });
        expect((response.content[0] as { text: string }).text).toBe('Message saved to Drafts, pending admin approval (draft UID: 55). Cc: 0 addresses (kept from the original draft). Attachments: 0 kept from the original draft, 0 removed, 0 added.');
    });

    it('posts approval cards directly with the injected retry sleep when there is no Discord capability', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        const fetch = mock(async () => {
            throw new Error('Discord temporarily unavailable');
        });
        options.client = { channels: { fetch } } as unknown as Client;
        options._deps = { sleep };
        options.wildDuckClient = { ...options.wildDuckClient, getMessage: mock(async () => ({ id: 3, draft: true, metaData: {} })) } as unknown as WildDuckClient;
        const result = await setupEmail(options);

        expect(await result.approvalCards.present(3)).toBe('failed');

        expect(fetch).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
    });

    it('wires its WildDuck client, preview URL function and retry sleep into the review and unsafe cards', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        // The mail is read from the Inbox, and moved to Review, where reading it fails.
        const getFullMessage = mock(async (folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => (
            folder === EmailFolder.Inbox ? makeFullMessage() : failure('wildduck down')
        ));
        const classifySpy = spyOn(EmailClassifier.prototype, 'classify').mockResolvedValue(makeVerdict());
        const cardSent = makeDeferred();
        const sendToChannel = mock(async (_channelId: string, _content: unknown, _options?: unknown) => {
            cardSent.resolve();
            return { status: 'sent' as const };
        });
        const inboundPreviewUrlFor = mock((folder: EmailFolder, uid: number, token: string): string | undefined => `https://preview.example/${folder}/${uid}/${token}`);
        options._deps = { sleep };
        options.discordCapability = { sendToChannel } as never;
        options.inboundPreviewUrlFor = inboundPreviewUrlFor;
        options.wildDuckClient = {
            ...options.wildDuckClient,
            listMessages:          mock(async () => [{ id: 42 }]),
            moveMessage:           mock(async () => 5),
            getFullMessage,
            getMessage:            mock(async () => ({ id: 1, metaData: {} })),
            updateMessageMetadata: mock(async () => undefined),
        } as unknown as WildDuckClient;
        const { listener } = await setupEmail(options);

        jest.useFakeTimers();
        try {
            listener.start();
            listener.wake();
            jest.advanceTimersByTime(1);
            await cardSent.promise;
        } finally {
            await listener.stop();
            classifySpy.mockRestore();
        }

        expect(getFullMessage.mock.calls).toEqual([
            [EmailFolder.Inbox, 42], [EmailFolder.Review, 5], [EmailFolder.Review, 5], [EmailFolder.Review, 5],
        ]);
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(inboundPreviewUrlFor).toHaveBeenCalledTimes(1);
        const card = sendToChannel.mock.calls[0][1] as { embeds: { toJSON: () => { description?: string } }[], components: { toJSON: () => { components: unknown[] } }[] };
        expect(card.embeds[0].toJSON().description).toStartWith('**Findings:** could not be computed\n');
        expect(card.components[0].toJSON().components).toHaveLength(5);
    });

    it('does not expose the admin review channel on the email setup result', async () => {
        const result = await setupEmail(options);

        expect(result).not.toHaveProperty('adminChannelId');
    });

    it('creates and initializes WildDuck when no client is provided, and logs the lifecycle', async () => {
        options.wildDuckClient = undefined;
        const initSpy = spyOn(WildDuckClient.prototype, 'init').mockResolvedValue(undefined);

        await setupEmail(options);

        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(mockLogger.info.mock.calls).toContainEqual(['Starting WildDuck client...']);
        expect(mockLogger.info.mock.calls).toContainEqual(['WildDuck client initialized']);
        expect(mockLogger.info.mock.calls).toContainEqual([{ msg: 'Email integration initialized' }]);
        initSpy.mockRestore();
    });

    it('targets the configured WildDuck API URL when it creates the client', async () => {
        options.wildDuckClient = undefined;
        const fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('server down'));
        try {
            await expect(setupEmail(options)).rejects.toThrow('server down');

            expect(fetchSpy.mock.calls[0][0]).toBe(`${MINIMAL_EMAIL_CONFIG.wildDuckApiUrl}/authenticate`);
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('does not finish setup until a newly-created WildDuck client is initialized', async () => {
        const gate = makeDeferred();
        const started = makeDeferred();
        options.wildDuckClient = undefined;
        const initSpy = spyOn(WildDuckClient.prototype, 'init').mockImplementation(async () => {
            started.resolve();
            await gate.promise;
        });
        const setupOperation = setupEmail(options);

        try {
            await started.promise;
            await drainMicrotasks();
            expect(Bun.peek.status(setupOperation)).toBe('pending');
        } finally {
            gate.resolve();
            try {
                await setupOperation;
            } finally {
                initSpy.mockRestore();
            }
        }
    });
});

describe('buildEmailApprovalCardTransport', () => {
    const CARD: EmailApprovalCard = { embeds: [], components: [] };
    const COMPLETION = { kind: 'email_approval_card', draftUid: 41, edits: 0 } as const;
    const REF = { channelId: 'admin-ch', messageId: 'card-1' };

    function transport(client: unknown, discordCapability?: unknown, sleep = noopSleep): ReturnType<typeof buildEmailApprovalCardTransport> {
        return buildEmailApprovalCardTransport({
            client:                client as Client,
            adminDiscordChannelId: ADMIN_REVIEW_CHANNEL_ID,
            discordCapability:     discordCapability as never,
            retryDeps:             { deps: { sleep } },
        });
    }

    it('posts a card through the capability with high-priority approval outbox metadata', async () => {
        const sendToChannel = mock(async (_channelId: string, _payload: unknown, _metadata: unknown) => ({ status: 'queued' as const, outboxId: 'o1' }));

        expect(await transport({}, { sendToChannel }).postCard(CARD, COMPLETION)).toEqual({ status: 'queued', outboxId: 'o1' });
        expect(sendToChannel.mock.calls).toEqual([[ADMIN_REVIEW_CHANNEL_ID, CARD, { priority: 'high', type: 'email_approval', completion: COMPLETION }]]);
    });

    it('posts a card straight to the admin review channel without a capability, returning the sent message', async () => {
        const message = { id: 'card-9', channelId: ADMIN_REVIEW_CHANNEL_ID };
        const send = mock(async (_payload: unknown) => message);
        const fetch = mock(async (_channelId: string) => ({ send }));

        expect(await transport({ channels: { fetch } }).postCard(CARD, COMPLETION)).toEqual({ status: 'sent', message: message as never });
        expect(fetch.mock.calls).toEqual([[ADMIN_REVIEW_CHANNEL_ID]]);
        expect(send.mock.calls).toEqual([[CARD]]);
    });

    it.each([
        ['a non-object', 'not-a-channel'],
        ['null', null],
    ])('rejects with ChannelNotAccessibleError when the admin channel is %s, after retrying', async (_label, channel) => {
        const sleep = mock(async (_ms: number) => undefined);
        const fetch = mock(async () => channel);

        await expect(transport({ channels: { fetch } }, undefined, sleep).postCard(CARD, COMPLETION)).rejects.toBeInstanceOf(ChannelNotAccessibleError);
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('does not finish a direct post until Discord has taken it', async () => {
        const gate = makeDeferred();
        const started = makeDeferred();
        const send = mock(async () => {
            started.resolve();
            await gate.promise;
            return { id: 'm' };
        });
        const operation = transport({ channels: { fetch: mock(async () => ({ send })) } }).postCard(CARD, COMPLETION);

        await started.promise;
        await drainMicrotasks();
        expect(Bun.peek.status(operation)).toBe('pending');
        gate.resolve();
        expect(await operation).toEqual({ status: 'sent', message: { id: 'm' } as never });
    });

    it('reads a card\'s channel through the capability, keeping only a text channel', async () => {
        const textChannel = { isTextBased: () => true };
        const fetchChannel = mock(async (_channelId: string) => textChannel);

        expect(await transport({}, { fetchChannel }).fetchChannel('admin-ch')).toBe(textChannel as never);
        expect(fetchChannel.mock.calls).toEqual([['admin-ch']]);

        fetchChannel.mockImplementation(async () => ({ isTextBased: () => false }));
        expect(await transport({}, { fetchChannel }).fetchChannel('admin-ch')).toBeNull();

        fetchChannel.mockImplementation(async () => null as never);
        expect(await transport({}, { fetchChannel }).fetchChannel('admin-ch')).toBeNull();
    });

    it('reads a card\'s channel straight from the client without a capability', async () => {
        const textChannel = { isTextBased: () => true };
        const fetch = mock(async (_channelId: string) => textChannel);

        expect(await transport({ channels: { fetch } }).fetchChannel('admin-ch')).toBe(textChannel as never);
        expect(fetch.mock.calls).toEqual([['admin-ch']]);
    });

    it('replies under a card through the capability, as a high-priority notification', async () => {
        const sendText = mock(async (_channelId: string, _text: string, _options: unknown) => ({ status: 'sent' }));

        await transport({}, { sendText }).reply(REF, 'Edited');

        expect(sendText.mock.calls).toEqual([['admin-ch', 'Edited', { replyToMessageId: 'card-1', priority: 'high', type: 'email_notification' }]]);
    });

    it('replies under a card straight to its channel without a capability, and skips a channel that cannot take messages', async () => {
        const send = mock(async (_payload: unknown) => ({}));
        const fetch = mock(async (_channelId: string) => ({ send }));

        await transport({ channels: { fetch } }).reply(REF, 'Edited');

        expect(fetch.mock.calls).toEqual([['admin-ch']]);
        expect(send.mock.calls).toEqual([[{ content: 'Edited', reply: { messageReference: 'card-1' } }]]);

        fetch.mockImplementation(async () => null as never);
        await expect(transport({ channels: { fetch } }).reply(REF, 'Edited')).resolves.toBeUndefined();
    });

    it.each([
        ['through the capability', (send: () => Promise<unknown>) => transport({}, { sendText: send })],
        ['straight to the channel', (send: () => Promise<unknown>) => transport({ channels: { fetch: mock(async () => ({ send })) } })],
    ])('does not finish a reply %s until Discord has taken it', async (_label, build) => {
        const gate = makeDeferred();
        const started = makeDeferred();
        const send = mock(async () => {
            started.resolve();
            await gate.promise;
            return { status: 'sent' };
        });
        const operation = build(send).reply(REF, 'Edited');

        await Promise.race([started.promise, operation]);
        await drainMicrotasks();
        expect(Bun.peek.status(operation)).toBe('pending');
        gate.resolve();
        expect(await operation).toBeUndefined();
    });
});

describe('setupEmail — createEmailMcpServerInstance', () => {
    let options: EmailSetupOptions;

    beforeEach(() => {
        options = {
            emailConfig:           MINIMAL_EMAIL_CONFIG,
            client:                { channels: { fetch: mock(async () => ({ send: mock(async () => undefined) })) } } as unknown as Client,
            adminDiscordUserId:    'admin-user-id',
            adminDiscordChannelId: ADMIN_REVIEW_CHANNEL_ID,
            wildDuckClient:        {
                getUserAddresses:   mock(async () => []),
                getMessages:        mock(async () => ({ messages: [], nextCursor: undefined })),
                uploadMessage:      mock(async () => ({ id: 'msg-id', uid: 1 })),
                submitMessage:      mock(async () => undefined),
                updateMessageFlags: mock(async () => undefined),
                getMessage:         mock(async () => null),
            } as unknown as WildDuckClient,
            approvedActions:      {} as unknown as ApprovedOutboundActionBackend,
            approvedActionReader: { get: mock(async () => undefined) },
            personAllowlist:      {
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
            _deps:  { sleep: noopSleep },
            notify: makeNotify(),
        };
    });

    it('returns a new McpServerConfig instance distinct from emailMcpServer on each call', async () => {
        const result = await setupEmail(options);

        const first = result.createEmailMcpServerInstance();
        const second = result.createEmailMcpServerInstance();

        expect(first).not.toBe(result.emailMcpServer);
        expect(second).not.toBe(first);
    });

    it('applies the configured rate limiter capacity rather than the constructor default', async () => {
        options.emailConfig = { ...MINIMAL_EMAIL_CONFIG, sendReservoirCapacity: 0, sendReservoirRefillRatePerHour: 7 };
        options.wildDuckClient = {
            ...options.wildDuckClient,
            getUserAddresses: mock(async () => [{ address: 'formal@example.com', tags: ['formal'] }]),
            uploadMessage:    mock(async () => 71),
            submitMessage:    mock(async () => undefined),
        } as unknown as WildDuckClient;
        options.personAllowlist = { ...options.personAllowlist, isAllowed: mock(() => true) } as unknown as PersonAllowlist;
        const result = await setupEmail(options);

        const response = await getToolHandler(result, 'sendEmail')({
            to: 'recipient@example.com', subject: 'Rate limit', body: 'body', senderProfile: 'formal',
        });

        expect((response.content[0] as { text: string }).text).toBe('Sent successfully. Warning: send rate limit reached (0 tokens remaining).');
    });

    it('sends restricted-mailbox notices through the capability with complete embed payload and metadata', async () => {
        const sendToChannel = mock<(channelId: string, payload: unknown, metadata: unknown) => Promise<{ status: 'sent' }>>(async () => ({ status: 'sent' as const }));
        options.discordCapability = { sendToChannel } as never;
        const result = await setupEmail(options);

        const response = await getToolHandler(result, 'getEmailContent')({ message: 'Quarantine:19' });

        expect(response.isError).toBe(true);
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [channelId, payload, metadata] = sendToChannel.mock.calls[0];
        expect(channelId).toBe(ADMIN_REVIEW_CHANNEL_ID);
        expect((payload as { embeds: unknown[], components: unknown[] }).embeds).toHaveLength(1);
        expect((payload as { embeds: unknown[], components: unknown[] }).components).toHaveLength(1);
        expect(metadata).toEqual({ priority: 'high', type: 'email_notification' });
    });

    it('logs the restricted-mailbox delivery failure with its specific context', async () => {
        mockLogger.error.mockClear();
        options.discordCapability = {
            sendToChannel: mock(async () => {
                throw new Error('outbox unavailable');
            }),
        } as never;
        const result = await setupEmail(options);

        await getToolHandler(result, 'getEmailContent')({ message: 'Quarantine:20' });

        expect(mockLogger.error).toHaveBeenCalledWith({
            error: 'outbox unavailable',
            msg:   'Failed to send restricted mailbox notification to admin channel',
        });
    });

    it('does not return a restricted-mailbox result until its admin notice is delivered', async () => {
        const gate = makeDeferred();
        const started = makeDeferred();
        const deliveryFinished = makeDeferred();
        const order: string[] = [];
        options.discordCapability = {
            sendToChannel: mock(async () => {
                started.resolve();
                await gate.promise;
                order.push('delivery');
                deliveryFinished.resolve();
                return { status: 'sent' as const };
            }),
        } as never;
        const result = await setupEmail(options);
        const operation = getToolHandler(result, 'getEmailContent')({ message: 'Quarantine:21' });
        void operation.then(() => {
            order.push('operation');
            return undefined;
        });

        try {
            await started.promise;
            await drainMicrotasks();
            expect(Bun.peek.status(operation)).toBe('pending');
        } finally {
            gate.resolve();
            await operation;
            await deliveryFinished.promise;
        }

        expect(order).toEqual(['delivery', 'operation']);
    });
});

describe('prepareInboundCard', () => {
    const TOKEN_SHAPE = /^[\w-]{43}$/u;
    const urlFor = (folder: EmailFolder, uid: number, token: string): string | undefined => `https://preview.example/i/${folder}/${uid}/${token}`;

    /** The token a metaData write stored. */
    function storedToken(metaData: unknown): string {
        return (metaData as { inboundPreview: { token: string } }).inboundPreview.token;
    }

    beforeEach(() => {
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
    });

    it('reads the message as Izzy does, summarises its findings and stores a token the URL carries', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number) => makeFullMessage({ bodyText: 'a​b' }));
        const getMessage = mock(async (_folder: string, _uid: number) => ({ id: 7, metaData: { keep: 'me' } }));
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);
        const inboundPreviewUrlFor = mock(urlFor);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage, getMessage, updateMessageMetadata }, inboundPreviewUrlFor }), EmailFolder.Review, 7);

        expect(getFullMessage.mock.calls).toEqual([[EmailFolder.Review, 7]]);
        expect(getMessage.mock.calls).toEqual([[EmailFolder.Review, 7]]);
        expect(updateMessageMetadata).toHaveBeenCalledTimes(1);
        const [folder, uid, metaData] = updateMessageMetadata.mock.calls[0];
        expect([folder, uid]).toEqual([EmailFolder.Review, 7]);
        const token = storedToken(metaData);
        expect(token).toMatch(TOKEN_SHAPE);
        expect(metaData).toEqual({ keep: 'me', inboundPreview: { token, folder: EmailFolder.Review, uid: 7 } });
        expect(inboundPreviewUrlFor.mock.calls).toEqual([[EmailFolder.Review, 7, token]]);
        expect(result).toStrictEqual({ findingsLine: '1 finding: 1 run of invisible characters', previewUrl: `https://preview.example/i/Review/7/${token}` });
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('says "No findings" for a clean message', async () => {
        const result = await prepareInboundCard(cardDeps(), EmailFolder.Quarantine, 3);

        expect(result).toStrictEqual({ findingsLine: 'No findings' });
    });

    it('does not read or write the token when there is no preview URL function', async () => {
        const getMessage = mock(async (_folder: string, _uid: number) => ({ id: 1, metaData: {} }));
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, updateMessageMetadata } }), EmailFolder.Review, 7);

        expect(getMessage).not.toHaveBeenCalled();
        expect(updateMessageMetadata).not.toHaveBeenCalled();
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
    });

    it('stores a metaData that starts empty when the message has none', async () => {
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);
        const getMessage = mock(async (_folder: string, _uid: number) => ({ id: 1 }));

        await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, updateMessageMetadata }, inboundPreviewUrlFor: urlFor }), EmailFolder.Quarantine, 9);

        expect(Object.keys(updateMessageMetadata.mock.calls[0][2])).toEqual(['inboundPreview']);
    });

    it('retries the findings read and succeeds on the third attempt', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        let calls = 0;
        const getFullMessage = mock(async (_folder: string, _uid: number) => {
            calls++;
            if(calls < 3) {
                throw new Error('wildduck down');
            }
            return makeFullMessage();
        });

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage }, sleep }), EmailFolder.Review, 7);

        expect(getFullMessage).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('gives up on the findings after exactly 3 attempts and says "could not be computed", with one log line', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => failure('wildduck down'));

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage }, sleep }), EmailFolder.Review, 7);

        expect(getFullMessage).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(result).toStrictEqual({ findingsLine: 'could not be computed' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Review, uid: 7, error: 'wildduck down', msg: 'Inbound card findings could not be computed' });
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('counts a message that is not there as a failed findings attempt', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => null);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage } }), EmailFolder.Quarantine, 4);

        expect(getFullMessage).toHaveBeenCalledTimes(3);
        expect(result).toStrictEqual({ findingsLine: 'could not be computed' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Quarantine, uid: 4, error: 'Message Quarantine:4 was not found', msg: 'Inbound card findings could not be computed' });
    });

    it('logs a non-Error failure as text', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => {
            throw 'plain string failure';
        });

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage } }), EmailFolder.Review, 7);

        expect(result).toStrictEqual({ findingsLine: 'could not be computed' });
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Review, uid: 7, error: 'plain string failure', msg: 'Inbound card findings could not be computed' });
    });

    it('does not let a malformed message escape', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number) => ({ ...makeFullMessage(), attachmentMeta: undefined }) as unknown as WildDuckEmailMetadata);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage } }), EmailFolder.Review, 7);

        expect(getFullMessage).toHaveBeenCalledTimes(3);
        expect(result).toStrictEqual({ findingsLine: 'could not be computed' });
    });

    it('retries the token step as a whole and uses the token of the write that worked', async () => {
        let reads = 0;
        const getMessage = mock(async (_folder: string, _uid: number) => {
            reads++;
            if(reads === 1) {
                throw new Error('read failed');
            }
            return { id: 7, metaData: {} };
        });
        let writes = 0;
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => {
            writes++;
            if(writes === 1) {
                throw new Error('write failed');
            }
        });
        const inboundPreviewUrlFor = mock(urlFor);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, updateMessageMetadata }, inboundPreviewUrlFor }), EmailFolder.Review, 7);

        expect(getMessage).toHaveBeenCalledTimes(3);
        expect(updateMessageMetadata).toHaveBeenCalledTimes(2);
        const [firstWrite, secondWrite] = updateMessageMetadata.mock.calls.map(call => storedToken(call[2]));
        expect(firstWrite).not.toBe(secondWrite);
        expect(inboundPreviewUrlFor.mock.calls).toEqual([[EmailFolder.Review, 7, secondWrite]]);
        expect(result.previewUrl).toBe(`https://preview.example/i/Review/7/${secondWrite}`);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('gives no preview URL after 3 failed token writes, never logs a token, and logs once', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>): Promise<undefined> => failure('write refused'));
        const inboundPreviewUrlFor = mock(urlFor);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { updateMessageMetadata }, inboundPreviewUrlFor, sleep }), EmailFolder.Review, 7);

        expect(updateMessageMetadata).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
        expect(inboundPreviewUrlFor).not.toHaveBeenCalled();
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Review, uid: 7, error: 'write refused', msg: 'Inbound card preview link could not be prepared' });
        const logged = JSON.stringify(mockLogger.warn.mock.calls);
        for(const call of updateMessageMetadata.mock.calls) {
            expect(logged).not.toContain(storedToken(call[2]));
        }
    });

    it('gives no preview URL when the message to tag is not there', async () => {
        const getMessage = mock(async (_folder: string, _uid: number): Promise<{ id: number } | null> => null);
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, updateMessageMetadata }, inboundPreviewUrlFor: urlFor }), EmailFolder.Quarantine, 4);

        expect(getMessage).toHaveBeenCalledTimes(3);
        expect(updateMessageMetadata).not.toHaveBeenCalled();
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Quarantine, uid: 4, error: 'Message Quarantine:4 was not found', msg: 'Inbound card preview link could not be prepared' });
    });

    it('gives no preview URL, without a log line or a retry, when the URL function answers undefined', async () => {
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);
        const inboundPreviewUrlFor = mock((_folder: EmailFolder, _uid: number, _token: string): string | undefined => undefined);

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { updateMessageMetadata }, inboundPreviewUrlFor }), EmailFolder.Review, 7);

        expect(updateMessageMetadata).toHaveBeenCalledTimes(1);
        expect(inboundPreviewUrlFor).toHaveBeenCalledTimes(1);
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('never throws when the URL function throws, and tries 3 times', async () => {
        const inboundPreviewUrlFor = mock((_folder: EmailFolder, _uid: number, _token: string): string | undefined => throwNow('url broke'));

        const result = await prepareInboundCard(cardDeps({ inboundPreviewUrlFor }), EmailFolder.Review, 7);

        expect(inboundPreviewUrlFor).toHaveBeenCalledTimes(3);
        expect(result).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).toHaveBeenCalledWith({ folder: EmailFolder.Review, uid: 7, error: 'url broke', msg: 'Inbound card preview link could not be prepared' });
    });

    it('still prepares the token when the findings fail', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => failure('read failed'));

        const result = await prepareInboundCard(cardDeps({ wildDuckClient: { getFullMessage }, inboundPreviewUrlFor: urlFor }), EmailFolder.Review, 7);

        expect(result.findingsLine).toBe('could not be computed');
        expect(result.previewUrl).toMatch(/^https:\/\/preview\.example\/i\/Review\/7\/[\w-]{43}$/u);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('still computes the findings when the token fails, and logs one line per failed step', async () => {
        const getMessage = mock(async (_folder: string, _uid: number): Promise<{ id: number } | null> => failure('read failed'));
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => failure('full failed'));

        const failedBoth = await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, getFullMessage }, inboundPreviewUrlFor: urlFor }), EmailFolder.Review, 7);
        expect(failedBoth).toStrictEqual({ findingsLine: 'could not be computed' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);

        mockLogger.warn.mockClear();
        const failedToken = await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage }, inboundPreviewUrlFor: urlFor }), EmailFolder.Review, 7);
        expect(failedToken).toStrictEqual({ findingsLine: 'No findings' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    });

    it('sleeps between attempts of each step independently', async () => {
        const sleep = mock(async (_ms: number) => undefined);
        const getFullMessage = mock(async (_folder: string, _uid: number): Promise<WildDuckEmailMetadata | null> => failure('full failed'));
        const getMessage = mock(async (_folder: string, _uid: number): Promise<{ id: number } | null> => failure('read failed'));

        await prepareInboundCard(cardDeps({ wildDuckClient: { getMessage, getFullMessage }, inboundPreviewUrlFor: urlFor, sleep }), EmailFolder.Review, 7);

        expect(sleep).toHaveBeenCalledTimes(4);
    });
});

describe('buildEmailProcessorCallbacks', () => {
    const adminDiscordChannelId = createChannelId('admin-channel-id');
    let notify: ReturnType<typeof makeNotify>;
    let sendToChannel: ReturnType<typeof mock<(channelId: string, content: unknown, options?: unknown) => Promise<{ status: 'sent' }>>>;
    let discordCapability: { sendToChannel: typeof sendToChannel };

    beforeEach(() => {
        notify = makeNotify();
        sendToChannel = mock((_channelId: string, _content: unknown, _options?: unknown) => Promise.resolve({ status: 'sent' as const }));
        discordCapability = { sendToChannel };
    });

    it('onSafe notifies with wake:false and a uid-keyed notify key, and posts the unchanged admin content', async () => {
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: discordCapability as never,
            notify,
        });
        const email = makeEmail({ uid: 7, from: { address: 'sender@example.com', name: 'Sender' }, subject: 'Hi there' });

        await callbacks.onSafe?.(email, makeVerdict({ verdict: ClassifierVerdictType.Safe }));

        expect(notify).toHaveBeenCalledTimes(1);
        const call = notify.mock.calls[0][0];
        expect(call.source).toBe('email');
        expect(call.wake).toBe(false);
        expect(call.key).toBe('safe:7');
        expect(call.text).toBe('Safe email from sender@example.com — not on allowlist. Subject: Hi there');
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [channelId, content] = sendToChannel.mock.calls[0];
        expect(channelId).toBe(adminDiscordChannelId);
        expect((content as { content?: string }).content).toBe(
            'Safe email from **sender@example.com** — not on allowlist.\nSubject: Hi there\n\nTo allowlist: first `/contact add` (if needed), then `/allowlist add <personId>`.'
        );
    });

    it('onReview notifies with wake:false and a uid-keyed notify key, and posts the unchanged review embed', async () => {
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: discordCapability as never,
            notify,
        });
        const email = makeEmail({ uid: 8 });

        const verdict = makeVerdict();
        await callbacks.onReview?.(email, verdict);

        expect(notify).toHaveBeenCalledTimes(1);
        const call = notify.mock.calls[0][0];
        expect(call.source).toBe('email');
        expect(call.wake).toBe(false);
        expect(call.key).toBe('review:8');
        // Fixed words and the reference only: nothing the sender wrote reaches Izzy.
        expect(call.text).toBe('An email needs the admin\'s review before you can read it. Reference: Review:8.');
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [channelId, content] = sendToChannel.mock.calls[0];
        expect(channelId).toBe(adminDiscordChannelId);
        const expected = buildReviewEmbed(email, EmailFolder.Review, { findingsLine: 'No findings' });
        const actual = content as { embeds: { toJSON: () => unknown }[], components: { toJSON: () => unknown }[] };
        expect(actual.embeds).toHaveLength(1);
        expect(actual.embeds[0].toJSON()).toEqual(expected.embed.toJSON());
        expect(actual.components).toHaveLength(1);
        expect(actual.components[0].toJSON()).toEqual(expected.actionRow.toJSON());
    });

    it.each([
        ['is classified safe', { classify: async () => makeVerdict({ verdict: ClassifierVerdictType.Safe }), moveMessage: async () => 42 }, 'CleanInbox:42'],
        ['is classified as spam', { classify: async () => makeVerdict({ verdict: ClassifierVerdictType.Spam }), moveMessage: async () => 42 }, 'Junk:42'],
        ['cannot be classified', { classify: async () => failure('API failed'), moveMessage: async () => 42 }, 'INBOX:9'],
        ['cannot be moved', { classify: async () => makeVerdict({ verdict: ClassifierVerdictType.Safe }), moveMessage: async () => failure('move failed') }, 'INBOX:9'],
    ])('an allowlisted sender\'s mail that fails authentication and %s gives Izzy one notice, which says where it is', async (_label, { classify, moveMessage }, reference) => {
        const processor = new EmailProcessor(
            {
                allowlist:      { isAllowed: () => true } as unknown as PersonAllowlist,
                classifier:     { classify } as unknown as EmailClassifier,
                wildDuckClient: { moveMessage } as unknown as WildDuckClient,
            },
            buildEmailProcessorCallbacks({ ...cardDeps(), client: {} as unknown as Client, adminDiscordChannelId, discordCapability: discordCapability as never, notify })
        );

        await Promise.allSettled([processor.processEmail(makeEmail({ uid: 9 }))]);

        expect(notify.mock.calls.map(([params]) => params)).toEqual([{
            source: 'email',
            wake:   false,
            key:    `auth-failed:${reference}`,
            text:   `An email that claims to be from an allowlisted sender failed the SPF/DKIM check, so it goes through the safety classifier instead of straight to CleanInbox. Reference: ${reference}.`,
        }]);
        expect(sendToChannel).toHaveBeenCalledTimes(1);
    });

    it('onAuthFailed notifies with wake:false and a key of the folder and uid, and posts the unchanged admin content', async () => {
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: discordCapability as never,
            notify,
        });
        const email = makeEmail({ uid: 9, from: { address: 'sender@example.com', name: 'Sender' }, subject: 'Auth fail' });

        await callbacks.onAuthFailed?.(email, EmailFolder.Junk);

        expect(notify).toHaveBeenCalledTimes(1);
        const call = notify.mock.calls[0][0];
        expect(call.source).toBe('email');
        expect(call.wake).toBe(false);
        expect(call.key).toBe('auth-failed:Junk:9');
        expect(call.text).toBe('An email that claims to be from an allowlisted sender failed the SPF/DKIM check, so it goes through the safety classifier instead of straight to CleanInbox. Reference: Junk:9.');
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [channelId, content] = sendToChannel.mock.calls[0];
        expect(channelId).toBe(adminDiscordChannelId);
        expect((content as { content?: string }).content).toBe(
            'Allowlisted sender **sender@example.com** failed SPF/DKIM auth check.\nSubject: Auth fail\nEmail was sent to classifier instead of auto-approved.'
        );
    });

    it('onUnsafe notifies with wake:true and a uid-keyed notify key, and posts the unchanged unsafe alert embed', async () => {
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: discordCapability as never,
            notify,
        });
        const email = makeEmail({ uid: 10 });

        const verdict = makeVerdict({ verdict: ClassifierVerdictType.Unsafe });
        await callbacks.onUnsafe?.(email, verdict);

        expect(notify).toHaveBeenCalledTimes(1);
        const call = notify.mock.calls[0][0];
        expect(call.source).toBe('email');
        expect(call.wake).toBe(true);
        expect(call.key).toBe('unsafe:10');
        expect(call.text).toBe('An email was judged unsafe and quarantined; you cannot read it. Reference: Quarantine:10.');
        expect(sendToChannel).toHaveBeenCalledTimes(1);
        const [channelId, content] = sendToChannel.mock.calls[0];
        expect(channelId).toBe(adminDiscordChannelId);
        const expected = buildUnsafeAlert(email, verdict, EmailFolder.Quarantine, { findingsLine: 'No findings' });
        const actual = content as { embeds: { toJSON: () => unknown }[], components: { toJSON: () => unknown }[] };
        expect(actual.embeds).toHaveLength(1);
        expect(actual.embeds[0].toJSON()).toEqual(expected.embed.toJSON());
        expect(actual.components).toHaveLength(1);
        expect(actual.components[0].toJSON()).toEqual(expected.actionRow.toJSON());
    });

    it('calls notify only after the admin-channel send has resolved, not before', async () => {
        const order: string[] = [];
        const orderedSendToChannel = mock(() => {
            order.push('send');
            return Promise.resolve({ status: 'sent' as const });
        });
        const orderedNotify = mock((_params: NotifyParams) => {
            order.push('notify');
            return true;
        });
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: { sendToChannel: orderedSendToChannel } as never,
            notify:            orderedNotify,
        });

        await callbacks.onSafe?.(makeEmail(), makeVerdict());

        expect(order).toEqual(['send', 'notify']);
    });

    it.each([
        ['onSafe',       (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onSafe?.(makeEmail(), makeVerdict())],
        ['onReview',     (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onReview?.(makeEmail(), makeVerdict())],
        ['onUnsafe',     (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onUnsafe?.(makeEmail(), makeVerdict())],
        ['onAuthFailed', (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onAuthFailed?.(makeEmail(), EmailFolder.Junk)],
    ])('%s waits for capability delivery before notifying', async (_name, invoke) => {
        const gate = makeDeferred();
        const started = makeDeferred();
        const deferredNotify = makeNotify();
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: {
                sendToChannel: mock(async () => {
                    started.resolve();
                    await gate.promise;
                    return { status: 'sent' as const };
                }),
            } as never,
            notify: deferredNotify,
        });
        const operation = invoke(callbacks);

        try {
            await started.promise;
            await drainMicrotasks();
            expect(deferredNotify).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await operation;
        }

        expect(deferredNotify).toHaveBeenCalledTimes(1);
    });

    it('waits for direct Discord delivery before notifying', async () => {
        const gate = makeDeferred();
        const started = makeDeferred();
        const deferredNotify = makeNotify();
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client: {
                channels: {
                    fetch: mock(async () => ({
                        send: mock(async () => {
                            started.resolve();
                            await gate.promise;
                        }),
                    })),
                },
            } as unknown as Client,
            adminDiscordChannelId,
            notify: deferredNotify,
        });
        const operation = callbacks.onSafe?.(makeEmail(), makeVerdict());

        try {
            await started.promise;
            await drainMicrotasks();
            expect(deferredNotify).not.toHaveBeenCalled();
        } finally {
            gate.resolve();
            await operation;
        }

        expect(deferredNotify).toHaveBeenCalledTimes(1);
    });

    it('falls back to client.channels.fetch when discordCapability is not provided', async () => {
        const mockSend = mock(async () => undefined);
        const fetch = mock(async (_channelId: string) => ({ send: mockSend }));
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client: { channels: { fetch } } as unknown as Client,
            adminDiscordChannelId,
            notify,
        });

        await callbacks.onSafe?.(makeEmail(), makeVerdict());

        expect(fetch).toHaveBeenCalledWith(adminDiscordChannelId);
        expect(mockSend).toHaveBeenCalledTimes(1);
        // The channel receives the message payload, not the failure-log text.
        expect(mockSend).toHaveBeenCalledWith({
            content: 'Safe email from **sender@example.com** — not on allowlist.\nSubject: Test subject\n\nTo allowlist: first `/contact add` (if needed), then `/allowlist add <personId>`.',
        });
        expect(notify).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['onSafe',       (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onSafe?.(makeEmail(), makeVerdict()), 'Failed to send safe-but-not-allowlisted notification to admin channel'],
        ['onReview',     (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onReview?.(makeEmail(), makeVerdict()), 'Failed to send email review embed to admin channel'],
        ['onUnsafe',     (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onUnsafe?.(makeEmail(), makeVerdict()), 'Failed to send unsafe alert to admin channel'],
        ['onAuthFailed', (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onAuthFailed?.(makeEmail(), EmailFolder.Junk), 'Failed to send auth-failure notification to admin channel'],
    ])('%s logs its specific admin delivery failure', async (_name, invoke, expectedMessage) => {
        mockLogger.error.mockClear();
        const callbacks = buildEmailProcessorCallbacks({
            ...cardDeps(),
            client: { channels: { fetch: mock(async () => { throw new Error('offline'); }) } } as unknown as Client,
            adminDiscordChannelId,
            notify,
        });

        await invoke(callbacks);

        expect(mockLogger.error).toHaveBeenCalledWith({ error: 'offline', msg: expectedMessage });
    });
});

describe('buildEmailProcessorCallbacks — inbound cards', () => {
    const adminDiscordChannelId = createChannelId('admin-channel-id');
    const urlFor = (folder: EmailFolder, uid: number, token: string): string | undefined => `https://preview.example/i/${folder}/${uid}/${token}`;
    let sendToChannel: ReturnType<typeof mock<(channelId: string, content: unknown, options?: unknown) => Promise<{ status: 'sent' }>>>;

    interface PostedCard {
        embeds:     { toJSON: () => { description?: string } }[]
        components: { toJSON: () => { components: { label?: string, url?: string, custom_id?: string }[] } }[]
    }

    function callbacksWith(deps: PrepareInboundCardDeps): ReturnType<typeof buildEmailProcessorCallbacks> {
        return buildEmailProcessorCallbacks({
            ...deps,
            client:            {} as unknown as Client,
            adminDiscordChannelId,
            discordCapability: { sendToChannel } as never,
            notify:            makeNotify(),
        });
    }

    function postedCard(): PostedCard {
        return sendToChannel.mock.calls[0][1] as PostedCard;
    }

    beforeEach(() => {
        mockLogger.warn.mockClear();
        sendToChannel = mock((_channelId: string, _content: unknown, _options?: unknown) => Promise.resolve({ status: 'sent' as const }));
    });

    it('onReview reads the message in Review at its uid and posts the findings line and the preview button', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number) => makeFullMessage({ bodyText: 'a​b' }));
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);
        const callbacks = callbacksWith(cardDeps({ wildDuckClient: { getFullMessage, updateMessageMetadata }, inboundPreviewUrlFor: urlFor }));

        await callbacks.onReview?.(makeEmail({ uid: 8 }), makeVerdict());

        expect(getFullMessage.mock.calls).toEqual([[EmailFolder.Review, 8]]);
        expect(updateMessageMetadata.mock.calls[0].slice(0, 2)).toEqual([EmailFolder.Review, 8]);
        const token = (updateMessageMetadata.mock.calls[0][2] as { inboundPreview: { token: string } }).inboundPreview.token;
        const card = postedCard();
        expect(card.embeds[0].toJSON().description).toStartWith('**Findings:** 1 finding: 1 run of invisible characters\n\n```\n');
        const buttons = card.components[0].toJSON().components;
        expect(buttons).toHaveLength(5);
        expect(buttons[4].label).toBe('Open full preview');
        expect(buttons[4].url).toBe(`https://preview.example/i/Review/8/${token}`);
    });

    it('onUnsafe reads the message in Quarantine at its uid and posts the findings line and the preview button', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number) => makeFullMessage({ bodyText: 'a​b' }));
        const updateMessageMetadata = mock(async (_folder: string, _uid: number, _metaData: Record<string, unknown>) => undefined);
        const callbacks = callbacksWith(cardDeps({ wildDuckClient: { getFullMessage, updateMessageMetadata }, inboundPreviewUrlFor: urlFor }));

        await callbacks.onUnsafe?.(makeEmail({ uid: 10 }), makeVerdict({ verdict: ClassifierVerdictType.Unsafe, reason: 'bad' }));

        expect(getFullMessage.mock.calls).toEqual([[EmailFolder.Quarantine, 10]]);
        expect(updateMessageMetadata.mock.calls[0].slice(0, 2)).toEqual([EmailFolder.Quarantine, 10]);
        const token = (updateMessageMetadata.mock.calls[0][2] as { inboundPreview: { token: string } }).inboundPreview.token;
        const card = postedCard();
        expect(card.embeds[0].toJSON().description).toStartWith('**Reason:** bad\n**Findings:** 1 finding: 1 run of invisible characters\n\n```\n');
        const buttons = card.components[0].toJSON().components;
        expect(buttons).toHaveLength(5);
        expect(buttons[4].url).toBe(`https://preview.example/i/Quarantine/10/${token}`);
    });

    it.each([
        ['onReview', (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onReview?.(makeEmail(), makeVerdict())],
        ['onUnsafe', (callbacks: ReturnType<typeof buildEmailProcessorCallbacks>) => callbacks.onUnsafe?.(makeEmail(), makeVerdict())],
    ])('%s still posts the card with its four buttons when WildDuck fails', async (_name, invoke) => {
        const failing = mock(async () => failure('wildduck down'));
        const callbacks = callbacksWith(cardDeps({
            wildDuckClient:       { getFullMessage: failing, getMessage: failing, updateMessageMetadata: failing },
            inboundPreviewUrlFor: urlFor,
        }));

        await invoke(callbacks);

        expect(sendToChannel).toHaveBeenCalledTimes(1);
        expect(postedCard().embeds[0].toJSON().description).toContain('**Findings:** could not be computed');
        expect(postedCard().components[0].toJSON().components.map(button => button.label)).toEqual(['Trash', 'Junk', 'Allow', 'Allow + Allowlist']);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
    });

    it('onSafe and onAuthFailed do not touch WildDuck', async () => {
        const getFullMessage = mock(async (_folder: string, _uid: number) => makeFullMessage());
        const getMessage = mock(async (_folder: string, _uid: number) => ({ id: 1 }));
        const callbacks = callbacksWith(cardDeps({ wildDuckClient: { getFullMessage, getMessage }, inboundPreviewUrlFor: urlFor }));

        await callbacks.onSafe?.(makeEmail(), makeVerdict());
        await callbacks.onAuthFailed?.(makeEmail(), EmailFolder.Junk);

        expect(getFullMessage).not.toHaveBeenCalled();
        expect(getMessage).not.toHaveBeenCalled();
        expect(sendToChannel).toHaveBeenCalledTimes(2);
    });

    it('prepares the card before posting it', async () => {
        const order: string[] = [];
        const getFullMessage = mock(async (_folder: string, _uid: number) => {
            order.push('prepare');
            return makeFullMessage();
        });
        sendToChannel = mock((_channelId: string, _content: unknown, _options?: unknown) => {
            order.push('send');
            return Promise.resolve({ status: 'sent' as const });
        });
        const callbacks = callbacksWith(cardDeps({ wildDuckClient: { getFullMessage } }));

        await callbacks.onReview?.(makeEmail(), makeVerdict());

        expect(order).toEqual(['prepare', 'send']);
    });
});

describe('setupEmail — listener', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('leaves the listener stopped, and gives it the health registry for the failed checks', async () => {
        jest.useFakeTimers();
        const listMessages = mock(async () => failure('server down'));
        const sendEvent = mock((_service: string, _event: unknown) => undefined);
        const result = await setupEmail({
            emailConfig:           MINIMAL_EMAIL_CONFIG,
            client:                {} as unknown as Client,
            adminDiscordUserId:    'admin-user-id',
            adminDiscordChannelId: ADMIN_REVIEW_CHANNEL_ID,
            wildDuckClient:        {
                getUserAddresses: mock(async () => []),
                listMessages,
            } as unknown as WildDuckClient,
            approvedActions:      {} as unknown as ApprovedOutboundActionBackend,
            approvedActionReader: { get: mock(async () => undefined) },
            personAllowlist:      {
                isAllowed: mock((_platform: string, _value: string) => false),
            } as unknown as PersonAllowlist,
            allowlistInteractionHandler: {} as unknown as AllowlistInteractionHandler,
            _deps:                       { sleep: noopSleep },
            notify:                      makeNotify(),
            healthRegistry:              { sendEvent } as unknown as EmailSetupOptions['healthRegistry'],
        });
        expect(jest.getTimerCount()).toBe(0);

        result.listener.start();
        try {
            for(const checks of [1, 2, 3]) {
                jest.advanceTimersByTime(300_000);
                // eslint-disable-next-line no-await-in-loop -- each check must finish before the next timer fires
                await drainMicrotasks();
                expect(listMessages).toHaveBeenCalledTimes(checks);
            }
            expect(sendEvent.mock.calls).toEqual([['email', { type: 'CONNECTION_LOST', error: 'server down' }]]);
        } finally {
            await result.listener.stop();
        }
    });
});

import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { MessageFlags, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import type { NotifyFn } from '@/agent';
import { BskyOutboundApprovals } from '@/integrations/bsky/outbound-approvals';
import type { BskyRejectionBackend } from '@/integrations/bsky/rejection-backend';
import type { AllowlistInteractionHandler } from '@/integrations/discord/allowlist-interaction-handler';
import { BskyApprovalInteractionAdapter } from '@/integrations/discord/approvals/bsky-adapter';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { ApprovedOutboundActionBackend } from '@/services';

/**
 * The collaborators behind the adapter: the Bluesky operations' dependencies plus the Discord
 * allowlist starter. These suites drive the adapter end to end through real
 * BskyOutboundApprovals, asserting on the rejection-backend/writer/notify mocks.
 */
interface BskyOutboundApprovalHandlerDeps {
    rejectionBackend:            BskyRejectionBackend
    sagaBackend:                 ApprovedOutboundActionBackend
    activityLogger?:             { log: (entry: { type: string, summary: string }) => Promise<void> }
    allowlistInteractionHandler: AllowlistInteractionHandler
    notify?:                     NotifyFn
}

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function makeAdapter(deps: BskyOutboundApprovalHandlerDeps, cardEdits?: ApprovalCardEditGate): BskyApprovalInteractionAdapter {
    return new BskyApprovalInteractionAdapter({
        approvals: new BskyOutboundApprovals({
            rejectionBackend: deps.rejectionBackend,
            actionWriter:     deps.sagaBackend,
            activityLogger:   deps.activityLogger,
            notify:           deps.notify,
        }),
        allowlist: deps.allowlistInteractionHandler,
        cardEdits,
    });
}

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const TEST_UUID        = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const PARENT_URI       = 'at://did:plc:test/app.bsky.feed.post/parent123';
const PARENT_CID       = 'bafyreparentcid';
const ROOT_URI         = 'at://did:plc:test/app.bsky.feed.post/root456';
const ROOT_CID         = 'bafyrerootcid';
const TEST_HANDLE      = 'someone.bsky.social';
const POST_TEXT        = 'Hello @someone.bsky.social!';
const DM_TEXT          = 'Hey, want to collaborate?';
const DM_CONVO_ID      = 'convo-abc123';
const DM_HANDLE_ALICE  = 'alice.bsky.social';
const DM_HANDLE_BOB    = 'bob.bsky.social';
const CARD_CHANNEL_ID  = 'admin-review-channel';
const CARD_MESSAGE_ID  = 'approval-card-message';
const CARD             = { channelId: CARD_CHANNEL_ID, messageId: CARD_MESSAGE_ID };

const CLICK_FAILED     = 'An error occurred processing your request. Please try again.';
const CARD_UNREADABLE  = 'Couldn\'t read this approval card — nothing was approved; try again.';
const CARD_DECIDED     = 'This card was already approved or rejected — nothing was changed.';
const ALREADY_APPROVED = 'This card was already approved — it was not approved again, and nothing more will be sent.';

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

/** The components of a card that is still undecided, as discord.js holds them: a reject and an approve button. */
function liveControls(): { components: { customId: string }[] }[] {
    return [{ components: [{ customId: `bsky-send-reject:${TEST_UUID}` }, { customId: `bsky-send-approve:${TEST_UUID}` }] }];
}

/** The card was left as it is, and the admin alone was told `content`. */
function expectOnlyPrivateReply(interaction: ButtonInteraction | ModalSubmitInteraction, content: string): void {
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect((interaction.followUp as ReturnType<typeof mock>).mock.calls).toEqual([[{ content, flags: MessageFlags.Ephemeral }]]);
}

function makeEmbedFields(opts: {
    text?:         string
    targetHandle?: string
    parentUri?:    string
    parentCid?:    string
    rootUri?:      string
    rootCid?:      string
} = {}): { name: string, value: string, inline: boolean }[] {
    const fields: { name: string, value: string, inline: boolean }[] = [
        { name: 'Replying to', value: opts.targetHandle ?? TEST_HANDLE, inline: true },
        { name: 'Parent URI',  value: opts.parentUri ?? PARENT_URI,     inline: true },
        { name: 'Parent CID',  value: opts.parentCid ?? PARENT_CID,     inline: true },
    ];
    if(opts.rootUri !== undefined) {
        fields.push(
            { name: 'Root URI', value: opts.rootUri,             inline: true },
            { name: 'Root CID', value: opts.rootCid ?? ROOT_CID, inline: true }
        );
    }
    return fields;
}

function makeButtonInteraction(customId: string, embedOpts: {
    text?:         string
    targetHandle?: string
    parentUri?:    string
    parentCid?:    string
    rootUri?:      string
    rootCid?:      string
} = {}): {
    interaction: ButtonInteraction
    deferUpdate: ReturnType<typeof mock>
    editReply:   ReturnType<typeof mock>
    showModal:   ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const editReply   = mock(async () => ({}));
    const showModal   = mock(async () => ({}));
    const interaction = {
        customId,
        message: {
            id:        CARD_MESSAGE_ID,
            channelId: CARD_CHANNEL_ID,
            embeds:    [{
                description: embedOpts.text ?? POST_TEXT,
                fields:      makeEmbedFields(embedOpts),
            }],
            components: liveControls(),
        },
        deferUpdate,
        editReply,
        followUp: mock(async () => ({})),
        showModal,
    } as unknown as ButtonInteraction;
    return { interaction, deferUpdate, editReply, showModal };
}

function makeModalInteraction(customId: string, reason = 'Not appropriate', embedData?: {
    description?: string
    fields?:      { name: string, value: string, inline?: boolean }[]
    components?:  unknown[]
}): {
    interaction: ModalSubmitInteraction
    deferUpdate: ReturnType<typeof mock>
    editReply:   ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const editReply   = mock(async () => ({}));
    const interaction = {
        customId,
        message: embedData
            ? {
                embeds: [{
                    description: embedData.description ?? POST_TEXT,
                    fields:      embedData.fields ?? makeEmbedFields(),
                }],
                components: embedData.components ?? liveControls(),
            }
            : undefined,
        fields: {
            getTextInputValue: mock((_fieldId: string) => reason),
        },
        deferUpdate,
        editReply,
        followUp: mock(async () => ({})),
    } as unknown as ModalSubmitInteraction;
    return { interaction, deferUpdate, editReply };
}

function makeDMButtonInteraction(customId: string, opts: {
    text?:             string
    recipientHandles?: string[]
    convoId?:          string
} = {}): {
    interaction: ButtonInteraction
    deferUpdate: ReturnType<typeof mock>
    editReply:   ReturnType<typeof mock>
    showModal:   ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const editReply   = mock(async () => ({}));
    const showModal   = mock(async () => ({}));
    const fields: { name: string, value: string, inline: boolean }[] = [
        { name: 'Recipients',       value: JSON.stringify(opts.recipientHandles ?? [DM_HANDLE_ALICE]), inline: false },
        { name: 'Conversation ID',  value: opts.convoId ?? DM_CONVO_ID,                               inline: true },
    ];
    const interaction = {
        customId,
        message: {
            id:        CARD_MESSAGE_ID,
            channelId: CARD_CHANNEL_ID,
            embeds:    [{
                description: opts.text ?? DM_TEXT,
                fields,
            }],
            components: liveControls(),
        },
        deferUpdate,
        editReply,
        followUp: mock(async () => ({})),
        showModal,
    } as unknown as ButtonInteraction;
    return { interaction, deferUpdate, editReply, showModal };
}

function makeDeps(overrides: Partial<BskyOutboundApprovalHandlerDeps> = {}): BskyOutboundApprovalHandlerDeps {
    const mockRejectionBackend: BskyRejectionBackend = {
        recordRejection: mock(async () => { /* intentionally empty */ }),
        listRejections:  mock(async () => []),
        deleteRejection: mock(async () => { /* intentionally empty */ }),
        clearAll:        mock(async () => { /* intentionally empty */ }),
    } as unknown as BskyRejectionBackend;

    const mockSagaBackend: ApprovedOutboundActionBackend = {
        create: mock(async () => true),
    } as unknown as ApprovedOutboundActionBackend;

    const mockAllowlistInteractionHandler = {
        startFromApproval: mock(async () => ({ allowlistSuffix: '' })),
        handleButton:      mock(async () => {}),
        handleModalSubmit: mock(async () => {}),
    } as unknown as AllowlistInteractionHandler;

    return {
        rejectionBackend:            mockRejectionBackend,
        sagaBackend:                 mockSagaBackend,
        allowlistInteractionHandler: mockAllowlistInteractionHandler,
        ...overrides,
    };
}

function makeDeferred(): { promise: Promise<void>, resolve: () => void } {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, resolve: release };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BskyApprovalInteractionAdapter', () => {
    beforeEach(() => {
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
        mockLogger.info.mockClear();
        mockLogger.debug.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe('async completion contracts', () => {
        test('waits for modal acknowledgement before persisting a rejection', async () => {
            const acknowledgement = makeDeferred();
            const acknowledgementStarted = makeDeferred();
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );
            deferUpdate.mockImplementation(async () => {
                acknowledgementStarted.resolve();
                await acknowledgement.promise;
                return {};
            });
            const operation = handler.handleModalSubmit(interaction);

            try {
                await acknowledgementStarted.promise;
                await drainMicrotasks();
                expect(Bun.peek.status(operation)).toBe('pending');
                expect(deps.rejectionBackend.recordRejection).not.toHaveBeenCalled();
            } finally {
                acknowledgement.resolve();
                await operation;
            }
        });

        test('waits for the rejection error reply before modal handling completes', async () => {
            const replyGate = makeDeferred();
            const replyStarted = makeDeferred();
            const deps = makeDeps();
            (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mockRejectedValue(new Error('persistence unavailable'));
            const handler = makeAdapter(deps);
            const { interaction, editReply } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );
            editReply.mockImplementation(async () => {
                replyStarted.resolve();
                await replyGate.promise;
                return {};
            });
            const operation = handler.handleModalSubmit(interaction);

            try {
                await replyStarted.promise;
                await drainMicrotasks();
                expect(Bun.peek.status(operation)).toBe('pending');
            } finally {
                replyGate.resolve();
                await operation;
            }
        });

        test.each([
            ['reply approval',           `bsky-send-approve:${TEST_UUID}`,           false],
            ['reply approval+allowlist', `bsky-send-approveallowlist:${TEST_UUID}`,  false],
            ['DM approval',              `bsky-dm-approve:${TEST_UUID}`,             true],
            ['DM approval+allowlist',    `bsky-dm-approveallowlist:${TEST_UUID}`,    true],
        ])('waits for the missing-embed error reply in %s', async (_name, customId, isDM) => {
            const gate = makeDeferred();
            const started = makeDeferred();
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const fixture = isDM ? makeDMButtonInteraction(customId) : makeButtonInteraction(customId);
            (fixture.interaction.message.embeds as unknown as unknown[]).length = 0;
            (fixture.interaction.followUp as ReturnType<typeof mock>).mockImplementation(async () => {
                started.resolve();
                await gate.promise;
                return {};
            });
            const operation = handler.handleButton(fixture.interaction);

            try {
                await started.promise;
                await drainMicrotasks();
                expect(Bun.peek.status(operation)).toBe('pending');
            } finally {
                gate.resolve();
                await operation;
            }
        });

        test.each([
            ['reply approval', `bsky-send-approve:${TEST_UUID}`, false],
            ['DM approval',    `bsky-dm-approve:${TEST_UUID}`,   true],
        ])('waits for the success edit in %s', async (_name, customId, isDM) => {
            const gate = makeDeferred();
            const started = makeDeferred();
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const fixture = isDM ? makeDMButtonInteraction(customId) : makeButtonInteraction(customId);
            fixture.editReply.mockImplementation(async () => {
                started.resolve();
                await gate.promise;
                return {};
            });
            const operation = handler.handleButton(fixture.interaction);

            try {
                await started.promise;
                await drainMicrotasks();
                expect(Bun.peek.status(operation)).toBe('pending');
            } finally {
                gate.resolve();
                await operation;
            }
        });

        test.each([
            ['reply approval', `bsky-send-approveallowlist:${TEST_UUID}`, false],
            ['DM approval',    `bsky-dm-approveallowlist:${TEST_UUID}`,   true],
        ])('waits for the allowlist handoff in %s', async (_name, customId, isDM) => {
            const gate = makeDeferred();
            const started = makeDeferred();
            const startFromApproval = mock(async () => {
                started.resolve();
                await gate.promise;
                return { allowlistSuffix: '' };
            });
            const deps = makeDeps({
                allowlistInteractionHandler: {
                    startFromApproval,
                    handleButton:      mock(async () => {}),
                    handleModalSubmit: mock(async () => {}),
                } as unknown as AllowlistInteractionHandler,
            });
            const handler = makeAdapter(deps);
            const fixture = isDM ? makeDMButtonInteraction(customId) : makeButtonInteraction(customId);
            const operation = handler.handleButton(fixture.interaction);

            try {
                await started.promise;
                await drainMicrotasks();
                expect(Bun.peek.status(operation)).toBe('pending');
            } finally {
                gate.resolve();
                await operation;
            }
        });

        test('does not show the pending DM card until the approval row has been written', async () => {
            const gate = makeDeferred();
            const started = makeDeferred();
            const create = mock(async () => {
                started.resolve();
                await gate.promise;
                return true;
            });
            const deps = makeDeps({ sagaBackend: { create } as unknown as ApprovedOutboundActionBackend });
            const handler = makeAdapter(deps);
            const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);
            const operation = handler.handleButton(interaction);

            try {
                await started.promise;
                await drainMicrotasks();
                expect(editReply).not.toHaveBeenCalled();
                expect(Bun.peek.status(operation)).toBe('pending');
            } finally {
                gate.resolve();
                await operation;
            }

            expect(editReply).toHaveBeenCalledTimes(1);
        });
    });

    describe('handleButton()', () => {
        test('should return early for unknown prefix', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeButtonInteraction('email-other:42');

            await handler.handleButton(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should return early when uuid is missing (no colon in customId)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            // customId with no colon — parts.length < 2 guard fires
            const { interaction, deferUpdate } = makeButtonInteraction('bsky-send-approve');

            await handler.handleButton(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should return early when uuid is empty string (colon with no value)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            // customId with colon but empty uuid — parts[1] is '' which is falsy
            const { interaction, deferUpdate } = makeButtonInteraction('bsky-send-approve:');

            await handler.handleButton(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        describe('approve (bsky-send-approve)', () => {
            test('uses empty text when the reply embed description is null', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
                (interaction.message.embeds[0] as unknown as { description: string | null }).description = null;

                await handler.handleButton(interaction);

                const saga = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0][0];
                expect(saga.params.text).toBe('');
            });
            test('should deferUpdate, create saga, show success embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deferUpdate).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
            });

            test('should create saga with text and parent URI/CID from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`, {
                    text:      POST_TEXT,
                    parentUri: PARENT_URI,
                    parentCid: PARENT_CID,
                });

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    type:   string
                    state:  string
                    params: Record<string, unknown>
                };
                expect(createArg.type).toBe('bsky_reply');
                expect(createArg.state).toBe('approved');
                expect(createArg.params.text).toBe(POST_TEXT);
                expect(createArg.params.parentUri).toBe(PARENT_URI);
                expect(createArg.params.parentCid).toBe(PARENT_CID);
            });

            test('should include rootUri/rootCid in saga params when present in embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`, {
                    rootUri: ROOT_URI,
                    rootCid: ROOT_CID,
                });

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    params: Record<string, unknown>
                };
                expect(createArg.params.rootUri).toBe(ROOT_URI);
                expect(createArg.params.rootCid).toBe(ROOT_CID);
            });

            test('should NOT add to allowlist on plain approve', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should log error and tell the admin privately, keeping the card, when embed is missing (empty embeds array)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId:    `bsky-send-approve:${TEST_UUID}`,
                    message:     { embeds: [] as unknown[], components: liveControls() },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Missing embed on Bluesky approval interaction — cannot proceed',
                }));
                expectOnlyPrivateReply(interaction, CARD_UNREADABLE);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
            });

            test('should log and not re-throw when embed is missing and the private reply also fails', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
                (interaction.message.embeds as unknown as unknown[]).length = 0;
                const failure = new Error('Discord down');
                (interaction.followUp as ReturnType<typeof mock>).mockRejectedValue(failure);

                await handler.handleButton(interaction);

                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Missing embed on Bluesky approval interaction — cannot proceed',
                }));
                expect(mockLogger.warn).toHaveBeenCalledWith({ err: failure, msg: 'Failed to send a private reply to an approval click' });
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
            });

            test('should clear embed buttons in success editReply', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: unknown[], components: unknown[] };
                expect(replyArg.embeds).toHaveLength(1);
                expect(replyArg.components).toHaveLength(0);
            });

            test('should throw InvariantViolationError (caught by base handler) if parentUri is missing from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                // Embed with no fields at all — parentUri/parentCid both missing
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-send-approve:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: POST_TEXT,
                            fields:      [],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                // InvariantViolationError is caught by base handleButton — logs error + calls editReply with generic error
                expect(mockLogger.error).toHaveBeenCalled();
                const loggedError = (mockLogger.error as ReturnType<typeof mock>).mock.calls[0]?.[0].err as {
                    context: { location: string, invariant: string }
                };
                expect(loggedError.context).toEqual({
                    location:  'handleApprove',
                    invariant: 'parent URI or CID missing despite embed present — upstream embed builder bug',
                });
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should throw InvariantViolationError (caught by base handler) if parentCid is missing but parentUri is present', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                // Only parentUri present — parentCid missing
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-send-approve:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: POST_TEXT,
                            fields:      [
                                { name: 'Parent URI', value: PARENT_URI, inline: true },
                                // Parent CID intentionally omitted
                            ],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalled();
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });
        });

        describe('approve+allowlist (bsky-send-approveallowlist)', () => {
            test('should deferUpdate, create saga, kick off allowlist saga, show success embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, editReply } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deferUpdate).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                // PersonAllowlist: allowlist addition goes through saga interaction handler
                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
            });

            test('should show success embed title (no allowlist status in title)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string } }[] };
                expect(replyArg.embeds[0]?.data?.title).toContain('Approved');
                expect(replyArg.embeds[0]?.data?.title).not.toContain('allowlisted');
            });

            test('should create saga with text and parent URI/CID from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`, {
                    text:      POST_TEXT,
                    parentUri: PARENT_URI,
                    parentCid: PARENT_CID,
                });

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    type:   string
                    state:  string
                    params: Record<string, unknown>
                };
                expect(createArg.type).toBe('bsky_reply');
                expect(createArg.state).toBe('approved');
                expect(createArg.params.text).toBe(POST_TEXT);
                expect(createArg.params.parentUri).toBe(PARENT_URI);
                expect(createArg.params.parentCid).toBe(PARENT_CID);
            });

            test('should include rootUri/rootCid in saga params when present in embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`, {
                    rootUri: ROOT_URI,
                    rootCid: ROOT_CID,
                });

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    params: Record<string, unknown>
                };
                expect(createArg.params.rootUri).toBe(ROOT_URI);
                expect(createArg.params.rootCid).toBe(ROOT_CID);
            });

            test('should throw InvariantViolationError (caught by base handler) and NOT start allowlist if parentCid is missing (approveallowlist path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                // Only parentUri present — parentCid missing
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-send-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: POST_TEXT,
                            fields:      [
                                { name: 'Replying to', value: TEST_HANDLE, inline: true },
                                { name: 'Parent URI',  value: PARENT_URI,  inline: true },
                                // Parent CID intentionally omitted
                            ],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalled();
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                // Critical regression guard: allowlist must NOT fire when approval itself failed
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should throw InvariantViolationError (caught by base handler) and NOT start allowlist if parentUri is missing (approveallowlist path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-send-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: POST_TEXT,
                            fields:      [],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalled();
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                // Critical regression guard: allowlist must NOT fire when approval itself failed
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should NOT call getProfile when targetHandle is missing from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                // Embed without Replying to field
                const interaction = {
                    customId: `bsky-send-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: POST_TEXT,
                            fields:      [
                                { name: 'Parent URI', value: PARENT_URI, inline: true },
                                { name: 'Parent CID', value: PARENT_CID, inline: true },
                            ],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply:   mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should clear embed buttons after approve+allowlist', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: unknown[], components: unknown[] };
                expect(replyArg.embeds).toHaveLength(1);
                expect(replyArg.components).toHaveLength(0);
            });

            test('should log error and tell the admin privately, keeping the card, when embed is missing (approveallowlist path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId:    `bsky-send-approveallowlist:${TEST_UUID}`,
                    message:     { embeds: [] as unknown[], components: liveControls() },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Missing embed on Bluesky approve+allowlist interaction — cannot proceed',
                }));
                expectOnlyPrivateReply(interaction, CARD_UNREADABLE);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });
        });

        describe('reject (bsky-send-reject)', () => {
            test('should show a modal for rejection reason without deferUpdate', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, showModal } = makeButtonInteraction(`bsky-send-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deferUpdate).not.toHaveBeenCalled();
                expect(showModal).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
            });

            test('should show modal with customId containing original uuid', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, showModal } = makeButtonInteraction(`bsky-send-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(showModal).toHaveBeenCalledTimes(1);
                const modalArg = showModal.mock.calls[0]?.[0] as { data: { custom_id: string } };
                expect(modalArg.data.custom_id).toBe(`bsky-send-reject-reason:${TEST_UUID}`);
            });

            test('should set rejection reason text input as not required', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, showModal } = makeButtonInteraction(`bsky-send-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(showModal).toHaveBeenCalledTimes(1);
                // Use toJSON() to access the serialized modal data including component properties
                // LabelBuilder (Components V2) produces { components: [{ component: { required } }] }
                const modalArg = showModal.mock.calls[0]?.[0] as { toJSON: () => {
                    components: { component: { required?: boolean } }[]
                } };
                const modalJson = modalArg.toJSON();
                // The text input should be optional (not required)
                const textInput = modalJson.components[0].component;
                expect(textInput.required).toBe(false);
            });

            test('should show modal with title "Reject Bluesky Reply" for bsky-send-reject', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, showModal } = makeButtonInteraction(`bsky-send-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(showModal).toHaveBeenCalledTimes(1);
                const modalArg = showModal.mock.calls[0]?.[0] as { data: { title: string } };
                expect(modalArg.data.title).toBe('Reject Bluesky Reply');
            });
        });

        describe('error handling', () => {
            test('keeps the card and tells the admin privately when sagaBackend.create fails, and the next click approves it', async () => {
                const deps = makeDeps();
                const failure = new Error('database error');
                (deps.sagaBackend.create as ReturnType<typeof mock>).mockRejectedValueOnce(failure);
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, prefix: 'bsky-send-approve', msg: 'Outbound approval button handler failed' }]]);

                await handler.handleButton(interaction);

                expect(editReply.mock.calls).toEqual([[{ content: null, embeds: [expect.anything()], components: [] }]]);
            });

            test('a failed private reply after a failed record is only logged', async () => {
                const deps = makeDeps();
                (deps.sagaBackend.create as ReturnType<typeof mock>).mockRejectedValue(new Error('database failed'));
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
                const replyFailure = new Error('Discord error');
                (interaction.followUp as ReturnType<typeof mock>).mockRejectedValue(replyFailure);

                await makeAdapter(deps).handleButton(interaction);

                expect(editReply).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).toHaveBeenCalledWith({ err: replyFailure, msg: 'Failed to send a private reply to an approval click' });
            });

            test('a failed pending reply edit after the approval is recorded is logged and offers no retry', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
                const editError = new Error('Discord timeout');
                editReply.mockRejectedValueOnce(editError);

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
                expect(mockLogger.error).not.toHaveBeenCalled();
                expect(mockLogger.warn).toHaveBeenCalledWith({
                    err:       editError,
                    channelId: CARD_CHANNEL_ID,
                    messageId: CARD_MESSAGE_ID,
                    msg:       'Failed to show the pending approval card — the send outcome will replace it',
                });
            });

            test('a failed pending DM edit after the approval is recorded offers no retry', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);
                editReply.mockRejectedValueOnce(new Error('Discord timeout'));

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
                expect(mockLogger.error).not.toHaveBeenCalled();
            });

            test('a reply approve holds the card on the edit gate while recording and showing pending, then releases it', async () => {
                const cardEdits = new ApprovalCardEditGate();
                const heldDuring: string[] = [];
                const create = mock(async () => {
                    heldDuring.push(inspectCardEditGate(cardEdits).pendingEdit(CARD_MESSAGE_ID) === undefined ? 'create:free' : 'create:held');
                    return true;
                });
                const deps = makeDeps({ sagaBackend: { create } as unknown as ApprovedOutboundActionBackend });
                const handler = makeAdapter(deps, cardEdits);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
                editReply.mockImplementation(async () => {
                    heldDuring.push(inspectCardEditGate(cardEdits).pendingEdit(CARD_MESSAGE_ID) === undefined ? 'editReply:free' : 'editReply:held');
                    return {};
                });

                await handler.handleButton(interaction);

                expect(heldDuring).toEqual(['create:held', 'editReply:held']);
                expect(inspectCardEditGate(cardEdits).pendingEdit(CARD_MESSAGE_ID)).toBeUndefined();
            });

            test('a DM approve holds the card on the edit gate while recording, then releases it', async () => {
                const cardEdits = new ApprovalCardEditGate();
                const heldDuring: string[] = [];
                const create = mock(async () => {
                    heldDuring.push(inspectCardEditGate(cardEdits).pendingEdit(CARD_MESSAGE_ID) === undefined ? 'create:free' : 'create:held');
                    return true;
                });
                const deps = makeDeps({ sagaBackend: { create } as unknown as ApprovedOutboundActionBackend });
                const handler = makeAdapter(deps, cardEdits);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(heldDuring).toEqual(['create:held']);
                expect(inspectCardEditGate(cardEdits).pendingEdit(CARD_MESSAGE_ID)).toBeUndefined();
            });

            test('should NOT reply when reject path (showModal) throws', async () => {
                // Reject path does not defer, so neither editReply nor followUp would work
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply, showModal } = makeButtonInteraction(`bsky-send-reject:${TEST_UUID}`);
                showModal.mockRejectedValue(new Error('modal failed'));

                await handler.handleButton(interaction);

                // The interaction was not deferred
                expect(editReply).not.toHaveBeenCalled();
                expect(interaction.followUp).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalled();
            });
        });
    });

    describe('handleModalSubmit()', () => {
        test('should return early for unknown prefix', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeModalInteraction('email-other-modal:42');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should return early when uuid is missing (no colon in customId)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeModalInteraction('bsky-send-reject-reason');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should return early when uuid is empty string (colon with no value)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            // colon present but uuid is empty — !uuid guard fires
            const { interaction, deferUpdate } = makeModalInteraction('bsky-send-reject-reason:');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should deferUpdate and update embed with rejection reason', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate, editReply } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
        });

        test('should show "Rejected" title with reason in description after modal submit', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, editReply } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Off topic',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title: string, description: string } }[], components: unknown[] };
            expect(replyArg.embeds).toHaveLength(1);
            expect(replyArg.components).toHaveLength(0);
            expect(replyArg.embeds[0]?.data?.title).toBe('Rejected');
            expect(replyArg.embeds[0]?.data?.description).toBe('Off topic');
        });

        test('should use "No reason given" when reason is empty', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, editReply } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                '',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await expect(handler.handleModalSubmit(interaction)).resolves.toBeUndefined();

            const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title: string, description: string } }[], components: unknown[] };
            // The embed description should contain 'No reason given'
            expect(replyArg.embeds[0]?.data?.description).toContain('No reason given');
        });

        test('should log error if modal processing fails', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(`bsky-send-reject-reason:${TEST_UUID}`);
            // Force an error by making getTextInputValue throw
            (interaction.fields.getTextInputValue as ReturnType<typeof mock>).mockImplementation(() => {
                throw new Error('field error');
            });

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.error).toHaveBeenCalled();
        });

        test('should process bsky-dm-reject-reason modal and show rejection embed', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate, editReply } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE]) },
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(editReply).toHaveBeenCalledTimes(1);
            const replyArg = editReply.mock.calls[0]?.[0] as { embeds: unknown[], components: unknown[] };
            expect(replyArg.embeds).toHaveLength(1);
            expect(replyArg.components).toHaveLength(0);
        });

        test('should return early for bsky-dm-reject-reason when uuid is missing (no colon)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeModalInteraction('bsky-dm-reject-reason');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should return early for bsky-dm-reject-reason when uuid is empty string', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeModalInteraction('bsky-dm-reject-reason:');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        test('should persist reply rejection to backend with uuid from customId', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-12-06T12:00:00.000Z'));
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too aggressive',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(deps.rejectionBackend.recordRejection).toHaveBeenCalledTimes(1);
            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.type).toBe('reply');
            expect(recorded.uuid).toBe(TEST_UUID);
            expect(recorded.text).toBe(POST_TEXT);
            expect(recorded.targetHandle).toBe(TEST_HANDLE);
            expect(recorded.reply.parent.uri).toBe(PARENT_URI);
            expect(recorded.reply.parent.cid).toBe(PARENT_CID);
            expect(recorded.reason).toBe('Too aggressive');
            expect(recorded.rejectedAt).toBe('2026-12-06T12:00:00.000Z');
        });

        test('should persist DM rejection to backend with uuid from customId', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE, DM_HANDLE_BOB]) },
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            expect(deps.rejectionBackend.recordRejection).toHaveBeenCalledTimes(1);
            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.type).toBe('dm');
            expect(recorded.uuid).toBe(TEST_UUID);
            expect(recorded.text).toBe(DM_TEXT);
            expect(recorded.recipientHandles).toEqual([DM_HANDLE_ALICE, DM_HANDLE_BOB]);
            expect(recorded.convoId).toBe(DM_CONVO_ID);
            expect(recorded.reason).toBe('Not appropriate');
        });

        test('persists an empty conversation ID when the rejection embed omits that field', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: DM_TEXT, fields: [{ name: 'Recipients', value: JSON.stringify([DM_HANDLE_ALICE]) }] }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0]?.[0];
            expect(recorded.convoId).toBe('');
        });

        test('persists an empty reply target when the rejection embed omits Replying to', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: POST_TEXT, fields: makeEmbedFields().filter(field => field.name !== 'Replying to') }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0]?.[0];
            expect(recorded.targetHandle).toBe('');
        });

        test('should notify with wake:true and a rejection-keyed notify key after a reply rejection', async () => {
            const notify  = mock((_params: unknown) => true);
            const deps    = makeDeps({ notify });
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too aggressive',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(notify).toHaveBeenCalledTimes(1);
            expect(notify.mock.calls[0]?.[0]).toMatchObject({
                source: 'bsky-approval',
                text:   'Bluesky reply rejected: Too aggressive',
                wake:   true,
                key:    `${TEST_UUID}:rejected`,
            });
        });

        test('should notify with wake:true and a rejection-keyed notify key after a DM rejection', async () => {
            const notify  = mock((_params: unknown) => true);
            const deps    = makeDeps({ notify });
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE, DM_HANDLE_BOB]) },
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            expect(notify).toHaveBeenCalledTimes(1);
            expect(notify.mock.calls[0]?.[0]).toMatchObject({
                source: 'bsky-approval',
                text:   'Bluesky dm rejected: Not appropriate',
                wake:   true,
                key:    `${TEST_UUID}:rejected`,
            });
        });

        test('should resolve normally when notify is not provided on a reply rejection', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too aggressive',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await expect(handler.handleModalSubmit(interaction)).resolves.toBeUndefined();
            expect(deps.rejectionBackend.recordRejection).toHaveBeenCalledTimes(1);
        });

        test('should log info with rejection details after successful reply rejection', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too aggressive',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.info).toHaveBeenCalledTimes(1);
            const infoArg = (mockLogger.info as ReturnType<typeof mock>).mock.calls[0]?.[0] as Record<string, unknown>;
            expect(infoArg.type).toBe('reply');
            expect(infoArg.reason).toBe('Too aggressive');
            expect(infoArg.target).toBe(TEST_HANDLE);
            expect(infoArg.text).toBe(POST_TEXT);
            expect(infoArg.discordUpdated).toBe(true);
            expect(infoArg.msg).toBe('Discord admin rejected Bluesky post request');
        });

        test('should log info with rejection details after successful DM rejection', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE, DM_HANDLE_BOB]) },
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.info).toHaveBeenCalledTimes(1);
            const infoArg = (mockLogger.info as ReturnType<typeof mock>).mock.calls[0]?.[0] as Record<string, unknown>;
            expect(infoArg.type).toBe('dm');
            expect(infoArg.reason).toBe('Not appropriate');
            expect(infoArg.target).toBe(`${DM_HANDLE_ALICE}, ${DM_HANDLE_BOB}`);
            expect(infoArg.text).toBe(DM_TEXT);
            expect(infoArg.discordUpdated).toBe(true);
            expect(infoArg.msg).toBe('Discord admin rejected Bluesky post request');
        });

        test('records distinct activity types for reply and DM rejections', async () => {
            const activityLogger = { log: mock(async () => {}) };
            const replyDeps = makeDeps({ activityLogger });
            const replyHandler = makeAdapter(replyDeps);
            const { interaction: replyInteraction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too aggressive',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );
            await replyHandler.handleModalSubmit(replyInteraction);

            const dmDeps = makeDeps({ activityLogger });
            const dmHandler = makeAdapter(dmDeps);
            const { interaction: dmInteraction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE]) },
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                    ],
                }
            );
            await dmHandler.handleModalSubmit(dmInteraction);
            await Promise.resolve();

            expect(activityLogger.log).toHaveBeenNthCalledWith(1, {
                type:    'bsky-post-rejected',
                summary: 'Bluesky post/DM rejected',
            });
            expect(activityLogger.log).toHaveBeenNthCalledWith(2, {
                type:    'bsky-dm-rejected',
                summary: 'Bluesky post/DM rejected',
            });
        });

        test('logs only the first 100 characters of a rejected draft', async () => {
            const deps = makeDeps();
            const text = 'x'.repeat(125);
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Too long',
                { description: text, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ text: 'x'.repeat(100) }));
        });

        test('should not log info when rejection persistence fails — the database write is the gate', async () => {
            const deps = makeDeps();
            (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mockRejectedValueOnce(new Error('database timeout'));
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: POST_TEXT, fields: makeEmbedFields() }
            );

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.info).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry',
            }));
        });

        test('should persist reply with root URI/CID when present', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Off topic',
                { description: POST_TEXT, fields: makeEmbedFields({ rootUri: ROOT_URI, rootCid: ROOT_CID }) }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.reply.root.uri).toBe(ROOT_URI);
            expect(recorded.reply.root.cid).toBe(ROOT_CID);
        });

        test('should show error embed with original buttons when persist fails — NOT update to Rejected', async () => {
            const deps = makeDeps();
            (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mockRejectedValueOnce(new Error('database timeout'));
            const handler = makeAdapter(deps);
            const originalEmbed = { description: POST_TEXT, fields: makeEmbedFields() };
            const originalComponents = liveControls();
            const deferUpdate = mock(async () => ({}));
            const editReply   = mock(async () => ({}));
            const interaction = {
                customId: `bsky-send-reject-reason:${TEST_UUID}`,
                message:  {
                    embeds:     [originalEmbed],
                    components: originalComponents,
                },
                fields: {
                    getTextInputValue: mock((_fieldId: string) => 'Not appropriate'),
                },
                deferUpdate,
                editReply,
            } as unknown as ModalSubmitInteraction;

            await handler.handleModalSubmit(interaction);

            // editReply should be called with the error embed appended + original components preserved
            expect(editReply).toHaveBeenCalledTimes(1);
            const replyArg = (editReply.mock.calls[0] as unknown as [unknown])[0] as {
                embeds:     unknown[]
                components: unknown[]
            };
            // Should have the original embed(s) + error embed appended
            expect(replyArg.embeds.length).toBeGreaterThan(0);
            // Last embed should be the error embed
            const lastEmbed = replyArg.embeds[replyArg.embeds.length - 1] as { data: { title: string } };
            expect(lastEmbed.data.title).toContain('Rejection failed');
            // Original buttons should be preserved for retry
            expect(replyArg.components).toBe(originalComponents);
            expect(mockLogger.error).toHaveBeenCalled();
        });

        test('should show error embed and log error when embed is missing — gate prevents showing Rejected', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            // Create modal interaction WITHOUT embed data (message is undefined)
            const { interaction, editReply } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`,
                'Not appropriate'
            );

            await handler.handleModalSubmit(interaction);

            // Gate: persistence is skipped — no embed to extract data from
            expect(deps.rejectionBackend.recordRejection).not.toHaveBeenCalled();
            // Should show error embed (NOT "Rejected")
            expect(editReply).toHaveBeenCalledTimes(1);
            const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title: string, color?: number } }[], components: unknown[] };
            expect(replyArg.embeds).toHaveLength(1);
            expect(replyArg.embeds[0]?.data?.title).toContain('Rejection failed');
            // Should NOT show "Rejected"
            expect(replyArg.embeds[0]?.data?.title).not.toBe('Rejected');
            // Missing-embed error uses the amber color constant (pins src/integrations/bsky/outbound-approval-handler.ts AMBER)
            expect(replyArg.embeds[0]?.data?.color).toBe(0xFF_AA_00);
            // Should log error about missing embed
            expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Missing embed on Bluesky rejection modal — cannot extract rejection data',
            }));
            // Should NOT log info (no successful rejection)
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        test('should log warn and info with discordUpdated:false when editReply fails after successful persist', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const deferUpdate = mock(async () => ({}));
            const editReply   = mock(async (): Promise<unknown> => {
                throw new Error('Discord timeout');
            });
            const interaction = {
                customId: `bsky-send-reject-reason:${TEST_UUID}`,
                message:  {
                    embeds: [{
                        description: POST_TEXT,
                        fields:      makeEmbedFields(),
                    }],
                    components: liveControls(),
                },
                fields: {
                    getTextInputValue: mock((_fieldId: string) => 'Too aggressive'),
                },
                deferUpdate,
                editReply,
            } as unknown as ModalSubmitInteraction;

            await handler.handleModalSubmit(interaction);

            // Rejection persisted, Discord update failed — warn about Discord failure
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Failed to update Discord embed after Bluesky rejection',
            }));
            // Info still logged with discordUpdated: false
            expect(mockLogger.info).toHaveBeenCalledTimes(1);
            const infoArg = (mockLogger.info as ReturnType<typeof mock>).mock.calls[0]?.[0] as Record<string, unknown>;
            expect(infoArg.discordUpdated).toBe(false);
            expect(infoArg.msg).toBe('Discord admin rejected Bluesky post request');
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        test('should log error twice when both persist fails and error editReply fails', async () => {
            const deps = makeDeps();
            (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mockRejectedValueOnce(new Error('database timeout'));
            const handler = makeAdapter(deps);
            const deferUpdate = mock(async () => ({}));
            const editReply   = mock(async (): Promise<unknown> => {
                throw new Error('Discord also down');
            });
            const interaction = {
                customId: `bsky-send-reject-reason:${TEST_UUID}`,
                message:  {
                    embeds:     [{ description: POST_TEXT, fields: makeEmbedFields() }],
                    components: liveControls(),
                },
                fields: {
                    getTextInputValue: mock((_fieldId: string) => 'Not appropriate'),
                },
                deferUpdate,
                editReply,
            } as unknown as ModalSubmitInteraction;

            await handler.handleModalSubmit(interaction);

            expect(mockLogger.error).toHaveBeenCalledTimes(2);
        });

        test('should throw InvariantViolationError (caught by base handler) and NOT record a rejection when Parent URI/CID are missing from a rejection embed', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);

            // Create a modal interaction with an embed that has description but no fields —
            // extractRejectionItem can no longer default the strong ref to empty strings
            // (createAtUri('')/createCid('') would themselves throw), so it now throws
            // InvariantViolationError directly, mirroring handleApprove's identical guard.
            const deferUpdate = mock(async () => ({}));
            const editReply   = mock(async () => ({}));
            const interaction = {
                customId: `bsky-send-reject-reason:${TEST_UUID}`,
                message:  {
                    embeds: [{
                        description: 'Some draft text',
                        // No fields property
                    }],
                    components: liveControls(),
                },
                fields: {
                    getTextInputValue: mock((_fieldId: string) => 'Bad tone'),
                },
                deferUpdate,
                editReply,
            } as unknown as ModalSubmitInteraction;

            await handler.handleModalSubmit(interaction);

            expect(deps.rejectionBackend.recordRejection).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry',
            }));
            const loggedError = (mockLogger.error as ReturnType<typeof mock>).mock.calls[0]?.[0].err as {
                context: { location: string, invariant: string }
            };
            expect(loggedError.context).toEqual({
                location:  'extractRejectionItem',
                invariant: 'parent URI or CID missing despite embed present — upstream embed builder bug',
            });
            expect(editReply).toHaveBeenCalledTimes(1);
            const replyArg = (editReply.mock.calls[0] as unknown as [unknown])[0] as { embeds: { data: { title: string } }[] };
            const lastEmbed = replyArg.embeds[replyArg.embeds.length - 1];
            expect(lastEmbed.data.title).toContain('Rejection failed');
        });

        test('persists empty text when the rejection embed has a null description', async () => {
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-send-reject-reason:${TEST_UUID}`, 'No text', { fields: makeEmbedFields() }
            );
            (interaction.message!.embeds[0] as unknown as { description: string | null }).description = null;

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.text).toBe('');
        });

        test('finds the Recipients field after an unrelated first field', async () => {
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Conversation ID', value: DM_CONVO_ID },
                        { name: 'Recipients', value: JSON.stringify([DM_HANDLE_ALICE, DM_HANDLE_BOB]) },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.recipientHandles).toEqual([DM_HANDLE_ALICE, DM_HANDLE_BOB]);
        });

        test('reads recipients from the field named exactly Recipients, not one that merely starts with it', async () => {
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                {
                    description: DM_TEXT,
                    fields:      [
                        { name: 'Recipients (legacy)', value: JSON.stringify([DM_HANDLE_BOB]) },
                        { name: 'Recipients', value: JSON.stringify([DM_HANDLE_ALICE]) },
                    ],
                }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.recipientHandles).toEqual([DM_HANDLE_ALICE]);
        });

        test('treats an empty Recipients value as no recipients without trying to parse it', async () => {
            const deps = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction } = makeModalInteraction(
                `bsky-dm-reject-reason:${TEST_UUID}`,
                'Not appropriate',
                { description: DM_TEXT, fields: [{ name: 'Recipients', value: '' }] }
            );

            await handler.handleModalSubmit(interaction);

            const recorded = (deps.rejectionBackend.recordRejection as ReturnType<typeof mock>).mock.calls[0][0];
            expect(recorded.recipientHandles).toEqual([]);
            expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Failed to parse recipient handles from embed field',
            }));
        });

        test('should log error and NOT call recordRejection when handleMissingEmbed editReply throws', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const deferUpdate = mock(async () => ({}));
            const editReply   = mock(async (): Promise<unknown> => {
                throw new Error('Discord timeout');
            });
            const interaction = {
                customId: `bsky-send-reject-reason:${TEST_UUID}`,
                message:  undefined,
                fields:   {
                    getTextInputValue: mock((_fieldId: string) => 'Not appropriate'),
                },
                deferUpdate,
                editReply,
            } as unknown as ModalSubmitInteraction;

            await handler.handleModalSubmit(interaction);

            expect(deps.rejectionBackend.recordRejection).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                msg: 'Failed to send error editReply for missing embed',
            }));
        });
    });

    // ---------------------------------------------------------------------------
    // DM button handlers
    // ---------------------------------------------------------------------------

    describe('handleButton() — DM flows', () => {
        test('should return early for unknown prefix (dm path)', async () => {
            const deps    = makeDeps();
            const handler = makeAdapter(deps);
            const { interaction, deferUpdate } = makeDMButtonInteraction('bsky-other:42');

            await handler.handleButton(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
        });

        describe('bsky-dm-approve', () => {
            test('uses empty text when the DM embed description is null', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);
                (interaction.message.embeds[0] as unknown as { description: string | null }).description = null;

                await handler.handleButton(interaction);

                const saga = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0][0];
                expect(saga.params.text).toBe('');
            });
            test('should deferUpdate, create saga, show success embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deferUpdate).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
            });

            test('should create saga with convoId and DM text from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`, {
                    text:    DM_TEXT,
                    convoId: DM_CONVO_ID,
                });

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    type:   string
                    state:  string
                    params: Record<string, unknown>
                };
                expect(createArg.type).toBe('bsky_dm');
                expect(createArg.state).toBe('approved');
                expect(createArg.params.convoId).toBe(DM_CONVO_ID);
                expect(createArg.params.text).toBe(DM_TEXT);
            });

            test('should show "DM approved ✓" in the pending embed title', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string } }[] };
                expect(replyArg.embeds[0]?.data?.title).toContain('DM approved');
            });

            test('DM approve records the approval with the card ref before editing the card to pending', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const create = deps.sagaBackend.create as ReturnType<typeof mock>;
                expect(create.mock.invocationCallOrder[0]).toBeLessThan(editReply.mock.invocationCallOrder[0]);
                expect((create.mock.calls[0][0] as { approvalCard: unknown }).approvalCard).toEqual(CARD);
            });

            test('should clear buttons in success editReply', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: unknown[], components: unknown[] };
                expect(replyArg.embeds).toHaveLength(1);
                expect(replyArg.components).toHaveLength(0);
            });

            test('should throw InvariantViolationError (caught by base handler) if convoId is missing from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-dm-approve:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: DM_TEXT,
                            fields:      [],  // no fields — no convoId
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                // InvariantViolationError thrown and caught by base handleButton — generic error editReply
                expect(mockLogger.error).toHaveBeenCalled();
                const loggedError = (mockLogger.error as ReturnType<typeof mock>).mock.calls[0]?.[0].err as {
                    context: { location: string, invariant: string }
                };
                expect(loggedError.context).toEqual({
                    location:  'handleDMApprove',
                    invariant: 'convoId missing despite embed present — upstream embed builder bug',
                });
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should NOT add to allowlist on plain DM approve', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should log error and tell the admin privately, keeping the card, when embed is missing (dm-approve path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId:    `bsky-dm-approve:${TEST_UUID}`,
                    message:     { embeds: [] as unknown[], components: liveControls() },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Missing embed on Bluesky DM approval interaction — cannot proceed',
                }));
                expectOnlyPrivateReply(interaction, CARD_UNREADABLE);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
            });
        });

        describe('bsky-dm-approveallowlist', () => {
            test('should deferUpdate, create saga, kick off allowlist saga for each recipient, show DM Approved embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, editReply } = makeDMButtonInteraction(
                    `bsky-dm-approveallowlist:${TEST_UUID}`,
                    { recipientHandles: [DM_HANDLE_ALICE] }
                );

                await handler.handleButton(interaction);

                expect(deferUpdate).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                // PersonAllowlist: allowlist addition goes through saga interaction handler (1 per recipient)
                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenCalledTimes(1);
                expect(editReply).toHaveBeenCalledTimes(1);
            });

            test('should show "DM approved" in the pending embed title', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(
                    `bsky-dm-approveallowlist:${TEST_UUID}`,
                    { recipientHandles: [DM_HANDLE_ALICE] }
                );

                await handler.handleButton(interaction);

                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string } }[] };
                expect(replyArg.embeds[0]?.data?.title).toBe('DM approved ✓ — sending…');
            });

            test('should create saga with exact convoId from embed field', async () => {
                // Mutants 15/16: ConditionalExpression/EqualityOperator on convoId field lookup
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const customConvoId = 'specific-convo-xyz';
                const { interaction } = makeDMButtonInteraction(
                    `bsky-dm-approveallowlist:${TEST_UUID}`,
                    { recipientHandles: [DM_HANDLE_ALICE], convoId: customConvoId }
                );

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    params: Record<string, unknown>
                };
                expect(createArg.params.convoId).toBe(customConvoId);
            });

            test('should create saga with type bsky_dm and state approved', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(
                    `bsky-dm-approveallowlist:${TEST_UUID}`,
                    { recipientHandles: [DM_HANDLE_ALICE] }
                );

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    type:   string
                    state:  string
                    params: Record<string, unknown>
                };
                expect(createArg.type).toBe('bsky_dm');
                expect(createArg.state).toBe('approved');
                expect(createArg.params.text).toBe(DM_TEXT);
            });

            test('should use empty string for text when embed description is null', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const interaction = {
                    customId: `bsky-dm-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: null,
                            fields:      [
                                { name: 'Recipients',      value: JSON.stringify([DM_HANDLE_ALICE]), inline: false },
                                { name: 'Conversation ID', value: DM_CONVO_ID,                       inline: true },
                            ],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply:   mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                const createArg = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
                    params: Record<string, unknown>
                };
                expect(createArg.params.text).toBe('');
            });

            test('should throw InvariantViolationError (caught by base handler) and NOT start allowlist if convoId is missing from embed (dm-approveallowlist path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId: `bsky-dm-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: DM_TEXT,
                            fields:      [
                                { name: 'Recipients', value: JSON.stringify([DM_HANDLE_ALICE]), inline: false },
                                // Conversation ID intentionally omitted
                            ],
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                // InvariantViolationError thrown and caught by base handleButton — generic error editReply
                expect(mockLogger.error).toHaveBeenCalled();
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
                // Critical regression guard: allowlist must NOT fire when approval itself failed
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });

            test('should log error and tell the admin privately, keeping the card, when embed is missing (dm-approveallowlist path)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const editReply   = mock(async () => ({}));
                const interaction = {
                    customId:    `bsky-dm-approveallowlist:${TEST_UUID}`,
                    message:     { embeds: [] as unknown[], components: liveControls() },
                    deferUpdate: mock(async () => ({})),
                    editReply,
                    followUp:    mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Missing embed on Bluesky DM approve+allowlist interaction — cannot proceed',
                }));
                expectOnlyPrivateReply(interaction, CARD_UNREADABLE);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
            });
        });

        describe('bsky-dm-reject', () => {
            test('should show a modal for rejection reason without deferUpdate', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, deferUpdate, showModal } = makeDMButtonInteraction(`bsky-dm-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deferUpdate).not.toHaveBeenCalled();
                expect(showModal).toHaveBeenCalledTimes(1);
                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
            });

            test('should show modal with customId containing bsky-dm-reject-reason prefix and original uuid', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, showModal } = makeDMButtonInteraction(`bsky-dm-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(showModal).toHaveBeenCalledTimes(1);
                const modalArg = showModal.mock.calls[0]?.[0] as { data: { custom_id: string } };
                expect(modalArg.data.custom_id).toBe(`bsky-dm-reject-reason:${TEST_UUID}`);
            });

            test('should NOT call editReply when DM reject path (showModal) throws', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply, showModal } = makeDMButtonInteraction(`bsky-dm-reject:${TEST_UUID}`);
                showModal.mockRejectedValue(new Error('modal failed'));

                await handler.handleButton(interaction);

                expect(editReply).not.toHaveBeenCalled();
                expect(mockLogger.error).toHaveBeenCalled();
            });

            test('should show modal with title "Reject Bluesky DM" for bsky-dm-reject', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, showModal } = makeDMButtonInteraction(`bsky-dm-reject:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(showModal).toHaveBeenCalledTimes(1);
                const modalArg = showModal.mock.calls[0]?.[0] as { data: { title: string } };
                expect(modalArg.data.title).toBe('Reject Bluesky DM');
            });

            test('picks the modal title by exact prefix, so a longer prefix that merely begins with the DM one reads as a reply', () => {
                const adapter = makeAdapter(makeDeps()) as unknown as { rejectModalTitle: (buttonPrefix: string) => string };

                expect(adapter.rejectModalTitle('bsky-dm-reject-reason')).toBe('Reject Bluesky Reply');
            });
        });

        describe('activity logger failure handling', () => {
            test('records the reply-approval activity type and summary', async () => {
                const activityLogger = { log: mock(async () => {}) };
                const deps    = makeDeps({ activityLogger });
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);
                await Promise.resolve();

                expect(activityLogger.log).toHaveBeenCalledWith({
                    type:    'bsky-reply-approved',
                    summary: 'Bluesky reply approved for posting',
                });
            });

            test('records the DM-approval activity type and summary', async () => {
                const activityLogger = { log: mock(async () => {}) };
                const deps    = makeDeps({ activityLogger });
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);
                await Promise.resolve();

                expect(activityLogger.log).toHaveBeenCalledWith({
                    type:    'bsky-dm-approved',
                    summary: 'Bluesky DM approved for sending',
                });
            });

            test('activityLogger rejection for bsky-dm-approve logs warn and does not throw', async () => {
                const activityLogger = {
                    log: mock(async () => { throw new Error('Activity log network error'); }),
                };
                const deps    = makeDeps({ activityLogger });
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                // Should not throw even though activityLogger throws
                await handler.handleButton(interaction);

                expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Activity log failed for Bluesky DM approval',
                }));
            });

            test('activityLogger rejection for bsky-send-approve logs warn and does not throw', async () => {
                const activityLogger = {
                    log: mock(async () => { throw new Error('Activity log timeout'); }),
                };
                const deps    = makeDeps({ activityLogger });
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Activity log failed for Bluesky post approval',
                }));
            });

            test('activityLogger rejection on bsky rejection modal logs warn and does not throw', async () => {
                const activityLogger = {
                    log: mock(async () => { throw new Error('Activity log offline'); }),
                };
                const deps    = makeDeps({ activityLogger });
                const handler = makeAdapter(deps);
                const { interaction } = makeModalInteraction(
                    `bsky-send-reject-reason:${TEST_UUID}`,
                    'Not appropriate',
                    { description: POST_TEXT, fields: makeEmbedFields() }
                );

                await handler.handleModalSubmit(interaction);

                expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                    msg: 'Activity log failed for Bluesky rejection',
                }));
            });
        });

        describe('parseRecipientHandles — malformed JSON warning', () => {
            test('should log warn when Recipients field contains malformed JSON during DM rejection', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeModalInteraction(
                    `bsky-dm-reject-reason:${TEST_UUID}`,
                    'Not appropriate',
                    {
                        description: DM_TEXT,
                        fields:      [
                            { name: 'Recipients',      value: 'not-valid-json' },
                            { name: 'Conversation ID', value: DM_CONVO_ID },
                        ],
                    }
                );

                await handler.handleModalSubmit(interaction);

                expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                    recipientsValue: 'not-valid-json',
                    msg:             'Failed to parse recipient handles from embed field',
                }));
            });
        });

        describe('bsky-dm-approveallowlist — malformed JSON and empty recipients', () => {
            test('should still create saga when Recipients field is malformed JSON (Recipients field ignored after allowlist-saga simplification)', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const fields: { name: string, value: string, inline: boolean }[] = [
                    { name: 'Recipients',      value: 'not-valid-json', inline: false },
                    { name: 'Conversation ID', value: DM_CONVO_ID,      inline: true },
                ];
                const interaction = {
                    customId: `bsky-dm-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: DM_TEXT,
                            fields,
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply:   mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
                const { editReply } = interaction as unknown as { editReply: ReturnType<typeof mock> };
                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string } }[] };
                expect(replyArg.embeds[0]?.data?.title).toBe('DM approved ✓ — sending…');
            });

            test('should still create saga when Recipients field is absent from embed', async () => {
                const deps    = makeDeps();
                const handler = makeAdapter(deps);
                const fields: { name: string, value: string, inline: boolean }[] = [
                    { name: 'Conversation ID', value: DM_CONVO_ID, inline: true },
                    // No 'Recipients' field
                ];
                const interaction = {
                    customId: `bsky-dm-approveallowlist:${TEST_UUID}`,
                    message:  {
                        components: liveControls(),
                        embeds:     [{
                            description: DM_TEXT,
                            fields,
                        }],
                    },
                    deferUpdate: mock(async () => ({})),
                    editReply:   mock(async () => ({})),
                    showModal:   mock(async () => ({})),
                } as unknown as ButtonInteraction;

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).toHaveBeenCalledTimes(1);
                expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
                const { editReply } = interaction as unknown as { editReply: ReturnType<typeof mock> };
                const replyArg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string } }[] };
                expect(replyArg.embeds[0]?.data?.title).toBe('DM approved ✓ — sending…');
            });
        });

        describe('mutation regression coverage', () => {
            test('uses an ISO-8601 timestamp for reply approval sagas', async () => {
                jest.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const created = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0];
                expect(created.createdAt).toBe('2026-01-02T03:04:05.678Z');
                expect(created.updatedAt).toBe('2026-01-02T03:04:05.678Z');
            });

            test.each([
                ['reply', `bsky-send-approve:${TEST_UUID}`, false],
                ['DM',    `bsky-dm-approve:${TEST_UUID}`,   true],
            ])('records %s approvals under the uuid the card carries', async (_kind, customId, isDM) => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = isDM ? makeDMButtonInteraction(customId) : makeButtonInteraction(customId);

                await handler.handleButton(interaction);

                const created = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0];
                expect(created.id).toBe(TEST_UUID);
            });

            test('shows the complete pending reply approval status in blurple with no buttons', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const reply = editReply.mock.calls[0]?.[0] as { embeds: { toJSON: () => unknown }[], components: unknown[] };
                expect(reply.embeds.map(embed => embed.toJSON())).toEqual([{ title: 'Approved ✓ — posting…', color: 0x58_65_F2 }]);
                expect(reply.components).toEqual([]);
            });

            test('reply approve records the approval with the card ref before editing the card to pending', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const create = deps.sagaBackend.create as ReturnType<typeof mock>;
                expect(create.mock.invocationCallOrder[0]).toBeLessThan(editReply.mock.invocationCallOrder[0]);
                expect((create.mock.calls[0][0] as { approvalCard: unknown }).approvalCard).toEqual(CARD);
            });

            test('hands the reply target value to the allowlist saga', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`);

                await handler.handleButton(interaction);

                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenCalledWith(interaction, 'bsky', TEST_HANDLE);
            });

            test('rejects an empty DM conversation ID', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`, { convoId: '' });

                await handler.handleButton(interaction);

                expect(deps.sagaBackend.create).not.toHaveBeenCalled();
                expectOnlyPrivateReply(interaction, CLICK_FAILED);
            });

            test('uses one current instant for both DM saga timestamps', async () => {
                jest.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const created = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0];
                expect(created.createdAt).toBe('2026-01-02T03:04:05.678Z');
                expect(created.updatedAt).toBe('2026-01-02T03:04:05.678Z');
            });

            test('shows the complete DM approval status', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction, editReply } = makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`);

                await handler.handleButton(interaction);

                const reply = editReply.mock.calls[0]?.[0] as { embeds: { toJSON: () => unknown }[] };
                expect(reply.embeds.map(embed => embed.toJSON())).toEqual([{ title: 'DM approved ✓ — sending…', color: 0x58_65_F2 }]);
            });

            test('uses the first DM approval embed when a message contains several embeds', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(`bsky-dm-approveallowlist:${TEST_UUID}`);
                (interaction.message.embeds as unknown as { description: string, fields: { name: string, value: string, inline: boolean }[] }[]).push({
                    description: 'unrelated later embed',
                    fields:      [
                        { name: 'Recipients', value: JSON.stringify([DM_HANDLE_BOB]), inline: false },
                        { name: 'Conversation ID', value: 'later-conversation', inline: true },
                    ],
                });

                await handler.handleButton(interaction);

                const created = (deps.sagaBackend.create as ReturnType<typeof mock>).mock.calls[0]?.[0];
                expect(created.params).toMatchObject({ text: DM_TEXT, convoId: DM_CONVO_ID });
                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenCalledWith(interaction, 'bsky', DM_HANDLE_ALICE);
            });

            test('hands every DM recipient value to the allowlist saga', async () => {
                const deps = makeDeps();
                const handler = makeAdapter(deps);
                const { interaction } = makeDMButtonInteraction(
                    `bsky-dm-approveallowlist:${TEST_UUID}`, { recipientHandles: [DM_HANDLE_ALICE, DM_HANDLE_BOB] }
                );

                await handler.handleButton(interaction);

                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenNthCalledWith(1, interaction, 'bsky', DM_HANDLE_ALICE);
                expect(deps.allowlistInteractionHandler.startFromApproval).toHaveBeenNthCalledWith(2, interaction, 'bsky', DM_HANDLE_BOB);
            });
        });
    });
});

describe('BskyApprovalInteractionAdapter — one card, at most one approved action', () => {
    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
    });

    test.each([
        ['reply', false, 'bsky-send-approve'],
        ['DM',    true,  'bsky-dm-approve'],
    ])('two clicks on one %s card before its pending edit store one action, and a repost of the card stores none', async (_kind, isDM, prefix) => {
        const db = createTestDatabase();
        const backend = new ApprovedOutboundActionBackend(db);
        const adapter = makeAdapter(makeDeps({ sagaBackend: backend }), new ApprovalCardEditGate());
        const click = (): ReturnType<typeof makeButtonInteraction> => (isDM ? makeDMButtonInteraction : makeButtonInteraction)(`${prefix}:${TEST_UUID}`);
        const [first, second, reposted] = [click(), click(), click()];
        const card = { channelId: '900', messageId: '901' };
        Object.assign(first.interaction.message, { channelId: '900', id: '901' });
        Object.assign(second.interaction.message, { channelId: '900', id: '901' });
        Object.assign(reposted.interaction.message, { channelId: '900', id: '902' });

        try {
            await Promise.all([adapter.handleButton(first.interaction), adapter.handleButton(second.interaction)]);
            await adapter.handleButton(reposted.interaction);

            const { actions } = await backend.listAll();
            expect(actions.map(({ id, approvalCard }) => ({ id, approvalCard }))).toEqual([{ id: TEST_UUID, approvalCard: card }]);
        } finally {
            db.close();
        }

        expect(first.editReply).toHaveBeenCalledTimes(1);
        expect(first.interaction.followUp).not.toHaveBeenCalled();
        expectOnlyPrivateReply(second.interaction, ALREADY_APPROVED);
        expectOnlyPrivateReply(reposted.interaction, ALREADY_APPROVED);
        expect(mockLogger.info).toHaveBeenCalledWith({ ...card, msg: 'Bluesky approval click refused: this card was already approved' });
    });

    test.each([
        ['reply', false, 'bsky-send-approveallowlist'],
        ['DM',    true,  'bsky-dm-approveallowlist'],
    ])('a refused repeat on a %s card allowlists nobody', async (_kind, isDM, prefix) => {
        const deps = makeDeps({ sagaBackend: { create: mock(async () => false) } as unknown as ApprovedOutboundActionBackend });
        const { interaction } = (isDM ? makeDMButtonInteraction : makeButtonInteraction)(`${prefix}:${TEST_UUID}`);

        await makeAdapter(deps).handleButton(interaction);

        expectOnlyPrivateReply(interaction, ALREADY_APPROVED);
        expect(deps.allowlistInteractionHandler.startFromApproval).not.toHaveBeenCalled();
    });

    test.each([
        ['has no controls left',              []],
        ['has only another card\'s controls', [{ components: [{ customId: 'bsky-send-approve:another-uuid' }, { customId: 'unparseable' }] }]],
    ])('a click whose card %s records nothing and leaves the card as it is', async (_label, components) => {
        const deps = makeDeps();
        const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
        Object.assign(interaction.message, { components, embeds: [{ title: 'Approved ✓ — posting…', description: null, fields: [] }] });

        await makeAdapter(deps).handleButton(interaction);

        expectOnlyPrivateReply(interaction, CARD_DECIDED);
        expect(deps.sagaBackend.create).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test.each([
        ['a repeated approval', async (adapter: BskyApprovalInteractionAdapter, followUp: () => Promise<unknown>) => {
            const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
            return adapter.handleButton(Object.assign(interaction, { followUp }));
        }],
        ['a click on a decided card', async (adapter: BskyApprovalInteractionAdapter, followUp: () => Promise<unknown>) => {
            const { interaction } = makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`);
            Object.assign(interaction.message, { components: [] });
            return adapter.handleButton(Object.assign(interaction, { followUp }));
        }],
        ['a rejection of a decided card', async (adapter: BskyApprovalInteractionAdapter, followUp: () => Promise<unknown>) => {
            const { interaction } = makeModalInteraction(`bsky-send-reject-reason:${TEST_UUID}`, 'Too late', { fields: [], components: [] });
            return adapter.handleModalSubmit(Object.assign(interaction, { followUp }));
        }],
    ])('%s does not finish until its private reply is taken', async (_label, act) => {
        const reply = makeDeferred();
        const asked = makeDeferred();
        let finished = false;
        const adapter = makeAdapter(makeDeps({ sagaBackend: { create: mock(async () => false) } as unknown as ApprovedOutboundActionBackend }));

        const acting = act(adapter, async () => {
            asked.resolve();
            await reply.promise;
        }).then(() => {
            finished = true;
            return undefined;
        });
        await asked.promise;
        for(let turn = 0; turn < 10; turn++) {
            // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
            await Promise.resolve();
        }
        const finishedEarly = finished;
        reply.resolve();
        await acting;

        expect(finishedEarly).toBe(false);
    });

    test('a reject reason submitted after the card was decided records nothing and leaves the card as it is', async () => {
        const deps = makeDeps();
        const { interaction } = makeModalInteraction(`bsky-send-reject-reason:${TEST_UUID}`, 'Too late', { fields: [], components: [] });

        await makeAdapter(deps).handleModalSubmit(interaction);

        expectOnlyPrivateReply(interaction, CARD_DECIDED);
        expect(deps.rejectionBackend.recordRejection).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
    });
});

describe('BskyApprovalInteractionAdapter over mocked operations', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    function makeOpsAdapter(): { adapter: BskyApprovalInteractionAdapter, events: string[], approvals: BskyOutboundApprovals } {
        const events: string[] = [];
        const approvals = {
            approveReply: mock(async (_uuid: string) => {
                events.push('approveReply');
                return true;
            }),
            approveDm: mock(async (_uuid: string) => {
                events.push('approveDm');
                return true;
            }),
            reject: mock(async (_item: unknown) => {
                events.push('reject');
            }),
        } as unknown as BskyOutboundApprovals;
        const allowlist = {
            startFromApproval: mock(async (_interaction: unknown, platform: string, identifier: string) => {
                events.push(`startFromApproval:${platform}:${identifier}`);
                return { allowlistSuffix: '' };
            }),
        };
        return { adapter: new BskyApprovalInteractionAdapter({ approvals, allowlist }), events, approvals };
    }

    function track<T extends { deferUpdate: ReturnType<typeof mock>, editReply: ReturnType<typeof mock> }>(parts: T, events: string[]): T {
        parts.deferUpdate.mockImplementation(async () => {
            events.push('deferUpdate');
            return {};
        });
        parts.editReply.mockImplementation(async () => {
            events.push('editReply');
            return {};
        });
        return parts;
    }

    test('a reply approve button acknowledges, approves the reply parsed from the embed, then shows the pending card', async () => {
        const { adapter, events, approvals } = makeOpsAdapter();
        const { interaction } = track(makeButtonInteraction(`bsky-send-approve:${TEST_UUID}`, { rootUri: ROOT_URI, rootCid: ROOT_CID }), events);

        await adapter.handleButton(interaction);

        expect(approvals.approveReply).toHaveBeenCalledWith(TEST_UUID, { text: POST_TEXT, parentUri: PARENT_URI, parentCid: PARENT_CID, rootUri: ROOT_URI, rootCid: ROOT_CID }, CARD);
        expect(events).toEqual(['deferUpdate', 'approveReply', 'editReply']);
    });

    test('reply approve+allowlist acknowledges before approving and before the allowlist follow-up', async () => {
        const { adapter, events } = makeOpsAdapter();
        const { interaction } = track(makeButtonInteraction(`bsky-send-approveallowlist:${TEST_UUID}`), events);

        await adapter.handleButton(interaction);

        expect(events).toEqual(['deferUpdate', 'approveReply', 'editReply', `startFromApproval:bsky:${TEST_HANDLE}`]);
    });

    test('a DM approve button approves the text and convoId parsed from the embed, then shows the pending card', async () => {
        const { adapter, events, approvals } = makeOpsAdapter();
        const { interaction } = track(makeDMButtonInteraction(`bsky-dm-approve:${TEST_UUID}`), events);

        await adapter.handleButton(interaction);

        expect(approvals.approveDm).toHaveBeenCalledWith(TEST_UUID, { text: DM_TEXT, convoId: DM_CONVO_ID }, CARD);
        expect(events).toEqual(['deferUpdate', 'approveDm', 'editReply']);
    });

    test('DM approve+allowlist starts the allowlist follow-up for each recipient after approving', async () => {
        const { adapter, events } = makeOpsAdapter();
        const { interaction } = track(makeDMButtonInteraction(`bsky-dm-approveallowlist:${TEST_UUID}`, { recipientHandles: [DM_HANDLE_ALICE, DM_HANDLE_BOB] }), events);

        await adapter.handleButton(interaction);

        expect(events).toEqual([
            'deferUpdate',
            'approveDm',
            'editReply',
            `startFromApproval:bsky:${DM_HANDLE_ALICE}`,
            `startFromApproval:bsky:${DM_HANDLE_BOB}`,
        ]);
    });

    test('the reply reject modal passes the reply rejection extracted from the embed to reject', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-09-23T12:00:00.000Z'));
        const { adapter, events, approvals } = makeOpsAdapter();
        const { interaction } = track(makeModalInteraction(`bsky-send-reject-reason:${TEST_UUID}`, 'Off topic', { description: POST_TEXT, fields: makeEmbedFields() }), events);

        await adapter.handleModalSubmit(interaction);

        expect(approvals.reject).toHaveBeenCalledWith({
            type:         'reply',
            uuid:         TEST_UUID,
            text:         POST_TEXT,
            targetHandle: TEST_HANDLE,
            reply:        { parent: { uri: PARENT_URI, cid: PARENT_CID }, root: undefined },
            reason:       'Off topic',
            rejectedAt:   '2026-09-23T12:00:00.000Z',
        });
        expect(events).toEqual(['deferUpdate', 'reject', 'editReply']);
    });
});

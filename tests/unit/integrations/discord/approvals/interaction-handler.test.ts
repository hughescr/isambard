import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { EmbedBuilder, MessageFlags, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { mockLogger } from '../../../../setup';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import {
    APPROVAL_AMBER,
    APPROVAL_GREEN,
    APPROVAL_PENDING,
    APPROVAL_RED,
    DiscordOutboundApprovalInteractionHandler
} from '@/integrations/discord/approvals/interaction-handler';
import { appendDeliveryCode } from '@/utils';

/** The invisible code that proves to a replay that the card was posted. */
const DELIVERY_CODE = appendDeliveryCode('', 'iz0');

// ---------------------------------------------------------------------------
// Minimal concrete subclass — exercises the shared base-class behaviour
// directly, without any platform-specific routing logic getting in the way.
// ---------------------------------------------------------------------------

class TestOutboundApprovalHandler extends DiscordOutboundApprovalInteractionHandler<string> {
    readonly dispatchApprovedButtonImpl = mock(async (_prefix: string, _interaction: ButtonInteraction, _id: string): Promise<void> => { /* no-op by default */ });
    readonly performRejectionImpl       = mock(async (
        _prefix: string,
        _embed: { description?: string | null, fields?: { name: string, value: string }[] } | undefined,
        _reason: string,
        _interaction: ModalSubmitInteraction,
        _id: string
    ): Promise<void> => { /* no-op by default */ });

    protected isKnownButtonPrefix(prefix: string): boolean {
        return prefix === 'known-btn';
    }

    protected isRejectButtonPrefix(prefix: string): boolean {
        return prefix === 'known-reject';
    }

    protected isKnownModalPrefix(prefix: string): boolean {
        return prefix === 'known-modal';
    }

    protected parseId(raw: string): string | null {
        return raw === '' ? null : raw;
    }

    protected async dispatchApprovedButton(prefix: string, interaction: ButtonInteraction, id: string): Promise<void> {
        await this.dispatchApprovedButtonImpl(prefix, interaction, id);
    }

    protected async performRejection(
        prefix: string,
        embed: { description?: string | null, fields?: { name: string, value: string }[] } | undefined,
        reason: string,
        interaction: ModalSubmitInteraction,
        id: string
    ): Promise<void> {
        await this.performRejectionImpl(prefix, embed, reason, interaction, id);
    }

    protected rejectModalCustomId(buttonPrefix: string, rawId: string): string {
        return `${buttonPrefix}-reason:${rawId}`;
    }

    protected rejectModalTitle(_buttonPrefix: string): string {
        return 'Reject Title';
    }

    protected buildRejectionFailedLog(err: unknown, id: string): Record<string, unknown> {
        return { err, id };
    }

    // Test-only exposure of protected shared helpers.
    exposedBuildPendingEmbed(title: string) {
        return this.buildPendingEmbed(title);
    }

    exposedApprovalCardRef(interaction: ButtonInteraction) {
        return this.approvalCardRef(interaction);
    }

    exposedBuildRejectedEmbed(reason: string) {
        return this.buildRejectedEmbed(reason);
    }

    async exposedRecordApprovalThenShowPending(interaction: ButtonInteraction, record: (card: { channelId: string, messageId: string }) => Promise<boolean>): Promise<boolean> {
        return this.recordApprovalThenShowPending(interaction, 'Pending…', record);
    }
}

function makeHandler(cardEdits?: ApprovalCardEditGate): TestOutboundApprovalHandler {
    return new TestOutboundApprovalHandler(cardEdits);
}

function makeButtonInteraction(customId: string): {
    interaction: ButtonInteraction
    deferUpdate: ReturnType<typeof mock>
    editReply:   ReturnType<typeof mock>
    followUp:    ReturnType<typeof mock>
    showModal:   ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const editReply   = mock(async () => ({}));
    const followUp    = mock(async () => ({}));
    const showModal   = mock(async () => ({}));
    const interaction = {
        customId,
        deferUpdate,
        editReply,
        followUp,
        showModal,
    } as unknown as ButtonInteraction;
    return { interaction, deferUpdate, editReply, followUp, showModal };
}

function makeModalInteraction(customId: string): {
    interaction: ModalSubmitInteraction
    deferUpdate: ReturnType<typeof mock>
} {
    const deferUpdate = mock(async () => ({}));
    const interaction = {
        customId,
        deferUpdate,
        fields:  { getTextInputValue: mock(() => 'a reason') },
        message: { embeds: [] },
    } as unknown as ModalSubmitInteraction;
    return { interaction, deferUpdate };
}

describe('DiscordOutboundApprovalInteractionHandler', () => {
    beforeEach(() => {
        mockLogger.error.mockClear();
    });

    // -----------------------------------------------------------------------
    // Embed colour constants (GREEN / RED / AMBER / PENDING) are a pure
    // display-only constant table: they don't drive any branching logic, so one
    // pinning test per constant (exact-value equality) is enough to kill every
    // NumberLiteralValue mutant on these literals. Change detector: an editor
    // changing the palette must consciously update this test too.
    // -----------------------------------------------------------------------
    describe('embed colour constants (change detector — see src/integrations/discord/approvals/interaction-handler.ts palette)', () => {
        test('the shared approval-card palette has the pinned values', () => {
            expect({ APPROVAL_GREEN, APPROVAL_RED, APPROVAL_AMBER, APPROVAL_PENDING }).toEqual({
                APPROVAL_GREEN:   0x00_AA_00,
                APPROVAL_RED:     0xFF_00_00,
                APPROVAL_AMBER:   0xFF_AA_00,
                APPROVAL_PENDING: 0x58_65_F2,
            });
        });

        test('buildPendingEmbed has the given title and the PENDING colour', () => {
            const handler = makeHandler();
            const embed   = handler.exposedBuildPendingEmbed('Approved ✓ — sending…');
            expect(embed.toJSON()).toEqual({ title: 'Approved ✓ — sending…', color: 0x58_65_F2 });
        });

        test('buildRejectedEmbed uses RED (0xFF0000)', () => {
            const handler = makeHandler();
            const embed   = handler.exposedBuildRejectedEmbed('reason');
            expect(embed.data.color).toBe(0xFF_00_00);
        });
    });

    describe('approvalCardRef', () => {
        test('approvalCardRef returns the clicked message channel and id', () => {
            const interaction = { message: { channelId: 'ch-1', id: 'msg-1' } } as unknown as ButtonInteraction;

            expect(makeHandler().exposedApprovalCardRef(interaction)).toEqual({ channelId: 'ch-1', messageId: 'msg-1' });
        });
    });

    describe('recordApprovalThenShowPending()', () => {
        function cardInteraction(): { interaction: ButtonInteraction, editReply: ReturnType<typeof mock> } {
            const editReply = mock(async () => ({}));
            return { interaction: { message: { channelId: 'ch-1', id: 'msg-1', content: `An earlier instruction${DELIVERY_CODE}` }, editReply } as unknown as ButtonInteraction, editReply };
        }

        test('records under the card\'s exclusive hold, then shows the pending card, and resolves true', async () => {
            const cardEdits = new ApprovalCardEditGate();
            const { interaction, editReply } = cardInteraction();
            const seen: string[] = [];

            const recorded = await makeHandler(cardEdits).exposedRecordApprovalThenShowPending(interaction, async (card) => {
                seen.push(`${card.channelId}/${card.messageId}:${inspectCardEditGate(cardEdits).pendingEdit('msg-1') === undefined ? 'free' : 'held'}`);
                return true;
            });

            expect(recorded).toBe(true);
            expect(seen).toEqual(['ch-1/msg-1:held']);
            expect(editReply.mock.calls).toEqual([[{ content: DELIVERY_CODE, embeds: [expect.any(EmbedBuilder)], components: [] }]]);
            expect(inspectCardEditGate(cardEdits).pendingEdit('msg-1')).toBeUndefined();
        });

        test('a refused record shows no pending card, resolves false and releases the card', async () => {
            const cardEdits = new ApprovalCardEditGate();
            const { interaction, editReply } = cardInteraction();

            expect(await makeHandler(cardEdits).exposedRecordApprovalThenShowPending(interaction, async () => false)).toBe(false);
            expect(editReply).not.toHaveBeenCalled();
            expect(inspectCardEditGate(cardEdits).pendingEdit('msg-1')).toBeUndefined();
        });

        test('waits for another exclusive holder of the card before recording', async () => {
            const cardEdits = new ApprovalCardEditGate();
            const { interaction } = cardInteraction();
            const releaseOther = inspectCardEditGate(cardEdits).hold('msg-1');
            const record = mock(async () => true);

            const recording = makeHandler(cardEdits).exposedRecordApprovalThenShowPending(interaction, record);
            await Promise.resolve();
            await Promise.resolve();
            expect(record).not.toHaveBeenCalled();

            releaseOther();
            expect(await recording).toBe(true);
            expect(record).toHaveBeenCalledTimes(1);
        });
    });

    describe('handleButton() error message', () => {
        test('tells the admin privately, leaving the card as it is, when the approved dispatch throws', async () => {
            const handler = makeHandler();
            const failure = new Error('dispatch failed');
            handler.dispatchApprovedButtonImpl.mockRejectedValue(failure);
            const { interaction, editReply, followUp } = makeButtonInteraction('known-btn:1');

            await handler.handleButton(interaction);

            expect(editReply).not.toHaveBeenCalled();
            expect(followUp.mock.calls).toEqual([[{
                content: 'An error occurred processing your request. Please try again.',
                flags:   MessageFlags.Ephemeral,
            }]]);
            expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, prefix: 'known-btn', msg: 'Outbound approval button handler failed' }]]);
        });

        test('does not finish until the private reply is taken', async () => {
            const handler = makeHandler();
            handler.dispatchApprovedButtonImpl.mockRejectedValue(new Error('dispatch failed'));
            const { interaction, followUp } = makeButtonInteraction('known-btn:1');
            const gate = Promise.withResolvers<object>();
            const started = Promise.withResolvers<undefined>();
            followUp.mockImplementation(async () => {
                started.resolve(undefined);
                return gate.promise;
            });
            let finished = false;

            const operation = handler.handleButton(interaction).then(() => {
                finished = true;
                return undefined;
            });
            await started.promise;
            await Promise.resolve();
            await Promise.resolve();
            const finishedEarly = finished;
            gate.resolve({});
            await operation;

            expect(finishedEarly).toBe(false);
        });
    });

    describe('handleModalSubmit() customId parsing', () => {
        test('proceeds (does not short-circuit) when customId has more than two colon-separated parts', async () => {
            const handler = makeHandler();
            const { interaction, deferUpdate } = makeModalInteraction('known-modal:id1:extra-part');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).toHaveBeenCalledTimes(1);
            expect(handler.performRejectionImpl).toHaveBeenCalledTimes(1);
            const call = handler.performRejectionImpl.mock.calls[0] as unknown as [string, unknown, string, ModalSubmitInteraction, string];
            // rawId is parts[1] — the segment after the first colon.
            expect(call[4]).toBe('id1');
        });

        test('short-circuits when customId has fewer than two parts', async () => {
            const handler = makeHandler();
            const { interaction, deferUpdate } = makeModalInteraction('known-modal-no-colon');

            await handler.handleModalSubmit(interaction);

            expect(deferUpdate).not.toHaveBeenCalled();
            expect(handler.performRejectionImpl).not.toHaveBeenCalled();
        });
    });

    test('handleModalSubmit() starts the rejection only when Discord has taken the acknowledgement', async () => {
        const handler = makeHandler();
        const { interaction, deferUpdate } = makeModalInteraction('known-modal:id1');
        const acknowledged = Promise.withResolvers<object>();
        deferUpdate.mockImplementation(async () => acknowledged.promise);

        const operation = handler.handleModalSubmit(interaction);
        for(let turn = 0; turn < 10; turn++) {
            // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
            await Promise.resolve();
        }
        const startedEarly = handler.performRejectionImpl.mock.calls.length;
        acknowledged.resolve({});
        await operation;

        expect(startedEarly).toBe(0);
        expect(handler.performRejectionImpl).toHaveBeenCalledTimes(1);
    });
});

// ---------------------------------------------------------------------------
// replyWithErrorEmbed() is private and reached only when rejection persistence
// throws, so it is exercised end-to-end through handleModalSubmit().
// ---------------------------------------------------------------------------
function makeFailingModalInteraction(message: unknown): {
    interaction: ModalSubmitInteraction
    editReply:   ReturnType<typeof mock>
} {
    const editReply   = mock(async () => ({}));
    const interaction = {
        customId:    'known-modal:1',
        deferUpdate: mock(async () => ({})),
        editReply,
        fields:      { getTextInputValue: mock(() => 'please reject this') },
        message,
    } as unknown as ModalSubmitInteraction;
    return { interaction, editReply };
}

describe('DiscordOutboundApprovalInteractionHandler.replyWithErrorEmbed()', () => {
    beforeEach(() => {
        mockLogger.error.mockClear();
    });

    function makeFailingHandler(): TestOutboundApprovalHandler {
        const handler = makeHandler();
        handler.performRejectionImpl.mockImplementation(async () => {
            throw new Error('persist failed');
        });
        return handler;
    }

    test('preserves the original embed and appends the amber retry error embed', async () => {
        const handler  = makeFailingHandler();
        const original = new EmbedBuilder().setDescription('original reason');
        const { interaction, editReply } = makeFailingModalInteraction({ embeds: [original], components: [] });

        await handler.handleModalSubmit(interaction);

        expect(editReply).toHaveBeenCalledTimes(1);
        const arg = editReply.mock.calls[0]?.[0] as { embeds: { data: { title?: string, description?: string, color?: number } }[] };
        expect(arg.embeds).toHaveLength(2);
        expect(arg.embeds[0]?.data.description).toBe('original reason');
        // Exact text — a truncated or rewritten message must fail this test.
        expect(arg.embeds[1]?.data.title).toBe('Rejection failed — please retry');
        expect(arg.embeds[1]?.data.description).toBe('Could not save rejection to backend.');
        expect(arg.embeds[1]?.data.color).toBe(0xFF_AA_00);
    });

    test('sends an explicit empty components array and no preserved embed when the message is absent', async () => {
        const handler = makeFailingHandler();
        const { interaction, editReply } = makeFailingModalInteraction(null);

        await handler.handleModalSubmit(interaction);

        expect(editReply).toHaveBeenCalledTimes(1);
        const arg = editReply.mock.calls[0]?.[0] as { components: unknown, embeds: unknown[] };
        expect(arg.embeds).toHaveLength(1);
        // [] rather than undefined: the edit payload must clear components, not omit the key.
        expect(arg.components).toEqual([]);
    });
});

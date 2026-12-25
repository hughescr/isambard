import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test';
import { MessageFlags, type ButtonInteraction, type EmbedBuilder, type ModalBuilder, type ModalSubmitInteraction } from 'discord.js';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import { BskyApprovalRequestBackend, BskyOutboundApprovals, BskyRejectionBackend, createAtUri, createCid, type BskyApprovalRequest, type BskyRejectionItem } from '@/integrations/bsky';
import { BskyApprovalInteractionAdapter, type BskyApprovalInteractionAdapterDeps } from '@/integrations/discord/approvals/bsky-adapter';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { APPROVAL_PENDING, APPROVAL_RED } from '@/integrations/discord/approvals/interaction-handler';
import { ApprovedOutboundActionBackend, type ApprovalCardRef } from '@/services';

const ID = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const CARD: ApprovalCardRef = { channelId: '900', messageId: '901' };

const parent = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/p'), cid: createCid('bafyp') };
const REPLY: BskyApprovalRequest = { type: 'reply', text: 'Hi!', targetHandle: 'someone.bsky.social', reply: { parent } };
const DM: BskyApprovalRequest = { type: 'dm', text: 'Hey', recipientHandles: ['alice.bsky.social', 'bob.bsky.social'], convoId: 'convo-1' };

const CLICK_FAILED = 'An error occurred processing your request. Please try again.';
const NOT_OPEN = 'This request is no longer open: it was already approved or rejected, or it is more than 7 days old. Nothing was changed. If nobody decided it, Izzy has to propose it again.';

/** The interaction methods that a click or a submitted form uses, each recorded in `events` by its name. */
function makeInteraction(customId: string, events: string[], messageId: string = CARD.messageId) {
    const record = (name: string) => mock(async (_payload?: unknown): Promise<unknown> => {
        events.push(name);
        return {};
    });
    const calls = { deferUpdate: record('deferUpdate'), editReply: record('editReply'), followUp: record('followUp'), showModal: record('showModal') };
    const interaction = {
        customId,
        // Not what is stored: nothing may be read back from the card.
        message: { id: messageId, channelId: CARD.channelId, content: '', embeds: [{ description: 'the text on the card', fields: [] }], components: [] },
        fields:  { getTextInputValue: () => 'Off topic' },
        ...calls,
    };
    return {
        ...calls,
        button: interaction as unknown as ButtonInteraction, // boundary cast: only what a click uses
        modal:  interaction as unknown as ModalSubmitInteraction, // boundary cast: only what a submitted form uses
    };
}

/** The card as the one edit left it. */
function editedCard(editReply: ReturnType<typeof makeInteraction>['editReply']) {
    expect(editReply).toHaveBeenCalledTimes(1);
    const { embeds: [embed], components } = editReply.mock.calls[0][0] as { embeds: [EmbedBuilder], components: unknown[] };
    return { ...embed.toJSON(), components };
}

function makeAdapter(cardEdits = new ApprovalCardEditGate()) {
    const events: string[] = [];
    const approve = mock(async (_id: string, _card: ApprovalCardRef): Promise<BskyApprovalRequest | undefined> => {
        events.push('approve');
        return REPLY;
    });
    const reject = mock(async (_id: string, reason: string): Promise<BskyRejectionItem | undefined> => {
        events.push('reject');
        return { ...REPLY, uuid: ID, reason, rejectedAt: 'now' };
    });
    const startFromApproval = mock<BskyApprovalInteractionAdapterDeps['allowlist']['startFromApproval']>(async (_interaction, platform, identifier) => {
        events.push(`allowlist ${platform} ${identifier}`);
        return { allowlistSuffix: '' };
    });
    const adapter = new BskyApprovalInteractionAdapter({ approvals: { approve, reject }, allowlist: { startFromApproval }, cardEdits });
    return { adapter, events, approve, reject, startFromApproval };
}

beforeEach(() => {
    mockLogger.info.mockClear();
    mockLogger.warn.mockClear();
    mockLogger.error.mockClear();
});

describe('BskyApprovalInteractionAdapter: approve buttons', () => {
    test.each([
        ['bsky-request-send-approve', REPLY, 'Approved ✓ — posting…', []],
        ['bsky-request-send-approveallowlist', REPLY, 'Approved ✓ — posting…', ['allowlist bsky someone.bsky.social']],
        ['bsky-request-dm-approve', DM, 'DM approved ✓ — sending…', []],
        ['bsky-request-dm-approveallowlist', DM, 'DM approved ✓ — sending…', ['allowlist bsky alice.bsky.social', 'allowlist bsky bob.bsky.social']],
    ])('%s acknowledges, approves the stored request, shows the pending card and starts only the allowlist flows it offers', async (prefix, request, title, allowlisted) => {
        const { adapter, events, approve, startFromApproval } = makeAdapter();
        approve.mockImplementation(async () => {
            events.push('approve');
            return request;
        });
        const { button, editReply } = makeInteraction(`${prefix}:${ID}`, events);

        await adapter.handleButton(button);

        expect(approve.mock.calls).toEqual([[ID, CARD]]);
        expect(events).toEqual(['deferUpdate', 'approve', 'editReply', ...allowlisted]);
        expect(editedCard(editReply)).toEqual({ title, color: APPROVAL_PENDING, components: [] });
        expect(startFromApproval.mock.calls.every(([interaction]) => interaction === button)).toBe(true);
    });

    test.each(['bsky-request-send-approve', 'bsky-request-send-approveallowlist', 'bsky-request-dm-approve', 'bsky-request-dm-approveallowlist'])(
        '%s on a request that is no longer open tells the admin privately, leaves the card and allowlists nobody',
        async (prefix) => {
            const { adapter, events, approve } = makeAdapter();
            approve.mockResolvedValue(undefined);
            const { button, followUp } = makeInteraction(`${prefix}:${ID}`, events);

            await adapter.handleButton(button);

            expect(events).toEqual(['deferUpdate', 'followUp']);
            expect(followUp.mock.calls).toEqual([[{ content: NOT_OPEN, flags: MessageFlags.Ephemeral }]]);
            expect(mockLogger.info).not.toHaveBeenCalled();
            expect(mockLogger.error).not.toHaveBeenCalled();
        }
    );

    test('a failed approval is logged and told privately, leaves the card and allowlists nobody', async () => {
        const { adapter, events, approve } = makeAdapter();
        const failure = new Error('disk full');
        approve.mockRejectedValue(failure);
        const { button, followUp } = makeInteraction(`bsky-request-send-approveallowlist:${ID}`, events);

        await adapter.handleButton(button);

        expect(events).toEqual(['deferUpdate', 'followUp']);
        expect(followUp.mock.calls).toEqual([[{ content: CLICK_FAILED, flags: MessageFlags.Ephemeral }]]);
        expect(mockLogger.error.mock.calls as unknown[]).toEqual([[{ err: failure, prefix: 'bsky-request-send-approveallowlist', msg: 'Outbound approval button handler failed' }]]);
    });

    test('the card is held on the given edit gate from the approval to the pending edit, then released', async () => {
        const cardEdits = new ApprovalCardEditGate();
        const { adapter, events, approve } = makeAdapter(cardEdits);
        const { button, editReply } = makeInteraction(`bsky-request-send-approve:${ID}`, events);
        const held: boolean[] = [];
        const noteHold = (): void => {
            held.push(inspectCardEditGate(cardEdits).pendingEdit(CARD.messageId) !== undefined);
        };
        approve.mockImplementation(async () => {
            noteHold();
            return REPLY;
        });
        editReply.mockImplementation(async () => {
            noteHold();
            return {};
        });

        await adapter.handleButton(button);
        noteHold();

        expect(held).toEqual([true, true, false]);
    });

    test.each(['email-other:42', 'bsky-other:42', 'bsky-request-send-approve', 'bsky-request-send-approve:'])('ignores the button %s', async (customId) => {
        const { adapter, events } = makeAdapter();

        await adapter.handleButton(makeInteraction(customId, events).button);

        expect(events).toEqual([]);
    });
});

describe('BskyApprovalInteractionAdapter: reject', () => {
    test.each([
        ['bsky-request-send-reject', 'Reject Bluesky Reply', 'bsky-request-send-reject-reason'],
        ['bsky-request-dm-reject', 'Reject Bluesky DM', 'bsky-request-dm-reject-reason'],
        // Cards that an older build posted; the reason is then refused.
        ['bsky-send-reject', 'Reject Bluesky Reply', 'bsky-send-reject-reason'],
        ['bsky-dm-reject', 'Reject Bluesky DM', 'bsky-dm-reject-reason'],
    ])('%s asks for an optional reason and decides nothing yet', async (prefix, title, modalPrefix) => {
        const { adapter, events } = makeAdapter();
        const { button, showModal } = makeInteraction(`${prefix}:${ID}`, events);

        await adapter.handleButton(button);

        expect(events).toEqual(['showModal']);
        const modal = (showModal.mock.calls[0][0] as ModalBuilder).toJSON();
        expect({ title: modal.title, custom_id: modal.custom_id }).toEqual({ title, custom_id: `${modalPrefix}:${ID}` });
        expect(modal.components).toEqual([expect.objectContaining({ component: expect.objectContaining({ custom_id: 'reject-reason', required: false }) })]);
    });

    test.each([
        ['bsky-request-send-reject-reason', { ...REPLY, text: 'x'.repeat(125) }, 'someone.bsky.social', 'x'.repeat(100)],
        ['bsky-request-dm-reject-reason', DM, 'alice.bsky.social, bob.bsky.social', 'Hey'],
    ] as const)('%s acknowledges, rejects the stored request with the reason, shows that on the card and logs it', async (prefix, request, target, text) => {
        const { adapter, events, reject } = makeAdapter();
        reject.mockImplementation(async (_id, reason) => {
            events.push('reject');
            return { ...request, uuid: ID, reason, rejectedAt: 'now' };
        });
        const { modal, editReply } = makeInteraction(`${prefix}:${ID}`, events);

        await adapter.handleModalSubmit(modal);

        expect(reject.mock.calls).toEqual([[ID, 'Off topic']]);
        expect(events).toEqual(['deferUpdate', 'reject', 'editReply']);
        expect(editedCard(editReply)).toEqual({ title: 'Rejected', description: 'Off topic', color: APPROVAL_RED, components: [] });
        expect(mockLogger.info.mock.calls as unknown[]).toEqual([[{
            type: request.type, reason: 'Off topic', target, text, discordUpdated: true, msg: 'Discord admin rejected Bluesky post request',
        }]]);
    });

    test('a rejection whose card cannot be edited stands, and the log says that the card was not updated', async () => {
        const { adapter, events } = makeAdapter();
        const failure = new Error('Discord timeout');
        const { modal, editReply, followUp } = makeInteraction(`bsky-request-send-reject-reason:${ID}`, events);
        editReply.mockRejectedValue(failure);

        await adapter.handleModalSubmit(modal);

        expect(mockLogger.warn.mock.calls as unknown[]).toEqual([[{ err: failure, uuid: ID, msg: 'Failed to update Discord embed after Bluesky rejection' }]]);
        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ discordUpdated: false }));
        expect(mockLogger.error).not.toHaveBeenCalled();
        expect(followUp).not.toHaveBeenCalled();
    });

    test('a rejection of a request that is no longer open is refused privately, leaves the card and logs nothing', async () => {
        const { adapter, events, reject } = makeAdapter();
        reject.mockResolvedValue(undefined);
        const { modal, followUp } = makeInteraction(`bsky-request-dm-reject-reason:${ID}`, events);

        await adapter.handleModalSubmit(modal);

        expect(events).toEqual(['deferUpdate', 'followUp']);
        expect(followUp.mock.calls).toEqual([[{ content: NOT_OPEN, flags: MessageFlags.Ephemeral }]]);
        expect(mockLogger.info).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test('a failed rejection is logged and told privately, and leaves the card, which another decision may have changed', async () => {
        const { adapter, events, reject } = makeAdapter();
        const failure = new Error('disk full');
        reject.mockRejectedValue(failure);
        const { modal, followUp } = makeInteraction(`bsky-request-send-reject-reason:${ID}`, events);

        await adapter.handleModalSubmit(modal);

        expect(events).toEqual(['deferUpdate', 'followUp']);
        expect(followUp.mock.calls).toEqual([[{ content: CLICK_FAILED, flags: MessageFlags.Ephemeral }]]);
        expect(mockLogger.info).not.toHaveBeenCalled();
        expect(mockLogger.error.mock.calls as unknown[]).toEqual([[{
            err: failure, uuid: ID, msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry',
        }]]);
    });

    test.each(['email-other:42', 'bsky-request-send-reject:42', 'bsky-request-send-reject-reason', 'bsky-request-dm-reject-reason:'])('ignores the form %s', async (customId) => {
        const { adapter, events } = makeAdapter();

        await adapter.handleModalSubmit(makeInteraction(customId, events).modal);

        expect(events).toEqual([]);
    });
});

/** Hold one call of `held` open, and tell what `act` was like while it was held: `pending` when it waits for the call. */
async function statusWhileHeld(held: ReturnType<typeof mock>, act: () => Promise<void>): Promise<string> {
    const called = Promise.withResolvers<void>();
    const release = Promise.withResolvers<unknown>();
    held.mockImplementation(async () => {
        called.resolve();
        return release.promise;
    });
    const acting = act();
    await called.promise;
    for(let turn = 0; turn < 10; turn++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
    const status = Bun.peek.status(acting);
    release.resolve({});
    await acting;
    return status;
}

describe('BskyApprovalInteractionAdapter: a click is finished only when its last step is', () => {
    test('the allowlist flow', async () => {
        const { adapter, events, startFromApproval } = makeAdapter();
        const { button } = makeInteraction(`bsky-request-send-approveallowlist:${ID}`, events);

        expect(await statusWhileHeld(startFromApproval, async () => adapter.handleButton(button))).toBe('pending');
    });

    test('the edit of a rejected card', async () => {
        const { adapter, events } = makeAdapter();
        const { modal, editReply } = makeInteraction(`bsky-request-send-reject-reason:${ID}`, events);

        expect(await statusWhileHeld(editReply, async () => adapter.handleModalSubmit(modal))).toBe('pending');
    });

    test.each([
        ['a refused approval', false, undefined],
        ['a refused rejection', true, undefined],
        ['a failed rejection', true, new Error('disk full')],
    ])('the private reply to %s', async (_name, isRejection, failure) => {
        const { adapter, events, approve, reject } = makeAdapter();
        approve.mockResolvedValue(undefined);
        reject.mockImplementation(async () => {
            if(failure) {
                throw failure;
            }
            return undefined;
        });
        const { button, modal, followUp } = makeInteraction(isRejection ? `bsky-request-send-reject-reason:${ID}` : `bsky-request-send-approve:${ID}`, events);

        expect(await statusWhileHeld(followUp, async () => (isRejection ? adapter.handleModalSubmit(modal) : adapter.handleButton(button)))).toBe('pending');
    });
});

describe('BskyApprovalInteractionAdapter: decisions on the stored requests', () => {
    let db: Database;
    let requests: BskyApprovalRequestBackend;
    let adapter: BskyApprovalInteractionAdapter;

    beforeEach(() => {
        db = createTestDatabase();
        requests = new BskyApprovalRequestBackend(db);
        adapter = new BskyApprovalInteractionAdapter({
            approvals: new BskyOutboundApprovals({ requests, actionWriter: new ApprovedOutboundActionBackend(db), rejectionBackend: new BskyRejectionBackend(db) }),
            allowlist: { startFromApproval: async () => ({ allowlistSuffix: '' }) },
            cardEdits: new ApprovalCardEditGate(),
        });
    });

    afterEach(() => {
        db.close();
    });

    async function decide(prefix: string, interaction: ReturnType<typeof makeInteraction>): Promise<void> {
        await (prefix.endsWith('-reason') ? adapter.handleModalSubmit(interaction.modal) : adapter.handleButton(interaction.button));
    }

    function recorded(): unknown {
        return db.query('SELECT (SELECT count(*) FROM approved_actions) AS approved, (SELECT count(*) FROM bsky_rejections) AS rejected').get();
    }

    test.each([
        'bsky-send-approve', 'bsky-send-approveallowlist', 'bsky-send-reject-reason',
        'bsky-dm-approve', 'bsky-dm-approveallowlist', 'bsky-dm-reject-reason',
    ])('%s, from a card that an older build posted, is refused privately and leaves the card', async (prefix) => {
        const events: string[] = [];
        const interaction = makeInteraction(`${prefix}:${ID}`, events);

        await decide(prefix, interaction);

        expect(events).toEqual(['deferUpdate', 'followUp']);
        expect(interaction.followUp.mock.calls).toEqual([[{ content: NOT_OPEN, flags: MessageFlags.Ephemeral }]]);
        expect(recorded()).toEqual({ approved: 0, rejected: 0 });
    });

    test.each([
        ['bsky-request-send-approve', 'bsky-request-send-approve'],
        ['bsky-request-send-approve', 'bsky-request-send-reject-reason'],
        ['bsky-request-send-reject-reason', 'bsky-request-send-approve'],
    ])('%s and %s, on two copies of the card: one is recorded and changes its own card, the other is refused', async (firstPrefix, secondPrefix) => {
        const id = requests.create(REPLY);
        const first = makeInteraction(`${firstPrefix}:${id}`, []);
        const copy = makeInteraction(`${secondPrefix}:${id}`, [], '902');

        await Promise.all([decide(firstPrefix, first), decide(secondPrefix, copy)]);

        const [winner, loser] = first.editReply.mock.calls.length === 1 ? [first, copy] : [copy, first];
        const approved = editedCard(winner.editReply).title !== 'Rejected';
        expect(recorded()).toEqual({ approved: approved ? 1 : 0, rejected: approved ? 0 : 1 });
        expect(winner.followUp).not.toHaveBeenCalled();
        expect(loser.editReply).not.toHaveBeenCalled();
        expect(loser.followUp.mock.calls).toEqual([[{ content: NOT_OPEN, flags: MessageFlags.Ephemeral }]]);
    });
});

/**
 * From the admin's click on an approval card to the call that sends, and back to the card, on the
 * real store and with the handlers that the application uses. Only the clients, Discord and the
 * clock are fake.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import type { ActionRowBuilder, APIEmbed, ButtonBuilder, ButtonInteraction, Channel, EmbedBuilder } from 'discord.js';
import { makeHealthRegistry } from '../helpers/fake-health-registry';
import { createTestDatabase } from '../helpers/sqlite-test-db';
import { mockLogger } from '../setup';
import { createApprovedActionHandlers } from '@/app/approved-action-handlers';
import { PendingNotices } from '@/app/pending-notices';
import type { ChannelId } from '@/config';
import { BskyApprovalRequestBackend, BskyOutboundApprovals, BskyRejectionBackend, createAtUri, createCid, type BlueskyClient, type BskyApprovalRequest } from '@/integrations/bsky';
import { BskyApprovalInteractionAdapter } from '@/integrations/discord/approvals/bsky-adapter';
import { buildBskyApprovalEmbed } from '@/integrations/discord/approvals/bsky-embeds';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { EmailApprovalInteractionAdapter } from '@/integrations/discord/approvals/email-adapter';
import { buildEmailApprovalCard } from '@/integrations/discord/approvals/email-approval-card';
import { createApprovedActionOutcomeDelivery } from '@/integrations/discord/approvals/outcome-delivery';
import { buildDraftSummary, EmailOutboundApprovals, type WildDuckClient, type WildDuckMessage } from '@/integrations/email';
import { ApprovedOutboundActionBackend, createApprovedActionOutcomeReporter, createApprovedOutboundActionExecutor } from '@/services';

const PARENT = { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/parent'), cid: createCid('bafyparent') };
const ROOT = { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/root'), cid: createCid('bafyroot') };
const CARD_CHANNEL = '900' as ChannelId;
const CARD = '901';
const ADMIN_CHANNEL = '902' as ChannelId;

/** Posts, messages and mails that left the process, as the arguments of the call that sent each. */
type Sent = [client: 'post reply' | 'direct message' | 'mail', ...args: unknown[]];

let db: Database;
let sent: Sent[];

beforeEach(() => {
    jest.useFakeTimers();
    db = createTestDatabase();
    sent = [];
});

afterEach(() => {
    db.close();
    jest.useRealTimers();
});

/** A client method that records what it was asked to send; the signal is left out. */
function sends(client: Sent[0]) {
    return async (...args: unknown[]): Promise<void> => {
        sent.push([client, ...args.filter(arg => !(arg instanceof AbortSignal))]);
    };
}

/** The draft of an email that waits for approval, as the mailbox holds it. */
const DRAFT: WildDuckMessage = { id: 42, draft: true, messageId: '<d@x>', date: '2026-09-23T12:00:00.000Z', to: [{ address: 'a@example.com' }], subject: 'Lunch', text: 'On Friday?', metaData: {} };

/** A mailbox with that draft. */
function makeMailbox() {
    const draft = structuredClone(DRAFT);
    return {
        getMessage:            async () => structuredClone(draft),
        updateMessageMetadata: async (_folder: string, _uid: number, metaData: Record<string, unknown>) => {
            draft.metaData = metaData;
        },
        updateMessageFlags: async () => undefined,
        submitMessage:      sends('mail'),
    };
}

/** The card as Discord returns it: the embed that was posted, and the buttons under it. */
function posted(embed: EmbedBuilder, row: ActionRowBuilder<ButtonBuilder>) {
    const buttons = row.toJSON().components.map(button => ({
        label:    'label' in button ? button.label : undefined,
        customId: 'custom_id' in button ? button.custom_id : undefined,
    }));
    return { embed: embed.toJSON(), buttons };
}

/** The card of a request that is stored first, as the application does it. */
function bskyCard(request: BskyApprovalRequest) {
    const { embed, actionRow } = buildBskyApprovalEmbed(new BskyApprovalRequestBackend(db).create(request), request);
    return posted(embed, actionRow);
}

function replyCard() {
    return bskyCard({ type: 'reply', text: 'Hi *[you]*', targetHandle: 'a.bsky.social', reply: { parent: PARENT, root: ROOT } });
}

/** An answer to a post that starts its thread. */
function rootlessReplyCard() {
    return bskyCard({ type: 'reply', text: 'Hi', targetHandle: 'a.bsky.social', reply: { parent: PARENT } });
}

function messageCard() {
    return bskyCard({ type: 'dm', text: '> Hey', recipientHandles: ['a.bsky.social'], convoId: 'convo-1' });
}

function emailCard() {
    const { embeds: [embed], components: [row] } = buildEmailApprovalCard({ uid: DRAFT.id, summary: buildDraftSummary(DRAFT), state: 'pending' });
    return posted(embed, row);
}

test.each([
    ['a Bluesky reply', replyCard, ['post reply', 'Hi *[you]*', { parent: PARENT, root: ROOT }], ['Approved ✓ — posting…', 'Posted ✓']],
    ['a Bluesky reply without a root post', rootlessReplyCard, ['post reply', 'Hi', { parent: PARENT, root: undefined }], ['Approved ✓ — posting…', 'Posted ✓']],
    ['a Bluesky message', messageCard, ['direct message', 'convo-1', '> Hey'], ['DM approved ✓ — sending…', 'DM sent ✓']],
    ['an email', emailCard, ['mail', 'Drafts', 42], ['Approved ✓ — sending…', 'Sent ✓']],
] as const)('one click that approves %s sends what the card showed, once, and that very card says so', async (_name, buildCard, expected, [pending, done]) => {
    const card = buildCard();
    const backend = new ApprovedOutboundActionBackend(db);
    const cardEdits = new ApprovalCardEditGate();
    const mailbox = makeMailbox();
    const allowlist = { startFromApproval: mock(async () => ({ allowlistSuffix: '' })) };
    const adapter = buildCard === emailCard
        ? new EmailApprovalInteractionAdapter({ approvals: new EmailOutboundApprovals({ wildDuckClient: mailbox, actionWriter: backend, actionReader: backend, draftLocks: cardEdits, notify: () => true }), allowlist, cardEdits })
        : new BskyApprovalInteractionAdapter({ approvals: new BskyOutboundApprovals({ requests: new BskyApprovalRequestBackend(db), actionWriter: backend, rejectionBackend: new BskyRejectionBackend(db) }), allowlist, cardEdits });
    const executor = createApprovedOutboundActionExecutor({
        backend,
        registry: makeHealthRegistry({ available: { bsky: true, email: true } }),
        ...createApprovedActionHandlers({
            bskyClient: { replyToPost: sends('post reply'), sendDirectMessage: sends('direct message') } as unknown as BlueskyClient, // boundary cast: only what sends
            emailSetup: { wildDuckClient: mailbox as unknown as WildDuckClient }, // boundary cast: only what an approved send uses
        }),
        logger:            mockLogger,
        onOutcomeRecorded: () => undefined,
    });

    // Discord, where every channel exists: `shown` is each edit of a message, with its new title.
    const shown: { channel: string, message: string, title: string | undefined }[] = [];
    const show = (channel: string, id: string) => async ({ embeds }: { embeds: { toJSON(): APIEmbed }[] }): Promise<{ url: string }> => {
        shown.push({ channel, message: id, title: embeds[0].toJSON().title });
        return { url: `https://discord.test/${channel}/${id}` };
    };
    const fetchChannel = async (channel: string): Promise<Channel> => ({
        isTextBased: () => true,
        messages:    { edit: async (id: string, edited: { embeds: { toJSON(): APIEmbed }[] }) => show(channel, id)(edited) },
    } as unknown as Channel); // boundary cast: only what an edit of the card uses
    const message = { id: CARD, channelId: CARD_CHANNEL, content: '', embeds: [card.embed], components: [{ components: card.buttons }], fetch: async () => message };
    const reporter = createApprovedActionOutcomeReporter({
        backend,
        logger:  mockLogger,
        deliver: createApprovedActionOutcomeDelivery({
            backend,
            cardEdits,
            fetchChannel,
            isDiscordReady: () => true,
            queueOutcome:   new PendingNotices(db, () => true, mockLogger).queueOutcome,
            adminChannelId: ADMIN_CHANNEL,
            adminUserId:    '1',
        }),
    });

    const { customId } = card.buttons.find(({ label }) => label === 'Approve')!;
    await adapter.handleButton({ customId, message, deferUpdate: async () => undefined, followUp: async () => undefined, editReply: show(CARD_CHANNEL, CARD) } as unknown as ButtonInteraction); // boundary cast: only what a click uses
    expect(await executor.executeOnce()).toEqual({ executed: 1, failed: 0, unverified: 0 });
    expect(await executor.executeOnce()).toEqual({ executed: 0, failed: 0, unverified: 0 });
    expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });

    expect(sent as unknown[]).toEqual([[...expected]]);
    expect(shown).toEqual([
        { channel: CARD_CHANNEL, message: CARD, title: pending },
        { channel: CARD_CHANNEL, message: CARD, title: done },
    ]);
    const { actions } = await backend.listAll();
    expect(actions.map(({ state }) => state)).toEqual(['executed']);
});

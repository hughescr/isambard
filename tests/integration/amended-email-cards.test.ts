/**
 * An amended email draft and the admin's approval cards (#307): the real amend tool, card
 * presenter, click handler, approval operations, card gate and outbox delivery. Only the mailbox
 * and Discord are fake. Whatever happens to the card of the old version, a click on it can neither
 * send nor reject anything, and the new version can be approved from its own card.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { APIEmbed, ButtonInteraction, MessageCreateOptions, ModalSubmitInteraction, TextChannel } from 'discord.js';
import { callSdkTool } from '../helpers/sdk-mcp-client';
import { createTestDatabase } from '../helpers/sqlite-test-db';
import { createEmailMCPServer } from '@/agent';
import type { ChannelId } from '@/config';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { EmailApprovalInteractionAdapter } from '@/integrations/discord/approvals/email-adapter';
import { EmailApprovalCardPresenter } from '@/integrations/discord/approvals/email-approval-cards';
import { createOutboxReplayDeliverFn } from '@/integrations/discord/outbox-replay';
import { buildEmailApprovalCardTransport } from '@/integrations/discord/setup/email-setup';
import { EmailOutboundApprovals, type WildDuckClient, type WildDuckMessage, type WildDuckUploadPayload } from '@/integrations/email';
import { ApprovedOutboundActionBackend, type OutboxCompletion, type OutboxItem } from '@/services';

const ADMIN_CHANNEL = '900' as ChannelId;
const OLD = 42;
const NEW = 43;
const PENDING = 'Outbound Email Approval Required';
const GONE = 'Draft no longer exists — nothing was approved or rejected';
const GREY = 'Superseded by a newer card';

/** What Discord returns for a posted card: its embeds, and its controls as `customId`s. */
interface Card {
    id:         string
    channelId:  string
    author:     { id: string }
    content:    string
    embeds:     APIEmbed[]
    components: { components: { customId?: string }[] }[]
    fetch:      () => Promise<Card>
    edit:       (payload: object) => Promise<void>
}

let db: Database;
let drafts: Map<number, WildDuckMessage>;
let cards: Card[];
/** What becomes of the next card that is posted at once, and of an edit of a card by the bot. */
let discord: { posting: 'sent' | 'queued' | 'unavailable', editFailure?: Error };
/** When set, WildDuck cannot be read. */
let mailboxFailure: Error | undefined;
let notified: ReturnType<typeof mock<(notice: unknown) => boolean>>;

/** The outbox row of the card of the old version. */
function queuedOldCard(completion: OutboxCompletion, progress: OutboxItem['progress']): OutboxItem {
    return {
        id:          'aaaaaaaa-1111-4222-8333-444444444444',
        createdAt:   '2026-12-01T12:00:00.000Z',
        type:        'email_approval',
        service:     'discord',
        destination: ADMIN_CHANNEL,
        dedupeKey:   'key',
        payload:     { embeds: [{ title: PENDING, description: 'Old text' }], components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Approve', custom_id: `email-send-approve:${OLD}` }] }] },
        completion,
        progress,
    };
}

/** Puts the parts of a payload that are given on a card, as Discord stores them. */
function show(card: Card, payload: object): void {
    const wire = JSON.stringify(payload);
    const { content, embeds, components } = JSON.parse(wire) as { content?: string | null, embeds?: APIEmbed[], components?: { components: { custom_id?: string }[] }[] };
    card.content = content === undefined ? card.content : content ?? '';
    card.embeds = embeds ?? card.embeds;
    card.components = components?.map(row => ({ components: row.components.map(control => ({ customId: control.custom_id })) })) ?? card.components;
}

function postCard(payload: object): Card {
    const card: Card = {
        id:         String(901 + cards.length),
        channelId:  ADMIN_CHANNEL,
        author:     { id: 'bot' },
        content:    '',
        embeds:     [],
        components: [],
        fetch:      async () => structuredClone({ ...card, fetch: undefined, edit: undefined }) as unknown as Card, // boundary cast: the click handler reads only the controls
        edit:       async (edited) => {
            show(card, edited);
        },
    };
    show(card, payload);
    cards.push(card);
    return card;
}

/** The admin channel, whose history the presenter and the outbox read. */
function adminChannel(send: (payload: object) => Promise<Card> = async payload => postCard(payload)): TextChannel {
    const own = (card: Card) => ({
        ...card,
        fetch: async () => own(card),
        edit:  async (payload: object) => {
            if(discord.editFailure !== undefined) {
                throw discord.editFailure;
            }
            show(card, payload);
        },
    });
    return {
        client:   { user: { id: 'bot' } },
        messages: { fetch: async () => new Map(cards.map(card => [card.id, own(card)])) },
        send,
    } as unknown as TextChannel; // boundary cast: only what a post and a read of the history use
}

function draft(uid: number, text: string, metaData: Record<string, unknown> = {}): WildDuckMessage {
    return { id: uid, draft: true, messageId: `<draft-${uid}@example.com>`, date: '2026-12-01T12:00:00.000Z', to: [{ address: 'a@example.com' }], subject: 'Lunch', text, references: [], metaData };
}

/** The mailbox, the amend tool, the cards and the click handler, wired as the application wires them. */
function startApp() {
    const wildDuckClient = {
        getUserAddresses: async () => [{ id: '1', address: 'izzy@example.com', name: 'Izzy', main: true, tags: ['informal', 'formal'] }],
        getMessage:       async (_folder: string, uid: number) => {
            if(mailboxFailure !== undefined) {
                throw mailboxFailure;
            }
            return structuredClone(drafts.get(uid) ?? null);
        },
        updateMessageMetadata: async (_folder: string, uid: number, metaData: Record<string, unknown>) => {
            drafts.set(uid, { ...drafts.get(uid)!, metaData });
        },
        updateMessageFlags:   async () => undefined,
        uploadReplacingDraft: async (payload: WildDuckUploadPayload, previousUid: number) => {
            drafts.delete(previousUid);
            drafts.set(NEW, draft(NEW, payload.text, payload.metaData));
            return { id: NEW, previousDeleted: true };
        },
    } as unknown as WildDuckClient; // boundary cast: only what an amend and a decision use
    const gate = new ApprovalCardEditGate();
    const actions = new ApprovedOutboundActionBackend(db);
    const approvals = new EmailOutboundApprovals({ wildDuckClient, actionWriter: actions, actionReader: actions, draftLocks: gate, notify: notified });
    const queued: OutboxCompletion[] = [];
    const presenter = new EmailApprovalCardPresenter({
        wildDuckClient,
        draftMeta: approvals,
        cardEdits: gate,
        ...buildEmailApprovalCardTransport({
            adminDiscordChannelId: ADMIN_CHANNEL,
            discordCapability:     {
                fetchChannel:  async () => adminChannel(),
                sendToChannel: async (_channel, payload, metadata) => {
                    switch(discord.posting) {
                        case 'sent': {
                            return { status: 'sent', message: postCard(payload as object) as never }; // boundary cast: the presenter reads only the status
                        }
                        case 'queued': {
                            queued.push(metadata!.completion!);
                            return { status: 'queued', outboxId: 'o1' };
                        }
                        case 'unavailable': {
                            return { status: 'unavailable' };
                        }
                    }
                },
            },
        }),
    });
    const adapter = new EmailApprovalInteractionAdapter({ approvals, allowlist: { startFromApproval: async () => ({ allowlistSuffix: '' }) }, cardEdits: gate });
    const tools = createEmailMCPServer({ wildDuckClient, approvalCards: presenter, draftLocks: gate });
    /** What a click or a form on `card` gives the handler: the card as it was when the admin opened it. */
    const interactionOn = (card: Card, customId: string) => ({
        customId,
        message:     card,
        fields:      { getTextInputValue: () => 'Too late' },
        deferUpdate: async () => undefined,
        followUp:    async () => undefined,
        editReply:   async (payload: object) => {
            show(card, payload);
        },
    });
    return {
        presenter,
        queued,
        amend:    async () => callSdkTool(tools, 'amendAndResubmitDraft', { message: `Drafts:${OLD}`, body: 'New text' }),
        approve:  async (card: Card, uid: number) => adapter.handleButton(interactionOn(card, `email-send-approve:${uid}`) as unknown as ButtonInteraction), // boundary cast: only what a click uses
        reject:   async (card: Card, uid: number) => adapter.handleModalSubmit(interactionOn(card, `email-send-reject-reason:${uid}`) as unknown as ModalSubmitInteraction), // boundary cast: only what a form uses
        /** The uids of the drafts with a recorded approval. */
        approved: async () => {
            const listed = await actions.listAll();
            return listed.actions.map(action => (action.params as { uid: number }).uid);
        },
    };
}

const titles = (): (string | undefined)[] => cards.map(card => card.embeds[0].title);
const shownText = (card: Card): string | undefined => card.embeds[0].description;

beforeEach(() => {
    db = createTestDatabase();
    drafts = new Map([[OLD, draft(OLD, 'Old text')]]);
    cards = [];
    discord = { posting: 'sent' };
    mailboxFailure = undefined;
    notified = mock((_notice: unknown) => true);
});

afterEach(() => {
    db.close();
});

test('an amend posts a new card with the new text, turns the old one grey, and only the new one approves', async () => {
    const app = startApp();
    await app.presenter.present(OLD);
    const amended = await app.amend();
    const [oldCard, newCard] = cards;

    expect(amended.isError).toBeUndefined();
    expect(titles()).toEqual([GREY, PENDING]);
    expect(oldCard.components).toEqual([]);
    expect(shownText(newCard)).toBe('New text');

    await app.approve(oldCard, OLD);
    expect(await app.approved()).toEqual([]);
    await app.approve(newCard, NEW);
    expect(await app.approved()).toEqual([NEW]);
});

test('when the old card cannot be turned grey, a click on it sends nothing, and it then says that its draft is gone', async () => {
    const app = startApp();
    await app.presenter.present(OLD);
    discord.editFailure = new Error('Missing Permissions');
    await app.amend();
    const [oldCard, newCard] = cards;
    expect(titles()).toEqual([PENDING, PENDING]);
    expect(shownText(oldCard)).toBe('Old text');

    await app.approve(oldCard, OLD);

    expect(await app.approved()).toEqual([]);
    expect(titles()).toEqual([GONE, PENDING]);
    await app.approve(newCard, NEW);
    expect(await app.approved()).toEqual([NEW]);
});

test('a card of the old version that the queue is already sending arrives after the amend, and a click on it sends nothing', async () => {
    const app = startApp();
    discord.posting = 'queued';
    await app.presenter.present(OLD);
    expect(app.queued).toEqual([{ kind: 'email_approval_card', draftUid: OLD }]);
    const item = queuedOldCard(app.queued[0], { attemptCount: 0 });
    const sending = Promise.withResolvers<undefined>();
    const discordTakes = Promise.withResolvers<undefined>();
    const channel = adminChannel(async (payload: MessageCreateOptions) => {
        sending.resolve(undefined);
        await discordTakes.promise;
        return postCard(payload);
    });
    const delivering = createOutboxReplayDeliverFn({ fetchChannel: async () => channel, emailApprovalCards: app.presenter })(item, async () => undefined);
    await sending.promise;

    discord.posting = 'sent';
    await app.amend();
    discordTakes.resolve(undefined);
    await delivering;
    const [newCard, oldCard] = cards;
    expect(cards.map(card => shownText(card))).toEqual(['New text', 'Old text']);

    await app.approve(oldCard, OLD);

    expect(await app.approved()).toEqual([]);
    expect(titles()).toEqual([PENDING, GONE]);
    await app.approve(newCard, NEW);
    expect(await app.approved()).toEqual([NEW]);
});

test('a queued card of the old version that Discord took without an acknowledgement is not posted again after the amend, even when the mailbox cannot be read', async () => {
    const app = startApp();
    discord.posting = 'queued';
    await app.presenter.present(OLD);
    const deliver = createOutboxReplayDeliverFn({ fetchChannel: async () => adminChannel(), emailApprovalCards: app.presenter });
    await deliver(queuedOldCard(app.queued[0], { attemptCount: 0 }), async () => undefined);
    discord.posting = 'sent';
    await app.amend();
    expect(titles()).toEqual([GREY, PENDING]);
    mailboxFailure = new Error('WildDuck is down');

    // The row was never deleted, so it is replayed, and only the channel's history can prove the post.
    await deliver(queuedOldCard(app.queued[0], { attemptCount: 1, outcome: 'unknown' }), async () => undefined);

    expect(titles()).toEqual([GREY, PENDING]);
});

test('when the new card cannot be posted, Izzy is told, the old card stays as it is, and a click on it sends nothing', async () => {
    const app = startApp();
    await app.presenter.present(OLD);
    discord.posting = 'unavailable';

    const amended = await app.amend();

    expect(amended.content).toEqual([{ type: 'text', text: expect.stringMatching(/^Draft saved as Drafts:43 but failed to notify admin\./) }]);
    expect(cards.map(card => shownText(card))).toEqual(['Old text']);
    await app.approve(cards[0], OLD);
    expect(await app.approved()).toEqual([]);
    expect(titles()).toEqual([GONE]);
});

test('a reject form of the old card, sent in after the new version was approved and sent, rejects nothing', async () => {
    const app = startApp();
    await app.presenter.present(OLD);
    discord.editFailure = new Error('Missing Permissions');
    await app.amend();
    const [oldCard, newCard] = cards;
    await app.approve(newCard, NEW);
    drafts.delete(NEW); // WildDuck removes a draft that it has submitted.
    notified.mockClear();

    await app.reject(oldCard, OLD);

    expect(await app.approved()).toEqual([NEW]);
    expect(drafts.size).toBe(0);
    expect(notified).not.toHaveBeenCalled();
    expect(titles()).toEqual([GONE, 'Approved ✓ — sending…']);
});

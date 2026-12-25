/**
 * What every approval card does, whatever it asks about: one list of cases for each way to decide
 * on a Bluesky reply, a Bluesky message and an email, on the real store (#309). What only one kind
 * of card does is in `bsky-adapter.test.ts` and `email-adapter.test.ts`.
 */
import type { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { MessageFlags, type APIEmbed } from 'discord.js';
import { CARD_CHANNEL, CARD_ID, COPY_ID, DELIVERY_CODE, logged, openDesk, settle, type Act, type Card, type Desk } from '../../../../helpers/approval-desk';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import type { NotifyParams } from '@/agent';
import { createAtUri, createCid, type BskyApprovalRequest } from '@/integrations/bsky';

const NOW = '2026-09-23T12:00:00.000Z';
const WEEK = 7 * 86_400_000;
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

const CLICK_FAILED = 'An error occurred processing your request. Please try again.';
const NOT_OPEN = 'This request is no longer open: it was already approved or rejected, or it is more than 7 days old. Nothing was changed. If nobody decided it, Izzy has to propose it again.';
const STALE_CARD = 'This button belongs to an earlier version of this draft, or the card was already decided — nothing was approved or rejected. Use the current card.';
const ALREADY_DECIDED = 'This draft was already approved or rejected.';

const parent = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/p'), cid: createCid('bafyp') };
const root = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/r'), cid: createCid('bafyr') };
const REPLY: BskyApprovalRequest = { type: 'reply', text: 'Hi *there*', targetHandle: 'someone.bsky.social', reply: { parent, root } };
const DM: BskyApprovalRequest = { type: 'dm', text: 'Hey', recipientHandles: ['alice.bsky.social', 'bob.bsky.social'], convoId: 'convo-1' };

/** An answer to a click: what happens after the acknowledgement, and what the admin reads or sees. */
interface Answer {
    events: string[]
    reply?: string
    shown?: APIEmbed
    info?:  unknown[]
}

/** One way to decide on one kind of card. */
interface Decision {
    name:      string
    post:      (desk: Desk) => Card
    /** Everything up to the last click, which decides. */
    start:     (card: Card) => Promise<Act>
    /** What the store then holds. */
    stored:    (desk: Desk, card: Card) => { approved: unknown[], rejected: unknown[] }
    /** What happens after the acknowledgement. */
    events:    string[]
    shown:     APIEmbed
    notices:   (card: Card) => NotifyParams[]
    /** The log of the decision, given whether the card could be edited. */
    info:      (discordUpdated: boolean) => unknown[]
    /** The warning about a card that could not be edited, without its error. */
    unedited:  (card: Card) => object
    /** Make the write that records the decision fail with "disk full". */
    failWrite: (desk: Desk) => void
    /** The answer when it fails, and the log entry of the failure, without its error. */
    unwritten: Answer & { error: (desk: Desk, card: Card) => object }
    /** The passing of the time, or of the draft, on which the request depends. */
    lapse:     (desk: Desk) => void
    lapsed:    Answer
}

const BLURPLE = 0x58_65_F2;
const RED = 0xFF_00_00;
const pending = (title: string): APIEmbed => ({ title, color: BLURPLE });
const rejected: APIEmbed = { title: 'Rejected', description: 'Off topic', color: RED };

const diskFull = expect.objectContaining({ message: 'disk full' });

function approvedAction(id: unknown, type: string, params: object): object {
    return { id, state: 'approved', type, params, approvalCard: { channelId: CARD_CHANNEL, messageId: CARD_ID }, createdAt: NOW, updatedAt: NOW };
}

const uneditedApproval = (): object => ({ channelId: CARD_CHANNEL, messageId: CARD_ID, msg: 'Failed to show the pending approval card — the send outcome will replace it' });

const bskyLapse = {
    lapse:  () => jest.setSystemTime(Date.parse(NOW) + WEEK),
    lapsed: { events: ['followUp (open, held)'], reply: NOT_OPEN },
};

function bskyApproval(request: BskyApprovalRequest, label: 'Approve' | 'Approve + Allowlist'): Decision {
    const isReply = request.type === 'reply';
    const people = isReply ? [request.targetHandle] : request.recipientHandles;
    return {
        name:   `a Bluesky ${request.type}: ${label}`,
        post:   desk => desk.postBsky(request),
        start:  async card => card.button(label),
        stored: (_desk, { id }) => ({
            approved: [isReply
                ? approvedAction(id, 'bsky_reply', { text: 'Hi *there*', parentUri: parent.uri, parentCid: parent.cid, rootUri: root.uri, rootCid: root.cid })
                : approvedAction(id, 'bsky_dm', { text: 'Hey', convoId: 'convo-1' })],
            rejected: [],
        }),
        events:    ['editReply (approved, held)', ...(label === 'Approve' ? [] : people.map(person => `allowlist bsky ${person} (approved, free)`))],
        shown:     pending(isReply ? 'Approved ✓ — posting…' : 'DM approved ✓ — sending…'),
        notices:   () => [],
        info:      () => [],
        unedited:  uneditedApproval,
        failWrite: desk => desk.failWrites('approved_actions'),
        unwritten: {
            events: ['followUp (open, free)'],
            reply:  CLICK_FAILED,
            error:  () => ({ prefix: `bsky-request-${isReply ? 'send' : 'dm'}-${label === 'Approve' ? 'approve' : 'approveallowlist'}`, msg: 'Outbound approval button handler failed' }),
        },
        ...bskyLapse,
    };
}

function bskyRejection(request: BskyApprovalRequest): Decision {
    const target = request.type === 'reply' ? 'someone.bsky.social' : 'alice.bsky.social, bob.bsky.social';
    return {
        name:      `a Bluesky ${request.type}: Reject`,
        post:      desk => desk.postBsky(request),
        start:     async card => card.openForm(),
        stored:    (_desk, { id }) => ({ approved: [], rejected: [{ ...request, uuid: id, reason: 'Off topic', rejectedAt: NOW }] }),
        events:    ['notify (rejected, free)', 'editReply (rejected, free)'],
        shown:     rejected,
        notices:   ({ id }) => [{ source: 'bsky-approval', wake: true, key: `${id}:rejected`, text: `Bluesky ${request.type} rejected: Off topic` }],
        info:      discordUpdated => [{ type: request.type, reason: 'Off topic', target, text: request.text, discordUpdated, msg: 'Discord admin rejected Bluesky post request' }],
        unedited:  ({ id }) => ({ uuid: id, msg: 'Failed to update Discord embed after Bluesky rejection' }),
        failWrite: desk => desk.failWrites('bsky_rejections'),
        unwritten: {
            events: ['followUp (open, free)'],
            reply:  CLICK_FAILED,
            error:  (_desk, { id }) => ({ uuid: id, msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry' }),
        },
        ...bskyLapse,
        lapsed: { events: ['followUp (open, free)'], reply: NOT_OPEN },
    };
}

/** The id of the approval that the draft itself is marked with. */
function markedApproval(desk: Desk): unknown {
    return (desk.drafts.get(42)?.metaData?.approval as { actionId: string } | undefined)?.actionId;
}

const emailLapse = {
    lapse:  (desk: Desk) => desk.drafts.clear(),
    lapsed: {
        events: ['editReply (open, held)'],
        shown:  { title: 'Draft no longer exists — nothing was approved or rejected', color: 0x99_AA_B5 },
        info:   [{ uid: 42, reason: 'gone', detail: 'The draft is no longer in Drafts', msg: 'Email approval decision refused' }],
    },
};

const UNRECORDED = 'Couldn\'t record the approval (disk full) — nothing will be sent until it is; try again.';

function emailApproval(name: string, start: Decision['start'], allowlisted: string[]): Decision {
    return {
        name:      `an email: ${name}`,
        post:      desk => desk.postEmail(),
        start,
        stored:    desk => ({ approved: [approvedAction(markedApproval(desk), 'email_send', { uid: 42, messageId: '<draft@example.com>', draftDate: '2026-09-23T11:59:00.000Z' })], rejected: [] }),
        events:    ['editReply (approved, held)', ...allowlisted.map(person => `allowlist email ${person} (approved, free)`), 'notify (approved, free)'],
        shown:     pending('Approved ✓ — sending…'),
        notices:   () => [{ source: 'email-approval', wake: false, key: '42:approved', text: 'Outbound email (uid 42) approved by admin; sending now. You will be notified when it has been sent or has failed.' }],
        info:      () => [],
        unedited:  uneditedApproval,
        failWrite: desk => desk.failWrites('approved_actions'),
        unwritten: {
            events: ['followUp (open, held)'],
            reply:  UNRECORDED,
            info:   [{ uid: 42, reason: 'unrecorded', detail: UNRECORDED, msg: 'Email approval decision refused' }],
            error:  desk => ({ uid: 42, actionId: markedApproval(desk), msg: 'Could not record the approved send — the draft keeps its approval marker for a retry' }),
        },
        ...emailLapse,
    };
}

const EMAIL_REJECTION: Decision = {
    name:      'an email: Reject',
    post:      desk => desk.postEmail(),
    start:     async card => card.openForm(),
    stored:    () => ({ approved: [], rejected: [{ id: 42, metaData: { keep: 'me', rejectedAt: NOW, reason: 'Off topic' }, flags: ['SendRejectedByAdmin'] }] }),
    events:    ['editReply (rejected, held)', 'notify (rejected, held)'],
    shown:     rejected,
    notices:   () => [{ source: 'email-approval', wake: true, key: '42:rejected', text: 'Outbound email (uid 42) rejected by admin. Reason: Off topic' }],
    info:      discordUpdated => [{ uid: 42, reason: 'Off topic', discordUpdated, msg: 'Discord admin rejected outbound email' }],
    unedited:  () => ({ uid: 42, msg: 'Failed to update Discord embed after email rejection' }),
    failWrite: (desk) => {
        desk.faults.markDraft = new Error('disk full');
    },
    unwritten: {
        events: ['followUp (open, free)'],
        reply:  CLICK_FAILED,
        error:  () => ({ uid: 42, msg: 'Failed to persist email rejection to WildDuck — Discord message left active for retry' }),
    },
    ...emailLapse,
};

const REPLY_DECISIONS = [bskyApproval(REPLY, 'Approve'), bskyApproval(REPLY, 'Approve + Allowlist'), bskyRejection(REPLY)];
const DM_DECISIONS = [bskyApproval(DM, 'Approve'), bskyApproval(DM, 'Approve + Allowlist'), bskyRejection(DM)];
const EMAIL_DECISIONS = [
    emailApproval('Approve', async card => card.button('Approve'), []),
    emailApproval('Approve + Allowlist..., nobody chosen', async (card) => {
        await card.button('Approve + Allowlist...')();
        return card.choice([]);
    }, []),
    emailApproval('Approve + Allowlist..., one chosen', async (card) => {
        await card.button('Approve + Allowlist...')();
        return card.choice(['cc@example.com']);
    }, ['cc@example.com']),
    emailApproval('Approve + Allowlist..., both chosen', async (card) => {
        await card.button('Approve + Allowlist...')();
        return card.choice(['cc@example.com', 'to@example.com']);
    }, ['cc@example.com', 'to@example.com']),
    EMAIL_REJECTION,
];
const DECISIONS = [...REPLY_DECISIONS, ...DM_DECISIONS, ...EMAIL_DECISIONS];

let db: Database;
let desk: Desk;

beforeAll(() => {
    db = createTestDatabase();
});

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(NOW));
    desk = openDesk(db);
});

afterEach(() => {
    jest.useRealTimers();
});

afterAll(() => {
    db.close();
});

const privately = (...texts: string[]): unknown[] => texts.map(content => ({ content, flags: MessageFlags.Ephemeral }));

/** The card as the last step finds it, and that step. */
async function ready({ post, start }: Decision): Promise<{ card: Card, act: Act, before: Card['shown'] }> {
    const card = post(desk);
    const act = await start(card);
    desk.forget();
    return { card, act, before: structuredClone(card.shown) };
}

describe.each(DECISIONS)('$name', (decision) => {
    test('is recorded after the acknowledgement; then the card says so, without buttons, and the rest follows in order', async () => {
        const { card, act } = await ready(decision);

        await act();

        expect(await desk.recorded()).toStrictEqual(decision.stored(desk, card));
        expect(desk.events).toEqual(['deferUpdate (open, free)', ...decision.events]);
        expect(card.shown).toEqual({ content: DELIVERY_CODE, embeds: [decision.shown], components: [] });
        expect(desk.notices).toEqual(decision.notices(card));
        expect(desk.replies).toEqual([]);
        expect(logged()).toEqual({ info: decision.info(true), warn: [], error: [] });
    });

    test('stands when the card cannot be edited, which is only logged', async () => {
        const { card, act, before } = await ready(decision);
        desk.faults.editReply = new Error('Discord timeout');

        await act();

        expect(await desk.recorded()).toStrictEqual(decision.stored(desk, card));
        expect(desk.events).toEqual(['deferUpdate (open, free)', ...decision.events]);
        expect(card.shown).toEqual(before);
        expect(desk.notices).toEqual(decision.notices(card));
        expect(desk.replies).toEqual([]);
        expect(logged()).toEqual({ info: decision.info(false), warn: [{ err: desk.faults.editReply, ...decision.unedited(card) }], error: [] });
    });

    test('that cannot be written leaves the card as it is and tells only the admin, whose next try works', async () => {
        const { card, act, before } = await ready(decision);
        decision.failWrite(desk);

        await act();

        const { events, reply, info = [], error } = decision.unwritten;
        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
        expect(desk.events).toEqual(['deferUpdate (open, free)', ...events]);
        expect(card.shown).toEqual(before);
        expect(desk.notices).toEqual([]);
        expect(desk.replies).toEqual(privately(reply!));
        expect(logged()).toEqual({ info, warn: [], error: [{ err: diskFull, ...error(desk, card) }] });

        desk.repair();
        await act();

        expect(await desk.recorded()).toStrictEqual(decision.stored(desk, card));
        expect(card.shown.embeds).toEqual([decision.shown]);
    });

    test('that cannot be written is only logged when the admin cannot be told either', async () => {
        const { act } = await ready(decision);
        decision.failWrite(desk);
        desk.faults.followUp = new Error('Unknown interaction');

        await act();

        expect(desk.events).toEqual(['deferUpdate (open, free)', ...decision.unwritten.events]);
        expect(logged()).toMatchObject({ warn: [{ err: desk.faults.followUp, msg: 'Failed to send a private reply to an approval click' }], error: { length: 1 } });
    });

    test('is not made on a request that has lapsed', async () => {
        const { card, act, before } = await ready(decision);
        decision.lapse(desk);

        await act();

        const { events, reply, shown, info = [] } = decision.lapsed;
        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
        expect(desk.events).toEqual(['deferUpdate (open, free)', ...events]);
        expect(card.shown).toEqual(shown === undefined ? before : { content: DELIVERY_CODE, embeds: [shown], components: [] });
        expect(desk.notices).toEqual([]);
        expect(desk.replies).toEqual(reply === undefined ? [] : privately(reply));
        expect(logged()).toEqual({ info, warn: [], error: [] });
    });

    test('is not made when Discord does not take the acknowledgement', async () => {
        const { card, act, before } = await ready(decision);
        desk.faults.deferUpdate = new Error('Unknown interaction');

        await expect(act()).rejects.toBe(desk.faults.deferUpdate);

        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
        expect(desk.events).toEqual(['deferUpdate (open, free)']);
        expect(card.shown).toEqual(before);
    });
});

const [REPLY_APPROVAL, , REPLY_REJECTION] = REPLY_DECISIONS;
const [DM_APPROVAL, , DM_REJECTION] = DM_DECISIONS;
const [EMAIL_APPROVAL] = EMAIL_DECISIONS;

/** Every second decision, with what the admin then reads on the same card and on another copy of it. */
const PAIRS = [
    ...[REPLY_APPROVAL, REPLY_REJECTION].flatMap(first => REPLY_DECISIONS.map(second => ({ first, second, onCard: NOT_OPEN, onCopy: NOT_OPEN }))),
    ...[DM_APPROVAL, DM_REJECTION].flatMap(first => DM_DECISIONS.map(second => ({ first, second, onCard: NOT_OPEN, onCopy: NOT_OPEN }))),
    ...[EMAIL_APPROVAL, EMAIL_REJECTION].flatMap(first => EMAIL_DECISIONS.map(second => ({ first, second, onCard: STALE_CARD, onCopy: ALREADY_DECIDED }))),
];

/** Decide on `card`, and on `other` while that is still being handled. Resolves how `other` looked before. */
async function decideTwice(first: Decision, second: Decision, card: Card, other: Card): Promise<Card['shown']> {
    const firstAct = await first.start(card);
    const secondAct = await second.start(other);
    const before = structuredClone(other.shown);
    desk.forget();
    const deciding = firstAct();
    await settle(12); // The first click keeps this lead, since every answer takes equally long.
    await Promise.all([deciding, secondAct()]);
    return before;
}

describe('a second decision while the first is being handled changes nothing and is explained to the admin', () => {
    test.each(PAIRS)('$first.name, then on the same card $second.name', async ({ first, second, onCard }) => {
        const card = first.post(desk);

        await decideTwice(first, second, card, card);

        expect(await desk.recorded()).toStrictEqual(first.stored(desk, card));
        expect(card.shown.embeds).toEqual([first.shown]);
        expect(desk.events.filter(event => /^(?:allowlist|editReply)/.test(event))).toHaveLength(1);
        expect(desk.notices).toEqual(first.notices(card));
        expect(desk.replies).toEqual(privately(onCard));
    });

    // An email can be rejected twice: that completes a rejection that was only half written.
    test.each(PAIRS.filter(({ first, second }) => first !== EMAIL_REJECTION || second !== EMAIL_REJECTION))('$first.name, then on another copy $second.name', async ({ first, second, onCopy }) => {
        const card = first.post(desk);
        const copy = card.copy();

        const before = await decideTwice(first, second, card, copy);

        expect(await desk.recorded()).toStrictEqual(first.stored(desk, card));
        expect(card.shown.embeds).toEqual([first.shown]);
        expect(copy.shown).toEqual(before);
        expect(desk.events.filter(event => /^(?:allowlist|editReply)/.test(event))).toHaveLength(1);
        expect(desk.notices).toEqual(first.notices(card));
        expect(desk.replies).toEqual(privately(onCopy));
    });
});

describe.each([
    { name: 'a Bluesky reply', post: () => desk.postBsky(REPLY), title: 'Reject Bluesky Reply', prefix: 'bsky-request-send-reject', form: 'bsky-request-send-reject-reason', others: ['email-send-approve', 'bsky-other'] },
    { name: 'a Bluesky message', post: () => desk.postBsky(DM), title: 'Reject Bluesky DM', prefix: 'bsky-request-dm-reject', form: 'bsky-request-dm-reject-reason', others: ['email-send-approve', 'bsky-other'] },
    { name: 'an email', post: () => desk.postEmail(), title: 'Reject Outbound Email', prefix: 'email-send-reject', form: 'email-send-reject-reason', others: ['bsky-request-send-approve', 'email-other'] },
])('the card of $name', ({ post, title, prefix, form, others }) => {
    test('its Reject button opens a form for an optional reason and decides nothing yet', async () => {
        const card = post();

        await card.button('Reject')();

        expect(desk.events).toEqual(['showModal (open, free)']);
        expect(desk.forms).toEqual([{
            title,
            custom_id:  `${form}:${card.id}`,
            components: [expect.objectContaining({ label: 'Reason for rejection', component: expect.objectContaining({ custom_id: 'reject-reason', required: false }) })],
        }]);
    });

    test('a form that does not open is logged; Discord itself tells the admin', async () => {
        const card = post();
        desk.faults.showModal = new Error('Unknown interaction');

        await card.button('Reject')();

        expect(desk.events).toEqual(['showModal (open, free)']);
        expect(logged()).toEqual({ info: [], warn: [], error: [{ err: desk.faults.showModal, prefix, msg: 'Outbound approval button handler failed' }] });
    });

    test('a rejection without a reason says so', async () => {
        const card = post();

        await (await card.openForm(''))();

        expect(card.shown.embeds).toEqual([{ title: 'Rejected', description: 'No reason given', color: RED }]);
        expect(JSON.stringify(await desk.recorded())).toContain('"reason":"No reason given"');
        expect(desk.notices[0]?.text).toEndWith('No reason given');
    });

    test('ignores buttons and forms that are not its own or name no request', async () => {
        const card = post();

        for(const customId of [...others.map(other => `${other}:${card.id}`), `${form}:${card.id}`, prefix, `${prefix}:`]) {
            // eslint-disable-next-line no-await-in-loop -- one click after the other
            await card.press(customId);
        }
        for(const customId of [...others.map(other => `${other}:${card.id}`), `${prefix}:${card.id}`, form, `${form}:`]) {
            // eslint-disable-next-line no-await-in-loop -- one form after the other
            await card.submit(customId);
        }

        expect(desk.events).toEqual([]);
        expect(desk.reads).toEqual([]);
    });
});

test.each([REPLY_APPROVAL, DM_APPROVAL, EMAIL_APPROVAL])('$name on another copy of the card changes that copy, which also gets the outcome', async ({ post, start, shown }) => {
    const card = post(desk);
    const copy = card.copy();
    const before = structuredClone(card.shown);

    await (await start(copy))();

    expect(await desk.recorded()).toEqual({ approved: [expect.objectContaining({ approvalCard: { channelId: CARD_CHANNEL, messageId: COPY_ID } })], rejected: [] });
    expect(copy.shown.embeds).toEqual([shown]);
    expect(card.shown).toEqual(before);
});

test('an approved email is recorded under a new random id, with which its draft is marked', async () => {
    const { act } = await ready(EMAIL_APPROVAL);

    await act();

    expect(markedApproval(desk)).toMatch(UUID);
});

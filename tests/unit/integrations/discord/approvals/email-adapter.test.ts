/**
 * What only the card of an email draft does: its menu of recipients, and the fresh look at the card
 * and the draft before each decision. `approval-cards.test.ts` has the cases of every card.
 */
import type { Database } from 'bun:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ComponentType, MessageFlags } from 'discord.js';
import { CARD_ID, DELIVERY_CODE, logged, openDesk, settle, type Act, type Card, type Desk } from '../../../../helpers/approval-desk';
import { inspectCardEditGate } from '../../../../helpers/card-edit-gate';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';

const CLICK_FAILED = 'An error occurred processing your request. Please try again.';
const STALE_CARD = 'This button belongs to an earlier version of this draft, or the card was already decided — nothing was approved or rejected. Use the current card.';
const CARD_UNREADABLE = 'Couldn\'t read this approval card from Discord — nothing was approved or rejected; try again.';
const ALREADY_DECIDED = 'This draft was already approved or rejected.';
const GONE = { title: 'Draft no longer exists — nothing was approved or rejected', color: 0x99_AA_B5 };

let db: Database;
let desk: Desk;

beforeAll(() => {
    db = createTestDatabase();
});

beforeEach(() => {
    desk = openDesk(db);
});

afterAll(() => {
    db.close();
});

const privately = (content: string): unknown[] => [{ content, flags: MessageFlags.Ephemeral }];

const openMenu = (card: Card): Act => card.button('Approve + Allowlist...');

/** Everything that an admin can do with a card, up to the last click. */
const ROUTES: [name: string, start: (card: Card) => Promise<Act>][] = [
    ['Approve', async card => card.button('Approve')],
    ['Approve + Allowlist...', async card => openMenu(card)],
    ['the choice of recipients', async (card) => {
        await openMenu(card)();
        return card.choice(['to@example.com']);
    }],
    ['Reject', async card => card.openForm()],
];

describe.each(ROUTES)('%s', (_name, start) => {
    /** The posted card before the last click, and that click. */
    async function ready(): Promise<{ card: Card, act: Act, before: Card['shown'] }> {
        const card = desk.postEmail();
        const act = await start(card);
        desk.forget();
        return { card, act, before: structuredClone(card.shown) };
    }

    async function expectRefused(card: Card, before: Card['shown'], reply: string, cardAtFirst = 'free'): Promise<void> {
        expect(desk.events).toEqual([`deferUpdate (open, ${cardAtFirst})`, 'followUp (open, held)']);
        expect(desk.replies).toEqual(privately(reply));
        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
        expect(desk.drafts.get(42)?.metaData).toEqual({ keep: 'me' });
        expect(desk.notices).toEqual([]);
        expect(card.shown).toEqual(before);
        expect(inspectCardEditGate(desk.gate).pendingEdit(CARD_ID)).toBeUndefined();
    }

    test('takes the card before it reads it, and only then the draft', async () => {
        const { act } = await ready();

        await act();

        expect(desk.reads).toEqual(['card (held)', 'draft 42']);
        expect(desk.gate.taken).toEqual([CARD_ID, 'email-draft:42']);
    });

    test('that waits while the card is painted for another draft is refused', async () => {
        const { card, act } = await ready();
        const release = inspectCardEditGate(desk.gate).hold(CARD_ID);

        const acting = act();
        await settle(30);
        expect(desk.reads).toEqual([]);
        card.shown.components = structuredClone(desk.postEmail({ id: 55 }).shown.components);
        const painted = structuredClone(card.shown);
        release();
        await acting;

        await expectRefused(card, painted, STALE_CARD, 'held');
        expect(desk.reads).toEqual(['card (held)']);
        expect(logged()).toEqual({ info: [{ uid: 42, check: 'stale', msg: 'Email approval click refused: the card does not act on this draft now' }], warn: [], error: [] });
    });

    test('is refused when the card has lost its buttons', async () => {
        const { card, act, before } = await ready();
        card.shown.components = [];

        await act();

        await expectRefused(card, { ...before, components: [] }, STALE_CARD);
        expect(desk.reads).toEqual(['card (held)']);
    });

    test('is refused when the card cannot be read', async () => {
        const { card, act, before } = await ready();
        desk.faults.fetch = new Error('Unknown Message');

        await act();

        await expectRefused(card, before, CARD_UNREADABLE);
        expect(desk.reads).toEqual(['card (held)']);
        expect(logged()).toEqual({
            info:  [{ uid: 42, check: 'unreadable', msg: 'Email approval click refused: the card does not act on this draft now' }],
            warn:  [{ err: desk.faults.fetch, uid: 42, msg: 'Could not read the approval card before acting on a click' }],
            error: [],
        });
    });

    test('is refused when the draft cannot be read', async () => {
        const { card, act, before } = await ready();
        desk.faults.readDraft = new Error('mailbox down');

        await act();

        const detail = 'Couldn\'t read the draft from WildDuck (mailbox down)';
        await expectRefused(card, before, `${detail} — nothing was changed; try again.`);
        expect(logged().info).toEqual([{ uid: 42, reason: 'unreadable', detail, msg: 'Email approval decision refused' }]);
    });

    test('on a draft that is gone only logs that its card could not be marked so', async () => {
        const { act } = await ready();
        desk.drafts.clear();
        desk.faults.editReply = new Error('Discord timeout');

        await act();

        expect(desk.events).toEqual(['deferUpdate (open, free)', 'editReply (open, held)']);
        expect(desk.replies).toEqual([]);
        expect(logged()).toEqual({
            info:  [expect.objectContaining({ uid: 42, reason: 'gone' })],
            warn:  [{ err: desk.faults.editReply, uid: 42, msg: 'Failed to mark the approval card of a vanished draft' }],
            error: [],
        });
    });
});

describe('Approve + Allowlist...', () => {
    test('offers each recipient once, those of To first, and leaves the rest of the card', async () => {
        const card = desk.postEmail({
            to: [{ address: 'to1@example.com' }, { address: 'both@example.com' }, { address: '', name: 'Nobody' }],
            cc: [{ address: 'both@example.com' }, { address: '', name: 'Nobody' }, { address: 'cc@example.com' }],
        });
        const { embeds } = structuredClone(card.shown);

        await openMenu(card)();

        expect(desk.events).toEqual(['deferUpdate (open, free)', 'editReply (open, held)']);
        expect(card.shown).toEqual({
            content:    `Select recipients to add to allowlist, then click Submit:${DELIVERY_CODE}`,
            embeds,
            components: [{
                type:       ComponentType.ActionRow,
                components: [{
                    type:        ComponentType.StringSelect,
                    custom_id:   'email-allowlist-select:42',
                    placeholder: 'Select recipients to add to allowlist',
                    min_values:  0,
                    max_values:  3,
                    options:     ['to1@example.com', 'both@example.com', 'cc@example.com'].map(address => ({ label: address, value: address })),
                }],
            }],
        });
        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
        expect(desk.replies).toEqual([]);
        expect(desk.notices).toEqual([]);
    });

    test('approves at once, after a second look at the card, when there is nobody to allowlist', async () => {
        const card = desk.postEmail({ to: [], cc: [] });

        await openMenu(card)();

        expect(desk.events).toEqual(['deferUpdate (open, free)', 'editReply (approved, held)', 'notify (approved, free)']);
        expect(desk.reads).toEqual(['card (held)', 'draft 42', 'card (held)', 'draft 42']);
        expect(card.shown).toEqual({ content: DELIVERY_CODE, embeds: [{ title: 'Approved ✓ — sending…', color: 0x58_65_F2 }], components: [] });
    });

    const recipients = (count: number): { address: string }[] => Array.from({ length: count }, (_, index) => ({ address: `r${index}@example.com` }));

    test('offers as many recipients as a menu of Discord can hold', async () => {
        const card = desk.postEmail({ to: recipients(20), cc: recipients(25) });

        await openMenu(card)();

        expect(card.shown.components).toMatchObject([{ components: [{ max_values: 25, options: { length: 25 } }] }]);
        expect(desk.replies).toEqual([]);
    });

    test('refuses privately, leaving the card, when there are more', async () => {
        const card = desk.postEmail({ to: recipients(26), cc: [] });
        const before = structuredClone(card.shown);

        await openMenu(card)();

        expect(desk.events).toEqual(['deferUpdate (open, free)', 'followUp (open, held)']);
        expect(desk.replies).toEqual(privately('This draft has 26 recipients, more than the 25 a Discord menu can offer, so they can\'t be allowlisted from this card — nothing was approved. Use Approve, or allowlist them another way first.'));
        expect(card.shown).toEqual(before);
        expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
    });

    test('marks the card of a draft that is gone', async () => {
        const card = desk.postEmail();
        desk.drafts.clear();

        await openMenu(card)();

        expect(card.shown).toEqual({ content: DELIVERY_CODE, embeds: [GONE], components: [] });
        expect(desk.replies).toEqual([]);
    });

    test('offers nobody when the draft was decided on another copy of the card', async () => {
        const card = desk.postEmail();
        const copy = card.copy();
        await card.button('Approve')();
        const before = structuredClone(copy.shown);

        await openMenu(copy)();

        expect(desk.replies).toEqual(privately(ALREADY_DECIDED));
        expect(copy.shown).toEqual(before);
        expect(logged().info).toEqual([{ uid: 42, reason: 'decided', detail: 'The draft was already approved or rejected', msg: 'Email approval decision refused' }]);
    });

    test('tells the admin and frees the card when the menu cannot be shown', async () => {
        const card = desk.postEmail();
        desk.faults.editReply = new Error('Discord timeout');

        await openMenu(card)();

        expect(desk.events).toEqual(['deferUpdate (open, free)', 'editReply (open, held)', 'followUp (open, free)']);
        expect(desk.replies).toEqual(privately(CLICK_FAILED));
        expect(logged().error).toEqual([{ err: desk.faults.editReply, prefix: 'email-send-approveallowlist', msg: 'Outbound approval button handler failed' }]);
    });
});

describe('both ways to approve', () => {
    test.each([
        ['direct', ROUTES[0][1], { prefix: 'email-send-approve', msg: 'Outbound approval button handler failed' }],
        ['allowlist', ROUTES[2][1], { uid: 42, msg: 'Failed to process allowlist select menu' }],
    ])('%s: a failure of the activity log is logged with the way, and one that is not foreseen is told privately', async (way, start, entry) => {
        desk.faults.logLater = new Error('log is full');
        await (await start(desk.postEmail()))();
        expect(logged().warn).toEqual([{ err: desk.faults.logLater, msg: `Activity log failed for email send (${way} path)` }]);
        expect(desk.replies).toEqual([]);

        desk.faults.log = new Error('log is broken');
        const card = desk.postEmail({ id: 43 });
        const act = await start(card);
        const before = structuredClone(card.shown);
        desk.forget();
        await act();

        expect(desk.events).toEqual(['deferUpdate (approved, free)', 'followUp (approved, free)']);
        expect(desk.replies).toEqual(privately(CLICK_FAILED));
        expect(card.shown).toEqual(before);
        expect(logged().error).toEqual([{ err: desk.faults.log, ...entry, ...('uid' in entry ? { uid: 43 } : {}) }]);
    });
});

test.each([
    ['Approve', ROUTES[0][1], 'approval'],
    ['the choice of recipients', ROUTES[2][1], 'approval'],
    ['Reject', ROUTES[3][1], 'rejection'],
])('%s stands when Izzy cannot be told of it, which is only logged', async (_name, start, decision) => {
    const card = desk.postEmail();
    desk.faults.notify = new Error('no session');

    await (await start(card))();

    expect(card.shown.components).toEqual([]);
    expect(desk.replies).toEqual([]);
    expect(logged()).toMatchObject({ warn: [{ err: desk.faults.notify, uid: 42, msg: `Notify failed for email ${decision}` }], error: [] });
});

test('a rejection whose form comes without its card is refused', async () => {
    const card = desk.postEmail();

    await card.submit('email-send-reject-reason:42', { 'reject-reason': 'No' }, null);

    expect(desk.events).toEqual(['deferUpdate (open, free)', 'followUp (open, free)']);
    expect(desk.replies).toEqual(privately(CARD_UNREADABLE));
    expect(await desk.recorded()).toEqual({ approved: [], rejected: [] });
    expect(logged().info).toEqual([{ uid: 42, check: 'unreadable', msg: 'Email approval click refused: the card does not act on this draft now' }]);
});

describe('the draft uid in a custom id', () => {
    test.each([
        ['0', 0],
        ['0042', 42],
        ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ])('%s is read as decimal digits', async (raw, uid) => {
        const card = desk.postEmail({ id: uid });

        await card.press(`email-send-approve:${raw}`);

        const { approved } = await desk.recorded();
        expect(approved).toEqual([expect.objectContaining({ params: expect.objectContaining({ uid }) })]);
    });

    test.each([
        '42abc', 'x42', '42.5', '-5', '+5', ' 42', '42 ', '4 2', '0x2a', '1e3', 'notanumber', '٤٢', '9007199254740992', '99999999999999999999',
    ])('%p is no uid: a click, a form and a menu with it are ignored', async (raw) => {
        const card = desk.postEmail();

        await card.press(`email-send-approve:${raw}`);
        await card.submit(`email-send-reject-reason:${raw}`);
        await card.choose(`email-allowlist-select:${raw}`, []);

        expect(desk.events).toEqual([]);
        expect(desk.reads).toEqual([]);
    });

    test.each(['email-other-select:42', 'email-send-approve:42', 'email-allowlist-select', 'email-allowlist-select:'])('the menu %s is ignored', async (customId) => {
        await desk.postEmail().choose(customId, ['to@example.com']);

        expect(desk.events).toEqual([]);
        expect(desk.reads).toEqual([]);
    });
});

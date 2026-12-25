/** What only the cards of Bluesky requests do; `approval-cards.test.ts` has the cases of every card. */
import type { Database } from 'bun:sqlite';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { logged, openDesk, type Desk } from '../../../../helpers/approval-desk';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { createAtUri, createCid, type BskyApprovalRequest } from '@/integrations/bsky';

const ID = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const NOT_OPEN = 'This request is no longer open: it was already approved or rejected, or it is more than 7 days old. Nothing was changed. If nobody decided it, Izzy has to propose it again.';

const parent = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/p'), cid: createCid('bafyp') };
/** An answer to a post that starts its thread, so it has no root post. */
const REPLY: BskyApprovalRequest = { type: 'reply', text: 'Hi!', targetHandle: 'someone.bsky.social', reply: { parent } };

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

test('a reply without a root post is approved with its parent alone', async () => {
    const card = desk.postBsky(REPLY);

    await card.button('Approve')();

    expect(await desk.recorded()).toEqual({
        approved: [expect.objectContaining({ type: 'bsky_reply', params: { text: 'Hi!', parentUri: parent.uri, parentCid: parent.cid } })],
        rejected: [],
    });
});

test('a reply without a root post is rejected with its parent alone', async () => {
    const card = desk.postBsky(REPLY);

    await (await card.openForm())();

    expect(await desk.recorded()).toEqual({
        approved: [],
        rejected: [expect.objectContaining({ type: 'reply', uuid: card.id, reply: { parent, root: undefined } })],
    });
});

test('the log of a rejection has the first 100 characters of the text', async () => {
    const card = desk.postBsky({ ...REPLY, text: `${'x'.repeat(100)}y` });

    await (await card.openForm())();

    expect(logged().info).toEqual([expect.objectContaining({ text: 'x'.repeat(100) })]);
});

test.each([
    'bsky-send-approve', 'bsky-send-approveallowlist', 'bsky-send-reject-reason',
    'bsky-dm-approve', 'bsky-dm-approveallowlist', 'bsky-dm-reject-reason',
])('%s, from a card that an older build posted, is refused privately and leaves the card', async (prefix) => {
    const card = desk.postBsky(REPLY);
    const before = structuredClone(card.shown);

    await (prefix.endsWith('-reason') ? card.submit(`${prefix}:${ID}`, { 'reject-reason': 'No' }) : card.press(`${prefix}:${ID}`));

    expect(desk.events).toEqual(['deferUpdate (open, free)', expect.stringMatching(/^followUp \(open, /)]);
    expect(desk.replies).toEqual([{ content: NOT_OPEN, flags: MessageFlags.Ephemeral }]);
    expect(card.shown).toEqual(before);
    expect(logged()).toEqual({ info: [], warn: [], error: [] });
});

test.each([
    ['bsky-send-reject', 'Reject Bluesky Reply'],
    ['bsky-dm-reject', 'Reject Bluesky DM'],
])('%s, from a card that an older build posted, still asks for a reason, which is then refused', async (prefix, title) => {
    await desk.postBsky(REPLY).press(`${prefix}:${ID}`);

    expect(desk.events).toEqual(['showModal (open, free)']);
    expect(desk.forms).toEqual([expect.objectContaining({ title, custom_id: `${prefix}-reason:${ID}` })]);
});

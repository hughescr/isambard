import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { BskyApprovalRequestBackend, type BskyApprovalRequest } from '@/integrations/bsky/approval-request-backend';
import { createAtUri, createCid } from '@/integrations/bsky/types';

const NOW = '2026-12-24T12:00:00.999Z';
/** Seven days after NOW, in whole epoch seconds. */
const EXPIRY = (Date.parse('2026-12-31T12:00:00.000Z')) / 1000;
const UNKNOWN_ID = 'aaaaaaaa-1111-4222-8333-444444444444';

const parent = { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/parent'), cid: createCid('bafyparent') };
const root = { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/root'), cid: createCid('bafyroot') };
const REPLY: BskyApprovalRequest = { type: 'reply', text: '**Hi** [x](https://x.example)\n> q \\ 👋', targetHandle: 'a.bsky.social', reply: { parent, root } };
const DM: BskyApprovalRequest = { type: 'dm', text: 'Hey', recipientHandles: ['a.bsky.social', 'b.bsky.social'], convoId: 'convo-1' };

describe('BskyApprovalRequestBackend', () => {
    let db: Database;
    let backend: BskyApprovalRequestBackend;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        db = createTestDatabase();
        backend = new BskyApprovalRequestBackend(db);
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
    });

    function rows(): unknown[] {
        return db.query('SELECT * FROM bsky_approval_requests ORDER BY id').all();
    }

    test('stores a request for 7 days under a new UUID', () => {
        const id = backend.create(REPLY);

        expect(id).toMatch(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/);
        expect(rows()).toEqual([{ id, request: JSON.stringify(REPLY), expires_at: EXPIRY }]);
        expect(backend.create(REPLY)).not.toBe(id);
    });

    test.each([
        ['a reply with a thread root', REPLY],
        ['a reply without one', { ...REPLY, reply: { parent } }],
        ['a message', DM],
    ])('takes %s exactly as it was stored, once, and leaves the other requests', (_name, request) => {
        const id = backend.create(request);
        const other = backend.create(DM);

        expect(backend.take(id)).toEqual(request);
        expect(backend.take(id)).toBeUndefined();
        expect(rows()).toEqual([expect.objectContaining({ id: other })]);
    });

    test('takes nothing for an unknown id', () => {
        backend.create(DM);

        expect(backend.take(UNKNOWN_ID)).toBeUndefined();
        expect(rows()).toHaveLength(1);
    });

    test('a request can be taken until its last second, and not from its expiry on', () => {
        const [first, second] = [backend.create(DM), backend.create(DM)];

        jest.setSystemTime(EXPIRY * 1000 - 1);
        expect(backend.take(first)).toEqual(DM);
        jest.setSystemTime(EXPIRY * 1000);
        expect(backend.take(second)).toBeUndefined();
    });

    test.each([
        ['an empty reply target', { ...REPLY, targetHandle: '' }],
        ['a parent that is not an AT-URI', { ...REPLY, reply: { parent: { ...parent, uri: 'https://x' } } }],
        ['a parent without a CID', { ...REPLY, reply: { parent: { ...parent, cid: '' } } }],
        ['a root without a CID', { ...REPLY, reply: { parent, root: { ...root, cid: '' } } }],
        ['a message to nobody', { ...DM, recipientHandles: [] }],
        ['an empty recipient', { ...DM, recipientHandles: [''] }],
        ['a message without a conversation', { ...DM, convoId: '' }],
    ])('refuses to store %s', (_name, request) => {
        expect(() => backend.create(request as BskyApprovalRequest)).toThrow(ZodError);
        expect(rows()).toEqual([]);
    });

    test.each(['{"type":"dm"}', '{'])('a damaged row is not handed out: %s', (request) => {
        db.run('PRAGMA ignore_check_constraints = ON');
        db.run('INSERT INTO bsky_approval_requests (id, request, expires_at) VALUES (?, ?, ?)', [UNKNOWN_ID, request, EXPIRY]);

        expect(() => backend.take(UNKNOWN_ID)).toThrow(ZodError);
    });
});

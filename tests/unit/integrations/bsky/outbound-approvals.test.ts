import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { flushMicrotasks } from '../../../helpers/event-loop';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import type { NotifyParams } from '@/agent';
import { BskyApprovalRequestBackend, type BskyApprovalRequest } from '@/integrations/bsky/approval-request-backend';
import { BskyOutboundApprovals, bskyDmParamsSchema, bskyReplyParamsSchema, type BskyOutboundApprovalsDeps } from '@/integrations/bsky/outbound-approvals';
import { BskyRejectionBackend } from '@/integrations/bsky/rejection-backend';
import { createAtUri, createCid } from '@/integrations/bsky/types';
import { ApprovedOutboundActionBackend } from '@/services';

const NOW  = '2026-09-23T12:00:00.000Z';
const CARD = { channelId: '900', messageId: '901' };
const COPY = { channelId: '900', messageId: '902' };
const DAY  = 86_400_000;

const parent = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/p'), cid: createCid('bafyp') };
const root = { uri: createAtUri('at://did:plc:x/app.bsky.feed.post/r'), cid: createCid('bafyr') };
const REPLY: BskyApprovalRequest = { type: 'reply', text: 'Hi **there**', targetHandle: 'someone.bsky.social', reply: { parent, root } };
const DM: BskyApprovalRequest = { type: 'dm', text: 'Hey', recipientHandles: ['alice.bsky.social'], convoId: 'convo-1' };

describe('BskyOutboundApprovals', () => {
    let db: Database;
    let requests: BskyApprovalRequestBackend;
    let actions: ApprovedOutboundActionBackend;
    let rejections: BskyRejectionBackend;
    let activityLog: ReturnType<typeof mock<(entry: { type: string, summary: string }) => Promise<void>>>;
    let notify: ReturnType<typeof mock<(params: NotifyParams) => boolean>>;
    /** What the notification and the activity log found recorded when they were called. */
    let seen: string[];

    function makeOps(overrides: Partial<BskyOutboundApprovalsDeps> = {}): BskyOutboundApprovals {
        return new BskyOutboundApprovals({
            requests,
            rejectionBackend: rejections,
            actionWriter:     actions,
            activityLogger:   { log: activityLog },
            notify,
            ...overrides,
        });
    }

    function count(table: string): number {
        return (db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }

    /** How many rows of each kind there are. */
    function stored(): { requests: number, approved: number, rejected: number } {
        return { requests: count('bsky_approval_requests'), approved: count('approved_actions'), rejected: count('bsky_rejections') };
    }

    function expectNothingTold(): void {
        expect(activityLog).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    }

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));

        db = createTestDatabase();
        requests = new BskyApprovalRequestBackend(db);
        actions = new ApprovedOutboundActionBackend(db);
        rejections = new BskyRejectionBackend(db);
        seen = [];
        activityLog = mock(async (_entry: { type: string, summary: string }): Promise<void> => {
            seen.push(`activity after ${count('approved_actions') + count('bsky_rejections')} decision`);
        });
        notify = mock((_params: NotifyParams): boolean => {
            seen.push(`notify after ${count('bsky_rejections')} rejection`);
            return true;
        });
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
    });

    describe('approve', () => {
        test.each([
            [
                'reply', REPLY, 'bsky_reply',
                { text: 'Hi **there**', parentUri: parent.uri, parentCid: parent.cid, rootUri: root.uri, rootCid: root.cid },
                { type: 'bsky-reply-approved', summary: 'Bluesky reply approved for posting' },
            ],
            [
                'reply without a thread root', { ...REPLY, reply: { parent } }, 'bsky_reply',
                { text: 'Hi **there**', parentUri: parent.uri, parentCid: parent.cid },
                { type: 'bsky-reply-approved', summary: 'Bluesky reply approved for posting' },
            ],
            [
                'message', DM, 'bsky_dm',
                { text: 'Hey', convoId: 'convo-1' },
                { type: 'bsky-dm-approved', summary: 'Bluesky DM approved for sending' },
            ],
        ] as const)('turns the stored %s into an approved action with its id, resolves the request and logs it', async (_kind, request, type, params, activity) => {
            const id = requests.create(request);

            expect(await makeOps().approve(id, CARD)).toEqual(request);

            expect(await actions.listOpen()).toStrictEqual([{ id, state: 'approved', type, params, approvalCard: CARD, createdAt: NOW, updatedAt: NOW }]);
            expect(stored()).toEqual({ requests: 0, approved: 1, rejected: 0 });
            expect(activityLog.mock.calls).toEqual([[activity]]);
            expect(seen).toEqual(['activity after 1 decision']);
            expect(notify).not.toHaveBeenCalled();
        });

        test.each([
            [REPLY, 'Activity log failed for Bluesky post approval'],
            [DM, 'Activity log failed for Bluesky DM approval'],
        ])('a failed activity log is only a warning (%#)', async (request, msg) => {
            const failure = new Error('activity down');
            activityLog.mockRejectedValue(failure);

            expect(await makeOps().approve(requests.create(request), CARD)).toEqual(request);
            flushMicrotasks();

            expect(mockLogger.warn.mock.calls as unknown[]).toEqual([[{ err: failure, msg }]]);
        });

        test('works without an activity logger', async () => {
            expect(await makeOps({ activityLogger: undefined }).approve(requests.create(DM), CARD)).toEqual(DM);
        });

        test('a failed write leaves the request open and logs nothing, and the next approval works', async () => {
            const id = requests.create(REPLY);
            db.run("CREATE TRIGGER refuse BEFORE INSERT ON approved_actions BEGIN SELECT RAISE(ABORT, 'disk full'); END");

            await expect(makeOps().approve(id, CARD)).rejects.toThrow('disk full');
            expect(stored()).toEqual({ requests: 1, approved: 0, rejected: 0 });
            expectNothingTold();

            db.run('DROP TRIGGER refuse');
            expect(await makeOps().approve(id, CARD)).toEqual(REPLY);
        });

        test('an id that already has an approved action is refused: that action stays as it is, and the request is used up', async () => {
            const id = requests.create(REPLY);
            const earlier = { id, state: 'approved' as const, type: 'bsky_dm' as const, params: { text: 'earlier', convoId: 'c' }, approvalCard: COPY, createdAt: NOW, updatedAt: NOW };
            await actions.create(earlier);

            expect(await makeOps().approve(id, CARD)).toBeUndefined();

            expect(await actions.listOpen()).toEqual([earlier]);
            expect(stored()).toEqual({ requests: 0, approved: 1, rejected: 0 });
            expectNothingTold();
        });
    });

    describe('reject', () => {
        test.each([
            ['reply', REPLY, 'Bluesky reply rejected: Off topic', 'bsky-post-rejected'],
            ['message', DM, 'Bluesky dm rejected: Off topic', 'bsky-dm-rejected'],
        ])('turns the stored %s into a rejection with its id, then tells Izzy once per id, then logs it', async (_kind, request, text, activity) => {
            const id = requests.create(request);
            const rejection = { ...request, uuid: id, reason: 'Off topic', rejectedAt: NOW };

            expect(await makeOps().reject(id, 'Off topic')).toEqual(rejection as never);

            expect(await rejections.listRejections()).toEqual([rejection as never]);
            expect(stored()).toEqual({ requests: 0, approved: 0, rejected: 1 });
            expect(notify.mock.calls).toEqual([[{ source: 'bsky-approval', text, wake: true, key: `${id}:rejected` }]]);
            expect(activityLog.mock.calls).toEqual([[{ type: activity, summary: 'Bluesky post/DM rejected' }]]);
            expect(seen).toEqual(['notify after 1 rejection', 'activity after 1 decision']);
        });

        test('a failed write leaves the request open and tells nobody, and the next rejection works', async () => {
            const id = requests.create(DM);
            db.run("CREATE TRIGGER refuse BEFORE INSERT ON bsky_rejections BEGIN SELECT RAISE(ABORT, 'disk full'); END");

            await expect(makeOps().reject(id, 'No')).rejects.toThrow('disk full');
            expect(stored()).toEqual({ requests: 1, approved: 0, rejected: 0 });
            expectNothingTold();

            db.run('DROP TRIGGER refuse');
            expect(await makeOps().reject(id, 'No')).toMatchObject({ uuid: id, reason: 'No' });
        });

        test('works without notify', async () => {
            await makeOps({ notify: undefined }).reject(requests.create(REPLY), 'No');

            expect(seen).toEqual(['activity after 1 decision']);
        });

        test('works without an activity logger', async () => {
            expect(await makeOps({ activityLogger: undefined }).reject(requests.create(REPLY), 'No')).toBeDefined();
        });

        test('a failed activity log is only a warning, with the kind of the request', async () => {
            const failure = new Error('activity down');
            activityLog.mockRejectedValue(failure);

            await makeOps().reject(requests.create(DM), 'No');
            flushMicrotasks();

            expect(mockLogger.warn.mock.calls as unknown[]).toEqual([[{ err: failure, type: 'dm', msg: 'Activity log failed for Bluesky rejection' }]]);
        });
    });

    /** The second decision on a request, made on `COPY`, another copy of its card. */
    const LATE_DECISIONS = [
        ['approval', async (ops: BskyOutboundApprovals, id: string) => ops.approve(id, COPY)],
        ['rejection', async (ops: BskyOutboundApprovals, id: string) => ops.reject(id, 'Too late')],
    ] as const;

    describe.each(LATE_DECISIONS)('a late %s', (_name, decide) => {
        test.each([
            ['an approval', async (ops: BskyOutboundApprovals, id: string) => ops.approve(id, CARD), { requests: 0, approved: 1, rejected: 0 }],
            ['a rejection', async (ops: BskyOutboundApprovals, id: string) => ops.reject(id, 'No'), { requests: 0, approved: 0, rejected: 1 }],
        ])('after %s changes nothing and tells nobody', async (_first, decideFirst, after) => {
            const id = requests.create(REPLY);
            await decideFirst(makeOps(), id);
            activityLog.mockClear();
            notify.mockClear();

            expect(await decide(makeOps(), id)).toBeUndefined();

            expect(stored()).toEqual(after);
            expectNothingTold();
        });

        test('is refused even when the record of the first approval has expired and is gone', async () => {
            const id = requests.create(REPLY);
            await makeOps().approve(id, CARD);
            db.run('DELETE FROM approved_actions');
            jest.setSystemTime(Date.parse(NOW) + 31 * DAY);

            expect(await decide(makeOps(), id)).toBeUndefined();
            expect(stored()).toEqual({ requests: 0, approved: 0, rejected: 0 });
        });

        test('is refused once the request is 7 days old', async () => {
            const id = requests.create(REPLY);
            jest.setSystemTime(Date.parse(NOW) + 7 * DAY);

            expect(await decide(makeOps(), id)).toBeUndefined();
            expect(stored()).toEqual({ requests: 1, approved: 0, rejected: 0 });
            expectNothingTold();
        });

        test('is refused for an id that was never stored', async () => {
            expect(await decide(makeOps(), 'a1b2c3d4-e5f6-4890-abcd-ef1234567890')).toBeUndefined();
            expect(stored()).toEqual({ requests: 0, approved: 0, rejected: 0 });
            expectNothingTold();
        });
    });
});

describe('bskyReplyParamsSchema', () => {
    const FLAT = { text: 'Hi', parentUri: 'at://did:plc:x/app.bsky.feed.post/p', parentCid: 'bafyp' };

    test('parses the flat stored shape, with root optional', () => {
        expect<unknown>(bskyReplyParamsSchema.parse(FLAT)).toEqual(FLAT);
        const withRoot = { ...FLAT, rootUri: 'at://did:plc:x/app.bsky.feed.post/r', rootCid: 'bafyr' };
        expect<unknown>(bskyReplyParamsSchema.parse(withRoot)).toEqual(withRoot);
    });

    test('rejects a parent that is not an AT-URI', () => {
        expect(bskyReplyParamsSchema.safeParse({ ...FLAT, parentUri: 'https://bsky.app/x' }).success).toBe(false);
    });

    test('rejects a missing or empty parent CID', () => {
        expect(bskyReplyParamsSchema.safeParse({ text: 'Hi', parentUri: FLAT.parentUri }).success).toBe(false);
        expect(bskyReplyParamsSchema.safeParse({ ...FLAT, parentCid: '' }).success).toBe(false);
    });

    test('rejects a root that is not an AT-URI or an empty root CID', () => {
        expect(bskyReplyParamsSchema.safeParse({ ...FLAT, rootUri: 'root' }).success).toBe(false);
        expect(bskyReplyParamsSchema.safeParse({ ...FLAT, rootCid: '' }).success).toBe(false);
    });

    test('rejects a missing text', () => {
        expect(bskyReplyParamsSchema.safeParse({ parentUri: FLAT.parentUri, parentCid: 'bafyp' }).success).toBe(false);
    });
});

describe('bskyDmParamsSchema', () => {
    test('parses text and convoId', () => {
        expect(bskyDmParamsSchema.parse({ text: 'Hi', convoId: 'c1' })).toEqual({ text: 'Hi', convoId: 'c1' });
    });

    test('rejects a missing convoId or text', () => {
        expect(bskyDmParamsSchema.safeParse({ text: 'Hi' }).success).toBe(false);
        expect(bskyDmParamsSchema.safeParse({ convoId: 'c1' }).success).toBe(false);
    });
});

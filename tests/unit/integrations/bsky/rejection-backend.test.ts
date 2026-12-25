import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { BskyRejectionBackend } from '@/integrations/bsky/rejection-backend';
import type { BskyRejectedDM, BskyRejectedReply } from '@/integrations/bsky/rejection-types';
import { createAtUri, createCid } from '@/integrations/bsky/types';

const now = '2026-03-30T12:00:00.999Z';
const expiry = 1_777_464_000;
const dm: BskyRejectedDM = {
    type:             'dm',
    uuid:             'aaaaaaaa-1111-4222-8333-444444444444',
    text:             'Direct message',
    recipientHandles: ['alice.example.test', 'bob.example.test'],
    convoId:          'conversation-1',
    reason:           'Not ready',
    rejectedAt:       '2026-03-29T10:00:00.000Z',
};
const reply: BskyRejectedReply = {
    type:         'reply',
    uuid:         'bbbbbbbb-1111-4222-8333-444444444444',
    text:         'Reply text',
    targetHandle: 'alice.example.test',
    reply:        {
        parent: { uri: createAtUri('at://alice.example.test/post/parent'), cid: createCid('parent-cid') },
        root:   { uri: createAtUri('at://bob.example.test/post/root'), cid: createCid('root-cid') },
    },
    reason:     'Revise',
    rejectedAt: '2026-03-29T11:00:00.000Z',
};
const storedReply = {
    type:         reply.type,
    uuid:         reply.uuid,
    text:         reply.text,
    targetHandle: reply.targetHandle,
    parentUri:    reply.reply.parent.uri,
    parentCid:    reply.reply.parent.cid,
    rootUri:      'at://bob.example.test/post/root',
    rootCid:      'root-cid',
    reason:       reply.reason,
    rejectedAt:   reply.rejectedAt,
};

describe('BskyRejectionBackend', () => {
    let db: Database;
    let backend: BskyRejectionBackend;

    function storedRow(uuid: string): unknown {
        return db.query('SELECT * FROM bsky_rejections WHERE uuid = $uuid').get({ uuid });
    }

    function insertRaw(uuid: string, rejection: string): void {
        db.query(`INSERT INTO bsky_rejections (uuid, rejected_at, rejection, expires_at)
                  VALUES ($uuid, $rejectedAt, $rejection, 1)`).run({ uuid, rejectedAt: reply.rejectedAt, rejection });
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new BskyRejectionBackend(db);
        jest.useFakeTimers();
        jest.setSystemTime(new Date(now));
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        mockLogger.warn.mockClear();
        db.close();
    });

    test('round-trips every reply and DM field and stores exact expiry and event time', async () => {
        await backend.recordRejection(() => reply);
        await backend.recordRejection(() => dm);
        expect(storedRow(reply.uuid)).toEqual({
            uuid: reply.uuid, rejected_at: reply.rejectedAt, rejection: JSON.stringify(storedReply), expires_at: expiry,
        });
        expect(storedRow(dm.uuid)).toEqual({
            uuid: dm.uuid, rejected_at: dm.rejectedAt, rejection: JSON.stringify(dm), expires_at: expiry,
        });
        expect(await backend.listRejections()).toEqual([reply, dm]);
    });

    test('round-trips a reply with no root as legacy flat JSON without root fields', async () => {
        const noRoot: BskyRejectedReply = { ...reply, reply: { parent: reply.reply.parent, root: undefined } };
        await backend.recordRejection(() => noRoot);
        expect(storedRow(reply.uuid)).toEqual({
            uuid:        reply.uuid,
            rejected_at: reply.rejectedAt,
            rejection:   JSON.stringify({ ...storedReply, rootUri: undefined, rootCid: undefined }),
            expires_at:  expiry,
        });
        expect(await backend.listRejections()).toEqual([noRoot]);
    });

    test('orders by descending rejection time and ascending UUID for ties, not insertion order', async () => {
        const tied = { ...dm, rejectedAt: reply.rejectedAt };
        const older = { ...dm, uuid: '00000000-1111-4222-8333-444444444444' };
        await backend.recordRejection(() => reply);
        await backend.recordRejection(() => older);
        await backend.recordRejection(() => tied);
        expect(await backend.listRejections()).toEqual([tied, reply, older]);
    });

    test('overwrites a duplicate UUID, replacing the body, timestamp and expiry', async () => {
        await backend.recordRejection(() => dm);
        jest.setSystemTime(new Date('2026-03-30T12:00:01.000Z'));
        const replacement = { ...reply, uuid: dm.uuid };
        await backend.recordRejection(() => replacement);
        expect(storedRow(dm.uuid)).toEqual({
            uuid:        dm.uuid,
            rejected_at: replacement.rejectedAt,
            rejection:   JSON.stringify({ ...storedReply, uuid: dm.uuid }),
            expires_at:  expiry + 1,
        });
        expect(await backend.listRejections()).toEqual([replacement]);
    });

    test('logs and skips a schema-invalid row without hiding a valid expired DM', async () => {
        insertRaw(dm.uuid, JSON.stringify(dm));
        insertRaw(reply.uuid, JSON.stringify({ ...storedReply, reason: null }));
        expect(await backend.listRejections()).toEqual([dm]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            error: expect.any(ZodError), msg: 'Skipping malformed Bluesky rejection row',
        });
    });

    test('logs and skips a row with malformed JSON if it bypassed the SQL check', async () => {
        db.run('PRAGMA ignore_check_constraints = ON');
        insertRaw(reply.uuid, '{');
        expect(await backend.listRejections()).toEqual([]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            error: expect.any(ZodError), msg: 'Skipping malformed Bluesky rejection row',
        });
        // Unparseable text is validated as null, not as a missing value.
        expect((mockLogger.warn.mock.calls[0][0] as { error: ZodError }).error.message).toContain('received null');
    });

    test('logs and skips a row with an invalid strong ref without hiding a valid reply', async () => {
        insertRaw(reply.uuid, JSON.stringify(storedReply));
        insertRaw(dm.uuid, JSON.stringify({ ...storedReply, uuid: dm.uuid, parentUri: '' }));
        expect(await backend.listRejections()).toEqual([reply]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            err: expect.any(ZodError), uuid: dm.uuid, msg: 'Skipping Bluesky rejection row with an invalid strong ref',
        });
    });

    test('deletes by UUID, leaving other rows untouched, and succeeds if already absent', async () => {
        await backend.recordRejection(() => reply);
        await backend.recordRejection(() => dm);
        expect(await backend.deleteRejection(reply.uuid)).toBeUndefined();
        expect(await backend.deleteRejection(reply.uuid)).toBeUndefined();
        expect(await backend.listRejections()).toEqual([dm]);
    });

    test('propagates write failures without changing persisted rejections', async () => {
        await backend.recordRejection(() => dm);
        db.run('PRAGMA query_only = ON');
        await expect(backend.recordRejection(() => reply)).rejects.toThrow('attempt to write a readonly database');
        await expect(backend.deleteRejection(dm.uuid)).rejects.toThrow('attempt to write a readonly database');
        await expect(backend.clearAll()).rejects.toThrow('attempt to write a readonly database');
        expect(await backend.listRejections()).toEqual([dm]);
    });

    test('resolves the rejection it recorded; when take returns nothing, records nothing and resolves undefined', async () => {
        expect(await backend.recordRejection(() => reply)).toBe(reply);
        expect(await backend.recordRejection(() => undefined)).toBeUndefined();
        expect(await backend.listRejections()).toEqual([reply]);
    });

    test('puts back what take took when the rejection cannot be stored', async () => {
        await backend.recordRejection(() => dm);
        db.run("CREATE TRIGGER refuse BEFORE INSERT ON bsky_rejections BEGIN SELECT RAISE(ABORT, 'refused'); END");
        await expect(backend.recordRejection(() => {
            db.run('DELETE FROM bsky_rejections');
            return reply;
        })).rejects.toThrow('refused');
        expect(await backend.listRejections()).toEqual([dm]);
    });

    test('lists no rejections and clears zero rows when empty', async () => {
        expect(await backend.listRejections()).toEqual([]);
        expect(await backend.clearAll()).toBe(0);
    });

    test('clears and counts every row, even one that cannot be read', async () => {
        await backend.recordRejection(() => reply);
        await backend.recordRejection(() => dm);
        insertRaw('cccccccc-1111-4222-8333-444444444444', '{}');
        expect(await backend.clearAll()).toBe(3);
        expect(db.query('SELECT * FROM bsky_rejections').all()).toEqual([]);
    });
});

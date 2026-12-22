import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import type { NotifyParams } from '@/agent';
import { createChannelId } from '@/agent/types';
import { PendingNotices } from '@/app/pending-notices';
import { createApprovedActionOutcomeDelivery } from '@/integrations/discord/approvals/outcome-delivery';
import { createOutboxDiscardReporter, describeDiscardedMessage } from '@/integrations/discord/outbox-discard-notice';
import { ApprovedOutboundActionBackend, OutboxBackend, type ApprovedOutboundAction, type OutboxItem } from '@/services';
import { createEpochSeconds } from '@/storage';

const id = 'aaaaaaaa-1111-4222-8333-444444444444';
const createdAt = '2026-09-25T12:00:00.000Z';
const item: OutboxItem = {
    id,
    createdAt,
    type:        'agent_response',
    service:     'discord',
    destination: createChannelId('123'),
    payload:     { text: 'the message' },
    priority:    'high',
    dedupeKey:   'queued',
    progress:    { attemptCount: 10 },
    epoch:       1,
};
const action: ApprovedOutboundAction = {
    id,
    createdAt,
    firstClaimedAt:       createdAt,
    updatedAt:            createdAt,
    state:                'executed',
    type:                 'email_send',
    params:               { uid: 42 },
    approvalCard:         { channelId: '111', messageId: '222' },
    outcomeReportPending: true,
};
const outcome = { source: 'email-approval', key: `${id}:executed:${createdAt}`, text: 'Outbound email (uid 42) was sent.', wake: true };

describe('durable pending notices', () => {
    let db: Database;
    let actions: ApprovedOutboundActionBackend;
    let outbox: OutboxBackend;
    const logger = { warn: mock((_details: object, _msg: string) => undefined), error: mock(() => undefined) };
    const notify = mock((_notice: NotifyParams, _consumed?: () => void): boolean => true);
    let pending: PendingNotices;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(createdAt));
        db = createTestDatabase();
        actions = new ApprovedOutboundActionBackend(db);
        outbox = new OutboxBackend(db);
        pending = new PendingNotices(db, notify, logger);
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
        logger.warn.mockClear();
        logger.error.mockClear();
        notify.mockReset();
        notify.mockImplementation(() => true);
    });

    function notices(): unknown[][] {
        return db.query('SELECT notice FROM pending_notices ORDER BY id').values();
    }

    test('a crash after handoff replays the discard and the outcome even after both sources finish', async () => {
        await outbox.enqueue(item);
        await actions.create(action);
        pending.start();
        const discard = createOutboxDiscardReporter(pending.discard);
        const deliver = createApprovedActionOutcomeDelivery({
            queueOutcome:   pending.queueOutcome,
            backend:        actions,
            fetchChannel:   async () => null,
            isDiscordReady: () => true,
            adminChannelId: createChannelId('111'),
            adminUserId:    '222',
        });
        expect(discard(item, 'permanent_error')).toBe('discarded');
        expect(await deliver(action)).toBe(true);
        expect(await outbox.dequeue('discord')).toEqual([]);
        expect(await actions.get(id)).toEqual({ ...action, outcomeNotified: true });
        expect(await actions.markOutcomeReported(action)).toBe(true);
        const expected = [describeDiscardedMessage(item, 'permanent_error'), outcome].map(notice => ({ ...notice, at: new Date(createdAt) }));
        expect(notify.mock.calls.map(([notice]) => notice)).toEqual(expected);
        expect(notices()).toHaveLength(2);
        notify.mockClear();
        jest.advanceTimersByTime(86_400_000);
        new PendingNotices(db, notify, logger).start();
        expect(notify.mock.calls.map(([notice]) => notice)).toEqual(expected);
        notify.mock.calls[1][1]!();
        expect(notices()).toEqual([[JSON.stringify(expected[0])]]);
        notify.mock.calls[0][1]!();
        new PendingNotices(db, notify, logger).start();
        expect(notify).toHaveBeenCalledTimes(2);
        expect(notices()).toEqual([]);
        expect(logger.warn).toHaveBeenCalledWith({ itemId: id, service: 'discord', reason: 'permanent_error', attemptCount: 10 }, 'Discarded outbox item');
    });

    test('pre-open notices wait for the handshake; a refused quiet append remains replayable', async () => {
        const quiet = { ...item, origin: 'notification' as const };
        await outbox.enqueue(quiet);
        const notice = describeDiscardedMessage(quiet, 'classified_abandon');
        expect(pending.discard(quiet, notice, 'classified_abandon')).toBe('discarded');
        expect(notify).not.toHaveBeenCalled();
        jest.advanceTimersByTime(86_400_000);
        notify.mockReturnValueOnce(false);
        pending.start();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notices()).toHaveLength(1);
        new PendingNotices(db, notify, logger).start();
        expect(notify.mock.calls.map(([params]) => params)).toEqual([notice, notice].map(params => ({ ...params, at: new Date(createdAt) })));
        notify.mock.calls[1][1]!();
        expect(notices()).toEqual([]);
    });

    test('expiry deletes each reported row with its notice, and a row whose notice fails waits for the next pass', async () => {
        const expiredAt = createEpochSeconds(Date.parse(createdAt) / 1000);
        const perch = { ...item, id: 'aaaaaaaa-1111-4222-8333-444444444445', type: 'perch_output' as const, dedupeKey: 'perch', ttl: expiredAt };
        const own = { ...item, ttl: expiredAt };
        await outbox.enqueue(own);
        await outbox.enqueue(perch);
        outbox.reportExpiredTo(createOutboxDiscardReporter(pending.discard));
        db.run(`CREATE TRIGGER reject_notice BEFORE INSERT ON pending_notices WHEN json_extract(NEW.notice, '$.key') = '${id}' BEGIN SELECT raise(ABORT, 'disk full'); END`);

        expect(outbox.deleteExpired(expiredAt)).toBe(1);

        const perchNotice = { ...describeDiscardedMessage(perch, 'expired'), at: new Date(createdAt) };
        const ownNotice = { ...describeDiscardedMessage(own, 'expired'), at: new Date(createdAt) };
        expect(notices()).toEqual([[JSON.stringify(perchNotice)]]);
        expect(await outbox.dequeue('discord')).toEqual([own]);
        outbox.endBatch([own]);
        expect(logger.error).toHaveBeenCalledExactlyOnceWith({ itemId: id, error: expect.objectContaining({ message: 'disk full' }) }, 'Failed to persist outbox discard notice');
        expect(logger.warn.mock.calls).toEqual([[{ itemId: perch.id, service: 'discord', reason: 'expired', attemptCount: 10 }, 'Discarded outbox item']]);

        db.run('DROP TRIGGER reject_notice');
        expect(outbox.deleteExpired(expiredAt)).toBe(1);
        expect(outbox.deleteExpired(expiredAt)).toBe(0);
        expect(notify).not.toHaveBeenCalled();
        pending.start();
        expect(notify.mock.calls.map(([notice]) => notice)).toEqual([perchNotice, ownNotice]);
        expect(await outbox.dequeue('discord')).toEqual([]);
    });

    test('an expired row whose delete fails leaves no notice', async () => {
        const expiredAt = createEpochSeconds(Date.parse(createdAt) / 1000);
        const own = { ...item, ttl: expiredAt };
        await outbox.enqueue(own);
        pending.start();
        outbox.reportExpiredTo(createOutboxDiscardReporter(pending.discard));
        db.run("CREATE TRIGGER reject_delete BEFORE DELETE ON outbox BEGIN SELECT raise(ABORT, 'failed delete'); END");

        expect(outbox.deleteExpired(expiredAt)).toBe(0);

        expect(notices()).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
        expect(await outbox.dequeue('discord')).toEqual([own]);
    });

    test('a replacement of the same logical outbox item survives a stale discard', async () => {
        const replacement = { ...item, id: 'aaaaaaaa-1111-4222-8333-444444444445' };
        await outbox.enqueue(replacement);
        pending.start();
        expect(pending.discard(item, describeDiscardedMessage(item, 'stale_epoch'), 'stale_epoch')).toBe('discarded');
        expect(await outbox.dequeue('discord')).toEqual([replacement]);
        expect(notices()).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test('a failed notice write leaves both source rows intact and submits nothing', async () => {
        await outbox.enqueue(item);
        await actions.create(action);
        pending.start();
        db.run("CREATE TRIGGER reject_notice BEFORE INSERT ON pending_notices BEGIN SELECT raise(ABORT, 'disk full'); END");
        expect(pending.discard(item, describeDiscardedMessage(item, 'stale_epoch'), 'stale_epoch')).toBe(false);
        expect(logger.error).toHaveBeenCalledWith({ itemId: id, error: expect.any(Error) }, 'Failed to persist outbox discard notice');
        expect(() => pending.queueOutcome(action, outcome)).toThrow('disk full');
        expect(await actions.get(id)).toEqual(action);
        expect(await outbox.dequeue('discord')).toEqual([item]);
        expect(notices()).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
    });

    test('failed source changes roll back the notice and never submit it', async () => {
        await outbox.enqueue(item);
        await actions.create(action);
        pending.start();
        db.run("CREATE TRIGGER reject_delete BEFORE DELETE ON outbox BEGIN SELECT raise(ABORT, 'failed delete'); END");
        db.run("CREATE TRIGGER reject_update BEFORE UPDATE ON approved_actions BEGIN SELECT raise(ABORT, 'failed update'); END");
        expect(pending.discard(item, describeDiscardedMessage(item, 'stale_epoch'), 'stale_epoch')).toBe(false);
        expect(() => pending.queueOutcome(action, outcome)).toThrow('failed update');
        expect(notices()).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
    });

    test('only the selected action is marked when two pending revisions share a timestamp and state', async () => {
        const other = { ...action, id: 'aaaaaaaa-1111-4222-8333-444444444445' };
        await actions.create(action);
        await actions.create(other);
        expect(pending.queueOutcome(action, outcome)).toBe(true);
        expect(await actions.get(id)).toEqual({ ...action, outcomeNotified: true });
        expect(await actions.get(other.id)).toEqual(other);
    });

    test('only the exact pending, not-yet-notified revision may write an outcome', async () => {
        await actions.create(action);
        pending.start();
        expect(pending.queueOutcome({ ...action, updatedAt: '2026-09-26T12:00:00.000Z' }, outcome)).toBe('stale');
        expect(pending.queueOutcome({ ...action, state: 'failed' }, outcome)).toBe('stale');
        expect(pending.queueOutcome(action, outcome)).toBe(true);
        expect(pending.queueOutcome(action, outcome)).toBe('stale');
        await actions.markOutcomeReported(action);
        expect(pending.queueOutcome(action, outcome)).toBe('stale');
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notices()).toHaveLength(1);
    });

    test('drops undecodable rows without logging their text and still delivers the rest', () => {
        const valid = { ...outcome, at: new Date(createdAt) };
        db.run("INSERT INTO pending_notices(notice) VALUES ('oops'), ('{}'), (?), (?)", [JSON.stringify({ ...outcome, at: 'invalid' }), JSON.stringify(valid)]);
        pending.start();
        expect(logger.warn.mock.calls).toEqual([[{ id: 1 }, 'Dropping malformed pending notice'], [{ id: 2 }, 'Dropping malformed pending notice'], [{ id: 3 }, 'Dropping malformed pending notice']]);
        expect(notices()).toEqual([[JSON.stringify(valid)]]);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0][0]).toEqual(valid);
    });

    test.each(['source', 'key', 'text'] as const)('replays a one-character %s but drops an empty one', (field) => {
        const valid = { ...outcome, [field]: 'x', at: new Date(createdAt) };
        const malformed = { ...valid, [field]: '' };
        db.run('INSERT INTO pending_notices(notice) VALUES (?), (?)', [JSON.stringify(malformed), JSON.stringify(valid)]);

        pending.start();

        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0][0]).toEqual(valid);
        expect(notices()).toEqual([[JSON.stringify(valid)]]);
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith({ id: 1 }, 'Dropping malformed pending notice');
    });

    test('a failed startup read does not hold back new notices once storage recovers', async () => {
        await actions.create(action);
        db.run('ALTER TABLE pending_notices RENAME TO unavailable');
        expect(() => pending.start()).toThrow('no such table');
        db.run('ALTER TABLE unavailable RENAME TO pending_notices');
        expect(pending.queueOutcome(action, outcome)).toBe(true);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    test('a submission error after commit cannot make the drainer recreate the source row', async () => {
        await outbox.enqueue(item);
        pending.start();
        const error = new Error('cannot build envelope');
        notify.mockImplementationOnce(() => {
            throw error;
        });
        expect(pending.discard(item, describeDiscardedMessage(item, 'stale_epoch'), 'stale_epoch')).toBe('discarded');
        expect(logger.error).toHaveBeenCalledWith({ id: 1, error }, 'Failed to submit pending notice');
        expect(await outbox.dequeue('discord')).toEqual([]);
        expect(notices()).toHaveLength(1);
    });

    test('a failed acknowledgement leaves the notice for replay without breaking settlement', async () => {
        await actions.create(action);
        pending.start();
        pending.queueOutcome(action, outcome);
        db.run("CREATE TRIGGER reject_delete BEFORE DELETE ON pending_notices BEGIN SELECT raise(ABORT, 'failed delete'); END");
        notify.mock.calls[0][1]!();
        expect(logger.error).toHaveBeenCalledWith({ id: 1, error: expect.any(Error) }, 'Failed to clear pending notice');
        expect(notices()).toHaveLength(1);
    });
});

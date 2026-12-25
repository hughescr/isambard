import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import type { NotifyParams } from '@/agent';
import { createChannelId } from '@/agent/types';
import { PendingNotices } from '@/app/pending-notices';
import { createApprovedActionOutcomeDelivery } from '@/integrations/discord/approvals/outcome-delivery';
import { createOutboxDiscardReporter, describeDiscardedMessage } from '@/integrations/discord/outbox-discard-notice';
import { ApprovedOutboundActionBackend, createOutboxDrainer, describeApprovedActionOutcome, OutboxBackend, type ApprovedOutboundAction, type OutboxItem, type ServiceHealthRegistry } from '@/services';
import type { ClaimOutcome, UnverifiedApprovedOutboundAction } from '@/services/approved-outbound-action/types';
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

    test('a message that Discord accepted but could not be acknowledged expires as possibly posted, not as undelivered', async () => {
        await outbox.enqueue({ ...item, progress: { attemptCount: 0 } });
        outbox.reportExpiredTo(createOutboxDiscardReporter(pending.discard));
        pending.start();
        const deliverFn = mock(async (_item: OutboxItem, beforeSend: () => Promise<void>) => beforeSend());
        const drainer = createOutboxDrainer({
            outboxBackend: outbox,
            registry:      { isAvailable: () => true, getEntry: () => ({ epoch: 1 }) } as unknown as ServiceHealthRegistry,
            deliverFn,
            logger:        { ...logger, debug: () => undefined, info: () => undefined },
        });
        db.run("CREATE TRIGGER reject_delete BEFORE DELETE ON outbox BEGIN SELECT raise(ABORT, 'database is locked'); END");
        expect(await drainer.drain('discord')).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 1 });
        await drainer.stop();
        expect(deliverFn).toHaveBeenCalledTimes(1);
        db.run('DROP TRIGGER reject_delete');

        expect(outbox.deleteExpired(createEpochSeconds((Date.parse(createdAt) / 1000) + 86_400))).toBe(1);

        expect(notify.mock.calls.map(([notice]) => notice)).toEqual([{
            source: 'discord-outbox',
            key:    id,
            wake:   true,
            text:   'A queued Discord message to channel 123 was dropped, but it may already have been posted: the outbox has no record of its delivery, and it expired 24 hours after it was queued or last tried. Check the channel before sending it again. Unconfirmed text:\n\nthe message',
            at:     new Date(createdAt),
        }]);
    });

    test('an expired row whose discard was already decided is reported with that reason, whatever its type', async () => {
        const expiredAt = createEpochSeconds(Date.parse(createdAt) / 1000);
        const own = { ...item, ttl: expiredAt, progress: { attemptCount: 1, pendingDiscard: 'classified_abandon' as const } };
        const card = { ...item, id: 'aaaaaaaa-1111-4222-8333-444444444445', type: 'email_approval' as const, dedupeKey: 'card', ttl: expiredAt, payload: { text: 'the card', replyToMessageId: '1400000000000000001' }, progress: { attemptCount: 1, pendingDiscard: 'reply_target_deleted' as const } };
        const targetless = { ...card, id: 'aaaaaaaa-1111-4222-8333-444444444446', dedupeKey: 'targetless', payload: { text: 'no target' } };
        const quiet = { ...card, id: 'aaaaaaaa-1111-4222-8333-444444444447', dedupeKey: 'quiet', progress: { attemptCount: 1, pendingDiscard: 'stale_epoch' as const } };
        await outbox.enqueue(targetless);
        await outbox.enqueue(own);
        await outbox.enqueue(card);
        await outbox.enqueue(quiet);
        outbox.reportExpiredTo(createOutboxDiscardReporter(pending.discard));
        pending.start();

        expect(outbox.deleteExpired(expiredAt)).toBe(4);

        expect(notify.mock.calls.map(([{ key, wake, text }]) => ({ key, wake, text }))).toEqual([
            { key: targetless.id, wake: true, text: 'A queued Discord reply was dropped and NOT posted: the message it replied to in channel 123 was deleted before the reply could be delivered. Undelivered text:\n\nno target' },
            { key: id, wake: true, text: 'A queued Discord message to channel 123 was dropped and NOT delivered: Discord rejected it with an error judged permanent. Undelivered text:\n\nthe message' },
            { key: card.id, wake: true, text: 'A queued Discord reply was dropped and NOT posted: the message it replied to (1400000000000000001) in channel 123 was deleted before the reply could be delivered. Undelivered text:\n\nthe card' },
            { key: quiet.id, wake: false, text: 'The queued request to approve an email was dropped: it was queued under a Discord connection that no longer applies. The admin may never have seen its card in channel 123, but the card can be there all the same. Look in the channel before you ask again.' },
        ]);
        expect(logger.warn).toHaveBeenCalledWith({ itemId: card.id, service: 'discord', reason: 'reply_target_deleted', attemptCount: 1 }, 'Discarded outbox item');
    });

    test('an approval card given up after its last attempt leaves the queue with one quiet notice', async () => {
        const card = { ...item, type: 'contact_approval' as const, payload: { embeds: [{ title: 'Card' }] }, progress: { attemptCount: 9 } };
        await outbox.enqueue(card);
        pending.start();
        const drainer = createOutboxDrainer({
            outboxBackend: outbox,
            registry:      { isAvailable: () => true, getEntry: () => ({ epoch: 1 }) } as unknown as ServiceHealthRegistry,
            deliverFn:     async () => {
                throw new Error('Missing Access');
            },
            reportDiscard: createOutboxDiscardReporter(pending.discard),
            logger:        { ...logger, debug: () => undefined, info: () => undefined },
        });

        await drainer.drain('discord');
        await drainer.stop();

        expect(await outbox.dequeue('discord')).toEqual([]);
        expect(notify.mock.calls.map(([notice]) => notice)).toEqual([{
            source: 'discord-outbox',
            key:    id,
            wake:   false,
            text:   'The queued request to approve a contact change was dropped: it ran out of delivery attempts (last error: Missing Access). The admin may never have seen its card in channel 123, but the card can be there all the same. Look in the channel before you ask again.',
            at:     new Date(createdAt),
        }]);
        expect(notices()).toHaveLength(1);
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

    describe('of the outcomes of one Bluesky action', () => {
        const reply = { ...action, type: 'bsky_reply' as const, outcomeReportPending: undefined };
        const refused = { state: 'failed', lastError: 'slow down', failureKind: 'transient' } as const;
        const unknown = { state: 'unverified', lastError: 'fetch failed' } as const;
        const executed = { state: 'executed' } as const;

        async function approve(replyId: string = id): Promise<ApprovedOutboundAction> {
            const approved: ApprovedOutboundAction = { ...reply, id: replyId, state: 'approved' };
            await actions.create(approved);
            return approved;
        }

        /** Report `row` as the application does, and say whether the notice wakes Izzy. */
        function wakes(row: ApprovedOutboundAction): boolean {
            const { source, key, text, wake } = describeApprovedActionOutcome(row);
            expect(pending.queueOutcome(row, { source, key, text, wake })).toBe(true);
            const [notice] = notify.mock.calls.at(-1)!;
            expect(notice).toMatchObject({ key, text });
            return notice.wake;
        }

        /** The row after its next send ended in `result`. */
        async function settled(row: ApprovedOutboundAction, result: ClaimOutcome): Promise<ApprovedOutboundAction> {
            return (await actions.settleClaim((await actions.claim(row))!, result))!;
        }

        /** The unverified `row`, found not to have been delivered. */
        async function requeued(row: ApprovedOutboundAction): Promise<ApprovedOutboundAction> {
            return (await actions.resolveUnverified(row as UnverifiedApprovedOutboundAction, 'approved'))!;
        }

        beforeEach(() => {
            pending.start();
        });

        test('the first refusal wakes Izzy, the next ones do not, and the success after them does', async () => {
            const first = await settled(await approve(), refused);
            expect(wakes(first)).toBe(true);
            const second = await settled(first, refused);
            expect(wakes(second)).toBe(false);
            const third = await settled(second, refused);
            expect(wakes(third)).toBe(false);
            expect(wakes(await settled(third, executed))).toBe(true);
        });

        test('a success without an announced refusal does not wake them', async () => {
            expect(wakes(await settled(await approve(), executed))).toBe(false);
        });

        test('an unknown outcome between two refusals does not wake them, and does not make the next refusal the first', async () => {
            const first = await settled(await approve(), refused);
            expect(wakes(first)).toBe(true);
            const lost = await settled(first, unknown);
            expect(wakes(lost)).toBe(false);
            expect(wakes(await settled(await requeued(lost), refused))).toBe(false);
        });

        test('an unknown outcome alone does not count as an announced refusal', async () => {
            const lost = await settled(await approve(), unknown);
            expect(wakes(lost)).toBe(false);
            expect(wakes(await settled(await requeued(lost), refused))).toBe(true);
        });

        test('the refusal of another action still wakes them', async () => {
            expect(wakes(await settled(await approve(), refused))).toBe(true);
            expect(wakes(await settled(await approve('aaaaaaaa-1111-4222-8333-444444444445'), refused))).toBe(true);
        });

        test('a refusal whose notice could not be stored, or was superseded, does not count as announced', async () => {
            const first = await settled(await approve(), refused);
            db.run("CREATE TRIGGER reject_notice BEFORE INSERT ON pending_notices BEGIN SELECT raise(ABORT, 'disk full'); END");
            expect(() => wakes(first)).toThrow('disk full');
            db.run('DROP TRIGGER reject_notice');
            const second = await settled(first, refused);
            expect(pending.queueOutcome(first, outcome)).toBe('stale');
            expect(wakes(second)).toBe(true);
        });

        test.each([
            ['its expiry', async (row: ApprovedOutboundAction) => (await actions.expire(row))!],
            ['a refusal for good', async (row: ApprovedOutboundAction) => settled(row, { ...refused, failureKind: 'permanent' })],
            ['a success', async (row: ApprovedOutboundAction) => settled(row, executed)],
        ])('%s after an announced refusal wakes them, and then the action is forgotten', async (_label, end) => {
            const first = await settled(await approve(), refused);
            expect(wakes(first)).toBe(true);
            expect(wakes(await end(first))).toBe(true);

            db.run('DELETE FROM approved_actions');
            expect(wakes(await settled(await approve(), executed))).toBe(false);
        });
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

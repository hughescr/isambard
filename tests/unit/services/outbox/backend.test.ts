import { SQLiteError, type Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { z } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { channelIdSchema } from '@/config';
import { InvariantViolationError } from '@/errors';
import { OutboxBackend } from '@/services/outbox/backend';
import { outboxItemSchema, type OutboxDiscardReporter, type OutboxItem } from '@/services/outbox/types';
import { createEpochSeconds, type DeleteExpiredOutbox } from '@/storage';

const NOW_ISO = '2026-03-30T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const NOW_SECONDS = createEpochSeconds(NOW / 1000);
const DAY_SECONDS = 86_400;
const FUTURE = '2026-03-30T12:00:01.000Z';
const LATER = '2026-03-30T12:00:02.000Z';
/** When a row queued at `NOW` expires. */
const EXPIRY = createEpochSeconds(NOW_SECONDS + DAY_SECONDS);
const ITEM_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const OTHER_ITEM_ID = 'bbbbbbbb-1111-4222-8333-444444444444';
const DESTINATION = channelIdSchema.parse('channel-123');
const REPLAY_PROGRESS = {
    attemptCount:   2,
    lastAttemptAt:  '2026-03-30T11:59:58.000Z',
    lastError:      'original failure',
    nextAttemptAt:  FUTURE,
    outcome:        'unknown',
    deliveryToken:  'replay-token',
    deliveredParts: 1,
} as const;

function item(overrides: Partial<OutboxItem> = {}): OutboxItem {
    return {
        id:          ITEM_ID,
        createdAt:   NOW_ISO,
        type:        'agent_response',
        service:     'discord',
        destination: DESTINATION,
        payload:     { text: 'Hello world' },
        dedupeKey:   'dedupe-key',
        progress:    { attemptCount: 0 },
        ...overrides,
    };
}

interface Row {
    seq:             number
    service:         string
    priority:        number
    dedupe_key:      string
    next_attempt_at: string | null
    item:            string
    expires_at:      number
}

const PRIORITY_NAMES = ['high', 'medium', 'low'] as const;

/** The item format of the builds before #299, which required these fields and deleted rows without them. */
const previousItemSchema = outboxItemSchema.extend({
    priority: z.enum(PRIORITY_NAMES),
    epoch:    z.number().int().min(0),
    ttl:      z.number().optional(),
});

function expectedRow(value: OutboxItem, expiresAt: number, seq = 1, priority: 0 | 1 | 2 = 0): Row {
    return {
        seq,
        service:         value.service,
        priority,
        dedupe_key:      value.dedupeKey,
        next_attempt_at: value.progress.nextAttemptAt ?? null,
        item:            JSON.stringify({ ...outboxItemSchema.parse(value), priority: PRIORITY_NAMES[priority], epoch: 0 }),
        expires_at:      expiresAt,
    };
}

/** An item as the backend hands it out: with the priority that is part of its row's key. */
function read(value: OutboxItem, priority: typeof PRIORITY_NAMES[number] = 'high'): OutboxItem {
    const stored = { ...value, priority };
    return stored;
}

function sqliteFailure(message: string): { name: string, message: string } {
    return { name: 'SQLiteError', message };
}

function createLogger() {
    return { warn: mock<(data: object, message: string) => void>(), error: mock<(data: object, message: string) => void>() };
}

describe('OutboxBackend', () => {
    let db: Database;
    let backend: OutboxBackend;
    let logger: ReturnType<typeof createLogger>;
    let now: number;

    beforeEach(() => {
        db = createTestDatabase();
        logger = createLogger();
        now = NOW;
        backend = new OutboxBackend(db, logger, () => now);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    /**
     * Makes the terminal markFailed delete end as SQLite's own rollback does (the transaction is gone),
     * then runs `afterRollback` in autocommit mode, as another writer would, before the delete fails.
     */
    function rollBackTerminalDeleteThen(afterRollback: () => void): void {
        const realQuery = db.query.bind(db);
        spyOn(db, 'query').mockImplementation(((sql: string) => {
            if(!sql.includes('DELETE FROM outbox WHERE service')) {
                return realQuery(sql);
            }
            return {
                run: () => {
                    db.run('ROLLBACK');
                    afterRollback();
                    throw new Error('delete rolled back');
                },
            };
        }) as typeof db.query);
    }

    function rows(): Row[] {
        return db.query<Row, []>('SELECT * FROM outbox ORDER BY seq').all();
    }

    function seedRaw(dedupeKey: string, json: string, options: { service?: string, priority?: number, nextAttemptAt?: string, expiresAt?: number } = {}): void {
        db.query(`INSERT INTO outbox(service, priority, dedupe_key, next_attempt_at, item, expires_at)
                  VALUES ($service, $priority, $dedupeKey, $nextAttemptAt, $item, $expiresAt)`).run({
            service:       options.service ?? 'discord',
            priority:      options.priority ?? 0,
            dedupeKey,
            nextAttemptAt: options.nextAttemptAt ?? null,
            item:          json,
            expiresAt:     options.expiresAt ?? NOW_SECONDS + DAY_SECONDS,
        });
    }

    test('keeps the legacy expiry utility available on the class', () => {
        expect(OutboxBackend.expiresAt(new Date(NOW + 999), { hours: 1 })).toBe(createEpochSeconds(NOW_SECONDS + 3600));
    });

    test('enqueue stores the whole item with the default 24-hour TTL', async () => {
        const queued = item();
        await backend.enqueue(queued);
        expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
    });

    test('enqueue overwrites the same key in place, independent of other keys and services', async () => {
        const previous = item({ progress: { attemptCount: 0, nextAttemptAt: FUTURE } });
        const other = item({ dedupeKey: 'other-key' });
        await backend.enqueue(previous);
        seedRaw(previous.dedupeKey, '{}', { service: 'other-service' });
        await backend.enqueue(other);
        const replacement = item({ id: OTHER_ITEM_ID, payload: { text: 'replaced' } });
        await backend.enqueue(replacement);
        expect(rows()).toEqual([
            expectedRow(replacement, NOW_SECONDS + DAY_SECONDS),
            { ...expectedRow(previous, NOW_SECONDS + DAY_SECONDS, 2), service: 'other-service', item: '{}', next_attempt_at: null },
            expectedRow(other, NOW_SECONDS + DAY_SECONDS, 3),
        ]);
    });

    test('enqueue updates the deadline and the expiry on a duplicate', async () => {
        await backend.enqueue(item());
        const replacement = item({ progress: { attemptCount: 0, nextAttemptAt: FUTURE } });
        now += 13_000;
        await backend.enqueue(replacement);
        expect(rows()).toEqual([expectedRow(replacement, NOW_SECONDS + DAY_SECONDS + 13)]);
    });

    test('enqueue rejects an invalid item without storing it', async () => {
        await expect(backend.enqueue(item({ id: 'invalid' }))).rejects.toThrow('Invalid UUID');
        expect(rows()).toEqual([]);
    });

    test('enqueue propagates a failed write', async () => {
        db.run("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'write failed'); END");
        await expect(backend.enqueue(item())).rejects.toMatchObject(sqliteFailure('write failed'));
        expect(rows()).toEqual([]);
    });

    test('dequeue reads first in, first out, even for expired rows and reverse-sorted dedupe keys', async () => {
        const first = item({ dedupeKey: 'z-first' });
        const second = item({ dedupeKey: 'a-second' });
        await backend.enqueue(first);
        await backend.enqueue(second);
        now += DAY_SECONDS * 1000;
        expect(await backend.dequeue('discord')).toStrictEqual([read(first), read(second)]);
        expect(rows()).toHaveLength(2);
    });

    describe('rows written by the previous build, with a priority, an epoch and a TTL', () => {
        const older = item({ dedupeKey: 'older' });

        /** Seeds a row as the previous build wrote it. */
        function seedOlder(value: OutboxItem, priority: 0 | 1 | 2): void {
            seedRaw(value.dedupeKey, JSON.stringify({ ...value, priority: PRIORITY_NAMES[priority], epoch: 7, ttl: NOW_SECONDS + 13 }), { priority });
        }

        test('are read in the order of their priority, new rows among the high ones', async () => {
            const low = item({ dedupeKey: 'low' });
            const high = item({ dedupeKey: 'high' });
            const newer = item({ dedupeKey: 'newer' });
            seedOlder(low, 2);
            seedOlder(older, 1);
            seedOlder(high, 0);
            await backend.enqueue(newer);

            expect(await backend.dequeue('discord')).toStrictEqual([read(high), read(newer), read(older, 'medium'), read(low, 'low')]);
            expect(logger.warn).not.toHaveBeenCalled();
        });

        test.each([1, 2] as const)('stay one row in their place, with priority %i, when their progress is recorded', async (priority) => {
            seedOlder(older, priority);

            const [queued] = await backend.dequeue('discord');
            await backend.markSending(queued);

            expect(rows()).toEqual([expectedRow({ ...older, progress: { attemptCount: 0, lastAttemptAt: NOW_ISO, outcome: 'unknown' } }, NOW_SECONDS + DAY_SECONDS, 1, priority)]);
        });

        test('with one dedupe key and two priorities stay two items: each is deleted alone', async () => {
            const medium = item({ id: OTHER_ITEM_ID, dedupeKey: 'older' });
            seedOlder(older, 0);
            seedOlder(medium, 1);

            const [first, second] = await backend.dequeue('discord');
            await backend.acknowledgeDelivered(first);
            expect(rows().map(row => [row.seq, row.priority])).toEqual([[2, 1]]);

            seedOlder(older, 0);
            await backend.markFailed(second, 'permanent', { retryable: false });
            expect(rows().map(row => [row.seq, row.priority])).toEqual([[3, 0]]);
        });

        test('keep the exhausted marker on their own row when the final delete is rolled back', async () => {
            seedOlder(item({ id: OTHER_ITEM_ID, dedupeKey: 'older' }), 0);
            seedOlder(older, 1);
            const [untouched] = rows();
            const [, queued] = await backend.dequeue('discord');
            db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ROLLBACK, 'delete rolled back'); END");

            await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toMatchObject(sqliteFailure('delete rolled back'));

            const progress = { attemptCount: 1, lastError: 'permanent', lastAttemptAt: NOW_ISO, outcome: 'retryable' } as const;
            expect(rows()).toEqual([untouched, expectedRow({ ...older, progress }, NOW_SECONDS + DAY_SECONDS, 2, 1)]);
        });

        test('and new rows can still be read by the previous build after a rollback', async () => {
            const newer = item({ dedupeKey: 'newer' });
            seedOlder(older, 1);
            await backend.enqueue(newer);
            const [, queued] = await backend.dequeue('discord');
            await backend.markSending(queued);

            // Its key came from the item, so the name must also match the column.
            expect(rows().map(row => [row.priority, previousItemSchema.parse(JSON.parse(row.item))])).toStrictEqual([
                [1, { ...older, progress: { attemptCount: 0, lastAttemptAt: NOW_ISO, outcome: 'unknown' }, priority: 'medium', epoch: 0 }],
                [0, { ...newer, priority: 'high', epoch: 0 }],
            ]);
        });
    });

    test('dequeue walks past future rows, counts equality as due, and stops at the requested limit', async () => {
        const due = item({ dedupeKey: 'due', payload: { text: 'ready' }, progress: { attemptCount: 0, nextAttemptAt: NOW_ISO } });
        const onDeferred = mock<(nextAttemptAt: string) => void>();
        seedRaw('first', JSON.stringify(item()), { nextAttemptAt: FUTURE });
        seedRaw('second', JSON.stringify(item()), { nextAttemptAt: LATER });
        seedRaw('malformed', '{}');
        await backend.enqueue(due);
        seedRaw('deferred-after-limit', JSON.stringify(item()), { nextAttemptAt: LATER });
        seedRaw('malformed-after-limit', '{}');
        expect(await backend.dequeue('discord', 1, onDeferred)).toStrictEqual([read(due)]);
        expect(onDeferred.mock.calls).toEqual([[FUTURE], [LATER]]);
        expect(rows().map(row => row.dedupe_key)).toEqual(['first', 'second', 'due', 'deferred-after-limit', 'malformed-after-limit']);
        expect(logger.warn.mock.calls).toEqual([[{
            service: 'discord', dedupeKey: 'malformed', error: expect.any(Error),
        }, 'Deleted malformed outbox item']]);
    });

    test('dequeue cleans up several malformed rows in the order it scanned them', async () => {
        seedRaw('malformed-1', '{}');
        seedRaw('malformed-2', '{}');
        seedRaw('malformed-3', '{}');
        expect(await backend.dequeue('discord')).toStrictEqual([]);
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls.map(([details]) => (details as { dedupeKey: string }).dedupeKey)).toEqual([
            'malformed-1', 'malformed-2', 'malformed-3',
        ]);
    });

    test('dequeue calls onDeferred only after the transaction and malformed cleanup have committed', async () => {
        const deferred = item({ dedupeKey: 'deferred', progress: { attemptCount: 0, nextAttemptAt: FUTURE } });
        seedRaw('malformed', '{}', { nextAttemptAt: LATER });
        await backend.enqueue(deferred);
        const due = item({ dedupeKey: 'due' });
        await backend.enqueue(due);
        const onDeferred = mock((nextAttemptAt: string) => {
            expect(nextAttemptAt).toBe(FUTURE);
            expect(db.inTransaction).toBe(false);
            expect(rows().map(row => row.dedupe_key)).toEqual(['deferred', 'due']);
        });
        expect(await backend.dequeue('discord', 5, onDeferred)).toStrictEqual([read(due)]);
        expect(onDeferred).toHaveBeenCalledTimes(1);
        expect(logger.warn.mock.calls).toEqual([[{
            service: 'discord', dedupeKey: 'malformed', error: expect.any(Error),
        }, 'Deleted malformed outbox item']]);
    });

    test('dequeue tolerates deferred rows when there is no callback and skips other services', async () => {
        await backend.enqueue(item({ progress: { attemptCount: 0, nextAttemptAt: FUTURE } }));
        seedRaw('other', '{}', { service: 'other-service' });
        expect(await backend.dequeue('discord')).toStrictEqual([]);
        expect(rows().map(row => row.dedupe_key)).toEqual(['dedupe-key', 'other']);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('dequeue defaults to ten results and does not scan with a zero limit', async () => {
        const due = item();
        const serialized = JSON.stringify(due);
        for(let index = 0; index < 11; index++) {
            seedRaw(`key-${index}`, serialized);
        }
        expect(await backend.dequeue('discord')).toStrictEqual(Array.from({ length: 10 }, () => read(due)));
        expect(await backend.dequeue('discord', 0)).toStrictEqual([]);
    });

    test('dequeue restores a legacy attempt count and retains opaque Discord fields and completion', async () => {
        const embed = { title: 'title', futureDiscordField: { key: 1 } };
        const queued = item({
            payload:    { text: 'message', embeds: [embed] },
            completion: { kind: 'email_approval_card', draftUid: 7 },
        });
        seedRaw(queued.dedupeKey, JSON.stringify({ ...queued, progress: {} }));
        expect(await backend.dequeue('discord')).toStrictEqual([read(queued)]);
    });

    test('dequeue still reads an approval card that an older version queued, with its edit count and the card it replaced', async () => {
        const queued = item({ type: 'email_approval', completion: { kind: 'email_approval_card', draftUid: 7 } });
        const stored = { ...queued, completion: { ...queued.completion, edits: 2, previousCard: { channelId: 'admin-ch', messageId: 'card-1', draftUid: 6 } } };
        seedRaw(queued.dedupeKey, JSON.stringify(stored));
        expect(await backend.dequeue('discord')).toStrictEqual([read(queued)]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('dequeue logs a failed malformed-row delete and keeps other valid items when SQLite only aborts the statement', async () => {
        seedRaw('malformed', '[]');
        const due = item();
        await backend.enqueue(due);
        db.run("CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT, 'cleanup refused'); END");
        expect(await backend.dequeue('discord')).toStrictEqual([read(due)]);
        expect(rows().map(row => row.dedupe_key)).toEqual(['malformed', due.dedupeKey]);
        expect(logger.error.mock.calls).toEqual([[{
            service: 'discord', dedupeKey: 'malformed', error: expect.any(SQLiteError),
        }, 'Failed to delete malformed outbox item']]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('dequeue rolls back all cleanup and does not call observers if SQLite aborts the whole transaction', async () => {
        seedRaw('first', '{}');
        seedRaw('second', '[]');
        await backend.enqueue(item({ progress: { attemptCount: 0, nextAttemptAt: FUTURE } }));
        const onDeferred = mock();
        db.run(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON outbox WHEN OLD.dedupe_key = 'second'
                BEGIN SELECT RAISE(ROLLBACK, 'cleanup rolled back'); END`);
        await expect(backend.dequeue('discord', 5, onDeferred)).rejects.toMatchObject(sqliteFailure('cleanup rolled back'));
        expect(rows().map(row => row.dedupe_key)).toEqual(['first', 'second', 'dedupe-key']);
        expect(onDeferred.mock.calls).toEqual([]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('enqueue stores the dedupe key verbatim, keeping its case', async () => {
        const queued = item({ dedupeKey: 'Mixed-CASE-Key' });
        await backend.enqueue(queued);
        expect(rows().map(row => row.dedupe_key)).toEqual(['Mixed-CASE-Key']);
        expect(await backend.dequeue('discord')).toStrictEqual([read(queued)]);
    });

    test('dequeue reads a stored item whose JSON spans several lines', async () => {
        const queued = item({ dedupeKey: 'pretty' });
        seedRaw('pretty', JSON.stringify(outboxItemSchema.parse(queued), null, 2));
        expect(await backend.dequeue('discord')).toStrictEqual([read(queued)]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('dequeue removes an empty stored string as unparseable JSON, not as the JSON value null', async () => {
        db.run('PRAGMA ignore_check_constraints = ON');
        seedRaw('empty', '');
        expect(await backend.dequeue('discord')).toStrictEqual([]);
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls).toEqual([[{
            service: 'discord', dedupeKey: 'empty', error: expect.any(SyntaxError),
        }, 'Deleted malformed outbox item']]);
    });

    test('acknowledgeDelivered of an item with no dedupe key deletes nothing, not the row with the empty key', async () => {
        const emptyKey = item({ dedupeKey: '' });
        await backend.enqueue(emptyKey);
        await backend.acknowledgeDelivered({ ...emptyKey, dedupeKey: undefined as unknown as string });
        expect(rows()).toHaveLength(1);
    });

    test('dequeue removes a stored string that cannot be parsed by JavaScript', async () => {
        db.run('PRAGMA ignore_check_constraints = ON');
        seedRaw('invalid-json', '{');
        expect(await backend.dequeue('discord')).toStrictEqual([]);
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls).toEqual([[{
            service: 'discord', dedupeKey: 'invalid-json', error: expect.any(SyntaxError),
        }, 'Deleted malformed outbox item']]);
    });

    const rewrites: {
        name:     string
        run:      (backend: OutboxBackend, value: OutboxItem) => Promise<void>
        progress: OutboxItem['progress']
    }[] = [
        {
            name:     'markPendingDiscard',
            run:      async (store, value) => store.markPendingDiscard(value, 'permanent_error', LATER),
            progress: { ...REPLAY_PROGRESS, pendingDiscard: 'permanent_error', nextAttemptAt: LATER },
        },
        {
            name:     'markSending',
            run:      async (store, value) => store.markSending(value),
            progress: { ...REPLAY_PROGRESS, outcome: 'unknown', lastAttemptAt: FUTURE },
        },
        {
            name:     'markUnknown',
            run:      async (store, value) => store.markUnknown(value, 'indeterminate', LATER),
            progress: { ...REPLAY_PROGRESS, attemptCount: 3, lastError: 'indeterminate', lastAttemptAt: FUTURE, nextAttemptAt: LATER },
        },
        {
            name:     'retryable markFailed',
            run:      async (store, value) => store.markFailed(value, 'failed', { retryable: true, nextAttemptAt: LATER }),
            progress: { ...REPLAY_PROGRESS, attemptCount: 3, lastError: 'failed', lastAttemptAt: FUTURE, nextAttemptAt: LATER },
        },
    ];

    describe.each(rewrites)('$name', ({ run, progress }) => {
        test('updates progress in place and renews the expiry', async () => {
            const queued = item({ progress: REPLAY_PROGRESS, completion: { kind: 'email_approval_card', draftUid: 7 } });
            await backend.enqueue(queued);
            now += 1000;
            await run(backend, queued);
            expect(rows()).toEqual([expectedRow({ ...queued, progress }, NOW_SECONDS + DAY_SECONDS + 1)]);
        });

        test('recreates a row missing after acknowledgement and returns normally', async () => {
            const queued = item({ progress: REPLAY_PROGRESS });
            await backend.enqueue(queued);
            await backend.acknowledgeDelivered(queued);
            now += 1000;
            await run(backend, queued);
            expect(rows()).toEqual([expectedRow({ ...queued, progress }, NOW_SECONDS + DAY_SECONDS + 1, 2)]);
        });

        test('propagates a failed rewrite', async () => {
            const queued = item({ progress: REPLAY_PROGRESS });
            await backend.enqueue(queued);
            now += 1000;
            db.run("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'rewrite failed'); END");
            await expect(run(backend, queued)).rejects.toMatchObject(sqliteFailure('rewrite failed'));
            expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
        });
    });

    test('retryable markFailed without a deadline clears it and defaults the outcome', async () => {
        const queued = item({ progress: { attemptCount: 1, nextAttemptAt: FUTURE } });
        await backend.enqueue(queued);
        await backend.markFailed(queued, 'try again', { retryable: true });
        const progress = { attemptCount: 2, lastError: 'try again', lastAttemptAt: NOW_ISO, outcome: 'retryable' } as const;
        expect(rows()).toEqual([expectedRow({ ...queued, progress }, NOW_SECONDS + DAY_SECONDS)]);
        expect(await backend.dequeue('discord')).toStrictEqual([read({ ...queued, progress })]);
    });

    test.each([undefined, 'retryable'] as const)('markSending marks a row with outcome %s as uncertain and leaves the item in memory as it was', async (outcome) => {
        const queued = item({ progress: { attemptCount: 1, outcome, lastError: 'earlier' } });
        await backend.enqueue(queued);
        await backend.markSending(queued);
        const progress = { attemptCount: 1, outcome: 'unknown', lastError: 'earlier', lastAttemptAt: NOW_ISO } as const;
        expect(rows()).toEqual([expectedRow({ ...queued, progress }, NOW_SECONDS + DAY_SECONDS)]);
        expect(queued.progress).toEqual({ attemptCount: 1, outcome, lastError: 'earlier' });
    });

    test('markUnknown replaces a retryable outcome and preserves a decided discard', async () => {
        const queued = item({ progress: { ...REPLAY_PROGRESS, outcome: 'retryable', pendingDiscard: 'permanent_error' } });
        await backend.enqueue(queued);
        await backend.markUnknown(queued, 'unknown result', LATER);
        const progress = {
            ...REPLAY_PROGRESS, pendingDiscard: 'permanent_error', attemptCount: 3, lastError: 'unknown result', lastAttemptAt: NOW_ISO, nextAttemptAt: LATER,
        } as const;
        expect(rows()).toEqual([expectedRow({ ...queued, progress }, NOW_SECONDS + DAY_SECONDS)]);
    });

    test('terminal markFailed deletes and logs the incremented attempt count, even on a missing row', async () => {
        const queued = item();
        await backend.enqueue(queued);
        await backend.markFailed(queued, 'permanent', { retryable: false });
        await backend.markFailed(queued, 'missing', { retryable: false });
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls).toEqual(Array.from({ length: 2 }, () => [{
            service: 'discord', itemId: ITEM_ID, reason: 'permanent_error', attemptCount: 1,
        }, 'Discarded outbox item']));
    });

    test('terminal markFailed persists an exhausted row before rethrowing a failed delete', async () => {
        const queued = item({ progress: { ...REPLAY_PROGRESS, attemptCount: 9 } });
        await backend.enqueue(queued);
        db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT, 'delete refused'); END");
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toMatchObject(sqliteFailure('delete refused'));
        const { nextAttemptAt: _previousDeadline, ...progress } = queued.progress;
        expect(rows()).toEqual([expectedRow({
            ...queued,
            progress: { ...progress, attemptCount: 10, lastError: 'permanent', lastAttemptAt: NOW_ISO },
        }, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('terminal markFailed propagates the marker write error if the fallback also fails', async () => {
        const queued = item();
        await backend.enqueue(queued);
        db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT, 'delete refused'); END");
        db.run("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'marker refused'); END");
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toMatchObject(sqliteFailure('marker refused'));
        expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.warn.mock.calls).toEqual([]);
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    test('terminal markFailed does not run a fallback write inside a transaction SQLite rolled back itself, and commits the marker afterwards', async () => {
        const queued = item({ progress: { ...REPLAY_PROGRESS, attemptCount: 9 } });
        await backend.enqueue(queued);
        db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ROLLBACK, 'delete rolled back'); END");
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toMatchObject(sqliteFailure('delete rolled back'));
        const { nextAttemptAt: _previousDeadline, ...progress } = queued.progress;
        expect(rows()).toEqual([expectedRow({
            ...queued,
            progress: { ...progress, attemptCount: 10, lastError: 'permanent', lastAttemptAt: NOW_ISO },
        }, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.warn.mock.calls).toEqual([]);
        expect(logger.error.mock.calls).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    test('terminal markFailed does not recreate a row another writer deleted after the rollback', async () => {
        const queued = item();
        await backend.enqueue(queued);
        rollBackTerminalDeleteThen(() => {
            db.run('DELETE FROM outbox');
        });
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toThrow('delete rolled back');
        expect(rows()).toEqual([]);
        expect(logger.error.mock.calls).toEqual([]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('terminal markFailed leaves a replacement row (a new queue position) alone after the rollback', async () => {
        const queued = item();
        const replacement = item({ id: OTHER_ITEM_ID, payload: { text: 'replaced' } });
        await backend.enqueue(queued);
        rollBackTerminalDeleteThen(() => {
            db.run('DELETE FROM outbox');
            seedRaw(replacement.dedupeKey, expectedRow(replacement, NOW_SECONDS + DAY_SECONDS).item);
        });
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toThrow('delete rolled back');
        expect(rows()).toEqual([expectedRow(replacement, NOW_SECONDS + DAY_SECONDS, 2)]);
        expect(logger.error.mock.calls).toEqual([]);
    });

    test('terminal markFailed rethrows the original delete error and logs when the exhausted marker write also fails', async () => {
        const queued = item();
        await backend.enqueue(queued);
        db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ROLLBACK, 'delete rolled back'); END");
        db.run("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON outbox BEGIN SELECT RAISE(ABORT, 'marker refused'); END");
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toMatchObject(sqliteFailure('delete rolled back'));
        expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.error.mock.calls).toEqual([[
            { service: 'discord', itemId: ITEM_ID, error: expect.objectContaining(sqliteFailure('marker refused')) },
            'Failed to record the exhausted outbox marker after a failed delete',
        ]]);
        expect(logger.warn.mock.calls).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    test('terminal markFailed inside an open transaction is refused without a marker attempt', async () => {
        const queued = item();
        await backend.enqueue(queued);
        db.run('BEGIN');
        await expect(backend.markFailed(queued, 'permanent', { retryable: false })).rejects.toBeInstanceOf(InvariantViolationError);
        expect(db.inTransaction).toBe(true);
        db.run('ROLLBACK');
        expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.error.mock.calls).toEqual([]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('acknowledgeDelivered deletes only the matching key and missing rows are a no-op', async () => {
        const queued = item();
        const otherKey = item({ dedupeKey: 'other-key' });
        seedRaw(queued.dedupeKey, '{}', { service: 'other-service' });
        await backend.enqueue(queued);
        await backend.enqueue(otherKey);
        await backend.acknowledgeDelivered(queued);
        await backend.acknowledgeDelivered(queued);
        expect(rows()).toEqual([
            { ...expectedRow(queued, NOW_SECONDS + DAY_SECONDS), service: 'other-service', item: '{}' },
            expectedRow(otherKey, NOW_SECONDS + DAY_SECONDS, 3),
        ]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('discard deletes and logs the supplied reason; discarding a missing row has the same observable result', async () => {
        const queued = item({ progress: REPLAY_PROGRESS });
        await backend.enqueue(queued);
        await backend.discard(queued, 'reply_target_deleted');
        await backend.discard(queued, 'card_target_gone');
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls).toEqual(['reply_target_deleted', 'card_target_gone'].map(reason => [{
            itemId: ITEM_ID, service: 'discord', reason, attemptCount: 2,
        }, 'Discarded outbox item']));
    });

    test('acknowledgeDelivered and discard propagate delete failures without claiming success', async () => {
        const queued = item();
        await backend.enqueue(queued);
        db.run("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT, 'delete refused'); END");
        await expect(backend.acknowledgeDelivered(queued)).rejects.toMatchObject(sqliteFailure('delete refused'));
        await expect(backend.discard(queued, 'classified_abandon')).rejects.toMatchObject(sqliteFailure('delete refused'));
        expect(rows()).toEqual([expectedRow(queued, NOW_SECONDS + DAY_SECONDS)]);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('deleteExpired synchronously deletes through equality and logs each committed deletion', async () => {
        const equal = item();
        const unexpired = item({ dedupeKey: 'unexpired' });
        await backend.enqueue(equal);
        now += 1000;
        await backend.enqueue(unexpired);
        seedRaw('another-service', JSON.stringify({ id: OTHER_ITEM_ID, type: 'perch_output' }), {
            service: 'other-service', expiresAt: NOW_SECONDS - 1,
        });
        logger.warn.mockImplementation(() => {
            expect(db.inTransaction).toBe(false);
            expect(rows()).toEqual([expectedRow(unexpired, EXPIRY + 1, 2)]);
        });
        const hook: DeleteExpiredOutbox = nowSeconds => backend.deleteExpired(nowSeconds);
        expect(hook(EXPIRY)).toBe(2);
        expect(hook(EXPIRY)).toBe(0);
        expect(rows()).toEqual([expectedRow(unexpired, EXPIRY + 1, 2)]);
        expect(logger.warn.mock.calls).toHaveLength(2);
        expect(logger.warn.mock.calls).toContainEqual([{
            service: 'discord', dedupeKey: equal.dedupeKey, itemId: ITEM_ID, itemType: 'agent_response', reason: 'expired',
        }, 'Expired outbox item']);
        expect(logger.warn.mock.calls).toContainEqual([{
            service: 'other-service', dedupeKey: 'another-service', itemId: OTHER_ITEM_ID, itemType: 'perch_output', reason: 'expired',
        }, 'Expired outbox item']);
    });

    test('deleteExpired propagates a deletion error without removing rows or logging success', () => {
        seedRaw('first', '{}', { expiresAt: NOW_SECONDS });
        seedRaw('second', '[]', { expiresAt: NOW_SECONDS });
        db.run(`CREATE TEMP TRIGGER fail_expiry BEFORE DELETE ON outbox WHEN OLD.dedupe_key = 'second'
                BEGIN SELECT RAISE(ABORT, 'expiry refused'); END`);
        expect(() => backend.deleteExpired(EXPIRY)).toThrow('expiry refused');
        expect(rows().map(row => row.dedupe_key)).toEqual(['first', 'second']);
        expect(logger.warn.mock.calls).toEqual([]);
    });

    test('deleteExpired offers each expired item to the reporter, whose answer decides the row', async () => {
        const own = item({ dedupeKey: 'own' });
        const refused = item({ dedupeKey: 'refused', id: OTHER_ITEM_ID });
        const silent = item({ dedupeKey: 'silent', type: 'email_approval' });
        const unexpired = item({ dedupeKey: 'unexpired' });
        await backend.enqueue(refused);
        seedRaw('malformed', JSON.stringify({ id: ITEM_ID, type: 'agent_response' }), { expiresAt: NOW_SECONDS });
        await backend.enqueue(own);
        await backend.enqueue(silent);
        now += 1000;
        await backend.enqueue(unexpired);
        const report = mock<OutboxDiscardReporter>((offered) => {
            expect(db.inTransaction).toBe(false);
            if(offered.dedupeKey === 'own') {
                db.run("DELETE FROM outbox WHERE dedupe_key = 'own'");
                return 'discarded';
            }
            return offered.dedupeKey !== 'refused';
        });
        backend.reportExpiredTo(report);

        expect(backend.deleteExpired(EXPIRY)).toBe(3);

        expect(report.mock.calls).toEqual([[read(refused), 'expired'], [read(own), 'expired'], [read(silent), 'expired']]);
        expect(rows().map(row => row.dedupe_key)).toEqual(['refused', 'unexpired']);
        expect(logger.warn.mock.calls).toEqual([
            [{ service: 'discord', dedupeKey: 'malformed', itemId: ITEM_ID, itemType: 'agent_response', reason: 'expired' }, 'Expired outbox item'],
            [{ service: 'discord', dedupeKey: 'silent', itemId: ITEM_ID, itemType: 'email_approval', reason: 'expired' }, 'Expired outbox item'],
        ]);
    });

    test('deleteExpired reports a discard already decided on with its own reason', async () => {
        const pending = item({ type: 'email_approval',  progress: { attemptCount: 1, pendingDiscard: 'reply_target_deleted' } });
        await backend.enqueue(pending);
        const report = mock<OutboxDiscardReporter>(() => false);
        backend.reportExpiredTo(report);

        expect(backend.deleteExpired(EXPIRY)).toBe(0);

        expect(report.mock.calls).toEqual([[read(pending), 'reply_target_deleted']]);
    });

    test('a reporter that throws keeps its row and does not stop the pass', async () => {
        await backend.enqueue(item({ dedupeKey: 'throws' }));
        await backend.enqueue(item({ dedupeKey: 'next', id: OTHER_ITEM_ID }));
        const error = new Error('cannot describe');
        backend.reportExpiredTo(({ dedupeKey }) => {
            if(dedupeKey === 'throws') {
                throw error;
            }
            return true;
        });

        expect(backend.deleteExpired(EXPIRY)).toBe(1);

        expect(rows().map(row => row.dedupe_key)).toEqual(['throws']);
        expect(logger.error.mock.calls).toEqual([[{ service: 'discord', itemId: ITEM_ID, error }, 'Failed to report expired outbox item; keeping it for the next pass']]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    test('deleteExpired leaves a dequeued batch alone until it ends, whatever its type', async () => {
        const batch = [item({ dedupeKey: 'own' }), item({ dedupeKey: 'card', id: OTHER_ITEM_ID, type: 'email_approval' })];
        await backend.enqueue(batch[0]);
        await backend.enqueue(batch[1]);
        const report = mock<OutboxDiscardReporter>(() => true);
        backend.reportExpiredTo(report);
        expect(await backend.dequeue('discord')).toEqual(batch.map(queued => read(queued)));

        expect(backend.deleteExpired(EXPIRY)).toBe(0);
        expect(report).not.toHaveBeenCalled();
        backend.endBatch([batch[0]]);
        expect(backend.deleteExpired(EXPIRY)).toBe(1);
        expect(rows().map(row => row.dedupe_key)).toEqual(['card']);
        backend.endBatch(batch);
        expect(backend.deleteExpired(EXPIRY)).toBe(1);
        expect(rows()).toEqual([]);
    });

    test('a dequeue that fails holds nothing back from expiry', async () => {
        await backend.enqueue(item({ dedupeKey: 'deferred', progress: { attemptCount: 1, nextAttemptAt: FUTURE } }));
        await backend.enqueue(item());
        const refusal = new Error('cannot arm');
        await expect(backend.dequeue('discord', 10, () => {
            throw refusal;
        })).rejects.toBe(refusal);

        expect(backend.deleteExpired(EXPIRY)).toBe(2);
    });

    test('deleteExpired still logs row identity if item fields are unavailable', () => {
        seedRaw('malformed', JSON.stringify({ id: ITEM_ID, type: 'not-a-kind' }), { expiresAt: NOW_SECONDS });
        db.run('PRAGMA ignore_check_constraints = ON');
        seedRaw('invalid-json', '{', { expiresAt: NOW_SECONDS });
        expect(backend.deleteExpired(EXPIRY)).toBe(2);
        expect(rows()).toEqual([]);
        expect(logger.warn.mock.calls).toHaveLength(2);
        expect(logger.warn.mock.calls).toContainEqual([{
            service: 'discord', dedupeKey: 'malformed', itemId: ITEM_ID, itemType: undefined, reason: 'expired',
        }, 'Expired outbox item']);
        expect(logger.warn.mock.calls).toContainEqual([{
            service: 'discord', dedupeKey: 'invalid-json', itemId: undefined, itemType: undefined, reason: 'expired',
        }, 'Expired outbox item']);
    });
});

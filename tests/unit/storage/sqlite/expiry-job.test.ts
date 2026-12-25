import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { ConfigValidationError, InvariantViolationError } from '@/errors';
import { createEpochSeconds, type EpochSeconds } from '@/storage/expiry';
import {
    EXPIRING_TABLES,
    EXPIRY_INTERVAL_MS,
    createExpiryJob,
    type DeleteExpiredApprovedActions,
    type DeleteExpiredOutbox,
    type DeleteMemoryVectors,
    type ExpiringTable,
    type ExpiryJob,
    type ExpiryJobOptions
} from '@/storage/sqlite/expiry-job';

const NOW_SECONDS = 1_700_000_000;
/** A fractional second past NOW_SECONDS, so the job must floor. */
const NOW_MS = NOW_SECONDS * 1000 + 999;
const ISO = '2026-12-02T00:00:00.000Z';

/** Expiries per row: before now, exactly now, one second after now. */
const EXPIRIES = [NOW_SECONDS - 10, NOW_SECONDS, NOW_SECONDS + 1];

function seed(db: Database): void {
    for(const [i, expiresAt] of EXPIRIES.entries()) {
        db.run("INSERT INTO session_journal (role, at, type, entry, expires_at) VALUES ('conversation', ?, 't', '{}', ?)", [ISO, expiresAt]);
        db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('discord', 0, ?, '{}', ?)", [`k${i}`, expiresAt]);
        db.run("INSERT INTO allowlist_sagas (id, state, saga, created_at, updated_at, expires_at) VALUES (?, 'completed', '{}', ?, ?, ?)", [`s${i}`, ISO, ISO, expiresAt]);
        db.run("INSERT INTO approved_actions (id, state, type, params, approval_channel_id, approval_message_id, created_at, updated_at, expires_at) VALUES (?, 'approved', 'email', '{}', 'c', 'm', ?, ?, ?)",
            [`a${i}`, ISO, ISO, expiresAt]);
        db.run('INSERT INTO approved_action_admin_pings (action_id, expires_at) VALUES (?, ?)', [`a${i}`, expiresAt]);
        db.run("INSERT INTO bsky_rejections (uuid, rejected_at, rejection, expires_at) VALUES (?, ?, '{}', ?)", [`u${i}`, ISO, expiresAt]);
        db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at) VALUES (?, 'c', 't', 'h', ?, ?, ?)", [`/events/e${i}`, ISO, ISO, expiresAt]);
    }
    db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at) VALUES ('/identity/forever', 'c', 't', 'h', ?, ?, NULL)", [ISO, ISO]);
    db.run("INSERT INTO memory_tags (tag, memory_id) SELECT 'tag', id FROM memories");
}

function expiriesOf(db: Database, table: ExpiringTable): (number | null)[] {
    return db.query<{ expires_at: number | null }, []>(`SELECT expires_at FROM ${table} ORDER BY expires_at`).all().map(row => row.expires_at);
}

function count(db: Database, table: string): number {
    return (db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function makeLogger(): ExpiryJobOptions['logger'] & { info: ReturnType<typeof mock>, error: ReturnType<typeof mock> } {
    return { info: mock(() => undefined), error: mock(() => undefined) };
}

const SKIPPED_TABLE_MESSAGE = 'Expiry job could not delete expired rows; continuing with the other tables';

describe('createExpiryJob', () => {
    let db: Database;
    let job: ExpiryJob | undefined;

    /** Stands in for the outbox backend: deletes the expired outbox rows itself. */
    function deleteExpiredOutbox(nowSeconds: EpochSeconds): number {
        return db.run('DELETE FROM outbox WHERE expires_at <= ?', [nowSeconds]).changes;
    }

    beforeEach(() => {
        db = createTestDatabase();
        seed(db);
    });

    afterEach(() => {
        job?.stop();
        job = undefined;
        jest.useRealTimers();
        jest.restoreAllMocks();
        db.close();
    });

    test('visits every expiring table, hourly', () => {
        expect(EXPIRING_TABLES).toEqual(['session_journal', 'outbox', 'allowlist_sagas', 'approved_actions', 'approved_action_admin_pings', 'bsky_rejections', 'memories']);
        expect(EXPIRY_INTERVAL_MS).toBe(3_600_000);
    });

    test('deletes exactly the rows with expires_at <= now, in every table, and keeps memories without an expiry', () => {
        const logger = makeLogger();
        job = createExpiryJob({ db, now: () => NOW_MS, hooks: { deleteExpiredOutbox }, logger });
        const result = job.runOnce();
        const deleted = Object.fromEntries(EXPIRING_TABLES.map(table => [table, 2]));
        expect(result).toEqual({ deleted, failed: [] });
        for(const table of EXPIRING_TABLES.filter(name => name !== 'memories')) {
            expect({ table, left: expiriesOf(db, table) }).toEqual({ table, left: [NOW_SECONDS + 1] });
        }
        expect(expiriesOf(db, 'memories')).toEqual([null, NOW_SECONDS + 1]);
        expect(count(db, 'memory_tags')).toBe(2);
        expect(logger.info.mock.calls).toEqual([[{ deleted, failed: [], nowSeconds: NOW_SECONDS, msg: 'Expiry pass complete' }]]);
        expect(logger.error).not.toHaveBeenCalled();
    });

    test('visits only the tables it is given', () => {
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['bsky_rejections'], logger: makeLogger() });
        expect(job.runOnce()).toEqual({ deleted: { bsky_rejections: 2 }, failed: [] });
        expect(count(db, 'session_journal')).toBe(3);
    });

    test('runs its own delete in an immediate transaction', () => {
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['bsky_rejections'], logger: makeLogger() });
        const run = spyOn(db, 'run');
        job.runOnce();
        expect(run.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['DELETE FROM bsky_rejections WHERE expires_at <= ?', [NOW_SECONDS]], ['COMMIT']]);
    });

    test('requires deleteExpiredOutbox when its tables include the outbox', () => {
        let caught: unknown;
        try {
            createExpiryJob({ db, now: () => NOW_MS, logger: makeLogger() });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(ConfigValidationError);
        expect((caught as ConfigValidationError).message).toStartWith('Expiry job options: ');
        expect((caught as ConfigValidationError).context.validationErrors).toEqual([{
            path:    'hooks.deleteExpiredOutbox',
            message: 'required when the tables include outbox: expired outbox items are deleted through the outbox backend, which logs each one',
        }]);
        expect(() => createExpiryJob({ db, now: () => NOW_MS, tables: ['outbox'], hooks: {}, logger: makeLogger() })).toThrow(ConfigValidationError);
        expect(count(db, 'outbox')).toBe(3);
    });

    test('passes the expired memory ids to deleteMemoryVectors inside the transaction, before the delete', () => {
        const expiredIds = db.query<{ id: number }, []>('SELECT id FROM memories WHERE expires_at <= 1700000000 ORDER BY id').all().map(row => row.id);
        const seen: unknown[] = [];
        const deleteMemoryVectors = mock((target: Database, ids: readonly number[]): undefined => {
            seen.push({ same: target === db, inTransaction: target.inTransaction, ids, memories: count(target, 'memories') });
        });
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['memories'], hooks: { deleteMemoryVectors }, logger: makeLogger() });
        expect(job.runOnce().deleted).toEqual({ memories: 2 });
        expect(seen).toEqual([{ same: true, inTransaction: true, ids: expiredIds, memories: 4 }]);
        expect(expiredIds).toHaveLength(2);
    });

    test('calls deleteMemoryVectors when exactly one memory has expired', () => {
        const [firstId] = db.query<{ id: number }, []>('SELECT id FROM memories WHERE expires_at <= 1699999990 ORDER BY id').all().map(row => row.id);
        const deleteMemoryVectors = mock((_target: Database, _ids: readonly number[]) => undefined);
        job = createExpiryJob({ db, now: () => (NOW_SECONDS - 10) * 1000, tables: ['memories'], hooks: { deleteMemoryVectors }, logger: makeLogger() });
        expect(job.runOnce().deleted).toEqual({ memories: 1 });
        expect(deleteMemoryVectors.mock.calls).toEqual([[db, [firstId]]]);
    });

    test('does not call deleteMemoryVectors when no memory has expired', () => {
        const deleteMemoryVectors = mock(() => undefined);
        job = createExpiryJob({ db, now: () => (NOW_SECONDS - 100) * 1000, tables: ['memories'], hooks: { deleteMemoryVectors }, logger: makeLogger() });
        expect(job.runOnce().deleted).toEqual({ memories: 0 });
        expect(deleteMemoryVectors).not.toHaveBeenCalled();
    });

    test('a failing deleteMemoryVectors rolls the memory delete back', () => {
        const failure = new RangeError('vec0 unavailable');
        const logger = makeLogger();
        job = createExpiryJob({
            db,
            now:    () => NOW_MS,
            tables: ['memories', 'bsky_rejections'],
            hooks:  {
                deleteMemoryVectors: () => {
                    throw failure;
                },
            },
            logger,
        });
        expect(job.runOnce()).toEqual({ deleted: { bsky_rejections: 2 }, failed: ['memories'] });
        expect(count(db, 'memories')).toBe(4);
        expect(db.inTransaction).toBe(false);
        expect(logger.error.mock.calls).toEqual([[{ error: failure, table: 'memories', msg: SKIPPED_TABLE_MESSAGE }]]);
    });

    test('the vector delete and the memory delete commit together or not at all', () => {
        db.run('CREATE TABLE vector_sentinel (memory_id INTEGER) STRICT');
        db.run('INSERT INTO vector_sentinel SELECT id FROM memories');
        db.run("CREATE TRIGGER refuse_memory_delete BEFORE DELETE ON memories BEGIN SELECT RAISE(ABORT, 'memory delete refused'); END");
        const deleteMemoryVectors: DeleteMemoryVectors = (target, ids) => {
            target.run(`DELETE FROM vector_sentinel WHERE memory_id IN (${ids.join(', ')})`);
        };
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['memories'], hooks: { deleteMemoryVectors }, logger: makeLogger() });
        expect(job.runOnce()).toEqual({ deleted: {}, failed: ['memories'] });
        expect(count(db, 'vector_sentinel')).toBe(4);
        expect(count(db, 'memories')).toBe(4);
    });

    test('a deleteMemoryVectors that returns a thenable is refused before the memory delete, and rolls back', () => {
        db.run('CREATE TABLE vector_sentinel (memory_id INTEGER) STRICT');
        db.run('INSERT INTO vector_sentinel SELECT id FROM memories');
        const deleteThenReturnThenable = (target: Database): PromiseLike<void> => {
            target.run('DELETE FROM vector_sentinel');
            // eslint-disable-next-line unicorn/no-thenable -- deliberately a bare thenable: the refusal must not depend on instanceof Promise
            return { then: () => undefined } as unknown as PromiseLike<void>; // double cast: a bare thenable stands in for a promise
        };
        const logger = makeLogger();
        // @ts-expect-error -- the hook must be synchronous; a promise-returning one is a type error.
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['memories'], hooks: { deleteMemoryVectors: deleteThenReturnThenable }, logger });
        expect(job.runOnce()).toEqual({ deleted: {}, failed: ['memories'] });
        expect(count(db, 'vector_sentinel')).toBe(4);
        expect(count(db, 'memories')).toBe(4);
        const [[logged]] = logger.error.mock.calls as [[{ error: unknown }]];
        expect(logged.error).toBeInstanceOf(InvariantViolationError);
        expect((logged.error as InvariantViolationError).message).toBe('Invariant violated in expiry job: deleteMemoryVectors returned a promise; it must be synchronous');
    });

    test('uses deleteExpiredOutbox for the outbox', () => {
        const outboxHook = mock((_nowSeconds: number) => 5);
        job = createExpiryJob({ db, now: () => NOW_MS, hooks: { deleteExpiredOutbox: outboxHook }, logger: makeLogger() });
        const result = job.runOnce();
        expect(result.deleted.outbox).toBe(5);
        expect(result.deleted.bsky_rejections).toBe(2);
        expect(outboxHook.mock.calls).toEqual([[createEpochSeconds(NOW_SECONDS)]]);
        expect(count(db, 'outbox')).toBe(3);
    });

    test('a deleteExpiredOutbox that returns a promise is logged as failed, and the other tables are still pruned', async () => {
        const pending = Promise.resolve(2);
        // @ts-expect-error -- the hook must return its count synchronously; an async one is a type error.
        const asyncOutboxHook: DeleteExpiredOutbox = () => pending;
        const logger = makeLogger();
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['outbox', 'bsky_rejections'], hooks: { deleteExpiredOutbox: asyncOutboxHook }, logger });
        expect(job.runOnce()).toEqual({ deleted: { bsky_rejections: 2 }, failed: ['outbox'] });
        await pending;
        const [[logged]] = logger.error.mock.calls as [[{ error: unknown, table: string }]];
        expect(logged.table).toBe('outbox');
        expect((logged.error as InvariantViolationError).message).toBe('Invariant violated in expiry job: deleteExpiredOutbox returned a promise; it must be synchronous');
    });

    test('uses deleteExpiredApprovedActions for the approved actions, and keeps the admin ping of each action it keeps', () => {
        const keepFirst = mock((nowSeconds: EpochSeconds) => db.run("DELETE FROM approved_actions WHERE expires_at <= ? AND id <> 'a0'", [nowSeconds]).changes);
        job = createExpiryJob({
            db,
            now:    () => NOW_MS,
            tables: ['approved_actions', 'approved_action_admin_pings'],
            hooks:  { deleteExpiredApprovedActions: keepFirst },
            logger: makeLogger(),
        });
        expect(job.runOnce()).toEqual({ deleted: { approved_actions: 1, approved_action_admin_pings: 1 }, failed: [] });
        expect(keepFirst.mock.calls).toEqual([[createEpochSeconds(NOW_SECONDS)]]);
        expect(db.query('SELECT action_id FROM approved_action_admin_pings ORDER BY action_id').values()).toEqual([['a0'], ['a2']]);
    });

    test('a deleteExpiredApprovedActions that returns a promise is logged as failed', async () => {
        const pending = Promise.resolve(2);
        // @ts-expect-error -- the hook must return its count synchronously; an async one is a type error.
        const asyncHook: DeleteExpiredApprovedActions = () => pending;
        const logger = makeLogger();
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['approved_actions'], hooks: { deleteExpiredApprovedActions: asyncHook }, logger });
        expect(job.runOnce()).toEqual({ deleted: {}, failed: ['approved_actions'] });
        await pending;
        const [[logged]] = logger.error.mock.calls as [[{ error: unknown }]];
        expect((logged.error as InvariantViolationError).message).toBe('Invariant violated in expiry job: deleteExpiredApprovedActions returned a promise; it must be synchronous');
    });

    test('a failing table is logged and the other tables are still pruned', () => {
        db.run('DROP TABLE bsky_rejections');
        const logger = makeLogger();
        job = createExpiryJob({ db, now: () => NOW_MS, hooks: { deleteExpiredOutbox }, logger });
        const result = job.runOnce();
        expect(result.failed).toEqual(['bsky_rejections']);
        expect(result.deleted).toEqual({ session_journal: 2, outbox: 2, allowlist_sagas: 2, approved_actions: 2, approved_action_admin_pings: 2, memories: 2 });
        expect(logger.error.mock.calls).toEqual([[{
            error: expect.objectContaining({ message: 'no such table: bsky_rejections' }),
            table: 'bsky_rejections',
            msg:   SKIPPED_TABLE_MESSAGE,
        }]]);
        expect(db.inTransaction).toBe(false);
    });

    test('lists the failed tables in the order the pass visited them', () => {
        db.run('DROP TABLE session_journal');
        db.run('DROP TABLE bsky_rejections');
        job = createExpiryJob({ db, now: () => NOW_MS, hooks: { deleteExpiredOutbox }, logger: makeLogger() });
        expect(job.runOnce().failed).toEqual(['session_journal', 'bsky_rejections']);
    });

    test('calls afterPass once after the deletes of each pass', () => {
        const left: number[] = [];
        const afterPass = mock(() => {
            left.push(count(db, 'session_journal'));
        });
        job = createExpiryJob({ db, now: () => NOW_MS, hooks: { deleteExpiredOutbox, afterPass }, logger: makeLogger() });
        job.runOnce();
        job.runOnce();
        expect(left).toEqual([1, 1]);
    });

    test('a failing afterPass is logged and the pass still returns', () => {
        const failure = new RangeError('worker gone');
        const logger = makeLogger();
        job = createExpiryJob({
            db,
            now:    () => NOW_MS,
            tables: ['outbox'],
            hooks:  {
                deleteExpiredOutbox,
                afterPass: () => {
                    throw failure;
                },
            },
            logger,
        });
        expect(job.runOnce()).toEqual({ deleted: { outbox: 2 }, failed: [] });
        expect(logger.error.mock.calls).toEqual([[{ error: failure, msg: 'Expiry job afterPass hook failed' }]]);
    });

    test('start runs a pass at once and then every hour, until stopped', () => {
        jest.useFakeTimers();
        const afterPass = mock(() => undefined);
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['outbox'], hooks: { deleteExpiredOutbox, afterPass }, logger: makeLogger() });
        job.start();
        expect(afterPass).toHaveBeenCalledTimes(1);
        expect(count(db, 'outbox')).toBe(1);
        jest.advanceTimersByTime(EXPIRY_INTERVAL_MS - 1);
        expect(afterPass).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        expect(afterPass).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(EXPIRY_INTERVAL_MS);
        expect(afterPass).toHaveBeenCalledTimes(3);
        job.stop();
        jest.advanceTimersByTime(EXPIRY_INTERVAL_MS * 2);
        expect(afterPass).toHaveBeenCalledTimes(3);
    });

    test('the hourly timer does not keep the process alive', () => {
        jest.useFakeTimers();
        const setIntervalSpy = spyOn(globalThis, 'setInterval');
        job = createExpiryJob({ db, now: () => NOW_MS, tables: ['bsky_rejections'], logger: makeLogger() });
        job.start();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        const handle: unknown = setIntervalSpy.mock.results[0]?.value;
        expect((handle as ReturnType<typeof setInterval>).hasRef()).toBe(false);
    });

    test('a second start while started does nothing; start after stop starts again', () => {
        jest.useFakeTimers();
        const afterPass = mock(() => undefined);
        job = createExpiryJob({ db, now: () => NOW_MS, intervalMs: 1000, tables: ['outbox'], hooks: { deleteExpiredOutbox, afterPass }, logger: makeLogger() });
        job.start();
        job.start();
        expect(afterPass).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        expect(afterPass).toHaveBeenCalledTimes(2);
        job.stop();
        job.stop();
        job.start();
        expect(afterPass).toHaveBeenCalledTimes(3);
        jest.advanceTimersByTime(1000);
        expect(afterPass).toHaveBeenCalledTimes(4);
    });
});

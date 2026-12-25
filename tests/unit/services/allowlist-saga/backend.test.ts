import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ErrorCode, StorageError } from '@/errors';
import { AllowlistSagaBackend } from '@/services/allowlist-saga/backend';
import type { AllowlistSaga, PendingNameAllowlistSaga, PendingReviewAllowlistSaga } from '@/services/allowlist-saga/types';
import { personIdSchema } from '@/storage';

const createdAt = '2026-03-30T10:00:00.000Z';
const writeTime = '2026-03-30T12:00:00.999Z';
const creationExpiry = 1_777_464_000;
const transitionExpiry = 1_777_456_800;
const personId = personIdSchema.parse('alice-a');
const pendingName: PendingNameAllowlistSaga = {
    id:              'aaaaaaaa-1111-4222-8333-444444444444',
    state:           'pending_name',
    platform:        'email',
    identifierValue: 'alice@example.test',
    displayNameHint: 'Alice Hint',
    addedBy:         'outbound-approval',
    createdAt,
    updatedAt:       createdAt,
};
const review = { adminDisplayName: 'Alice', fuzzyMatches: [personId, personIdSchema.parse('alice-b')] };
const pendingReview: PendingReviewAllowlistSaga = {
    ...pendingName, ...review, state: 'pending_review', matchIndex: 0, updatedAt: writeTime,
};
const completed: AllowlistSaga = {
    ...pendingName, state: 'completed', resultPersonId: personId, updatedAt: writeTime,
};

function expectedRow(saga: AllowlistSaga, expiry = transitionExpiry) {
    return {
        id:         saga.id,
        state:      saga.state,
        saga:       JSON.stringify(saga),
        created_at: saga.createdAt,
        updated_at: saga.updatedAt,
        expires_at: expiry,
    };
}

/** What `run` throws. */
function failure(run: () => void): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    return undefined;
}

describe('AllowlistSagaBackend', () => {
    let db: Database;
    let backend: AllowlistSagaBackend;

    function storedRow(): unknown {
        return db.query('SELECT * FROM allowlist_sagas WHERE id = $id').get({ id: pendingName.id });
    }

    async function readSaga() {
        const row = db.query<ReturnType<typeof expectedRow>, { id: string }>(
            'SELECT * FROM allowlist_sagas WHERE id = $id'
        ).get({ id: pendingName.id });
        const body: unknown = JSON.parse(row?.saga ?? 'null');
        return { row: { ...row, saga: body }, lookup: backend.get(pendingName.id) };
    }

    function expectedSaga(saga: AllowlistSaga, expiry = transitionExpiry) {
        return {
            row:    { ...expectedRow(saga, expiry), saga },
            lookup: { status: 'found' as const, saga },
        };
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new AllowlistSagaBackend(db);
        jest.useFakeTimers();
        jest.setSystemTime(new Date(writeTime));
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        mockLogger.warn.mockClear();
        db.close();
    });

    test('creates and reads pending_name, using the wall clock for creation expiry', async () => {
        await backend.create(pendingName);
        expect(await readSaga()).toEqual(expectedSaga(pendingName, creationExpiry));
    });

    test('creation overwrites a duplicate id like the old unconditional put', async () => {
        await backend.create(pendingName);
        backend.complete(pendingName, personId);
        const replacement = { ...pendingName, createdAt: writeTime, updatedAt: writeTime };
        await backend.create(replacement);
        expect(await readSaga()).toEqual(expectedSaga(replacement, creationExpiry));
    });

    test('rejects an invalid saga before creating a row', async () => {
        await expect(backend.create({ ...pendingName, updatedAt: 'not-a-timestamp' })).rejects.toThrow(ZodError);
        expect(storedRow()).toBeNull();
    });

    test('propagates SQLite write failure without creating a row', async () => {
        db.run('PRAGMA query_only = ON');
        await expect(backend.create(pendingName)).rejects.toThrow('attempt to write a readonly database');
        expect(storedRow()).toBeNull();
    });

    test('reports a missing saga as not_found', async () => {
        expect(backend.get(pendingName.id)).toEqual({ status: 'not_found' });
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('returns an expired row until the expiry job deletes it', async () => {
        await backend.create(pendingName);
        db.run('UPDATE allowlist_sagas SET expires_at = 1');
        expect(backend.get(pendingName.id)).toEqual({ status: 'found', saga: pendingName });
    });

    test.each([
        ['incomplete review', { ...pendingName, state: 'pending_review' }, ['fuzzyMatches']],
        ['cancelled saga', { ...pendingName, state: 'cancelled' }, ['state']],
    ])('logs and reports an invalid %s body', async (_label, body, path) => {
        const row = { ...expectedRow(pendingName), state: body.state, saga: JSON.stringify(body) };
        db.query('INSERT INTO allowlist_sagas VALUES ($id, $state, $saga, $created_at, $updated_at, $expires_at)').run(row);

        expect(backend.get(pendingName.id)).toEqual({ status: 'invalid' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            id:     pendingName.id,
            issues: expect.arrayContaining([expect.objectContaining({ path })]),
        }, 'AllowlistSagaBackend.get: stored saga failed validation');
    });

    test('logs and reports malformed JSON if a corrupt row bypassed the SQL check', async () => {
        await backend.create(pendingName);
        db.run('PRAGMA ignore_check_constraints = ON');
        db.query('UPDATE allowlist_sagas SET saga = $saga').run({ saga: '{' });
        expect(backend.get(pendingName.id)).toEqual({ status: 'invalid' });
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            id:     pendingName.id,
            // Unparseable text is validated as null, not as a missing value.
            issues: expect.arrayContaining([expect.objectContaining({ path: [], message: expect.stringContaining('received null') })]),
        }, 'AllowlistSagaBackend.get: stored saga failed validation');
    });

    test('enters pending_review with an initial cursor and recomputes expiry from createdAt', async () => {
        await backend.create(pendingName);
        backend.enterReview(pendingName, review);
        expect(await readSaga()).toEqual(expectedSaga(pendingReview));
    });

    test('starts an open review again with other people', async () => {
        await backend.create(pendingName);
        backend.enterReview(pendingName, review);
        backend.advanceCursor(pendingReview, 1);
        const other = { adminDisplayName: 'Bob', fuzzyMatches: [personIdSchema.parse('bob')] };
        backend.enterReview({ ...pendingReview, matchIndex: 1 }, other);
        expect(await readSaga()).toEqual(expectedSaga({ ...pendingReview, ...other }));
    });

    test('advances the cursor using only the state guard, even with a stale cursor and revision', async () => {
        await backend.create(pendingName);
        backend.enterReview(pendingName, review);
        backend.advanceCursor(pendingReview, 1);
        expect(await readSaga()).toEqual(expectedSaga({ ...pendingReview, matchIndex: 1 }));

        const later = '2026-03-30T14:00:00.000Z';
        jest.setSystemTime(new Date(later));
        backend.advanceCursor({ ...pendingReview, updatedAt: createdAt }, 0);
        expect(await readSaga()).toEqual(expectedSaga({ ...pendingReview, updatedAt: later }));
    });

    test('rejects an out-of-range cursor and leaves the row unchanged', async () => {
        await backend.create(pendingName);
        backend.enterReview(pendingName, review);
        const prior = storedRow();
        expect(() => backend.advanceCursor(pendingReview, 2)).toThrow(ZodError);
        expect(storedRow()).toEqual(prior);
    });

    test('completes from pending_name', async () => {
        await backend.create(pendingName);
        backend.complete(pendingName, personId);
        expect(await readSaga()).toEqual(expectedSaga(completed));
    });

    test('completes from pending_review and strips all review-only fields', async () => {
        await backend.create(pendingName);
        backend.enterReview(pendingName, review);
        backend.complete(pendingReview, personId);
        expect(await readSaga()).toEqual(expectedSaga(completed));
    });

    const transitions: [string, string, string, (store: AllowlistSagaBackend) => void][] = [
        ['enterReview', 'enterReview', 'pending_name', store => store.enterReview(pendingName, review)],
        ['advanceCursor', 'advanceCursor', 'pending_review', store => store.advanceCursor(pendingReview, 1)],
        ['complete from pending_name', 'complete', 'pending_name', store => store.complete(pendingName, personId)],
        ['complete from pending_review', 'complete', 'pending_review', store => store.complete(pendingReview, personId)],
    ];

    test.each(transitions)('%s rejects a missing id and a lost state guard without changing any rows', async (_name, method, state, transition) => {
        const expected = {
            name:    'StorageError',
            code:    ErrorCode.STORAGE_ERROR,
            message: `AllowlistSagaBackend.${method}: saga ${pendingName.id} is missing or no longer in state ${state}; not changed`,
            context: { id: pendingName.id },
        };
        const unrelated = { ...pendingName, id: 'bbbbbbbb-1111-4222-8333-444444444444' };
        await backend.create(unrelated);
        const unrelatedBefore = db.query('SELECT * FROM allowlist_sagas').all();
        const missing = failure(() => transition(backend));
        expect(missing).toBeInstanceOf(StorageError);
        expect(missing).toMatchObject(expected);
        expect(db.query('SELECT * FROM allowlist_sagas').all()).toEqual(unrelatedBefore);

        await backend.create(pendingName);
        backend.complete(pendingName, personId);
        const before = db.query('SELECT * FROM allowlist_sagas').all();
        const wrongState = failure(() => transition(backend));
        expect(wrongState).toBeInstanceOf(StorageError);
        expect(wrongState).toMatchObject(expected);
        expect(db.query('SELECT * FROM allowlist_sagas').all()).toEqual(before);
    });
});

import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { ZodError } from 'zod';
import { printedCalls } from '../../../helpers/printed-log';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { InvariantViolationError } from '@/errors';
import { ApprovedOutboundActionBackend } from '@/services/approved-outbound-action/backend';
import type { ApprovedOutboundAction, ClaimedApprovedOutboundAction, UnverifiedApprovedOutboundAction } from '@/services/approved-outbound-action/types';
import { createEpochSeconds } from '@/storage';

type Column = string | number | null;
type Row = Record<string, Column>;

const ACTION_UUID = 'aaaaaaaa-1111-4222-8333-444444444444';
/** Sorts before ACTION_UUID. */
const LOW_UUID = '11111111-1111-4222-8333-444444444444';
/** Sorts after ACTION_UUID. */
const HIGH_UUID = 'cccccccc-1111-4222-8333-444444444444';
const CLAIM_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_CLAIM_ID = '99999999-2222-4333-8444-555555555555';
const CREATED_AT = '2026-03-30T10:00:00.000Z';
const NOW = '2026-03-30T12:00:00.000Z';
const CHANNEL_ID = '1283746501928374650';
const MESSAGE_ID = '1419283746501928374';

const BASE_ACTION: ApprovedOutboundAction = {
    id:           ACTION_UUID,
    state:        'approved',
    type:         'bsky_reply',
    params:       { text: 'hello', targetHandle: 'user.bsky.social' },
    approvalCard: { channelId: CHANNEL_ID, messageId: MESSAGE_ID },
    createdAt:    CREATED_AT,
    updatedAt:    CREATED_AT,
};

const FAILED_TRANSIENT: ApprovedOutboundAction = {
    ...BASE_ACTION,
    state:          'failed',
    lastError:      'socket hang up',
    failureKind:    'transient',
    firstClaimedAt: '2026-03-30T10:30:00.000Z',
    updatedAt:      '2026-03-30T11:00:00.000Z',
};

const SENDING: ClaimedApprovedOutboundAction = {
    ...BASE_ACTION,
    state:          'sending',
    claimId:        CLAIM_ID,
    firstClaimedAt: '2026-03-30T11:45:00.000Z',
    updatedAt:      '2026-03-30T11:45:00.000Z',
};

const UNVERIFIED: UnverifiedApprovedOutboundAction = {
    ...BASE_ACTION,
    state:                'unverified',
    lastError:            'fetch failed',
    ambiguousSends:       1,
    firstClaimedAt:       '2026-03-30T11:45:00.000Z',
    outcomeReportPending: true,
    outcomeNotified:      true,
    updatedAt:            '2026-03-30T11:46:00.000Z',
};

/** UNVERIFIED once its interim report was delivered: no outcome markers. */
const REPORTED: UnverifiedApprovedOutboundAction = {
    ...BASE_ACTION,
    state:          'unverified',
    lastError:      'fetch failed',
    ambiguousSends: 1,
    firstClaimedAt: '2026-03-30T11:45:00.000Z',
    updatedAt:      '2026-03-30T11:46:00.000Z',
};

const EXECUTED: ApprovedOutboundAction = {
    ...BASE_ACTION,
    state:                'executed',
    firstClaimedAt:       '2026-03-30T11:45:00.000Z',
    outcomeReportPending: true,
    updatedAt:            '2026-03-30T12:00:00.000Z',
};

/** Expiry 30 days after CREATED_AT, in epoch seconds. */
const EXPECTED_TTL = (Date.parse(CREATED_AT) / 1000) + (30 * 86_400);

/** BASE_ACTION's row: every optional column NULL. */
const BASE_ROW: Row = {
    id:                     ACTION_UUID,
    state:                  'approved',
    type:                   'bsky_reply',
    params:                 '{"text":"hello","targetHandle":"user.bsky.social"}',
    approval_channel_id:    CHANNEL_ID,
    approval_message_id:    MESSAGE_ID,
    claim_id:               null,
    failure_kind:           null,
    last_error:             null,
    first_claimed_at:       null,
    ambiguous_sends:        null,
    resolved_by:            null,
    outcome_report_pending: null,
    outcome_notified:       null,
    escalated:              null,
    created_at:             CREATED_AT,
    updated_at:             CREATED_AT,
    expires_at:             EXPECTED_TTL,
};

function rowFor(columns: Row): Row {
    return { ...BASE_ROW, ...columns };
}

const SENDING_ROW = rowFor({ state: 'sending', claim_id: CLAIM_ID, first_claimed_at: '2026-03-30T11:45:00.000Z', updated_at: '2026-03-30T11:45:00.000Z' });
const UNVERIFIED_ROW = rowFor({
    state:                  'unverified',
    last_error:             'fetch failed',
    ambiguous_sends:        1,
    first_claimed_at:       '2026-03-30T11:45:00.000Z',
    outcome_report_pending: 1,
    outcome_notified:       1,
    updated_at:             '2026-03-30T11:46:00.000Z',
});
const REPORTED_ROW = rowFor({ ...UNVERIFIED_ROW, outcome_report_pending: null, outcome_notified: null });
const EXECUTED_ROW = rowFor({ state: 'executed', first_claimed_at: '2026-03-30T11:45:00.000Z', outcome_report_pending: 1, updated_at: '2026-03-30T12:00:00.000Z' });
const FAILED_TRANSIENT_ROW = rowFor({
    state:            'failed',
    last_error:       'socket hang up',
    failure_kind:     'transient',
    first_claimed_at: '2026-03-30T10:30:00.000Z',
    updated_at:       '2026-03-30T11:00:00.000Z',
});

/** The context of the InvariantViolationError that refuses an invalid row before any write. */
function invalidRowRefusal(state: string): InvariantViolationError['context'] {
    return { location: 'ApprovedOutboundActionBackend.write', invariant: expect.stringContaining(`refusing to write an invalid ${state} row ${ACTION_UUID}: `) };
}

/** `json_valid` accepts this text (it stops at the NUL byte), `JSON.parse` throws on it. */
const UNPARSEABLE_PARAMS = '{}\0garbage';
/** Params whose own `toJSON` makes them store as the text `null`. */
const NULLING_PARAMS = { text: 'm', toJSON: () => null };

const UNCLAIMED_RULE = 'a row past approved records its first claim';
const SNOWFLAKE_RULE = 'Discord ID must be a decimal snowflake';
const BAD_CARD = { channelId: 'admin-review', messageId: MESSAGE_ID };

/** What a call threw, or undefined when it did not throw. */
async function thrownBy(call: Promise<unknown>): Promise<unknown> {
    try {
        await call;
    } catch (err: unknown) {
        return err;
    }
    return undefined;
}

describe('ApprovedOutboundActionBackend', () => {
    let db: Database;
    let backend: ApprovedOutboundActionBackend;

    function rawRow(id: string = ACTION_UUID): Row | null {
        return db.query<Row, { id: string }>('SELECT * FROM approved_actions WHERE id = $id').get({ id });
    }

    function rowCount(table: string): number {
        return (db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }

    function insertRaw(columns: Row): void {
        const names = Object.keys(columns);
        db.query(`INSERT INTO approved_actions (${names.join(', ')}) VALUES (${names.map(name => `$${name}`).join(', ')})`).run(columns);
    }

    /** Overwrite columns of a stored row behind the backend's back: another writer, or a corrupt row. */
    function setColumns(changes: Row, id: string = ACTION_UUID): void {
        const names = Object.keys(changes);
        db.query(`UPDATE approved_actions SET ${names.map(name => `${name} = $${name}`).join(', ')} WHERE id = $id`).run({ ...changes, id });
    }

    /**
     * Store `row` with params text that passes the column's `json_valid` check yet does not parse:
     * the text is bound by a raw UPDATE, because SQLite's JSON checker stops at the NUL byte.
     */
    function insertUnparseable(row: Row): void {
        insertRaw({ ...row, params: '{}' });
        setColumns({ params: UNPARSEABLE_PARAMS }, String(row.id));
    }

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        db = createTestDatabase();
        backend = new ApprovedOutboundActionBackend(db);
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('create', () => {
        test('stores every field of a new action as a column, expiring 30 days from now', async () => {
            jest.setSystemTime(new Date(CREATED_AT));

            await backend.create(BASE_ACTION);

            expect(rawRow()).toEqual(BASE_ROW);
        });

        test('computes the expiry from the time of writing, as the old put did, not from createdAt', async () => {
            jest.setSystemTime(new Date('2026-04-02T06:30:00.500Z'));

            await backend.create(BASE_ACTION);

            expect(rawRow()?.expires_at).toBe((Date.parse('2026-04-02T06:30:00.000Z') / 1000) + (30 * 86_400));
        });

        test('stores and reads back an action with every optional field set', async () => {
            jest.setSystemTime(new Date(CREATED_AT));
            const full: ApprovedOutboundAction = {
                ...UNVERIFIED,
                type:         'email_send',
                params:       { messageId: '<m@x>', nested: { list: [1, 'two'] } },
                approvalCard: { channelId: '1283746501928374651', messageId: '1419283746501928375' },
                failureKind:  'permanent',
                claimId:      CLAIM_ID,
                escalated:    false,
                resolvedBy:   'admin',
            };

            await backend.create(full);

            expect(rawRow()).toEqual({
                ...UNVERIFIED_ROW,
                type:                'email_send',
                params:              '{"messageId":"<m@x>","nested":{"list":[1,"two"]}}',
                approval_channel_id: '1283746501928374651',
                approval_message_id: '1419283746501928375',
                failure_kind:        'permanent',
                claim_id:            CLAIM_ID,
                escalated:           0,
                resolved_by:         'admin',
            });
            expect(await backend.get(ACTION_UUID)).toStrictEqual(full);
        });

        test('a minimal action reads back with no optional keys at all', async () => {
            await backend.create(BASE_ACTION);

            expect(await backend.get(ACTION_UUID)).toStrictEqual(BASE_ACTION);
        });

        const BOOLEAN_COLUMNS = [
            ['outcomeReportPending', 'outcome_report_pending'],
            ['outcomeNotified', 'outcome_notified'],
            ['escalated', 'escalated'],
        ] as const;
        const BOOLEAN_VALUES = [[true, 1], [false, 0], [undefined, null]] as const;
        const BOOLEAN_CASES = BOOLEAN_COLUMNS.flatMap(([field, column]) => BOOLEAN_VALUES.map(([value, stored]) => [field, column, value, stored] as const));
        test.each(BOOLEAN_CASES)('%s (column %s) %p is stored as %p and reads back unchanged', async (field, column, value, stored) => {
            const action: ApprovedOutboundAction = value === undefined ? REPORTED : { ...REPORTED, [field]: value };

            await backend.create(action);

            expect(rawRow()?.[column]).toBe(stored);
            const read = await backend.get(ACTION_UUID);
            expect(read).toStrictEqual(action);
            expect(read !== undefined && field in read).toBe(value !== undefined);
        });

        test.each(BOOLEAN_COLUMNS)('%s (column %s): a stored 2 (a corrupt row the CHECK would refuse) reads as false, only 1 being true', async (field, column) => {
            await backend.create(REPORTED);
            db.run('PRAGMA ignore_check_constraints = ON');
            setColumns({ [column]: 2 });

            const read = await backend.get(ACTION_UUID);
            expect(read?.[field]).toBe(false);
        });

        test('resolves true for a new id, and false for a stored one, whose row (an executed one here) it leaves as it is', async () => {
            expect(await backend.create(EXECUTED)).toBe(true);
            const stored = rawRow();

            expect(await backend.create(BASE_ACTION)).toBe(false);

            expect(rawRow()).toEqual(stored);
            expect(rowCount('approved_actions')).toBe(1);
        });

        test('refuses to write a row the schema rejects, with an InvariantViolationError, writing nothing', async () => {
            const thrown = await thrownBy(backend.create({ ...BASE_ACTION, state: 'sending' }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('sending'));
            expect((thrown as InvariantViolationError).message).toContain(UNCLAIMED_RULE);
            expect(rowCount('approved_actions')).toBe(0);
        });

        test('refuses params that would store as text that does not read back as an action, writing nothing', async () => {
            const thrown = await thrownBy(backend.create({ ...BASE_ACTION, params: NULLING_PARAMS }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('approved'));
            expect(rowCount('approved_actions')).toBe(0);
        });

        test('a repeat that the schema rejects throws and leaves the stored row alone', async () => {
            await backend.create(BASE_ACTION);

            await expect(backend.create({ ...BASE_ACTION, type: 'bsky_dm', params: NULLING_PARAMS })).rejects.toBeInstanceOf(InvariantViolationError);
            expect(rawRow()).toEqual({ ...BASE_ROW, expires_at: (Date.parse(NOW) / 1000) + (30 * 86_400) });
        });

        test('round-trips ordinary nested params: arrays, false, 0, empty strings and nulls', async () => {
            const params = { list: [1, false, 0, '', null, { deep: [null, '', 0, false] }], flag: false, zero: 0, empty: '', nothing: null };

            await backend.create({ ...BASE_ACTION, params });

            expect(rawRow()?.params).toBe('{"list":[1,false,0,"",null,{"deep":[null,"",0,false]}],"flag":false,"zero":0,"empty":"","nothing":null}');
            expect(await backend.get(ACTION_UUID)).toStrictEqual({ ...BASE_ACTION, params });
        });
    });

    describe('createFrom', () => {
        /** Deletes the one waiting notice, a stand-in for whatever `take` takes, and hands out `action`. */
        function takeNoticeFor(action: ApprovedOutboundAction | undefined) {
            return () => {
                expect(db.inTransaction).toBe(true);
                db.run('DELETE FROM pending_notices');
                return action;
            };
        }

        beforeEach(() => {
            db.run("INSERT INTO pending_notices (notice) VALUES ('n')");
        });

        test('records the action that take returns, in the transaction in which take ran', async () => {
            expect(await backend.createFrom(takeNoticeFor(BASE_ACTION))).toBe(BASE_ACTION);

            expect(rawRow()).toEqual({ ...BASE_ROW, expires_at: (Date.parse(NOW) / 1000) + (30 * 86_400) });
            expect(rowCount('pending_notices')).toBe(0);
        });

        test('records nothing and resolves undefined when take returns nothing', async () => {
            expect(await backend.createFrom(takeNoticeFor(undefined))).toBeUndefined();

            expect(rowCount('approved_actions')).toBe(0);
        });

        test('resolves undefined for an id that is already stored, and what take took stays taken', async () => {
            await backend.create(EXECUTED);
            const stored = rawRow();

            expect(await backend.createFrom(takeNoticeFor(BASE_ACTION))).toBeUndefined();

            expect(rawRow()).toEqual(stored);
            expect(rowCount('pending_notices')).toBe(0);
        });

        test('an action that cannot be stored throws, and what take took is put back', async () => {
            await expect(backend.createFrom(takeNoticeFor({ ...BASE_ACTION, state: 'sending' }))).rejects.toBeInstanceOf(InvariantViolationError);

            expect(rowCount('approved_actions')).toBe(0);
            expect(rowCount('pending_notices')).toBe(1);
        });
    });

    describe('get', () => {
        test('returns undefined when the action is not stored', async () => {
            expect(await backend.get(ACTION_UUID)).toBeUndefined();
        });

        test('reads the stored row of the asked id only', async () => {
            await backend.create(BASE_ACTION);
            await backend.create({ ...BASE_ACTION, id: HIGH_UUID, type: 'bsky_dm' });

            expect(await backend.get(HIGH_UUID)).toStrictEqual({ ...BASE_ACTION, id: HIGH_UUID, type: 'bsky_dm' });
        });

        test('throws a ZodError for a stored row the schema rejects', async () => {
            insertRaw(rowFor({ params: '[1]' }));

            expect(await thrownBy(backend.get(ACTION_UUID))).toBeInstanceOf(ZodError);
        });

        test('stored params text that json_valid accepts but does not parse is an unreadable row: throws a ZodError', async () => {
            insertUnparseable(BASE_ROW);

            expect(rawRow()?.params).toBe(UNPARSEABLE_PARAMS);
            const thrown = await thrownBy(backend.get(ACTION_UUID));
            expect(thrown).toBeInstanceOf(ZodError);
            // Unparseable text is validated as null, not as a missing value.
            expect((thrown as ZodError).message).toContain('received null');
        });

        test('does not filter out an expired row (only memories filter on read)', async () => {
            insertRaw(rowFor({ expires_at: 1 }));

            expect(await backend.get(ACTION_UUID)).toStrictEqual(BASE_ACTION);
        });
    });

    describe('claim', () => {
        beforeEach(() => {
            spyOn(crypto, 'randomUUID').mockReturnValue(CLAIM_ID);
        });

        test('guard held: approved -> sending with a fresh claimId and first claim time, the whole row rewritten', async () => {
            insertRaw(rowFor({ expires_at: 1 }));

            const claimed = await backend.claim(BASE_ACTION);

            expect(claimed).toEqual({ ...BASE_ACTION, state: 'sending', claimId: CLAIM_ID, firstClaimedAt: NOW, updatedAt: NOW });
            expect(rawRow()).toEqual(rowFor({ state: 'sending', claim_id: CLAIM_ID, first_claimed_at: NOW, updated_at: NOW }));
            expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
        });

        test('the rewrite nulls the fields the new state does not carry and keeps the rest', async () => {
            const prior: ApprovedOutboundAction = {
                ...BASE_ACTION,
                lastError:            'socket hang up',
                failureKind:          'transient',
                outcomeReportPending: true,
                outcomeNotified:      false,
                claimId:              OTHER_CLAIM_ID,
                escalated:            true,
            };
            await backend.create(prior);

            await backend.claim(prior);

            expect(rawRow()).toEqual(rowFor({
                state:            'sending',
                last_error:       'socket hang up',
                claim_id:         CLAIM_ID,
                first_claimed_at: NOW,
                updated_at:       NOW,
            }));
        });

        test('the rewrite writes every column from the listed row, not from what is stored, as the old whole-item put did', async () => {
            insertRaw(rowFor({
                type:                   'email_send',
                params:                 '{"stored":true}',
                approval_channel_id:    '1283746501928374651',
                approval_message_id:    '1419283746501928375',
                last_error:             'stored error',
                first_claimed_at:       '2026-03-30T09:00:00.000Z',
                ambiguous_sends:        7,
                resolved_by:            'admin',
                created_at:             '2026-03-29T10:00:00.000Z',
                outcome_report_pending: 0,
                outcome_notified:       0,
                escalated:              0,
            }));

            await backend.claim(BASE_ACTION);

            expect(rawRow()).toEqual(rowFor({ state: 'sending', claim_id: CLAIM_ID, first_claimed_at: NOW, updated_at: NOW }));
        });

        test('a later claim keeps the first claim time and the count of unknown outcomes', async () => {
            const prior: ApprovedOutboundAction = { ...BASE_ACTION, firstClaimedAt: '2026-03-30T11:00:00.000Z', ambiguousSends: 2 };
            await backend.create(prior);

            expect(await backend.claim(prior)).toEqual({ ...prior, state: 'sending', claimId: CLAIM_ID, updatedAt: NOW });
            expect(rawRow()).toEqual(rowFor({ state: 'sending', claim_id: CLAIM_ID, first_claimed_at: '2026-03-30T11:00:00.000Z', ambiguous_sends: 2, updated_at: NOW }));
        });

        test('a retry claims a transiently failed row, dropping the failure and its report but not its error', async () => {
            insertRaw({ ...FAILED_TRANSIENT_ROW, outcome_report_pending: 1, outcome_notified: 1 });

            const claimed = await backend.claim({ ...FAILED_TRANSIENT, outcomeReportPending: true, outcomeNotified: true });

            expect(claimed).toStrictEqual({ ...BASE_ACTION, state: 'sending', claimId: CLAIM_ID, lastError: 'socket hang up', firstClaimedAt: '2026-03-30T10:30:00.000Z', updatedAt: NOW });
            expect(rawRow()).toEqual(rowFor({ state: 'sending', claim_id: CLAIM_ID, last_error: 'socket hang up', first_claimed_at: '2026-03-30T10:30:00.000Z', updated_at: NOW }));
        });

        test('guard lost on state: returns undefined and leaves the row unchanged', async () => {
            insertRaw(rowFor({ state: 'executed', first_claimed_at: CREATED_AT }));
            const before = rawRow();

            expect(await backend.claim(BASE_ACTION)).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('guard lost on a stale revision: returns undefined and leaves the row unchanged', async () => {
            insertRaw(rowFor({ updated_at: '2026-03-30T10:00:00.001Z' }));
            const before = rawRow();

            expect(await backend.claim(BASE_ACTION)).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('returns undefined, writing nothing, when the row does not exist', async () => {
            expect(await backend.claim(BASE_ACTION)).toBeUndefined();
            expect(rowCount('approved_actions')).toBe(0);
        });

        test('refuses to claim a row that is not approved, and writes nothing', async () => {
            insertRaw(SENDING_ROW);

            await expect(backend.claim(SENDING)).rejects.toThrow('illegal transition sending -> sending');
            expect(rawRow()).toEqual(SENDING_ROW);
        });

        test('refuses to write a claimed row the schema rejects, with an InvariantViolationError, writing nothing', async () => {
            insertRaw(BASE_ROW);

            const thrown = await thrownBy(backend.claim({ ...BASE_ACTION, approvalCard: BAD_CARD }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('sending'));
            expect((thrown as InvariantViolationError).message).toContain(SNOWFLAKE_RULE);
            expect(rawRow()).toEqual(BASE_ROW);
        });

        test('refuses params that would store as text that does not read back as an action, leaving the row unchanged', async () => {
            insertRaw(BASE_ROW);

            const thrown = await thrownBy(backend.claim({ ...BASE_ACTION, params: NULLING_PARAMS }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('sending'));
            expect(rawRow()).toEqual(BASE_ROW);
        });
    });

    describe('settleClaim', () => {
        beforeEach(() => {
            insertRaw(SENDING_ROW);
        });

        test('guard held: sending -> executed with the outcome marker, the whole row rewritten', async () => {
            setColumns({ expires_at: 1 });

            expect(await backend.settleClaim(SENDING, { state: 'executed' })).toEqual({
                ...BASE_ACTION,
                state:                'executed',
                firstClaimedAt:       '2026-03-30T11:45:00.000Z',
                outcomeReportPending: true,
                updatedAt:            NOW,
            });
            expect(rawRow()).toEqual(rowFor({ state: 'executed', first_claimed_at: '2026-03-30T11:45:00.000Z', outcome_report_pending: 1, updated_at: NOW }));
        });

        test('settles as failed with its lastError and failureKind', async () => {
            expect(await backend.settleClaim(SENDING, { state: 'failed', lastError: 'Post not found', failureKind: 'permanent' })).toEqual({
                ...BASE_ACTION,
                state:                'failed',
                lastError:            'Post not found',
                failureKind:          'permanent',
                firstClaimedAt:       '2026-03-30T11:45:00.000Z',
                outcomeReportPending: true,
                updatedAt:            NOW,
            });
            expect(rawRow()).toEqual(rowFor({
                state:                  'failed',
                last_error:             'Post not found',
                failure_kind:           'permanent',
                first_claimed_at:       '2026-03-30T11:45:00.000Z',
                outcome_report_pending: 1,
                updated_at:             NOW,
            }));
        });

        test('settles as unverified, counting its first unknown outcome', async () => {
            expect(await backend.settleClaim(SENDING, { state: 'unverified', lastError: 'fetch failed' })).toEqual({
                ...BASE_ACTION,
                state:                'unverified',
                lastError:            'fetch failed',
                ambiguousSends:       1,
                firstClaimedAt:       '2026-03-30T11:45:00.000Z',
                outcomeReportPending: true,
                updatedAt:            NOW,
            });
            expect(rawRow()).toEqual(rowFor({
                state:                  'unverified',
                last_error:             'fetch failed',
                ambiguous_sends:        1,
                first_claimed_at:       '2026-03-30T11:45:00.000Z',
                outcome_report_pending: 1,
                updated_at:             NOW,
            }));
        });

        test('an unverified settle adds one to the unknown outcomes already counted', async () => {
            const claimed: ClaimedApprovedOutboundAction = { ...SENDING, ambiguousSends: 2 };

            expect(await backend.settleClaim(claimed, { state: 'unverified', lastError: 'timeout' })).toMatchObject({ ambiguousSends: 3 });
            expect(rawRow()?.ambiguous_sends).toBe(3);
        });

        test('the rewrite nulls the claim, the failure kind, the notification and the escalation of the previous state', async () => {
            const claimed: ClaimedApprovedOutboundAction = { ...SENDING, failureKind: 'transient', outcomeNotified: true, escalated: true };
            setColumns({ failure_kind: 'transient', outcome_notified: 1, escalated: 1 });

            await backend.settleClaim(claimed, { state: 'executed' });

            expect(rawRow()).toEqual(rowFor({ state: 'executed', first_claimed_at: '2026-03-30T11:45:00.000Z', outcome_report_pending: 1, updated_at: NOW }));
        });

        test('guard lost on state: a row that moved off sending with the same claimId is left unchanged', async () => {
            setColumns({ state: 'approved' });
            const before = rawRow();

            expect(await backend.settleClaim(SENDING, { state: 'executed' })).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('guard lost on claimId: a row reclaimed under another claim is left unchanged', async () => {
            setColumns({ claim_id: OTHER_CLAIM_ID });
            const before = rawRow();

            expect(await backend.settleClaim(SENDING, { state: 'executed' })).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('refuses to settle a row that is not sending, and writes nothing', async () => {
            const notSending = { ...BASE_ACTION, claimId: CLAIM_ID } as unknown as ClaimedApprovedOutboundAction;

            await expect(backend.settleClaim(notSending, { state: 'executed' })).rejects.toThrow('illegal transition approved -> executed');
            expect(rawRow()).toEqual(SENDING_ROW);
        });

        test('refuses to write a settled row the schema rejects, with an InvariantViolationError, writing nothing', async () => {
            const thrown = await thrownBy(backend.settleClaim({ ...SENDING, approvalCard: BAD_CARD }, { state: 'executed' }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('executed'));
            expect((thrown as InvariantViolationError).message).toContain(SNOWFLAKE_RULE);
            expect(rawRow()).toEqual(SENDING_ROW);
        });

        test('refuses params that would store as text that does not read back as an action, leaving the row unchanged', async () => {
            const thrown = await thrownBy(backend.settleClaim({ ...SENDING, params: NULLING_PARAMS }, { state: 'executed' }));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('executed'));
            expect(rawRow()).toEqual(SENDING_ROW);
        });
    });

    describe('resolveUnverified', () => {
        beforeEach(() => {
            insertRaw({ ...UNVERIFIED_ROW, escalated: 1 });
        });

        test('guard held: unverified -> executed, marked for reporting, the escalation and notification dropped', async () => {
            setColumns({ expires_at: 1 });

            const resolved = await backend.resolveUnverified({ ...UNVERIFIED, escalated: true }, 'executed');

            expect(resolved).toStrictEqual({
                ...BASE_ACTION,
                state:                'executed',
                lastError:            'fetch failed',
                ambiguousSends:       1,
                firstClaimedAt:       '2026-03-30T11:45:00.000Z',
                outcomeReportPending: true,
                updatedAt:            NOW,
            });
            expect(rawRow()).toEqual(rowFor({
                state:                  'executed',
                last_error:             'fetch failed',
                ambiguous_sends:        1,
                first_claimed_at:       '2026-03-30T11:45:00.000Z',
                outcome_report_pending: 1,
                updated_at:             NOW,
            }));
        });

        test('an admin marking the row sent records resolvedBy admin on the executed row', async () => {
            expect(await backend.resolveUnverified(UNVERIFIED, 'executed', 'admin')).toMatchObject({ state: 'executed', resolvedBy: 'admin', outcomeReportPending: true });
            expect(rawRow()?.resolved_by).toBe('admin');
        });

        test('definitely absent: unverified -> approved, dropping the interim report, without resolvedBy even from the admin', async () => {
            expect(await backend.resolveUnverified(UNVERIFIED, 'approved', 'admin')).toStrictEqual({
                ...BASE_ACTION,
                lastError:      'fetch failed',
                ambiguousSends: 1,
                firstClaimedAt: '2026-03-30T11:45:00.000Z',
                updatedAt:      NOW,
            });
            expect(rawRow()).toEqual(rowFor({ last_error: 'fetch failed', ambiguous_sends: 1, first_claimed_at: '2026-03-30T11:45:00.000Z', updated_at: NOW }));
        });

        test('guard lost on state: returns undefined and leaves the row unchanged', async () => {
            setColumns({ state: 'executed' });
            const before = rawRow();

            expect(await backend.resolveUnverified(UNVERIFIED, 'approved')).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('guard lost on a stale revision: returns undefined and leaves the row unchanged', async () => {
            setColumns({ updated_at: '2026-03-30T11:46:00.001Z' });
            const before = rawRow();

            expect(await backend.resolveUnverified(UNVERIFIED, 'executed')).toBeUndefined();
            expect(rawRow()).toEqual(before);
        });

        test('refuses to resolve a row that is not unverified, and writes nothing', async () => {
            const notUnverified = { ...SENDING } as unknown as UnverifiedApprovedOutboundAction;

            await expect(backend.resolveUnverified(notUnverified, 'approved')).rejects.toThrow('illegal transition sending -> approved');
            expect(rawRow()).toEqual({ ...UNVERIFIED_ROW, escalated: 1 });
        });

        test('refuses to write a resolved row the schema rejects, with an InvariantViolationError, writing nothing', async () => {
            const { firstClaimedAt: _claimed, ...unclaimed } = UNVERIFIED;

            const thrown = await thrownBy(backend.resolveUnverified(unclaimed, 'executed'));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('executed'));
            expect((thrown as InvariantViolationError).message).toContain(UNCLAIMED_RULE);
            expect(rawRow()).toEqual({ ...UNVERIFIED_ROW, escalated: 1 });
        });

        test('refuses params that would store as text that does not read back as an action, leaving the row unchanged', async () => {
            const thrown = await thrownBy(backend.resolveUnverified({ ...UNVERIFIED, params: NULLING_PARAMS }, 'approved'));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context).toEqual(invalidRowRefusal('approved'));
            expect(rawRow()).toEqual({ ...UNVERIFIED_ROW, escalated: 1 });
        });
    });

    describe('expire', () => {
        const EXPIRED = { state: 'failed', failureKind: 'expired', outcomeReportPending: true, updatedAt: NOW } as const;
        const EXPIRED_ROW = { state: 'failed', failure_kind: 'expired', outcome_report_pending: 1, outcome_notified: null, updated_at: NOW };

        const closed: [string, ApprovedOutboundAction, Row, ApprovedOutboundAction, Row][] = [
            ['an approved row that was never claimed', BASE_ACTION, BASE_ROW, { ...BASE_ACTION, ...EXPIRED }, rowFor(EXPIRED_ROW)],
            ['a refused row, keeping its error', FAILED_TRANSIENT, FAILED_TRANSIENT_ROW, { ...FAILED_TRANSIENT, ...EXPIRED }, { ...FAILED_TRANSIENT_ROW, ...EXPIRED_ROW }],
            ['a reported unverified row, keeping its count of unknown outcomes', { ...REPORTED, ambiguousSends: 2 }, { ...REPORTED_ROW, ambiguous_sends: 2 }, { ...REPORTED, ambiguousSends: 2, ...EXPIRED }, { ...REPORTED_ROW, ambiguous_sends: 2, ...EXPIRED_ROW }],
            ['an unverified row without a count, counting its one unknown outcome', { ...REPORTED, ambiguousSends: undefined }, { ...REPORTED_ROW, ambiguous_sends: null }, { ...REPORTED, ...EXPIRED }, { ...REPORTED_ROW, ...EXPIRED_ROW }],
        ];
        test.each(closed)('guard held: closes %s, marked for reporting', async (_name, action, row, expected, expectedRow) => {
            insertRaw(row);

            expect(await backend.expire(action)).toStrictEqual(expected);
            expect(rawRow()).toEqual(expectedRow);
        });

        test('drops the notification and the escalation of the previous state', async () => {
            insertRaw({ ...UNVERIFIED_ROW, escalated: 1 });

            await backend.expire({ ...UNVERIFIED, escalated: true });

            expect(rawRow()).toEqual({ ...UNVERIFIED_ROW, ...EXPIRED_ROW });
        });

        test.each([
            ['state', { state: 'sending', claim_id: CLAIM_ID, first_claimed_at: CREATED_AT }],
            ['revision', { updated_at: '2026-03-30T10:00:00.001Z' }],
        ])('guard lost on %s: returns undefined and leaves the row unchanged', async (_name, changes) => {
            insertRaw(rowFor(changes));

            expect(await backend.expire(BASE_ACTION)).toBeUndefined();
            expect(rawRow()).toEqual(rowFor(changes));
        });

        test('refuses to close a row that is already decided, and writes nothing', async () => {
            insertRaw(EXECUTED_ROW);

            await expect(backend.expire(EXECUTED)).rejects.toThrow('illegal transition executed -> failed');
            expect(rawRow()).toEqual(EXECUTED_ROW);
        });

        test('refuses to close a row that is being sent, so its claim can still settle', async () => {
            insertRaw(SENDING_ROW);

            await expect(backend.expire(SENDING)).rejects.toThrow('Invariant violated in ApprovedOutboundActionBackend.expire: a row that is being sent is closed only by its claim');
            expect(rawRow()).toEqual(SENDING_ROW);
            expect(await backend.settleClaim(SENDING, { state: 'executed' })).toMatchObject({ state: 'executed' });
        });
    });

    describe('a revision', () => {
        const later = (milliseconds: number): string => new Date(Date.parse(NOW) + milliseconds).toISOString();
        const refusal = { state: 'failed', lastError: 'slow down', failureKind: 'transient' } as const;

        test('of a refusal is not that of the expiry in the same millisecond: the old report and the old claim both fail', async () => {
            const refused = (await backend.settleClaim((await backend.claim(await stored()))!, refusal))!;
            const expired = (await backend.expire(refused))!;

            expect(await backend.markOutcomeReported(refused)).toBe(false);
            expect(await backend.claim(refused)).toBeUndefined();
            expect(await backend.get(ACTION_UUID)).toEqual(expired);
            expect(await backend.listOutcomeReportWork(CREATED_AT)).toEqual([expired]);
        });

        test('is later than the one before after every transition, though the clock stands still or goes back', async () => {
            const claimed = (await backend.claim(await stored()))!;
            expect(claimed).toMatchObject({ updatedAt: later(1), firstClaimedAt: NOW });
            const unverified = (await backend.settleClaim(claimed, { state: 'unverified', lastError: 'fetch failed' })) as UnverifiedApprovedOutboundAction;
            expect(unverified.updatedAt).toBe(later(2));
            jest.setSystemTime(new Date(CREATED_AT));
            const requeued = (await backend.resolveUnverified(unverified, 'approved'))!;
            expect(requeued.updatedAt).toBe(later(3));
            expect(await backend.expire(requeued)).toMatchObject({ updatedAt: later(4) });
        });

        /** The action, stored with this very instant as its revision. */
        async function stored(): Promise<ApprovedOutboundAction> {
            const action = { ...BASE_ACTION, updatedAt: NOW };
            await backend.create(action);
            return action;
        }
    });

    describe('deleteExpired', () => {
        const at = createEpochSeconds(EXPECTED_TTL);

        const deleted: [string, Row][] = [
            ['a sent row whose outcome was reported', { ...EXECUTED_ROW, outcome_report_pending: null }],
            ['a permanent failure whose outcome was reported', { ...FAILED_TRANSIENT_ROW, failure_kind: 'permanent' }],
            ['a given-up action whose outcome was reported', { ...FAILED_TRANSIENT_ROW, failure_kind: 'expired' }],
            ['a sending row without a claim, which nothing can settle', { ...SENDING_ROW, claim_id: null }],
            ['an unfinished row that cannot be read, which nothing can finish', rowFor({ approval_channel_id: 'x' })],
        ];
        test.each(deleted)('deletes %s from the second its 30 days are over', (_name, row) => {
            insertRaw(row);

            expect(backend.deleteExpired(createEpochSeconds(EXPECTED_TTL - 1))).toBe(0);
            expect(rawRow()).toEqual(row);
            expect(backend.deleteExpired(at)).toBe(1);
            expect(rawRow()).toBeNull();
        });

        const kept: [string, Row][] = [
            ['an approved row', BASE_ROW],
            ['a refused row', FAILED_TRANSIENT_ROW],
            ['a claimed row', SENDING_ROW],
            ['a row of unknown outcome', REPORTED_ROW],
            ['a decided row whose outcome is not yet reported', EXECUTED_ROW],
        ];
        test.each(kept)('keeps %s until it is finished', (_name, row) => {
            insertRaw(row);

            expect(backend.deleteExpired(at)).toBe(0);
            expect(rawRow()).toEqual(row);
        });

        test('deletes the finished rows from among the unfinished ones', () => {
            insertRaw(rowFor({ id: LOW_UUID }));
            insertRaw({ ...EXECUTED_ROW, outcome_report_pending: null });
            insertRaw(rowFor({ id: HIGH_UUID }));

            expect(backend.deleteExpired(at)).toBe(1);
            expect([rawRow(LOW_UUID), rawRow(), rawRow(HIGH_UUID)]).toEqual([rowFor({ id: LOW_UUID }), null, rowFor({ id: HIGH_UUID })]);
        });
    });

    describe('escalate', () => {
        describe('no report pending: reopens the report as escalated and already told to Izzy', () => {
            test('guard held: sets the pending, notified and escalated markers only, leaving updatedAt', async () => {
                insertRaw(REPORTED_ROW);

                expect(await backend.escalate(REPORTED)).toStrictEqual({ ...REPORTED, outcomeReportPending: true, outcomeNotified: true, escalated: true });
                expect(rawRow()).toEqual({ ...REPORTED_ROW, outcome_report_pending: 1, outcome_notified: 1, escalated: 1 });
            });

            const lost: [string, Row][] = [
                ['the state moved on', { state: 'executed' }],
                ['the revision moved on', { updated_at: '2026-03-30T11:46:00.001Z' }],
                ['a report is pending', { outcome_report_pending: 1 }],
                ['the pending marker is present though false', { outcome_report_pending: 0 }],
                ['it is already escalated', { escalated: 1 }],
                ['the escalated marker is present though false', { escalated: 0 }],
            ];
            test.each(lost)('guard lost because %s: returns undefined and leaves the row unchanged', async (_name, change) => {
                insertRaw(rowFor({ ...REPORTED_ROW, ...change }));
                const before = rawRow();

                expect(await backend.escalate(REPORTED)).toBeUndefined();
                expect(rawRow()).toEqual(before);
            });

            test('a listed row whose pending marker is false takes this variant, which a stored false does not satisfy', async () => {
                insertRaw(rowFor({ ...REPORTED_ROW, outcome_report_pending: 0 }));

                expect(await backend.escalate({ ...REPORTED, outcomeReportPending: false })).toBeUndefined();
                expect(rawRow()).toEqual(rowFor({ ...REPORTED_ROW, outcome_report_pending: 0 }));
            });

            test('a listed row whose pending marker is false reopens the report of a stored row whose pending column is NULL', async () => {
                insertRaw(REPORTED_ROW);

                expect(await backend.escalate({ ...REPORTED, outcomeReportPending: false })).toStrictEqual({
                    ...REPORTED,
                    outcomeReportPending: true,
                    outcomeNotified:      true,
                    escalated:            true,
                });
                expect(rawRow()).toEqual({ ...REPORTED_ROW, outcome_report_pending: 1, outcome_notified: 1, escalated: 1 });
            });
        });

        describe('report already pending: joins that report', () => {
            const UNTOLD: UnverifiedApprovedOutboundAction = { ...REPORTED, outcomeReportPending: true };
            const UNTOLD_ROW = rowFor({ ...REPORTED_ROW, outcome_report_pending: 1 });

            test('guard held: sets only escalated, leaving whether Izzy was told and updatedAt', async () => {
                insertRaw(UNTOLD_ROW);

                expect(await backend.escalate(UNTOLD)).toStrictEqual({ ...UNTOLD, escalated: true });
                expect(rawRow()).toEqual({ ...UNTOLD_ROW, escalated: 1 });
            });

            test('leaves a notified marker that is present untouched', async () => {
                insertRaw({ ...UNTOLD_ROW, outcome_notified: 0 });

                expect(await backend.escalate({ ...UNTOLD, outcomeNotified: false })).toStrictEqual({ ...UNTOLD, outcomeNotified: false, escalated: true });
                expect(rawRow()).toEqual({ ...UNTOLD_ROW, outcome_notified: 0, escalated: 1 });
            });

            const lost: [string, Row][] = [
                ['the state moved on', { state: 'executed' }],
                ['the revision moved on', { updated_at: '2026-03-30T11:46:00.001Z' }],
                ['the report was delivered meanwhile', { outcome_report_pending: null }],
                ['the pending marker is false', { outcome_report_pending: 0 }],
                ['it is already escalated', { escalated: 1 }],
                ['the escalated marker is present though false', { escalated: 0 }],
            ];
            test.each(lost)('guard lost because %s: returns undefined and leaves the row unchanged', async (_name, change) => {
                insertRaw(rowFor({ ...UNTOLD_ROW, ...change }));
                const before = rawRow();

                expect(await backend.escalate(UNTOLD)).toBeUndefined();
                expect(rawRow()).toEqual(before);
            });
        });
    });

    describe('markOutcomeReported', () => {
        const marked = (row: Row): Row => ({ ...row, outcome_report_pending: null, outcome_notified: null });
        test('guard held: returns true and changes only its marker columns, leaving updatedAt', async () => {
            const row = rowFor({ ...EXECUTED_ROW, outcome_notified: 0, last_error: 'x', ambiguous_sends: 2 });
            insertRaw(row);

            expect(await backend.markOutcomeReported({ ...EXECUTED, outcomeNotified: false, lastError: 'x', ambiguousSends: 2 })).toBe(true);
            expect(rawRow()).toEqual(marked(row));
        });

        test('guard held for an unverified row with its interim report pending', async () => {
            insertRaw(UNVERIFIED_ROW);

            expect(await backend.markOutcomeReported(UNVERIFIED)).toBe(true);
            expect(rawRow()).toEqual(marked(UNVERIFIED_ROW));
        });

        const lost: [string, Row][] = [
            ['the state moved on', { state: 'failed', failure_kind: 'transient' }],
            ['the revision moved on', { updated_at: '2026-03-30T12:00:00.001Z' }],
            ['no report is pending', { outcome_report_pending: null }],
            ['the pending marker is false', { outcome_report_pending: 0 }],
        ];
        test.each(lost)('guard lost because %s: returns false and leaves the row unchanged', async (_name, change) => {
            insertRaw(rowFor({ ...EXECUTED_ROW, ...change }));
            const before = rawRow();

            expect(await backend.markOutcomeReported(EXECUTED)).toBe(false);
            expect(rawRow()).toEqual(before);
        });

        test('returns false, writing nothing, when the row does not exist', async () => {
            expect(await backend.markOutcomeReported(EXECUTED)).toBe(false);
            expect(rowCount('approved_actions')).toBe(0);
        });
    });

    describe('admin ping record', () => {
        const PING_MESSAGE = { channelId: '1283746501928374651', messageId: '1419283746501928375' };

        function pingRow(): Row | null {
            return db.query<Row, { id: string }>('SELECT * FROM approved_action_admin_pings WHERE action_id = $id').get({ id: ACTION_UUID });
        }

        test('records a ping without a message, expiring 30 days after the action was created, with no action row needed', async () => {
            expect(await backend.markAdminNotified(UNVERIFIED)).toBeUndefined();

            expect(pingRow()).toEqual({ action_id: ACTION_UUID, channel_id: null, message_id: null, expires_at: EXPECTED_TTL });
            expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({});
            expect(rowCount('approved_actions')).toBe(0);
        });

        test('records the message that carries the controls, and reads it back', async () => {
            await backend.markAdminNotified(UNVERIFIED, PING_MESSAGE);

            expect(pingRow()).toEqual({ action_id: ACTION_UUID, channel_id: PING_MESSAGE.channelId, message_id: PING_MESSAGE.messageId, expires_at: EXPECTED_TTL });
            expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({ message: PING_MESSAGE });
        });

        test('the first record stands: a later ping without a message keeps the first message', async () => {
            await backend.markAdminNotified(UNVERIFIED, PING_MESSAGE);
            await backend.markAdminNotified({ ...UNVERIFIED, createdAt: NOW });

            expect(pingRow()).toEqual({ action_id: ACTION_UUID, channel_id: PING_MESSAGE.channelId, message_id: PING_MESSAGE.messageId, expires_at: EXPECTED_TTL });
        });

        test('the first record stands: a later ping with a message keeps the first record without one', async () => {
            await backend.markAdminNotified(UNVERIFIED);
            await backend.markAdminNotified(UNVERIFIED, PING_MESSAGE);

            expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({});
        });

        const BAD_MESSAGES: [string, { channelId: string, messageId: string }][] = [
            ['a channel id that is not a snowflake', { channelId: 'not-a-snowflake', messageId: '222' }],
            ['a message id that is not a snowflake', { channelId: PING_MESSAGE.channelId, messageId: 'not-a-snowflake' }],
        ];
        test.each(BAD_MESSAGES)('refuses %s, inserting nothing, so a later valid call can record the ping', async (_name, bad) => {
            expect(await thrownBy(backend.markAdminNotified(UNVERIFIED, bad))).toBeInstanceOf(ZodError);
            expect(pingRow()).toBeNull();

            await backend.markAdminNotified(UNVERIFIED, PING_MESSAGE);

            expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({ message: PING_MESSAGE });
        });

        test('an invalid message does not disturb a ping already recorded', async () => {
            await backend.markAdminNotified(UNVERIFIED, PING_MESSAGE);

            await expect(backend.markAdminNotified(UNVERIFIED, BAD_CARD)).rejects.toBeInstanceOf(ZodError);

            expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({ message: PING_MESSAGE });
        });

        describe('lifetime, independent of the action row', () => {
            const FIRST = { channelId: '1283746501928374651', messageId: '1419283746501928375' };
            const SECOND = { channelId: '1283746501928374652', messageId: '1419283746501928376' };
            const LATER_ACTION = { ...UNVERIFIED, createdAt: '2026-03-31T10:00:00.000Z' };

            test('a second ping record changes neither the first message nor its expiry', async () => {
                await backend.create(UNVERIFIED);
                await backend.markAdminNotified(UNVERIFIED, FIRST);

                await backend.markAdminNotified(LATER_ACTION, SECOND);

                expect(pingRow()).toEqual({ action_id: ACTION_UUID, channel_id: FIRST.channelId, message_id: FIRST.messageId, expires_at: EXPECTED_TTL });
            });

            test('creating the same action id again, deleting the action row and re-creating it all leave the ping untouched', async () => {
                const ping = { action_id: ACTION_UUID, channel_id: FIRST.channelId, message_id: FIRST.messageId, expires_at: EXPECTED_TTL };
                await backend.create(UNVERIFIED);
                await backend.markAdminNotified(UNVERIFIED, FIRST);

                await backend.create(UNVERIFIED);
                expect(pingRow()).toEqual(ping);

                db.query('DELETE FROM approved_actions WHERE id = $id').run({ id: ACTION_UUID });
                expect(rawRow()).toBeNull();
                expect(pingRow()).toEqual(ping);

                await backend.create(BASE_ACTION);
                expect(rawRow()).not.toBeNull();
                expect(pingRow()).toEqual(ping);
                expect(await backend.getAdminPing(ACTION_UUID)).toStrictEqual({ message: FIRST });
            });

            test('deleting the ping row removes the record', async () => {
                await backend.markAdminNotified(UNVERIFIED, FIRST);

                db.query('DELETE FROM approved_action_admin_pings WHERE action_id = $id').run({ id: ACTION_UUID });

                expect(await backend.getAdminPing(ACTION_UUID)).toBeUndefined();
            });
        });

        test('reads no record as undefined', async () => {
            await backend.markAdminNotified({ ...UNVERIFIED, id: HIGH_UUID });

            expect(await backend.getAdminPing(ACTION_UUID)).toBeUndefined();
        });

        test('a half-recorded message is unreadable: throws a ZodError', async () => {
            db.query('INSERT INTO approved_action_admin_pings (action_id, channel_id, message_id, expires_at) VALUES ($id, $channel, NULL, 1)').run({ id: ACTION_UUID, channel: CHANNEL_ID });

            expect(await thrownBy(backend.getAdminPing(ACTION_UUID))).toBeInstanceOf(ZodError);
        });

        test('a record with only a message id is unreadable too', async () => {
            db.query('INSERT INTO approved_action_admin_pings (action_id, channel_id, message_id, expires_at) VALUES ($id, NULL, $message, 1)').run({ id: ACTION_UUID, message: MESSAGE_ID });

            expect(await thrownBy(backend.getAdminPing(ACTION_UUID))).toBeInstanceOf(ZodError);
        });
    });

    describe('work lists', () => {
        /** One unreadable row: its id is not a UUID. */
        function insertCorrupt(id: string, columns: Row = {}): void {
            insertRaw(rowFor({ id, ...columns }));
        }

        function expectUnreadableWarnings(operation: string, ids: string[]): void {
            expect(mockLogger.warn).toHaveBeenCalledTimes(ids.length);
            for(const [index, id] of ids.entries()) {
                expect(mockLogger.warn.mock.calls[index]).toEqual([
                    { actionId: id, error: expect.any(ZodError), issues: expect.arrayContaining([{ path: expect.any(Array), code: expect.any(String) }]) },
                    `ApprovedOutboundActionBackend.${operation}: failed to parse action`,
                ]);
            }
        }

        describe('a row whose params text json_valid accepts but does not parse', () => {
            /** An approved row: selected by listAll and listOpen. */
            const OPEN_UNPARSEABLE_ROW = rowFor({ id: LOW_UUID });
            /** An executed row holding a pending outcome report: selected by listOutcomeReportWork. */
            const UNPARSEABLE_ROW = rowFor({ id: LOW_UUID, state: 'executed', first_claimed_at: CREATED_AT, outcome_report_pending: 1 });

            function expectUnparseableWarning(operation: string, row: Row): void {
                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    { actionId: row.id, error: expect.any(ZodError), issues: [{ path: ['params'], code: 'invalid_type' }] },
                    `ApprovedOutboundActionBackend.${operation}: failed to parse action`
                );
            }

            test('listAll skips it, counts it and logs it, still listing the readable rows', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                insertUnparseable(OPEN_UNPARSEABLE_ROW);

                expect(await backend.listAll()).toEqual({ actions: [{ ...BASE_ACTION, id: HIGH_UUID }], unreadable: 1 });
                expectUnparseableWarning('listAll', OPEN_UNPARSEABLE_ROW);
            });

            test('listOpen skips it and logs it', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                insertUnparseable(OPEN_UNPARSEABLE_ROW);

                expect(await backend.listOpen()).toEqual([{ ...BASE_ACTION, id: HIGH_UUID }]);
                expectUnparseableWarning('listOpen', OPEN_UNPARSEABLE_ROW);
            });

            test('listOutcomeReportWork skips it and logs it', async () => {
                await backend.create({ ...EXECUTED, id: HIGH_UUID });
                insertUnparseable(UNPARSEABLE_ROW);

                expect(await backend.listOutcomeReportWork('2026-03-29T12:00:00.000Z')).toEqual([{ ...EXECUTED, id: HIGH_UUID }]);
                expectUnparseableWarning('listOutcomeReportWork', UNPARSEABLE_ROW);
            });

            test('deleteExpired deletes it and logs it', () => {
                insertUnparseable(OPEN_UNPARSEABLE_ROW);

                expect(backend.deleteExpired(createEpochSeconds(EXPECTED_TTL))).toBe(1);
                expectUnparseableWarning('deleteExpired', OPEN_UNPARSEABLE_ROW);
            });
        });

        describe('listAll', () => {
            test('lists every readable action in id order and counts the unreadable rows, each logged', async () => {
                await backend.create({ ...EXECUTED, id: HIGH_UUID });
                await backend.create(UNVERIFIED);
                await backend.create({ ...BASE_ACTION, id: LOW_UUID });
                insertCorrupt('bad-1');
                insertCorrupt('zzz-bad-2', { params: '"not an object"' });

                expect(await backend.listAll()).toEqual({
                    actions:    [{ ...BASE_ACTION, id: LOW_UUID }, UNVERIFIED, { ...EXECUTED, id: HIGH_UUID }],
                    unreadable: 2,
                });
                expectUnreadableWarnings('listAll', ['bad-1', 'zzz-bad-2']);
                expect(mockLogger.warn.mock.calls[0][0]).toEqual({ actionId: 'bad-1', error: expect.any(ZodError), issues: [{ path: ['id'], code: 'invalid_format' }] });
            });

            test('prints nothing of an unreadable row but its id and what is wrong with it', async () => {
                insertCorrupt('bad-1', { params: '{"text":"Dear Alice"}', last_error: 'the server said: Dear Alice' });

                await backend.listAll();

                expect(printedCalls('warn')).toEqual([
                    '[WARN] ApprovedOutboundActionBackend.listAll: failed to parse action '
                    + '{"actionId":"bad-1","error":{"name":"ZodError"},"issues":[{"path":["id"],"code":"invalid_format"}]}',
                ]);
            });

            test('reports no unreadable rows when every row parses, and lists expired rows too', async () => {
                insertRaw(rowFor({ expires_at: 1 }));

                expect(await backend.listAll()).toEqual({ actions: [BASE_ACTION], unreadable: 0 });
                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            test('lists nothing from an empty table', async () => {
                expect(await backend.listAll()).toEqual({ actions: [], unreadable: 0 });
            });
        });

        describe('listOpen', () => {
            test('lists approved, sending, unverified and refused rows in id order across states, not decided ones', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                await backend.create({ ...UNVERIFIED, id: LOW_UUID });
                await backend.create(SENDING);
                await backend.create({ ...EXECUTED, id: '22222222-1111-4222-8333-444444444444', failureKind: 'transient' });
                await backend.create({ ...FAILED_TRANSIENT, id: '33333333-1111-4222-8333-444444444444' });
                await backend.create({ ...FAILED_TRANSIENT, id: '44444444-1111-4222-8333-444444444444', failureKind: 'permanent' });
                await backend.create({ ...FAILED_TRANSIENT, id: '55555555-1111-4222-8333-444444444444', failureKind: 'expired' });
                insertCorrupt('bad-1', { state: 'sending' });
                insertCorrupt('bad-2', { state: 'executed' });

                expect(await backend.listOpen()).toEqual([{ ...UNVERIFIED, id: LOW_UUID }, { ...FAILED_TRANSIENT, id: '33333333-1111-4222-8333-444444444444' }, SENDING, { ...BASE_ACTION, id: HIGH_UUID }]);
                expectUnreadableWarnings('listOpen', ['bad-1']);
            });

            test('skips a refused row that no claim could have written, so it is never sent', async () => {
                insertRaw({ ...FAILED_TRANSIENT_ROW, first_claimed_at: null });

                expect(await backend.listOpen()).toEqual([]);
                expectUnreadableWarnings('listOpen', [ACTION_UUID]);
            });
        });

        describe('listOutcomeReportWork', () => {
            const ESCALATE_BEFORE = '2026-03-29T12:00:00.000Z';
            const DUE: UnverifiedApprovedOutboundAction = { ...REPORTED, updatedAt: ESCALATE_BEFORE };

            test('lists the pending reports in any state and the unescalated unverified rows due, in id order', async () => {
                await backend.create({ ...EXECUTED, id: HIGH_UUID });
                await backend.create({ ...DUE, id: LOW_UUID });
                await backend.create({ ...UNVERIFIED, escalated: true });
                insertCorrupt('bad-1', { outcome_report_pending: 1 });

                expect(await backend.listOutcomeReportWork(ESCALATE_BEFORE)).toEqual([{ ...DUE, id: LOW_UUID }, { ...UNVERIFIED, escalated: true }, { ...EXECUTED, id: HIGH_UUID }]);
                expectUnreadableWarnings('listOutcomeReportWork', ['bad-1']);
            });

            const excluded: [string, ApprovedOutboundAction][] = [
                ['a report marker that is false', { ...EXECUTED, outcomeReportPending: false }],
                ['an unverified row whose outcome became unknown after the cutoff', { ...DUE, updatedAt: '2026-03-29T12:00:00.001Z' }],
                ['an unverified row already escalated', { ...DUE, escalated: true }],
                ['an unverified row whose escalated marker is present though false', { ...DUE, escalated: false }],
                ['a row due by age that is not unverified', { ...FAILED_TRANSIENT, updatedAt: '2026-03-28T00:00:00.000Z' }],
            ];
            test.each(excluded)('leaves out %s', async (_name, action) => {
                await backend.create(action);

                expect(await backend.listOutcomeReportWork(ESCALATE_BEFORE)).toEqual([]);
            });
        });
    });

    describe('transactions', () => {
        const writes: [string, () => Promise<unknown>][] = [
            ['create', async () => backend.create(BASE_ACTION)],
            ['claim', async () => backend.claim(BASE_ACTION)],
            ['settleClaim', async () => backend.settleClaim(SENDING, { state: 'executed' })],
            ['resolveUnverified', async () => backend.resolveUnverified(UNVERIFIED, 'executed')],
            ['escalate', async () => backend.escalate(REPORTED)],
            ['markOutcomeReported', async () => backend.markOutcomeReported(EXECUTED)],
            ['markAdminNotified', async () => backend.markAdminNotified(UNVERIFIED)],
            ['expire', async () => backend.expire(BASE_ACTION)],
            ['deleteExpired', async () => backend.deleteExpired(createEpochSeconds(1))],
        ];
        test.each(writes)('%s writes in its own immediate transaction, so it refuses to run inside another', async (_method, write) => {
            db.run('BEGIN');

            const thrown = await thrownBy(write());

            db.run('ROLLBACK');
            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context.location).toBe('immediateTransaction');
        });
    });
});

import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ErrorCode, InvariantViolationError, StorageError } from '@/errors';
import { ApprovedOutboundActionBackend } from '@/services/approved-outbound-action/backend';
import type { ApprovedOutboundAction, ClaimedApprovedOutboundAction, UnverifiedApprovedOutboundAction } from '@/services/approved-outbound-action/types';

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
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
        mockLogger.warn.mockClear();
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

        test('a second create of the same id replaces the row, as the old unconditional put did', async () => {
            await backend.create(UNVERIFIED);
            await backend.create(BASE_ACTION);

            expect(await backend.get(ACTION_UUID)).toStrictEqual(BASE_ACTION);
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

        test('a refused replacement leaves the stored row alone', async () => {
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

        test('does not filter out an expired row (design 4.5: only memories filter on read)', async () => {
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

    describe('resetForRetry', () => {
        /** The error a reset that lost its guard throws. */
        function lostReset(): StorageError {
            return new StorageError(
                `ApprovedOutboundActionBackend.resetForRetry: action ${ACTION_UUID} changed since it was read; not reset`,
                ErrorCode.STORAGE_ERROR,
                { id: ACTION_UUID }
            );
        }

        async function expectLostReset(reset: Promise<void>): Promise<void> {
            const thrown = await thrownBy(reset);
            expect(thrown).toBeInstanceOf(StorageError);
            expect((thrown as StorageError).message).toBe(lostReset().message);
            expect((thrown as StorageError).context).toEqual({ id: ACTION_UUID });
            expect((thrown as StorageError).code).toBe(ErrorCode.STORAGE_ERROR);
        }

        test('guard held: failed(transient) -> approved, the whole row rewritten without the failure or its report', async () => {
            insertRaw({ ...FAILED_TRANSIENT_ROW, outcome_report_pending: 1, outcome_notified: 1, expires_at: 1 });

            await backend.resetForRetry(ACTION_UUID);

            expect(rawRow()).toEqual(rowFor({ last_error: 'socket hang up', first_claimed_at: '2026-03-30T10:30:00.000Z', updated_at: NOW }));
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('logs a warning and writes nothing when the action is not found', async () => {
            await backend.resetForRetry(ACTION_UUID);

            expect(rowCount('approved_actions')).toBe(0);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ id: ACTION_UUID }, 'ApprovedOutboundActionBackend.resetForRetry: action not found');
        });

        const illegal: [string, Row, string][] = [
            ['executed', rowFor({ state: 'executed', first_claimed_at: CREATED_AT }), 'illegal transition executed -> approved'],
            ['failed(permanent)', { ...FAILED_TRANSIENT_ROW, failure_kind: 'permanent' }, 'illegal transition failed(permanent) -> approved'],
            ['sending', SENDING_ROW, 'illegal transition sending -> approved'],
        ];
        test.each(illegal)('refuses to reset a %s row with an InvariantViolationError, writing nothing', async (_name, row, message) => {
            insertRaw(row);

            const thrown = await thrownBy(backend.resetForRetry(ACTION_UUID));

            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).message).toContain(message);
            expect(rawRow()).toEqual(row);
        });

        test('throws the ZodError a stored row the schema rejects throws on a read, writing nothing', async () => {
            insertRaw({ ...FAILED_TRANSIENT_ROW, approval_channel_id: 'admin-review' });

            expect(await thrownBy(backend.resetForRetry(ACTION_UUID))).toBeInstanceOf(ZodError);
            expect(rawRow()).toEqual({ ...FAILED_TRANSIENT_ROW, approval_channel_id: 'admin-review' });
        });

        test('a stored row whose params text does not parse is an unreadable row: throws a ZodError, writing nothing', async () => {
            insertUnparseable(FAILED_TRANSIENT_ROW);
            const before = rawRow();

            expect(await thrownBy(backend.resetForRetry(ACTION_UUID))).toBeInstanceOf(ZodError);
            expect(rawRow()).toEqual(before);
        });

        // Contract C2: the write lock is taken before the first read, so no writer can commit
        // between the reset's read of the row and its rewrite.
        test('reads the row inside the write transaction', async () => {
            insertRaw(FAILED_TRANSIENT_ROW);
            const query = db.query.bind(db) as (sql: string) => unknown;
            const openAtRead: boolean[] = [];
            spyOn(db, 'query').mockImplementation(((sql: string) => {
                if(sql.startsWith('SELECT * FROM approved_actions')) {
                    openAtRead.push(db.inTransaction);
                }
                return query(sql);
                // double cast: the spy's replacement forwards every call to the real, generically typed `query`.
            }) as unknown as typeof db.query);

            await backend.resetForRetry(ACTION_UUID);

            expect(openAtRead).toEqual([true]);
            expect(rawRow()).toEqual(rowFor({ last_error: 'socket hang up', first_claimed_at: '2026-03-30T10:30:00.000Z', updated_at: NOW }));
        });

        test('a replacement committed right after the call starts is not overwritten with a stale read of the original', async () => {
            insertRaw(FAILED_TRANSIENT_ROW);
            const replacement: ApprovedOutboundAction = { ...FAILED_TRANSIENT, params: { text: 'replacement' } };

            const reset = backend.resetForRetry(ACTION_UUID);
            await backend.create(replacement);
            await reset;

            expect(rawRow()).toEqual({
                ...FAILED_TRANSIENT_ROW,
                params:     '{"text":"replacement"}',
                expires_at: (Date.parse(NOW) / 1000) + (30 * 86_400),
            });
        });

        test('a reset after a replacement was committed is built from the replacement', async () => {
            insertRaw(FAILED_TRANSIENT_ROW);
            await backend.create({ ...FAILED_TRANSIENT, params: { text: 'replacement' } });

            await backend.resetForRetry(ACTION_UUID);

            expect(rawRow()).toEqual(rowFor({
                params:           '{"text":"replacement"}',
                last_error:       'socket hang up',
                first_claimed_at: '2026-03-30T10:30:00.000Z',
                updated_at:       NOW,
                expires_at:       EXPECTED_TTL,
            }));
        });

        test('logs the not-found warning after the transaction has ended', async () => {
            const openWhenLogged: boolean[] = [];
            mockLogger.warn.mockImplementationOnce(() => {
                openWhenLogged.push(db.inTransaction);
                return mockLogger;
            });

            await backend.resetForRetry(ACTION_UUID);

            expect(openWhenLogged).toEqual([false]);
        });

        test('guard lost on state: an unverified row (a legal move to approved, but not a retry) is never reset', async () => {
            insertRaw({ ...UNVERIFIED_ROW, failure_kind: 'transient' });

            await expectLostReset(backend.resetForRetry(ACTION_UUID));
            expect(rawRow()).toEqual({ ...UNVERIFIED_ROW, failure_kind: 'transient' });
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

    const markers: [string, (action: ApprovedOutboundAction) => Promise<boolean>, (row: Row) => Row][] = [
        [
            'markOutcomeNotified',
            async (action: ApprovedOutboundAction): Promise<boolean> => backend.markOutcomeNotified(action),
            (row: Row): Row => ({ ...row, outcome_notified: 1 }),
        ],
        [
            'markOutcomeReported',
            async (action: ApprovedOutboundAction): Promise<boolean> => backend.markOutcomeReported(action),
            (row: Row): Row => ({ ...row, outcome_report_pending: null, outcome_notified: null }),
        ],
    ];
    describe.each(markers)('%s', (_method, mark, marked) => {
        test('guard held: returns true and changes only its marker columns, leaving updatedAt', async () => {
            const row = rowFor({ ...EXECUTED_ROW, outcome_notified: 0, last_error: 'x', ambiguous_sends: 2 });
            insertRaw(row);

            expect(await mark({ ...EXECUTED, outcomeNotified: false, lastError: 'x', ambiguousSends: 2 })).toBe(true);
            expect(rawRow()).toEqual(marked(row));
        });

        test('guard held for an unverified row with its interim report pending', async () => {
            insertRaw(UNVERIFIED_ROW);

            expect(await mark(UNVERIFIED)).toBe(true);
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

            expect(await mark(EXECUTED)).toBe(false);
            expect(rawRow()).toEqual(before);
        });

        test('returns false, writing nothing, when the row does not exist', async () => {
            expect(await mark(EXECUTED)).toBe(false);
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
                    { item: expect.objectContaining({ id }), error: expect.any(String) },
                    `ApprovedOutboundActionBackend.${operation}: failed to parse action`,
                ]);
            }
        }

        describe('a row whose params text json_valid accepts but does not parse', () => {
            /** An approved row: selected by listAll, listByState('approved') and listOpen. */
            const OPEN_UNPARSEABLE_ROW = rowFor({ id: LOW_UUID });
            /** An executed row holding a pending outcome report: selected by listOutcomeReportWork. */
            const UNPARSEABLE_ROW = rowFor({ id: LOW_UUID, state: 'executed', first_claimed_at: CREATED_AT, outcome_report_pending: 1 });

            function expectUnparseableWarning(operation: string, row: Row): void {
                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    { item: { ...row, params: UNPARSEABLE_PARAMS }, error: expect.stringContaining('expected record') },
                    `ApprovedOutboundActionBackend.${operation}: failed to parse action`
                );
            }

            test('listAll skips it, counts it and logs it, still listing the readable rows', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                insertUnparseable(OPEN_UNPARSEABLE_ROW);

                expect(await backend.listAll()).toEqual({ actions: [{ ...BASE_ACTION, id: HIGH_UUID }], unreadable: 1 });
                expectUnparseableWarning('listAll', OPEN_UNPARSEABLE_ROW);
            });

            test('listByState skips it and logs it', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                insertUnparseable(OPEN_UNPARSEABLE_ROW);

                expect(await backend.listByState('approved')).toEqual([{ ...BASE_ACTION, id: HIGH_UUID }]);
                expectUnparseableWarning('listByState', OPEN_UNPARSEABLE_ROW);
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
                expect(mockLogger.warn.mock.calls[0][0]).toEqual({ item: rowFor({ id: 'bad-1' }), error: expect.stringContaining('Invalid UUID') });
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

        describe('listByState', () => {
            test('lists only the rows in the given state, in id order, skipping unreadable ones with a warning', async () => {
                await backend.create({ ...FAILED_TRANSIENT, id: HIGH_UUID });
                await backend.create(BASE_ACTION);
                await backend.create({ ...FAILED_TRANSIENT, id: LOW_UUID });
                insertCorrupt('bad-1', { state: 'failed' });

                expect(await backend.listByState('failed')).toEqual([{ ...FAILED_TRANSIENT, id: LOW_UUID }, { ...FAILED_TRANSIENT, id: HIGH_UUID }]);
                expectUnreadableWarnings('listByState', ['bad-1']);
            });

            test('skips a failed row no claim could have written, so a reconnect never resets it', async () => {
                insertRaw({ ...FAILED_TRANSIENT_ROW, first_claimed_at: null });

                expect(await backend.listByState('failed')).toEqual([]);
                expectUnreadableWarnings('listByState', [ACTION_UUID]);
            });

            test('returns an empty array when nothing matches', async () => {
                await backend.create(BASE_ACTION);

                expect(await backend.listByState('executed')).toEqual([]);
            });
        });

        describe('listOpen', () => {
            test('lists approved, sending and unverified rows in id order across states, not executed or failed ones', async () => {
                await backend.create({ ...BASE_ACTION, id: HIGH_UUID });
                await backend.create({ ...UNVERIFIED, id: LOW_UUID });
                await backend.create(SENDING);
                await backend.create({ ...EXECUTED, id: '22222222-1111-4222-8333-444444444444' });
                await backend.create({ ...FAILED_TRANSIENT, id: '33333333-1111-4222-8333-444444444444' });
                insertCorrupt('bad-1', { state: 'sending' });
                insertCorrupt('bad-2', { state: 'executed' });

                expect(await backend.listOpen()).toEqual([{ ...UNVERIFIED, id: LOW_UUID }, SENDING, { ...BASE_ACTION, id: HIGH_UUID }]);
                expectUnreadableWarnings('listOpen', ['bad-1']);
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
            ['markOutcomeNotified', async () => backend.markOutcomeNotified(EXECUTED)],
            ['markOutcomeReported', async () => backend.markOutcomeReported(EXECUTED)],
            ['markAdminNotified', async () => backend.markAdminNotified(UNVERIFIED)],
            ['resetForRetry', async () => backend.resetForRetry(ACTION_UUID)],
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

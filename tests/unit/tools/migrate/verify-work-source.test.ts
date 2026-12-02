import { describe, expect, test } from 'bun:test';
import { adminPing } from '../../../../tools/migrate/verify/admin-ping';
import { allowlistSaga } from '../../../../tools/migrate/verify/allowlist-saga';
import { approvedAction } from '../../../../tools/migrate/verify/approved-action';
import { bskyRejection } from '../../../../tools/migrate/verify/bsky-rejection';
import { InvalidSource, type Expectation, type Source } from '../../../../tools/migrate/verify/model';

const id = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
const at = '2027-01-13T01:00:00.000Z';
const TTL = 1_800_000_001;

const saga: Source = {
    PK:     'ALLOWLIST#SAGA',
    SK:     `SAGA#${id}`,
    fields: { TTL, id, state: 'pending_review', identifierValue: '', addedBy: 'outbound-approval', platform: 'bsky', createdAt: at, updatedAt: at, fuzzyMatches: ['alice'], matchIndex: 0 },
};
const action: Source = {
    PK:     'APPROVAL#SAGA',
    SK:     `SAGA#${id}`,
    fields: { TTL, id, state: 'approved', type: 'email_send', params: {}, approvalCard: { channelId: '101', messageId: '102' }, createdAt: at, updatedAt: at },
};
const ping: Source = { PK: 'APPROVAL#ADMIN_PING', SK: `SAGA#${id}`, fields: { TTL } };
const rejection: Source = {
    PK:     'BSKY#REJECTED',
    SK:     `REJECTION#${id}`,
    fields: { TTL, uuid: id, type: 'reply', text: '', targetHandle: 'user.example.test', parentUri: 'at://parent', parentCid: 'cid', rootUri: 'at://root', rootCid: 'root-cid', reason: '', rejectedAt: at },
};

type Expector = (source: Source) => Expectation;

const validators: [string, Expector, Source][] = [
    ['allowlist saga', allowlistSaga, saga],
    ['approved action', approvedAction, action],
    ['admin ping', adminPing, ping],
    ['Bluesky rejection', bskyRejection, rejection],
];

describe('verify work source expectations', () => {
    test('keeps absent approved action fields as SQL NULL and does not synthesize a first claim', () => {
        expect(approvedAction(action)).toEqual({
            expiresAt: TTL,
            rows:      [{
                table:  'approved_actions',
                values: {
                    id,
                    state:                  'approved',
                    type:                   'email_send',
                    params:                 {},
                    approval_channel_id:    '101',
                    approval_message_id:    '102',
                    claim_id:               null,
                    failure_kind:           null,
                    last_error:             null,
                    first_claimed_at:       null,
                    ambiguous_sends:        null,
                    resolved_by:            null,
                    outcome_report_pending: null,
                    outcome_notified:       null,
                    escalated:              null,
                    created_at:             at,
                    updated_at:             at,
                    expires_at:             TTL,
                },
            }],
        });
    });

    test.each(validators)('%s rejects wrong partition, wrong key shape, extra data and malformed TTL', (_name, derive, source) => {
        const { TTL: _expiry, ...withoutExpiry } = source.fields;
        expect(() => derive({ ...source, PK: 'WRONG#PARTITION' })).toThrow(InvalidSource);
        expect(() => derive({ ...source, SK: `wrong-prefix#${id}` })).toThrow(InvalidSource);
        expect(() => derive({ ...source, fields: withoutExpiry })).toThrow();
        expect(() => derive({ ...source, fields: { ...source.fields, TTL: '1800000001' } })).toThrow();
        expect(() => derive({ ...source, fields: { ...source.fields, TTL: -1 } })).toThrow();
        expect(() => derive({ ...source, fields: { ...source.fields, TTL: 42.5 } })).toThrow();
        expect(() => derive({ ...source, fields: { ...source.fields, unknownField: false } })).toThrow();
    });

    test('rejects a saga with a different body id, invalid cursor, or a field belonging to another state', () => {
        expect(() => allowlistSaga({ ...saga, SK: `SAGA#${otherId}` })).toThrow(InvalidSource);
        expect(() => allowlistSaga({ ...saga, fields: { ...saga.fields, matchIndex: 1 } })).toThrow();
        expect(() => allowlistSaga({ ...saga, fields: { ...saga.fields, state: 'pending_name' } })).toThrow();
    });

    test('rejects an action with a different body id, wrong marker type, invalid state metadata or non-JSON params', () => {
        expect(() => approvedAction({ ...action, SK: `SAGA#${otherId}` })).toThrow(InvalidSource);
        expect(() => approvedAction({ ...action, fields: { ...action.fields, escalated: 0 } })).toThrow();
        expect(() => approvedAction({ ...action, fields: { ...action.fields, state: 'sending' } })).toThrow();
        expect(() => approvedAction({ ...action, fields: { ...action.fields, state: 'failed', firstClaimedAt: at } })).toThrow();
        expect(() => approvedAction({ ...action, fields: { ...action.fields, params: { nested: new Set(['x']) } } })).toThrow();
    });

    test.each(['sending', 'executed', 'unverified'])('accepts a claimed action in the %s state', (state) => {
        const claimed = { ...action, fields: { ...action.fields, state, firstClaimedAt: at } };
        expect(approvedAction(claimed).rows[0]?.values).toMatchObject({ state, first_claimed_at: at });
    });

    test.each(['bsky_reply', 'bsky_dm', 'email_send'])('accepts a %s action', (type) => {
        expect(approvedAction({ ...action, fields: { ...action.fields, type } }).rows[0]?.values.type).toBe(type);
    });

    test.each(['transient', 'permanent'])('accepts a %s failure', (failureKind) => {
        const failed = { ...action, fields: { ...action.fields, state: 'failed', failureKind, firstClaimedAt: at } };
        expect(approvedAction(failed).rows[0]?.values).toMatchObject({ state: 'failed', failure_kind: failureKind });
        expect(() => approvedAction({ ...failed, fields: { ...failed.fields, failureKind: 'other' } })).toThrow();
    });

    test('fails closed when validating JSON would silently drop a map entry', () => {
        const map = Object.fromEntries([['__proto__', 'must not disappear']]);
        expect(() => approvedAction({ ...action, fields: { ...action.fields, params: { nested: map } } })).toThrow();
    });

    test('rejects an admin ping with a malformed action id, a partial message, or an explicit NULL message', () => {
        expect(() => adminPing({ ...ping, SK: 'SAGA#not-an-id' })).toThrow();
        expect(() => adminPing({ ...ping, SK: `wrong-SAGA#${id}` })).toThrow(InvalidSource);
        expect(() => adminPing({ ...ping, fields: { ...ping.fields, message: { channelId: '101' } } })).toThrow();
        expect(() => adminPing({ ...ping, fields: { ...ping.fields, message: null } })).toThrow();
    });

    test('rejects a different rejection body id or parent or complete root strong refs the reader cannot represent', () => {
        expect(() => bskyRejection({ ...rejection, SK: `REJECTION#${otherId}` })).toThrow(InvalidSource);
        expect(() => bskyRejection({ ...rejection, fields: { ...rejection.fields, parentUri: 'invalid' } })).toThrow();
        expect(() => bskyRejection({ ...rejection, fields: { ...rejection.fields, parentCid: '' } })).toThrow();
        expect(() => bskyRejection({ ...rejection, fields: { ...rejection.fields, rootUri: 'invalid' } })).toThrow();
        expect(() => bskyRejection({ ...rejection, fields: { ...rejection.fields, rootCid: '' } })).toThrow();
    });
});

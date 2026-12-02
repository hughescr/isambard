import type { Database } from 'bun:sqlite';

interface WireValue {
    S?:    string
    N?:    string
    BOOL?: boolean
    M?:    Record<string, WireValue>
    L?:    WireValue[]
    SS?:   string[]
    NULL?: boolean
}

type SqlValue = string | number | null;
type Change = [column: string, sqlValue: SqlValue, expected: unknown, found: unknown];

export interface WorkFixture {
    store:     'outbox' | 'allowlistSaga' | 'approvedAction' | 'adminPing' | 'bskyRejection'
    table:     string
    identity:  string
    keyValues: SqlValue[]
    keys:      { PK: string, SK: string }
    fields:    Record<string, WireValue>
    insert:    (db: Database) => void
    changes:   Change[]
}

const created = '2027-01-13T01:00:00.000Z';
const updated = '2027-01-13T02:00:00.000Z';
const firstClaimed = '2027-01-13T01:01:00.000Z';
const expiresAt = 1_800_000_001;
const id = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
const TTL = { N: '1800000001' };

const outboxFields = {
    id:          { S: id },
    createdAt:   { S: created },
    type:        { S: 'agent_response' },
    service:     { S: 'discord' },
    destination: { S: '202' },
    payload:     { M: { text: { S: '' }, embeds: { L: [{ M: { description: { S: 'included' } } }] } } },
    dedupeKey:   { S: 'tokens#one' },
    epoch:       { N: '0' },
    origin:      { S: 'notification' },
};
export const outbox: WorkFixture = {
    store:     'outbox',
    table:     'outbox',
    identity:  'service,priority,dedupe_key',
    keyValues: ['discord', 0, 'tokens#one'],
    keys:      { PK: 'OUTBOX#discord', SK: 'ITEM#0#tokens#one' },
    fields:    { ...outboxFields, priority: { S: 'high' }, progress: { M: { attemptCount: { N: '2' } } }, TTL },
    insert(db) {
        db.run(`INSERT INTO outbox (service, priority, dedupe_key, item, expires_at)
            VALUES ('discord', 0, 'tokens#one', '{}', 1800000001)`);
    },
    changes: [],
};

const sagaBase = {
    id:              { S: id },
    platform:        { S: 'email' },
    identifierValue: { S: 'user@example.test' },
    displayNameHint: { S: '' },
    addedBy:         { S: 'outbound-approval' },
    createdAt:       { S: created },
    updatedAt:       { S: updated },
};
const sagaBody = { id, platform: 'email', identifierValue: 'user@example.test', displayNameHint: '', addedBy: 'outbound-approval', createdAt: created, updatedAt: updated };

function sagaFixture(state: string, stateFields: Record<string, WireValue>, stateBody: Record<string, unknown>): WorkFixture {
    const body = { ...sagaBody, state, ...stateBody };
    const alteredBody = { ...body, fuzzyMatches: ['person-two', 'person-one'] };
    return {
        store:     'allowlistSaga',
        table:     'allowlist_sagas',
        identity:  'id',
        keyValues: [id],
        keys:      { PK: 'ALLOWLIST#SAGA', SK: `SAGA#${id}` },
        fields:    { ...sagaBase, state: { S: state }, ...stateFields, TTL },
        insert(db) {
            db.run(`INSERT INTO allowlist_sagas (id, state, saga, created_at, updated_at, expires_at)
                VALUES (?, ?, ?, ?, ?, 1800000001)`, [id, state, JSON.stringify(body), created, updated]);
        },
        changes: [
            ['id', otherId, id, otherId],
            ['state', 'completed', state, 'completed'],
            ['saga', JSON.stringify(alteredBody), body, alteredBody],
            ['created_at', updated, created, updated],
            ['updated_at', created, updated, created],
            ['expires_at', expiresAt + 1, expiresAt, expiresAt + 1],
        ],
    };
}

export const saga = sagaFixture(
    'pending_review',
    { adminDisplayName: { S: 'Contact' }, fuzzyMatches: { L: [{ S: 'person-one' }, { S: 'person-two' }] }, matchIndex: { N: '1' } },
    { adminDisplayName: 'Contact', fuzzyMatches: ['person-one', 'person-two'], matchIndex: 1 }
);
export const sagaStates = [
    ['pending_name', sagaFixture('pending_name', {}, {})],
    ['pending_review with ordered matches', saga],
    ['completed', sagaFixture('completed', { resultPersonId: { S: 'person-two' } }, { resultPersonId: 'person-two' })],
] as const;

interface Markers {
    outcomeReportPending: boolean | undefined
    outcomeNotified:      boolean | undefined
    escalated:            boolean | undefined
}

const allMarkers: Markers = { outcomeReportPending: true, outcomeNotified: false, escalated: true };

function boolField(name: string, value: boolean | undefined): Record<string, WireValue> {
    return value === undefined ? {} : { [name]: { BOOL: value } };
}

function sqlBool(value: boolean | undefined): number | null {
    return value === undefined ? null : Number(value);
}

function actionFixture({ outcomeReportPending, outcomeNotified, escalated }: Markers): WorkFixture {
    const params = { subject: '', to: ['one@example.test', 'two@example.test'], inline: { sent: false, info: null } };
    const alteredParams = { ...params, to: ['two@example.test', 'one@example.test'] };
    return {
        store:     'approvedAction',
        table:     'approved_actions',
        identity:  'id',
        keyValues: [id],
        keys:      { PK: 'APPROVAL#SAGA', SK: `SAGA#${id}` },
        fields:    {
            id:             { S: id },
            state:          { S: 'failed' },
            type:           { S: 'email_send' },
            params:         { M: { subject: { S: '' }, to: { L: [{ S: 'one@example.test' }, { S: 'two@example.test' }] }, inline: { M: { sent: { BOOL: false }, info: { NULL: true } } } } },
            approvalCard:   { M: { channelId: { S: '201' }, messageId: { S: '202' } } },
            claimId:        { S: otherId },
            failureKind:    { S: 'transient' },
            lastError:      { S: '' },
            firstClaimedAt: { S: firstClaimed },
            ambiguousSends: { N: '0' },
            resolvedBy:     { S: 'admin' },
            ...boolField('outcomeReportPending', outcomeReportPending),
            ...boolField('outcomeNotified', outcomeNotified),
            ...boolField('escalated', escalated),
            createdAt:      { S: created },
            updatedAt:      { S: updated },
            TTL,
        },
        insert(db) {
            db.run(`INSERT INTO approved_actions (id, state, type, params, approval_channel_id, approval_message_id,
                claim_id, failure_kind, last_error, first_claimed_at, ambiguous_sends, resolved_by,
                outcome_report_pending, outcome_notified, escalated, created_at, updated_at, expires_at)
                VALUES (?, 'failed', 'email_send', ?, '201', '202', ?, 'transient', '', ?, 0, 'admin', ?, ?, ?, ?, ?, 1800000001)`,
            [id, JSON.stringify(params), otherId, firstClaimed, sqlBool(outcomeReportPending), sqlBool(outcomeNotified), sqlBool(escalated), created, updated]);
        },
        changes: [
            ['id', otherId, id, otherId],
            ['state', 'unverified', 'failed', 'unverified'],
            ['type', 'bsky_reply', 'email_send', 'bsky_reply'],
            ['params', JSON.stringify(alteredParams), params, alteredParams],
            ['approval_channel_id', '203', '201', '203'],
            ['approval_message_id', '204', '202', '204'],
            ['claim_id', null, otherId, null],
            ['failure_kind', 'permanent', 'transient', 'permanent'],
            ['last_error', null, '', null],
            ['first_claimed_at', null, firstClaimed, null],
            ['ambiguous_sends', null, 0, null],
            ['resolved_by', null, 'admin', null],
            ['outcome_report_pending', null, sqlBool(outcomeReportPending), null],
            ['outcome_notified', null, sqlBool(outcomeNotified), null],
            ['escalated', 0, sqlBool(escalated), 0],
            ['created_at', updated, created, updated],
            ['updated_at', created, updated, created],
            ['expires_at', expiresAt + 1, expiresAt, expiresAt + 1],
        ],
    };
}

export const action = actionFixture(allMarkers);
const markerNames = ['outcomeReportPending', 'outcomeNotified', 'escalated'] as const;
export const actionMarkers = markerNames.flatMap(marker => [
    [marker, 'absent', actionFixture({ ...allMarkers, [marker]: undefined })] as const,
    [marker, 'false', actionFixture({ ...allMarkers, [marker]: false })] as const,
    [marker, 'true', actionFixture({ ...allMarkers, [marker]: true })] as const,
]);

function pingFixture(withMessage: boolean): WorkFixture {
    return {
        store:     'adminPing',
        table:     'approved_action_admin_pings',
        identity:  'action_id',
        keyValues: [id],
        keys:      { PK: 'APPROVAL#ADMIN_PING', SK: `SAGA#${id}` },
        fields:    { ...(withMessage ? { message: { M: { channelId: { S: '301' }, messageId: { S: '302' } } } } : {}), TTL },
        insert(db) {
            // No action row: the ping intentionally survives independently of it.
            db.run(`INSERT INTO approved_action_admin_pings (action_id, channel_id, message_id, expires_at)
                VALUES (?, ?, ?, 1800000001)`, [id, withMessage ? '301' : null, withMessage ? '302' : null]);
        },
        changes: [
            ['action_id', otherId, id, otherId],
            ['channel_id', '303', '301', '303'],
            ['message_id', null, '302', null],
            ['expires_at', expiresAt + 1, expiresAt, expiresAt + 1],
        ],
    };
}

export const ping = pingFixture(true);
export const noPingMessage = pingFixture(false);

const rejectedAt = '2027-01-13T04:00:00.000Z';
const parentUri = 'at://did:example:author/app.bsky.feed.post/example';
const rootUri = 'at://did:example:author/app.bsky.feed.post/root';
const replyFields = { targetHandle: { S: 'author.example.test' }, parentUri: { S: parentUri }, parentCid: { S: 'parent-cid' } };
const replyBody = { targetHandle: 'author.example.test', parentUri, parentCid: 'parent-cid' };

function rejectionFixture(type: string, typeFields: Record<string, WireValue>, typeBody: Record<string, unknown>): WorkFixture {
    const rejectionBody = { type, uuid: id, text: '', reason: 'needs revision', rejectedAt, ...typeBody };
    const alteredBody = { ...rejectionBody, parentCid: 'altered-cid' };
    return {
        store:     'bskyRejection',
        table:     'bsky_rejections',
        identity:  'uuid',
        keyValues: [id],
        keys:      { PK: 'BSKY#REJECTED', SK: `REJECTION#${id}` },
        fields:    { type: { S: type }, uuid: { S: id }, text: { S: '' }, reason: { S: 'needs revision' }, rejectedAt: { S: rejectedAt }, ...typeFields, TTL },
        insert(db) {
            db.run(`INSERT INTO bsky_rejections (uuid, rejected_at, rejection, expires_at)
                VALUES (?, ?, ?, 1800000001)`, [id, rejectedAt, JSON.stringify(rejectionBody)]);
        },
        changes: [
            ['uuid', otherId, id, otherId],
            ['rejected_at', updated, rejectedAt, updated],
            ['rejection', JSON.stringify(alteredBody), rejectionBody, alteredBody],
            ['expires_at', expiresAt + 1, expiresAt, expiresAt + 1],
        ],
    };
}

export const rejection = rejectionFixture('reply', { ...replyFields, rootUri: { S: rootUri }, rootCid: { S: 'root-cid' } }, { ...replyBody, rootUri, rootCid: 'root-cid' });
export const rejectionVariants = [
    ['reply with root', rejection],
    ['reply without root', rejectionFixture('reply', replyFields, replyBody)],
    ['reply with independently present root URI', rejectionFixture('reply', { ...replyFields, rootUri: { S: rootUri } }, { ...replyBody, rootUri })],
    ['reply with independently present root CID', rejectionFixture('reply', { ...replyFields, rootCid: { S: 'root-cid' } }, { ...replyBody, rootCid: 'root-cid' })],
    ['DM with ordered recipients', rejectionFixture('dm', {
        recipientHandles: { L: [{ S: 'one.example.test' }, { S: 'two.example.test' }] }, convoId: { S: 'conversation' },
    }, { recipientHandles: ['one.example.test', 'two.example.test'], convoId: 'conversation' })],
] as const;

export const fixtures = [saga, action, ping, rejection];

export function expired(fixture: WorkFixture): WorkFixture {
    const expiry = { N: '1800000000' };
    return {
        ...fixture,
        fields: { ...fixture.fields, TTL: expiry },
    };
}

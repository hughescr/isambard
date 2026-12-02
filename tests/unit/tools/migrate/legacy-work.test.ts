import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { workReaders } from '../../../../tools/migrate/legacy/work';
import { legacyRow } from './legacy-av-fixtures';

type Kind = (typeof workReaders)[number]['kind'];

function readerFor<K extends Kind>(kind: K): Extract<(typeof workReaders)[number], { kind: K }> {
    const reader = workReaders.find(candidate => candidate.kind === kind);
    if(reader === undefined) {
        throw new Error(`no reader for ${kind}`);
    }
    return reader as Extract<(typeof workReaders)[number], { kind: K }>;
}

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-11-05T12:00:00.000Z';
const LATER = '2026-11-05T12:30:00.000Z';
const TTL = 1_800_000_000;

describe('work readers', () => {
    it('lists the work stores once each, in a stable order', () => {
        expect(workReaders.map(reader => reader.kind)).toEqual(['outbox', 'allowlistSaga', 'approvedAction', 'adminPing']);
    });

    it('claims rows by exact partition so the two APPROVAL# partitions and the saga partition never overlap', () => {
        const pks = ['OUTBOX#discord', 'ALLOWLIST#SAGA', 'APPROVAL#SAGA', 'APPROVAL#ADMIN_PING', 'ALLOWLIST#INDEX', 'APPROVAL#OTHER', 'BSKY#REJECTED'];
        const claimed = pks.map(PK => workReaders.filter(reader => reader.matches({ PK, SK: 'x' })).map(reader => reader.kind));
        expect(claimed).toEqual([['outbox'], ['allowlistSaga'], ['approvedAction'], ['adminPing'], [], [], []]);
    });
});

describe('outbox reader', () => {
    const reader = readerFor('outbox');
    const outboxAttributes = {
        id:                  ID_A, createdAt:           NOW, type:                'agent_response', service:             'discord', destination:         '1234', payload:             { text: 'hello' }, priority:            'high', dedupeKey:           'dk-1',
        progress:            { attemptCount: 0 }, epoch:               3, TTL, outboxRowGeneration: ID_B,
    };
    const outboxRow = (attributes: Record<string, unknown> = {}, sk = 'ITEM#0#dk-1', pk = 'OUTBOX#discord') => legacyRow({ PK: pk, SK: sk }, { ...outboxAttributes, ...attributes });

    it('decodes the item and exposes the columns the key carried', () => {
        const { keys, value } = outboxRow();
        expect<unknown>(reader.read(keys, value)).toEqual({
            service:       'discord',
            priority:      'high',
            priorityRank:  0,
            dedupeKey:     'dk-1',
            nextAttemptAt: undefined,
            item:          {
                id:          ID_A, createdAt:   NOW, type:        'agent_response', service:     'discord', destination: '1234', payload:     { text: 'hello' }, priority:    'high', dedupeKey:   'dk-1',
                progress:    { attemptCount: 0 }, epoch:       3,
            },
        });
    });

    it('maps each priority character to its rank and keeps a dedupe key that contains the separator', () => {
        const ranks = [['high', '0'], ['medium', '1'], ['low', '2']].map(([priority, char]) => {
            const { keys, value } = outboxRow({ priority, dedupeKey: 'a#b' }, `ITEM#${char}#a#b`);
            return reader.read(keys, value);
        });
        expect(ranks.map(row => [row.priority, row.priorityRank, row.dedupeKey])).toEqual([['high', 0, 'a#b'], ['medium', 1, 'a#b'], ['low', 2, 'a#b']]);
    });

    it('exposes the next attempt time and keeps every optional progress and item field', () => {
        const { keys, value } = outboxRow({
            ttl:        TTL,
            origin:     'notification',
            completion: { kind: 'email_approval_card', draftUid: 0, edits: 0 },
            progress:   { attemptCount: 2, nextAttemptAt: LATER, outcome: 'unknown', deliveryToken: 'tok', deliveredParts: 0, pendingDiscard: 'stale_epoch', lastError: 'boom', lastAttemptAt: NOW },
        });
        const row = reader.read(keys, value);
        expect(row.nextAttemptAt).toBe(LATER);
        expect(row.item).toMatchObject({
            ttl:        TTL,
            origin:     'notification',
            completion: { kind: 'email_approval_card', draftUid: 0, edits: 0 },
            progress:   { attemptCount: 2, nextAttemptAt: LATER, outcome: 'unknown', deliveryToken: 'tok', deliveredParts: 0, pendingDiscard: 'stale_epoch', lastError: 'boom', lastAttemptAt: NOW },
        });
    });

    it('rejects a key that disagrees with the item: service, priority character or dedupe key', () => {
        const service = outboxRow({}, 'ITEM#0#dk-1', 'OUTBOX#other');
        expect(() => reader.read(service.keys, service.value)).toThrow('outbox key service differs from the item service');
        const priority = outboxRow({}, 'ITEM#1#dk-1');
        expect(() => reader.read(priority.keys, priority.value)).toThrow('outbox key priority differs from the item priority');
        const dedupeKey = outboxRow({}, 'ITEM#0#dk-2');
        expect(() => reader.read(dedupeKey.keys, dedupeKey.value)).toThrow('outbox key dedupe key differs from the item dedupe key');
    });

    it('keeps a dedupe key that spans lines, which only the sort key regex could lose', () => {
        const { keys, value } = outboxRow({ dedupeKey: 'a\nb' }, 'ITEM#0#a\nb');
        expect(reader.read(keys, value)).toMatchObject({ dedupeKey: 'a\nb' });
    });

    it('rejects a sort key that is not ITEM#<priority>#<dedupe key>', () => {
        for(const sk of ['dk-1', 'ITEM#dk-1', 'ITEM#9#dk-1', 'ITEM#0', 'ITEM##dk-1', 'xITEM#0#dk-1']) {
            const { keys, value } = outboxRow({}, sk);
            expect(() => reader.read(keys, value)).toThrow('outbox sort key is not ITEM#<priority>#<dedupe key>');
        }
    });

    it('rejects an empty service in the key', () => {
        const { keys, value } = outboxRow({}, 'ITEM#0#dk-1', 'OUTBOX#');
        expect(() => reader.read(keys, value)).toThrow('outbox service is empty');
    });

    it('rejects an item ttl that differs from the TTL attribute', () => {
        const { keys, value } = outboxRow({ ttl: TTL + 1 });
        expect(() => reader.read(keys, value)).toThrow('outbox item ttl differs from the TTL attribute');
    });

    it('rejects an item the schema refuses', () => {
        for(const attributes of [{ epoch: -1 }, { destination: undefined }, { payload: { replyToMessageId: '' } }, { type: 'nonsense' }]) {
            const { keys, value } = outboxRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });
});

describe('allowlistSaga reader', () => {
    const reader = readerFor('allowlistSaga');
    const sagaRow = (attributes: Record<string, unknown> = {}, sk = `SAGA#${ID_A}`, pk = 'ALLOWLIST#SAGA') =>
        legacyRow({ PK: pk, SK: sk }, {
            id: ID_A, platform: 'email', identifierValue: 'a@example.com', addedBy: 'outbound-approval', createdAt: NOW, updatedAt: LATER, state: 'pending_name', TTL, ...attributes,
        });

    it('decodes a pending-name saga and exposes the guard column values', () => {
        const { keys, value } = sagaRow({ displayNameHint: 'A' });
        expect(reader.read(keys, value)).toEqual({
            id:        ID_A,
            state:     'pending_name',
            createdAt: NOW,
            updatedAt: LATER,
            saga:      { id: ID_A, platform: 'email', identifierValue: 'a@example.com', displayNameHint: 'A', addedBy: 'outbound-approval', createdAt: NOW, updatedAt: LATER, state: 'pending_name' },
        });
    });

    it('decodes a pending-review saga, keeping a zero cursor and the candidate order', () => {
        const { keys, value } = sagaRow({ state: 'pending_review', adminDisplayName: 'Ada', fuzzyMatches: ['zed', 'abe'], matchIndex: 0 });
        expect(reader.read(keys, value)).toMatchObject({ state: 'pending_review', saga: { adminDisplayName: 'Ada', fuzzyMatches: ['zed', 'abe'], matchIndex: 0 } });
    });

    it('decodes a completed saga and drops review fields that a hand-edited row still carries', () => {
        const { keys, value } = sagaRow({ state: 'completed', resultPersonId: 'ada', adminDisplayName: 'Ada' });
        const row = reader.read(keys, value);
        expect(row.state).toBe('completed');
        expect<unknown>(row.saga).toEqual({
            id: ID_A, platform: 'email', identifierValue: 'a@example.com', addedBy: 'outbound-approval', createdAt: NOW, updatedAt: LATER, state: 'completed', resultPersonId: 'ada',
        });
    });

    it('rejects a sort key that is not SAGA#<id> of the saga', () => {
        for(const sk of [ID_A, `SAGA#${ID_B}`, 'SAGA#', `XXXXX${ID_A}`]) {
            const { keys, value } = sagaRow({}, sk);
            expect(() => reader.read(keys, value)).toThrow('allowlist saga sort key is not SAGA#<id> of the saga');
        }
    });

    it('rejects a saga the schema refuses: out-of-range cursor, no candidates, no result, unknown state', () => {
        for(const attributes of [
            { state: 'pending_review', fuzzyMatches: ['ada'], matchIndex: 1 },
            { state: 'pending_review', fuzzyMatches: [], matchIndex: 0 },
            { state: 'completed' },
            { state: 'abandoned' },
        ]) {
            const { keys, value } = sagaRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });
});

describe('approvedAction reader', () => {
    const reader = readerFor('approvedAction');
    const actionAttributes = {
        id: ID_A, state: 'approved', type: 'bsky_reply', params: { text: 'hi', nested: { list: [1, null, 'x'] } }, approvalCard: { channelId: '111', messageId: '222' }, createdAt: NOW, updatedAt: NOW, TTL,
    };
    const actionRow = (attributes: Record<string, unknown> = {}, sk = `SAGA#${ID_A}`) =>
        legacyRow({ PK: 'APPROVAL#SAGA', SK: sk }, { ...actionAttributes, ...attributes });

    it('decodes the action itself, state included, and drops the TTL wrapper', () => {
        const { keys, value } = actionRow();
        expect(reader.read(keys, value)).toEqual({
            id: ID_A, state: 'approved', type: 'bsky_reply', params: { text: 'hi', nested: { list: [1, null, 'x'] } }, approvalCard: { channelId: '111', messageId: '222' }, createdAt: NOW, updatedAt: NOW,
        });
    });

    it('keeps false and zero markers apart from absent ones, and every optional field', () => {
        const { keys, value } = actionRow({
            state: 'unverified', claimId: undefined, lastError: 'timeout', failureKind: 'transient', outcomeReportPending: false, outcomeNotified: false, escalated: false, resolvedBy: 'admin', firstClaimedAt: LATER, ambiguousSends: 0, params: {},
        });
        const action = reader.read(keys, value);
        expect(action).toMatchObject({
            state: 'unverified', lastError: 'timeout', failureKind: 'transient', outcomeReportPending: false, outcomeNotified: false, escalated: false, resolvedBy: 'admin', firstClaimedAt: LATER, ambiguousSends: 0, params: {},
        });
        expect('claimId' in action).toBe(false);
    });

    it('exposes a sending row with its claim', () => {
        const { keys, value } = actionRow({ state: 'sending', claimId: ID_B, firstClaimedAt: NOW });
        expect(reader.read(keys, value)).toMatchObject({ state: 'sending', claimId: ID_B });
    });

    it('rejects a sort key that is not SAGA#<id> of the action', () => {
        for(const sk of [ID_A, `SAGA#${ID_B}`, 'SAGA#', `XXXXX${ID_A}`]) {
            const { keys, value } = actionRow({}, sk);
            expect(() => reader.read(keys, value)).toThrow('approved action sort key is not SAGA#<id> of the action');
        }
    });

    it('rejects a row the schema refuses: failed without a kind, past approved without a first claim, no card, bad state', () => {
        for(const attributes of [
            { state: 'failed', firstClaimedAt: NOW },
            { state: 'executed' },
            { approvalCard: undefined },
            { approvalCard: { channelId: 'abc', messageId: '222' } },
            { state: 'paused' },
            { params: 'text' },
        ]) {
            const { keys, value } = actionRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });
});

describe('adminPing reader', () => {
    const reader = readerFor('adminPing');
    const pingRow = (attributes: Record<string, unknown> = {}, sk = `SAGA#${ID_A}`) => legacyRow({ PK: 'APPROVAL#ADMIN_PING', SK: sk }, { TTL, ...attributes });

    it('decodes a ping that carried the controls, with the action id from the key', () => {
        const { keys, value } = pingRow({ message: { channelId: '111', messageId: '222' } });
        expect(reader.read(keys, value)).toEqual({ actionId: ID_A, message: { channelId: '111', messageId: '222' } });
    });

    it('decodes a bare ping record with no message', () => {
        const { keys, value } = pingRow();
        expect(reader.read(keys, value)).toEqual({ actionId: ID_A, message: undefined });
    });

    it('rejects a sort key that is not SAGA#<id>', () => {
        for(const sk of [ID_A, 'SAGA#', 'PING#x', `XXXXX${ID_A}`, `XSAGA#${ID_A}`]) {
            const { keys, value } = pingRow({}, sk);
            expect(() => reader.read(keys, value)).toThrow('admin ping sort key is not SAGA#<action id>');
        }
    });

    it('rejects a message that is not a card reference', () => {
        for(const message of [{ channelId: '111' }, { channelId: 'x', messageId: '2' }, 'card']) {
            const { keys, value } = pingRow({ message });
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });
});

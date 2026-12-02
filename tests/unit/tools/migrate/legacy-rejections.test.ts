import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { rejectionReaders } from '../../../../tools/migrate/legacy/rejections';
import { legacyRow } from './legacy-av-fixtures';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const REJECTED_AT = '2026-11-06T09:10:11.000Z';
const TTL = 1_800_000_000;

const [reader] = rejectionReaders;

const replyAttributes = {
    type: 'reply', uuid: ID_A, text: 'a reply', targetHandle: 'ada.example.com', parentUri: 'at://did:plc:a/app.bsky.feed.post/1', parentCid: 'bafy-parent', reason: 'too long', rejectedAt: REJECTED_AT, TTL,
};
const dmAttributes = {
    type: 'dm', uuid: ID_A, text: 'a dm', recipientHandles: ['ada.example.com', 'abe.example.com'], convoId: 'convo-1', reason: 'not allowlisted', rejectedAt: REJECTED_AT, TTL,
};
const rejectionRow = (attributes: Record<string, unknown>, sk = `REJECTION#${ID_A}`) => legacyRow({ PK: 'BSKY#REJECTED', SK: sk }, attributes);

describe('rejection readers', () => {
    it('lists the one Bluesky rejection reader', () => {
        expect(rejectionReaders.map(candidate => candidate.kind)).toEqual(['bskyRejection']);
    });

    it('claims only the rejection partition', () => {
        expect(reader.matches({ PK: 'BSKY#REJECTED', SK: 'x' })).toBe(true);
        expect(reader.matches({ PK: 'BSKY#CHECKPOINT', SK: 'x' })).toBe(false);
        expect(reader.matches({ PK: 'APPROVAL#SAGA', SK: 'x' })).toBe(false);
    });
});

describe('bskyRejection reader', () => {
    it('decodes a reply rejection in its persisted flat shape, dropping the TTL wrapper', () => {
        const { keys, value } = rejectionRow({ ...replyAttributes, rootUri: 'at://did:plc:a/app.bsky.feed.post/0', rootCid: 'bafy-root' });
        expect(reader.read(keys, value)).toEqual({
            uuid:       ID_A,
            rejectedAt: REJECTED_AT,
            rejection:  {
                type:         'reply', uuid:         ID_A, text:         'a reply', targetHandle: 'ada.example.com', parentUri:    'at://did:plc:a/app.bsky.feed.post/1', parentCid:    'bafy-parent',
                rootUri:      'at://did:plc:a/app.bsky.feed.post/0', rootCid:      'bafy-root', reason:       'too long', rejectedAt:   REJECTED_AT,
            },
        });
    });

    it('keeps a reply without a root reference, and a legacy reply whose strong ref is empty, exactly as stored', () => {
        const { keys, value } = rejectionRow({ ...replyAttributes, parentUri: '', parentCid: '' });
        const row = reader.read(keys, value);
        expect(row.rejection).toMatchObject({ type: 'reply', parentUri: '', parentCid: '' });
        expect('rootUri' in row.rejection).toBe(false);
    });

    it('decodes a direct-message rejection with its recipient order', () => {
        const { keys, value } = rejectionRow(dmAttributes);
        expect(reader.read(keys, value)).toEqual({
            uuid:       ID_A,
            rejectedAt: REJECTED_AT,
            rejection:  { type: 'dm', uuid: ID_A, text: 'a dm', recipientHandles: ['ada.example.com', 'abe.example.com'], convoId: 'convo-1', reason: 'not allowlisted', rejectedAt: REJECTED_AT },
        });
    });

    it('keeps an empty recipient list and empty text', () => {
        const { keys, value } = rejectionRow({ ...dmAttributes, recipientHandles: [], text: '' });
        expect(reader.read(keys, value).rejection).toMatchObject({ recipientHandles: [], text: '' });
    });

    it('rejects a sort key that is not REJECTION#<uuid> of the row', () => {
        for(const sk of [ID_A, `REJECTION#${ID_B}`, 'REJECTION#', `XXXXXXXXXX${ID_A}`]) {
            const { keys, value } = rejectionRow(replyAttributes, sk);
            expect(() => reader.read(keys, value)).toThrow('Bluesky rejection sort key is not REJECTION#<uuid> of the row');
        }
    });

    it('rejects a row the schema refuses: unknown type, missing field, wrong field type', () => {
        for(const attributes of [{ ...replyAttributes, type: 'quote' }, { ...replyAttributes, reason: undefined }, { ...dmAttributes, recipientHandles: 'ada' }, { ...dmAttributes, uuid: 'not-a-uuid' }]) {
            const { keys, value } = rejectionRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });
});

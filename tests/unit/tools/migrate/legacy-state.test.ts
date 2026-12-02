import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { stateReaders } from '../../../../tools/migrate/legacy/state';
import { legacyRow } from './legacy-av-fixtures';

type Kind = (typeof stateReaders)[number]['kind'];

function readerFor<K extends Kind>(kind: K): Extract<(typeof stateReaders)[number], { kind: K }> {
    const reader = stateReaders.find(candidate => candidate.kind === kind);
    if(reader === undefined) {
        throw new Error(`no reader for ${kind}`);
    }
    return reader as Extract<(typeof stateReaders)[number], { kind: K }>;
}

const JOURNAL_AT = '2026-11-01T10:00:00.000Z';
const SESSION_ID = '0f8a9c2e-5b1d-4f6a-9d3e-7a1b2c3d4e5f';

function journalRow(attributes: Record<string, unknown> = {}, sk = `${JOURNAL_AT}#000007`, pk = 'SESSION_JOURNAL#conversation') {
    return legacyRow({ PK: pk, SK: sk }, {
        TTL: 1_800_000_000, type: 'envelope_submitted', at: JOURNAL_AT, envelopeId: 'env-1', kind: 'discord', ...attributes,
    });
}

describe('state readers', () => {
    it('lists the three state stores once each, in a stable order', () => {
        expect(stateReaders.map(reader => reader.kind)).toEqual(['sessionJournal', 'sessionResume', 'operationalState']);
    });

    it('claims rows by partition prefix only, so no row is claimed by two readers', () => {
        const pks = ['SESSION_JOURNAL#conversation', 'TASK_SESSION#perch', 'OPERATIONAL_STATE#discord', 'MEMORY#x', 'OUTBOX#discord'];
        const claimed = pks.map(PK => stateReaders.filter(reader => reader.matches({ PK, SK: 'x' })).map(reader => reader.kind));
        expect(claimed).toEqual([['sessionJournal'], ['sessionResume'], ['operationalState'], [], []]);
    });
});

describe('sessionJournal reader', () => {
    const reader = readerFor('sessionJournal');

    it('decodes an entry, exposing role and sort key from the key and dropping the TTL wrapper', () => {
        const { keys, value } = journalRow({ channelId: '1234' });
        expect(reader.read(keys, value)).toEqual({
            role:    'conversation',
            sortKey: `${JOURNAL_AT}#000007`,
            at:      JOURNAL_AT,
            type:    'envelope_submitted',
            entry:   { type: 'envelope_submitted', at: new Date(JOURNAL_AT), envelopeId: 'env-1', kind: 'discord', channelId: '1234' },
        });
    });

    it('keeps a role the code does not know as the decoded string', () => {
        const { keys, value } = journalRow({}, `${JOURNAL_AT}#000001`, 'SESSION_JOURNAL#legacy-role');
        expect(reader.read(keys, value)).toMatchObject({ role: 'legacy-role' });
    });

    it('keeps false, zero and empty values, which are real data', () => {
        const { keys, value } = journalRow({ type: 'cost_ceiling_snapshot', dateKey: '2026-11-01', totalUsd: 0, paused: false, envelopeId: undefined, kind: undefined });
        expect(reader.read(keys, value)).toMatchObject({ type: 'cost_ceiling_snapshot', entry: { dateKey: '2026-11-01', totalUsd: 0, paused: false } });
    });

    it('decodes a row of every entry type whose body is only its own fields', () => {
        const { keys, value } = journalRow({ type: 'session_opened', role: 'perch', sessionId: SESSION_ID, outcome: 'resumed', cause: 'boot', envelopeId: undefined, kind: undefined });
        expect(reader.read(keys, value)).toMatchObject({
            type:  'session_opened',
            entry: { type: 'session_opened', role: 'perch', sessionId: SESSION_ID, outcome: 'resumed', cause: 'boot' },
        });
    });

    it('accepts a sequence wider than six digits', () => {
        const { keys, value } = journalRow({}, `${JOURNAL_AT}#1234567`);
        expect(reader.read(keys, value)).toMatchObject({ sortKey: `${JOURNAL_AT}#1234567` });
    });

    it('rejects a sort key whose time is not the entry time', () => {
        const { keys, value } = journalRow({}, '2026-11-01T10:00:00.001Z#000007');
        expect(() => reader.read(keys, value)).toThrow('session journal sort key time differs from the entry time');
    });

    it('rejects a sort key that is not <time>#<sequence>', () => {
        for(const sk of [JOURNAL_AT, `${JOURNAL_AT}#`, `${JOURNAL_AT}#00x007`, `${JOURNAL_AT}#00007`, `${JOURNAL_AT}#000007x`, `a#${JOURNAL_AT}#000007`]) {
            const { keys, value } = journalRow({}, sk);
            expect(() => reader.read(keys, value)).toThrow('session journal sort key is not <time>#<sequence>');
        }
    });

    it('rejects an empty role', () => {
        const { keys, value } = journalRow({}, `${JOURNAL_AT}#000007`, 'SESSION_JOURNAL#');
        expect(() => reader.read(keys, value)).toThrow('session journal role is empty');
    });

    it('rejects an entry the schema refuses: unknown type, missing field', () => {
        for(const attributes of [{ type: 'nonsense' }, { envelopeId: undefined }]) {
            const { keys, value } = journalRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(ZodError);
        }
    });

    it('rejects a body time that is not the sort key time, whatever it is: text, a number or an unparseable string', () => {
        for(const at of [1_790_000_000_000, 'yesterday']) {
            const { keys, value } = journalRow({ at });
            expect(() => reader.read(keys, value)).toThrow('session journal sort key time differs from the entry time');
        }
    });

    it('rejects a time that parses but is not the canonical ISO form the writer produced', () => {
        const { keys, value } = journalRow({ at: '2026-11-01' }, '2026-11-01#000007');
        expect(() => reader.read(keys, value)).toThrow('session journal entry time is not a canonical ISO time');
    });
});

describe('sessionResume reader', () => {
    const reader = readerFor('sessionResume');
    const resumeRow = (attributes: Record<string, unknown> = {}, pk = 'TASK_SESSION#conversation', sk = pk) =>
        legacyRow({ PK: pk, SK: sk }, { sessionId: SESSION_ID, updatedAt: '2026-11-02T08:30:00.000Z', ...attributes });

    it('decodes the session id and update time, with the role from the key', () => {
        const { keys, value } = resumeRow();
        expect<unknown>(reader.read(keys, value)).toEqual({ role: 'conversation', sessionId: SESSION_ID, updatedAt: '2026-11-02T08:30:00.000Z' });
    });

    it('keeps an unknown role as a decoded string so preflight can name it', () => {
        const { keys, value } = resumeRow({}, 'TASK_SESSION#old-singleton');
        expect(reader.read(keys, value)).toMatchObject({ role: 'old-singleton' });
    });

    it('names the role when its body is unreadable', () => {
        const { keys, value } = resumeRow({ sessionId: 'not-a-uuid' }, 'TASK_SESSION#old-singleton');
        expect(() => reader.read(keys, value)).toThrow('session-resume row for role "old-singleton" has unreadable fields: sessionId');
    });

    it('names every unreadable field, never its value', () => {
        const { keys, value } = resumeRow({ sessionId: 'secret-looking-value', updatedAt: 42 });
        expect(() => reader.read(keys, value)).toThrow('session-resume row for role "conversation" has unreadable fields: sessionId, updatedAt');
    });

    it('rejects a missing field and a non-text field', () => {
        const cases: [Record<string, unknown>, string][] = [
            [{ updatedAt: undefined }, 'updatedAt'],
            [{ sessionId: 42 }, 'sessionId'],
            [{ updatedAt: 'later' }, 'updatedAt'],
        ];
        for(const [attributes, field] of cases) {
            const { keys, value } = resumeRow(attributes);
            expect(() => reader.read(keys, value)).toThrow(`session-resume row for role "conversation" has unreadable fields: ${field}`);
        }
    });

    it('rejects a row whose sort key differs from its partition key', () => {
        const { keys, value } = resumeRow({}, 'TASK_SESSION#conversation', 'TASK_SESSION#perch');
        expect(() => reader.read(keys, value)).toThrow('session-resume sort key differs from its partition key');
    });

    it('rejects an empty role', () => {
        const { keys, value } = resumeRow({}, 'TASK_SESSION#');
        expect(() => reader.read(keys, value)).toThrow('session-resume role is empty');
    });
});

describe('operationalState reader', () => {
    const reader = readerFor('operationalState');
    const stateRow = (attributes: Record<string, unknown> = {}, pk = 'OPERATIONAL_STATE#discord', sk = 'channels/123/checkpoint') =>
        legacyRow({ PK: pk, SK: sk }, { content: '{"lastMessageId":"99"}', updatedAt: '2026-11-03T01:02:03.000Z', ...attributes });

    it('decodes owner and name from the keys and keeps the content text verbatim', () => {
        const { keys, value } = stateRow();
        expect(reader.read(keys, value)).toEqual({
            owner: 'discord', name: 'channels/123/checkpoint', content: '{"lastMessageId":"99"}', updatedAt: '2026-11-03T01:02:03.000Z',
        });
    });

    it('keeps content that is not valid JSON, and empty content, as they are', () => {
        for(const content of ['not json {', '']) {
            const { keys, value } = stateRow({ content });
            expect(reader.read(keys, value)).toMatchObject({ content });
        }
    });

    it('keeps a name that contains the key separator', () => {
        const { keys, value } = stateRow({}, 'OPERATIONAL_STATE#bsky', 'feeds/a#b/checkpoint');
        expect(reader.read(keys, value)).toMatchObject({ owner: 'bsky', name: 'feeds/a#b/checkpoint' });
    });

    it('rejects content that is not text', () => {
        for(const content of [{ lastMessageId: '99' }, 5, undefined]) {
            const { keys, value } = stateRow({ content });
            expect(() => reader.read(keys, value)).toThrow('operational-state content must be text');
        }
    });

    it('rejects an update time that is not text', () => {
        for(const updatedAt of [undefined, 1_790_000_000]) {
            const { keys, value } = stateRow({ updatedAt });
            expect(() => reader.read(keys, value)).toThrow('operational-state update time must be text');
        }
    });

    it('rejects an empty owner and an empty name', () => {
        expect(() => reader.read(stateRow({}, 'OPERATIONAL_STATE#').keys, stateRow().value)).toThrow('operational-state owner is empty');
        expect(() => reader.read(stateRow({}, 'OPERATIONAL_STATE#discord', '').keys, stateRow().value)).toThrow('operational-state name is empty');
    });
});

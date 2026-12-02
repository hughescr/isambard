import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { memoryReaders } from '../../../../tools/migrate/legacy/memory';
import { LegacyRowError, type LegacyKeys } from '../../../../tools/migrate/legacy/shared';

type Kind = (typeof memoryReaders)[number]['kind'];

function reader<K extends Kind>(kind: K): Extract<(typeof memoryReaders)[number], { kind: K }> {
    const found = memoryReaders.find(candidate => candidate.kind === kind);
    if(found === undefined) {
        throw new Error(`no ${kind} reader`);
    }
    return found as Extract<(typeof memoryReaders)[number], { kind: K }>;
}

const memory = reader('memory');
const tag = reader('tag');
const tagCounter = reader('tagCounter');

const NOW = '2026-11-01T10:00:00.000Z';
const LATER = '2026-11-02T11:30:00.000Z';

const memoryKeys: LegacyKeys = { PK: 'DIR#/events/2026', SK: 'FILE#party.md' };

function memoryBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        path:           '/events/2026/party.md',
        content:        'cake and candles',
        contentType:    'text/markdown',
        metadata:       { source: 'chat' },
        createdAt:      NOW,
        updatedAt:      LATER,
        contentPreview: 'cake and candles',
        GSI1PK:         'LAYER#events',
        GSI1SK:         `UPDATED#${LATER}`,
        ...overrides,
    };
}

function failure(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    return undefined;
}

describe('memory reader list', () => {
    it('lists exactly the memory, tag and tag counter readers, in that order', () => {
        expect(memoryReaders.map(r => r.kind)).toEqual(['memory', 'tag', 'tagCounter']);
    });

    it('recognizes every key shape by exactly one reader', () => {
        const shapes: [LegacyKeys, Kind][] = [
            [{ PK: 'DIR#/events', SK: 'FILE#a.md' }, 'memory'],
            [{ PK: 'DIR#/', SK: 'FILE#a.md' }, 'memory'],
            [{ PK: 'TAG#urgent', SK: 'PATH#/events/a.md' }, 'tag'],
            [{ PK: 'TAG#urgent', SK: 'META_COUNT' }, 'tagCounter'],
        ];
        for(const [keys, expected] of shapes) {
            expect(memoryReaders.filter(r => r.matches(keys)).map(r => r.kind)).toEqual([expected]);
        }
    });

    it('recognizes nothing outside the three key shapes', () => {
        const others: LegacyKeys[] = [
            { PK: 'DIR#/events', SK: 'PROFILE' },
            { PK: 'DIR#/events', SK: 'file#a.md' },
            { PK: 'dir#/events', SK: 'FILE#a.md' },
            { PK: 'TAG#urgent', SK: 'OTHER' },
            { PK: 'TAG#urgent', SK: 'META_COUNTS' },
            { PK: 'TAGS#urgent', SK: 'PATH#/a.md' },
            { PK: 'CONTACT#x', SK: 'PROFILE' },
            { PK: '', SK: '' },
        ];
        for(const keys of others) {
            expect(memoryReaders.filter(r => r.matches(keys))).toEqual([]);
        }
    });
});

describe('memory reader', () => {
    it('decodes a full row, dropping the index keys and exposing the stored preview', () => {
        const decoded = memory.read(memoryKeys, memoryBody({ tags: new Set(['Party', 'cake']), TTL: 1_800_000_000, contentPreview: 'cake' }));
        expect<unknown>(decoded).toStrictEqual({
            path:           '/events/2026/party.md',
            content:        'cake and candles',
            contentType:    'text/markdown',
            metadata:       { source: 'chat' },
            tags:           ['Party', 'cake'],
            createdAt:      NOW,
            updatedAt:      LATER,
            contentPreview: 'cake',
            access:         { count: 0, lastAccessedAt: undefined, coerced: false, partial: undefined },
            staleIndexKeys: false,
        });
    });

    it('exposes the stored preview as absent when the row has none, and keeps an empty one', () => {
        const { contentPreview: _preview, ...withoutPreview } = memoryBody();
        expect(memory.read(memoryKeys, withoutPreview).contentPreview).toBeUndefined();
        expect(memory.read(memoryKeys, memoryBody({ contentPreview: '' })).contentPreview).toBe('');
    });

    it('reads a root-level path from the directory key /', () => {
        const decoded = memory.read({ PK: 'DIR#/', SK: 'FILE#notes.md' }, memoryBody({ path: '/notes.md', GSI1PK: 'LAYER#notes.md' }));
        expect<string>(decoded.path).toBe('/notes.md');
    });

    it('treats an absent tag set as no tags and keeps stored tag case and order', () => {
        expect(memory.read(memoryKeys, memoryBody()).tags).toEqual([]);
        expect(memory.read(memoryKeys, memoryBody({ tags: new Set(['B', 'a', 'B']) })).tags).toEqual(['B', 'a']);
    });

    it('rejects tags that are not a set of strings, as the production reader does', () => {
        expect(failure(() => memory.read(memoryKeys, memoryBody({ tags: new Set([1]) })))).toBeInstanceOf(ZodError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ tags: new Set([1n]) })))).toBeInstanceOf(ZodError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ tags: 'urgent' })))).toBeInstanceOf(ZodError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ tags: ['x'] })))).toBeInstanceOf(ZodError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ tags: null })))).toBeInstanceOf(ZodError);
    });

    it('treats absent or null metadata as an empty object', () => {
        const { metadata: _removed, ...withoutMetadata } = memoryBody();
        expect(memory.read(memoryKeys, withoutMetadata).metadata).toEqual({});
        expect(memory.read(memoryKeys, memoryBody({ metadata: null })).metadata).toEqual({});
    });

    it('rejects metadata that is not an object', () => {
        expect(failure(() => memory.read(memoryKeys, memoryBody({ metadata: 'x' })))).toBeInstanceOf(ZodError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ metadata: ['x'] })))).toBeInstanceOf(ZodError);
    });

    it('does not need a content preview', () => {
        const { contentPreview: _removed, ...withoutPreview } = memoryBody();
        expect(memory.read(memoryKeys, withoutPreview).content).toBe('cake and candles');
    });

    it('rejects a row missing a required field or with an invalid one', () => {
        const required = ['path', 'content', 'contentType', 'createdAt', 'updatedAt', 'GSI1PK', 'GSI1SK'];
        for(const field of required) {
            const body = memoryBody();
            Reflect.deleteProperty(body, field);
            expect(failure(() => memory.read(memoryKeys, body))).toBeInstanceOf(ZodError);
        }
        const invalid: Record<string, unknown>[] = [
            { content: '' },
            { content: 'x'.repeat(300_001) },
            { contentType: 'text/html' },
            { createdAt: 'yesterday' },
            { updatedAt: 5 },
            { GSI1PK: 7 },
            { GSI1SK: null },
        ];
        for(const overrides of invalid) {
            expect(failure(() => memory.read(memoryKeys, memoryBody(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('accepts the largest allowed content', () => {
        expect(memory.read(memoryKeys, memoryBody({ content: 'x'.repeat(300_000) })).content).toHaveLength(300_000);
    });

    it('throws a row error when the body path disagrees with the keys', () => {
        const wrong: [LegacyKeys, string][] = [
            [memoryKeys, '/events/2026/other.md'],
            [{ PK: 'DIR#/events', SK: 'FILE#party.md' }, '/events/2026/party.md'],
            [{ PK: 'DIR#/', SK: 'FILE#party.md' }, '/events/2026/party.md'],
        ];
        for(const [keys, path] of wrong) {
            const error = failure(() => memory.read(keys, memoryBody({ path })));
            expect(error).toBeInstanceOf(LegacyRowError);
        }
    });

    it('does not flag time-index keys that are the ones production derives from the path and the update time', () => {
        expect(memory.read(memoryKeys, memoryBody()).staleIndexKeys).toBe(false);
    });

    it.each<[string, Record<string, unknown>]>([
        ['the earlier PATH#/CREATED# format', { GSI1PK: 'PATH#/events/2026/party.md', GSI1SK: `CREATED#${NOW}` }],
        ['a stale UPDATED# time', { GSI1SK: `UPDATED#${NOW}` }],
        ['a stale LAYER# namespace', { GSI1PK: 'LAYER#state' }],
        ['a LAYER# namespace that is the whole parent path', { GSI1PK: 'LAYER#events/2026' }],
        ['a sort key without its prefix', { GSI1SK: LATER }],
        ['empty strings', { GSI1PK: '', GSI1SK: '' }],
    ])('migrates a row whose time-index keys are %s and flags it as stale, because they are a derived index, not data', (_name, overrides) => {
        const decoded = memory.read(memoryKeys, memoryBody(overrides));
        expect(decoded.staleIndexKeys).toBe(true);
        expect<string>(decoded.path).toBe('/events/2026/party.md');
        expect(decoded.updatedAt).toBe(LATER);
    });

    it('still checks the base keys strictly: a stale index never excuses a path that differs from PK and SK', () => {
        const error = failure(() => memory.read(memoryKeys, memoryBody({ path: '/events/2026/other.md', GSI1SK: `CREATED#${NOW}` })));
        expect(error).toBeInstanceOf(LegacyRowError);
        expect((error as LegacyRowError).message).toBe('memory path differs from its keys');
    });

    it('treats an absent or non-string index key as an unreadable row, as the production reader does (it requires both strings and skips the row otherwise)', () => {
        for(const field of ['GSI1PK', 'GSI1SK']) {
            const body = memoryBody();
            Reflect.deleteProperty(body, field);
            expect(failure(() => memory.read(memoryKeys, body))).toBeInstanceOf(ZodError);
            for(const value of [7, null, ['LAYER#events'], new Set(['LAYER#events'])]) {
                expect(failure(() => memory.read(memoryKeys, memoryBody({ [field]: value })))).toBeInstanceOf(ZodError);
            }
        }
    });

    it('throws a row error for structurally impossible keys', () => {
        const bad: LegacyKeys[] = [
            { PK: 'DIR#events', SK: 'FILE#party.md' },
            { PK: 'DIR#/events', SK: 'FILE#' },
            { PK: 'DIR#/events', SK: 'FILE#a/b' },
        ];
        for(const keys of bad) {
            const error = failure(() => memory.read(keys, memoryBody({ path: '/events/party.md' })));
            expect(error).toBeInstanceOf(LegacyRowError);
        }
    });

    it('rejects an invalid path in the body before comparing', () => {
        expect(failure(() => memory.read({ PK: 'DIR#/events', SK: 'FILE#a//b' }, memoryBody({ path: '/events/a//b' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => memory.read(memoryKeys, memoryBody({ path: 'events/2026/party.md' })))).toBeInstanceOf(ZodError);
    });
});

describe('memory reader access stats', () => {
    function stats(metadata: Record<string, unknown>) {
        return memory.read(memoryKeys, memoryBody({ metadata })).access;
    }

    it('keeps a valid count and timestamp and removes both keys from the metadata', () => {
        const decoded = memory.read(memoryKeys, memoryBody({ metadata: { source: 'chat', accessCount: 4, lastAccessed: LATER } }));
        expect(decoded.access).toEqual({ count: 4, lastAccessedAt: LATER, coerced: false, partial: undefined });
        expect(decoded.metadata).toEqual({ source: 'chat' });
    });

    it('accepts a zero count that comes with a timestamp without flagging it', () => {
        expect(stats({ accessCount: 0, lastAccessed: NOW })).toEqual({ count: 0, lastAccessedAt: NOW, coerced: false, partial: undefined });
    });

    it('reports a row with neither key as already in form', () => {
        expect(stats({})).toEqual({ count: 0, lastAccessedAt: undefined, coerced: false, partial: undefined });
    });

    it('does not flag a valid nonzero count without a timestamp: it reads back as it was stored', () => {
        expect(stats({ accessCount: 2 })).toEqual({ count: 2, lastAccessedAt: undefined, coerced: false, partial: undefined });
    });

    it('flags a timestamp without a count as a distinct reason, keeping the value', () => {
        expect(stats({ lastAccessed: NOW })).toEqual({ count: 0, lastAccessedAt: NOW, coerced: false, partial: 'only-last-accessed' });
    });

    it('does not flag a timestamp without a count when the timestamp itself was replaced', () => {
        expect(stats({ lastAccessed: 'yesterday' }).partial).toBeUndefined();
    });

    it('flags a zero count without a timestamp as its own reason', () => {
        expect(stats({ accessCount: 0 })).toEqual({ count: 0, lastAccessedAt: undefined, coerced: false, partial: 'zero-count-without-last-accessed' });
    });

    it('flags a lone invalid key as coerced only: the invalid value is the whole reason', () => {
        expect(stats({ accessCount: 'x' })).toEqual({ count: 0, lastAccessedAt: undefined, coerced: true, partial: undefined });
        expect(stats({ lastAccessed: 'y' })).toEqual({ count: 0, lastAccessedAt: undefined, coerced: true, partial: undefined });
    });

    it('does not call a stored zero-like but invalid count a zero count', () => {
        expect(stats({ accessCount: '0' }).partial).toBeUndefined();
        expect(stats({ accessCount: null }).partial).toBeUndefined();
    });

    it('stores every non-conforming count as 0 and flags it', () => {
        const bad: unknown[] = [-1, 1.5, '3', null, true, [], {}, 10n, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY];
        for(const accessCount of bad) {
            expect(stats({ accessCount, lastAccessed: NOW })).toEqual({ count: 0, lastAccessedAt: NOW, coerced: true, partial: undefined });
        }
    });

    it('stores every non-conforming timestamp as absent and flags it', () => {
        const bad: unknown[] = ['yesterday', '', 5, null, false, {}, '2026-11-01T10:00:00+02:00', '2026-11-01'];
        for(const lastAccessed of bad) {
            expect(stats({ accessCount: 3, lastAccessed })).toEqual({ count: 3, lastAccessedAt: undefined, coerced: true, partial: undefined });
        }
    });

    it('flags both fields independently', () => {
        expect(stats({ accessCount: 'x', lastAccessed: 'y' })).toEqual({ count: 0, lastAccessedAt: undefined, coerced: true, partial: undefined });
    });

    it('does not mutate the stored metadata', () => {
        const metadata = { accessCount: 2, lastAccessed: NOW, keep: 1 };
        memory.read(memoryKeys, memoryBody({ metadata }));
        expect(metadata).toEqual({ accessCount: 2, lastAccessed: NOW, keep: 1 });
    });

    it('keeps the rest of the metadata untouched whatever the access values were', () => {
        const decoded = memory.read(memoryKeys, memoryBody({ metadata: { accessCount: 10n, lastAccessed: 3, nested: { a: [1, 2] } } }));
        expect(decoded.metadata).toEqual({ nested: { a: [1, 2] } });
    });
});

describe('memory reader failure reasons', () => {
    const tagKeys: LegacyKeys = { PK: 'TAG#urgent', SK: 'PATH#/events/2026/party.md' };
    const tagBody = { memoryPath: '/events/2026/party.md', layer: 'events', updatedAt: LATER, tags: new Set(['urgent']) };

    function reasonOf(run: () => unknown): string {
        const error = failure(run);
        expect(error).toBeInstanceOf(LegacyRowError);
        return (error as LegacyRowError).message;
    }

    const cases: [string, () => unknown, string][] = [
        ['a directory key that is not absolute', () => memory.read({ PK: 'DIR#events', SK: 'FILE#a.md' }, memoryBody({ path: 'events/a.md' })), 'memory directory key is not an absolute path'],
        ['a directory key with a slash only after its start', () => memory.read({ PK: 'DIR#a/b', SK: 'FILE#a.md' }, memoryBody({ path: 'a/b/a.md' })), 'memory directory key is not an absolute path'],
        ['an empty directory key', () => memory.read({ PK: 'DIR#', SK: 'FILE#a.md' }, memoryBody({ path: '/a.md' })), 'memory directory key is not an absolute path'],
        ['an empty file key', () => memory.read({ PK: 'DIR#/', SK: 'FILE#' }, memoryBody({ path: '/' })), 'memory file key is not a single path segment'],
        ['a file key with a slash', () => memory.read({ PK: 'DIR#/a', SK: 'FILE#b/c' }, memoryBody({ path: '/a/b/c' })), 'memory file key is not a single path segment'],
        ['a memory path that differs from its keys', () => memory.read(memoryKeys, memoryBody({ path: '/events/2026/other.md' })), 'memory path differs from its keys'],
        ['a tag key with no tag', () => tag.read({ PK: 'TAG#', SK: tagKeys.SK }, tagBody), 'tag key has no tag'],
        ['a tag row path that is not a memory path', () => tag.read({ PK: tagKeys.PK, SK: 'PATH#not-a-path' }, { ...tagBody, memoryPath: 'not-a-path' }), 'tag row path key is not a memory path'],
        ['a tag row path that differs from its key', () => tag.read(tagKeys, { ...tagBody, memoryPath: '/events/2026/other.md' }), 'tag row path differs from its key'],
        ['a tag counter key with no tag', () => tagCounter.read({ PK: 'TAG#', SK: 'META_COUNT' }, { count: 1 }), 'tag key has no tag'],
        ['a tag counter partition that differs', () => tagCounter.read({ PK: 'TAG#urgent', SK: 'META_COUNT' }, { count: 1, GSI2PK: 'OTHER' }), 'tag counter index partition is not the tag-count partition'],
        ['a tag counter key that differs', () => tagCounter.read({ PK: 'TAG#urgent', SK: 'META_COUNT' }, { count: 1, GSI2PK: 'TAG_COUNTS', GSI2SK: 'TAG#other' }), 'tag counter index key differs from its tag'],
    ];

    it.each(cases)('reports %s with its fixed reason', (_label, run, message) => {
        expect(reasonOf(run)).toBe(message);
    });
});

describe('tag reader', () => {
    const keys: LegacyKeys = { PK: 'TAG#urgent', SK: 'PATH#/events/2026/party.md' };

    function tagBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            memoryPath:     '/events/2026/party.md',
            layer:          'events',
            updatedAt:      LATER,
            tags:           new Set(['urgent', 'cake']),
            contentPreview: 'cake',
            TTL:            1_800_000_000,
            ...overrides,
        };
    }

    it('validates the row and carries nothing forward', () => {
        expect(tag.read(keys, tagBody())).toBeUndefined();
    });

    it('accepts a legacy row with no preview or TTL and an unknown layer', () => {
        const { contentPreview: _preview, TTL: _ttl, ...legacy } = tagBody({ layer: 'unknown' });
        expect(tag.read(keys, legacy)).toBeUndefined();
    });

    it('accepts a stale row whose tag set no longer includes its own tag', () => {
        expect(tag.read(keys, tagBody({ tags: new Set(['cake']) }))).toBeUndefined();
    });

    it('accepts a tag containing a hash', () => {
        expect(tag.read({ PK: 'TAG#a#b', SK: keys.SK }, tagBody())).toBeUndefined();
    });

    it('rejects missing or invalid required payload', () => {
        for(const field of ['memoryPath', 'layer', 'updatedAt', 'tags']) {
            const body = tagBody();
            Reflect.deleteProperty(body, field);
            expect(failure(() => tag.read(keys, body))).toBeInstanceOf(ZodError);
        }
        const invalid: Record<string, unknown>[] = [
            { layer: 4 },
            { updatedAt: 'later' },
            { tags: new Set([1]) },
            { tags: 'urgent' },
            { tags: ['urgent'] },
            { contentPreview: 3 },
        ];
        for(const overrides of invalid) {
            expect(failure(() => tag.read(keys, tagBody(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('throws a row error when the body path disagrees with the key, or the key is malformed', () => {
        const cases: [LegacyKeys, Record<string, unknown>][] = [
            [keys, tagBody({ memoryPath: '/events/2026/other.md' })],
            [{ PK: 'TAG#', SK: keys.SK }, tagBody()],
            [{ PK: 'TAG#urgent', SK: 'PATH#events/2026/party.md' }, tagBody({ memoryPath: 'events/2026/party.md' })],
            [{ PK: 'TAG#urgent', SK: 'PATH#/' }, tagBody({ memoryPath: '/' })],
            [{ PK: 'TAG#urgent', SK: 'PATH#/a/' }, tagBody({ memoryPath: '/a/' })],
            [{ PK: 'TAG#urgent', SK: 'PATH#/a//b' }, tagBody({ memoryPath: '/a//b' })],
        ];
        for(const [rowKeys, body] of cases) {
            const error = failure(() => tag.read(rowKeys, body));
            expect(error).toBeInstanceOf(LegacyRowError);
        }
    });
});

describe('tag counter reader', () => {
    const keys: LegacyKeys = { PK: 'TAG#urgent', SK: 'META_COUNT' };

    it('validates the row and carries nothing forward', () => {
        expect(tagCounter.read(keys, { count: 3, GSI2PK: 'TAG_COUNTS', GSI2SK: 'TAG#urgent' })).toBeUndefined();
    });

    it('accepts any integer count, including a stale zero or negative one', () => {
        expect(tagCounter.read(keys, { count: 0 })).toBeUndefined();
        expect(tagCounter.read(keys, { count: -1 })).toBeUndefined();
    });

    it('accepts a tag containing a hash', () => {
        expect(tagCounter.read({ PK: 'TAG#a#b', SK: 'META_COUNT' }, { count: 1, GSI2PK: 'TAG_COUNTS', GSI2SK: 'TAG#a#b' })).toBeUndefined();
    });

    it('rejects a missing, fractional, or non-numeric count', () => {
        for(const body of [{}, { count: 1.5 }, { count: '3' }, { count: 3n }, { count: null }]) {
            expect(failure(() => tagCounter.read(keys, body))).toBeInstanceOf(ZodError);
        }
    });

    it('throws a row error for an empty tag or a disagreeing index key', () => {
        const cases: [LegacyKeys, Record<string, unknown>][] = [
            [{ PK: 'TAG#', SK: 'META_COUNT' }, { count: 1 }],
            [keys, { count: 1, GSI2PK: 'OTHER', GSI2SK: 'TAG#urgent' }],
            [keys, { count: 1, GSI2PK: 'TAG_COUNTS', GSI2SK: 'TAG#other' }],
        ];
        for(const [rowKeys, body] of cases) {
            const error = failure(() => tagCounter.read(rowKeys, body));
            expect(error).toBeInstanceOf(LegacyRowError);
        }
    });

    it('rejects index keys of the wrong type', () => {
        expect(failure(() => tagCounter.read(keys, { count: 1, GSI2PK: 4 }))).toBeInstanceOf(ZodError);
    });
});

import { describe, expect, test } from 'bun:test';
import { allowlistPerson } from '../../../../tools/migrate/verify/allowlist-person';
import { calendar } from '../../../../tools/migrate/verify/calendar';
import { contact } from '../../../../tools/migrate/verify/contact';
import { discordChannel } from '../../../../tools/migrate/verify/discord-channel';
import { memory } from '../../../../tools/migrate/verify/memory';

const createdAt = '2025-03-01T08:30:04.000Z';
const updatedAt = '2025-03-02T08:30:04.000Z';
const memorySource = {
    PK:     'DIR#/',
    SK:     'FILE#root.txt',
    fields: {
        path:        '/root.txt',
        content:     'hello',
        contentType: 'text/plain',
        createdAt,
        updatedAt,
        GSI1PK:      'LAYER#root.txt',
        GSI1SK:      `UPDATED#${updatedAt}`,
    },
};
const contactSource = {
    PK:     'CONTACT#sample',
    SK:     'PROFILE',
    fields: { personId: 'sample', displayName: 'Sample', identifiers: [{ platform: 'name', value: ' Sample ' }], createdAt, updatedAt },
};
const allowlistSource = {
    PK:     'PERSON#ALLOWLIST',
    SK:     'PERSON#sample',
    fields: { personId: 'sample', addedAt: createdAt, addedBy: 'discord-command' },
};
const calendarSource = { PK: 'CALCAL#SHARED', SK: 'CALENDARS', fields: { servers: [], createdAt, updatedAt } };
const discordSource = { PK: 'CHANNEL#123', SK: 'METADATA', fields: { channelId: '123', guildId: 'DM', createdAt, updatedAt } };

describe('verify people expectations', () => {
    test('absent access, tags and TTL default, and an absent legacy preview is reported for a root-level memory', () => {
        expect(memory(memorySource)).toStrictEqual({
            previewChanged: true,
            rows:           [{
                table:  'memories',
                values: {
                    path:             '/root.txt',
                    dir:              '/',
                    namespace:        'root.txt',
                    content:          'hello',
                    content_type:     'text/plain',
                    content_hash:     '370a52126ce739bdaaf1220a06d8cd2bd32f76650daaa9f59fa2698be3a48e94',
                    metadata:         {},
                    access_count:     0,
                    last_accessed_at: null,
                    created_at:       createdAt,
                    updated_at:       updatedAt,
                    expires_at:       null,
                },
            }],
        });
    });

    test.each([
        ['negative', -1],
        ['fractional', 1.5],
        ['numeric text', '4'],
        ['unsafe integer', 9_007_199_254_740_992],
        ['null', null],
    ])('repair and report a %s legacy access count while retaining a valid lastAccessed', (_name, accessCount) => {
        const result = memory({ ...memorySource, fields: { ...memorySource.fields, metadata: { accessCount, lastAccessed: createdAt, marker: 3 } } });
        expect(result.accessChange).toBe('accessCount -> 0');
        expect(result.rows).toEqual([{
            table:  'memories',
            values: {
                path:             '/root.txt',
                dir:              '/',
                namespace:        'root.txt',
                content:          'hello',
                content_type:     'text/plain',
                content_hash:     '370a52126ce739bdaaf1220a06d8cd2bd32f76650daaa9f59fa2698be3a48e94',
                metadata:         { marker: 3 },
                access_count:     0,
                last_accessed_at: createdAt,
                created_at:       createdAt,
                updated_at:       updatedAt,
                expires_at:       null,
            },
        }]);
    });

    test.each([
        // A valid nonzero count with no timestamp reads back exactly as stored (the backend adds accessCount alone), so it is not listed.
        [{ accessCount: 7 }, 7, null, undefined],
        [{ accessCount: 0 }, 0, null, 'zero-count-without-last-accessed'],
        [{ lastAccessed: createdAt }, 0, createdAt, 'only-last-accessed'],
    ] as const)('reports partial access metadata %j only when it reads back differently; never stores a fallback timestamp', (metadata, count, timestamp, reason) => {
        const result = memory({ ...memorySource, fields: { ...memorySource.fields, metadata } });
        expect(result.accessChange).toBe(reason);
        expect(result.rows[0].values).toMatchObject({ metadata: {}, access_count: count, last_accessed_at: timestamp });
    });

    test('contact retains the entire optional internal JSON object', () => {
        const extra = { future: { nested: [3, false] }, discordUserId: '123' };
        const result = contact({ ...contactSource, fields: { ...contactSource.fields, _internal: extra } });
        expect(result.rows[0].values.internal).toEqual(extra);
    });

    test('repair and report both malformed access keys without storing the fallback timestamp', () => {
        const metadata = { accessCount: false, lastAccessed: '2025-03-01', payload: [null, false, { empty: [] }] };
        const result = memory({ ...memorySource, fields: { ...memorySource.fields, metadata, TTL: 0 } });
        expect(result.accessChange).toBe('accessCount -> 0; lastAccessed -> NULL');
        expect(result.expiresAt).toBe(0);
        expect(result.rows[0]?.values).toMatchObject({
            metadata: { payload: [null, false, { empty: [] }] }, access_count: 0, last_accessed_at: null, expires_at: 0,
        });
    });

    test('report only lastAccessed when a valid zero count accompanies a malformed timestamp', () => {
        const metadata = { accessCount: 0, lastAccessed: null };
        const result = memory({ ...memorySource, fields: { ...memorySource.fields, metadata } });
        expect(result.accessChange).toBe('lastAccessed -> NULL');
        expect(result.rows[0]?.values).toMatchObject({ metadata: {}, access_count: 0, last_accessed_at: null });
    });

    test('coalesce tags only after lowercasing; absent and null metadata read as empty', () => {
        const tags = new Set(['Urgent', 'urgent', 'Tag With Space ', 'ß']);
        const expected = [
            { table: 'memory_tags', values: { tag: 'urgent', memory_id: '/root.txt' } },
            { table: 'memory_tags', values: { tag: 'tag with space ', memory_id: '/root.txt' } },
            { table: 'memory_tags', values: { tag: 'ß', memory_id: '/root.txt' } },
        ];
        const result = memory({ ...memorySource, fields: { ...memorySource.fields, metadata: null, tags } });
        expect(result.tagsChanged).toBe(true);
        expect(result.accessChange).toBeUndefined();
        expect(result.rows[0]?.values.metadata).toEqual({});
        expect(result.rows.slice(1)).toEqual(expected);
        const unchanged = memory({ ...memorySource, fields: { ...memorySource.fields, tags: new Set(['ready']) } });
        expect(unchanged.tagsChanged).toBeUndefined();
        expect(unchanged.rows[1]).toEqual({ table: 'memory_tags', values: { tag: 'ready', memory_id: '/root.txt' } });
    });

    test.each([
        ['array tags', { tags: ['urgent'] }],
        ['non-string set members', { tags: new Set([3]) }],
        ['non-JSON metadata', { metadata: { nested: [new Set(['not JSON'])] } }],
        ['binary metadata', { metadata: { nested: new Uint8Array([1]) } }],
        ['array metadata', { metadata: [] }],
        ['fractional TTL', { TTL: 1.5 }],
        ['string TTL', { TTL: '0' }],
        ['invalid preview', { contentPreview: 77 }],
        ['unmapped source field', { newField: true }],
        ['invalid path', { path: '//root.txt' }],
    ])('reject invalid memory source: %s', (_name, fields) => {
        expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, ...fields } })).toThrow();
    });

    test('reject memory partition and sort keys disagreeing with the body, even with stale index keys', () => {
        expect(() => memory({ ...memorySource, PK: 'DIR#/other' })).toThrow('Invariant violated in verify.memory: partition key disagrees with path');
        expect(() => memory({ ...memorySource, SK: 'FILE#other' })).toThrow('Invariant violated in verify.memory: sort key disagrees with path');
        expect(() => memory({ ...memorySource, SK: 'FILE#other', fields: { ...memorySource.fields, GSI1SK: `CREATED#${createdAt}` } })).toThrow('sort key disagrees with path');
    });

    test('current-format time index keys are not flagged', () => {
        expect(memory(memorySource)).not.toHaveProperty('staleIndexKeys');
    });

    test.each([
        ['the earlier PATH#/CREATED# format', { GSI1PK: 'PATH#/root.txt', GSI1SK: `CREATED#${createdAt}` }],
        ['a stale UPDATED# time', { GSI1SK: `UPDATED#${createdAt}` }],
        ['a stale LAYER# namespace', { GSI1PK: 'LAYER#other' }],
        ['a sort key without its prefix', { GSI1SK: updatedAt }],
        ['empty strings', { GSI1PK: '', GSI1SK: '' }],
    ])('flags stale time index keys, %s, and still expects the normal rows', (_name, fields) => {
        const expectation = memory({ ...memorySource, fields: { ...memorySource.fields, ...fields } });
        expect(expectation.staleIndexKeys).toBe(true);
        expect(expectation.rows).toEqual(memory(memorySource).rows);
    });

    test.each([
        ['absent GSI1PK', { GSI1PK: undefined }],
        ['absent GSI1SK', { GSI1SK: undefined }],
        ['numeric GSI1PK', { GSI1PK: 7 }],
        ['null GSI1SK', { GSI1SK: null }],
        ['set GSI1SK', { GSI1SK: new Set(['x']) }],
    ])('rejects time index keys that are not both strings: %s', (_name, fields) => {
        expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, ...fields } })).toThrow();
    });

    test('contact preserves the difference between absent and empty _internal', () => {
        expect(contact(contactSource)).toEqual({ rows: [
            { table: 'contacts', values: { person_id: 'sample', display_name: 'Sample', notes: null, internal: null, created_at: createdAt, updated_at: updatedAt } },
            { table: 'contact_identifiers', values: { person_id: 'sample', position: 0, platform: 'name', value: ' Sample ', normalized_value: 'sample' } },
        ] });
        expect(contact({ ...contactSource, fields: { ...contactSource.fields, _internal: {} } }).rows[0]?.values.internal).toEqual({});
    });

    test('refuses unmapped data rather than validating only a subset of a live row', () => {
        for(const [project, source] of [[contact, contactSource], [calendar, calendarSource], [discordChannel, discordSource], [allowlistPerson, allowlistSource]] as const) {
            expect(() => project({ ...source, fields: { ...source.fields, TTL: 1_750_000_001 } })).toThrow();
        }
        expect(() => contact({ ...contactSource, fields: { ...contactSource.fields, identifiers: [{ platform: 'name', value: 'sample', unpublished: 'private' }] } })).toThrow();
    });

    test('reject contact key/body disagreement and invalid required identifiers', () => {
        expect(() => contact({ ...contactSource, PK: 'CONTACT#other' })).toThrow('Invariant violated in verify.contact: contact key disagrees with profile identity');
        expect(() => contact({ ...contactSource, SK: 'OTHER' })).toThrow('Invariant violated in verify.contact: contact key disagrees with profile identity');
        expect(() => contact({ ...contactSource, fields: { ...contactSource.fields, identifiers: [] } })).toThrow();
        expect(() => contact({ ...contactSource, fields: { ...contactSource.fields, _internal: null } })).toThrow();
    });

    test('allowlist notes are nullable and repeated person IDs cannot disagree', () => {
        expect(allowlistPerson(allowlistSource)).toEqual({ rows: [{
            table:  'allowlist',
            values: { person_id: 'sample', notes: null, added_at: createdAt, added_by: 'discord-command' },
        }] });
        expect(() => allowlistPerson({ ...allowlistSource, SK: 'PERSON#other' })).toThrow('Invariant violated in verify.allowlistPerson: allowlist key disagrees with person identity');
        expect(() => allowlistPerson({ ...allowlistSource, PK: 'OTHER' })).toThrow('Invariant violated in verify.allowlistPerson: allowlist key disagrees with person identity');
        expect(() => allowlistPerson({ ...allowlistSource, fields: { ...allowlistSource.fields, addedAt: 'yesterday' } })).toThrow();
    });

    test('an empty shared registration survives even when its body claims a personal scope', () => {
        expect(calendar({ ...calendarSource, fields: { ...calendarSource.fields, scope: { kind: 'personal', userId: 'other' } } })).toEqual({
            rows: [{ table: 'calendar_registrations', values: { scope: 'SHARED', created_at: createdAt, updated_at: updatedAt } }],
        });
    });

    test('reject invalid calendar keys and an invalid server under the production registration schema', () => {
        expect(() => calendar({ ...calendarSource, PK: 'OTHER#SHARED' })).toThrow('Invariant violated in verify.calendar: invalid calendar key');
        expect(() => calendar({ ...calendarSource, SK: 'OTHER' })).toThrow('Invariant violated in verify.calendar: invalid calendar key');
        expect(() => calendar({ ...calendarSource, PK: 'CALCAL#' })).toThrow();
        const server = { serverId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', description: 'Test', serverUrl: 'https://example.test', username: 'user', password: 'test-only' };
        expect(() => calendar({ ...calendarSource, fields: { ...calendarSource.fields, servers: [{ ...server, calendars: [] }] } })).toThrow();
        expect(() => calendar({ ...calendarSource, fields: { ...calendarSource.fields, servers: [{ ...server, serverUrl: 'not a URL', calendars: [{ calendarPath: '/base', label: 'Base' }] }] } })).toThrow();
    });

    test('unmuted DM with no role and muted guild with a well-known role', () => {
        expect(discordChannel(discordSource)).toEqual({
            rows: [{ table: 'discord_channels', values: { channel_id: '123', scope: 'DM', is_muted: 0, well_known: null, created_at: createdAt, updated_at: updatedAt } }],
        });
        expect(discordChannel({ ...discordSource, fields: { ...discordSource.fields, guildId: '456', isMuted: true, isWellKnown: 'catch-up' } })).toEqual({
            rows: [{ table: 'discord_channels', values: { channel_id: '123', scope: '456', is_muted: 1, well_known: 'catch-up', created_at: createdAt, updated_at: updatedAt } }],
        });
    });

    test('reject Discord key/body disagreement and invalid scope, boolean and well-known role', () => {
        expect(() => discordChannel({ ...discordSource, PK: 'CHANNEL#999' })).toThrow('Invariant violated in verify.discordChannel: Discord channel key disagrees with channel identity');
        expect(() => discordChannel({ ...discordSource, SK: 'OTHER' })).toThrow('Invariant violated in verify.discordChannel: Discord channel key disagrees with channel identity');
        expect(() => discordChannel({ ...discordSource, fields: { ...discordSource.fields, guildId: 'unrecognized' } })).toThrow();
        expect(() => discordChannel({ ...discordSource, fields: { ...discordSource.fields, isMuted: 0 } })).toThrow();
        expect(() => discordChannel({ ...discordSource, fields: { ...discordSource.fields, isWellKnown: 'unknown' } })).toThrow();
    });

    test.each(['general', 'catch-up', 'perch-time', 'fallback'])('accepts the %s well-known role', (role) => {
        const result = discordChannel({ ...discordSource, fields: { ...discordSource.fields, isWellKnown: role } });
        expect(result.rows[0]?.values.well_known).toBe(role);
    });

    test.each(['text/plain', 'text/markdown', 'application/json'])('accepts %s content', (contentType) => {
        expect(memory({ ...memorySource, fields: { ...memorySource.fields, contentType } }).rows[0]?.values.content_type).toBe(contentType);
    });

    test('accepts content of one to 300000 characters only', () => {
        for(const length of [1, 300_000]) {
            const content = 'a'.repeat(length);
            expect(memory({ ...memorySource, fields: { ...memorySource.fields, content } }).rows[0]?.values.content).toBe(content);
        }
        for(const length of [0, 300_001]) {
            expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, content: 'a'.repeat(length) } })).toThrow();
        }
    });

    test('rejects an invalid path with the reason, and metadata that is not a map or holds a value no JSON column can', () => {
        expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, path: '//root.txt' } })).toThrow('Invalid memory path');
        for(const metadata of ['text', 7, true, [], new Set(['x'])]) {
            expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, metadata } })).toThrow();
        }
        expect(() => memory({ ...memorySource, fields: { ...memorySource.fields, metadata: { nested: ['fine', new Set(['not JSON'])] } } })).toThrow('Invariant violated in verify.memory: metadata contains a non-JSON value');
    });

    test('lists access repairs in a fixed order and nothing for untouched metadata', () => {
        const both = { accessCount: 'x', lastAccessed: 'y' };
        expect(memory({ ...memorySource, fields: { ...memorySource.fields, metadata: both } }).accessChange).toBe('accessCount -> 0; lastAccessed -> NULL');
        expect(memory({ ...memorySource, fields: { ...memorySource.fields, metadata: { accessCount: 3, lastAccessed: createdAt } } })).not.toHaveProperty('accessChange');
    });

    test('takes the namespace from the first path segment', () => {
        const nested = memory({ ...memorySource, PK: 'DIR#/a/b', SK: 'FILE#c', fields: { ...memorySource.fields, path: '/a/b/c', GSI1PK: 'LAYER#a' } });
        expect(nested.rows[0]?.values).toMatchObject({ path: '/a/b/c', dir: '/a/b', namespace: 'a' });
    });

    test('accepts a contact name of one to 200 characters only', () => {
        for(const length of [1, 200]) {
            const displayName = 'n'.repeat(length);
            expect(contact({ ...contactSource, fields: { ...contactSource.fields, displayName } }).rows[0]?.values.display_name).toBe(displayName);
        }
        for(const length of [0, 201]) {
            expect(() => contact({ ...contactSource, fields: { ...contactSource.fields, displayName: 'n'.repeat(length) } })).toThrow();
        }
    });

    test('requires the known internal IDs to be strings while keeping unknown members', () => {
        for(const _internal of [{ discordUserId: 5 }, { bskyDid: 5 }, { bskyDid: null }]) {
            expect(() => contact({ ...contactSource, fields: { ...contactSource.fields, _internal } })).toThrow();
        }
        expect(contact({ ...contactSource, fields: { ...contactSource.fields, _internal: { discordUserId: '1', bskyDid: 'did:x', other: 5 } } }).rows[0]?.values.internal).toEqual({ discordUserId: '1', bskyDid: 'did:x', other: 5 });
    });

    test('rejects a calendar partition that only contains the prefix', () => {
        expect(() => calendar({ ...calendarSource, PK: 'xCALCAL#SHARED' })).toThrow('Invariant violated in verify.calendar: invalid calendar key');
    });

    test('derives calendar rows in registration, server and entry order', () => {
        const entries = (name: string) => [{ calendarPath: `/${name}1`, label: `${name} one` }, { calendarPath: `/${name}2`, label: `${name} two` }];
        const server = (name: string) => ({ serverId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', description: name, serverUrl: 'https://example.test', username: 'user', password: 'test-only', calendars: entries(name) });
        const { rows } = calendar({ ...calendarSource, fields: { ...calendarSource.fields, servers: [server('a'), server('b')] } });
        expect(rows.map(({ table, values }) => [table, values.server_position ?? null, values.position ?? null, values.calendar_path ?? values.description ?? null])).toEqual([
            ['calendar_registrations', null, null, null],
            ['calendar_servers', null, 0, 'a'],
            ['calendar_entries', 0, 0, '/a1'],
            ['calendar_entries', 0, 1, '/a2'],
            ['calendar_servers', null, 1, 'b'],
            ['calendar_entries', 1, 0, '/b1'],
            ['calendar_entries', 1, 1, '/b2'],
        ]);
    });
});

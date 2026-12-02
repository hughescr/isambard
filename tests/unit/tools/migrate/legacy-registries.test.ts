import { describe, expect, it } from 'bun:test';
import { ZodError } from 'zod';
import { registryReaders } from '../../../../tools/migrate/legacy/registries';
import { LegacyRowError, type LegacyKeys } from '../../../../tools/migrate/legacy/shared';

type Kind = (typeof registryReaders)[number]['kind'];

function reader<K extends Kind>(kind: K): Extract<(typeof registryReaders)[number], { kind: K }> {
    const found = registryReaders.find(candidate => candidate.kind === kind);
    if(found === undefined) {
        throw new Error(`no ${kind} reader`);
    }
    return found as Extract<(typeof registryReaders)[number], { kind: K }>;
}

const calendar = reader('calendar');
const discordChannel = reader('discordChannel');

const NOW = '2026-11-01T10:00:00.000Z';
const LATER = '2026-11-02T11:30:00.000Z';

function failure(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    return undefined;
}

describe('registry reader list', () => {
    it('lists the calendar and Discord channel readers in order', () => {
        expect(registryReaders.map(r => r.kind)).toEqual(['calendar', 'discordChannel']);
    });

    it('recognizes every key shape by exactly one reader', () => {
        const shapes: [LegacyKeys, Kind][] = [
            [{ PK: 'CALCAL#user-1', SK: 'CALENDARS' }, 'calendar'],
            [{ PK: 'CALCAL#SHARED', SK: 'CALENDARS' }, 'calendar'],
            [{ PK: 'CHANNEL#123456', SK: 'METADATA' }, 'discordChannel'],
        ];
        for(const [keys, expected] of shapes) {
            expect(registryReaders.filter(r => r.matches(keys)).map(r => r.kind)).toEqual([expected]);
        }
    });

    it('recognizes nothing outside those shapes', () => {
        const others: LegacyKeys[] = [
            { PK: 'CALCAL#user-1', SK: 'OTHER' },
            { PK: 'CALCAL#user-1', SK: 'calendars' },
            { PK: 'CALENDAR#user-1', SK: 'CALENDARS' },
            { PK: 'CHANNEL#123456', SK: 'OTHER' },
            { PK: 'CHANNEL#123456', SK: 'metadata' },
            { PK: 'CHANNELS#123456', SK: 'METADATA' },
            { PK: 'GUILD#1', SK: 'CHANNEL#123456' },
            { PK: '', SK: '' },
        ];
        for(const keys of others) {
            expect(registryReaders.filter(r => r.matches(keys))).toEqual([]);
        }
    });
});

describe('calendar reader', () => {
    const personalKeys: LegacyKeys = { PK: 'CALCAL#user-1', SK: 'CALENDARS' };
    const sharedKeys: LegacyKeys = { PK: 'CALCAL#SHARED', SK: 'CALENDARS' };

    const server = {
        serverId:    '0b2c1a4e-8f3d-4c6a-9d1e-5a7b3c9e2f10',
        description: 'iCloud',
        serverUrl:   'https://caldav.example.com/',
        username:    'someone',
        password:    'app-specific-password',
        calendars:   [{ calendarPath: '/home/', label: 'Home' }, { calendarPath: '/work/', label: 'Work' }],
    };

    function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return { servers: [server], createdAt: NOW, updatedAt: LATER, ...overrides };
    }

    it('decodes a personal registration, taking the scope from the key', () => {
        expect<unknown>(calendar.read(personalKeys, body())).toEqual({
            scope:     { kind: 'personal', userId: 'user-1' },
            servers:   [server],
            createdAt: NOW,
            updatedAt: LATER,
        });
    });

    it('decodes the shared registration', () => {
        expect(calendar.read(sharedKeys, body()).scope).toEqual({ kind: 'shared' });
    });

    it('keeps the order of servers and calendars', () => {
        const second = { ...server, serverId: '7d0b6a5c-1e2f-4a3b-8c4d-9e0f1a2b3c4d', calendars: [{ calendarPath: '/b/', label: 'B' }, { calendarPath: '/a/', label: 'A' }] };
        const decoded = calendar.read(personalKeys, body({ servers: [second, server] }));
        expect<unknown>(decoded.servers.map(s => s.serverId)).toEqual([second.serverId, server.serverId]);
        expect(decoded.servers[0]?.calendars.map(c => c.label)).toEqual(['B', 'A']);
    });

    it('keeps a registration whose last server was removed', () => {
        expect(calendar.read(personalKeys, body({ servers: [] })).servers).toEqual([]);
    });

    it('keeps a user id that contains a hash', () => {
        expect(calendar.read({ PK: 'CALCAL#a#b', SK: 'CALENDARS' }, body()).scope).toEqual({ kind: 'personal', userId: 'a#b' });
    });

    it('lets the key decide the scope over any stored scope or user id attribute', () => {
        const decoded = calendar.read(personalKeys, body({ scope: { kind: 'shared' }, userId: 'someone-else' }));
        expect(decoded.scope).toEqual({ kind: 'personal', userId: 'user-1' });
        expect(Object.keys(decoded).toSorted((a, b) => a.localeCompare(b))).toEqual(['createdAt', 'scope', 'servers', 'updatedAt']);
        expect(calendar.read(sharedKeys, body({ scope: { kind: 'personal', userId: 'user-1' } })).scope).toEqual({ kind: 'shared' });
    });

    it('rejects a missing or invalid field', () => {
        for(const field of ['servers', 'createdAt', 'updatedAt']) {
            const row = body();
            Reflect.deleteProperty(row, field);
            expect(failure(() => calendar.read(personalKeys, row))).toBeInstanceOf(ZodError);
        }
        const invalid: Record<string, unknown>[] = [
            { createdAt: 'then' },
            { servers: [{ ...server, serverId: 'not-a-uuid' }] },
            { servers: [{ ...server, description: '' }] },
            { servers: [{ ...server, serverUrl: 'not a url' }] },
            { servers: [{ ...server, username: '' }] },
            { servers: [{ ...server, password: '' }] },
            { servers: [{ ...server, calendars: [] }] },
            { servers: [{ ...server, calendars: [{ calendarPath: '', label: 'x' }] }] },
            { servers: [{ ...server, calendars: [{ calendarPath: '/x/', label: '' }] }] },
            { servers: 'none' },
        ];
        for(const overrides of invalid) {
            expect(failure(() => calendar.read(personalKeys, body(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('throws a row error for a key with no user', () => {
        expect(failure(() => calendar.read({ PK: 'CALCAL#', SK: 'CALENDARS' }, body()))).toBeInstanceOf(LegacyRowError);
    });
});

describe('registry reader failure reasons', () => {
    const channelKeys: LegacyKeys = { PK: 'CHANNEL#123456', SK: 'METADATA' };
    const channelBody = { channelId: '123456', guildId: '789012', isMuted: false, createdAt: NOW, updatedAt: LATER, GSI1PK: 'GUILD#789012' };

    function reasonOf(run: () => unknown): string {
        const error = failure(run);
        expect(error).toBeInstanceOf(LegacyRowError);
        return (error as LegacyRowError).message;
    }

    const cases: [string, () => unknown, string][] = [
        ['a calendar key with no owner', () => calendar.read({ PK: 'CALCAL#', SK: 'CALENDARS' }, {}), 'calendar key has no owner'],
        ['a channel key with no channel', () => discordChannel.read({ PK: 'CHANNEL#', SK: 'METADATA' }, { ...channelBody, channelId: '' }), 'channel key has no channel'],
        ['a channel that differs from its key', () => discordChannel.read(channelKeys, { ...channelBody, channelId: '999' }), 'channel differs from its key'],
        ['a channel scope index that differs', () => discordChannel.read(channelKeys, { ...channelBody, GSI1PK: 'GUILD#555' }), 'channel scope index differs from its scope'],
        ['a role index that differs', () => discordChannel.read(channelKeys, { ...channelBody, isWellKnown: 'general', GSI2PK: 'WELLKNOWN#fallback', GSI2SK: 'CHANNEL' }), 'channel role index differs from its role'],
        ['a role whose index keys are missing', () => discordChannel.read(channelKeys, { ...channelBody, isWellKnown: 'general' }), 'channel role index differs from its role'],
        ['index keys on a channel with no role', () => discordChannel.read(channelKeys, { ...channelBody, GSI2PK: 'WELLKNOWN#general', GSI2SK: 'CHANNEL' }), 'channel role index differs from its role'],
    ];

    it.each(cases)('reports %s with its fixed reason', (_label, run, message) => {
        expect(reasonOf(run)).toBe(message);
    });
});

describe('Discord channel reader', () => {
    const keys: LegacyKeys = { PK: 'CHANNEL#123456', SK: 'METADATA' };

    function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            channelId: '123456',
            guildId:   '789012',
            isMuted:   false,
            createdAt: NOW,
            updatedAt: LATER,
            GSI1PK:    'GUILD#789012',
            GSI1SK:    'CHANNEL#123456',
            ...overrides,
        };
    }

    function wellKnownBody(type: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return body({ isWellKnown: type, GSI2PK: `WELLKNOWN#${type}`, GSI2SK: 'CHANNEL', ...overrides });
    }

    it('decodes a plain channel', () => {
        const decoded = discordChannel.read(keys, body());
        expect(decoded).toEqual({ channelId: '123456', scope: '789012', isMuted: false, createdAt: NOW, updatedAt: LATER });
        expect('wellKnown' in decoded).toBe(false);
    });

    it('decodes a muted channel and a direct-message scope', () => {
        const decoded = discordChannel.read(keys, body({ isMuted: true, guildId: 'DM', GSI1PK: 'GUILD#DM' }));
        expect(decoded.isMuted).toBe(true);
        expect(decoded.scope).toBe('DM');
    });

    it('treats an absent mute flag as not muted', () => {
        const { isMuted: _muted, ...row } = body();
        expect(discordChannel.read(keys, row).isMuted).toBe(false);
    });

    it('exposes every well-known role', () => {
        for(const role of ['general', 'catch-up', 'perch-time', 'fallback']) {
            expect<string | undefined>(discordChannel.read(keys, wellKnownBody(role)).wellKnown).toBe(role);
        }
    });

    it('accepts a row with no secondary index keys while it holds no role', () => {
        const { GSI1PK: _pk, GSI1SK: _sk, ...row } = body();
        expect(discordChannel.read(keys, row).channelId).toBe('123456');
    });

    it('ignores the scope-listing sort key, which older rows built from the channel name', () => {
        expect(discordChannel.read(keys, body({ GSI1SK: 'CHANNEL#general-chat' })).channelId).toBe('123456');
    });

    it('rejects a missing or invalid field', () => {
        for(const field of ['channelId', 'guildId', 'createdAt', 'updatedAt']) {
            const row = body();
            Reflect.deleteProperty(row, field);
            expect(failure(() => discordChannel.read(keys, row))).toBeInstanceOf(ZodError);
        }
        const invalid: Record<string, unknown>[] = [
            { channelId: '' },
            { guildId: '' },
            { guildId: 5 },
            { isMuted: 'no' },
            { isWellKnown: 'dev-chat' },
            { createdAt: 'then' },
            { updatedAt: 0 },
            { GSI1PK: 5 },
            { GSI2PK: 5 },
            { GSI2SK: 5 },
        ];
        for(const overrides of invalid) {
            expect(failure(() => discordChannel.read(keys, body(overrides)))).toBeInstanceOf(ZodError);
        }
    });

    it('throws a row error when the body channel differs from the key or the key has no channel', () => {
        expect(failure(() => discordChannel.read(keys, body({ channelId: '999' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => discordChannel.read({ PK: 'CHANNEL#', SK: 'METADATA' }, body({ channelId: '' })))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error when the scope index disagrees with the scope', () => {
        expect(failure(() => discordChannel.read(keys, body({ GSI1PK: 'GUILD#555' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => discordChannel.read(keys, body({ GSI1PK: 'DM' })))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error when the role index disagrees with the role', () => {
        expect(failure(() => discordChannel.read(keys, wellKnownBody('general', { GSI2PK: 'WELLKNOWN#fallback' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => discordChannel.read(keys, wellKnownBody('general', { GSI2SK: 'OTHER' })))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error for a role whose index keys are missing, which the old lookup could not find', () => {
        const { GSI2PK: _pk, ...withoutPartition } = wellKnownBody('general');
        expect(failure(() => discordChannel.read(keys, withoutPartition))).toBeInstanceOf(LegacyRowError);
        const { GSI2SK: _sk, ...withoutSort } = wellKnownBody('general');
        expect(failure(() => discordChannel.read(keys, withoutSort))).toBeInstanceOf(LegacyRowError);
    });

    it('throws a row error for role index keys on a channel with no role', () => {
        expect(failure(() => discordChannel.read(keys, body({ GSI2PK: 'WELLKNOWN#general', GSI2SK: 'CHANNEL' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => discordChannel.read(keys, body({ GSI2PK: 'WELLKNOWN#general' })))).toBeInstanceOf(LegacyRowError);
        expect(failure(() => discordChannel.read(keys, body({ GSI2SK: 'CHANNEL' })))).toBeInstanceOf(LegacyRowError);
    });
});

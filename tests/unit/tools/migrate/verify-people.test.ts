import type { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Store } from '../../../../tools/migrate/verify/tables';
import { verifyDatabase } from '../../../../tools/migrate/verify/verify';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';

const created = '2025-03-01T08:30:04.000Z';
const updated = '2025-03-02T08:30:04.000Z';
const changed = '2025-03-03T08:30:04.000Z';
const cutoffMs = 1_750_000_000_000;
const expiry = 1_750_000_001;
const serverId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const memoryKeys = { PK: 'DIR#/identity/écho', SK: 'FILE#note' };
const contactKeys = { PK: 'CONTACT#sample', SK: 'PROFILE' };
const allowlistKeys = { PK: 'PERSON#ALLOWLIST', SK: 'PERSON#sample' };
const calendarKeys = { PK: 'CALCAL#sample', SK: 'CALENDARS' };
const discordKeys = { PK: 'CHANNEL#123', SK: 'METADATA' };

function sourceLine(keys: { PK: string, SK: string }, attributes: Record<string, unknown>): string {
    return JSON.stringify({ PK: { S: keys.PK }, SK: { S: keys.SK }, ...attributes });
}

const memoryAttributes = {
    path:        { S: '/identity/écho/note' },
    content:     { S: 'hello' },
    contentType: { S: 'text/plain' },
    GSI1PK:      { S: 'LAYER#identity' },
    GSI1SK:      { S: `UPDATED#${updated}` },
    metadata:    { M: { accessCount: { N: '2' }, lastAccessed: { S: updated }, nested: { L: [{ BOOL: false }, { NULL: true }] }, label: { S: '' } } },
    tags:        { SS: ['Urgent', 'urgent', 'other'] },
    createdAt:   { S: created },
    updatedAt:   { S: updated },
    TTL:         { N: String(expiry) },
};
const lines = [
    sourceLine(memoryKeys, memoryAttributes),
    sourceLine(contactKeys, {
        personId:    { S: 'sample' },
        displayName: { S: 'Sample' },
        notes:       { S: '' },
        _internal:   { M: { discordUserId: { S: '111' }, bskyDid: { S: 'did:plc:test' } } },
        identifiers: { L: [
            { M: { platform: { S: 'name' }, value: { S: '  ÉCHO  ' } } },
            { M: { platform: { S: 'email' }, value: { S: 'Sample@Example.test' } } },
        ] },
        createdAt: { S: created },
        updatedAt: { S: updated },
        GSI2PK:    { S: 'CONTACTS' },
        GSI2SK:    { S: 'CONTACT#sample' },
    }),
    sourceLine({ PK: 'CONTACT#no-internal', SK: 'PROFILE' }, {
        personId:    { S: 'no-internal' },
        displayName: { S: 'No Internal' },
        identifiers: { L: [{ M: { platform: { S: 'name' }, value: { S: 'No Internal' } } }] },
        createdAt:   { S: created },
        updatedAt:   { S: updated },
    }),
    sourceLine({ PK: 'CONTACT#empty-internal', SK: 'PROFILE' }, {
        personId:    { S: 'empty-internal' },
        displayName: { S: 'Empty Internal' },
        _internal:   { M: {} },
        identifiers: { L: [{ M: { platform: { S: 'name' }, value: { S: 'Empty Internal' } } }] },
        createdAt:   { S: created },
        updatedAt:   { S: updated },
    }),
    sourceLine(allowlistKeys, { personId: { S: 'sample' }, addedAt: { S: created }, addedBy: { S: 'discord-command' }, notes: { S: '' } }),
    sourceLine({ PK: 'PERSON#ALLOWLIST', SK: 'INDEX' }, { personIds: { SS: ['sample'] } }),
    sourceLine(calendarKeys, {
        // A stale body scope must not override the authoritative PK, and duplicate IDs are data.
        scope:   { M: { kind: { S: 'shared' } } },
        userId:  { S: 'wrong' },
        servers: { L: [
            { M: {
                serverId:    { S: serverId },
                description: { S: 'First' },
                serverUrl:   { S: 'https://first.example.test/' },
                username:    { S: 'user1' },
                password:    { S: 'test-password1' },
                calendars:   { L: [
                    { M: { calendarPath: { S: '/same' }, label: { S: 'First Label' } } },
                    { M: { calendarPath: { S: '/same' }, label: { S: 'Second Label' } } },
                ] },
            } },
            { M: {
                serverId:    { S: serverId },
                description: { S: 'Second' },
                serverUrl:   { S: 'https://second.example.test/' },
                username:    { S: 'user2' },
                password:    { S: 'test-password2' },
                calendars:   { L: [{ M: { calendarPath: { S: '/other' }, label: { S: 'Other Label' } } }] },
            } },
        ] },
        createdAt: { S: created },
        updatedAt: { S: updated },
    }),
    sourceLine({ PK: 'CALCAL#SHARED', SK: 'CALENDARS' }, { servers: { L: [] }, createdAt: { S: created }, updatedAt: { S: updated } }),
    sourceLine(discordKeys, {
        channelId:   { S: '123' },
        guildId:     { S: '456' },
        isMuted:     { BOOL: true },
        isWellKnown: { S: 'general' },
        GSI1PK:      { S: 'GUILD#456' },
        GSI1SK:      { S: 'CHANNEL#123' },
        GSI2PK:      { S: 'WELLKNOWN#general' },
        GSI2SK:      { S: 'CHANNEL' },
        createdAt:   { S: created },
        updatedAt:   { S: updated },
    }),
    sourceLine({ PK: 'CHANNEL#789', SK: 'METADATA' }, { channelId: { S: '789' }, guildId: { S: 'DM' }, isMuted: { BOOL: false }, createdAt: { S: created }, updatedAt: { S: updated } }),
];

function seed(db: Database): void {
    db.run(`
        INSERT INTO memories (id, path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at)
            VALUES (31, '/identity/écho/note', 'hello', 'text/plain', 'b35b40b84ed420d74873e38a0630438cbd2081a96807ef760a0b4d62f77df764',
                    '{"label":"","nested":[false,null]}', 2, '${updated}', '${created}', '${updated}', ${expiry});
        INSERT INTO memory_tags (tag, memory_id) VALUES ('urgent', 31), ('other', 31);
        INSERT INTO contacts (person_id, display_name, notes, internal, created_at, updated_at) VALUES
            ('sample', 'Sample', '', '{"bskyDid":"did:plc:test","discordUserId":"111"}', '${created}', '${updated}'),
            ('no-internal', 'No Internal', NULL, NULL, '${created}', '${updated}'),
            ('empty-internal', 'Empty Internal', NULL, '{}', '${created}', '${updated}');
        INSERT INTO contact_identifiers (person_id, position, platform, value, normalized_value) VALUES
            ('sample', 0, 'name', '  ÉCHO  ', 'écho'), ('sample', 1, 'email', 'Sample@Example.test', 'sample@example.test'),
            ('no-internal', 0, 'name', 'No Internal', 'no internal'), ('empty-internal', 0, 'name', 'Empty Internal', 'empty internal');
        INSERT INTO allowlist (person_id, added_at, added_by, notes) VALUES ('sample', '${created}', 'discord-command', '');
        INSERT INTO calendar_registrations (scope, created_at, updated_at) VALUES
            ('sample', '${created}', '${updated}'), ('SHARED', '${created}', '${updated}');
        INSERT INTO calendar_servers (scope, position, server_id, description, server_url, username, password) VALUES
            ('sample', 0, '${serverId}', 'First', 'https://first.example.test/', 'user1', 'test-password1'),
            ('sample', 1, '${serverId}', 'Second', 'https://second.example.test/', 'user2', 'test-password2');
        INSERT INTO calendar_entries (scope, server_position, position, calendar_path, label) VALUES
            ('sample', 0, 0, '/same', 'First Label'), ('sample', 0, 1, '/same', 'Second Label'), ('sample', 1, 0, '/other', 'Other Label');
        INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at) VALUES
            ('123', '456', 1, 'general', '${created}', '${updated}'), ('789', 'DM', 0, NULL, '${created}', '${updated}');
    `);
}

test('independent SQL fixture: live memory, ordered identifiers, allowlist, calendar scopes and Discord channels', async () => {
    using db = createTestDatabase();
    seed(db);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(true);
    expect(result.differences).toEqual([]);
    expect(result.tagCaseChanges).toEqual([memoryKeys]);
    expect(result.accessNormalisations).toEqual([]);
});

test('memory reports both access repairs without exposing malformed source values', async () => {
    using db = createTestDatabase();
    seed(db);
    db.run('UPDATE memories SET access_count = 0, last_accessed_at = NULL');
    const metadata = memoryAttributes.metadata.M;
    const malformed = sourceLine(memoryKeys, {
        ...memoryAttributes,
        metadata: { M: { ...metadata, accessCount: { N: '1.25' }, lastAccessed: { S: 'yesterday' } } },
    });
    const result = await verifyDatabase(db, [malformed, ...lines.slice(1)], { cutoffMs });
    expect(result.verified).toBe(true);
    expect(result.differences).toEqual([]);
    expect(result.tagCaseChanges).toEqual([memoryKeys]);
    expect(result.accessNormalisations).toEqual([{ keys: memoryKeys, reason: 'accessCount -> 0; lastAccessed -> NULL' }]);
});

test('memory exactly at cutoff is excluded with its tags; a malformed expired memory still fails', async () => {
    using db = createTestDatabase();
    seed(db);
    db.run('DELETE FROM memories');
    const rest = lines.slice(1);
    const exactExpiry = { N: String(cutoffMs / 1000) };
    const expired = sourceLine(memoryKeys, { ...memoryAttributes, TTL: exactExpiry });
    const malformed = sourceLine(memoryKeys, { ...memoryAttributes, TTL: exactExpiry, contentType: { S: 'unsupported' } });
    const validResult = await verifyDatabase(db, [expired, ...rest], { cutoffMs });
    expect(validResult.verified).toBe(true);
    expect(validResult.differences).toEqual([]);
    const invalidResult = await verifyDatabase(db, [malformed, ...rest], { cutoffMs });
    expect(invalidResult.verified).toBe(false);
    expect(invalidResult.differences).not.toHaveLength(0);
});

// The verifier reports fingerprints, not raw text or JSON content.
function reportedValue(value: unknown): unknown {
    if(value === null || typeof value === 'number') {
        return value;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return { bytes: Buffer.byteLength(text), sha256Prefix: createHash('sha256').update(text).digest('hex').slice(0, 12) };
}

type FieldCase = [Store, { PK: string, SK: string }, string, string, unknown, unknown, string];
const fieldCases: FieldCase[] = [
    ['memory', memoryKeys, 'memories', 'content', 'hello', 'changed', "UPDATE memories SET content = 'changed'"],
    ['memory', memoryKeys, 'memories', 'content_type', 'text/plain', 'text/markdown', "UPDATE memories SET content_type = 'text/markdown'"],
    ['memory', memoryKeys, 'memories', 'content_hash', 'b35b40b84ed420d74873e38a0630438cbd2081a96807ef760a0b4d62f77df764', 'wrong', "UPDATE memories SET content_hash = 'wrong'"],
    ['memory', memoryKeys, 'memories', 'metadata', { nested: [false, null], label: '' }, { label: '', nested: [null, false] }, `UPDATE memories SET metadata = '{"label":"","nested":[null,false]}'`],
    ['memory', memoryKeys, 'memories', 'access_count', 2, 0, 'UPDATE memories SET access_count = 0'],
    ['memory', memoryKeys, 'memories', 'last_accessed_at', updated, null, 'UPDATE memories SET last_accessed_at = NULL'],
    ['memory', memoryKeys, 'memories', 'created_at', created, changed, `UPDATE memories SET created_at = '${changed}'`],
    ['memory', memoryKeys, 'memories', 'updated_at', updated, changed, `UPDATE memories SET updated_at = '${changed}'`],
    ['memory', memoryKeys, 'memories', 'expires_at', expiry, null, 'UPDATE memories SET expires_at = NULL'],
    ['contact', contactKeys, 'contacts', 'display_name', 'Sample', 'Changed', "UPDATE contacts SET display_name = 'Changed' WHERE person_id = 'sample'"],
    ['contact', contactKeys, 'contacts', 'notes', '', null, "UPDATE contacts SET notes = NULL WHERE person_id = 'sample'"],
    ['contact', contactKeys, 'contacts', 'internal', { discordUserId: '111', bskyDid: 'did:plc:test' }, {}, "UPDATE contacts SET internal = '{}' WHERE person_id = 'sample'"],
    ['contact', { PK: 'CONTACT#no-internal', SK: 'PROFILE' }, 'contacts', 'internal', null, {}, "UPDATE contacts SET internal = '{}' WHERE person_id = 'no-internal'"],
    ['contact', { PK: 'CONTACT#empty-internal', SK: 'PROFILE' }, 'contacts', 'internal', {}, null, "UPDATE contacts SET internal = NULL WHERE person_id = 'empty-internal'"],
    ['contact', contactKeys, 'contacts', 'created_at', created, changed, `UPDATE contacts SET created_at = '${changed}' WHERE person_id = 'sample'`],
    ['contact', contactKeys, 'contacts', 'updated_at', updated, changed, `UPDATE contacts SET updated_at = '${changed}' WHERE person_id = 'sample'`],
    ['contact', contactKeys, 'contact_identifiers', 'platform', 'name', 'nickname', "UPDATE contact_identifiers SET platform = 'nickname' WHERE person_id = 'sample' AND position = 0"],
    ['contact', contactKeys, 'contact_identifiers', 'value', '  ÉCHO  ', 'écho', "UPDATE contact_identifiers SET value = 'écho' WHERE person_id = 'sample' AND position = 0"],
    ['contact', contactKeys, 'contact_identifiers', 'normalized_value', 'écho', 'ÉCHO', "UPDATE contact_identifiers SET normalized_value = 'ÉCHO' WHERE person_id = 'sample' AND position = 0"],
    ['allowlistPerson', allowlistKeys, 'allowlist', 'added_at', created, changed, `UPDATE allowlist SET added_at = '${changed}'`],
    ['allowlistPerson', allowlistKeys, 'allowlist', 'added_by', 'discord-command', 'different-source', "UPDATE allowlist SET added_by = 'different-source'"],
    ['allowlistPerson', allowlistKeys, 'allowlist', 'notes', '', null, 'UPDATE allowlist SET notes = NULL'],
    ['calendar', calendarKeys, 'calendar_registrations', 'created_at', created, changed, `UPDATE calendar_registrations SET created_at = '${changed}' WHERE scope = 'sample'`],
    ['calendar', calendarKeys, 'calendar_registrations', 'updated_at', updated, changed, `UPDATE calendar_registrations SET updated_at = '${changed}' WHERE scope = 'sample'`],
    ['calendar', calendarKeys, 'calendar_servers', 'server_id', serverId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', "UPDATE calendar_servers SET server_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' WHERE position = 0"],
    ['calendar', calendarKeys, 'calendar_servers', 'description', 'First', 'Changed', "UPDATE calendar_servers SET description = 'Changed' WHERE position = 0"],
    ['calendar', calendarKeys, 'calendar_servers', 'server_url', 'https://first.example.test/', 'https://changed.example.test/', "UPDATE calendar_servers SET server_url = 'https://changed.example.test/' WHERE position = 0"],
    ['calendar', calendarKeys, 'calendar_servers', 'username', 'user1', 'user3', "UPDATE calendar_servers SET username = 'user3' WHERE position = 0"],
    ['calendar', calendarKeys, 'calendar_entries', 'calendar_path', '/same', '/changed', "UPDATE calendar_entries SET calendar_path = '/changed' WHERE server_position = 0 AND position = 0"],
    ['calendar', calendarKeys, 'calendar_entries', 'label', 'First Label', 'Changed', "UPDATE calendar_entries SET label = 'Changed' WHERE server_position = 0 AND position = 0"],
    ['discordChannel', discordKeys, 'discord_channels', 'scope', '456', 'DM', "UPDATE discord_channels SET scope = 'DM' WHERE channel_id = '123'"],
    ['discordChannel', discordKeys, 'discord_channels', 'is_muted', 1, 0, "UPDATE discord_channels SET is_muted = 0 WHERE channel_id = '123'"],
    ['discordChannel', discordKeys, 'discord_channels', 'well_known', 'general', null, "UPDATE discord_channels SET well_known = NULL WHERE channel_id = '123'"],
    ['discordChannel', discordKeys, 'discord_channels', 'created_at', created, changed, `UPDATE discord_channels SET created_at = '${changed}' WHERE channel_id = '123'`],
    ['discordChannel', discordKeys, 'discord_channels', 'updated_at', updated, changed, `UPDATE discord_channels SET updated_at = '${changed}' WHERE channel_id = '123'`],
];

test.each(fieldCases)('%s detects changed %p %s.%s', async (store, keys, table, column, expected, found, sql) => {
    using db = createTestDatabase();
    seed(db);
    db.run(sql);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    expect(result.differences).toHaveLength(1);
    expect(result.differences[0]).toEqual({ store, keys, table, column, expected: reportedValue(expected), found: reportedValue(found) });
});

test('calendar detects a changed password without relying on how mismatch values are redacted', async () => {
    using db = createTestDatabase();
    seed(db);
    db.run("UPDATE calendar_servers SET password = 'test-only-changed' WHERE position = 0");
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    expect(result.differences).toHaveLength(1);
    expect(result.differences[0]).toMatchObject({ store: 'calendar', keys: calendarKeys, table: 'calendar_servers', column: 'password' });
});

test.each([
    ['dir', '/identity/écho', 'memories_dir'],
    ['namespace', 'identity', 'memories_namespace_updated'],
])('memory detects a bad generated %s independently of the path', async (column, expected, index) => {
    using db = createTestDatabase();
    seed(db);
    db.run(`DROP INDEX ${index}; ALTER TABLE memories DROP COLUMN ${column}; ALTER TABLE memories ADD COLUMN ${column} TEXT DEFAULT 'wrong'`);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    expect(result.differences).toHaveLength(3);
    expect(result.differences).toContainEqual({
        store: 'memory', keys: memoryKeys, table: 'memories', column, expected: reportedValue(expected), found: reportedValue('wrong'),
    });
    expect(result.differences).toContainEqual(expect.objectContaining({ column: 'missing', schemaObject: { type: 'index', name: index } }));
    expect(result.differences).toContainEqual(expect.objectContaining({ column: 'definition', schemaObject: { type: 'table', name: 'memories' } }));
});

// Remove or add exactly one physical row. Disabling FK enforcement permits an isolated missing-parent fault.
const rowFaults: [Store, string, string, string, string][] = [
    ['memory', 'memories', 'path', 'id=31', "INSERT INTO memories(path,content,content_hash,content_type,created_at,updated_at) VALUES('/extra','x','h','text/plain','t','t')"],
    ['memory', 'memory_tags', 'tag,memory_id', "tag='urgent'", "INSERT INTO memory_tags VALUES('extra',31)"],
    ['contact', 'contacts', 'person_id', "person_id='sample'", "INSERT INTO contacts VALUES('extra','Extra',NULL,NULL,'t','t')"],
    ['contact', 'contact_identifiers', 'person_id,position', "person_id='sample' AND position=0", "INSERT INTO contact_identifiers VALUES('sample',9,'name','X','x')"],
    ['allowlistPerson', 'allowlist', 'person_id', "person_id='sample'", "INSERT INTO allowlist VALUES('no-internal','t','extra',NULL)"],
    ['calendar', 'calendar_registrations', 'scope', "scope='SHARED'", "INSERT INTO calendar_registrations VALUES('extra','t','t')"],
    ['calendar', 'calendar_servers', 'scope,position', "scope='sample' AND position=0", "INSERT INTO calendar_servers VALUES('sample',9,'x','x','x','x','x')"],
    ['calendar', 'calendar_entries', 'scope,server_position,position', "scope='sample' AND server_position=0 AND position=0", "INSERT INTO calendar_entries VALUES('sample',0,9,'x','x')"],
    ['discordChannel', 'discord_channels', 'channel_id', "channel_id='123'", "INSERT INTO discord_channels VALUES('1','DM',0,NULL,'t','t')"],
];
test.each(rowFaults)('%s flags one missing %s row', async (store, table, column, predicate) => {
    using db = createTestDatabase();
    seed(db);
    db.run(`PRAGMA foreign_keys=OFF; DELETE FROM ${table} WHERE ${predicate}`);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    expect(result.differences).toContainEqual(expect.objectContaining({ store, table, column, found: { absent: true } }));
});
test.each(rowFaults)('%s flags one extra %s row', async (store, table, column, _predicate, insert) => {
    using db = createTestDatabase();
    seed(db);
    db.run(insert);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    expect(result.differences).toEqual([expect.objectContaining({ store, table, column, keys: null, expected: { absent: true } })]);
});

const keyCases: [Store, string, string, string][] = [
    ['memory', 'memories', 'path', "UPDATE memories SET path = '/identity/écho/wrong'"],
    ['memory', 'memory_tags', 'tag,memory_id', "UPDATE memory_tags SET tag = 'wrong' WHERE tag = 'urgent'"],
    ['memory', 'memory_tags', 'tag,memory_id', `INSERT INTO memories (id,path,content,content_type,content_hash,created_at,updated_at) VALUES (32,'/extra','x','text/plain','x','${created}','${updated}'); UPDATE memory_tags SET memory_id = 32 WHERE tag = 'urgent'`],
    ['contact', 'contacts', 'person_id', "UPDATE contacts SET person_id = 'changed' WHERE person_id = 'no-internal'; UPDATE contact_identifiers SET person_id = 'changed' WHERE person_id = 'no-internal'"],
    ['contact', 'contact_identifiers', 'person_id,position', "UPDATE contact_identifiers SET position = 2 WHERE person_id = 'sample' AND position = 0"],
    ['contact', 'contact_identifiers', 'person_id,position', "UPDATE contact_identifiers SET person_id = 'no-internal' WHERE person_id = 'sample' AND position = 1"],
    ['allowlistPerson', 'allowlist', 'person_id', "UPDATE allowlist SET person_id = 'empty-internal'"],
    ['calendar', 'calendar_registrations', 'scope', "UPDATE calendar_registrations SET scope = 'other' WHERE scope = 'SHARED'"],
    ['calendar', 'calendar_servers', 'scope,position', 'UPDATE calendar_servers SET position = 9 WHERE position = 1; UPDATE calendar_entries SET server_position = 9 WHERE server_position = 1'],
    ['calendar', 'calendar_servers', 'scope,position', "UPDATE calendar_servers SET scope = 'SHARED' WHERE position = 1; UPDATE calendar_entries SET scope = 'SHARED' WHERE server_position = 1"],
    ['calendar', 'calendar_entries', 'scope,server_position,position', 'UPDATE calendar_entries SET position = 9 WHERE server_position = 0 AND position = 1'],
    ['calendar', 'calendar_entries', 'scope,server_position,position', 'UPDATE calendar_entries SET server_position = 1 WHERE server_position = 0 AND position = 1'],
    ['calendar', 'calendar_entries', 'scope,server_position,position', `INSERT INTO calendar_servers VALUES ('SHARED',0,'${serverId}','Extra','https://extra.example.test/','u','p'); UPDATE calendar_entries SET scope = 'SHARED' WHERE server_position = 0 AND position = 1`],
    ['discordChannel', 'discord_channels', 'channel_id', "UPDATE discord_channels SET channel_id = '999' WHERE channel_id = '789'"],
];

test.each(keyCases)('%s detects missing and extra %s keys (%s)', async (store, table, column, sql) => {
    using db = createTestDatabase();
    seed(db);
    db.run(`PRAGMA defer_foreign_keys = ON; BEGIN; ${sql}; COMMIT;`);
    const result = await verifyDatabase(db, lines, { cutoffMs });
    expect(result.verified).toBe(false);
    const matches = result.differences.filter(difference => difference.table === table && difference.column === column);
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ store, found: { absent: true } });
    expect(matches[0]?.keys).not.toBeNull();
    expect(matches[1]).toMatchObject({ store, keys: null, expected: { absent: true } });
});

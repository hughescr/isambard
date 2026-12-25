import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError } from '@/errors';
import { SCHEMA_STEPS, SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL, SCHEMA_V4_SQL, SCHEMA_VERSION, migrate, readUserVersion, type SchemaStep } from '@/storage/sqlite/schema';

const EXPECTED_COLUMNS: Record<string, string[]> = {
    memories:               ['id', 'path', 'dir', 'namespace', 'content', 'content_type', 'content_hash', 'metadata', 'access_count', 'last_accessed_at', 'created_at', 'updated_at', 'expires_at'],
    memory_tags:            ['tag', 'memory_id'],
    memory_revisions:       ['id', 'path', 'content', 'content_type', 'metadata', 'tags', 'created_at', 'source_updated_at', 'superseded_at', 'cause'],
    contacts:               ['person_id', 'display_name', 'notes', 'internal', 'created_at', 'updated_at'],
    contact_identifiers:    ['person_id', 'position', 'platform', 'value', 'normalized_value'],
    allowlist:              ['person_id', 'added_at', 'added_by', 'notes'],
    calendar_registrations: ['scope', 'created_at', 'updated_at'],
    calendar_servers:       ['scope', 'position', 'server_id', 'description', 'server_url', 'username', 'password'],
    calendar_entries:       ['scope', 'server_position', 'position', 'calendar_path', 'label'],
    discord_channels:       ['channel_id', 'scope', 'is_muted', 'well_known', 'created_at', 'updated_at'],
    session_journal:        ['id', 'role', 'at', 'type', 'entry', 'expires_at'],
    session_resume:         ['role', 'session_id', 'updated_at'],
    operational_state:      ['owner', 'name', 'content', 'updated_at'],
    pending_notices:        ['id', 'notice'],
    outbox:                 ['seq', 'service', 'priority', 'dedupe_key', 'next_attempt_at', 'item', 'expires_at'],
    allowlist_sagas:        ['id', 'state', 'saga', 'created_at', 'updated_at', 'expires_at'],
    approved_actions:       [
        'id', 'state', 'type', 'params', 'approval_channel_id', 'approval_message_id', 'claim_id', 'failure_kind', 'last_error',
        'first_claimed_at', 'ambiguous_sends', 'resolved_by', 'outcome_report_pending', 'outcome_notified', 'escalated',
        'created_at', 'updated_at', 'expires_at',
    ],
    approved_action_admin_pings: ['action_id', 'channel_id', 'message_id', 'expires_at'],
    bsky_rejections:             ['uuid', 'rejected_at', 'rejection', 'expires_at'],
    bsky_approval_requests:      ['id', 'request', 'expires_at'],
};

interface IndexDefinition {
    table:   string
    unique:  boolean
    /** Key columns in order, a descending one suffixed ` DESC`. */
    columns: string[]
    /** The partial-index condition, or null for a full index. */
    where:   string | null
}

/** Every index of design §5.1-§5.10, by name. */
const EXPECTED_INDEXES: Record<string, IndexDefinition> = {
    approved_actions_state:      { table: 'approved_actions', unique: false, columns: ['state'], where: null },
    contact_identifiers_lookup:  { table: 'contact_identifiers', unique: false, columns: ['platform', 'normalized_value'], where: null },
    discord_channels_scope:      { table: 'discord_channels', unique: false, columns: ['scope'], where: null },
    discord_channels_well_known: { table: 'discord_channels', unique: true, columns: ['well_known'], where: 'well_known IS NOT NULL' },
    memories_dir:                { table: 'memories', unique: false, columns: ['dir', 'created_at', 'id'], where: null },
    memories_expires:            { table: 'memories', unique: false, columns: ['expires_at'], where: 'expires_at IS NOT NULL' },
    memories_namespace_updated:  { table: 'memories', unique: false, columns: ['namespace', 'updated_at DESC', 'id DESC'], where: null },
    memory_revisions_path:       { table: 'memory_revisions', unique: false, columns: ['path', 'id'], where: null },
    memory_tags_by_memory:       { table: 'memory_tags', unique: false, columns: ['memory_id'], where: null },
    outbox_due:                  { table: 'outbox', unique: false, columns: ['service', 'priority', 'seq'], where: null },
    session_journal_role_at:     { table: 'session_journal', unique: false, columns: ['role', 'at', 'id'], where: null },
};

const NOW = '2026-12-02T00:00:00.000Z';

describe('the current schema (version 4)', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    function insertMemory(path: string, extra = ''): void {
        db.run(`INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at${extra ? ', metadata' : ''}) VALUES (?, 'c', 'text/markdown', 'h', ?, ?${extra ? ', ?' : ''})`,
            extra ? [path, NOW, NOW, extra] : [path, NOW, NOW]);
    }

    function insertContact(personId: string): void {
        db.run('INSERT INTO contacts (person_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)', [personId, 'P', NOW, NOW]);
    }

    function insertChannel(channelId: string, values: { isMuted?: number, wellKnown?: string | null } = {}): void {
        db.run('INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            [channelId, 'DM', values.isMuted ?? 0, values.wellKnown ?? null, NOW, NOW]);
    }

    test('is at user_version 4, the newest version the code knows', () => {
        expect(SCHEMA_VERSION).toBe(4);
        expect(SCHEMA_STEPS.map(step => step.version)).toEqual([1, 2, 3, 4]);
        expect(readUserVersion(db)).toBe(SCHEMA_VERSION);
    });

    test('creates every table of design §5.1-§5.10 with its columns, and no other', () => {
        const byName = (a: string, b: string): number => (a < b ? -1 : 1);
        const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
        expect(tables.toSorted(byName)).toEqual(Object.keys(EXPECTED_COLUMNS).toSorted(byName));
        for(const [table, columns] of Object.entries(EXPECTED_COLUMNS)) {
            const actual = db.query<{ name: string }, []>(`SELECT name FROM pragma_table_xinfo('${table}') ORDER BY cid`).all().map(row => row.name);
            expect({ table, columns: actual }).toEqual({ table, columns });
        }
    });

    test('creates every index of design §5.1-§5.10, with its table, columns, order, uniqueness and condition, and no other', () => {
        const rows = db.query<{ name: string, tbl: string, uniq: number, sql: string }, []>(
            "SELECT s.name, s.tbl_name AS tbl, l.\"unique\" AS uniq, s.sql FROM sqlite_schema s JOIN pragma_index_list(s.tbl_name) l ON l.name = s.name WHERE s.type = 'index' AND s.name NOT LIKE 'sqlite_%' ORDER BY s.name"
        ).all();
        const actual = Object.fromEntries(rows.map((row): [string, IndexDefinition] => [row.name, {
            table:   row.tbl,
            unique:  row.uniq === 1,
            columns: db.query<{ name: string, desc: number }, [string]>('SELECT name, desc FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno')
                .all(row.name)
                .map(column => (column.desc === 1 ? `${column.name} DESC` : column.name)),
            where: row.sql.split(' WHERE ').at(1) ?? null,
        }]));
        expect(actual).toEqual(EXPECTED_INDEXES);
    });

    test('tables are STRICT', () => {
        expect(() => db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [NOW])).not.toThrow();
        expect(() => db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, access_count) VALUES ('/a', 'c', 't', 'h', ?, ?, 'many')", [NOW, NOW]))
            .toThrow('cannot store TEXT value in INTEGER column memories.access_count');
    });

    test('memories.metadata must be a JSON object and defaults to {}', () => {
        insertMemory('/state/ok');
        expect(db.query<{ metadata: string }, []>("SELECT metadata FROM memories WHERE path = '/state/ok'").get()).toEqual({ metadata: '{}' });
        expect(() => insertMemory('/state/array', '[1]')).toThrow('CHECK constraint failed');
        expect(() => insertMemory('/state/bad', 'not json')).toThrow('CHECK constraint failed');
        expect(() => insertMemory('/state/object', '{"a":1}')).not.toThrow();
    });

    test('memories.access_count may not be negative', () => {
        expect(() => db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, access_count) VALUES ('/a', 'c', 't', 'h', ?, ?, -1)", [NOW, NOW]))
            .toThrow('CHECK constraint failed');
    });

    test('memories.path is unique', () => {
        insertMemory('/state/x');
        expect(() => insertMemory('/state/x')).toThrow('UNIQUE constraint failed: memories.path');
    });

    test('dir and namespace are generated from the path', () => {
        for(const path of ['/a', '/state/x/y', '/state/x.md', '/états/ü/ß.md']) {
            insertMemory(path);
        }
        const rows = db.query<{ path: string, dir: string, namespace: string }, []>('SELECT path, dir, namespace FROM memories ORDER BY id').all();
        expect(rows).toEqual([
            { path: '/a', dir: '/', namespace: 'a' },
            { path: '/state/x/y', dir: '/state/x', namespace: 'state' },
            { path: '/state/x.md', dir: '/state', namespace: 'state' },
            { path: '/états/ü/ß.md', dir: '/états/ü', namespace: 'états' },
        ]);
    });

    test('deleting a memory deletes its tags', () => {
        insertMemory('/state/x');
        db.run("INSERT INTO memory_tags (tag, memory_id) SELECT 'urgent', id FROM memories WHERE path = '/state/x'");
        db.run("DELETE FROM memories WHERE path = '/state/x'");
        expect(db.query('SELECT count(*) AS n FROM memory_tags').get()).toEqual({ n: 0 });
    });

    test('discord_channels.is_muted is 0 or 1', () => {
        expect(() => insertChannel('1', { isMuted: 1 })).not.toThrow();
        expect(() => insertChannel('2', { isMuted: 2 })).toThrow('CHECK constraint failed');
    });

    test('at most one channel holds each well-known role', () => {
        insertChannel('1', { wellKnown: 'general' });
        insertChannel('2');
        insertChannel('3');
        expect(() => insertChannel('4', { wellKnown: 'general' })).toThrow('UNIQUE constraint failed: discord_channels.well_known');
    });

    test('the allowlist references contacts, and deleting a contact cascades to its allowlist row and identifiers', () => {
        expect(() => db.run('INSERT INTO allowlist (person_id, added_at, added_by) VALUES (?, ?, ?)', ['ghost', NOW, 'admin'])).toThrow('FOREIGN KEY constraint failed');
        insertContact('p1');
        insertContact('p2');
        db.run('INSERT INTO allowlist (person_id, added_at, added_by) VALUES (?, ?, ?)', ['p1', NOW, 'admin']);
        db.run("INSERT INTO contact_identifiers (person_id, position, platform, value, normalized_value) VALUES ('p1', 0, 'email', 'A@x', 'a@x'), ('p2', 0, 'email', 'b@x', 'b@x')");
        db.run("DELETE FROM contacts WHERE person_id = 'p1'");
        expect(db.query('SELECT count(*) AS n FROM allowlist').get()).toEqual({ n: 0 });
        expect(db.query('SELECT person_id FROM contact_identifiers').all()).toEqual([{ person_id: 'p2' }]);
    });

    test('contacts.internal is NULL or valid JSON', () => {
        expect(() => db.run("INSERT INTO contacts (person_id, display_name, internal, created_at, updated_at) VALUES ('p', 'P', '{', ?, ?)", [NOW, NOW]))
            .toThrow('CHECK constraint failed');
    });

    test('calendar entries cascade from their server, and servers from their registration', () => {
        db.run("INSERT INTO calendar_registrations (scope, created_at, updated_at) VALUES ('u1', ?, ?)", [NOW, NOW]);
        db.run("INSERT INTO calendar_servers (scope, position, server_id, description, server_url, username, password) VALUES ('u1', 0, 'id', 'd', 'https://x', 'u', 'p')");
        db.run("INSERT INTO calendar_entries (scope, server_position, position, calendar_path, label) VALUES ('u1', 0, 0, '/cal', 'Cal')");
        expect(() => db.run("INSERT INTO calendar_entries (scope, server_position, position, calendar_path, label) VALUES ('u1', 1, 0, '/cal', 'Cal')"))
            .toThrow('FOREIGN KEY constraint failed');
        db.run("DELETE FROM calendar_registrations WHERE scope = 'u1'");
        expect(db.query('SELECT (SELECT count(*) FROM calendar_servers) + (SELECT count(*) FROM calendar_entries) AS n').get()).toEqual({ n: 0 });
    });

    test('JSON bodies are checked, and approved-action flags are NULL, 0 or 1', () => {
        expect(() => db.run("INSERT INTO session_journal (role, at, type, entry, expires_at) VALUES ('r', ?, 't', 'x', 1)", [NOW])).toThrow('CHECK constraint failed');
        expect(() => db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('s', 0, 'k', 'x', 1)")).toThrow('CHECK constraint failed');
        expect(() => db.run("INSERT INTO allowlist_sagas (id, state, saga, created_at, updated_at, expires_at) VALUES ('s', 'completed', 'x', ?, ?, 1)", [NOW, NOW])).toThrow('CHECK constraint failed');
        expect(() => db.run("INSERT INTO bsky_rejections (uuid, rejected_at, rejection, expires_at) VALUES ('u', ?, 'x', 1)", [NOW])).toThrow('CHECK constraint failed');
        expect(() => db.run("INSERT INTO bsky_approval_requests (id, request, expires_at) VALUES ('u', 'x', 1)")).toThrow('CHECK constraint failed');
        const insertAction = (id: string, escalated: number | null): void => {
            db.run("INSERT INTO approved_actions (id, state, type, params, approval_channel_id, approval_message_id, escalated, created_at, updated_at, expires_at) VALUES (?, 'approved', 'email', '{}', 'c', 'm', ?, ?, ?, 1)",
                [id, escalated, NOW, NOW]);
        };
        expect(() => insertAction('a', null)).not.toThrow();
        expect(() => insertAction('b', 1)).not.toThrow();
        expect(() => insertAction('c', 2)).toThrow('CHECK constraint failed');
    });

    test('outbox rows are unique per service, priority and dedupe key', () => {
        db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('s', 0, 'k', '{}', 1)");
        db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('s', 1, 'k', '{}', 1)");
        expect(() => db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('s', 0, 'k', '{}', 1)"))
            .toThrow('UNIQUE constraint failed');
    });
});

describe('revision capture', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    function insert(path: string, content = 'one', tags: string[] = []): number {
        const id = db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES (?, ?, 'text/plain', 'h', 'created', 'updated')", [path, content]).lastInsertRowid as number;
        for(const tag of tags) {
            db.run('INSERT INTO memory_tags (tag, memory_id) VALUES (?, ?)', [tag, id]);
        }
        return id;
    }

    function revisions(): Record<string, unknown>[] {
        return db.query<Record<string, unknown>, []>('SELECT path, content, content_type, metadata, tags, created_at, source_updated_at, cause FROM memory_revisions ORDER BY id').all();
    }

    test.each(['identity', 'state', 'users'])('a content change in /%s/ records the old row, its tags and its times', (namespace) => {
        const id = insert(`/${namespace}/a`, 'one', ['zeta', 'alpha']);
        db.run("UPDATE memories SET content = 'two', updated_at = 'later', metadata = '{\"k\":1}' WHERE id = ?", [id]);
        expect(revisions()).toEqual([{
            path:              `/${namespace}/a`, content:           'one', content_type:      'text/plain', metadata:          '{}', tags:              '["alpha","zeta"]',
            created_at:        'created', source_updated_at: 'updated', cause:             'update',
        }]);
        db.run("UPDATE memories SET content = 'three', updated_at = 'latest' WHERE id = ?", [id]);
        expect(revisions().map(row => [row.content, row.metadata, row.source_updated_at])).toEqual([
            ['one', '{}', 'updated'], ['two', '{"k":1}', 'later'],
        ]);
    });

    test('records the time of the change, in the ISO form with milliseconds', () => {
        const id = insert('/state/a');
        db.run("UPDATE memories SET content = 'two' WHERE id = ?", [id]);
        const { superseded_at: supersededAt } = db.query<{ superseded_at: string }, []>('SELECT superseded_at FROM memory_revisions').get() as { superseded_at: string };
        expect(supersededAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        expect(Math.abs(Date.parse(supersededAt) - Date.now())).toBeLessThan(60_000);
    });

    test('a memory without tags records an empty tag array', () => {
        const id = insert('/state/a');
        db.run("UPDATE memories SET content = 'two' WHERE id = ?", [id]);
        expect(revisions().map(row => row.tags)).toEqual(['[]']);
    });

    test('a change of content type alone records a revision', () => {
        const id = insert('/state/a');
        db.run("UPDATE memories SET content_type = 'text/markdown' WHERE id = ?", [id]);
        expect(revisions().map(row => [row.content, row.content_type])).toEqual([['one', 'text/plain']]);
    });

    test('records nothing for an update that leaves content and content type as they were, or touches other columns', () => {
        const id = insert('/state/a', 'one', ['t']);
        db.run("UPDATE memories SET content = 'one', content_type = 'text/plain', updated_at = 'x', metadata = '{\"a\":1}' WHERE id = ?", [id]);
        db.run("UPDATE memories SET access_count = access_count + 1, last_accessed_at = 'now' WHERE id = ?", [id]);
        db.run('UPDATE memories SET expires_at = 5 WHERE id = ?', [id]);
        db.run('DELETE FROM memory_tags WHERE memory_id = ?', [id]);
        db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('u', ?)", [id]);
        expect(revisions()).toEqual([]);
    });

    test.each(['events', 'statement', 'notes'])('records nothing for /%s/, however it changes', (namespace) => {
        const id = insert(`/${namespace}/a`);
        db.run("UPDATE memories SET content = 'two' WHERE id = ?", [id]);
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(revisions()).toEqual([]);
    });

    test('a delete records the old row with its tags, which the cascade has not yet removed', () => {
        const id = insert('/users/u1', 'profile', ['b', 'a']);
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(revisions()).toEqual([{
            path:              '/users/u1', content:           'profile', content_type:      'text/plain', metadata:          '{}', tags:              '["a","b"]',
            created_at:        'created', source_updated_at: 'updated', cause:             'delete',
        }]);
        expect(db.query('SELECT count(*) AS n FROM memory_tags').get()).toEqual({ n: 0 });
    });

    test('an upsert that changes the content records the old row; one that does not, records nothing', () => {
        insert('/state/a', 'one', ['t']);
        const upsert = (content: string): void => {
            db.run(`INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/a', ?, 'text/plain', 'h', 'c2', 'u2')
                    ON CONFLICT(path) DO UPDATE SET content = excluded.content, content_type = excluded.content_type, updated_at = excluded.updated_at`, [content]);
        };
        upsert('one');
        expect(revisions()).toEqual([]);
        upsert('two');
        expect(revisions().map(row => [row.content, row.tags, row.cause])).toEqual([['one', '["t"]', 'update']]);
    });

    test('a cause other than update or delete is refused', () => {
        expect(() => db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES ('/state/a', 'c', 't', '{}', '[]', 'a', 'b', 'c', 'other')"))
            .toThrow('CHECK constraint failed');
    });

    test('metadata must be a JSON object and tags a JSON array', () => {
        const insertRevision = (metadata: string, tags: string): void => {
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES ('/state/a', 'c', 't', ?, ?, 'a', 'b', 'c', 'update')", [metadata, tags]);
        };
        expect(() => insertRevision('[]', '[]')).toThrow('CHECK constraint failed');
        expect(() => insertRevision('{', '[]')).toThrow('CHECK constraint failed');
        expect(() => insertRevision('{}', '{}')).toThrow('CHECK constraint failed');
        expect(() => insertRevision('{}', 'x')).toThrow('CHECK constraint failed');
        expect(() => insertRevision('{"a":1}', '["t"]')).not.toThrow();
    });

    test('revisions survive the deletion of the memory they came from', () => {
        const id = insert('/state/a');
        db.run("UPDATE memories SET content = 'two' WHERE id = ?", [id]);
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(revisions().map(row => row.cause)).toEqual(['update', 'delete']);
    });
});

/**
 * A database path in a directory that does not exist: any attempt to write a file beside the
 * database would fail loudly instead of passing.
 */
const MISSING_DIR_PATH = '/nonexistent-isambard-test-dir/isambard.sqlite';

describe('migrate', () => {
    let db: Database;

    beforeEach(() => {
        db = new Database(':memory:');
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    test('applies the shipped schema to a new database by default', () => {
        migrate(db, ':memory:');
        expect(readUserVersion(db)).toBe(4);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('memories', 'memory_revisions')").get()).toEqual({ n: 2 });
    });

    test('the shipped steps run SCHEMA_V1_SQL through SCHEMA_V4_SQL, recording each version', () => {
        const run = spyOn(db, 'run');
        migrate(db, ':memory:');
        expect(run.mock.calls).toEqual([
            ['BEGIN IMMEDIATE'],
            [SCHEMA_V1_SQL], ['PRAGMA user_version = 1'],
            [SCHEMA_V2_SQL], ['PRAGMA user_version = 2'],
            [SCHEMA_V3_SQL], ['PRAGMA user_version = 3'],
            [SCHEMA_V4_SQL], ['PRAGMA user_version = 4'],
            ['COMMIT'],
        ]);
    });

    test('a populated version 1 database migrates to 4: rows kept, capture working', () => {
        db.run(SCHEMA_V1_SQL);
        db.run('PRAGMA user_version = 1');
        db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/old', 'before', 'text/plain', 'h', 'c', 'u')");
        db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('keep', 1)");
        migrate(db, ':memory:');
        expect(readUserVersion(db)).toBe(4);
        expect(db.query('SELECT path, content FROM memories').all()).toEqual([{ path: '/state/old', content: 'before' }]);
        expect(db.query('SELECT tag FROM memory_tags').all()).toEqual([{ tag: 'keep' }]);
        expect(db.query('SELECT count(*) AS n FROM memory_revisions').get()).toEqual({ n: 0 });
        db.run("UPDATE memories SET content = 'after' WHERE id = 1");
        expect(db.query('SELECT path, content, tags, cause FROM memory_revisions').all()).toEqual([
            { path: '/state/old', content: 'before', tags: '["keep"]', cause: 'update' },
        ]);
    });

    test('upgrades a version 2 database without losing a queued item or a pending outcome', () => {
        db.run(SCHEMA_V1_SQL);
        db.run(SCHEMA_V2_SQL);
        db.run('PRAGMA user_version = 2');
        db.run("INSERT INTO outbox(service, priority, dedupe_key, item, expires_at) VALUES ('discord', 0, 'key', '{}', 42)");
        db.run("INSERT INTO approved_actions(id, type, state, params, approval_channel_id, approval_message_id, created_at, updated_at, expires_at, outcome_report_pending) VALUES ('a','email_send','executed','{}','1','2','c','u',42,1)");
        migrate(db, ':memory:');
        expect(readUserVersion(db)).toBe(4);
        expect(db.query('SELECT * FROM pending_notices').all()).toEqual([]);
        expect(db.query('SELECT dedupe_key FROM outbox').values()).toEqual([['key']]);
        expect(db.query('SELECT id, outcome_report_pending FROM approved_actions').values()).toEqual([['a', 1]]);
    });

    test('upgrades a version 3 database by adding the empty request table alone: every table, index, trigger and row is as before', () => {
        for(const sql of [SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL]) {
            db.run(sql);
        }
        db.run('PRAGMA user_version = 3');
        db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/a', 'one', 'text/plain', 'h', 'c', 'u')");
        db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('keep', 1)");
        db.run("UPDATE memories SET content = 'two' WHERE id = 1");
        db.run("INSERT INTO contacts (person_id, display_name, created_at, updated_at) VALUES ('p', 'P', 'c', 'u')");
        db.run("INSERT INTO allowlist (person_id, added_at, added_by) VALUES ('p', 'c', 'admin')");
        db.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('discord', 0, 'key', '{}', 42)");
        db.run("INSERT INTO approved_actions (id, type, state, params, approval_channel_id, approval_message_id, created_at, updated_at, expires_at) VALUES ('a', 'bsky_reply', 'approved', '{\"text\":\"hi\"}', '1', '2', 'c', 'u', 42)");
        db.run("INSERT INTO approved_action_admin_pings (action_id, expires_at) VALUES ('a', 42)");
        db.run("INSERT INTO bsky_rejections (uuid, rejected_at, rejection, expires_at) VALUES ('r', 'c', '{}', 42)");
        db.run("INSERT INTO pending_notices (notice) VALUES ('n')");
        const objects = (): { type: string, name: string, sql: string | null }[] => db.query<{ type: string, name: string, sql: string | null }, []>('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all();
        const before = objects();
        const rowsOf = (): unknown[] => before.filter(({ type }) => type === 'table').map(({ name }) => [name, db.query(`SELECT * FROM ${name}`).values()]);
        const rowsBefore = rowsOf();

        migrate(db, ':memory:');

        expect(readUserVersion(db)).toBe(4);
        expect(rowsOf()).toEqual(rowsBefore);
        expect(objects().filter(({ name }) => name !== 'bsky_approval_requests')).toEqual(before);
        expect(db.query('SELECT * FROM bsky_approval_requests').all()).toEqual([]);
    });

    test('applies each pending step in order and records each version', () => {
        const seen: [number, number][] = [];
        const steps: SchemaStep[] = [1, 2, 3].map(version => ({
            version,
            apply: (target: Database) => {
                seen.push([version, readUserVersion(target)]);
            },
        }));
        migrate(db, MISSING_DIR_PATH, steps);
        expect(seen).toEqual([[1, 0], [2, 1], [3, 2]]);
        expect(readUserVersion(db)).toBe(3);
    });

    test('does nothing when the database is already at the newest version', () => {
        db.run('PRAGMA user_version = 2');
        const apply = mock(() => undefined);
        const run = spyOn(db, 'run');
        migrate(db, MISSING_DIR_PATH, [{ version: 1, apply }, { version: 2, apply }]);
        expect(apply).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(db.inTransaction).toBe(false);
    });

    test('refuses a database whose schema is newer than the newest step', () => {
        db.run('PRAGMA user_version = 3');
        const apply = mock(() => undefined);
        let caught: unknown;
        try {
            migrate(db, '/db/isambard.sqlite', [{ version: 1, apply }, { version: 2, apply }]);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(DatabaseOpenRefusedError);
        expect((caught as DatabaseOpenRefusedError).context).toEqual({
            path:   '/db/isambard.sqlite',
            reason: 'schema-too-new',
            detail: 'schema version 3 is newer than version 2, the newest this code knows',
        });
        expect(apply).not.toHaveBeenCalled();
    });

    test('a failing step rolls back every step and the version', () => {
        const failure = new RangeError('step 2 failed');
        const steps: SchemaStep[] = [
            {
                version: 1,
                apply:   (target) => {
                    target.run('CREATE TABLE a (x INTEGER) STRICT');
                },
            },
            {
                version: 2,
                apply:   () => {
                    throw failure;
                },
            },
        ];
        expect(() => migrate(db, ':memory:', steps)).toThrow(failure);
        expect(readUserVersion(db)).toBe(0);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'a'").get()).toEqual({ n: 0 });
    });

    test('a step that returns a thenable is refused before its version is recorded, and rolls back', () => {
        const createAndReturnThenable = (target: Database): PromiseLike<void> => {
            target.run('CREATE TABLE a (x INTEGER) STRICT');
            // eslint-disable-next-line unicorn/no-thenable -- deliberately a bare thenable: the refusal must not depend on instanceof Promise
            return { then: () => undefined } as unknown as PromiseLike<void>; // double cast: a bare thenable stands in for a promise
        };
        // @ts-expect-error -- a step must be synchronous; a promise-returning apply is a type error.
        const steps: SchemaStep[] = [{ version: 1, apply: createAndReturnThenable }];
        expect(() => migrate(db, ':memory:', steps)).toThrow('Invariant violated in migrate: schema step 1 returned a promise; it must be synchronous');
        expect(readUserVersion(db)).toBe(0);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'a'").get()).toEqual({ n: 0 });
        expect(db.inTransaction).toBe(false);
    });

    test('an async step is a type error', () => {
        // @ts-expect-error -- a step must be synchronous; an async apply is a type error.
        const step: SchemaStep = { version: 1, apply: async () => undefined };
        expect(() => migrate(db, ':memory:', [step])).toThrow('Invariant violated in migrate: schema step 1 returned a promise; it must be synchronous');
    });

    /** Makes the version change to `version` just before BEGIN IMMEDIATE, as another process migrating meanwhile would. */
    function migratedMeanwhile(version: number): void {
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation((sql: string) => {
            if(sql === 'BEGIN IMMEDIATE') {
                run(`PRAGMA user_version = ${version}`);
            }
            return run(sql);
        });
    }

    test('a version that reached the newest step meanwhile is not migrated again', () => {
        db.run('PRAGMA user_version = 1');
        migratedMeanwhile(2);
        const apply = mock(() => undefined);
        migrate(db, MISSING_DIR_PATH, [{ version: 1, apply }, { version: 2, apply }]);
        expect(apply).not.toHaveBeenCalled();
        expect(readUserVersion(db)).toBe(2);
        expect(db.inTransaction).toBe(false);
    });

    test('a version newer than the newest step, reached meanwhile, is refused under the lock', () => {
        db.run('PRAGMA user_version = 1');
        migratedMeanwhile(3);
        const apply = mock(() => undefined);
        let caught: unknown;
        try {
            migrate(db, MISSING_DIR_PATH, [{ version: 1, apply }, { version: 2, apply }]);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(DatabaseOpenRefusedError);
        expect((caught as DatabaseOpenRefusedError).context).toEqual({
            path:   MISSING_DIR_PATH,
            reason: 'schema-too-new',
            detail: 'schema version 3 is newer than version 2, the newest this code knows',
        });
        expect(apply).not.toHaveBeenCalled();
        expect(readUserVersion(db)).toBe(3);
        expect(db.inTransaction).toBe(false);
    });

    test('upgrading a populated database copies nothing: its only statements are the transaction, the steps and the version', () => {
        db.run('CREATE TABLE kept (x INTEGER) STRICT');
        db.run('PRAGMA user_version = 1');
        const run = spyOn(db, 'run');
        const query = spyOn(db, 'query');
        migrate(db, MISSING_DIR_PATH, [{ version: 1, apply: () => undefined }, { version: 2, apply: () => undefined }]);
        expect(run.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['PRAGMA user_version = 2'], ['COMMIT']]);
        expect(query.mock.calls.map(([sql]) => sql)).toEqual(['PRAGMA user_version', 'PRAGMA user_version']);
        expect(readUserVersion(db)).toBe(2);
    });
});

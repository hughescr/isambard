import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError } from '@/errors';
import { SCHEMA_STEPS, SCHEMA_V1_SQL, SCHEMA_VERSION, migrate, preChangeCopyPath, readUserVersion, type SchemaStep } from '@/storage/sqlite/schema';

const EXPECTED_COLUMNS: Record<string, string[]> = {
    memories:               ['id', 'path', 'dir', 'namespace', 'content', 'content_type', 'content_hash', 'metadata', 'access_count', 'last_accessed_at', 'created_at', 'updated_at', 'expires_at'],
    memory_tags:            ['tag', 'memory_id'],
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
    outbox:                 ['seq', 'service', 'priority', 'dedupe_key', 'next_attempt_at', 'item', 'expires_at'],
    allowlist_sagas:        ['id', 'state', 'saga', 'created_at', 'updated_at', 'expires_at'],
    approved_actions:       [
        'id', 'state', 'type', 'params', 'approval_channel_id', 'approval_message_id', 'claim_id', 'failure_kind', 'last_error',
        'first_claimed_at', 'ambiguous_sends', 'resolved_by', 'outcome_report_pending', 'outcome_notified', 'escalated',
        'created_at', 'updated_at', 'expires_at',
    ],
    approved_action_admin_pings: ['action_id', 'channel_id', 'message_id', 'expires_at'],
    bsky_rejections:             ['uuid', 'rejected_at', 'rejection', 'expires_at'],
};

const EXPECTED_INDEXES = [
    'approved_actions_state',
    'contact_identifiers_lookup',
    'discord_channels_scope',
    'discord_channels_well_known',
    'memories_dir',
    'memories_expires',
    'memories_namespace_updated',
    'memory_tags_by_memory',
    'outbox_due',
    'session_journal_role_at',
];

const NOW = '2026-12-02T00:00:00.000Z';

describe('schema version 1', () => {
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

    test('is at user_version 1, the newest version the code knows', () => {
        expect(SCHEMA_VERSION).toBe(1);
        expect(SCHEMA_STEPS.map(step => step.version)).toEqual([1]);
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

    test('creates every index of design §5.1-§5.10, and no other', () => {
        const indexes = db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
        expect(indexes).toEqual(EXPECTED_INDEXES);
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

/**
 * A database path in a directory that does not exist: a pre-change copy attempted where none is
 * due (a new file, or one already at the newest version) would fail loudly instead of passing.
 */
const NO_COPY_PATH = '/nonexistent-isambard-test-dir/isambard.sqlite';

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
        expect(readUserVersion(db)).toBe(1);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'memories'").get()).toEqual({ n: 1 });
    });

    test('the shipped version 1 step runs SCHEMA_V1_SQL, then records version 1', () => {
        const run = spyOn(db, 'run');
        migrate(db, ':memory:');
        expect(run.mock.calls).toEqual([['BEGIN IMMEDIATE'], [SCHEMA_V1_SQL], ['PRAGMA user_version = 1'], ['COMMIT']]);
    });

    test('applies each pending step in order and records each version', () => {
        const seen: [number, number][] = [];
        const steps: SchemaStep[] = [1, 2, 3].map(version => ({
            version,
            apply: (target: Database) => {
                seen.push([version, readUserVersion(target)]);
            },
        }));
        migrate(db, NO_COPY_PATH, steps);
        expect(seen).toEqual([[1, 0], [2, 1], [3, 2]]);
        expect(readUserVersion(db)).toBe(3);
    });

    test('does nothing when the database is already at the newest version', () => {
        db.run('PRAGMA user_version = 2');
        const apply = mock(() => undefined);
        migrate(db, NO_COPY_PATH, [{ version: 1, apply }, { version: 2, apply }]);
        expect(apply).not.toHaveBeenCalled();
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
            { version: 1, apply: target => target.run('CREATE TABLE a (x INTEGER) STRICT') },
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
});

describe('preChangeCopyPath', () => {
    test('is <name>.pre-v<N>.sqlite beside the database', () => {
        expect(preChangeCopyPath('/data/Isambard/isambard.sqlite', 2)).toBe('/data/Isambard/isambard.pre-v2.sqlite');
        expect(preChangeCopyPath('/data/store', 3)).toBe('/data/store.pre-v3.sqlite');
    });
});

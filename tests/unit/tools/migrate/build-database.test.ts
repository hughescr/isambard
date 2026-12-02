import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { BuildError, BuildRefusedError, TABLES } from '../../../../tools/migrate/builder/insert';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import {
    action, adminPing, allowlisted, calendar, channel, contact, dump, ID_A, ID_B, ID_C, journal, LATER, live, memory, NOW,
    operationalState, rejection, resume, rows, saga, server, SNOWFLAKE, SNOWFLAKE_B
} from './build-fixtures';

/** One or more rows of every migrated store, with ties that only a fixed insert order resolves. */
function everyStore(): AttributeMap[] {
    return [
        memory('/state/b', { tags: new Set(['Trip', 'trip', 'car']) }),
        memory('/state/a', { tags: new Set(['car']), TTL: 1 }),
        memory('/events/2026/z', { createdAt: '2026-01-01T00:00:00.000Z' }),
        memory('/identity', { metadata: { accessCount: 'x' } }),
        contact('ada', { identifiers: [{ platform: 'name', value: 'Ada' }, { platform: 'email', value: 'ada@example.com' }] }),
        contact('bob'),
        allowlisted('ada'),
        allowlisted('bob', { notes: 'friend' }),
        calendar('user-1', [server(ID_A, [{ calendarPath: '/a/', label: 'A' }, { calendarPath: '/b/', label: 'B' }]), server(ID_A, [{ calendarPath: '/c/', label: 'C' }])]),
        calendar('SHARED', []),
        channel(SNOWFLAKE, { wellKnown: 'general' }),
        channel(SNOWFLAKE_B, { isMuted: true }),
        // Distinct bodies, several at one instant, with sequences that sort differently as text and as numbers.
        journal('conversation', NOW, '000001', completed('conversation 000001')),
        journal('perch', NOW, '000001', completed('perch 000001')),
        journal('conversation', NOW, '000002', completed('conversation 000002')),
        journal('conversation', NOW, '999999', completed('conversation 999999')),
        journal('conversation', NOW, '1000000', completed('conversation 1000000')),
        journal('conversation', LATER, '000003', completed('conversation 000003')),
        resume('conversation'),
        resume('perch', ID_B),
        operationalState('discord', 'channels/1/checkpoint', '{}'),
        operationalState('bsky', 'cursor', 'raw'),
        saga(ID_A),
        action(ID_A, { outcomeReportPending: true, firstClaimedAt: '2026-11-05T12:30:00.000Z' }),
        action(ID_B),
        adminPing(ID_A),
        rejection(ID_C),
    ];
}

/** A journal entry whose body is unique to `text`. */
function completed(text: string): Record<string, unknown> {
    return { type: 'turn_completed', envelopeId: `env-${text}`, kind: 'perch', responseText: text, truncated: false };
}

/** One database holding a row in every table (the outbox included, by a direct insert), as a serialized image to clone. */
let populatedImage: Uint8Array | undefined;
function populated(): Database {
    if(populatedImage === undefined) {
        const source = createTestDatabase();
        buildDatabase(source, live(everyStore()));
        source.run("INSERT INTO outbox (service, priority, dedupe_key, item, expires_at) VALUES ('discord', 0, 'queued', '{}', 1)");
        populatedImage = source.serialize();
        source.close();
    }
    const clone = Database.deserialize(populatedImage, { strict: true });
    clone.run('PRAGMA foreign_keys = ON');
    return clone;
}

/** A fixed permutation that moves every child before its parent: odd positions reversed, then even ones. */
function shuffled(items: readonly AttributeMap[]): AttributeMap[] {
    const odd = items.filter((_, index) => index % 2 === 1).toReversed();
    const even = items.filter((_, index) => index % 2 === 0);
    return [...odd, ...even];
}

describe('buildDatabase', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('builds every store into one consistent database and counts every inserted row', () => {
        const result = buildDatabase(db, live(everyStore()));
        expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(db.query('PRAGMA quick_check').all()).toEqual([{ quick_check: 'ok' }]);
        expect(result.rows).toEqual({
            memories:                    4,
            memory_tags:                 3,
            contacts:                    2,
            contact_identifiers:         3,
            allowlist:                   2,
            calendar_registrations:      2,
            calendar_servers:            2,
            calendar_entries:            3,
            discord_channels:            2,
            session_journal:             6,
            session_resume:              2,
            operational_state:           2,
            outbox:                      0,
            allowlist_sagas:             1,
            approved_actions:            2,
            approved_action_admin_pings: 1,
            bsky_rejections:             1,
        });
        for(const table of TABLES) {
            expect(rows(db, table)).toHaveLength(result.rows[table]);
        }
        expect(result.distinctTags).toBe(2);
        expect(result.normalizations).toEqual({
            tagCaseChanges: [{ PK: 'DIR#/state', SK: 'FILE#b' }],
            accessStats:    [{ keys: { PK: 'DIR#/', SK: 'FILE#identity' }, reason: 'invalid-stored-value' }],
            previewChanges: [
                { PK: 'DIR#/events/2026', SK: 'FILE#z' }, { PK: 'DIR#/', SK: 'FILE#identity' },
                { PK: 'DIR#/state', SK: 'FILE#a' }, { PK: 'DIR#/state', SK: 'FILE#b' },
            ],
            staleIndexKeys: [],
        });
    });

    it('builds the same logical database, ids included, from the same rows in any order, and that database maps each row as the design says', () => {
        buildDatabase(db, live(everyStore()));
        const expected = dump(db);
        for(const order of [everyStore().toReversed(), shuffled(everyStore())]) {
            const other = createTestDatabase();
            buildDatabase(other, live(order));
            expect(dump(other)).toEqual(expected);
            other.close();
        }
        expect(expected.sqlite_sequence).toEqual([{ name: 'memories', seq: 4 }, { name: 'session_journal', seq: 6 }]);
        // Self-consistency across orders would hold for a wrong mapping too, so the ids are pinned to the rows they belong to.
        expect(db.query('SELECT id, path FROM memories ORDER BY id').all()).toEqual([
            { id: 1, path: '/events/2026/z' }, { id: 2, path: '/identity' }, { id: 3, path: '/state/a' }, { id: 4, path: '/state/b' },
        ]);
        expect(db.query('SELECT memory_id, tag FROM memory_tags ORDER BY memory_id, tag').all()).toEqual([
            { memory_id: 3, tag: 'car' }, { memory_id: 4, tag: 'car' }, { memory_id: 4, tag: 'trip' },
        ]);
        // Legacy sort keys are text: at one instant 000001 < 000002 < 1000000 < 999999.
        expect(db.query('SELECT id, role, json_extract(entry, \'$.responseText\') AS body FROM session_journal ORDER BY at, id').all()).toEqual([
            { id: 1, role: 'conversation', body: 'conversation 000001' },
            { id: 2, role: 'perch', body: 'perch 000001' },
            { id: 3, role: 'conversation', body: 'conversation 000002' },
            { id: 4, role: 'conversation', body: 'conversation 1000000' },
            { id: 5, role: 'conversation', body: 'conversation 999999' },
            { id: 6, role: 'conversation', body: 'conversation 000003' },
        ]);
        expect(db.query('SELECT id, first_claimed_at, created_at, outcome_report_pending FROM approved_actions ORDER BY id').all()).toEqual([
            { id: ID_A, first_claimed_at: '2026-11-05T12:30:00.000Z', created_at: NOW, outcome_report_pending: 1 },
            { id: ID_B, first_claimed_at: NOW, created_at: NOW, outcome_report_pending: null },
        ]);
    });

    it('writes rows exactly as given: expiry was applied before the build, and is not applied again', () => {
        buildDatabase(db, live([memory('/state/a', { TTL: 1 })]));
        expect(db.query('SELECT path, expires_at FROM memories').all()).toEqual([{ path: '/state/a', expires_at: 1 }]);
    });

    it('does not create the vector tables, which the embedding worker owns', () => {
        buildDatabase(db, live(everyStore()));
        expect(db.query("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_vec%' OR name = 'memory_embeddings'").all()).toEqual([]);
    });

    it('rolls every store back when a late store fails, and a fresh build afterwards starts from id 1', () => {
        const items = everyStore();
        const failing = live(items);
        const [duplicate] = failing.bskyRejection;
        expect(() => buildDatabase(db, { ...failing, bskyRejection: [duplicate, duplicate] })).toThrow(BuildError);
        expect(db.inTransaction).toBe(false);
        expect(dump(db)).toEqual({ ...Object.fromEntries(TABLES.map(table => [table, []])), sqlite_sequence: [] });
        buildDatabase(db, live(items));
        expect(db.query('SELECT min(id) AS first FROM memories').get()).toEqual({ first: 1 });
    });

    it('carries the SQLite failure as the cause of a build error', () => {
        const once = live([rejection(ID_A)]);
        let thrown: unknown;
        try {
            buildDatabase(db, { ...once, bskyRejection: [...once.bskyRejection, ...once.bskyRejection] });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(BuildError);
        expect((thrown as BuildError).name).toBe('BuildError');
        expect(String((thrown as BuildError).cause)).toBe('SQLiteError: UNIQUE constraint failed: bsky_rejections.uuid');
    });

    it('refuses a database that is not at the current schema version, before writing anything', () => {
        const blank = new Database(':memory:', { strict: true });
        blank.run('PRAGMA foreign_keys = ON');
        expect(() => buildDatabase(blank, live([]))).toThrow(new BuildRefusedError('the database is at schema version 0, not 1'));
        blank.close();
        db.run('PRAGMA user_version = 2');
        expect(() => buildDatabase(db, live([memory('/state/a')]))).toThrow('the database is at schema version 2, not 1');
        expect(rows(db, 'memories')).toEqual([]);
    });

    it.each(TABLES)('refuses a database at the right version that lacks the %s table, naming it, and writes nothing', (table) => {
        db.run(`DROP TABLE ${table}`);
        expect(() => buildDatabase(db, live([memory('/state/a')]))).toThrow(new BuildRefusedError(`the database has no table ${table}`));
        expect(db.inTransaction).toBe(false);
    });

    it('names the first missing table when several are missing', () => {
        db.run('DROP TABLE bsky_rejections');
        db.run('DROP TABLE contacts');
        expect(() => buildDatabase(db, live([]))).toThrow('the database has no table contacts');
    });

    it.each(TABLES)('refuses a destination whose %s table already holds a row, naming it, and leaves that row alone', (table) => {
        const destination = populated();
        destination.run('PRAGMA foreign_keys = OFF');
        for(const other of TABLES.filter(name => name !== table)) {
            destination.run(`DELETE FROM ${other}`);
        }
        destination.run('PRAGMA foreign_keys = ON');
        const before = rows(destination, table);
        expect(before.length).toBeGreaterThan(0);
        expect(() => buildDatabase(destination, live([memory('/state/new')]))).toThrow(new BuildRefusedError(`the table ${table} is not empty`));
        expect(rows(destination, table)).toEqual(before);
        expect(destination.inTransaction).toBe(false);
        destination.close();
    });

    it('names the first occupied table in the report order when several hold rows', () => {
        const destination = populated();
        expect(() => buildDatabase(destination, live([]))).toThrow(new BuildRefusedError('the table memories is not empty'));
        destination.close();
    });

    it('refuses a connection that does not enforce foreign keys, so an orphan can never slip in', () => {
        db.run('PRAGMA foreign_keys = OFF');
        let thrown: unknown;
        try {
            buildDatabase(db, live([allowlisted('sam')]));
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(BuildRefusedError);
        expect((thrown as BuildRefusedError).name).toBe('BuildRefusedError');
        expect((thrown as BuildRefusedError).message).toBe('the connection does not enforce foreign keys');
        expect(rows(db, 'allowlist')).toEqual([]);
    });
});

import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import nodePath from 'node:path';
import { run, type RestoreMemoryDeps } from '../../../scripts/restore-memory-core';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError, InvariantViolationError, readerText, withReaderText } from '@/errors';

const BACKUP_FILE = '/restore/isambard.sqlite';
const LIVE_FILE = '/data/isambard.sqlite';
const PATH = '/events/2026/12/lost-note';
const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const USAGE = 'Usage: bun scripts/restore-memory.ts <backup-db-file> <memory-path>';

interface MemoryRow {
    id:               number
    path:             string
    content:          string
    content_type:     string
    content_hash:     string
    metadata:         string
    access_count:     number
    last_accessed_at: string | null
    created_at:       string
    updated_at:       string
    expires_at:       number | null
}

const COLUMNS = 'id, path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at';

function insertMemory(db: Database, path: string, overrides: Partial<Omit<MemoryRow, 'id' | 'path'>> = {}): number {
    const row = {
        content:          `content of ${path}`,
        content_type:     'text/plain',
        content_hash:     `hash of ${path}`,
        metadata:         '{}',
        access_count:     0,
        last_accessed_at: null,
        created_at:       '2026-01-01T00:00:00.000Z',
        updated_at:       '2026-01-02T00:00:00.000Z',
        expires_at:       null,
        ...overrides,
    };
    return Number(db.query(`INSERT INTO memories (path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at)
        VALUES ($path, $content, $content_type, $content_hash, $metadata, $access_count, $last_accessed_at, $created_at, $updated_at, $expires_at)`)
        .run({ path, ...row }).lastInsertRowid);
}

function insertTags(db: Database, id: number, tags: readonly string[]): void {
    for(const tag of tags) {
        db.query('INSERT INTO memory_tags (tag, memory_id) VALUES ($tag, $id)').run({ tag, id });
    }
}

describe('restore-memory run', () => {
    let backup: Database;
    let live: Database;
    let closeBackup: ReturnType<typeof spyOn<Database, 'close'>>;
    let closeLive: ReturnType<typeof spyOn<Database, 'close'>>;
    let calls: string[];
    let lines: string[];
    let deps: RestoreMemoryDeps;

    const liveMemories = () => live.query<MemoryRow, []>(`SELECT ${COLUMNS} FROM memories ORDER BY id`).all();
    const liveTags = () => live.query<{ tag: string, memory_id: number }, []>('SELECT tag, memory_id FROM memory_tags ORDER BY memory_id, tag').all();

    beforeEach(() => {
        backup = createTestDatabase();
        live = createTestDatabase();
        // The tests inspect the rows after run() returns, so the databases stay open until afterEach.
        closeBackup = spyOn(backup, 'close').mockImplementation(() => {
            calls.push('close backup');
        });
        closeLive = spyOn(live, 'close').mockImplementation(() => {
            calls.push('close live');
        });
        calls = [];
        lines = [];
        deps = {
            loadStorageDbPath:   () => LIVE_FILE,
            selectSqliteLibrary: () => { calls.push('select'); },
            openReadOnly:        (file) => {
                calls.push(`open read-only ${file}`);
                return backup;
            },
            openExistingDatabase: (file) => {
                calls.push(`open ${file}`);
                return live;
            },
            now: () => NOW,
            log: (line) => { lines.push(line); },
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        backup.close();
        live.close();
    });

    describe('arguments', () => {
        it.each([0, 10])('refuses to copy a memory with code point %i in its path before opening either database', (codePoint) => {
            const path = `/events/first${String.fromCodePoint(codePoint)}second`;

            expect(run([BACKUP_FILE, path], deps)).toBe(2);
            expect(lines).toStrictEqual([`Invalid memory path ${JSON.stringify(path)}: Path cannot contain control characters or Unicode line or paragraph separators`]);
            expect(calls).toStrictEqual([]);
        });

        it.each([
            [[]],
            [[BACKUP_FILE]],
            [[BACKUP_FILE, PATH, 'extra']],
            [['', PATH]],
            [['--backup', PATH]],
        ])('prints the usage and exits 2 for %j, without opening anything', (argv) => {
            expect(run(argv, deps)).toBe(2);

            expect(lines).toStrictEqual([USAGE]);
            expect(calls).toStrictEqual([]);
        });

        // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither names the backup copy the operator means.
        it.each([':memory:', 'file:isambard.sqlite', 'FILE:/restore/isambard.sqlite', 'File:/restore/isambard.sqlite?mode=ro'])('refuses the backup %j as not a plain path, exit 2, without opening anything', (backupFile) => {
            expect(run([backupFile, PATH], deps)).toBe(2);

            expect(lines).toStrictEqual([`The backup must be a plain filesystem path, not ':memory:' or a file: URI: ${backupFile}`]);
            expect(calls).toStrictEqual([]);
        });

        it('makes a relative backup path absolute once, so the open and the report name the same file', () => {
            insertMemory(backup, PATH);
            const absolute = nodePath.resolve('restore-copy/isambard.sqlite');

            expect(run(['restore-copy/isambard.sqlite', PATH], deps)).toBe(0);

            expect(calls).toStrictEqual(['select', `open read-only ${absolute}`, `open ${LIVE_FILE}`, 'close live', 'close backup']);
            expect(lines[0]).toStartWith(`Restored ${PATH} from ${absolute} into ${LIVE_FILE}: `);
        });

        it.each([
            ['no leading slash', 'events/note'],
            ['the root', '/'],
            ['a trailing slash', '/events/note/'],
            ['a double slash', '/events//note'],
            ['an empty path', ''],
        ])('refuses a memory path with %s, exit 2, without opening anything', (_why, memoryPath) => {
            expect(run([BACKUP_FILE, memoryPath], deps)).toBe(2);

            expect(lines).toStrictEqual([`Invalid memory path ${JSON.stringify(memoryPath)}: it must start with /, must not be / alone, must not end with / and must not contain //`]);
            expect(calls).toStrictEqual([]);
        });
    });

    describe('restoring', () => {
        it('copies the row with every column as in the backup, under a new id, and its tags, then closes both databases', () => {
            insertMemory(live, '/state/already-there');
            const sourceId = insertMemory(backup, PATH, {
                content:          'the lost note',
                content_type:     'text/markdown',
                content_hash:     'abc123',
                metadata:         '{"source":"discord"}',
                access_count:     7,
                last_accessed_at: '2026-06-01T00:00:00.000Z',
                created_at:       '2026-02-03T04:05:06.000Z',
                updated_at:       '2026-05-06T07:08:09.000Z',
                expires_at:       Math.floor(NOW / 1000) + 3600,
            });
            insertTags(backup, sourceId, ['urgent', 'work']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories()).toStrictEqual([
                expect.objectContaining({ id: 1, path: '/state/already-there' }),
                {
                    id:               2,
                    path:             PATH,
                    content:          'the lost note',
                    content_type:     'text/markdown',
                    content_hash:     'abc123',
                    metadata:         '{"source":"discord"}',
                    access_count:     7,
                    last_accessed_at: '2026-06-01T00:00:00.000Z',
                    created_at:       '2026-02-03T04:05:06.000Z',
                    updated_at:       '2026-05-06T07:08:09.000Z',
                    expires_at:       Math.floor(NOW / 1000) + 3600,
                },
            ]);
            expect(liveTags()).toStrictEqual([{ tag: 'urgent', memory_id: 2 }, { tag: 'work', memory_id: 2 }]);
            expect(calls).toStrictEqual(['select', `open read-only ${BACKUP_FILE}`, `open ${LIVE_FILE}`, 'close live', 'close backup']);
            expect(closeBackup).toHaveBeenCalledTimes(1);
            expect(closeLive).toHaveBeenCalledTimes(1);
        });

        it('prints what it did and that the embedding worker, not this script, writes the vector', () => {
            const sourceId = insertMemory(backup, PATH, { expires_at: Math.floor(NOW / 1000) + 3600 });
            insertTags(backup, sourceId, ['a', 'b', 'c']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(lines).toStrictEqual([
                `Restored ${PATH} from ${BACKUP_FILE} into ${LIVE_FILE}: 3 tags, created 2026-01-01T00:00:00.000Z, updated 2026-01-02T00:00:00.000Z, expires 2026-12-02T11:00:00.000Z.`,
                'No vector was written. Izzy\'s embedding worker embeds the memory at its next wake (the next memory write or the hourly expiry pass).',
            ]);
        });

        it('says "never" for a memory without an expiry and "1 tag" in the singular', () => {
            const sourceId = insertMemory(backup, PATH);
            insertTags(backup, sourceId, ['only']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(lines[0]).toBe(`Restored ${PATH} from ${BACKUP_FILE} into ${LIVE_FILE}: 1 tag, created 2026-01-01T00:00:00.000Z, updated 2026-01-02T00:00:00.000Z, expires never.`);
        });

        it('restores a memory that has no tags without inventing any', () => {
            insertMemory(backup, PATH);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories()).toHaveLength(1);
            expect(liveTags()).toStrictEqual([]);
            expect(lines[0]).toContain(': 0 tags, ');
        });

        it('copies only the named memory and only its own tags', () => {
            const other = insertMemory(backup, '/events/other');
            insertTags(backup, other, ['other-tag']);
            const wanted = insertMemory(backup, PATH);
            insertTags(backup, wanted, ['wanted-tag']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories().map(row => row.path)).toStrictEqual([PATH]);
            expect(liveTags()).toStrictEqual([{ tag: 'wanted-tag', memory_id: 1 }]);
        });

        it('still restores a memory that has already expired, and warns that the next expiry pass deletes it again', () => {
            insertMemory(backup, PATH, { expires_at: Math.floor(NOW / 1000) - 60 });

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories()).toHaveLength(1);
            expect(lines).toStrictEqual([
                expect.stringContaining('expires 2026-12-02T09:59:00.000Z.'),
                'Warning: this memory has already expired, so the hourly expiry pass deletes it again. Create it afresh instead if you want to keep it.',
                expect.stringContaining('No vector was written.'),
            ]);
        });

        it('treats a memory that expires exactly now as expired', () => {
            insertMemory(backup, PATH, { expires_at: Math.floor(NOW / 1000) });

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(lines.some(line => line.startsWith('Warning: this memory has already expired'))).toBe(true);
        });

        it('writes no vector statement: the live test database has no vector tables, so any would fail the run', () => {
            insertMemory(backup, PATH);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            const tables = live.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'memory_vec%' OR name = 'memory_embeddings'").all();
            expect(tables).toStrictEqual([]);
        });
    });

    describe('refusals', () => {
        it('refuses a path that is not in the backup, leaving the live database unopened', () => {
            insertMemory(backup, '/events/other');

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([`Memory ${PATH} is not in the backup ${BACKUP_FILE}; nothing was changed.`]);
            expect(calls).toStrictEqual(['select', `open read-only ${BACKUP_FILE}`, 'close backup']);
        });

        it('refuses a path that already exists in the live database and changes nothing', () => {
            const liveId = insertMemory(live, PATH, { content: 'live version' });
            insertTags(live, liveId, ['live-tag']);
            const sourceId = insertMemory(backup, PATH, { content: 'backup version' });
            insertTags(backup, sourceId, ['backup-tag']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([`Memory ${PATH} already exists in the live database ${LIVE_FILE}; nothing was changed. Delete it there first if you want the backup's version.`]);
            expect(liveMemories()).toStrictEqual([expect.objectContaining({ content: 'live version' })]);
            expect(liveTags()).toStrictEqual([{ tag: 'live-tag', memory_id: liveId }]);
            expect(calls).toContain('close backup');
            expect(calls).toContain('close live');
        });

        it('counts an expired live row that the expiry pass has not deleted yet as existing', () => {
            insertMemory(live, PATH, { expires_at: Math.floor(NOW / 1000) - 60 });
            insertMemory(backup, PATH);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(liveMemories()).toHaveLength(1);
        });

        it.each([0, 5, 99])('refuses a backup of schema version %d, which this code does not read', (version) => {
            insertMemory(backup, PATH);
            backup.run(`PRAGMA user_version = ${version}`);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([`The backup ${BACKUP_FILE} has schema version ${version}, but this code reads versions 1, 2, 3 and 4; nothing was changed. Restore the whole file instead, or use the code version that wrote the backup.`]);
            expect(liveMemories()).toStrictEqual([]);
            expect(calls).not.toContain(`open ${LIVE_FILE}`);
        });

        it.each([1, 2, 3, 4])('restores from a backup of schema version %d', (version) => {
            const id = insertMemory(backup, PATH, { content: 'from the backup' });
            insertTags(backup, id, ['kept']);
            backup.run(`PRAGMA user_version = ${version}`);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories()).toStrictEqual([expect.objectContaining({ path: PATH, content: 'from the backup' })]);
            expect(liveTags()).toStrictEqual([{ tag: 'kept', memory_id: 1 }]);
        });

        it('reads only unchanged columns, so a backup of the first schema, which has no revision table, restores', () => {
            const id = insertMemory(backup, PATH);
            backup.run('DROP TABLE memory_revisions');
            backup.run('PRAGMA user_version = 1');
            insertTags(backup, id, ['t']);

            expect(run([BACKUP_FILE, PATH], deps)).toBe(0);

            expect(liveMemories()).toHaveLength(1);
        });

        it('restoring a state memory records no revision in the live database', () => {
            insertMemory(backup, '/state/lost');

            expect(run([BACKUP_FILE, '/state/lost'], deps)).toBe(0);

            expect(live.query('SELECT count(*) AS n FROM memory_revisions').get()).toEqual({ n: 0 });
        });

        it('refuses a backup row whose expiry is not a representable time before writing anything, so nothing can fail after the commit', () => {
            // 9e15 seconds is past the largest JavaScript date (8.64e12 seconds), so formatting it would throw.
            insertMemory(backup, PATH, { expires_at: 9e15 });

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([`Memory ${PATH} in the backup ${BACKUP_FILE} has an expiry (9000000000000000 epoch seconds) that is not a valid time; nothing was changed.`]);
            expect(liveMemories()).toStrictEqual([]);
            expect(calls).toStrictEqual(['select', `open read-only ${BACKUP_FILE}`, 'close backup']);
        });

        it('refuses to restore a database from itself', () => {
            expect(run([LIVE_FILE, PATH], deps)).toBe(2);

            expect(lines).toStrictEqual([`The backup and the live database are the same file: ${LIVE_FILE}. Name a copy of the backup.`]);
            expect(calls).toStrictEqual([]);
        });

        it('compares the two files as absolute paths', () => {
            expect(run(['/data/./other/../isambard.sqlite', PATH], deps)).toBe(2);

            expect(calls).toStrictEqual([]);
        });
    });

    describe('failures', () => {
        it('prints the open error for an unreadable backup, exits 1 and has nothing to close', () => {
            deps = {
                ...deps,
                openReadOnly: () => {
                    throw new InvariantViolationError('open', 'unable to open database file');
                },
            };

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([expect.stringContaining(`Cannot open the backup ${BACKUP_FILE}: `)]);
            expect(closeBackup).not.toHaveBeenCalled();
        });

        it('prints the refusal for a missing live database, exits 1 and still closes the backup', () => {
            insertMemory(backup, PATH);
            const refusal = new DatabaseOpenRefusedError(LIVE_FILE, 'quick-check-failed', 'PRAGMA quick_check failed', new Error('disk image is malformed'));
            deps = {
                ...deps,
                openExistingDatabase: () => {
                    throw refusal;
                },
            };

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([readerText(refusal)]);
            expect(closeBackup).toHaveBeenCalledTimes(1);
            expect(closeLive).not.toHaveBeenCalled();
        });

        it('reports a backup that cannot be queried, exits 1, never opens the live database and still closes the backup', () => {
            backup.run('DROP TABLE memories');

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual([expect.stringContaining('Unexpected error: ')]);
            expect(calls).toStrictEqual(['select', `open read-only ${BACKUP_FILE}`, 'close backup']);
        });

        it('reports a failure to read the configuration without opening anything', () => {
            deps = {
                ...deps,
                loadStorageDbPath: () => {
                    throw withReaderText(new InvariantViolationError('config', 'no storage path'), 'the full text');
                },
            };

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(lines).toStrictEqual(['Unexpected error: InvariantViolationError: the full text']);
            expect(calls).toStrictEqual([]);
        });

        it('still attempts to close the backup when closing the live database throws, after reporting the committed restore', () => {
            insertMemory(backup, PATH);
            closeLive.mockImplementation(() => {
                calls.push('close live');
                throw new InvariantViolationError('close', 'live close failed');
            });

            expect(() => run([BACKUP_FILE, PATH], deps)).toThrow('live close failed');

            expect(liveMemories()).toHaveLength(1);
            expect(lines[0]).toStartWith(`Restored ${PATH} from ${BACKUP_FILE} into ${LIVE_FILE}: `);
            expect(calls.slice(-2)).toStrictEqual(['close live', 'close backup']);
            expect(closeBackup).toHaveBeenCalledTimes(1);
        });

        it('rolls the whole copy back when writing the tags fails, so the memory is not left without them', () => {
            const sourceId = insertMemory(backup, PATH);
            insertTags(backup, sourceId, ['a']);
            live.run("CREATE TRIGGER refuse_tags BEFORE INSERT ON memory_tags BEGIN SELECT RAISE(ABORT, 'no tags today'); END");

            expect(run([BACKUP_FILE, PATH], deps)).toBe(1);

            expect(liveMemories()).toStrictEqual([]);
            expect(lines).toStrictEqual([expect.stringContaining('Unexpected error: ')]);
            expect(lines[0]).toContain('no tags today');
            expect(closeLive).toHaveBeenCalledTimes(1);
            expect(closeBackup).toHaveBeenCalledTimes(1);
        });
    });
});

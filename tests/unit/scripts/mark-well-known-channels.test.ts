import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { run, type MarkWellKnownDeps } from '../../../scripts/mark-well-known-channels-core';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError, InvariantViolationError } from '@/errors';

const DB_PATH = '/data/isambard.db';
const CHANNEL = '777888999000111222';
const OTHER_CHANNEL = '777888999000111333';
const GUILD = '111222333444555666';
const USAGE = 'Usage: bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>\n\nTypes: general, catch-up, perch-time, fallback';

interface Channel { channel_id: string, scope: string, is_muted: number, well_known: string | null, created_at: string, updated_at: string }

describe('mark-well-known-channels run', () => {
    let db: Database;
    let close: ReturnType<typeof spyOn<Database, 'close'>>;
    let calls: string[];
    let lines: string[];
    let deps: MarkWellKnownDeps;

    const channels = () => db.query<Channel, []>('SELECT * FROM discord_channels ORDER BY channel_id').all();

    beforeEach(() => {
        db = createTestDatabase();
        // The test inspects the rows after run() returns, so the database stays open until afterEach.
        close = spyOn(db, 'close').mockImplementation(() => {
            calls.push('close');
        });
        calls = [];
        lines = [];
        deps = {
            loadStorageDbPath:    () => DB_PATH,
            selectSqliteLibrary:  () => { calls.push('select'); },
            openExistingDatabase: (file) => {
                calls.push(`open ${file}`);
                return db;
            },
            log: (line) => { lines.push(line); },
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
    });

    describe('arguments', () => {
        it.each([
            [[]],
            [[CHANNEL]],
            [[CHANNEL, GUILD]],
        ])('prints the usage and exits 2 for %j, without opening anything', async (argv) => {
            expect(await run(argv, deps)).toBe(2);

            expect(lines).toStrictEqual([USAGE]);
            expect(calls).toStrictEqual([]);
        });

        it('refuses an unknown type, naming the valid ones, without opening anything', async () => {
            expect(await run([CHANNEL, GUILD, 'lobby'], deps)).toBe(2);

            expect(lines).toStrictEqual(['Invalid type: lobby. Must be one of: general, catch-up, perch-time, fallback']);
            expect(calls).toStrictEqual([]);
        });

        it.each([
            ['channel', ['', GUILD, 'general'], 'Invalid channel or guild ID: Channel ID cannot be empty'],
            ['guild', [CHANNEL, 'abc', 'general'], 'Invalid channel or guild ID: Discord ID must be a decimal snowflake'],
            ['both', ['', 'abc', 'general'], 'Invalid channel or guild ID: Channel ID cannot be empty; Discord ID must be a decimal snowflake'],
        ])('refuses an invalid %s ID with exit 2, without opening anything', async (_which, argv, message) => {
            expect(await run(argv, deps)).toBe(2);

            expect(lines).toStrictEqual([message]);
            expect(calls).toStrictEqual([]);
        });
    });

    describe('marking', () => {
        it('creates an absent channel unmuted with the role, closing the database once, after the write', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-12-02T10:00:00.000Z'));

            expect(await run([CHANNEL, GUILD, 'general'], deps)).toBe(0);

            expect(channels()).toStrictEqual([{
                channel_id: CHANNEL,
                scope:      GUILD,
                is_muted:   0,
                well_known: 'general',
                created_at: '2026-12-02T10:00:00.000Z',
                updated_at: '2026-12-02T10:00:00.000Z',
            }]);
            expect(calls).toStrictEqual(['select', `open ${DB_PATH}`, 'close']);
            expect(lines).toStrictEqual([
                `Opening the SQLite database ${DB_PATH}`,
                `Marked channel ${CHANNEL} (guild ${GUILD}) as the general channel`,
            ]);
        });

        it('keeps the mute flag and creation time of an existing channel and takes the role from its previous holder', async () => {
            db.run(`INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at) VALUES
                ('${CHANNEL}', '${GUILD}', 1, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
                ('${OTHER_CHANNEL}', '${GUILD}', 0, 'perch-time', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`);

            expect(await run([CHANNEL, GUILD, 'perch-time'], deps)).toBe(0);

            const [marked, previous] = channels();
            expect(marked).toMatchObject({ channel_id: CHANNEL, is_muted: 1, well_known: 'perch-time', created_at: '2026-01-01T00:00:00.000Z' });
            expect(marked.updated_at).not.toBe('2026-01-02T00:00:00.000Z');
            expect(previous).toMatchObject({ channel_id: OTHER_CHANNEL, is_muted: 0, well_known: null });
            expect(close).toHaveBeenCalledTimes(1);
        });
    });

    describe('failures', () => {
        it('prints the refusal for a missing database, exits 1, and has nothing to close', async () => {
            const refusal = new DatabaseOpenRefusedError(DB_PATH, 'missing-file', 'the file does not exist');
            deps = {
                ...deps,
                openExistingDatabase: () => {
                    throw refusal;
                },
            };

            expect(await run([CHANNEL, GUILD, 'general'], deps)).toBe(1);

            expect(lines).toStrictEqual([`Opening the SQLite database ${DB_PATH}`, refusal.message]);
            expect(close).not.toHaveBeenCalled();
            expect(channels()).toStrictEqual([]);
        });

        it('reports any other failure to read the configuration without opening anything', async () => {
            deps = {
                ...deps,
                loadStorageDbPath: () => {
                    throw new InvariantViolationError('config', 'no storage path');
                },
            };

            expect(await run([CHANNEL, GUILD, 'general'], deps)).toBe(1);

            expect(lines).toStrictEqual([`Unexpected error: ${String(new InvariantViolationError('config', 'no storage path'))}`]);
            expect(calls).toStrictEqual([]);
        });

        it('closes the database and exits 1 when the write fails', async () => {
            db.run(`CREATE TRIGGER reject_channel BEFORE INSERT ON discord_channels BEGIN SELECT RAISE(ABORT, 'channel rejected'); END`);

            expect(await run([CHANNEL, GUILD, 'general'], deps)).toBe(1);

            expect(lines).toHaveLength(2);
            expect(lines[1]).toBe('Unexpected error: SQLiteError: channel rejected');
            expect(calls).toStrictEqual(['select', `open ${DB_PATH}`, 'close']);
            expect(channels()).toStrictEqual([]);
        });
    });
});

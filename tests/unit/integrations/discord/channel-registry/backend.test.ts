import { type Database, SQLiteError } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { writeChannel } from '../../../../helpers/channel-rows';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { InvariantViolationError, ItemNotFoundError } from '@/errors';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { createChannelId, createGuildId, DM_SCOPE } from '@/integrations/discord/types';

const CREATED = '2026-01-01T00:00:00.000Z';
const UPDATED = '2026-01-02T00:00:00.000Z';
const guildId = createGuildId('111');
const otherGuildId = createGuildId('999');
const firstId = createChannelId('100');
const secondId = createChannelId('20');
const thirdId = createChannelId('300');
type Row = Parameters<typeof writeChannel>[1];
const first: Row = { channelId: firstId, guildId, createdAt: CREATED, updatedAt: CREATED, isMuted: true };
const second: Row = { ...first, channelId: secondId, isMuted: false };
const third: Row = { ...second, channelId: thirdId };

describe('ChannelRegistryBackend', () => {
    let db: Database;
    let backend: ChannelRegistryBackend;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ChannelRegistryBackend(db, () => new Date(UPDATED));
    });

    afterEach(() => {
        db.close();
        jest.useRealTimers();
    });

    /** The complete stored rows, in the order of their ids, in the form that writeChannel takes. */
    const rows = (): Row[] => db.query<Record<string, string | number | null>, []>('SELECT * FROM discord_channels ORDER BY channel_id').all().map(row => ({
        channelId: row.channel_id,
        guildId:   row.scope,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        isMuted:   row.is_muted === 1,
        ...(row.well_known !== null && { isWellKnown: row.well_known }),
    }) as Row);

    /** What a write does when a transaction is open already. */
    const insideTransaction = async (write: () => unknown): Promise<unknown> => {
        db.run('BEGIN');
        const thrown = await (async () => write())().catch((error: unknown) => error);
        db.run('ROLLBACK');
        return thrown;
    };

    describe('reads', () => {
        test('list the channels of the home server first, then direct channels, then other servers, each in the order of their ids', () => {
            expect(backend.getAllChannels(guildId)).toStrictEqual([]);
            const fourthId = createChannelId('050');
            const fifthId = createChannelId('051');
            writeChannel(db, { ...second, channelId: fourthId, guildId: createGuildId('000') });
            writeChannel(db, { ...second, channelId: fifthId, guildId: DM_SCOPE });
            writeChannel(db, { ...second, isWellKnown: 'general' });
            writeChannel(db, first);

            expect(backend.getAllChannels(guildId)).toStrictEqual([
                { channelId: firstId, guildId, isMuted: true, isWellKnown: undefined },
                { channelId: secondId, guildId, isMuted: false, isWellKnown: 'general' },
                { channelId: fifthId, guildId: DM_SCOPE, isMuted: false, isWellKnown: undefined },
                { channelId: fourthId, guildId: createGuildId('000'), isMuted: false, isWellKnown: undefined },
            ]);
        });

        test('list the ids of one scope, in order', () => {
            expect(backend.channelIdsInScope(guildId)).toStrictEqual([]);
            writeChannel(db, second);
            writeChannel(db, { ...third, guildId: DM_SCOPE });
            writeChannel(db, first);
            expect(backend.channelIdsInScope(guildId)).toStrictEqual([firstId, secondId]);
            expect(backend.channelIdsInScope(DM_SCOPE)).toStrictEqual([thirdId]);
        });

        test('give the holder of a role', () => {
            writeChannel(db, { ...first, isWellKnown: 'general' });
            writeChannel(db, { ...second, isWellKnown: 'fallback' });
            expect(backend.wellKnownChannelId('fallback')).toBe(secondId);
            expect(backend.wellKnownChannelId('perch-time')).toBeUndefined();
        });

        test('tell whether a channel is muted, and an unknown one is not', () => {
            writeChannel(db, first);
            writeChannel(db, second);
            expect([firstId, secondId, thirdId].map(id => backend.isChannelMuted(id))).toEqual([true, false, false]);
        });

        test('still give the settings of a row whose times are damaged', () => {
            writeChannel(db, { ...first, createdAt: 'bad', updatedAt: 'bad', isWellKnown: 'general' });
            expect(backend.isChannelMuted(firstId)).toBe(true);
            expect(backend.wellKnownChannelId('general')).toBe(firstId);
            expect(backend.getAllChannels(guildId)).toStrictEqual([{ channelId: firstId, guildId, isMuted: true, isWellKnown: 'general' }]);
        });
    });

    describe('storeChannels', () => {
        test('adds the absent channels unmuted and without a role, and counts only those', () => {
            writeChannel(db, { ...first, isWellKnown: 'general' });
            expect(backend.storeChannels(guildId, [firstId, secondId, thirdId])).toBe(2);
            expect(rows()).toStrictEqual([
                { ...first, isWellKnown: 'general' },
                { ...second, createdAt: UPDATED, updatedAt: UPDATED },
                { ...third, createdAt: UPDATED, updatedAt: UPDATED },
            ]);
        });

        test('corrects a wrong scope of a stored channel, and keeps its settings', () => {
            writeChannel(db, { ...first, isWellKnown: 'general' });
            writeChannel(db, second);
            expect(backend.storeChannels(otherGuildId, [firstId])).toBe(0);
            expect(rows()).toStrictEqual([{ ...first, isWellKnown: 'general', guildId: otherGuildId, updatedAt: UPDATED }, second]);
        });

        test('writes nothing for an empty list', () => {
            expect(backend.storeChannels(guildId, [])).toBe(0);
            expect(rows()).toStrictEqual([]);
        });

        test('stores all channels or none', () => {
            db.run(`
                CREATE TRIGGER reject_channel BEFORE INSERT ON discord_channels
                WHEN new.channel_id = '20' BEGIN SELECT RAISE(ABORT, 'channel rejected'); END;
            `);
            expect(() => backend.storeChannels(guildId, [firstId, secondId])).toThrow('channel rejected');
            expect(rows()).toStrictEqual([]);
        });
    });

    describe('setMuted', () => {
        test('changes only the requested channel, using clock timestamps', () => {
            let now = '2026-01-03T00:00:00.000Z';
            const registry = new ChannelRegistryBackend(db, () => new Date(now));
            writeChannel(db, first);
            writeChannel(db, { ...second, isWellKnown: 'fallback' });
            registry.setMuted(secondId, true);
            expect(rows()).toStrictEqual([first, { ...second, isMuted: true, isWellKnown: 'fallback', updatedAt: now }]);
            now = UPDATED;
            registry.setMuted(secondId, false);
            expect(rows()).toStrictEqual([first, { ...second, isWellKnown: 'fallback', updatedAt: UPDATED }]);
        });

        test('takes the update time from the system clock when it is given none', () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(UPDATED));
            writeChannel(db, first);
            new ChannelRegistryBackend(db).setMuted(firstId, false);
            expect(rows()).toStrictEqual([{ ...first, isMuted: false, updatedAt: UPDATED }]);
        });

        test.each([true, false])('reports a channel that is not stored (muted: %p)', (isMuted) => {
            writeChannel(db, first);
            expect(() => backend.setMuted(secondId, isMuted)).toThrow(new ItemNotFoundError(secondId));
            expect(rows()).toStrictEqual([first]);
        });
    });

    test('deletes only the requested channel and treats deleting an absent channel as a no-op', () => {
        writeChannel(db, { ...first, isWellKnown: 'general' });
        writeChannel(db, second);
        backend.deleteChannel(firstId);
        backend.deleteChannel(firstId);
        expect(rows()).toStrictEqual([second]);
    });

    describe('ensureMuted', () => {
        test('inserts an absent channel muted, without a role, and the clock time as creation and update time', () => {
            backend.ensureMuted(firstId, DM_SCOPE);
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: DM_SCOPE, is_muted: 1, well_known: null, created_at: UPDATED, updated_at: UPDATED,
            }]);
        });

        test('mutes an existing channel without rewriting its scope, role or creation time, and no other channel', () => {
            writeChannel(db, { ...first, isMuted: false, isWellKnown: 'general' });
            writeChannel(db, second);
            backend.ensureMuted(firstId, DM_SCOPE);
            expect(rows()).toStrictEqual([{ ...first, isWellKnown: 'general', updatedAt: UPDATED }, second]);
        });
    });

    describe('assignWellKnownChannel', () => {
        test('inserts an absent channel unmuted, with the role, and the clock time as creation and update time', async () => {
            await backend.assignWellKnownChannel(firstId, guildId, 'general');
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: guildId, is_muted: 0, well_known: 'general', created_at: UPDATED, updated_at: UPDATED,
            }]);
        });

        test('gives an existing channel the role and scope without rewriting its mute flag or creation time', async () => {
            writeChannel(db, { ...first, guildId: DM_SCOPE });
            await backend.assignWellKnownChannel(firstId, guildId, 'catch-up');
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: guildId, is_muted: 1, well_known: 'catch-up', created_at: CREATED, updated_at: UPDATED,
            }]);
        });

        test.each([guildId, DM_SCOPE])('clears the previous holder of the role, in the same or another scope (%s), leaving other channels alone', async (previousScope) => {
            const previous = { ...first, guildId: previousScope };
            const unrelated = { ...third, isWellKnown: 'fallback' as const };
            writeChannel(db, { ...previous, isWellKnown: 'general' });
            writeChannel(db, unrelated);
            await backend.assignWellKnownChannel(secondId, guildId, 'general');
            expect(rows()).toStrictEqual([
                { ...previous, updatedAt: UPDATED },
                { ...second, isWellKnown: 'general', createdAt: UPDATED, updatedAt: UPDATED },
                unrelated,
            ]);
        });

        test('keeps the role of a channel that already holds it', async () => {
            const holder = { ...first, isWellKnown: 'general' as const };
            writeChannel(db, holder);
            await backend.assignWellKnownChannel(firstId, guildId, 'general');
            expect(rows()).toStrictEqual([{ ...holder, updatedAt: UPDATED }]);
        });

        test('rolls back clearing the previous holder when the channel cannot be written', async () => {
            const holder = { ...first, isWellKnown: 'general' as const };
            writeChannel(db, holder);
            db.run(`
                CREATE TRIGGER reject_channel BEFORE INSERT ON discord_channels
                WHEN new.channel_id = '20' BEGIN SELECT RAISE(ABORT, 'channel rejected'); END;
            `);
            await expect(backend.assignWellKnownChannel(secondId, guildId, 'general')).rejects.toBeInstanceOf(SQLiteError);
            expect(rows()).toStrictEqual([holder]);
        });
    });

    test.each([
        ['storeChannels', () => backend.storeChannels(guildId, [firstId])],
        ['setMuted', () => backend.setMuted(firstId, true)],
        ['ensureMuted', () => backend.ensureMuted(firstId, guildId)],
        ['deleteChannel', () => backend.deleteChannel(firstId)],
        ['assignWellKnownChannel', () => backend.assignWellKnownChannel(firstId, guildId, 'general')],
    ])('%s writes in its own immediate transaction, so it refuses to run inside another', async (_method, write) => {
        const thrown = await insideTransaction(write);
        expect(thrown).toBeInstanceOf(InvariantViolationError);
        expect((thrown as InvariantViolationError).context.location).toBe('immediateTransaction');
    });
});

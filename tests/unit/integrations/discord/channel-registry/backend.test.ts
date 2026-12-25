import { type Database, SQLiteError } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { logger } from '@hughescr/logger';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { InvariantViolationError, ItemNotFoundError, ValidationError } from '@/errors';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { type ChannelStorageRecord } from '@/integrations/discord/channel-registry/types';
import { createChannelId, createGuildId, DM_SCOPE } from '@/integrations/discord/types';

const CREATED = '2026-01-01T00:00:00.000Z';
const UPDATED = '2026-01-02T00:00:00.000Z';
const guildId = createGuildId('111');
const firstId = createChannelId('100');
const secondId = createChannelId('20');
const thirdId = createChannelId('300');
const first: ChannelStorageRecord = { channelId: firstId, guildId, createdAt: CREATED, updatedAt: CREATED, isMuted: true };
const second: ChannelStorageRecord = { ...first, channelId: secondId, isMuted: false };
const third: ChannelStorageRecord = { ...second, channelId: thirdId };

describe('ChannelRegistryBackend', () => {
    let db: Database;
    let backend: ChannelRegistryBackend;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ChannelRegistryBackend(db, () => new Date(UPDATED));
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('upserts a new channel, then replaces mutable fields without changing creation time', async () => {
        expect(await backend.getChannel(firstId)).toBeNull();
        await backend.upsertChannel(first);
        expect(await backend.getChannel(firstId)).toStrictEqual(first);
        expect(db.query('SELECT * FROM discord_channels').get()).toStrictEqual({
            channel_id: firstId, scope: guildId, is_muted: 1, well_known: null, created_at: CREATED, updated_at: CREATED,
        });

        const updated = { ...first, guildId: DM_SCOPE, isMuted: false, isWellKnown: 'general' as const, createdAt: UPDATED, updatedAt: UPDATED };
        await backend.upsertChannel(updated);
        expect(await backend.getChannel(firstId)).toStrictEqual({ ...updated, createdAt: CREATED });
        expect(db.query('SELECT * FROM discord_channels').get()).toStrictEqual({
            channel_id: firstId, scope: DM_SCOPE, is_muted: 0, well_known: 'general', created_at: CREATED, updated_at: UPDATED,
        });
    });

    test('an upsert that names no role clears the channel\'s stored role (a whole-record write)', async () => {
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        const roleless = { ...first, isMuted: false, updatedAt: UPDATED };
        await backend.upsertChannel(roleless);
        expect(await backend.getChannel(firstId)).toStrictEqual(roleless);
        expect(await backend.getWellKnownChannel('general')).toBeNull();
        expect(db.query('SELECT well_known FROM discord_channels').get()).toStrictEqual({ well_known: null });
    });

    test('rejects invalid input without changing the existing channel', async () => {
        await backend.upsertChannel(first);
        const invalid = { ...first, updatedAt: 'bad timestamp' };
        await expect(backend.upsertChannel(invalid)).rejects.toBeInstanceOf(ValidationError);
        await expect(backend.upsertChannel(invalid)).rejects.toThrow(/updatedAt/);
        expect(await backend.getChannel(firstId)).toStrictEqual(first);
    });

    test('lists channels in channel ID order within one scope, including DM scope', async () => {
        const dm = { ...third, guildId: DM_SCOPE };
        expect(await backend.getChannelsByScope(guildId)).toStrictEqual([]);
        await backend.upsertChannel(second);
        await backend.upsertChannel(dm);
        await backend.upsertChannel(first);
        expect(await backend.getChannelsByScope(guildId)).toStrictEqual([first, second]);
        expect(await backend.getChannelsByScope(DM_SCOPE)).toStrictEqual([dm]);
    });

    test('mutes and unmutes only the requested channel, using clock timestamps', async () => {
        let now = '2026-01-03T00:00:00.000Z';
        const registry = new ChannelRegistryBackend(db, () => new Date(now));
        await registry.upsertChannel(first);
        await registry.upsertChannel({ ...second, isWellKnown: 'fallback' });
        await registry.muteChannel(secondId);
        expect(await registry.getChannel(secondId)).toStrictEqual({ ...second, isMuted: true, isWellKnown: 'fallback', updatedAt: now });
        now = UPDATED;
        await registry.unmuteChannel(secondId);
        expect(await registry.getChannel(secondId)).toStrictEqual({ ...second, isWellKnown: 'fallback', updatedAt: UPDATED });
        expect(await registry.getChannel(firstId)).toStrictEqual(first);
    });

    test('reports missing channels on mute, unmute, and unmark', async () => {
        await backend.upsertChannel(first);
        const missing = new ItemNotFoundError(secondId);
        await expect(backend.muteChannel(secondId)).rejects.toEqual(missing);
        await expect(backend.unmuteChannel(secondId)).rejects.toBeInstanceOf(ItemNotFoundError);
        await expect(backend.unmarkAsWellKnown(secondId)).rejects.toThrow(`Item not found: ${secondId}`);
        expect(await backend.getChannel(firstId)).toStrictEqual(first);
        expect(await backend.getChannel(secondId)).toBeNull();
    });

    test('mark moves a role across scopes without touching unrelated roles', async () => {
        const dm = { ...second, guildId: DM_SCOPE };
        const unrelated = { ...third, isWellKnown: 'catch-up' as const };
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        await backend.upsertChannel(dm);
        await backend.upsertChannel(unrelated);
        await backend.markAsWellKnown(secondId, 'general');
        const marked: ChannelStorageRecord = { ...dm, isWellKnown: 'general', updatedAt: UPDATED };
        expect(await backend.getWellKnownChannel('general')).toStrictEqual(marked);
        expect(await backend.getChannel(secondId)).toStrictEqual(marked);
        expect(await backend.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
        expect(await backend.getWellKnownChannel('catch-up')).toStrictEqual(unrelated);
    });

    test('mark on a missing channel rolls back clearing the previous holder', async () => {
        const holder = { ...first, isWellKnown: 'general' as const };
        await backend.upsertChannel(holder);
        await expect(backend.markAsWellKnown(secondId, 'general')).rejects.toBeInstanceOf(ItemNotFoundError);
        await expect(backend.markAsWellKnown(secondId, 'general')).rejects.toThrow(`Item not found: ${secondId}`);
        expect(await backend.getWellKnownChannel('general')).toStrictEqual(holder);
        expect(await backend.getChannel(secondId)).toBeNull();
    });

    test('upsert transfers a role, and a later upsert that omits the role clears it from the target', async () => {
        const holder = { ...first, isWellKnown: 'perch-time' as const };
        const unrelated = { ...third, isWellKnown: 'general' as const };
        await backend.upsertChannel(holder);
        await backend.upsertChannel(unrelated);
        const replacement = { ...second, isWellKnown: 'perch-time' as const, updatedAt: UPDATED };
        await backend.upsertChannel(replacement);
        expect(await backend.getWellKnownChannel('perch-time')).toStrictEqual(replacement);
        expect(await backend.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
        await backend.upsertChannel(second);
        expect(await backend.getWellKnownChannel('perch-time')).toBeNull();
        expect(await backend.getChannel(secondId)).toStrictEqual(second);
        expect(await backend.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
        expect(await backend.getWellKnownChannel('general')).toStrictEqual(unrelated);
    });

    test('upsert rolls back moving a role if inserting the target fails', async () => {
        const holder = { ...first, isWellKnown: 'general' as const };
        await backend.upsertChannel(holder);
        db.run(`
            CREATE TRIGGER reject_channel BEFORE INSERT ON discord_channels
            WHEN new.channel_id = '20' BEGIN SELECT RAISE(ABORT, 'channel rejected'); END;
        `);
        await expect(backend.upsertChannel({ ...second, isWellKnown: 'general' })).rejects.toBeInstanceOf(SQLiteError);
        expect(await backend.getWellKnownChannel('general')).toStrictEqual(holder);
    });

    test('unmark clears a role and updates the timestamp from the default clock', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(UPDATED));
        const registry = new ChannelRegistryBackend(db);
        await registry.upsertChannel({ ...first, isWellKnown: 'fallback' });
        await registry.unmarkAsWellKnown(firstId);
        expect(await registry.getWellKnownChannel('fallback')).toBeNull();
        expect(await registry.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
    });

    test('lists the channels of every scope, in channel ID order', async () => {
        expect(await backend.getAllChannels()).toStrictEqual([]);
        const dm = { ...third, guildId: DM_SCOPE };
        const general = { ...second, isWellKnown: 'general' as const };
        await backend.upsertChannel(dm);
        await backend.upsertChannel(general);
        await backend.upsertChannel(first);
        expect(await backend.getAllChannels()).toStrictEqual([first, general, dm]);
    });

    test('reads a channel, and the id of the holder of a role, at once', async () => {
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        await backend.upsertChannel({ ...second, isWellKnown: 'fallback' });

        expect(backend.readChannel(firstId)).toStrictEqual({ ...first, isWellKnown: 'general' });
        expect(backend.readChannel(thirdId)).toBeNull();
        expect(backend.wellKnownChannelId('fallback')).toBe(secondId);
        expect(backend.wellKnownChannelId('perch-time')).toBeUndefined();
    });

    test('tells whether a channel is muted, and an unknown one is not', async () => {
        await backend.upsertChannel(first);
        await backend.upsertChannel(second);
        expect(await Promise.all([firstId, secondId, thirdId].map(id => backend.isChannelMuted(id)))).toEqual([true, false, false]);
    });

    test('logs and ignores malformed channel rows in reads', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        await backend.upsertChannel(second);
        db.query('UPDATE discord_channels SET updated_at = $timestamp WHERE channel_id = $channelId').run({ timestamp: 'bad timestamp', channelId: firstId });
        expect(await backend.getChannel(firstId)).toBeNull();
        expect(await backend.getWellKnownChannel('general')).toBeNull();
        expect(await backend.getChannelsByScope(guildId)).toStrictEqual([second]);
        expect(await backend.getAllChannels()).toStrictEqual([second]);
        // The mute setting of such a row is still good.
        expect(await backend.isChannelMuted(firstId)).toBe(true);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ channelId: firstId, issues: [expect.objectContaining({ path: ['updatedAt'] })] }),
            'ChannelRegistryBackend: stored row failed validation'
        );
    });

    test('deletes only the requested channel and treats deleting an absent channel as a no-op', async () => {
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        await backend.upsertChannel(second);
        await backend.deleteChannel(firstId);
        await backend.deleteChannel(firstId);
        expect(await backend.getChannel(firstId)).toBeNull();
        expect(await backend.getWellKnownChannel('general')).toBeNull();
        expect(await backend.getChannel(secondId)).toStrictEqual(second);
    });

    describe('ensureMuted', () => {
        test('inserts an absent channel muted, without a role, and the clock time as creation and update time', () => {
            backend.ensureMuted(firstId, DM_SCOPE);
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: DM_SCOPE, is_muted: 1, well_known: null, created_at: UPDATED, updated_at: UPDATED,
            }]);
        });

        test('mutes an existing channel without rewriting its scope, role or creation time, and no other channel', async () => {
            await backend.upsertChannel({ ...first, isMuted: false, isWellKnown: 'general' });
            await backend.upsertChannel(second);
            backend.ensureMuted(firstId, DM_SCOPE);
            expect(await backend.getChannel(firstId)).toStrictEqual({ ...first, isWellKnown: 'general', updatedAt: UPDATED });
            expect(await backend.getChannel(secondId)).toStrictEqual(second);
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
            await backend.upsertChannel({ ...first, guildId: DM_SCOPE });
            await backend.assignWellKnownChannel(firstId, guildId, 'catch-up');
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: guildId, is_muted: 1, well_known: 'catch-up', created_at: CREATED, updated_at: UPDATED,
            }]);
        });

        test('clears the previous holder of the role in the same call, leaving other channels alone', async () => {
            const unrelated = { ...third, isWellKnown: 'fallback' as const };
            await backend.upsertChannel({ ...first, isWellKnown: 'general' });
            await backend.upsertChannel(unrelated);
            await backend.assignWellKnownChannel(secondId, guildId, 'general');
            expect(await backend.getWellKnownChannel('general')).toStrictEqual({ ...second, isWellKnown: 'general', createdAt: UPDATED, updatedAt: UPDATED });
            expect(await backend.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
            expect(await backend.getChannel(thirdId)).toStrictEqual(unrelated);
        });

        test('keeps the role of a channel that already holds it', async () => {
            const holder = { ...first, isWellKnown: 'general' as const };
            await backend.upsertChannel(holder);
            await backend.assignWellKnownChannel(firstId, guildId, 'general');
            expect(await backend.getWellKnownChannel('general')).toStrictEqual({ ...holder, updatedAt: UPDATED });
        });

        test('rolls back clearing the previous holder when the channel cannot be written', async () => {
            const holder = { ...first, isWellKnown: 'general' as const };
            await backend.upsertChannel(holder);
            db.run(`
                CREATE TRIGGER reject_channel BEFORE INSERT ON discord_channels
                WHEN new.channel_id = '20' BEGIN SELECT RAISE(ABORT, 'channel rejected'); END;
            `);
            await expect(backend.assignWellKnownChannel(secondId, guildId, 'general')).rejects.toBeInstanceOf(SQLiteError);
            expect(await backend.getWellKnownChannel('general')).toStrictEqual(holder);
            expect(await backend.getChannel(secondId)).toBeNull();
        });

        test('writes in its own immediate transaction, so it refuses to run inside another', async () => {
            db.run('BEGIN');
            const thrown = await backend.assignWellKnownChannel(firstId, guildId, 'general').catch((error: unknown) => error);
            db.run('ROLLBACK');
            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context.location).toBe('immediateTransaction');
        });
    });

    describe('refreshChannelMetadata', () => {
        const refreshed = { channelId: firstId, guildId: DM_SCOPE, isMuted: false, createdAt: UPDATED, updatedAt: UPDATED };

        test('inserts an absent channel with no role and the given creation time', async () => {
            expect(await backend.refreshChannelMetadata(first)).toStrictEqual(first);
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: guildId, is_muted: 1, well_known: null, created_at: CREATED, updated_at: CREATED,
            }]);
        });

        test.each([[true, 1], [false, 0]])('updates scope and update time of an existing channel, keeping its role, creation time and mute flag (%p)', async (isMuted, stored) => {
            await backend.upsertChannel({ ...first, isMuted, isWellKnown: 'general' });
            expect(await backend.refreshChannelMetadata({ ...refreshed, isMuted: !isMuted })).toStrictEqual({ ...refreshed, isMuted, createdAt: CREATED, isWellKnown: 'general' });
            expect(db.query('SELECT * FROM discord_channels').all()).toStrictEqual([{
                channel_id: firstId, scope: DM_SCOPE, is_muted: stored, well_known: 'general', created_at: CREATED, updated_at: UPDATED,
            }]);
        });

        test('leaves other channels and their roles alone', async () => {
            const holder = { ...second, isWellKnown: 'general' as const };
            await backend.upsertChannel(holder);
            await backend.refreshChannelMetadata(first);
            await backend.refreshChannelMetadata({ ...first, updatedAt: UPDATED });
            expect(await backend.getChannel(secondId)).toStrictEqual(holder);
            expect(await backend.getWellKnownChannel('general')).toStrictEqual(holder);
        });

        test('ignores a role on the input: it neither sets one on insert nor changes one on update', async () => {
            const withRole = { ...first, isWellKnown: 'fallback' } as unknown as Parameters<typeof backend.refreshChannelMetadata>[0];
            await backend.refreshChannelMetadata(withRole);
            expect(db.query('SELECT well_known FROM discord_channels').get()).toStrictEqual({ well_known: null });

            await backend.markAsWellKnown(firstId, 'general');
            await backend.refreshChannelMetadata(withRole);
            expect(db.query('SELECT well_known FROM discord_channels').get()).toStrictEqual({ well_known: 'general' });
            expect(await backend.getWellKnownChannel('fallback')).toBeNull();
        });

        test('does not validate a role on the input, because it never reads one', async () => {
            const withUnknownRole = { ...first, isWellKnown: 'not-a-role' } as unknown as Parameters<typeof backend.refreshChannelMetadata>[0];
            await backend.refreshChannelMetadata(withUnknownRole);
            expect(await backend.getChannel(firstId)).toStrictEqual(first);
        });

        test('rejects invalid input without changing the existing channel', async () => {
            await backend.upsertChannel(first);
            const invalid = { ...first, updatedAt: 'bad timestamp' };
            await expect(backend.refreshChannelMetadata(invalid)).rejects.toBeInstanceOf(ValidationError);
            await expect(backend.refreshChannelMetadata(invalid)).rejects.toThrow(/updatedAt/);
            expect(await backend.getChannel(firstId)).toStrictEqual(first);
        });

        test('rolls back when the stored creation time cannot be returned as a channel record', async () => {
            await backend.upsertChannel(first);
            db.run("UPDATE discord_channels SET created_at = 'bad timestamp'");

            await expect(backend.refreshChannelMetadata(refreshed)).rejects.toThrow(/createdAt/);
            expect(db.query('SELECT scope, is_muted, updated_at FROM discord_channels').get()).toStrictEqual({
                scope: guildId, is_muted: 1, updated_at: CREATED,
            });
        });

        test('refuses to return a record when a trigger suppresses the metadata write', async () => {
            db.run('CREATE TRIGGER ignore_refresh BEFORE INSERT ON discord_channels BEGIN SELECT RAISE(IGNORE); END');

            await expect(backend.refreshChannelMetadata(first)).rejects.toThrow(new InvariantViolationError(
                'ChannelRegistryBackend.refreshChannelMetadata', 'metadata write returned no channel'
            ));
            expect(await backend.getChannel(firstId)).toBeNull();
        });

        test('writes in its own immediate transaction, so it refuses to run inside another', async () => {
            db.run('BEGIN');
            const thrown = await backend.refreshChannelMetadata(first).catch((error: unknown) => error);
            db.run('ROLLBACK');
            expect(thrown).toBeInstanceOf(InvariantViolationError);
            expect((thrown as InvariantViolationError).context.location).toBe('immediateTransaction');
        });
    });
});

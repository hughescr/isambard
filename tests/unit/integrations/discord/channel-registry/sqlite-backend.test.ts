import { type Database, SQLiteError } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { logger } from '@hughescr/logger';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { ItemNotFoundError, ValidationError } from '@/errors';
import { SqliteChannelRegistryBackend } from '@/integrations/discord/channel-registry/sqlite-backend';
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

describe('SqliteChannelRegistryBackend', () => {
    let db: Database;
    let backend: SqliteChannelRegistryBackend;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new SqliteChannelRegistryBackend(db, () => new Date(UPDATED));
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
        const registry = new SqliteChannelRegistryBackend(db, () => new Date(now));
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

    test('upsert transfers a role and omitting the role removes only the target role', async () => {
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
        const registry = new SqliteChannelRegistryBackend(db);
        await registry.upsertChannel({ ...first, isWellKnown: 'fallback' });
        await registry.unmarkAsWellKnown(firstId);
        expect(await registry.getWellKnownChannel('fallback')).toBeNull();
        expect(await registry.getChannel(firstId)).toStrictEqual({ ...first, updatedAt: UPDATED });
    });

    test('lists configured well-known channels in the existing role order', async () => {
        expect(await backend.getAllWellKnownChannels()).toStrictEqual([]);
        const fallBack = { ...first, isWellKnown: 'fallback' as const };
        const general = { ...second, isWellKnown: 'general' as const };
        await backend.upsertChannel(fallBack);
        await backend.upsertChannel(general);
        await backend.upsertChannel(third);
        expect(await backend.getAllWellKnownChannels()).toStrictEqual([general, fallBack]);
    });

    test('logs and ignores malformed channel rows in reads', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.upsertChannel({ ...first, isWellKnown: 'general' });
        await backend.upsertChannel(second);
        db.query('UPDATE discord_channels SET updated_at = $timestamp WHERE channel_id = $channelId').run({ timestamp: 'bad timestamp', channelId: firstId });
        expect(await backend.getChannel(firstId)).toBeNull();
        expect(await backend.getWellKnownChannel('general')).toBeNull();
        expect(await backend.getChannelsByScope(guildId)).toStrictEqual([second]);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ channelId: firstId, issues: [expect.objectContaining({ path: ['updatedAt'] })] }),
            'SqliteChannelRegistryBackend: stored row failed validation'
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
});

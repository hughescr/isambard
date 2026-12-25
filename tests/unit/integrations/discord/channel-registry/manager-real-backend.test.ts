import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import type { Channel, Client } from 'discord.js';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { ChannelMetadata, WellKnownChannel } from '@/integrations/discord/channel-registry/types';
import { createChannelId, createGuildId, DM_SCOPE } from '@/integrations/discord/types';

const homeGuildId = createGuildId('111222333444555666');
const channelId = createChannelId('777888999000111222');
const otherId = createChannelId('777888999000111333');

const metadata = (overrides: Partial<ChannelMetadata> = {}): ChannelMetadata => ({
    channelId,
    guildId:      homeGuildId,
    channelName:  'general',
    isMuted:      false,
    discoveredAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt:   '2026-01-01T00:00:00.000Z',
    updatedAt:    '2026-01-01T00:00:00.000Z',
    ...overrides,
});

describe('ChannelRegistryManager over the real SQLite backend', () => {
    let db: Database;
    let backend: ChannelRegistryBackend;
    let manager: ChannelRegistryManager;
    let client: Client;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ChannelRegistryBackend(db, () => new Date('2026-01-02T00:00:00.000Z'));
        client = { channels: { cache: new Map(), fetch: async (id: string) => ({ id, name: 'general' }) } } as unknown as Client;
        manager = new ChannelRegistryManager({ backend, homeGuildId, client });
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
    });

    it('refreshes an existing channel without rewriting its creation time', async () => {
        await manager.upsertChannel(metadata());
        await manager.upsertChannel(metadata({ discoveredAt: '2026-03-03T00:00:00.000Z', updatedAt: '2026-03-04T00:00:00.000Z' }));

        expect(await backend.getChannel(channelId)).toStrictEqual({
            channelId,
            guildId:   homeGuildId,
            isMuted:   false,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-03-04T00:00:00.000Z',
        });
        expect(await manager.getChannel(channelId)).toEqual(metadata({ updatedAt: '2026-03-04T00:00:00.000Z' }));
    });

    it('keeps the recipient id of an upserted DM channel', async () => {
        const dm = metadata({ guildId: DM_SCOPE, channelName: '@alice', recipientId: 'user-1' });
        await manager.upsertChannel(dm);

        expect(await manager.getChannel(channelId)).toEqual(dm);
    });

    it('stores a channel without a role when the cached copy carries one, and keeps the role set by markAsWellKnown', async () => {
        await manager.upsertChannel(metadata());
        await manager.markAsWellKnown(channelId, 'general');
        const marked = await backend.getChannel(channelId);
        expect(marked?.isWellKnown).toBe('general');
        const beforeRefresh = await manager.getChannel(channelId);

        // A cached copy that still shows the old state, re-upserted, must not undo the role (or erase it).
        await manager.upsertChannel(metadata({ isMuted: true, updatedAt: '2026-01-02T00:00:00.000Z' }));

        expect(await backend.getChannel(channelId)).toStrictEqual({
            channelId,
            guildId:     homeGuildId,
            isMuted:     true,
            isWellKnown: 'general',
            createdAt:   '2026-01-01T00:00:00.000Z',
            updatedAt:   '2026-01-02T00:00:00.000Z',
        });
        const holder = await backend.getWellKnownChannel('general');
        expect(holder?.channelId).toBe(channelId);
        expect(beforeRefresh?.isWellKnown).toBe('general');
        expect(await manager.getWellKnownChannel('general')).toMatchObject({ channelId, isWellKnown: 'general', isMuted: true });
    });

    it('does not let a cached copy that names a role write it: the stored role stays whatever markAsWellKnown last set', async () => {
        await manager.upsertChannel(metadata());
        await manager.upsertChannel(metadata({ channelId: otherId, isWellKnown: 'fallback' }));

        const stored = await backend.getChannel(otherId);
        expect(stored).not.toBeNull();
        expect(stored).not.toHaveProperty('isWellKnown');
        expect(await backend.getWellKnownChannel('fallback')).toBeNull();
    });

    it('takes the role from its previous holder when markAsWellKnown names it again', async () => {
        await manager.upsertChannel(metadata());
        await manager.upsertChannel(metadata({ channelId: otherId }));
        await manager.markAsWellKnown(channelId, 'general');
        await manager.markAsWellKnown(otherId, 'general');

        const holder = await backend.getWellKnownChannel('general');
        expect(holder?.channelId).toBe(otherId);
        expect(await backend.getChannel(channelId)).not.toHaveProperty('isWellKnown');
    });

    describe('role cache', () => {
        const cachedRole = (id: typeof channelId) => manager.getAllChannels().find(channel => channel.channelId === id)?.isWellKnown;
        const holderOf = async (role: WellKnownChannel) => {
            const holder = await manager.getWellKnownChannel(role);
            return holder?.channelId;
        };

        it('forgets a role removed in the database between two warms', async () => {
            await manager.upsertChannel(metadata());
            await backend.markAsWellKnown(channelId, 'general');
            await manager.warmCache();
            expect(await holderOf('general')).toBe(channelId);

            await backend.unmarkAsWellKnown(channelId);
            await manager.warmCache();

            // The warm rebuilds the role mapping: a vanished role leaves no entry behind.
            expect((manager as unknown as { wellKnownCache: Map<string, unknown> }).wellKnownCache).toHaveLength(0);
            expect(await manager.getWellKnownChannel('general')).toBeNull();
            expect(cachedRole(channelId)).toBeUndefined();
        });

        it('forgets the role of a channel deleted from the database between two warms', async () => {
            await manager.upsertChannel(metadata());
            await backend.markAsWellKnown(channelId, 'general');
            await manager.warmCache();
            expect(await holderOf('general')).toBe(channelId);

            await backend.deleteChannel(channelId);
            await manager.warmCache();

            expect(await manager.getWellKnownChannel('general')).toBeNull();
        });

        it('leaves the cached roles of other channels alone when a channel is marked', async () => {
            await manager.upsertChannel(metadata());
            await manager.upsertChannel(metadata({ channelId: otherId }));
            await manager.markAsWellKnown(otherId, 'fallback');
            await manager.markAsWellKnown(channelId, 'general');

            expect(cachedRole(otherId)).toBe('fallback');
            expect(cachedRole(channelId)).toBe('general');
        });

        it('follows a role that moved in the database between two warms, without asking the database again', async () => {
            await manager.upsertChannel(metadata());
            await manager.upsertChannel(metadata({ channelId: otherId }));
            await backend.markAsWellKnown(channelId, 'general');
            await manager.warmCache();

            await backend.markAsWellKnown(otherId, 'general');
            await manager.warmCache();
            const lookup = spyOn(backend, 'getWellKnownChannel');

            expect(await holderOf('general')).toBe(otherId);
            expect(lookup).not.toHaveBeenCalled();
            expect(cachedRole(channelId)).toBeUndefined();
            expect(cachedRole(otherId)).toBe('general');
        });

        it('does not resurrect a role from a stale refresh after a database reassignment and warm', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            const staleA = metadata({ isWellKnown: 'general' });
            expect(await holderOf('general')).toBe(channelId);

            await backend.assignWellKnownChannel(otherId, homeGuildId, 'general');
            await manager.warmCache();
            await manager.upsertChannel(staleA);

            expect(await holderOf('general')).toBe(otherId);
            expect(manager.getAllChannels().filter(channel => channel.isWellKnown === 'general').map(channel => channel.channelId)).toEqual([otherId]);
        });

        it('uses a role marked while a warm is blocked on a Discord fetch', async () => {
            await manager.upsertChannel(metadata());
            await manager.upsertChannel(metadata({ channelId: otherId }));
            await manager.markAsWellKnown(channelId, 'general');
            const fetching = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const fetch = client.channels.fetch.bind(client.channels);
            spyOn(client.channels, 'fetch').mockImplementation(async (id): Promise<Channel | null> => {
                if(id === channelId) {
                    fetching.resolve();
                    await release.promise;
                }
                return fetch(id);
            });

            const warm = manager.warmCache();
            await fetching.promise;
            await manager.markAsWellKnown(otherId, 'general');
            release.resolve();
            await warm;

            const databaseHolder = await backend.getWellKnownChannel('general');
            expect(databaseHolder?.channelId).toBe(otherId);
            const lookup = spyOn(backend, 'getWellKnownChannel');
            expect(await holderOf('general')).toBe(otherId);
            expect(lookup).not.toHaveBeenCalled();
            expect(cachedRole(channelId)).toBeUndefined();
            expect(cachedRole(otherId)).toBe('general');
        });

        it('clears the cached previous holder when a refresh discovers a role assigned in the database', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            await backend.assignWellKnownChannel(otherId, homeGuildId, 'general');

            await manager.upsertChannel(metadata({ channelId: otherId }));

            const lookup = spyOn(backend, 'getWellKnownChannel');
            expect(await holderOf('general')).toBe(otherId);
            expect(lookup).not.toHaveBeenCalled();
            expect(cachedRole(channelId)).toBeUndefined();
            expect(cachedRole(otherId)).toBe('general');
        });

        it('does not clear another role from the channel referenced by a stale role mapping', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            await backend.assignWellKnownChannel(otherId, homeGuildId, 'general');
            await backend.assignWellKnownChannel(channelId, homeGuildId, 'fallback');
            await manager.upsertChannel(metadata());

            await manager.upsertChannel(metadata({ channelId: otherId }));

            const lookup = spyOn(backend, 'getWellKnownChannel');
            expect(await holderOf('general')).toBe(otherId);
            expect(await holderOf('fallback')).toBe(channelId);
            expect(lookup).not.toHaveBeenCalled();
        });

        it('keeps both cache entries intact when a metadata refresh fails', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            const failure = new RangeError('write refused');
            spyOn(backend, 'refreshChannelMetadata').mockRejectedValueOnce(failure);
            const lookup = spyOn(backend, 'getWellKnownChannel');

            await expect(manager.upsertChannel(metadata({ isMuted: true }))).rejects.toThrow(failure);

            expect(await holderOf('general')).toBe(channelId);
            expect(lookup).not.toHaveBeenCalled();
            expect(await manager.getChannel(channelId)).toMatchObject({ isMuted: false, isWellKnown: 'general' });
        });

        it('takes the role from the cached previous holder when another cached channel is marked', async () => {
            await manager.upsertChannel(metadata());
            await manager.upsertChannel(metadata({ channelId: otherId }));
            await manager.markAsWellKnown(channelId, 'general');
            await manager.markAsWellKnown(otherId, 'general');
            const lookup = spyOn(backend, 'getWellKnownChannel');

            expect(cachedRole(channelId)).toBeUndefined();
            expect(cachedRole(otherId)).toBe('general');
            expect(await holderOf('general')).toBe(otherId);
            expect(lookup).not.toHaveBeenCalled();
        });

        it('takes the role from the cached previous holder when the newly marked channel is not cached', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            await backend.refreshChannelMetadata({ channelId: otherId, guildId: homeGuildId, isMuted: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });

            await manager.markAsWellKnown(otherId, 'general');

            expect(cachedRole(channelId)).toBeUndefined();
            expect(await holderOf('general')).toBe(otherId);
        });

        it('moves a channel from its old role to its new one in both cache directions', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            await manager.markAsWellKnown(channelId, 'fallback');

            expect(cachedRole(channelId)).toBe('fallback');
            expect(await manager.getWellKnownChannel('general')).toBeNull();
            expect(await holderOf('fallback')).toBe(channelId);
        });

        it('clears a role in both cache directions when it is unmarked', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            await manager.unmarkAsWellKnown(channelId);

            expect(cachedRole(channelId)).toBeUndefined();
            expect(await manager.getWellKnownChannel('general')).toBeNull();
        });

        it('looks a role up again when the cached record no longer carries it', async () => {
            await manager.upsertChannel(metadata());
            await manager.markAsWellKnown(channelId, 'general');
            const cached = await manager.getChannel(channelId);
            expect(cached).not.toBeNull();
            // Cached records are shared references: a change to one is a change to the cache.
            cached!.isWellKnown = 'fallback';
            const lookup = spyOn(backend, 'getWellKnownChannel');

            const found = await manager.getWellKnownChannel('general');

            expect(lookup).toHaveBeenCalledTimes(1);
            expect(lookup).toHaveBeenCalledWith('general');
            expect(found?.channelId).toBe(channelId);
            expect(found?.isWellKnown).toBe('general');
        });
    });
});

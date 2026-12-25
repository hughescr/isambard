import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import type { Channel, Client } from 'discord.js';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { discoverAllChannels } from '@/integrations/discord/channel-registry/discovery';
import { DMTracker } from '@/integrations/discord/channel-registry/dm-tracker';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { ChannelMetadata, WellKnownChannel } from '@/integrations/discord/channel-registry/types';
import { type ChannelId, createChannelId, createGuildId, createUserId, DM_SCOPE } from '@/integrations/discord/types';

const AT = '2026-01-01T00:00:00.000Z';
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
    let held: Map<string, () => Promise<void>>;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ChannelRegistryBackend(db, () => new Date('2026-01-02T00:00:00.000Z'));
        held = new Map();
        const fetch = async (id: string) => {
            await held.get(id)?.();
            return { id, name: 'general' };
        };
        client = { channels: { cache: new Map(), fetch } } as unknown as Client;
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

    it.each([
        ['an unknown channel in the home guild', undefined, homeGuildId],
        ['a guild channel in the home guild', { isDMBased: () => false }, homeGuildId],
        ['a direct-message channel in the DM scope', { isDMBased: () => true }, DM_SCOPE],
    ])('ensureMuted mutes %s at once, before discovery has stored it, and discovery keeps it muted', async (_name, channel, guildId) => {
        if(channel) {
            client.channels.cache.set(channelId, channel as unknown as Channel);
        }

        manager.ensureMuted(channelId);

        expect(backend.readChannel(channelId)).toMatchObject({ guildId, isMuted: true });
        expect(await manager.shouldProcess(channelId, false, false, false)).toBe(false);
        await manager.upsertChannel(metadata());
        expect(await manager.shouldProcess(channelId, false, false, false)).toBe(false);
    });

    it('ensureMuted also mutes a channel that is in the cache', async () => {
        await manager.upsertChannel(metadata());

        manager.ensureMuted(channelId);

        expect(await manager.getChannel(channelId)).toMatchObject({ isMuted: true });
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

        // A cached copy that still shows the old state, re-upserted, must not undo the role (or erase it), or change the mute.
        await manager.upsertChannel(metadata({ isMuted: true, updatedAt: '2026-01-02T00:00:00.000Z' }));

        expect(await backend.getChannel(channelId)).toStrictEqual({
            channelId,
            guildId:     homeGuildId,
            isMuted:     false,
            isWellKnown: 'general',
            createdAt:   '2026-01-01T00:00:00.000Z',
            updatedAt:   '2026-01-02T00:00:00.000Z',
        });
        const holder = await backend.getWellKnownChannel('general');
        expect(holder?.channelId).toBe(channelId);
        expect(beforeRefresh?.isWellKnown).toBe('general');
        expect(await manager.getWellKnownChannel('general')).toMatchObject({ channelId, isWellKnown: 'general', isMuted: false });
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

    /** Holds the lookup of `slowId`: `started` resolves when it begins, and `release` ends it. */
    const holdLookup = (slowId: ChannelId): { started: Promise<void>, release: () => void } => {
        const started = Promise.withResolvers<void>();
        const end = Promise.withResolvers<void>();
        held.set(slowId, async () => {
            started.resolve();
            await end.promise;
        });
        return { started: started.promise, release: end.resolve };
    };

    const unmutedIds = async (): Promise<ChannelId[]> => {
        const unmuted = await manager.getUnmutedChannels();
        return unmuted.map(({ channelId: id }) => id);
    };

    describe('mute setting', () => {
        it('survives a direct message in the muted channel', async () => {
            const tracker = new DMTracker(manager, client);
            await tracker.trackFromMessage(createUserId('423276934781468692'), channelId, 'craig');
            await manager.muteChannel(channelId);
            await tracker.trackFromMessage(createUserId('423276934781468692'), channelId, 'craig');

            expect(await backend.isChannelMuted(channelId)).toBe(true);
            expect(await manager.getChannel(channelId)).toMatchObject({ guildId: DM_SCOPE, channelName: '@craig', isMuted: true });
        });

        it.each([
            ['the channel that is being looked up', channelId],
            ['a channel that is still to come', otherId],
        ])('lasts when it is set during a load, for %s', async (_which, mutedId) => {
            for(const id of [channelId, otherId]) {
                // eslint-disable-next-line no-await-in-loop -- two writes to an in-memory database
                await backend.refreshChannelMetadata({ channelId: id, guildId: homeGuildId, isMuted: false, createdAt: AT, updatedAt: AT });
            }
            const { started, release } = holdLookup(channelId);
            const warm = manager.warmCache();
            await started;
            await manager.muteChannel(mutedId);
            release();
            await warm;

            const settings = () => manager.getAllChannels().map(({ channelId: id, isMuted }) => [id, isMuted]);
            const expected = [[channelId, mutedId === channelId], [otherId, mutedId === otherId]];
            expect(settings()).toEqual(expected);
            expect(await unmutedIds()).toEqual([channelId, otherId].filter(id => id !== mutedId));

            // Discovery refreshes the names of the channels, and changes no setting.
            const channel = { id: mutedId, name: 'general', send: () => undefined };
            const guild = { id: homeGuildId, channels: { fetch: async () => new Map([[mutedId, channel]]) } };
            await discoverAllChannels({ guilds: { cache: new Map([[homeGuildId, guild]]) } } as unknown as Client, manager);
            expect(settings()).toEqual(expected);
            expect(await backend.isChannelMuted(mutedId)).toBe(true);
        });

        it('is right for a channel at once, while the load still looks up a later one', async () => {
            for(const id of [channelId, otherId]) {
                // eslint-disable-next-line no-await-in-loop -- two writes to an in-memory database
                await backend.refreshChannelMetadata({ channelId: id, guildId: homeGuildId, isMuted: false, createdAt: AT, updatedAt: AT });
            }
            const first = holdLookup(channelId);
            const second = holdLookup(otherId);
            const warm = manager.warmCache();
            await first.started;
            await manager.muteChannel(channelId);
            first.release();
            await second.started;

            expect(manager.getAllChannels().map(({ channelId: id, isMuted }) => [id, isMuted])).toEqual([[channelId, true]]);
            expect(await unmutedIds()).toEqual([otherId]);
            second.release();
            await warm;
        });

        it.each([
            ['getChannel', () => manager.getChannel(channelId)],
            ['getWellKnownChannel', () => manager.getWellKnownChannel('general')],
        ])('is right when it changes during the lookup of %s', async (_name, lookUp) => {
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: false, isWellKnown: 'general', createdAt: AT, updatedAt: AT });
            const { started, release } = holdLookup(channelId);
            const lookup = lookUp();
            await started;
            await manager.muteChannel(channelId);
            release();

            expect(await lookup).toMatchObject({ channelId, isMuted: true });
            expect(manager.getAllChannels().map(({ isMuted }) => isMuted)).toEqual([true]);
        });

        it('comes from the record before the lookup when the channel is deleted meanwhile', async () => {
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: true, createdAt: AT, updatedAt: AT });
            const { started, release } = holdLookup(channelId);
            const lookup = manager.getChannel(channelId);
            await started;
            await backend.deleteChannel(channelId);
            release();

            expect(await lookup).toMatchObject({ channelId, isMuted: true });
        });

        it('follows the database at the next load, also for a channel whose lookup then fails', async () => {
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: false, createdAt: AT, updatedAt: AT });
            await manager.warmCache();
            await backend.muteChannel(channelId);
            held.set(channelId, () => Promise.reject(new Error('Unknown Channel')));
            await manager.warmCache();

            expect(manager.getAllChannels().map(({ isMuted }) => isMuted)).toEqual([true]);
        });

        it('keeps the cached setting of a channel that is no longer stored', async () => {
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: true, createdAt: AT, updatedAt: AT });
            await manager.warmCache();
            await backend.deleteChannel(channelId);
            await manager.warmCache();
            expect(manager.getAllChannels().map(({ isMuted }) => isMuted)).toEqual([true]);
        });
    });

    describe('shouldProcess, before any channel is loaded', () => {
        const ask = async (overrides: { isDM?: boolean, isMention?: boolean, isReplyToBot?: boolean } = {}) =>
            manager.shouldProcess(channelId, overrides.isDM ?? false, overrides.isMention ?? false, overrides.isReplyToBot ?? false);

        beforeEach(async () => {
            mockLogger.error.mockClear();
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: false, createdAt: AT, updatedAt: AT });
        });

        it('follows each mute and unmute', async () => {
            const answers = [await ask()];
            await manager.muteChannel(channelId);
            answers.push(await ask());
            await manager.unmuteChannel(channelId);
            answers.push(await ask());
            expect(answers).toEqual([true, false, true]);
        });

        it('processes a channel that is not stored', async () => {
            expect(await manager.shouldProcess(otherId, false, false, false)).toBe(true);
        });

        it.each(['isDM', 'isMention', 'isReplyToBot'] as const)('processes a muted channel for %s, also when the setting cannot be read', async (override) => {
            await manager.muteChannel(channelId);
            expect(await ask({ [override]: true })).toBe(true);
            spyOn(backend, 'isChannelMuted').mockRejectedValue(new Error('disk gone'));
            expect(await ask({ [override]: true })).toBe(true);
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        it('processes an ordinary message and logs when the setting cannot be read, also in a muted channel', async () => {
            await manager.muteChannel(channelId);
            const err = new Error('disk gone');
            spyOn(backend, 'isChannelMuted').mockRejectedValue(err);
            expect(await ask()).toBe(true);
            expect(mockLogger.error.mock.calls).toEqual([[{ err, channelId, msg: 'Cannot read the mute setting: processing the message as in a channel that is not muted' }]]);
        });
    });

    describe('processesOrdinaryMessages', () => {
        const parentId = otherId;
        const thread = { isThread: () => true, parentId };

        it.each([
            ['an unmuted channel', {}, true],
            ['a muted channel', { muted: [channelId] }, false],
            ['a channel that Discord knows, next to a muted one', { channel: { isThread: () => false, parentId }, muted: [parentId] }, true],
            ['a thread of an unmuted channel', { channel: thread }, true],
            ['a thread of a muted channel', { channel: thread, muted: [parentId] }, false],
            ['a muted thread of an unmuted channel', { channel: thread, muted: [channelId] }, false],
            ['a thread without a parent', { channel: { isThread: () => true, parentId: null } }, true],
            ['a muted direct channel', { muted: [channelId], isDM: true }, true],
        ] as [string, { channel?: object, muted?: ChannelId[], isDM?: boolean }, boolean][])('%s', async (_label, { channel, muted = [], isDM = false }, expected) => {
            for(const id of [channelId, parentId]) {
                // eslint-disable-next-line no-await-in-loop -- two writes to an in-memory database
                await backend.upsertChannel({ channelId: id, guildId: homeGuildId, isMuted: muted.includes(id), createdAt: AT, updatedAt: AT });
            }
            if(channel) {
                client.channels.cache.set(channelId, channel as unknown as Channel);
            }

            expect(await manager.processesOrdinaryMessages(channelId, isDM)).toBe(expected);
        });

        it('is true when the setting cannot be read, also for a muted channel', async () => {
            await backend.upsertChannel({ channelId, guildId: homeGuildId, isMuted: true, createdAt: AT, updatedAt: AT });
            spyOn(backend, 'isChannelMuted').mockRejectedValue(new Error('disk gone'));
            expect(await manager.processesOrdinaryMessages(channelId, false)).toBe(true);
        });
    });

    it('gives the id of the channel that holds a role, without a Discord lookup', async () => {
        await backend.assignWellKnownChannel(channelId, homeGuildId, 'perch-time');
        await backend.assignWellKnownChannel(otherId, homeGuildId, 'general');
        const fetch = spyOn(client.channels, 'fetch');

        expect(manager.wellKnownChannelId('perch-time')).toBe(channelId);
        expect(manager.wellKnownChannelId('general')).toBe(otherId);
        expect(manager.wellKnownChannelId('fallback')).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
    });

    describe('while the lookup of one channel hangs', () => {
        const slowId = createChannelId('777888999000111444');
        const mutedId = createChannelId('777888999000111555');

        beforeEach(async () => {
            for(const record of [
                { channelId, guildId: homeGuildId, isMuted: false },
                { channelId: slowId, guildId: homeGuildId, isMuted: false },
                { channelId: mutedId, guildId: homeGuildId, isMuted: true },
                { channelId: otherId, guildId: DM_SCOPE, isMuted: false },
            ]) {
                // eslint-disable-next-line no-await-in-loop -- writes to an in-memory database
                await backend.upsertChannel({ ...record, createdAt: AT, updatedAt: AT });
            }
        });

        it('lists the stored unmuted channels of the server and the direct ones, without a lookup', async () => {
            client.channels.cache.set(channelId, { id: channelId, name: 'garden' } as unknown as Channel);
            const fetch = spyOn(client.channels, 'fetch');

            const channels = await manager.getUnmutedChannels();

            expect(channels.map(channel => [channel.channelId, channel.guildId, channel.channelName, channel.isMuted])).toEqual([
                [channelId, homeGuildId, 'garden', false],
                [slowId, homeGuildId, 'Unknown', false],
                [otherId, DM_SCOPE, '@Unknown', false],
            ]);
            expect(fetch).not.toHaveBeenCalled();
        });

        it('knows the names of the channels that it has already found', async () => {
            const { started } = holdLookup(slowId);
            void manager.warmCache();
            await started;
            expect(manager.resolveChannelId('#general')).toBe(channelId);
            expect(manager.isReady()).toBe(false);
        });

        it('does not bring back a role that was moved during a later load', async () => {
            await manager.warmCache();
            await manager.markAsWellKnown(channelId, 'fallback');
            await manager.markAsWellKnown(slowId, 'general');
            const roles = () => manager.getAllChannels().filter(channel => channel.isWellKnown).map(channel => [channel.channelId, channel.isWellKnown]);
            const first = holdLookup(slowId);
            const second = holdLookup(mutedId);
            const warm = manager.warmCache();
            await first.started;
            expect(roles()).toEqual([[channelId, 'fallback'], [slowId, 'general']]);
            await manager.markAsWellKnown(channelId, 'general');
            first.release();
            await second.started;

            expect(roles()).toEqual([[channelId, 'general']]);
            second.release();
            await warm;
        });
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
            const { started, release } = holdLookup(channelId);

            const warm = manager.warmCache();
            await started;
            await manager.markAsWellKnown(otherId, 'general');
            release();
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

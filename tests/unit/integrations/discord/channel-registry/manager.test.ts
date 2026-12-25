import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ChannelType, Collection, type Channel, type Client } from 'discord.js';
import { writeChannel } from '../../../../helpers/channel-rows';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import { ChannelNotFoundByNameError, ItemNotFoundError } from '@/errors';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { StoredChannel } from '@/integrations/discord/channel-registry/types';
import { type ChannelId, createChannelId, createGuildId, createUserId, DM_SCOPE } from '@/integrations/discord/types';

const AT = '2026-01-01T00:00:00.000Z';
const NOW = '2026-01-02T00:00:00.000Z';
const HOME = createGuildId('500');
// Before the home server and the direct messages in every text order, so that only an explicit order puts it last.
const OTHER = createGuildId('100');
const garden = createChannelId('30');
const kitchen = createChannelId('40');
const alice = createChannelId('20');
const elsewhere = createChannelId('10');

/** A channel as the Discord client knows it: of the home server unless `parts` says otherwise. */
const discordChannel = (name: string | null, parts: Record<string, unknown> = {}): Channel => ({
    type:       ChannelType.GuildText,
    guildId:    HOME,
    name,
    isSendable: () => true,
    isThread:   () => false,
    isDMBased:  () => false,
    ...parts,
}) as unknown as Channel; // boundary cast: only the parts of a channel that the registry reads exist

const directChannel = (username: string | undefined): Channel =>
    discordChannel(null, { type: ChannelType.DM, guildId: undefined, isDMBased: () => true, recipientId: 'user-1', recipient: username === undefined ? null : { username } });

type Servers = Map<string, { available: boolean, channels: { cache: Collection<string, Channel> } }>;

/** The channels that the client knows. As in `discord.js`, those of a server are in the cache of that server too. */
class ClientChannels extends Map<string, Channel> {
    constructor(private readonly servers: Servers) {
        super();
    }

    override set(id: string, channel: Channel): this {
        if('guildId' in channel) {
            this.servers.get(channel.guildId)?.channels.cache.set(id, channel);
        }
        return super.set(id, channel);
    }
}

describe('ChannelRegistryManager', () => {
    let db: Database;
    let backend: ChannelRegistryBackend;
    let manager: ChannelRegistryManager;
    let cache: ClientChannels;
    let servers: Servers;
    let fetch: jest.Mock<(id: string) => Promise<Channel | null>>;

    beforeEach(() => {
        db = createTestDatabase();
        backend = new ChannelRegistryBackend(db, () => new Date(NOW));
        servers = new Map([HOME, OTHER].map(id => [id, { available: false, channels: { cache: new Collection() } }]));
        cache = new ClientChannels(servers);
        fetch = jest.fn(async () => null);
        // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
        const ws = new EventEmitter();
        manager = new ChannelRegistryManager({ backend, homeGuildId: HOME, client: { ws, channels: { cache, fetch }, guilds: { cache: servers } } as unknown as Client }); // boundary cast: only the parts of a client that the registry reads exist
        ws.emit('READY', { guilds: [{ id: HOME }, { id: OTHER }] });
        for(const server of servers.values()) {
            server.available = true;
        }
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
    });

    /** Stores a channel of the home server, unmuted and without a role unless `settings` says otherwise. */
    const store = (channelId: ChannelId, settings: Partial<StoredChannel> = {}): void => {
        writeChannel(db, { channelId, guildId: HOME, isMuted: false, createdAt: AT, updatedAt: AT, ...settings });
    };

    const rows = () => db.query('SELECT channel_id AS id, scope, is_muted AS muted FROM discord_channels ORDER BY channel_id').all();

    describe('getAllChannels', () => {
        test('lists the home server, then the direct messages, then other servers, each with its stored settings and its present name', () => {
            store(elsewhere, { guildId: OTHER });
            store(alice, { guildId: DM_SCOPE });
            store(kitchen, { isWellKnown: 'general' });
            store(garden, { isMuted: true });
            cache.set(elsewhere, discordChannel('garden', { guildId: OTHER }));
            cache.set(alice, directChannel('alice'));
            cache.set(kitchen, discordChannel('kitchen'));
            cache.set(garden, discordChannel('garden'));

            expect(manager.getAllChannels()).toEqual([
                { channelId: garden, guildId: HOME, channelName: 'garden', isMuted: true, isWellKnown: undefined, recipientId: undefined },
                { channelId: kitchen, guildId: HOME, channelName: 'kitchen', isMuted: false, isWellKnown: 'general', recipientId: undefined },
                { channelId: alice, guildId: DM_SCOPE, channelName: '@alice', isMuted: false, isWellKnown: undefined, recipientId: createUserId('user-1') },
                { channelId: elsewhere, guildId: OTHER, channelName: 'garden', isMuted: false, isWellKnown: undefined, recipientId: undefined },
            ]);
        });

        test('shows a role, a mute and a name that changed elsewhere at once', async () => {
            store(garden, { isWellKnown: 'general' });
            store(kitchen);
            cache.set(garden, discordChannel('garden'));
            cache.set(kitchen, discordChannel('kitchen'));
            const seen = () => manager.getAllChannels().map(({ channelName, isMuted, isWellKnown }) => [channelName, isMuted, isWellKnown]);
            expect(seen()).toEqual([['garden', false, 'general'], ['kitchen', false, undefined]]);

            await backend.assignWellKnownChannel(kitchen, HOME, 'general');
            backend.setMuted(garden, true);
            cache.set(garden, discordChannel('roses'));
            expect(seen()).toEqual([['roses', true, undefined], ['kitchen', false, 'general']]);
        });

        test('leaves out a channel that its server no longer has, although the client keeps it', () => {
            store(garden);
            store(elsewhere, { guildId: OTHER });
            cache.set(garden, discordChannel('garden'));
            cache.set(elsewhere, discordChannel('general', { guildId: OTHER }));
            expect(manager.getAllChannels().map(({ channelId }) => channelId)).toEqual([garden, elsewhere]);

            servers.get(OTHER)!.channels.cache.delete(elsewhere);
            expect(cache.has(elsewhere)).toBe(true);
            expect(manager.getAllChannels().map(({ channelId }) => channelId)).toEqual([garden]);
        });
    });

    test('getUnmutedChannels leaves out the muted channels', async () => {
        store(garden, { isMuted: true });
        store(kitchen);
        cache.set(garden, discordChannel('garden'));
        cache.set(kitchen, discordChannel('kitchen'));

        const channels = await manager.getUnmutedChannels();
        expect(channels.map(({ channelName }) => channelName)).toEqual(['kitchen']);
    });

    test('getChannelsToSearch has every unmuted channel of the home server and of the direct messages, but another server only while the client knows it', () => {
        const left = createChannelId('11');
        const muted = createChannelId('12');
        store(elsewhere, { guildId: OTHER });
        store(left, { guildId: OTHER });
        store(muted, { isMuted: true });
        store(alice, { guildId: DM_SCOPE });
        store(garden);
        store(kitchen);
        cache.set(elsewhere, discordChannel('general', { guildId: OTHER }));
        cache.set(muted, discordChannel('muted'));
        cache.set(kitchen, discordChannel('kitchen'));

        expect(manager.getChannelsToSearch().map(({ channelId, channelName }) => [channelId, channelName])).toEqual([
            [garden, 'Unknown'], [kitchen, 'kitchen'], [alice, '@Unknown'], [elsewhere, 'general'],
        ]);
    });

    test.each([
        ['has a channel that the client does not know while its server is not available', false, [elsewhere]],
        ['leaves out a channel that its available server no longer has', true, []],
    ])('getChannelsToSearch %s', (_what, available, expected) => {
        store(elsewhere, { guildId: OTHER });
        servers.get(OTHER)!.available = available;
        expect(manager.getChannelsToSearch().map(({ channelId }) => channelId)).toEqual(expected);
    });

    test('channelIdsInScope has the stored channels of one server, whether or not the client still knows them', () => {
        store(kitchen, { guildId: OTHER });
        store(elsewhere, { guildId: OTHER });
        store(garden);
        expect(manager.channelIdsInScope(OTHER)).toEqual([elsewhere, kitchen]);
    });

    describe('channelName', () => {
        test.each([
            ['a server channel', discordChannel('garden'), 'garden'],
            ['a direct message', directChannel('alice'), '@alice'],
            ['a direct message whose user is not known', directChannel(undefined), '@Unknown'],
            ['a channel without a name', discordChannel(null), 'Unknown'],
        ])('names %s, stored or not', (_what, channel, expected) => {
            cache.set(garden, channel);
            expect(manager.channelName(garden)).toBe(expected);
        });

        test('is undefined for a channel that the client does not know', () => {
            store(garden);
            expect(manager.channelName(garden)).toBeUndefined();
        });
    });

    describe('resolveChannelId', () => {
        test('finds a name in the home server before the same name in another one', () => {
            store(elsewhere, { guildId: OTHER });
            store(garden);
            cache.set(elsewhere, discordChannel('general', { guildId: OTHER }));
            cache.set(garden, discordChannel('general'));
            expect(manager.resolveChannelId('#general')).toBe(garden);
        });

        test('finds a muted channel, and a direct message by its user', () => {
            store(garden, { isMuted: true });
            store(alice, { guildId: DM_SCOPE });
            cache.set(garden, discordChannel('garden'));
            cache.set(alice, directChannel('alice'));
            expect(manager.resolveChannelId('#garden')).toBe(garden);
            expect(manager.resolveChannelId('#@alice')).toBe(alice);
        });

        test.each(['gard', 'Garden', ''])('refuses the name %p, which no channel has exactly', (name) => {
            store(garden);
            cache.set(garden, discordChannel('garden'));
            expect(() => manager.resolveChannelId(`#${name}`)).toThrow(new ChannelNotFoundByNameError(name));
        });

        test.each(['1451694737026449581', '123abc', '123#abc'])('takes %p, which does not begin with #, as an id', (id) => {
            expect(manager.resolveChannelId(id)).toBe(createChannelId(id));
        });

        test('refuses an empty id', () => {
            expect(() => manager.resolveChannelId('')).toThrow('Channel ID cannot be empty');
        });
    });

    test('gives the id of the channel that holds a role, also when Discord does not know it', () => {
        store(garden, { isWellKnown: 'perch-time' });
        store(kitchen, { isWellKnown: 'general' });
        expect(manager.wellKnownChannelId('perch-time')).toBe(garden);
        expect(manager.wellKnownChannelId('general')).toBe(kitchen);
        expect(manager.wellKnownChannelId('fallback')).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
    });

    describe('shouldProcess', () => {
        const ask = async (overrides: { isDM?: boolean, isMention?: boolean, isReplyToBot?: boolean } = {}) =>
            manager.shouldProcess(garden, overrides.isDM ?? false, overrides.isMention ?? false, overrides.isReplyToBot ?? false);

        test('follows each mute and unmute', async () => {
            store(garden);
            const answers = [await ask()];
            await manager.muteChannel(garden);
            answers.push(await ask());
            await manager.unmuteChannel(garden);
            answers.push(await ask());
            expect(answers).toEqual([true, false, true]);
        });

        test('processes a channel that is not stored', async () => {
            expect(await ask()).toBe(true);
        });

        test.each(['isDM', 'isMention', 'isReplyToBot'] as const)('processes a muted channel for %s, without reading the setting', async (override) => {
            store(garden, { isMuted: true });
            const read = spyOn(backend, 'isChannelMuted');
            expect(await ask({ [override]: true })).toBe(true);
            expect(read).not.toHaveBeenCalled();
        });

        test('processes an ordinary message and logs when the setting cannot be read, also in a muted channel', async () => {
            store(garden, { isMuted: true });
            const err = new Error('disk gone');
            spyOn(backend, 'isChannelMuted').mockImplementation(() => {
                throw err;
            });
            expect(await ask()).toBe(true);
            expect(mockLogger.error.mock.calls).toEqual([[{ err, channelId: garden, msg: 'Cannot read the mute setting: processing the message as in a channel that is not muted' }]]);
        });
    });

    describe('processesOrdinaryMessages', () => {
        const thread = { isThread: () => true, parentId: kitchen };

        test.each([
            ['an unmuted channel', {}, true],
            ['a muted channel', { muted: [garden] }, false],
            ['a channel that Discord knows, next to a muted one', { channel: { isThread: () => false, parentId: kitchen }, muted: [kitchen] }, true],
            ['a thread of an unmuted channel', { channel: thread }, true],
            ['a thread of a muted channel', { channel: thread, muted: [kitchen] }, false],
            ['a muted thread of an unmuted channel', { channel: thread, muted: [garden] }, false],
            ['a thread without a parent', { channel: { isThread: () => true, parentId: null } }, true],
            ['a muted direct channel', { muted: [garden], isDM: true }, true],
        ] as [string, { channel?: Record<string, unknown>, muted?: ChannelId[], isDM?: boolean }, boolean][])('%s', async (_label, { channel, muted = [], isDM = false }, expected) => {
            for(const id of [garden, kitchen]) {
                store(id, { isMuted: muted.includes(id) });
            }
            if(channel) {
                cache.set(garden, discordChannel('roses', channel));
            }
            expect(await manager.processesOrdinaryMessages(garden, isDM)).toBe(expected);
        });

        test('is true when the setting cannot be read, also for a muted channel', async () => {
            store(garden, { isMuted: true });
            spyOn(backend, 'isChannelMuted').mockImplementation(() => {
                throw new Error('disk gone');
            });
            expect(await manager.processesOrdinaryMessages(garden, false)).toBe(true);
        });
    });

    describe('mute settings', () => {
        test.each([
            ['server', discordChannel('garden', { guildId: OTHER }), OTHER],
            ['direct', directChannel('alice'), DM_SCOPE],
        ])('a first mute of a new %s channel, which is not stored yet, stores it, and storing it later keeps the mute', async (_kind, channel, scope) => {
            cache.set(garden, channel);
            await manager.muteChannel(garden);
            expect(rows()).toEqual([{ id: garden, scope, muted: 1 }]);

            expect(manager.storeChannels(scope, [garden])).toBe(0);
            expect(rows()).toEqual([{ id: garden, scope, muted: 1 }]);
        });

        test.each([
            ['the client does not know', undefined],
            ['is a thread', discordChannel('roses', { isThread: () => true })],
            ['takes no messages', discordChannel('plants', { isSendable: () => false })],
        ])('refuses to mute an unstored channel that %s', async (_what, channel) => {
            if(channel) {
                cache.set(garden, channel);
            }
            await expect(manager.muteChannel(garden)).rejects.toEqual(new ItemNotFoundError(garden));
            expect(rows()).toEqual([]);
        });

        test('mutes a stored channel that the client does not know', async () => {
            store(garden);
            await manager.muteChannel(garden);
            expect(backend.isChannelMuted(garden)).toBe(true);
        });

        test('refuses to unmute a channel that is not stored', async () => {
            await expect(manager.unmuteChannel(garden)).rejects.toEqual(new ItemNotFoundError(garden));
        });

        test.each([
            ['that the client does not know, in the home server', undefined, HOME],
            ['of another server', discordChannel('garden', { guildId: OTHER }), OTHER],
            ['of direct messages', directChannel('alice'), DM_SCOPE],
        ])('ensureMuted mutes an unstored channel %s', (_what, channel, scope) => {
            if(channel) {
                cache.set(garden, channel);
            }
            manager.ensureMuted(garden);
            expect(rows()).toEqual([{ id: garden, scope, muted: 1 }]);
        });

        test('ensureMuted mutes a stored channel', () => {
            store(garden);
            manager.ensureMuted(garden);
            expect(rows()).toEqual([{ id: garden, scope: HOME, muted: 1 }]);
        });
    });

    test('deleteChannel forgets one channel', () => {
        store(garden);
        store(kitchen);
        manager.deleteChannel(garden);
        expect(rows()).toEqual([{ id: kitchen, scope: HOME, muted: 0 }]);
    });

    describe('lookUpDirectChannels', () => {
        test('looks up only the direct messages that the client does not know, and a failed lookup does not stop the others', async () => {
            const [bob, carol] = [createChannelId('21'), createChannelId('22')];
            for(const id of [alice, bob, carol]) {
                store(id, { guildId: DM_SCOPE });
            }
            store(garden);
            cache.set(alice, directChannel('alice'));
            const err = new Error('Unknown Channel');
            fetch.mockImplementation(async (id) => {
                if(id === bob) {
                    throw err;
                }
                const channel = directChannel('carol');
                cache.set(id, channel);
                return channel;
            });

            manager.lookUpDirectChannels();
            flushMicrotasks();

            expect(fetch.mock.calls).toEqual([[bob], [carol]]);
            expect(manager.getAllChannels().map(({ channelName }) => channelName)).toEqual(['@alice', '@carol']);
            expect(mockLogger.warn.mock.calls).toEqual([[{ err, channelId: bob, msg: 'Cannot look up a direct-message channel: it has no name until the next message in it' }]]);
        });

        test('looks up at most five channels at a time, and all in the end', () => {
            const direct = ['21', '22', '23', '24', '25', '26'].map(id => createChannelId(id));
            for(const id of direct) {
                store(id, { guildId: DM_SCOPE });
            }
            const lookup = Promise.withResolvers<null>();
            fetch.mockReturnValue(lookup.promise);

            manager.lookUpDirectChannels();
            flushMicrotasks();
            expect(fetch.mock.calls.flat()).toEqual(direct.slice(0, 5));

            lookup.resolve(null);
            flushMicrotasks();
            expect(fetch.mock.calls.flat()).toEqual(direct);
        });

        test('logs when the channels cannot be read', () => {
            const err = new Error('disk gone');
            spyOn(backend, 'channelIdsInScope').mockImplementation(() => {
                throw err;
            });
            manager.lookUpDirectChannels();
            expect(mockLogger.error.mock.calls).toEqual([[{ err, msg: 'Cannot read the stored direct-message channels: those that Discord has not told us about have no name' }]]);
        });

        test('getDirectChannels waits for the lookups that run, and lists the direct messages only', async () => {
            store(alice, { guildId: DM_SCOPE, isMuted: true });
            store(garden);
            cache.set(garden, discordChannel('garden'));
            const lookup = Promise.withResolvers<null>();
            fetch.mockReturnValue(lookup.promise);
            manager.lookUpDirectChannels();
            const listed = manager.getChannelsByScope(DM_SCOPE);
            flushMicrotasks();
            cache.set(alice, directChannel('alice'));
            // The setting of the end counts, not that of the call.
            backend.setMuted(alice, false);
            lookup.resolve(null);

            expect(await listed).toEqual([
                { channelId: alice, guildId: DM_SCOPE, channelName: '@alice', isMuted: false, isWellKnown: undefined, recipientId: createUserId('user-1') },
            ]);
        });

        test('getDirectChannels works before any lookup', async () => {
            store(alice, { guildId: DM_SCOPE });
            cache.set(alice, directChannel('alice'));
            const channels = await manager.getChannelsByScope(DM_SCOPE);
            expect(channels.map(({ channelName }) => channelName)).toEqual(['@alice']);
        });
    });
});

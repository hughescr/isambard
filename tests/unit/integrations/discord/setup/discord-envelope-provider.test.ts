/**
 * Behavioural tests for discord-envelope-provider.ts (P9): the channel-list builder lifted from
 * coordinator-setup.ts, and per-message name resolution.
 */
import { describe, expect, it, mock } from 'bun:test';
import type { Client } from 'discord.js';
import { mockLogger } from '../../../../setup';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { ChannelMetadata } from '@/integrations/discord/channel-registry/types';
import {
    channelListProvider,
    resolveNames
} from '@/integrations/discord/setup/discord-envelope-provider';
import { DM_SCOPE, createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';

function makeRegistry(overrides: Partial<ChannelRegistryManager> = {}): ChannelRegistryManager {
    return {
        getUnmutedChannels: mock(() => Promise.resolve([])),
        channelName:        mock(() => undefined),
        ...overrides,
    } as unknown as ChannelRegistryManager;
}

function makeClient(guildNames: Record<string, string> = {}): Client {
    return {
        guilds: {
            cache: {
                get: mock((id: string) => (guildNames[id] ? { name: guildNames[id] } : undefined)),
            },
        },
    } as unknown as Client;
}

function makeChannel(overrides: Partial<ChannelMetadata> = {}): ChannelMetadata {
    return {
        channelId:   createChannelId('chan-1'),
        guildId:     createGuildId('111222333444555666'),
        channelName: 'general',
        isMuted:     false,
        ...overrides,
    };
}

function makeContext(overrides: Partial<DiscordMessageContext> = {}): DiscordMessageContext {
    return {
        guildId:   createGuildId('111222333444555666'),
        channelId: createChannelId('chan-1'),
        userId:    createUserId('user-1'),
        username:  'craig',
        messageId: 'msg-1',
        content:   'hello',
        timestamp: new Date(0).toISOString(),
        botUserId: createUserId('bot-1'),
        ...overrides,
    };
}

describe('channelListProvider', () => {
    it('formats unmuted channels only, with a guild suffix and a well-known annotation', async () => {
        const registry = makeRegistry({
            getUnmutedChannels: mock(() => Promise.resolve([
                makeChannel({ channelId: createChannelId('c1'), guildId: createGuildId('222333444555666777'), channelName: 'general' }),
                makeChannel({
                    channelId: createChannelId('c2'), guildId: createGuildId('222333444555666777'), channelName: 'catch-up', isWellKnown: 'catch-up',
                }),
                makeChannel({ channelId: createChannelId('c3'), guildId: DM_SCOPE, channelName: 'DM with Bob' }),
            ])),
        });
        const client = makeClient({ '222333444555666777': 'My Guild' });

        const list = await channelListProvider(registry, client)();

        expect(list).toEqual([
            'general (My Guild)',
            'catch-up (My Guild) [well-known: catch-up]',
            'DM with Bob',
        ]);
        expect(client.guilds.cache.get).toHaveBeenCalledTimes(2);
        expect(client.guilds.cache.get).not.toHaveBeenCalledWith('DM');
    });

    it('says so when the list cannot be read, and logs why', async () => {
        const err = new Error('disk I/O error');
        mockLogger.error.mockClear();
        const registry = makeRegistry({ getUnmutedChannels: mock(() => Promise.reject(err)) });

        await expect(channelListProvider(registry, makeClient())()).resolves.toEqual(['(the list of channels cannot be read at the moment)']);

        expect(mockLogger.error.mock.calls).toEqual([[{ err, msg: 'Cannot read the list of channels: Izzy is told so instead' }]]);
    });

    it('omits the guild suffix when the client has no cached guild for that id', async () => {
        const registry = makeRegistry({
            getUnmutedChannels: mock(() => Promise.resolve([makeChannel({ guildId: createGuildId('333444555666777888') })])),
        });
        const client = makeClient();

        const list = await channelListProvider(registry, client)();

        expect(list).toEqual(['general']);
    });
});

describe('resolveNames', () => {
    it('resolves channel name from the registry and guild name from the client for a guild message', async () => {
        const registry = makeRegistry({ channelName: mock(() => 'general') });
        const client = makeClient({ '222333444555666777': 'My Guild' });

        const names = await resolveNames(registry, client)(makeContext({ guildId: createGuildId('222333444555666777') }));

        expect(names).toEqual({
            channelName: 'general', guildName: 'My Guild', authorName: 'craig', isDM: false,
        });
    });

    it('reports isDM and skips guild lookup when the context guildId is the DM sentinel', async () => {
        const registry = makeRegistry({ channelName: mock(() => 'DM with Bob') });
        const client = makeClient();

        const names = await resolveNames(registry, client)(makeContext({ guildId: DM_SCOPE }));

        expect(names).toEqual({
            channelName: 'DM with Bob', guildName: undefined, authorName: 'craig', isDM: true,
        });
        expect(client.guilds.cache.get).not.toHaveBeenCalled();
    });

    it('falls back to the raw channel id and the userId when the registry has no record and no username', async () => {
        const registry = makeRegistry();
        const client = makeClient();

        const names = await resolveNames(registry, client)(makeContext({ channelId: createChannelId('chan-unknown'), username: undefined }));

        expect(names.channelName).toBe('chan-unknown');
        expect(names.authorName).toBe('user-1');
    });
});

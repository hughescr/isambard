import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import type { Channel, Client } from 'discord.js';
import type { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { ChannelMetadata, ChannelStorageRecord } from '@/integrations/discord/channel-registry/types';
import { DM_SCOPE, createChannelId, createGuildId, type ChannelScope } from '@/integrations/discord/types';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function deferred<T>() {
    let finish!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        finish = resolve;
    });
    return { promise, resolve: finish };
}

describe('ChannelRegistryManager mutation contracts', () => {
    const homeGuildId = createGuildId('111222333444555666');
    const channelId = createChannelId('channel');
    let backend: ChannelRegistryBackend;
    let client: Client;
    let manager: ChannelRegistryManager;

    const record = (overrides: Partial<ChannelStorageRecord> = {}): ChannelStorageRecord => ({
        channelId,
        guildId:   homeGuildId,
        isMuted:   false,
        createdAt: '2024-01-02T03:04:05.000Z',
        updatedAt: '2025-02-03T04:05:06.000Z',
        ...overrides,
    });
    const metadata = (overrides: Partial<ChannelMetadata> = {}): ChannelMetadata => ({
        channelId,
        guildId:      homeGuildId,
        channelName:  'general',
        isMuted:      false,
        discoveredAt: '2024-01-02T03:04:05.000Z',
        lastSeenAt:   '2025-01-01T00:00:00.000Z',
        updatedAt:    '2025-02-03T04:05:06.000Z',
        ...overrides,
    });

    beforeEach(() => {
        backend = {
            getAllChannels:          mock(() => Promise.resolve([])),
            getChannel:              mock(() => Promise.resolve(null)),
            upsertChannel:           mock(() => Promise.resolve()),
            refreshChannelMetadata:  mock((input: Parameters<ChannelRegistryBackend['refreshChannelMetadata']>[0]) => Promise.resolve(input)),
            getAllWellKnownChannels: mock(() => Promise.resolve([])),
            deleteChannel:           mock(() => Promise.resolve()),
            getChannelsByScope:      mock(() => Promise.resolve([])),
            getWellKnownChannel:     mock(() => Promise.resolve(null)),
            muteChannel:             mock(() => Promise.resolve()),
            unmuteChannel:           mock(() => Promise.resolve()),
            markAsWellKnown:         mock(() => Promise.resolve()),
            unmarkAsWellKnown:       mock(() => Promise.resolve()),
        } as unknown as ChannelRegistryBackend;
        client = {
            channels: {
                cache: new Map(),
                fetch: mock(() => Promise.resolve({ id: channelId, name: 'general' } as unknown as Channel)),
            },
        } as unknown as Client;
        manager = new ChannelRegistryManager({ backend, homeGuildId, client });
    });

    test('restart callbacks retain their registration order', async () => {
        const calls: string[] = [];
        manager.onReady(() => {
            calls.push('first');
        });
        manager.onReady(() => {
            calls.push('second');
        });
        manager.stop();

        await manager.warmCache();
        await drainMicrotasks();

        expect(calls).toEqual(['first', 'second']);
    });

    test('offReady removes only the selected middle callback', async () => {
        const calls: string[] = [];
        const first = () => {
            calls.push('first');
        };
        const removed = () => {
            calls.push('removed');
        };
        const third = () => {
            calls.push('third');
        };
        manager.onReady(first);
        manager.onReady(removed);
        manager.onReady(third);
        manager.offReady(removed);
        manager.stop();

        await manager.warmCache();
        await drainMicrotasks();

        expect(calls).toEqual(['first', 'third']);
    });

    test.each([
        ['upsert', (gate: ReturnType<typeof deferred<void>>) => {
            backend.refreshChannelMetadata = mock(input => gate.promise.then(() => input));
            return manager.upsertChannel(metadata());
        }],
        ['delete', (gate: ReturnType<typeof deferred<void>>) => {
            backend.deleteChannel = mock(() => gate.promise);
            return manager.deleteChannel(channelId);
        }],
        ['mark well known', (gate: ReturnType<typeof deferred<void>>) => {
            backend.markAsWellKnown = mock(() => gate.promise);
            return manager.markAsWellKnown(channelId, 'general');
        }],
    ])('%s resolves only after its backend write', async (_name, start) => {
        const gate = deferred<void>();
        let completed = false;
        const operation = start(gate).then(() => {
            completed = true;
            return undefined;
        });
        await drainMicrotasks();
        try {
            expect(completed).toBe(false);
        } finally {
            gate.resolve();
            await operation;
        }
    });

    test.each([
        ['', '@Unknown'],
        ['prefix DM - alice', '@prefix DM - alice'],
        ['DMalice', '@DMalice'],
        ['DM - alice', '@alice'],
        ['DM -alice', '@DM -alice'],
        ['DMbob', '@DMbob'],
        ['prefix @alice', '@prefix @alice'],
    ])('normalizes a DM name %p as %p', async (name, expected) => {
        backend.getChannel = mock(() => Promise.resolve(record({ guildId: DM_SCOPE })));
        client.channels.fetch = mock(() => Promise.resolve({ id: channelId, name } as unknown as Channel));

        const result = await manager.getChannel(channelId);

        expect(result?.channelName).toBe(expected);
    });

    test('hydrates provenance timestamps from creation time and the fetch window', async () => {
        backend.getChannel = mock(() => Promise.resolve(record()));
        const before = new Date().toISOString();

        const result = await manager.getChannel(channelId);
        const after = new Date().toISOString();

        expect(result?.discoveredAt).toBe('2024-01-02T03:04:05.000Z');
        const lastSeenAt = result?.lastSeenAt;
        if(lastSeenAt === undefined) {
            throw new Error('Hydrated channel did not have lastSeenAt');
        }
        expect(lastSeenAt >= before).toBe(true);
        expect(lastSeenAt <= after).toBe(true);
        expect(lastSeenAt).not.toBe('2025-02-03T04:05:06.000Z');
    });

    test('getChannel does not complete before an uncached Discord fetch', async () => {
        const fetchGate = deferred<Channel | null>();
        backend.getChannel = mock(() => Promise.resolve(record()));
        client.channels.fetch = mock(() => fetchGate.promise);
        let completed = false;
        const operation = manager.getChannel(channelId).then((result) => {
            completed = true;
            return result;
        });
        await drainMicrotasks();
        try {
            expect(completed).toBe(false);
        } finally {
            fetchGate.resolve({ id: channelId, name: 'general' } as unknown as Channel);
            await operation;
        }
    });

    test('getChannelsByScope returns warmed-cache channels in cache insertion order', async () => {
        const first = record({ channelId: createChannelId('order-1') });
        const second = record({ channelId: createChannelId('order-2') });
        const third = record({ channelId: createChannelId('order-3') });
        backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
            scope === homeGuildId ? [first, second, third] : []
        ));

        await manager.warmCache();
        const results = await manager.getChannelsByScope(homeGuildId);

        // Reversed (3, 2, 1) if the warmed-cache loop iterates the cache backwards
        // or accumulates matches with unshift instead of push.
        expect(results.map(channel => channel.channelId))
            .toEqual([first.channelId, second.channelId, third.channelId]);
    });

    test('getUnmutedChannels returns warmed-cache channels in cache insertion order', async () => {
        const first = record({ channelId: createChannelId('unmuted-1') });
        const muted = record({ channelId: createChannelId('muted'), isMuted: true });
        const second = record({ channelId: createChannelId('unmuted-2') });
        const third = record({ channelId: createChannelId('unmuted-3') });
        backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
            scope === homeGuildId ? [first, muted, second, third] : []
        ));

        await manager.warmCache();
        const results = await manager.getUnmutedChannels();

        // Reversed (3, 2, 1) if the warmed-cache loop iterates the cache backwards
        // or accumulates matches with unshift instead of push.
        expect(results.map(channel => channel.channelId))
            .toEqual([first.channelId, second.channelId, third.channelId]);
    });

    test('invalidating one well-known channel leaves the other roles cached', async () => {
        const generalId = createChannelId('general-channel');
        const catchUpId = createChannelId('catch-up-channel');
        backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
            scope === homeGuildId ? [record({ channelId: generalId }), record({ channelId: catchUpId })] : []
        ));
        backend.getAllWellKnownChannels = mock(() => Promise.resolve([
            record({ channelId: generalId, isWellKnown: 'general' }),
            record({ channelId: catchUpId, isWellKnown: 'catch-up' }),
        ]));
        client.channels.fetch = mock(async (id: string) => ({ id, name: id } as unknown as Channel));
        await manager.warmCache();

        manager.invalidateCache(generalId);

        const catchUp = await manager.getWellKnownChannel('catch-up');
        expect(catchUp?.channelId).toBe(catchUpId);
        expect(backend.getWellKnownChannel).not.toHaveBeenCalled();
    });

    describe('cached mute and role updates', () => {
        const NOW = '2031-03-04T05:06:07.089Z';

        beforeEach(() => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(NOW));
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test('muting an already-muted cached channel keeps it muted', async () => {
            backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
                scope === homeGuildId ? [record({ isMuted: true })] : []
            ));
            await manager.warmCache();

            await manager.muteChannel(channelId);

            expect(manager.getAllChannels()[0]?.isMuted).toBe(true);
        });

        test.each([
            ['muteChannel', (): Promise<void> => manager.muteChannel(channelId)],
            ['unmuteChannel', (): Promise<void> => manager.unmuteChannel(channelId)],
            ['unmarkAsWellKnown', (): Promise<void> => manager.unmarkAsWellKnown(channelId)],
        ])('%s stamps the cached channel with the current ISO time', async (_name, act) => {
            backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
                scope === homeGuildId ? [record()] : []
            ));
            await manager.warmCache();
            expect(manager.getAllChannels()[0]?.updatedAt).toBe('2025-02-03T04:05:06.000Z');

            await act();

            expect(manager.getAllChannels()[0]?.updatedAt).toBe(NOW);
        });
    });

    test('warms home-guild channels before direct-message channels', async () => {
        const guildRecord = record({ channelId: createChannelId('guild-channel') });
        const dmRecord = record({ channelId: createChannelId('dm-channel'), guildId: DM_SCOPE });
        const fetched: string[] = [];
        backend.getChannelsByScope = mock((scope: ChannelScope) => Promise.resolve(
            scope === homeGuildId ? [guildRecord] : [dmRecord]
        ));
        client.channels.fetch = mock(async (id) => {
            fetched.push(id);
            return { id, name: id } as unknown as Channel;
        });

        await manager.warmCache();

        expect(fetched).toEqual([guildRecord.channelId, dmRecord.channelId]);
    });
});

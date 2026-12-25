/**
 * What the registry stores of the channels that Discord reports. The client is the real one of
 * `discord.js`, without a connection: what it keeps after a new session is its own behaviour, which
 * a fake would have to guess.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { ChannelType, Client, Status, type Message } from 'discord.js';
import { writeChannel } from '../../../../helpers/channel-rows';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import { ChannelRegistryBackend } from '@/integrations/discord/channel-registry/backend';
import { discoverAllChannels, setupChannelEventHandlers } from '@/integrations/discord/channel-registry/discovery';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import { createMessageHandler, dispatchAdmittedMessage } from '@/integrations/discord/handlers';
import { createIngressGate } from '@/integrations/discord/ingress-gate';
import type { MessageCoordinator } from '@/integrations/discord/message-coordinator';
import { createChannelId, createGuildId, createUserId, DM_SCOPE } from '@/integrations/discord/types';

const AT = '2026-01-01T00:00:00.000Z';
const HOME = createGuildId('500');
const OTHER = createGuildId('600');

/** A channel as Discord sends it: one that takes messages unless `type` says otherwise. */
const channel = (id: string, name = `channel-${id}`, type = ChannelType.GuildText) => ({ id, name, type });

describe('channel discovery', () => {
    let db: Database;
    let client: Client;
    let manager: ChannelRegistryManager;

    beforeEach(() => {
        db = createTestDatabase();
        client = new Client({ intents: [] });
        manager = new ChannelRegistryManager({ backend: new ChannelRegistryBackend(db), homeGuildId: HOME, client });
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
    });

    afterEach(async () => {
        // Stops the timers that clean its caches.
        await client.destroy();
        db.close();
        jest.restoreAllMocks();
    });

    const rows = () => db.query('SELECT channel_id AS id, scope, is_muted AS muted, well_known AS role FROM discord_channels ORDER BY channel_id').all();
    /** The channels that Izzy can name, with their ids. */
    const named = () => manager.getAllChannels().map(({ channelId, channelName }) => [channelId, channelName]);

    /** The client receives one packet of the gateway, first its listeners and then its own handler, as in `WebSocketManager`. */
    function receive(t: string, d: object): void {
        client.ws.emit(t, d, 0);
        const { ws } = client as unknown as { ws: { handlePacket: (packet: object, shard: object) => void } }; // boundary cast: the method is private, and there is no public way in without a connection
        ws.handlePacket({ t, d }, { id: 0, checkReady: () => undefined });
    }

    /** Discord starts a session, and names the servers that Izzy is in. */
    function startSession(...guildIds: string[]): void {
        receive('READY', { user: { id: '9', username: 'izzy' }, application: { id: '9', flags: 0 }, guilds: guildIds.map(id => ({ id, unavailable: true })) });
    }

    /** Discord sends a server with all its channels. */
    function sendServer(id: string, channels: object[], threads: object[] = []): void {
        receive('GUILD_CREATE', { id, name: `server-${id}`, unavailable: false, channels, threads });
    }

    describe('discoverAllChannels', () => {
        test('stores at once the new channels of every server that take messages, but no thread, and changes no setting of a stored one', () => {
            writeChannel(db, { channelId: createChannelId('1'), guildId: HOME, isMuted: true, isWellKnown: 'general', createdAt: AT, updatedAt: AT });
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1'), channel('2', 'plants', ChannelType.GuildCategory), channel('3')], [{ ...channel('5', 'roses', ChannelType.PublicThread), parent_id: '1' }]);
            sendServer(OTHER, [channel('4')]);

            discoverAllChannels(client, manager);

            expect(rows()).toEqual([
                { id: '1', scope: HOME, muted: 1, role: 'general' },
                { id: '3', scope: HOME, muted: 0, role: null },
                { id: '4', scope: OTHER, muted: 0, role: null },
            ]);
            expect(mockLogger.info.mock.calls).toEqual([
                [{ guildId: HOME, found: 2, added: 1, msg: 'Channel discovery completed for a server: 2 channels, 1 of them new' }],
                [{ guildId: OTHER, found: 1, added: 1, msg: 'Channel discovery completed for a server: 1 channels, 1 of them new' }],
            ]);
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        test('logs a server whose channels cannot be stored, and goes on with the others', () => {
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1')]);
            sendServer(OTHER, [channel('4')]);
            const err = new Error('database is locked');
            spyOn(manager, 'storeChannels').mockImplementationOnce(() => {
                throw err;
            });

            discoverAllChannels(client, manager);

            expect(rows()).toEqual([{ id: '4', scope: OTHER, muted: 0, role: null }]);
            expect(mockLogger.error.mock.calls).toEqual([[{ err, guildId: HOME, msg: 'Channel discovery failed for a server: its new channels are not in the list of channels' }]]);
        });
    });

    describe('names while the start is under way', () => {
        test('a name does not lead to a server that only an earlier session listed', () => {
            startSession(HOME, OTHER);
            sendServer(OTHER, [channel('4', 'garden')]);
            startSession(HOME);
            sendServer(HOME, [channel('1', 'kitchen')]);
            discoverAllChannels(client, manager);

            expect(named()).toEqual([['1', 'kitchen']]);
            expect(() => manager.resolveChannelId('#garden')).toThrow('Channel not found: garden');
        });

        test.each([['is stored', false], ['cannot be stored', true]])('a name that only another server has is refused until the home server is there, whose channel it then means, also when that one %s', (_how, isStoreBroken) => {
            startSession(HOME, OTHER);
            sendServer(OTHER, [channel('4', 'garden')]);
            client.ws.status = Status.Ready;
            discoverAllChannels(client, manager);
            setupChannelEventHandlers(client, manager);
            expect(() => manager.resolveChannelId('#garden')).toThrow('Discord has not sent the home server yet, so the name #garden can mean a wrong channel: give the channel ID instead');
            expect(manager.resolveChannelId('4')).toBe(createChannelId('4'));

            if(isStoreBroken) {
                spyOn(manager, 'storeChannels').mockImplementation(() => {
                    throw new Error('database is locked');
                });
            }
            sendServer(HOME, [channel('2', 'garden', ChannelType.GuildCategory), channel('1', 'garden')], [{ ...channel('5', 'roses', ChannelType.PublicThread), parent_id: '1' }]);
            expect(manager.resolveChannelId('#garden')).toBe(createChannelId('1'));
            expect(() => manager.resolveChannelId('#roses')).toThrow('Channel not found: roses');
        });

        test('while the home server is not available, a name still means its channel, and one that only another server has is refused', () => {
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden')]);
            sendServer(OTHER, [channel('3', 'garden'), channel('4', 'attic')]);
            discoverAllChannels(client, manager);
            expect(manager.resolveChannelId('#attic')).toBe(createChannelId('4'));

            receive('GUILD_DELETE', { id: HOME, unavailable: true });
            expect(manager.resolveChannelId('#garden')).toBe(createChannelId('1'));
            expect(() => manager.resolveChannelId('#attic')).toThrow('Discord has not sent the home server yet');
        });
    });

    describe('setupChannelEventHandlers', () => {
        beforeEach(() => {
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden'), channel('3', 'kitchen')], [{ ...channel('5', 'roses', ChannelType.PublicThread), parent_id: '3' }]);
            sendServer(OTHER, [channel('4', 'garden')]);
            client.ws.status = Status.Ready;
            discoverAllChannels(client, manager);
            setupChannelEventHandlers(client, manager);
        });

        test('a new session without a server and a channel takes both out of the names, and keeps their settings', async () => {
            await manager.muteChannel(createChannelId('1'));
            expect(named()).toEqual([['1', 'garden'], ['3', 'kitchen'], ['4', 'garden']]);
            const stored = rows();

            startSession(HOME);
            expect(named()).toEqual([['1', 'garden'], ['3', 'kitchen']]);
            expect(manager.getChannelsToSearch().map(({ channelId }) => channelId)).toEqual([createChannelId('3')]);
            sendServer(HOME, [channel('3', 'kitchen')]);

            expect(named()).toEqual([['3', 'kitchen']]);
            expect(() => manager.resolveChannelId('#garden')).toThrow();
            expect(rows()).toEqual(stored);
        });

        test('a server that is not available in the new session keeps its channels, also for the search', () => {
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden'), channel('3', 'kitchen')]);

            expect(named()).toEqual([['1', 'garden'], ['3', 'kitchen'], ['4', 'garden']]);
            expect(manager.getChannelsToSearch().map(({ channelId }) => channelId)).toEqual([createChannelId('1'), createChannelId('3'), createChannelId('4')]);
        });

        test('a server that is sent again leaves direct messages, threads and the channels of other servers alone', () => {
            receive('CHANNEL_CREATE', { id: '7', type: ChannelType.DM, recipients: [{ id: '8', username: 'alice' }] });
            manager.storeChannels(DM_SCOPE, [createChannelId('7')]);
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden'), channel('3', 'kitchen')]);

            expect(named()).toEqual([['1', 'garden'], ['3', 'kitchen'], ['7', '@alice'], ['4', 'garden']]);
            expect(client.channels.cache.has('5')).toBe(true);
        });

        test('stores a channel that is new in the next session as soon as its server is sent', () => {
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden'), channel('2', 'attic')]);
            expect(named()).toEqual([['1', 'garden'], ['2', 'attic'], ['4', 'garden']]);
        });

        test('a server that Izzy left and joined again has the channels that it has then', () => {
            startSession(HOME);
            sendServer(HOME, [channel('1', 'garden')]);
            sendServer(OTHER, [channel('6', 'attic')]);
            expect(named()).toEqual([['1', 'garden'], ['6', 'attic']]);
        });

        /** Craig writes in a server channel, as Discord sends it. */
        const say = (id: string, channelId: string, guildId: string) => receive('MESSAGE_CREATE', {
            id, channel_id: channelId, guild_id: guildId, channel_type: ChannelType.GuildText, content: 'The roses are out', author: { id: '8', username: 'craig' }, timestamp: AT, type: 0, mentions: [], attachments: [], embeds: [],
        });

        test.each([
            ['server', OTHER, '4', () => startSession(HOME)],
            ['channel', HOME, '1', () => {
                startSession(HOME, OTHER);
                sendServer(HOME, [channel('3', 'kitchen')]);
            }],
        ] as const)('a message that waits at the start is dispatched with its text and channel, although its %s is gone in the next session', async (_what, guildId, channelId, replaceSession) => {
            const handleMessage = mock();
            const coordinator = { handleMessage } as unknown as MessageCoordinator;
            const botUserId = createUserId('9');
            const ingressGate = createIngressGate<Message>({ onDrain: message => void dispatchAdmittedMessage(message, botUserId, coordinator, { channelRegistry: manager }) });
            const handled: Promise<void>[] = [];
            const handle = createMessageHandler({ botUserId, channelRegistry: manager, coordinator, ingressGate });
            client.on('messageCreate', message => handled.push(handle(message)));
            say('70', channelId, guildId);
            await Promise.all(handled);
            expect(handleMessage).not.toHaveBeenCalled();

            replaceSession();
            ingressGate.open(new Set());

            expect(handleMessage.mock.calls.map(([context]) => context)).toEqual([expect.objectContaining({ messageId: '70', channelId, guildId, content: 'The roses are out' })]);
            expect(manager.channelName(createChannelId(channelId))).toBe('garden');
        });

        test('messages in a new channel still arrive after its server was sent without it', () => {
            receive('CHANNEL_CREATE', { ...channel('6'), guild_id: HOME });
            startSession(HOME, OTHER);
            sendServer(HOME, [channel('1', 'garden'), channel('3', 'kitchen')]);
            const arrived: string[] = [];
            client.on('messageCreate', message => arrived.push(message.channel.id));

            say('70', '6', HOME);
            expect(arrived).toEqual(['6']);
        });

        test('stores the channels of a server that Izzy joins', () => {
            sendServer('700', [channel('6', 'lobby')]);
            expect(rows()).toContainEqual({ id: '6', scope: '700', muted: 0, role: null });
        });

        test('stores a created channel that takes messages, in its own server', () => {
            receive('CHANNEL_CREATE', { ...channel('6'), guild_id: OTHER });
            receive('CHANNEL_CREATE', { ...channel('7', 'plants', ChannelType.GuildCategory), guild_id: OTHER });
            expect(rows()).toEqual([
                { id: '1', scope: HOME, muted: 0, role: null },
                { id: '3', scope: HOME, muted: 0, role: null },
                { id: '4', scope: OTHER, muted: 0, role: null },
                { id: '6', scope: OTHER, muted: 0, role: null },
            ]);
        });

        test('forgets a deleted channel only', () => {
            receive('CHANNEL_DELETE', { ...channel('1'), guild_id: HOME });
            expect(rows()).toEqual([{ id: '3', scope: HOME, muted: 0, role: null }, { id: '4', scope: OTHER, muted: 0, role: null }]);
        });

        test.each([
            ['channelCreate', 'CHANNEL_CREATE', '6', 'storeChannels'],
            ['channelDelete', 'CHANNEL_DELETE', '1', 'deleteChannel'],
        ] as const)('logs a %s event that cannot be stored', async (event, packet, id, method) => {
            const error = new Error('database is locked');
            spyOn(manager, method).mockImplementation(() => {
                throw error;
            });
            receive(packet, { ...channel(id), guild_id: HOME });
            await Promise.resolve();
            expect(mockLogger.error.mock.calls).toEqual([[`${event} handler`, { error }]]);
        });
    });
});

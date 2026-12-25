import { logger } from '@hughescr/logger';
import { GatewayDispatchEvents, type Client, type GatewayReadyDispatchData, type Guild, type GuildBasedChannel } from 'discord.js';
import { createChannelId, createGuildId } from '../types';
import type { ChannelRegistryManager } from './manager';
import { safeAsyncHandler } from '@/utils';

// Note: We only discover channels, not threads. Threads inherit mute state from their parent channel.

/** Whether messages can be sent to a channel, unlike a category for example. */
function takesMessages(channel: GuildBasedChannel): boolean {
    return 'send' in channel;
}

/**
 * Stores the channels of one server that are not stored yet. Discord sends all channels of a server
 * with the server, so nothing is asked for. Does not throw: a failure is logged, and messages in the
 * new channels are answered all the same.
 */
function discoverGuildChannels(guild: Guild, manager: ChannelRegistryManager): void {
    const channelIds = [...guild.channels.cache.values()]
        .flatMap(channel => (takesMessages(channel) && !channel.isThread() ? [createChannelId(channel.id)] : []));
    try {
        const added = manager.storeChannels(createGuildId(guild.id), channelIds);
        logger.info({ guildId: guild.id, found: channelIds.length, added, msg: `Channel discovery completed for a server: ${channelIds.length} channels, ${added} of them new` });
    } catch (err) {
        logger.error({ err, guildId: guild.id, msg: 'Channel discovery failed for a server: its new channels are not in the list of channels' });
    }
}

/**
 * Stores the channels of all servers that the client knows and that are not stored yet. Synchronous,
 * so that Izzy can name each channel, and a search for missed messages has it, from the start.
 */
export function discoverAllChannels(client: Client, manager: ChannelRegistryManager): void {
    for(const guild of client.guilds.cache.values()) {
        discoverGuildChannels(guild, manager);
    }
}

/** Makes the client forget the servers that a new session does not list: Izzy left them while the connection was lost. */
function forgetLeftServers(client: Client, listed: ReadonlySet<string>): void {
    for(const guild of client.guilds.cache.values()) {
        if(!listed.has(guild.id)) {
            for(const channelId of guild.channels.cache.keys()) {
                client.channels.cache.delete(channelId);
            }
            client.guilds.cache.delete(guild.id);
        }
    }
}

/** Makes the client forget the stored channels that their server no longer has: they were deleted while the connection was lost. */
function forgetDeletedChannels(client: Client, guild: Guild, manager: ChannelRegistryManager): void {
    for(const channelId of manager.channelIdsInScope(createGuildId(guild.id))) {
        if(!guild.channels.cache.has(channelId)) {
            client.channels.cache.delete(channelId);
        }
    }
}

/**
 * Follows the channels that exist: stores each new one, and forgets each one that is deleted. Call it
 * once per client.
 *
 * A new session of the gateway sends no event for what was removed while the connection was lost, and
 * `discord.js` keeps those servers and channels. So they are taken out of the client here, which is
 * where the registry gets its names. Their settings stay stored. A server that is only not available
 * for a while is still listed, and keeps its channels until Discord sends them again.
 */
export function setupChannelEventHandlers(client: Client, manager: ChannelRegistryManager): void {
    client.ws.on(GatewayDispatchEvents.Ready, ({ guilds }: GatewayReadyDispatchData) => {
        forgetLeftServers(client, new Set(guilds.map(({ id }) => id)));
    });

    // For each server of a new session, before `shardReady`, and so before the search for missed messages.
    client.on('guildAvailable', safeAsyncHandler(async (guild) => {
        discoverGuildChannels(guild, manager);
        forgetDeletedChannels(client, guild, manager);
    }, logger, 'guildAvailable handler'));

    client.on('guildCreate', (guild) => {
        discoverGuildChannels(guild, manager);
    });

    client.on('channelCreate', safeAsyncHandler(async (channel) => {
        if(takesMessages(channel)) {
            manager.storeChannels(createGuildId(channel.guild.id), [createChannelId(channel.id)]);
        }
    }, logger, 'channelCreate handler'));

    client.on('channelDelete', safeAsyncHandler(async (channel) => {
        manager.deleteChannel(createChannelId(channel.id));
    }, logger, 'channelDelete handler'));
}

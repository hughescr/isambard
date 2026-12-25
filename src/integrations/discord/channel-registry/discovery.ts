import { logger } from '@hughescr/logger';
import type { Client, Guild, GuildBasedChannel } from 'discord.js';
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

/**
 * Follows the channels that exist: stores each new one, and forgets each one that is deleted. Call it
 * once per client. The settings of a channel that was deleted while the connection was lost stay stored.
 */
export function setupChannelEventHandlers(client: Client, manager: ChannelRegistryManager): void {
    // For each server of a new session, before `shardReady`, and so before the search for missed messages.
    client.on('guildAvailable', (guild) => {
        discoverGuildChannels(guild, manager);
    });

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

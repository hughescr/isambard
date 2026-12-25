import { logger } from '@hughescr/logger';
import { ChannelType, GatewayDispatchEvents, type Channel, type Client, type GatewayGuildCreateDispatchData, type GatewayReadyDispatchData, type Guild } from 'discord.js';
import { createChannelId, createGuildId, DM_SCOPE, isDmScope, type ChannelId, type ChannelScope, type GuildId  } from '../types';
import type { ChannelRegistryBackend } from './backend';
import type { ChannelMetadata, StoredChannel, WellKnownChannel } from './types';
import { ChannelNotFoundByNameError, HomeServerNotReadyError } from '@/errors';
import { mapBounded } from '@/utils';

/**
 * Configuration for ChannelRegistryManager.
 */
interface ChannelRegistryManagerConfig {
    /** Backend that stores the channel records */
    backend:     ChannelRegistryBackend
    /** Home guild ID for proactive sessions */
    homeGuildId: GuildId
    /** Discord client, which knows the names of the channels */
    client:      Client
}

/** What Izzy calls a channel; for a direct message, `@` and the user name. */
function nameOf(channel: Channel): string {
    if(channel.type === ChannelType.DM) {
        return `@${channel.recipient?.username ?? 'Unknown'}`;
    }
    return channel.name ?? 'Unknown';
}

/**
 * What Izzy knows about the Discord channels. It keeps no copy: the list of the channels, their
 * settings and their roles come from the database, and their names from the Discord client, which
 * holds every channel of its servers and follows each change. So nothing must be loaded before a
 * message can be judged, and nothing can be out of date.
 *
 * The client does not know a direct-message channel until a message comes in or the channel is
 * looked up (see {@link lookUpDirectChannels}). Until then its messages are still found and answered.
 */
export class ChannelRegistryManager {
    private readonly backend:     ChannelRegistryBackend;
    private readonly homeGuildId: GuildId;
    private readonly client:      Client;
    /** The servers that Izzy is in: those that the latest session listed, and those that they joined since. */
    private servers = new Set<string>();
    /** Ends with the latest {@link lookUpDirectChannels}; never rejects. */
    private lookups:              Promise<void> = Promise.resolve();

    /** Call it before the login, so that the registry sees every session. */
    constructor(config: ChannelRegistryManagerConfig) {
        const { client } = config;
        this.backend = config.backend;
        this.homeGuildId = config.homeGuildId;
        this.client = client;
        client.ws.on(GatewayDispatchEvents.Ready, ({ guilds }: GatewayReadyDispatchData) => {
            this.servers = new Set(guilds.map(({ id }) => id));
            for(const guild of client.guilds.cache.values()) {
                // discord.js does so only for the listed ones, and would ignore the others when Izzy joins them again.
                guild.available = false;
            }
        });
        client.ws.on(GatewayDispatchEvents.GuildCreate, ({ id }: GatewayGuildCreateDispatchData) => {
            this.servers.add(id);
        });
    }

    /**
     * A server that Izzy is in, as the client knows it. `discord.js` keeps a server that they left, and
     * a channel that was deleted, while the connection was lost. Nothing is taken out of its caches:
     * a message that still waits gets its channel from there.
     */
    private server(guildId: string): Guild | undefined {
        return this.servers.has(guildId) ? this.client.guilds.cache.get(guildId) : undefined;
    }

    /** Whether the client knows a stored channel, and as one that its server still has. */
    private isPresent({ channelId, guildId }: StoredChannel): boolean {
        return isDmScope(guildId) ? this.client.channels.cache.has(channelId) : this.server(guildId)?.channels.cache.has(channelId) === true;
    }

    /**
     * Asks Discord for the stored direct-message channels that the client does not know, so that they
     * get a name. A lookup can be slow, so nothing that handles messages waits for this. It does not
     * reject: each failure is logged.
     */
    async lookUpDirectChannels(): Promise<void> {
        this.lookups = this.lookUpUnknownDirectChannels();
        await this.lookups;
    }

    private async lookUpUnknownDirectChannels(): Promise<void> {
        try {
            const unknown = this.backend.channelIdsInScope(DM_SCOPE).filter(channelId => !this.client.channels.cache.has(channelId));
            await mapBounded(unknown, 5, async (channelId) => {
                try {
                    await this.client.channels.fetch(channelId);
                } catch (err) {
                    logger.warn({ err, channelId, msg: 'Cannot look up a direct-message channel: it has no name until the next message in it' });
                }
            });
        } catch (err) {
            logger.error({ err, msg: 'Cannot read the stored direct-message channels: those that Discord has not told us about have no name' });
        }
    }

    /** A stored channel with its present name, or with a placeholder when the client does not know the channel. */
    private withName(stored: StoredChannel): ChannelMetadata {
        const channel = this.client.channels.cache.get(stored.channelId);
        const placeholder = isDmScope(stored.guildId) ? '@Unknown' : 'Unknown';
        return {
            ...stored,
            channelName: channel ? nameOf(channel) : placeholder,
            recipientId: channel?.type === ChannelType.DM ? channel.recipientId : undefined,
        };
    }

    /**
     * All stored channels that the client knows, muted or not: those of the home server first, then
     * the direct messages, then other servers. A channel that is gone from Discord is left out.
     */
    getAllChannels(): ChannelMetadata[] {
        return this.backend.getAllChannels(this.homeGuildId)
            .filter(channel => this.isPresent(channel))
            .map(channel => this.withName(channel));
    }

    /** As {@link getAllChannels}, without the muted ones. */
    async getUnmutedChannels(): Promise<ChannelMetadata[]> {
        return this.getAllChannels().filter(channel => !channel.isMuted);
    }

    /** As {@link getAllChannels}, for one scope. Waits for the lookup of the direct messages, if one is under way. */
    async getChannelsByScope(scope: ChannelScope): Promise<ChannelMetadata[]> {
        await this.lookups;
        return this.getAllChannels().filter(channel => channel.guildId === scope);
    }

    /**
     * The unmuted channels in which missed messages are searched. Unlike {@link getUnmutedChannels},
     * it has every channel of the home server and of the direct messages, also one that the client
     * does not know (yet): its name is then a placeholder. A channel of another server that the
     * client does not know is gone, or in a server that Izzy has left, unless Discord has not sent
     * the channels of that server yet.
     */
    getChannelsToSearch(): ChannelMetadata[] {
        return this.backend.getAllChannels(this.homeGuildId)
            .filter(channel => !channel.isMuted
              && (channel.guildId === this.homeGuildId || isDmScope(channel.guildId) || this.isPresent(channel)
                || this.server(channel.guildId)?.available === false))
            .map(channel => this.withName(channel));
    }

    /** The ids of the stored channels of one scope. Reads only the database: the client forgets the channels of a server that it leaves. */
    channelIdsInScope(scope: ChannelScope): ChannelId[] {
        return this.backend.channelIdsInScope(scope);
    }

    /** The present name of a channel, or undefined when the client does not know the channel. Does not read the database. */
    channelName(channelId: ChannelId): string | undefined {
        const channel = this.client.channels.cache.get(channelId);
        return channel && nameOf(channel);
    }

    /**
     * Turns what a tool was given for a channel into a channel ID: `#general` is looked up by name,
     * and anything else is taken to be an ID already. The first channel with the name counts, in the
     * order of {@link getAllChannels}; in the home server, also one that could not be stored.
     *
     * @throws {ChannelNotFoundByNameError} If no channel has that name
     * @throws {HomeServerNotReadyError} If only the home server, which Discord has not sent yet, can tell
     */
    resolveChannelId(nameOrId: string): ChannelId {
        if(!nameOrId.startsWith('#')) {
            return createChannelId(nameOrId);
        }
        const channelName = nameOrId.slice(1);
        // Stryker disable next-line llm: filter(...)[0] and find(...) select the same first match (undefined when none) and the predicate is pure, so the two are indistinguishable.
        const matchingChannel = this.getAllChannels().find(ch => ch.channelName === channelName);
        if(matchingChannel?.guildId !== this.homeGuildId) {
            const home = this.server(this.homeGuildId);
            const unstored = home?.channels.cache.find(({ id, name }) => name === channelName && this.scopeOf(createChannelId(id)) !== undefined);
            if(unstored) {
                return createChannelId(unstored.id);
            }
            if(home?.available === false) {
                throw new HomeServerNotReadyError(channelName);
            }
        }
        if(!matchingChannel) {
            throw new ChannelNotFoundByNameError(channelName);
        }
        return matchingChannel.channelId;
    }

    /** The id of a well-known channel. Reads only the database, so that a slow Discord lookup cannot hold back a message. */
    wellKnownChannelId(type: WellKnownChannel): ChannelId | undefined {
        return this.backend.wellKnownChannelId(type);
    }

    /**
     * The core filtering logic - determines if a message should be processed.
     *
     * Override conditions (always process):
     * - DM channels
     * - Mentions
     * - Replies to bot
     *
     * Otherwise, the mute setting in the database decides. A channel that is not stored is not muted,
     * and neither is one whose setting cannot be read: a message too many is better than a lost one.
     */
    async shouldProcess(channelId: ChannelId, isDM: boolean, isMention: boolean, isReplyToBot: boolean): Promise<boolean> {
        if(isDM || isMention || isReplyToBot) {
            return true;
        }
        try {
            return !this.backend.isChannelMuted(channelId);
        } catch (err) {
            logger.error({ err, channelId, msg: 'Cannot read the mute setting: processing the message as in a channel that is not muted' });
            return true;
        }
    }

    /**
     * Whether messages of a channel are processed without an override condition: neither the channel
     * nor, for a thread, its parent is muted. The parent comes from the Discord client, which knows
     * a channel once it has looked it up.
     */
    async processesOrdinaryMessages(channelId: ChannelId, isDM: boolean): Promise<boolean> {
        const channel = this.client.channels.cache.get(channelId);
        const parentId = channel?.isThread() ? channel.parentId : null;
        return await this.shouldProcess(channelId, isDM, false, false)
          && (parentId === null || await this.shouldProcess(createChannelId(parentId), false, false, false));
    }

    /** The scope of a channel that takes messages; undefined for a thread, and for a channel that the client does not know. */
    private scopeOf(channelId: ChannelId): ChannelScope | undefined {
        const channel = this.client.channels.cache.get(channelId);
        if(!channel?.isSendable() || channel.isThread()) {
            return undefined;
        }
        return channel.isDMBased() ? DM_SCOPE : createGuildId(channel.guildId);
    }

    /**
     * Mutes a channel, also a new one that discovery has not stored yet.
     * @throws {ItemNotFoundError} If the channel is not stored, and the client does not know it as one that takes messages
     */
    async muteChannel(channelId: ChannelId): Promise<void> {
        const scope = this.scopeOf(channelId);
        if(scope === undefined) {
            this.backend.setMuted(channelId, true);
        } else {
            this.backend.ensureMuted(channelId, scope);
        }
    }

    /** Mutes a channel, stored or not. One that the client does not know either is taken to be in the home server. */
    ensureMuted(channelId: ChannelId): void {
        this.backend.ensureMuted(channelId, this.scopeOf(channelId) ?? this.homeGuildId);
    }

    /**
     * Unmutes a channel.
     * @throws {ItemNotFoundError} If the channel is not stored
     */
    async unmuteChannel(channelId: ChannelId): Promise<void> {
        this.backend.setMuted(channelId, false);
    }

    /** Stores the channels of one scope that are new, unmuted. A stored one keeps its settings. Returns how many were new. */
    storeChannels(scope: ChannelScope, channelIds: readonly ChannelId[]): number {
        return this.backend.storeChannels(scope, channelIds);
    }

    /** Forgets a channel and its settings. */
    deleteChannel(channelId: ChannelId): void {
        this.backend.deleteChannel(channelId);
    }
}

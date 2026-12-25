import { logger } from '@hughescr/logger';
import type { Client, Channel, DMChannel } from 'discord.js';
import { createChannelId, DM_SCOPE, isDmScope, type ChannelId, type ChannelScope, type GuildId  } from '../types';
import type { ChannelRegistryBackend } from './backend';
import type { ChannelMetadata, WellKnownChannel, ChannelStorageRecord } from './types';
import { ChannelNotFoundByNameError, InvariantViolationError } from '@/errors';
import type { ReconnectionLoop } from '@/services';

/** Type guard: check if a Channel has a 'recipient' property (DMChannel). */
function isDMChannelWithRecipient(channel: unknown): channel is DMChannel {
    return typeof channel === 'object' && channel !== null && 'recipient' in channel;
}

/**
 * Configuration for ChannelRegistryManager.
 */
interface ChannelRegistryManagerConfig {
    /** Backend that stores the channel records */
    backend:     ChannelRegistryBackend
    /** Home guild ID for proactive sessions */
    homeGuildId: GuildId
    /** Discord client for fetching channel info from Discord API */
    client:      Client
}

/**
 * Channel registry manager with in-memory caching.
 * Provides fast channel lookups and filtering logic for message processing.
 *
 * Cache strategy:
 * - warmCache(): Load all channels from the database on startup
 * - Cache-first reads: Check cache before the database
 * - Write-through: Update both cache and the database (a channel upsert refreshes metadata only: it
 *   never writes the cached role, or the mute setting of a stored channel; only the mute and mark methods do)
 */
export class ChannelRegistryManager {
    // In-memory caches
    private readonly channelCache:   Map<ChannelId, ChannelMetadata>;
    private readonly wellKnownCache: Map<WellKnownChannel, ChannelId>; // wellKnownType → channelId

    private readonly backend:     ChannelRegistryBackend;
    private readonly homeGuildId: GuildId;
    private readonly client:      Client;
    private cacheWarmed           = false;
    private hydrationLoop:        ReconnectionLoop | undefined;

    /**
     * Promise that resolves when the registry is ready (warmCache completed successfully).
     * Stays pending (never rejects) if warmCache throws — callers should use isReady() to detect failure.
     * Reset to a fresh pending Promise by stop() so that a subsequent startHydration() re-arms the gate.
     */
    ready:                           Promise<void>;
    private resolveReady!:           () => void;
    /**
     * Registered callbacks that fire each time the ready promise resolves (including after a stop/restart cycle).
     * Each entry carries a `cancelled` flag that offReady() sets to prevent the callback from firing
     * even after a `.then()` handler has already been attached to the current ready promise.
     */
    private readonly readyCallbacks: { fn: () => void | Promise<void>, cancelled: boolean }[] = [];

    constructor(config: ChannelRegistryManagerConfig) {
        this.backend = config.backend;
        this.homeGuildId = config.homeGuildId;
        this.client = config.client;

        // Initialize caches
        this.channelCache = new Map();
        this.wellKnownCache = new Map();

        // Initialize ready promise — resolves on successful warmCache, stays pending on failure.
        // Use isReady() to distinguish "not yet hydrated" from "hydration failed".
        this.ready = this.initReadyPromise();
    }

    /**
     * Creates a fresh pending ready Promise and wires up the resolver.
     * Attaches all registered onReady callbacks to the new promise so they
     * fire again on the next successful warmCache() call.
     * Called from the constructor and from stop() to re-arm the gate.
     */
    private initReadyPromise(): Promise<void> {
        const promise = new Promise<void>((resolve) => {
            this.resolveReady = resolve;
        });
        // Re-attach all registered callbacks so they fire on the next hydration cycle.
        for(const entry of this.readyCallbacks) {
            void promise.then(() => {
                if(entry.cancelled) {
                    return;
                }
                // Stryker disable next-line LlmIdentifier: Promise.resolve(entry.fn()) differs only in microtask timing, and only when a callback returns a Promise subclass (native promises are returned as-is by Promise.resolve); no caller passes one, and the order of two rejection logs is not a contract.
                return entry.fn();
            }).catch((err: unknown) => {
                logger.error({ err, msg: 'onReady callback rejected' });
            });
        }
        return promise;
    }

    /**
     * Register a callback to fire each time the registry becomes ready.
     * This includes the current cycle (if hydration has not yet completed) and
     * every subsequent stop() → startHydration() cycle.
     *
     * Unlike `registry.ready.then(cb)`, which only fires once for the current
     * promise instance, `onReady(cb)` re-attaches the callback to the new
     * `ready` promise created by stop() so it fires on every successful warmCache().
     *
     * @param callback - Called (without arguments) each time hydration succeeds
     */
    onReady(callback: () => void | Promise<void>): void {
        const entry = { fn: callback, cancelled: false };
        this.readyCallbacks.push(entry);
        // Attach to the current pending (or already-resolved) ready promise.
        // The `cancelled` flag allows offReady() to prevent this handler from firing
        // even after the .then() has already been queued.
        void this.ready.then(() => {
            if(entry.cancelled) {
                return;
            }
            // Stryker disable next-line LlmIdentifier: Promise.resolve(entry.fn()) differs only in microtask timing, and only when a callback returns a Promise subclass (native promises are returned as-is by Promise.resolve); no caller passes one, and the order of two rejection logs is not a contract.
            return entry.fn();
        }).catch((err: unknown) => {
            logger.error({ err, msg: 'onReady callback rejected' });
        });
    }

    /**
     * Unregister a previously registered onReady callback.
     * Removes the first occurrence of `callback` from the registered list and marks
     * it cancelled so that any already-queued `.then()` handler will not invoke it.
     * After unregistration, the callback will not fire on future hydration cycles.
     * Has no effect if `callback` was never registered.
     *
     * @param callback - The callback function to remove
     */
    offReady(callback: () => void | Promise<void>): void {
        // Stryker disable next-line llm: == equals === for two function references, and `|| e.cancelled` is unreachable because offReady sets cancelled and splices that entry in the same synchronous block
        const idx = this.readyCallbacks.findIndex(e => e.fn === callback);
        // Stryker disable next-line llm: findIndex returns -1 or >= 0, so `idx > -1` is exactly `idx !== -1`
        if(idx !== -1) {
            // Stryker disable next-line llm: dropping the non-null assertion is type-only; `!` is erased at runtime
            this.readyCallbacks[idx]!.cancelled = true;
            this.readyCallbacks.splice(idx, 1);
        }
    }

    /**
     * Returns true if the registry has been successfully hydrated via warmCache().
     * Returns false before hydration or if hydration failed.
     */
    isReady(): boolean {
        return this.cacheWarmed;
    }

    /**
     * Starts self-healing hydration using a ReconnectionLoop.
     *
     * The loop must be created with `() => this.warmCache()` (or equivalent) as its
     * connectFn. On success the loop auto-stops and the `ready` promise resolves.
     * On failure the loop schedules retries with exponential backoff.
     *
     * Call `stop()` to cancel the loop (e.g., on shutdown).
     *
     * @throws If a hydration loop is already running (guards against double-start).
     */
    startHydration(loop: ReconnectionLoop): void {
        if(this.hydrationLoop !== undefined) {
            throw new InvariantViolationError('startHydration', 'ChannelRegistryManager: hydration loop already started — call stop() first');
        }
        this.hydrationLoop = loop;
        loop.start();
    }

    /**
     * Stops the hydration reconnection loop and resets the ready gate so that a
     * subsequent startHydration() call can re-arm it for the next hydration cycle.
     * Safe to call even if startHydration() was never called.
     */
    stop(): void {
        this.hydrationLoop?.stop();
        this.hydrationLoop = undefined;
        // Reset ready to a fresh pending Promise, so that isReady() is false until the next warmCache succeeds.
        this.cacheWarmed = false;
        this.ready = this.initReadyPromise();
    }

    /**
     * Load the stored channels of the home guild, and then the DM channels, into cache, with one
     * Discord lookup for each. A lookup can be slow, so nothing that handles messages waits for this.
     */
    async warmCache(): Promise<void> {
        const { guildRecords, dmRecords } = await this.storedChannels();

        logger.info({ guildChannels: guildRecords.length, dmChannels: dmRecords.length, msg: 'Warming channel cache...' });

        const allRecords = [...guildRecords, ...dmRecords];
        for(const [i, record] of allRecords.entries()) {
            logger.debug({ index: i + 1, total: allRecords.length, channelId: record.channelId, msg: 'Warming channel...' });
            // eslint-disable-next-line no-await-in-loop -- keep Discord requests sequential during hydration
            await this.fetchAndCacheChannel(record);
        }

        // The cache can hold channels that were not looked up now. Read all settings again, then
        // publish both cache directions together without another await.
        const current = await this.backend.getAllChannels();
        const stored = new Map(current.map(record => [record.channelId, record]));
        this.wellKnownCache.clear();
        for(const channel of this.channelCache.values()) {
            const record = stored.get(channel.channelId);
            channel.isMuted = record?.isMuted ?? channel.isMuted;
            channel.isWellKnown = record?.isWellKnown;
            if(channel.isWellKnown) {
                this.wellKnownCache.set(channel.isWellKnown, channel.channelId);
            }
        }

        logger.info({ channelCount: allRecords.length, msg: 'Channel cache warmed' });

        // Mark ready only on successful completion — if anything above throws, ready stays pending
        // and isReady() returns false.
        this.cacheWarmed = true;
        this.resolveReady();
    }

    /** The stored channels that the cache is loaded from. */
    private async storedChannels(): Promise<{ guildRecords: ChannelStorageRecord[], dmRecords: ChannelStorageRecord[] }> {
        const [guildRecords, dmRecords] = await Promise.all([
            this.backend.getChannelsByScope(this.homeGuildId),
            this.backend.getChannelsByScope(DM_SCOPE),
        ]);
        return { guildRecords, dmRecords };
    }

    /**
     * Remove a single channel from cache.
     * Use when a channel is deleted or needs to be refreshed from backend.
     */
    invalidateCache(channelId: ChannelId): void {
        const channel = this.channelCache.get(channelId);
        if(!channel) {
            return;
        }

        // Remove from channel cache
        this.channelCache.delete(channelId);

        // Remove from well-known cache if applicable
        if(channel.isWellKnown) {
            this.wellKnownCache.delete(channel.isWellKnown);
        }
    }

    /**
     * Clear entire cache.
     * Use for cache reset or during testing.
     */
    clearCache(): void {
        this.channelCache.clear();
        this.wellKnownCache.clear();
        this.cacheWarmed = false;
    }

    /**
     * Get a channel by ID.
     * Cache-first with backend fallback.
     * Fetches channel info from Discord API and merges with stored data.
     */
    async getChannel(channelId: ChannelId): Promise<ChannelMetadata | null> {
        // Check cache first
        const cached = this.channelCache.get(channelId);
        if(cached) {
            return cached;
        }

        // Fallback to backend for stored data (mute/well-known)
        const storedRecord = await this.backend.getChannel(channelId);
        if(!storedRecord) {
            return null;
        }

        // Fetch channel info from Discord API
        try {
            const discordChannel = await this.fetchDiscordChannel(channelId);
            if(!discordChannel) {
                // Channel was deleted on Discord
                logger.warn({ channelId, msg: 'Channel not found on Discord (possibly deleted)' });
                return null;
            }

            return this.cacheChannel(storedRecord, discordChannel);
        } catch (error) {
            // Discord API failure - channel might be deleted or inaccessible
            const errorMsg = error instanceof Error ? error.message : String(error);
            logger.warn({ channelId, error: errorMsg, msg: 'Failed to fetch channel from Discord API' });
            return null;
        }
    }

    /**
     * Upsert a channel (create or update).
     * Write-through to both cache and backend.
     */
    async upsertChannel(metadata: ChannelMetadata): Promise<void> {
        // Convert runtime metadata to a storage record (strip Discord API fields). The backend's
        // metadata refresh writes no role, and the mute setting only of a new channel, so a cached
        // copy cannot undo a role or mute change made elsewhere.
        const storageRecord = {
            channelId: metadata.channelId,
            guildId:   metadata.guildId,
            isMuted:   metadata.isMuted,
            createdAt: metadata.discoveredAt, // discoveredAt becomes createdAt in storage
            updatedAt: metadata.updatedAt,
        };

        const stored = await this.backend.refreshChannelMetadata(storageRecord);
        const role = stored.isWellKnown;
        if(role !== undefined) {
            const previousId = this.wellKnownCache.get(role);
            if(previousId !== undefined && previousId !== stored.channelId) {
                const previousHolder = this.channelCache.get(previousId);
                if(previousHolder?.isWellKnown === role) {
                    previousHolder.isWellKnown = undefined;
                }
            }
        }
        this.addToCache({
            channelId:    stored.channelId,
            guildId:      stored.guildId,
            channelName:  metadata.channelName,
            recipientId:  metadata.recipientId,
            isMuted:      stored.isMuted,
            isWellKnown:  stored.isWellKnown,
            discoveredAt: stored.createdAt,
            lastSeenAt:   metadata.lastSeenAt,
            updatedAt:    stored.updatedAt,
        });
    }

    /**
     * Delete a channel.
     * Removes from both cache and backend.
     */
    async deleteChannel(channelId: ChannelId): Promise<void> {
        // Remove from cache
        this.invalidateCache(channelId);

        // Remove from backend
        await this.backend.deleteChannel(channelId);
    }

    /**
     * Get all channels in a channel scope.
     * Cache-first with backend fallback.
     * Fetches channel info from Discord API for uncached channels.
     */
    async getChannelsByScope(scope: ChannelScope): Promise<ChannelMetadata[]> {
        // If cache is warmed, filter from cache
        if(this.cacheWarmed) {
            const results: ChannelMetadata[] = [];
            for(const channel of this.channelCache.values()) {
                if(channel.guildId === scope) {
                    results.push(channel);
                }
            }
            return results;
        }

        // Fallback to backend
        const storedRecords = await this.backend.getChannelsByScope(scope);
        const results: ChannelMetadata[] = [];
        for(const record of storedRecords) {
            // eslint-disable-next-line no-await-in-loop -- ordered cache writes preserve last-record-wins well-known channel mappings
            const metadata = await this.fetchAndCacheChannel(record);
            if(metadata) {
                results.push(metadata);
            }
        }
        return results;
    }

    /**
     * Get all unmuted channels.
     * Until the cache is loaded, they come from the database, and a channel that the Discord client
     * has not seen yet has a placeholder name: the inbox must not wait for a slow lookup.
     */
    async getUnmutedChannels(): Promise<ChannelMetadata[]> {
        // If cache is warmed, filter from cache
        if(this.cacheWarmed) {
            const results: ChannelMetadata[] = [];
            for(const channel of this.channelCache.values()) {
                if(!channel.isMuted) {
                    results.push(channel);
                }
            }
            return results;
        }

        const { guildRecords, dmRecords } = await this.storedChannels();
        return [...guildRecords, ...dmRecords]
            .filter(record => !record.isMuted)
            .map(record => this.buildChannelMetadata(record, this.client.channels.cache.get(record.channelId)));
    }

    /**
     * Get all channels from the cache (both muted and unmuted).
     * @returns Array of all channel metadata in the cache
     */
    getAllChannels(): ChannelMetadata[] {
        return [...this.channelCache.values()];
    }

    /**
     * Turns what a tool was given for a channel into a channel ID: `#general` is looked up by name in
     * the cache, and anything else is taken to be an ID already.
     *
     * @throws {ChannelNotFoundByNameError} If no channel has that name
     */
    resolveChannelId(nameOrId: string): ChannelId {
        if(!nameOrId.startsWith('#')) {
            return createChannelId(nameOrId);
        }
        const channelName = nameOrId.slice(1);
        // Stryker disable next-line llm: filter(...)[0] and find(...) select the same first match (undefined when none) and the predicate is pure, so the two are indistinguishable.
        const matchingChannel = this.getAllChannels().find(ch => ch.channelName === channelName);
        if(!matchingChannel) {
            throw new ChannelNotFoundByNameError(channelName);
        }
        return matchingChannel.channelId;
    }

    /**
     * Get a well-known channel by type.
     * Cache-first with backend fallback.
     * Fetches channel info from Discord API for uncached channels.
     */
    async getWellKnownChannel(type: WellKnownChannel): Promise<ChannelMetadata | null> {
        // Check well-known cache first
        const channelId = this.wellKnownCache.get(type);
        if(channelId) {
            // A cached record that no longer carries the role is stale: look the role up again.
            const channel = this.channelCache.get(channelId);
            if(channel?.isWellKnown === type) {
                return channel;
            }
        }

        // Fallback to backend for stored data
        const storedRecord = await this.backend.getWellKnownChannel(type);
        if(!storedRecord) {
            return null;
        }

        // Fetch channel info from Discord API
        try {
            const discordChannel = await this.fetchDiscordChannel(storedRecord.channelId);
            if(!discordChannel) {
                // Channel was deleted on Discord
                logger.warn({ channelId: storedRecord.channelId, wellKnownType: type, msg: 'Well-known channel not found on Discord (possibly deleted)' });
                return null;
            }

            return this.cacheChannel(storedRecord, discordChannel);
        } catch (error) {
            // Discord API failure - channel might be deleted or inaccessible
            const errorMsg = error instanceof Error ? error.message : String(error);
            logger.warn({ channelId: storedRecord.channelId, wellKnownType: type, error: errorMsg, msg: 'Failed to fetch well-known channel from Discord API' });
            return null;
        }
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
     * Otherwise, the mute setting in the database decides, so a muted channel is also quiet while the
     * cache loads. A channel that is not stored is not muted, and neither is one whose setting cannot
     * be read: a message too many is better than a lost one.
     */
    async shouldProcess(channelId: ChannelId, isDM: boolean, isMention: boolean, isReplyToBot: boolean): Promise<boolean> {
        if(isDM || isMention || isReplyToBot) {
            return true;
        }
        try {
            return !await this.backend.isChannelMuted(channelId);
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

    /**
     * Mute a channel.
     * Updates both cache and backend.
     * If backend update fails, cache is invalidated to prevent inconsistency.
     */
    async muteChannel(channelId: ChannelId): Promise<void> {
        try {
            // Update backend
            await this.backend.muteChannel(channelId);

            // Update cache only on success
            const channel = this.channelCache.get(channelId);
            if(channel) {
                // Intentional mutation - mute state is global and should propagate immediately to all references.
                channel.isMuted = true;
                channel.updatedAt = new Date().toISOString();
            }
        } catch (error) {
            // Invalidate cache to prevent stale data
            this.invalidateCache(channelId);
            // Re-throw to inform caller of failure
            throw error;
        }
    }

    /**
     * Mutes a channel at once, also one that discovery has not stored yet, so that no message can be
     * judged by the old setting. The cache takes the setting from the database again.
     */
    ensureMuted(channelId: ChannelId): void {
        const scope = this.client.channels.cache.get(channelId)?.isDMBased() ? DM_SCOPE : this.homeGuildId;
        this.backend.ensureMuted(channelId, scope);
        this.invalidateCache(channelId);
    }

    /**
     * Unmute a channel.
     * Updates both cache and backend.
     * If backend update fails, cache is invalidated to prevent inconsistency.
     */
    async unmuteChannel(channelId: ChannelId): Promise<void> {
        try {
            // Update backend
            await this.backend.unmuteChannel(channelId);

            // Update cache only on success
            const channel = this.channelCache.get(channelId);
            if(channel) {
                // Intentional mutation - mute state is global and should propagate immediately to all references.
                channel.isMuted = false;
                channel.updatedAt = new Date().toISOString();
            }
        } catch (error) {
            // Invalidate cache to prevent stale data
            this.invalidateCache(channelId);
            // Re-throw to inform caller of failure
            throw error;
        }
    }

    /**
     * Mark a channel as well-known (admin operation).
     * Updates both cache and backend.
     */
    async markAsWellKnown(channelId: ChannelId, type: WellKnownChannel): Promise<void> {
        // Update backend
        await this.backend.markAsWellKnown(channelId, type);

        // Update cache: the role leaves its cached previous holder and the channel takes it. A role
        // mapping left pointing at a channel that no longer carries that role is harmless:
        // getWellKnownChannel rejects a cached hit whose record's role differs.
        for(const cached of this.channelCache.values()) {
            if(cached.isWellKnown === type) {
                cached.isWellKnown = undefined;
            }
        }
        const channel = this.channelCache.get(channelId);
        if(channel) {
            channel.isWellKnown = type;
            this.wellKnownCache.set(type, channelId);
        }
    }

    /**
     * Remove well-known designation from a channel (admin operation).
     * Updates both cache and backend.
     * If backend update fails, cache is invalidated to prevent inconsistency.
     */
    async unmarkAsWellKnown(channelId: ChannelId): Promise<void> {
        try {
            // Update backend
            await this.backend.unmarkAsWellKnown(channelId);

            // Update cache only on success
            const channel = this.channelCache.get(channelId);
            if(channel) {
                // Its role mapping may stay: getWellKnownChannel rejects a hit whose record has no role.
                channel.isWellKnown = undefined;
                channel.updatedAt = new Date().toISOString();
            }
        } catch (error) {
            // Invalidate cache to prevent stale data
            this.invalidateCache(channelId);
            // Re-throw to inform caller of failure
            throw error;
        }
    }

    /**
     * Get the home guild ID.
     */
    get homeGuild(): GuildId {
        return this.homeGuildId;
    }

    /**
     * Build ChannelMetadata from storage record and Discord channel data.
     * Private helper method to reduce duplication across methods.
     */
    private buildChannelMetadata(
        record: ChannelStorageRecord,
        discordChannel: Channel | undefined
    ): ChannelMetadata {
        let channelName: string;
        // boundary cast: Discord Channel lacks a shared name property; channel-specific variants expose it at runtime.
        const discordChannelName = (discordChannel as unknown as { name?: unknown } | null)?.name;

        // For DM channels, format as @username
        if(isDmScope(record.guildId)) {
            // Try to get username from Discord DMChannel recipient
            if(isDMChannelWithRecipient(discordChannel) && discordChannel.recipient) {
                channelName = `@${discordChannel.recipient.username}`;
            } else if(typeof discordChannelName === 'string' && discordChannelName) {
                // Fallback: if already in "DM - username" format, convert to @username
                if(discordChannelName.startsWith('DM - ')) {
                    channelName = `@${discordChannelName.slice(5)}`;
                } else if(discordChannelName.startsWith('@')) {
                    // Already in @username format
                    channelName = discordChannelName;
                } else {
                    channelName = `@${discordChannelName}`;
                }
            } else {
                channelName = '@Unknown';
            }
        } else {
            // Regular channels - use existing logic
            channelName = typeof discordChannelName === 'string' ? discordChannelName : 'Unknown';
        }

        return {
            channelId:    record.channelId,
            guildId:      record.guildId,
            channelName,
            // boundary cast: only a DM channel has a recipient ID; every other or unknown channel gives undefined.
            recipientId:  (discordChannel as Partial<DMChannel> | undefined)?.recipientId,
            isMuted:      record.isMuted,
            isWellKnown:  record.isWellKnown,
            discoveredAt: record.createdAt,
            lastSeenAt:   new Date().toISOString(),
            updatedAt:    record.updatedAt,
        };
    }

    /**
     * Add a channel to all caches.
     * Private helper method for cache management.
     */
    private addToCache(channel: ChannelMetadata): void {
        // Add to channel cache
        this.channelCache.set(channel.channelId, channel);

        // Track well-known channels
        if(channel.isWellKnown) {
            this.wellKnownCache.set(channel.isWellKnown, channel.channelId);
        }
    }

    /**
     * Fetches a Discord channel by ID.
     * Checks cache first, then fetches from Discord API if not cached.
     * @param channelId - The channel ID to fetch
     * @returns The Discord channel or null if not found
     */
    private async fetchDiscordChannel(channelId: ChannelId): Promise<Channel | null> {
        // Stryker disable AwaitDrop: async return adopts the fallback fetch promise, preserving its resolution and rejection
        return this.client.channels.cache.get(channelId)
          ?? await this.client.channels.fetch(channelId);
    }
    // Stryker restore AwaitDrop

    /**
     * Caches a channel after the wait for its Discord lookup, and returns it. Its stored settings are
     * read again, because `record`, read before the wait, can be older than a mute or a role change.
     */
    private cacheChannel(record: ChannelStorageRecord, discordChannel: Channel): ChannelMetadata {
        const metadata = this.buildChannelMetadata(this.backend.readChannel(record.channelId) ?? record, discordChannel);
        this.addToCache(metadata);
        return metadata;
    }

    /** Looks up a stored channel in Discord and caches it; logs and skips a missing or inaccessible one. */
    private async fetchAndCacheChannel(record: ChannelStorageRecord): Promise<ChannelMetadata | null> {
        try {
            const discordChannel = await this.fetchDiscordChannel(record.channelId);
            if(!discordChannel) {
                logger.warn({ channelId: record.channelId, msg: 'Skipping channel: not found on Discord (possibly deleted)' });
                return null;
            }

            return this.cacheChannel(record, discordChannel);
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            logger.warn({ channelId: record.channelId, error: errorMsg, msg: 'Skipping channel: Discord API error' });
            return null;
        }
    }
}

/**
 * Builds the platform-agnostic `DiscordEnvelopeInput` a Discord turn hands to the conductor
 * (P9, design section 3.1/6): the channel list shown to every turn and boot bundle (unmuted
 * only, `(guild)` suffix, `[well-known: type]` annotation), per-message name resolution for the envelope header, and the final, pure assembly of one batch of
 * `DiscordMessageContext`s + already-fetched images into a `DiscordEnvelopeInput`.
 *
 * @module integrations/discord/setup/discord-envelope-provider
 */
import { logger } from '@hughescr/logger';
import type { Client } from 'discord.js';
import type { ChannelRegistryManager } from '../channel-registry/manager';
import type { ChannelMetadata } from '../channel-registry/types';
import { createChannelId, isDmScope, type DiscordMessageContext } from '../types';
import type { DiscordEnvelopeInput, PlatformImage } from '@/agent';
import { InvariantViolationError } from '@/errors';

/**
 * `channelName (guildName) [well-known: type]`, with no leading `#`; the guild suffix is omitted
 * for DMs. Guild-name lookup is cosmetic disambiguation only: a `guilds.cache`
 * miss or throw (stale cache entry, corrupted guild object) silently omits the suffix rather
 * than failing the whole channel list.
 */
function formatChannelEntry(channel: ChannelMetadata, client: Client): string {
    let guildName: string | undefined;
    if(!isDmScope(channel.guildId)) {
        try {
            guildName = client.guilds.cache.get(channel.guildId)?.name;
        } catch{
            // Silent: see this function's own doc comment.
        }
    }

    let formatted = channel.channelName;
    if(guildName) {
        formatted += ` (${guildName})`;
    }
    if(channel.isWellKnown) {
        formatted += ` [well-known: ${channel.isWellKnown}]`;
    }
    return formatted;
}

/**
 * Builds the list of channel-name strings visible to a turn or the boot bundle: unmuted only,
 * each formatted by {@link formatChannelEntry}. A list that cannot be read is logged and replaced by
 * a note that says so: it must not cost Izzy the message that the list goes with.
 * @param registry The channel registry to read unmuted channels from.
 * @param client The Discord client whose guild cache resolves guild names.
 * @returns A closure a turn or the boot bundle can call fresh on every use (mute state changes).
 */
export function channelListProvider(registry: ChannelRegistryManager, client: Client): () => Promise<string[]> {
    return async () => {
        try {
            const channels = await registry.getUnmutedChannels();
            return channels.map(channel => formatChannelEntry(channel, client));
        } catch (err) {
            logger.error({ err, msg: 'Cannot read the list of channels: Izzy is told so instead' });
            return ['(the list of channels cannot be read at the moment)'];
        }
    };
}

/** Display names resolved for one Discord message context's envelope header. */
export interface ResolvedDiscordNames {
    channelName: string
    guildName?:  string
    authorName:  string
    isDM:        boolean
}

/**
 * Resolves the channel/guild/author display names for one {@link DiscordMessageContext}'s
 * envelope header. `isDmScope(context.guildId)` identifies the fixed DM sentinel; the channel name comes from the
 * registry (falling back to the raw channel id when the Discord client does not know the channel —
 * cosmetic only, never fatal), and the guild name from the client's own guild cache (cosmetic
 * disambiguation only, per {@link formatChannelEntry}'s own note).
 * @param registry The channel registry to resolve the channel name from.
 * @param client The Discord client whose guild cache resolves the guild name.
 * @returns A closure resolving one context's names, for the conductor processor to call per turn.
 */
export function resolveNames(registry: ChannelRegistryManager, client: Client): (context: DiscordMessageContext) => Promise<ResolvedDiscordNames> {
    return async (context) => {
        const isDM = isDmScope(context.guildId);
        // Stryker disable next-line llm: createChannelId is a brand-only schema parse (no transform) on an already-validated ChannelId, so it returns context.channelId unchanged (covers 29300 and 29301).
        const channelName = registry.channelName(createChannelId(context.channelId)) ?? context.channelId;

        let guildName: string | undefined;
        if(!isDM) {
            try {
                guildName = client.guilds.cache.get(context.guildId)?.name;
            } catch{
                // Silent: see formatChannelEntry's own note.
            }
        }

        return {
            // Stryker disable next-line llm: username is discord.js author.username stamped by the sole DiscordMessageContext producer (handlers.ts) and can never be the empty string, so ?? and || pick the same value.
            channelName, guildName, authorName: context.username ?? context.userId, isDM,
        };
    };
}

/**
 * Assembles one batch's {@link DiscordEnvelopeInput}. Pure and synchronous: `names`/`images`/
 * `channelList` are already resolved by the caller (conductor-processor.ts, via
 * {@link resolveNames}, attachment processing, and {@link channelListProvider}). The envelope's
 * `content` joins every batched context's text — multiple contexts arrive together only after
 * the coordinator's debounce merges a channel's pending messages into one turn — and
 * `messageId`/`channelId` are the batch's FIRST context's, the same
 * single-message-representative convention `EnvelopeMeta` uses elsewhere in this codebase.
 * @param contexts One channel's batched Discord message contexts (non-empty).
 * @param names This batch's resolved display names, from {@link resolveNames}.
 * @param images Already-fetched image attachments, converted to `PlatformImage[]`.
 * @param channelList The channel list visible to this turn, from {@link channelListProvider}.
 * @returns A `DiscordEnvelopeInput` ready for `./envelope`'s `buildDiscordEnvelope`.
 * @throws {InvariantViolationError} If `contexts` is empty — the coordinator never calls a
 * processor with an empty batch, so this guards a caller invariant rather than a reachable state.
 */
export function toEnvelopeInput(
    contexts: DiscordMessageContext[],
    names: ResolvedDiscordNames,
    images: PlatformImage[],
    channelList: string[]
): DiscordEnvelopeInput {
    const first = contexts[0];
    if(first === undefined) {
        throw new InvariantViolationError('toEnvelopeInput', 'contexts must be non-empty');
    }

    return {
        messageId:   first.messageId,
        channelId:   first.channelId,
        channelName: names.channelName,
        guildName:   names.guildName,
        authorId:    first.userId,
        authorName:  names.authorName,
        content:     contexts.map(ctx => ctx.content).join('\n\n'),
        images:      images.length > 0 ? images : undefined,
        isDM:        names.isDM,
        channelList,
    };
}

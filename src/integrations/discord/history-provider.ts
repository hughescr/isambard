import { logger } from '@hughescr/logger';
import type { ChannelRegistryManager } from './channel-registry';
import { DM_SCOPE, isDmScope, type ChannelId } from './types';
import type { HistoryEntry, HistoryFetchFailure, HistoryFetchParams, HistoryFetchResult, MCPMessageSearchService, PlatformHistoryProvider } from '@/agent';
import { normalizeIdentifierValue } from '@/storage';

/** The part of the channel registry that the history reads; neither method creates a channel. */
type HistoryChannels = Pick<ChannelRegistryManager, 'getChannelsByScope' | 'getUnmutedChannels'>;

/**
 * Maximum number of unmuted server channels to search for history.
 * Capped to limit API calls.
 */
const MAX_CHANNELS = 3;

/** Failure source label for the person's DM channel (its channel ID is not surfaced). */
const DM_SOURCE = 'dm';

/** Failure source label for the unmuted guild channel listing. */
const GUILD_CHANNELS_SOURCE = 'guild-channels';

/**
 * Maximum characters per message content (excluding author name prefix).
 * Keeps entries compact for context injection.
 */
const MAX_CONTENT_LENGTH = 200;

/**
 * Minimal typed shape of a raw Discord message from MCPMessageSearchService.
 * All fields optional — access is guarded with `??` in conversion helpers.
 */
interface RawDiscordMessage {
    id?:        string
    timestamp?: string
    author?:    { id?: string, displayName?: string, username?: string }
    content?:   string
}

interface SearchedMessage {
    id:      string
    message: RawDiscordMessage
}

/** One channel search: the messages read, whether more matched, and the failure if it threw. */
interface ChannelSearch {
    messages:  SearchedMessage[]
    truncated: boolean
    failure:   HistoryFetchFailure | undefined
}

/** The person whose messages are read; when the id is known, the user name does not count. */
interface Author { username: string, id?: string }

/**
 * Search one channel for the newest messages that the person wrote, retaining messages collected
 * before a malformed response fails. A thrown search is logged and reported as this
 * channel's failure without discarding the valid prefix. `truncated` is set when the search
 * hit its fetch cap or returned only a page of the matches.
 */
async function searchChannel(
    searchService: MCPMessageSearchService,
    channelId:     string,
    source:        string,
    author:        Author,
    { startTime, endTime, maxMessages: limit }: HistoryFetchParams
): Promise<ChannelSearch> {
    const messages: SearchedMessage[] = [];
    try {
        const result = await searchService.searchMessages({ channelId, author, startTime, endTime, limit, keep: 'newest' });
        for(const msg of result.messages as RawDiscordMessage[]) {
            const id = msg.id;
            if(id) {
                // Stryker disable next-line llm: id is truthy under the enclosing guard, so adding a fallback is behaviorally identical.
                messages.push({ id, message: msg });
            }
        }
        const truncated = result.metadata.coverage === 'limitReached' || result.overflow !== undefined;
        return { messages, truncated, failure: undefined };
    } catch (err) {
        logger.warn({ err, channelId }, 'DiscordHistoryProvider: channel search failed');
        return { messages, truncated: false, failure: { source, category: 'transient', error: err } };
    }
}

/** Search one channel under the caller's author, window and limit, labelling any failure with `source`. */
type SearchOne = (channelId: ChannelId, source: string) => Promise<ChannelSearch>;

/** A source whose channel lookup threw before any search: no messages, one transient failure. */
function lookupFailure(source: string, err: unknown): ChannelSearch {
    return { messages: [], truncated: false, failure: { source, category: 'transient', error: err } };
}

/**
 * Search the existing DM channel with the person: the one whose recipient has their id, or, when
 * no id is known, the one that the registry names `@username`. It is searched muted or not, and
 * never created. A lookup that throws becomes a `dm` failure so the server channels are still
 * searched; without a DM channel nothing is searched.
 */
async function searchDM(channels: HistoryChannels, author: Author, search: SearchOne): Promise<ChannelSearch[]> {
    const dmName = `@${normalizeIdentifierValue(author.username)}`;
    let dmChannelId: ChannelId | undefined;
    try {
        const directChannels = await channels.getChannelsByScope(DM_SCOPE);
        dmChannelId = directChannels.find(channel => (author.id === undefined
            ? normalizeIdentifierValue(channel.channelName) === dmName
            : channel.recipientId === author.id))?.channelId;
    } catch (err) {
        logger.warn({ err }, 'DiscordHistoryProvider: DM channel lookup failed');
        return [lookupFailure(DM_SOURCE, err)];
    }
    return dmChannelId === undefined ? [] : [await search(dmChannelId, DM_SOURCE)];
}

/**
 * Coverage across the attempted channel searches: complete when none failed,
 * unavailable when every attempted search failed, partial otherwise. With no
 * channel to search there is nothing unobserved, so that is complete.
 */
function channelCoverage(attempts: number, failures: number): HistoryFetchResult['coverage'] {
    if(failures === 0) {
        return 'complete';
    }
    // Stryker disable next-line LlmComparison: failures is the length of a list built from the attempted searches, so it never exceeds attempts and `failures >= attempts` selects the same arm as `===`. Other LlmComparison mutants of this line are observable and are pinned by history-provider.test.ts "keeps guild channel results and reports a dm failure when the DM channel lookup throws" and "reports unavailable coverage when every attempted channel search throws".
    return failures === attempts ? 'unavailable' : 'partial';
}

/** Merge in channel order so the first DM or guild occurrence wins each message ID. */
function appendUnseen(searches: ChannelSearch[]): RawDiscordMessage[] {
    const seenIds = new Set<string>();
    const out: RawDiscordMessage[] = [];
    for(const { id, message } of searches.flatMap(search => search.messages)) {
        if(!seenIds.has(id)) {
            seenIds.add(id);
            out.push(message);
        }
    }
    return out;
}

/**
 * Convert a raw message object from the search service to a HistoryEntry.
 */
function toHistoryEntry(msg: RawDiscordMessage): HistoryEntry {
    // Stryker disable next-line NumberLiteralValue: MCPMessageSearchService requires timestamp and the production fetcher constructs it with createdAt.toISOString().
    const timestamp  = msg.timestamp ?? new Date(0).toISOString();
    const author     = msg.author;
    const rawContent = msg.content ?? '';
    // `slice(0, limit)` preserves shorter strings and bounds longer ones, so one operation
    // expresses the runtime contract without a redundant boundary branch.
    const content    = rawContent.slice(0, MAX_CONTENT_LENGTH);
    const authorName = author?.displayName ?? author?.username ?? 'unknown';

    return { platform: 'discord', timestamp, summary: `${authorName}: ${content}` };
}

/**
 * Discord-specific history provider.
 *
 * Fetches the newest messages that a person wrote, found by their Discord user id (when the
 * scope carries one) or else by their exact user name, from:
 * - The existing DM channel with that person
 * - Up to 3 unmuted server channels, never the DM channel of someone else; when more are
 *   unmuted, the unsearched ones mark the result truncated
 *
 * Results are deduplicated by message ID before returning. Each failed DM lookup,
 * channel listing or channel search is reported as a failure without discarding the
 * other sources; coverage is partial when some sources were read and unavailable
 * when none were.
 */
export class DiscordHistoryProvider implements PlatformHistoryProvider {
    readonly platform = 'discord';

    constructor(
        private readonly searchService:   MCPMessageSearchService,
        private readonly channelRegistry: HistoryChannels
    ) {}

    async fetchHistory(params: HistoryFetchParams): Promise<HistoryFetchResult> {
        const { identifier: username, scope } = params;
        const author: Author = { username, ...(scope?.platform === 'discord' && { id: scope.discordUserId }) };
        const search: SearchOne = async (channelId, source) => searchChannel(this.searchService, channelId, source, author, params);
        // Step 1: search the existing DM channel with the person
        const searches = await searchDM(this.channelRegistry, author, search);

        // Step 2: search up to MAX_CHANNELS unmuted server channels
        const guild = await this.searchGuildChannels(search);
        searches.push(...guild.searches);

        // Step 3: convert to HistoryEntry[] and report per-source coverage
        const failures = searches.flatMap(channelSearch => channelSearch.failure ?? []);
        return {
            platform:  'discord',
            entries:   appendUnseen(searches).map(msg => toHistoryEntry(msg)),
            coverage:  channelCoverage(searches.length, failures.length),
            truncated: guild.channelsSkipped || searches.some(channelSearch => channelSearch.truncated),
            failures,
        };
    }

    /**
     * Search the first MAX_CHANNELS unmuted server channels concurrently; the registry lists
     * direct messages as well, which are left out before the cap. A listing that
     * throws becomes one `guild-channels` failure; channels left out by the cap are
     * reported as `channelsSkipped` so the result is marked truncated.
     */
    private async searchGuildChannels(search: SearchOne): Promise<{ searches: ChannelSearch[], channelsSkipped: boolean }> {
        let serverChannels: Awaited<ReturnType<HistoryChannels['getUnmutedChannels']>>;
        try {
            const unmutedChannels = await this.channelRegistry.getUnmutedChannels();
            serverChannels = unmutedChannels.filter(channel => !isDmScope(channel.guildId));
        } catch (err) {
            logger.warn({ err }, 'DiscordHistoryProvider: unmuted channel listing failed');
            return { searches: [lookupFailure(GUILD_CHANNELS_SOURCE, err)], channelsSkipped: false };
        }
        // Slicing preserves the channel content for fewer than MAX_CHANNELS runtime entries.
        const channelsToSearch = serverChannels.slice(0, MAX_CHANNELS);
        const searches = await Promise.all(channelsToSearch.map(async channel =>
            search(channel.channelId, `channel:${channel.channelId}`)));
        return { searches, channelsSkipped: serverChannels.length > MAX_CHANNELS };
    }
}

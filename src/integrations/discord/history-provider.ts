import { logger } from '@hughescr/logger';
import type { ChannelRegistryManager } from './channel-registry';
import { DM_SCOPE, isDmScope, type ChannelId } from './types';
import type { HistoryEntry, HistoryFetchFailure, HistoryFetchParams, HistoryFetchResult, MCPMessageSearchService, PlatformHistoryProvider } from '@/agent';
import { DiscordError } from '@/errors';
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

/** The person whose history is read; when the id is known, the user name does not count. */
interface Author { username: string, id?: string }

/** Which messages of a channel count. */
type MessageFilter = Pick<Parameters<MCPMessageSearchService['searchMessages']>[0], 'author' | 'skipEmpty'>;

/**
 * Search one channel for the newest messages that pass the filter, retaining messages collected
 * before a malformed response fails. A thrown search is logged and reported as this
 * channel's failure without discarding the valid prefix. `truncated` is set when the search
 * hit its fetch cap or returned only a page of the matches.
 */
async function searchChannel(
    searchService: MCPMessageSearchService,
    channelId:     string,
    source:        string,
    filter:        MessageFilter,
    { startTime, endTime, maxMessages: limit }: HistoryFetchParams
): Promise<ChannelSearch> {
    const messages: SearchedMessage[] = [];
    try {
        const result = await searchService.searchMessages({ channelId, ...filter, startTime, endTime, limit, keep: 'newest' });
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

/** Search one channel under the caller's window and limit, labelling any failure with `source`. */
type SearchOne = (channelId: ChannelId, source: string, filter?: MessageFilter) => Promise<ChannelSearch>;

/** A source whose channel or participants could not be resolved before a search. */
function lookupFailure(source: string, err: unknown): ChannelSearch {
    return { messages: [], truncated: false, failure: { source, category: 'transient', error: err } };
}

/**
 * Search the existing DM channel with the person: the one whose recipient has their id, or, when
 * no id is known, the one that the registry names `@username`. It is searched muted or not, and
 * never created. Only the recipient and this bot are included, by ID, and messages with neither
 * text nor a file (the bot's cards that are only an embed) do not count. If a matched channel lacks
 * either participant ID, or the lookup throws, report a `dm` failure and still search the server
 * channels. With no matching DM channel there is nothing to search.
 */
async function searchDM(
    channels:     HistoryChannels,
    author:       Author,
    getBotUserId: () => string | undefined,
    search:       SearchOne
): Promise<ChannelSearch[]> {
    const dmName = `@${normalizeIdentifierValue(author.username)}`;
    let dmChannel: Awaited<ReturnType<HistoryChannels['getChannelsByScope']>>[number] | undefined;
    try {
        const directChannels = await channels.getChannelsByScope(DM_SCOPE);
        dmChannel = directChannels.find(channel => (author.id === undefined
            ? normalizeIdentifierValue(channel.channelName) === dmName
            : channel.recipientId === author.id));
    } catch (err) {
        logger.warn({ err }, 'DiscordHistoryProvider: DM channel lookup failed');
        return [lookupFailure(DM_SOURCE, err)];
    }

    if(dmChannel === undefined) {
        return [];
    }
    const botUserId = getBotUserId();
    if(dmChannel.recipientId === undefined || botUserId === undefined) {
        logger.warn({ channelId: dmChannel.channelId }, 'DiscordHistoryProvider: DM participant ID is unavailable');
        return [lookupFailure(DM_SOURCE, new DiscordError('Discord DM participant ID is unavailable'))];
    }
    return [await search(dmChannel.channelId, DM_SOURCE, { author: { ids: [dmChannel.recipientId, botUserId] }, skipEmpty: true })];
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
 * Fetches the newest messages from:
 * - The existing DM channel with that person: messages from both participants, by Discord ID.
 * - Up to 3 unmuted server channels: messages from the person only, by ID when known or exact
 *   username otherwise. When more channels are unmuted, the unsearched ones mark the result
 *   truncated. Other people's DMs are never searched.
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
        private readonly channelRegistry: HistoryChannels,
        private readonly getBotUserId:    () => string | undefined
    ) {}

    async fetchHistory(params: HistoryFetchParams): Promise<HistoryFetchResult> {
        const { identifier: username, scope } = params;
        const author: Author = { username, ...(scope?.platform === 'discord' && { id: scope.discordUserId }) };
        const writtenByAuthor: MessageFilter = { author };
        const search: SearchOne = async (channelId, source, filter = writtenByAuthor) =>
            searchChannel(this.searchService, channelId, source, filter, params);
        // Step 1: search the existing DM channel with the person
        const searches = await searchDM(this.channelRegistry, author, this.getBotUserId, search);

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

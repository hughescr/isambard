/**
 * LiveSignals aggregator
 *
 * Exposes `snapshot(): Promise<Signal[]>` — a list of cheap, in-memory signals
 * representing "right now" context for idle-status generation.
 *
 * Each signal is { kind, label, content } where:
 *   kind    — identifies the signal type (e.g. 'perch', 'time', 'tool')
 *   label   — short bracket label used in the menu (e.g. 'perch')
 *   content — the body text that follows the bracket label
 *
 * Step 2 signals (in-memory only, no network):
 *   - perch            current slot hint text (or "between slots" line)
 *   - perch-next       next slot hint, prefixed with hours-until
 *   - time             time-of-day bucket (e.g. "late morning")
 *   - day              day-of-week + time-of-day descriptor
 *   - tool             most-recent tool name + relative time ago
 *   - channel          most-recent channel + relative time ago
 *   - previous         previous idle status text (anti-rut hint for Step 3)
 *
 * Step 4 signals (network-fetched, TTL-cached, feature-flag gated):
 *   - bsky-discover    top posts from Bluesky discover feed
 *   - bsky-notifications  recent unread Bluesky notifications (single summary)
 *   - activity         recent activity events (auto-logged and manual logEvent)
 *
 * Time-of-day bucket mapping (24-hour local time):
 *   0–4    deep night
 *   5–6    pre-dawn
 *   7–8    early morning
 *   9–11   late morning
 *   12–13  midday
 *   14–15  early afternoon
 *   16–17  late afternoon
 *   18–20  evening
 *   21–22  late evening
 *   23     late night
 */

import { logger } from '@hughescr/logger';
import { DateTime } from 'luxon';
import { getSlotConfig, getSlotForHour, getNextSlot } from './perch/schedule';
import type { ChannelId } from './types';
import type { IdleSignalsConfig } from '@/config';
import type { BlueskyClient, BskyFeedItem, BskyNotification } from '@/integrations/bsky';
import type { MemoryToolItemData } from '@/storage';

// ============================================================================
// Public interfaces
// ============================================================================

/**
 * A single "right now" signal for idle status generation.
 */
export interface Signal {
    /** Signal type identifier (e.g. 'perch', 'tool', 'channel', 'time') */
    kind:    string
    /** Short bracket label used in the numbered menu (e.g. 'perch') */
    label:   string
    /** Body text that goes after the bracket label */
    content: string
}

/** A recent tool invocation entry. */
export interface RecentTool {
    toolName:  string
    timestamp: number
}

/** A recent channel post entry. */
export interface RecentChannel {
    channelId: ChannelId
    timestamp: number
}

/** Initial bootstrap fetch timeout (ms): wait at most this long on the very first call. */
const BOOTSTRAP_TIMEOUT_MS = 2000;

/**
 * Give a cold signal fetch one short chance to finish without delaying idle status indefinitely.
 * Cancels the timeout once the race settles, so a fetch that wins does not leave a timer pending
 * for the rest of the window.
 */
async function waitForBootstrap(refresh: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            refresh,
            new Promise<void>((resolve) => { timer = setTimeout(resolve, BOOTSTRAP_TIMEOUT_MS); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Dependencies injected into the LiveSignals aggregator.
 * All deps are synchronous or callback-based to keep snapshot() fast.
 */
export interface LiveSignalsDeps {
    /** IANA timezone name for local-time computations (e.g. 'America/Los_Angeles') */
    timezone:           string
    /** Injectable clock for tests; defaults to () => DateTime.now().setZone(timezone) */
    now?:               () => DateTime
    /** Ring-buffer reader for recent tool invocations */
    getRecentTools:     () => readonly RecentTool[]
    /** Ring-buffer reader for recent channel posts */
    getRecentChannels:  () => readonly RecentChannel[]
    /** Resolve a channel ID to a human name (e.g. '#general'); may return undefined */
    resolveChannelName: (id: ChannelId) => string | undefined
    /** Read the previous idle status text; undefined on cold start */
    getPreviousStatus:  () => string | undefined

    // ---- Step 4: network-fetched signal deps (all optional) ----

    /** Bluesky client for fetching feed and notification signals */
    bskyClient?:            BlueskyClient
    /** Feature flags and TTL overrides for network-fetched signals */
    idleSignalsConfig?:     IdleSignalsConfig
    /**
     * Callback for loading recent activity log events.
     * Receives a limit; returns MemoryToolItemData[] sorted ascending by updatedAt.
     */
    loadRecentActivityLog?: (limit: number) => Promise<MemoryToolItemData[]>
}

/**
 * Internal extension of LiveSignalsDeps for test injection.
 * Adds the injectable clock for TTL math — NOT exported from the barrel
 * so the `nowMs` field is not part of the public API surface.
 */
export interface LiveSignalsDepsInternal extends LiveSignalsDeps {
    /** Injectable "current wall-clock ms" for TTL math in tests */
    nowMs?: () => number
}

// ============================================================================
// Time-of-day bucket mapping
// ============================================================================

/**
 * Map a local hour (0–23) to a short time-of-day descriptor string.
 *
 * Bucket boundaries:
 *   0–4    deep night
 *   5–6    pre-dawn
 *   7–8    early morning
 *   9–11   late morning
 *   12–13  midday
 *   14–15  early afternoon
 *   16–17  late afternoon
 *   18–20  evening
 *   21–22  late evening
 *   23     late night
 */
function timeOfDayBucket(hour: number): string {
    // Stryker disable next-line llm: Luxon DateTime.hour is an integer (or NaN), so <= 4 and < 5 agree on every value.
    if(hour <= 4) {
        return 'deep night';
    }
    if(hour <= 6) {
        return 'pre-dawn';
    }
    if(hour <= 8) {
        return 'early morning';
    }
    if(hour <= 11) {
        return 'late morning';
    }
    if(hour <= 13) {
        return 'midday';
    }
    if(hour <= 15) {
        return 'early afternoon';
    }
    if(hour <= 17) {
        return 'late afternoon';
    }
    if(hour <= 20) {
        return 'evening';
    }
    if(hour <= 22) {
        return 'late evening';
    }
    return 'late night';
}

/**
 * Day-of-week names (Luxon uses 1=Monday … 7=Sunday).
 */
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

/**
 * Format a relative duration in milliseconds as a short human string.
 * Returns strings like "3m ago", "1h ago", "just now".
 */
function relativeTime(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    if(seconds < 60) {
        return 'just now';
    }
    const minutes = Math.floor(seconds / 60);
    if(minutes < 60) {
        return `${minutes}m ago`;
    }
    const hours = Math.floor(minutes / 60);
    return `${hours}h ago`;
}

// ============================================================================
// Step 4 helpers
// ============================================================================

/** Maximum character length for a bsky post snippet in a signal. */
const BSKY_SNIPPET_MAX_CHARS = 120;

/**
 * Format a BskyFeedItem as a short signal content string.
 * Strips newlines, truncates to BSKY_SNIPPET_MAX_CHARS, appends author handle.
 */
function formatFeedItemContent(item: BskyFeedItem): string {
    // Stryker disable next-line llm: BskyPost.text is required string data, so an empty-string fallback returns the same value.
    const text = item.post.text.replaceAll('\n', ' ').trim();
    const snippet = text.length > BSKY_SNIPPET_MAX_CHARS
        ? `${text.slice(0, BSKY_SNIPPET_MAX_CHARS)}…`
        : text;
    // Stryker disable next-line llm: BskyAuthor.handle is required string data, so an empty-string fallback returns the same value.
    const handle = item.post.author.handle;
    return `"${snippet}" — @${handle}`;
}

/**
 * Summarise a list of BskyNotification objects into a single short string.
 * Returns undefined when there are no notifications.
 */
function summariseNotifications(notifications: BskyNotification[]): string | undefined {
    // Count by reason; mention/reply/quote are grouped as "mentions" in the summary
    const mentionCount = notifications.filter(n => n.reason === 'mention' || n.reason === 'reply' || n.reason === 'quote').length;
    const likeCount    = notifications.filter(n => n.reason === 'like').length;
    const repostCount  = notifications.filter(n => n.reason === 'repost').length;
    const followCount  = notifications.filter(n => n.reason === 'follow').length;

    const parts: string[] = [];
    if(mentionCount > 0) {
        // Stryker disable next-line ArrayMethodSwap: mention is the first possible part, so push and unshift both insert at index 0.
        parts.push(`${mentionCount} mention${mentionCount === 1 ? '' : 's'}`);
    }
    if(likeCount > 0) {
        parts.push(`${likeCount} like${likeCount === 1 ? '' : 's'}`);
    }
    if(repostCount > 0) {
        parts.push(`${repostCount} repost${repostCount === 1 ? '' : 's'}`);
    }
    if(followCount > 0) {
        parts.push(`${followCount} new follower${followCount === 1 ? '' : 's'}`);
    }

    if(parts.length === 0) {
        return undefined;
    }

    // Most recent notification author, if any
    const sorted = notifications.toSorted((a, b) => b.indexedAt.localeCompare(a.indexedAt));
    const latest = sorted[0]!;
    return `${parts.join(', ')} — latest from @${latest.author.handle}`;
}

/** Where a {@link SignalCache} gets its items. */
interface SignalCacheSource<T> {
    /** Names the source in the log when a fetch fails. */
    name:  string
    /** Age in ms above which the items are fetched again. */
    ttlMs: number
    /** Fetches the items. */
    load:  () => Promise<T[]>
    /** Millisecond clock. */
    now:   () => number
}

/**
 * The last items of one slow source.
 *
 * Items older than the TTL are still returned at once while new ones load. Only the very first
 * read waits for its fetch, and at most {@link BOOTSTRAP_TIMEOUT_MS}. Reads share one fetch, and a
 * failed fetch is logged and keeps the old items.
 */
class SignalCache<T> {
    private entry:    { items: T[], fetchedAt: number } | undefined;
    private inFlight: Promise<void> | undefined;

    constructor(private readonly source: SignalCacheSource<T>) {}

    /** The items, or undefined when the first fetch has failed or is still running. */
    async read(): Promise<T[] | undefined> {
        const fresh = this.freshItems();
        if(fresh !== undefined) {
            return fresh;
        }
        const refresh = this.inFlight ?? this.startRefresh();
        if(this.entry !== undefined) {
            return this.entry.items;
        }
        await waitForBootstrap(refresh);
        return this.freshItems();
    }

    private freshItems(): T[] | undefined {
        const nowMs = this.source.now();
        return this.entry !== undefined && nowMs - this.entry.fetchedAt <= this.source.ttlMs ? this.entry.items : undefined;
    }

    private startRefresh(): Promise<void> {
        const refresh = this.fetch().finally(() => {
            this.inFlight = undefined;
        });
        this.inFlight = refresh;
        return refresh;
    }

    private async fetch(): Promise<void> {
        try {
            const items = await this.source.load();
            this.entry = { items, fetchedAt: this.source.now() };
        } catch (err: unknown) {
            logger.debug({
                error: err instanceof Error ? err.message : String(err),
                msg:   `LiveSignals: ${this.source.name} fetch failed`,
            });
        }
    }
}

// ============================================================================
// LiveSignals class
// ============================================================================

/**
 * Aggregates cheap in-memory signals for idle status generation.
 *
 * Construct via `new LiveSignals(deps)` and call `snapshot()` to get the
 * current signal list.  Each call to `snapshot()` re-reads the in-memory
 * sources; the fetched ones go through a {@link SignalCache} each.
 *
 * `snapshot()` is fail-soft: if any individual signal source throws, that
 * signal is omitted and a debug log is emitted, but the remaining signals
 * are still returned.
 */
export class LiveSignals {
    private readonly deps: LiveSignalsDepsInternal;

    // Step 4 caches: absent when the source is missing or switched off
    private readonly discoverCache:      SignalCache<BskyFeedItem> | undefined;
    private readonly notificationsCache: SignalCache<BskyNotification> | undefined;
    private readonly activityCache:      SignalCache<MemoryToolItemData> | undefined;

    constructor(deps: LiveSignalsDeps | LiveSignalsDepsInternal) {
        this.deps = deps;

        const { bskyClient, idleSignalsConfig, loadRecentActivityLog } = deps;
        const now = (): number => this.getNowMs();
        if(bskyClient && idleSignalsConfig?.bskyDiscoverEnabled) {
            this.discoverCache = new SignalCache({
                name:  'bsky-discover',
                ttlMs: idleSignalsConfig.bskyDiscoverCacheMs,
                load:  async () => {
                    const { items } = await bskyClient.getFeed('discover', 5);
                    return items;
                },
                now,
            });
        }
        if(bskyClient && idleSignalsConfig?.bskyNotificationsEnabled) {
            this.notificationsCache = new SignalCache({
                name:  'bsky-notifications',
                ttlMs: idleSignalsConfig.bskyNotificationsCacheMs,
                load:  async () => {
                    const { notifications } = await bskyClient.getNotifications(20);
                    return notifications;
                },
                now,
            });
        }
        if(loadRecentActivityLog && idleSignalsConfig?.activityLogEnabled) {
            this.activityCache = new SignalCache({
                name:  'activity-log',
                ttlMs: idleSignalsConfig.activityLogCacheMs,
                load:  () => loadRecentActivityLog(10),
                now,
            });
        }
    }

    /**
     * Returns the current signal list.
     *
     * Uses Promise.allSettled internally so one failing signal source does
     * not prevent the others from being returned.
     */
    async snapshot(): Promise<Signal[]> {
        // Wrap each synchronous builder in a try-catch before passing to
        // allSettled so that synchronous throws are captured as rejections.
        const wrap = (fn: () => Signal | undefined): Promise<Signal | undefined> => {
            try {
                return Promise.resolve(fn());
            } catch (err) {
                // err is unknown here; wrap in Error if needed for the reject chain
                // The allSettled catch branch logs result.reason as a string anyway
                return Promise.reject(err instanceof Error ? err : new Error(String(err)));
            }
        };

        const results = await Promise.allSettled([
            wrap(() => this.perchSignal()),
            wrap(() => this.perchNextSignal()),
            wrap(() => this.timeSignal()),
            wrap(() => this.daySignal()),
            wrap(() => this.toolSignal()),
            wrap(() => this.channelSignal()),
            wrap(() => this.previousSignal()),
            // Step 4: network-fetched signals (async, TTL-cached)
            this.bskyDiscoverSignals(),
            this.bskyNotificationsSignal(),
            this.activitySignals(),
        ]);

        return this.collectResults(results);
    }

    /**
     * Collect fulfilled results from allSettled, flattening arrays, and log failures.
     */
    private collectResults(
        results: PromiseSettledResult<Signal | Signal[] | undefined>[]
    ): Signal[] {
        const signals: Signal[] = [];
        for(const result of results) {
            if(result.status === 'fulfilled') {
                // Stryker disable next-line llm: appendSignalValue appends nothing for undefined and nothing for [], so the fallback is inert.
                this.appendSignalValue(signals, result.value);
            } else {
                logger.debug({
                    error: result.reason instanceof Error ? result.reason.message : String(result.reason),
                    msg:   'LiveSignals: signal source threw, omitting',
                });
            }
        }
        return signals;
    }

    /**
     * Append a single signal, an array of signals, or nothing (undefined) to the accumulator.
     */
    private appendSignalValue(signals: Signal[], value: Signal | Signal[] | undefined): void {
        // Stryker disable next-line llm: value is an object, array, or undefined, so strict equality and truthiness checks agree.
        if(value === undefined) {
            return;
        }
        if(Array.isArray(value)) {
            for(const s of value) {
                signals.push(s);
            }
        } else {
            signals.push(value);
        }
    }

    // -------------------------------------------------------------------------
    // Private signal builders
    // -------------------------------------------------------------------------

    private getNow(): DateTime {
        const { now, timezone } = this.deps;
        return now ? now() : DateTime.now().setZone(timezone);
    }

    private getNowMs(): number {
        // Stryker disable next-line LlmNullish: nowMs is an optional function whose result is a number, so `nowMs?.() ?? Date.now()` selects the same clock as the ternary; the fallback clock itself is pinned by the exact-instant age test.
        return this.deps.nowMs ? this.deps.nowMs() : Date.now();
    }

    private perchSignal(): Signal {
        const dt = this.getNow();
        const slot = getSlotForHour(dt.hour);
        const config = getSlotConfig(slot);
        const content = config ? config.hint : 'between scheduled slots';
        return {
            kind:  'perch',
            label: 'perch',
            content,
        };
    }

    private perchNextSignal(): Signal | undefined {
        const dt = this.getNow();
        const nextSlot = getNextSlot(dt.hour);
        const nextConfig = getSlotConfig(nextSlot);
        if(!nextConfig) {
            return undefined;
        }

        // Compute hours until next slot starts
        const hoursUntil = ((nextConfig.startHour - dt.hour + 23) % 24) + 1;
        const prefix = `next slot in ${hoursUntil}h:`;
        return {
            kind:    'perch-next',
            label:   'perch-next',
            content: `${prefix} ${nextConfig.hint}`,
        };
    }

    private timeSignal(): Signal {
        const dt = this.getNow();
        return {
            kind:    'time',
            label:   'time',
            content: timeOfDayBucket(dt.hour),
        };
    }

    private daySignal(): Signal {
        const dt = this.getNow();
        // Luxon weekday: 1=Monday … 7=Sunday
        // Stryker disable next-line llm: valid weekdays map to [0,6], while invalid DateTime yields NaN; `% 7` changes neither lookup.
        const dayIndex = dt.weekday - 1;
        const dayName = DAY_NAMES[dayIndex] ?? 'Monday';
        // Stryker disable next-line llm: valid hours are [0,23], while invalid DateTime yields NaN; `% 24` changes neither bucket input.
        const timeBucket = timeOfDayBucket(dt.hour);
        return {
            kind:    'day',
            label:   'day',
            content: `${timeBucket} on a ${dayName}`,
        };
    }

    private toolSignal(): Signal | undefined {
        // Stryker disable next-line llm: the dependency contract requires an array, and the runtime producer always returns its array buffer, so `|| []` is inert.
        const tools = this.deps.getRecentTools();
        // Stryker disable next-line NumberLiteralValue: the producer is a dense push/shift buffer, so this fallback only runs when empty and every index reads undefined.
        const latest = tools[tools.length - 1] ?? tools[0];
        if(!latest) {
            return undefined;
        }
        const ago = relativeTime(this.getNowMs() - latest.timestamp);
        return {
            kind:    'tool',
            label:   'tool',
            content: `${ago}: ${latest.toolName}`,
        };
    }

    private channelSignal(): Signal | undefined {
        const channels = this.deps.getRecentChannels();
        // Stryker disable next-line llm,NumberLiteralValue: the producer is a dense push/shift buffer, so this fallback only runs when empty and every index reads undefined.
        const latest = channels[channels.length - 1] ?? channels[0];
        if(!latest) {
            return undefined;
        }
        const name = this.deps.resolveChannelName(latest.channelId);
        const displayName = name === undefined ? `#?${latest.channelId}` : `#${name}`;
        const ago = relativeTime(this.getNowMs() - latest.timestamp);
        return {
            kind:    'channel',
            label:   'channel',
            content: `${ago}: ${displayName}`,
        };
    }

    private previousSignal(): Signal | undefined {
        const prev = this.deps.getPreviousStatus();
        if(!prev) {
            return undefined;
        }
        return {
            kind:    'previous',
            label:   'previous',
            content: prev,
        };
    }

    // -------------------------------------------------------------------------
    // Step 4: TTL-cached network signal helpers
    // -------------------------------------------------------------------------

    /** Returns the cached bsky-discover feed items, one signal each. */
    private async bskyDiscoverSignals(): Promise<Signal[] | undefined> {
        const items = await this.discoverCache?.read();
        return items?.map(item => ({
            kind:    'bsky-discover',
            label:   'bsky-discover',
            content: formatFeedItemContent(item),
        }));
    }

    /** Returns a single bsky-notifications signal summarising recent notifications. */
    private async bskyNotificationsSignal(): Promise<Signal | undefined> {
        const items = await this.notificationsCache?.read();
        const summary = items && summariseNotifications(items);
        if(summary === undefined) {
            return undefined;
        }
        return { kind: 'bsky-notifications', label: 'bsky-notifications', content: summary };
    }

    /**
     * Returns up to 3 activity signals from the recent activity log.
     * Includes both auto-logged (/events/activity/{type}/{ts}) and manual
     * logEvent (/events/{type}/{ts}) entries. Renders each as "type relative-time ago".
     */
    private async activitySignals(): Promise<Signal[] | undefined> {
        const items = await this.activityCache?.read();
        return items && this.buildActivitySignals(items);
    }

    private buildActivitySignals(items: MemoryToolItemData[]): Signal[] {
        const nowMs = this.getNowMs();
        // Take the last 3 items (most recent in ascending sort). No tag filter —
        // the 2-hour window query already scopes to the events layer and includes
        // both auto-logged (/events/activity/{type}/{ts}) and manual (/events/{type}/{ts}) entries.
        const recent = items.slice(-3);
        const signals: Signal[] = [];
        for(const item of recent) {
            const pathParts = item.path.split('/');
            // Auto-logged activity uses the established exact five-part namespace.
            // A five-part manual eventType beginning "activity/" is inherently
            // ambiguous and retains that pre-existing auto interpretation.
            const isAutoLoggedActivity = pathParts.length === 5 && pathParts[2] === 'activity';
            const isManualEvent = pathParts.length >= 4 && pathParts[1] === 'events';
            let activityType = pathParts[2] ?? 'event';
            if(isAutoLoggedActivity) {
                activityType = pathParts[3]!;
            } else if(isManualEvent) {
                activityType = pathParts.slice(2, -1).join('/') || 'event';
            }
            const updatedMs = new Date(item.updatedAt).getTime();
            const ago = relativeTime(nowMs - updatedMs);
            signals.push({
                kind:    'activity',
                label:   'activity',
                content: `${activityType} ${ago}`,
            });
        }
        return signals;
    }
}

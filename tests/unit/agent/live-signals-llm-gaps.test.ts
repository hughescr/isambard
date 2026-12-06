/**
 * Behavioural pins for LiveSignals found by LLM mutant discovery: clock sourcing, error
 * payloads, in-flight sharing and the post-wait cache read.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import * as loggerModule from '@hughescr/logger';
import { DateTime } from 'luxon';
import { LiveSignals, type LiveSignalsDepsInternal } from '@/agent/live-signals';
import type { BskyFeedItem, BskyNotification, BlueskyClient } from '@/integrations/bsky';
import type { MemoryToolItemData } from '@/storage';

const TIMEZONE = 'America/Los_Angeles';
/** Monday 2026-01-05 12:00 in Los Angeles (PST, UTC-8): exactly the midday bucket's first hour. */
const MIDDAY_LA = Date.parse('2026-01-05T20:00:00Z');
const TTL_MS = 60_000;

const NO_FEATURES = {
    bskyDiscoverEnabled:      false,
    bskyForYouEnabled:        false,
    bskyNotificationsEnabled: false,
    activityLogEnabled:       false,
    bskyDiscoverCacheMs:      TTL_MS,
    bskyForYouCacheMs:        TTL_MS,
    bskyNotificationsCacheMs: TTL_MS,
    activityLogCacheMs:       TTL_MS,
} as const;

function deps(overrides: Partial<LiveSignalsDepsInternal> = {}): LiveSignalsDepsInternal {
    return {
        timezone:           TIMEZONE,
        getRecentTools:     () => [],
        getRecentChannels:  () => [],
        resolveChannelName: () => undefined,
        getPreviousStatus:  () => undefined,
        ...overrides,
    };
}

function feedItem(text: string): BskyFeedItem {
    return {
        post: {
            uri:         'at://did:test/alice/1',
            cid:         'cid1',
            author:      { did: 'did:test:alice', handle: 'alice.bsky' },
            text,
            createdAt:   '2026-01-01T00:00:00Z',
            replyCount:  0,
            likeCount:   0,
            repostCount: 0,
            indexedAt:   '2026-01-01T00:00:00Z',
        },
    };
}

function notification(reason: BskyNotification['reason'], handle: string): BskyNotification {
    return { reason, uri: `at://did:test/${handle}/n1`, author: { did: `did:test:${handle}`, handle }, indexedAt: '2026-05-03T10:00:00Z' };
}

function activityItem(): MemoryToolItemData {
    return {
        path:        '/events/activity/perch-start/2026-01-01T00-00-00-000Z' as MemoryToolItemData['path'],
        content:     '[auto] perch-start happened',
        contentType: 'text/plain',
        metadata:    {},
        createdAt:   '2026-01-05T19:59:00Z',
        updatedAt:   '2026-01-05T19:59:00Z',
    };
}

function bskyClient(overrides: { getFeed?: BlueskyClient['getFeed'], getNotifications?: BlueskyClient['getNotifications'] }): BlueskyClient {
    return overrides as unknown as BlueskyClient;
}

/** A clock that replays `readings` in order, then repeats the last one. */
function scriptedClock(readings: number[]): () => number {
    let index = 0;
    return () => readings[Math.min(index++, readings.length - 1)];
}

describe('LiveSignals LLM-mutant gaps', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(MIDDAY_LA);
    });

    afterEach(() => {
        jest.clearAllTimers();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('clock sourcing', () => {
        test('without an injected clock the time and day signals use the current instant in the configured zone', async () => {
            const signals = await new LiveSignals(deps()).snapshot();

            expect(signals.find(signal => signal.kind === 'time')?.content).toBe('midday');
            expect(signals.find(signal => signal.kind === 'day')?.content).toBe('midday on a Monday');
        });

        test('an injected clock is used as given, in its own zone, not converted to the configured zone', async () => {
            const now = () => DateTime.fromISO('2026-01-05T12:00:00', { zone: 'UTC' });

            const signals = await new LiveSignals(deps({ now })).snapshot();

            expect(signals.find(signal => signal.kind === 'time')?.content).toBe('midday');
        });

        test('without an injected millisecond clock, ages are measured against the current instant exactly', async () => {
            const live = new LiveSignals(deps({ getRecentTools: () => [{ toolName: 'search', timestamp: MIDDAY_LA - 59_999 }] }));

            const signals = await live.snapshot();

            expect(signals.find(signal => signal.kind === 'tool')?.content).toBe('just now: search');
        });
    });

    describe('error payloads', () => {
        test('a synchronous signal source throwing a plain string is logged with that string', async () => {
            const debugSpy = spyOn(loggerModule.logger, 'debug');
            const signals = await new LiveSignals(deps({
                getRecentTools: () => {
                    throw 'ring buffer unplugged';
                },
            })).snapshot();

            expect(signals.some(signal => signal.kind === 'tool')).toBe(false);
            expect(debugSpy).toHaveBeenCalledWith({ error: 'ring buffer unplugged', msg: 'LiveSignals: signal source threw, omitting' });
        });

        test('a synchronous source throwing a non-Error object is stringified at the throw, before later sources run', async () => {
            const debugSpy = spyOn(loggerModule.logger, 'debug');
            let text = 'text at the throw';
            // An object whose string form changes after the tool source threw, to show when the text is captured.
            const thrown = { toString: () => text };
            await new LiveSignals(deps({
                getRecentTools: () => {
                    throw thrown;
                },
                getRecentChannels: () => {
                    text = 'text after the throw';
                    return [];
                },
            })).snapshot();

            expect(debugSpy).toHaveBeenCalledWith({ error: 'text at the throw', msg: 'LiveSignals: signal source threw, omitting' });
        });

        test('a failed discover fetch logs the error message under the discover failure message', async () => {
            const debugSpy = spyOn(loggerModule.logger, 'debug');
            const getFeed = mock(async () => {
                throw new Error('discover is down');
            });

            await new LiveSignals(deps({
                bskyClient:        bskyClient({ getFeed }),
                idleSignalsConfig: { ...NO_FEATURES, bskyDiscoverEnabled: true },
            })).snapshot();

            expect(debugSpy).toHaveBeenCalledWith({ error: 'discover is down', msg: 'LiveSignals: bsky-discover fetch failed' });
        });

        test('a notifications fetch failing with a plain string logs that string', async () => {
            const debugSpy = spyOn(loggerModule.logger, 'debug');
            const getNotifications = mock(async () => {
                throw 'notifications offline';
            });

            await new LiveSignals(deps({
                bskyClient:        bskyClient({ getNotifications }),
                idleSignalsConfig: { ...NO_FEATURES, bskyNotificationsEnabled: true },
            })).snapshot();

            expect(debugSpy).toHaveBeenCalledWith({ error: 'notifications offline', msg: 'LiveSignals: bsky-notifications fetch failed' });
        });

        test('an activity-log load failing with a plain string logs that string', async () => {
            const debugSpy = spyOn(loggerModule.logger, 'debug');

            await new LiveSignals(deps({
                loadRecentActivityLog: async () => {
                    throw 'activity store offline';
                },
                idleSignalsConfig: { ...NO_FEATURES, activityLogEnabled: true },
            })).snapshot();

            expect(debugSpy).toHaveBeenCalledWith({ error: 'activity store offline', msg: 'LiveSignals: activity-log fetch failed' });
        });
    });

    describe('notification summary', () => {
        test.each<[BskyNotification['reason'], string]>([
            ['quote', '1 mention — latest from @carol.bsky'],
            ['repost', '1 repost — latest from @carol.bsky'],
        ])('a lone %s is summarised as exactly "%s"', async (reason, expected) => {
            const getNotifications = mock(async () => ({ notifications: [notification(reason, 'carol.bsky')] }));

            const signals = await new LiveSignals(deps({
                bskyClient:        bskyClient({ getNotifications }),
                idleSignalsConfig: { ...NO_FEATURES, bskyNotificationsEnabled: true },
            })).snapshot();

            expect(signals.find(signal => signal.kind === 'bsky-notifications')?.content).toBe(expected);
        });
    });

    describe('cold-start refresh sharing', () => {
        test('two concurrent cold snapshots share one discover fetch', async () => {
            const getFeed = mock(async () => {
                await Promise.resolve();
                return { items: [feedItem('shared')] };
            });
            const live = new LiveSignals(deps({
                bskyClient:        bskyClient({ getFeed }),
                idleSignalsConfig: { ...NO_FEATURES, bskyDiscoverEnabled: true },
            }));

            const [first, second] = await Promise.all([live.snapshot(), live.snapshot()]);

            expect(getFeed).toHaveBeenCalledTimes(1);
            expect(first.filter(signal => signal.kind === 'bsky-discover')).toHaveLength(1);
            expect(second.filter(signal => signal.kind === 'bsky-discover')).toHaveLength(1);
        });

        test('two concurrent cold snapshots share one activity-log load', async () => {
            const loadRecentActivityLog = mock(async () => {
                await Promise.resolve();
                return [activityItem()];
            });
            const live = new LiveSignals(deps({
                loadRecentActivityLog,
                idleSignalsConfig: { ...NO_FEATURES, activityLogEnabled: true },
            }));

            const [first, second] = await Promise.all([live.snapshot(), live.snapshot()]);

            expect(loadRecentActivityLog).toHaveBeenCalledTimes(1);
            expect(first.filter(signal => signal.kind === 'activity')).toHaveLength(1);
            expect(second.filter(signal => signal.kind === 'activity')).toHaveLength(1);
        });
    });

    describe('post-wait cache read', () => {
        test('a discover cache that is already stale by the time the cold wait ends is not served', async () => {
            // Clock reads: before the wait, when the fetch is stamped, and when the cache is re-read.
            const nowMs = scriptedClock([1000, 1000, 1000 + TTL_MS + 1]);
            const getFeed = mock(async () => ({ items: [feedItem('too late')] }));

            const signals = await new LiveSignals(deps({
                nowMs,
                bskyClient:        bskyClient({ getFeed }),
                idleSignalsConfig: { ...NO_FEATURES, bskyDiscoverEnabled: true },
            })).snapshot();

            expect(getFeed).toHaveBeenCalledTimes(1);
            expect(signals.some(signal => signal.kind === 'bsky-discover')).toBe(false);
        });

        test('an activity cache that is already stale by the time the cold wait ends is not served', async () => {
            const nowMs = scriptedClock([1000, 1000, 1000 + TTL_MS + 1]);
            const loadRecentActivityLog = mock(async () => [activityItem()]);

            const signals = await new LiveSignals(deps({
                nowMs,
                loadRecentActivityLog,
                idleSignalsConfig: { ...NO_FEATURES, activityLogEnabled: true },
            })).snapshot();

            expect(loadRecentActivityLog).toHaveBeenCalledTimes(1);
            expect(signals.some(signal => signal.kind === 'activity')).toBe(false);
        });
    });
});

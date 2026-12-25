/**
 * When the bot searches for missed messages after a lost connection. The events come in the order
 * in which `discord.js` 14 sends them; what the search finds is tested with the `InboxManager`.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Client } from 'discord.js';
import { mockLogger } from '../../../../setup';
import { setupReconnectCatchUp } from '@/integrations/discord/setup/reconnect-catchup';
import { createChannelId, type ChannelId } from '@/integrations/discord/types';

const positions = (at: string): ReadonlyMap<ChannelId, string> => new Map([[createChannelId('200000000000000001'), at]]);
const BEFORE = positions('2026-01-10T12:00:00.000Z');
/** The time of the first loss in each test. */
const LOST_AT = new Date('2026-01-10T12:30:00.000Z');
const LATER = positions('2026-01-10T13:00:00.000Z');
const LATER_AT = new Date('2026-01-10T13:30:00.000Z');

/** Runs the pending promise steps. */
async function settle(): Promise<void> {
    for(let turn = 0; turn < 20; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
    }
}

describe('setupReconnectCatchUp', () => {
    let discord: EventEmitter;
    /** What the bot did, in order. */
    let steps: string[];
    let inbox: { readPositions: ReturnType<typeof mock>, loadUnread: ReturnType<typeof mock>, totalUnread: number };
    let warmCache: ReturnType<typeof mock>;
    let submitCatchUp: ReturnType<typeof mock>;

    /** Records `step`, and settles as `outcome` does. */
    const does = <T>(step: string, outcome?: T) => mock(async () => {
        steps.push(step);
        return outcome;
    });

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(LOST_AT);
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
        // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
        discord = new EventEmitter();
        steps = [];
        inbox = { readPositions: does('positions', BEFORE), loadUnread: does('search'), totalUnread: 1 };
        warmCache = does('channels');
        submitCatchUp = does('submit');
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    function setup(recovered: Promise<void> = Promise.resolve()): void {
        setupReconnectCatchUp({
            client:          discord as unknown as Client, // boundary cast: only its events are used
            inboxManager:    inbox,
            channelRegistry: { warmCache },
            recovered,
            submitCatchUp,
        });
    }

    test.each(['shardReconnecting', 'shardDisconnect'])('reads the positions at %s, and after the new connection refreshes the channels, searches and submits', async (loss) => {
        setup();
        discord.emit(loss);
        expect(steps).toEqual(['positions']);
        await settle();
        expect(steps).toEqual(['positions']);

        jest.setSystemTime(LATER_AT);
        discord.emit('shardReady');
        await settle();
        expect(steps).toEqual(['positions', 'channels', 'search', 'submit']);
        expect(inbox.loadUnread.mock.calls).toEqual([[{ at: LOST_AT, positions: BEFORE }]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('searches from the first loss when the new connection fails again before it is ready', async () => {
        inbox.readPositions.mockImplementationOnce(async () => BEFORE).mockImplementation(async () => LATER);
        setup();
        discord.emit('shardReconnecting');
        jest.setSystemTime(LATER_AT);
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();

        expect(inbox.loadUnread.mock.calls).toEqual([[{ at: LOST_AT, positions: BEFORE }]]);
    });

    test('searches nothing after a resume, and a later loss reads the positions again', async () => {
        inbox.readPositions.mockImplementationOnce(async () => BEFORE).mockImplementation(async () => LATER);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardResume');
        await settle();
        expect(inbox.loadUnread).not.toHaveBeenCalled();

        jest.setSystemTime(LATER_AT);
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();
        expect(inbox.loadUnread.mock.calls).toEqual([[{ at: LATER_AT, positions: LATER }]]);
    });

    test('searches from the present positions after a new connection without a loss event, also after an earlier catch-up', async () => {
        inbox.readPositions.mockImplementationOnce(async () => BEFORE).mockImplementation(async () => LATER);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        jest.setSystemTime(LATER_AT);
        discord.emit('shardReady');
        await settle();

        expect(inbox.loadUnread.mock.calls).toEqual([[{ at: LOST_AT, positions: BEFORE }], [{ at: LATER_AT, positions: LATER }]]);
    });

    test('submits nothing when there is no unread mail', async () => {
        inbox.totalUnread = 0;
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();

        expect(steps).toEqual(['positions', 'channels', 'search']);
    });

    test('waits for the boot recovery', async () => {
        const recovery = Promise.withResolvers<void>();
        setup(recovery.promise);
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();
        expect(steps).toEqual(['positions']);

        recovery.resolve();
        await settle();
        expect(steps).toEqual(['positions', 'channels', 'search', 'submit']);
    });

    test('ends one catch-up before it starts the next', async () => {
        const told = Promise.withResolvers<void>();
        submitCatchUp.mockImplementationOnce(() => told.promise);
        setup();
        for(let loss = 0; loss < 2; loss += 1) {
            discord.emit('shardReconnecting');
            discord.emit('shardReady');
        }
        await settle();
        expect(steps).toEqual(['positions', 'positions', 'channels', 'search']);

        told.resolve();
        await settle();
        expect(steps).toEqual(['positions', 'positions', 'channels', 'search', 'channels', 'search', 'submit']);
    });

    const failure = new Error('disk I/O error');

    test('searches from the time of the loss when the positions at the loss cannot be read', async () => {
        inbox.readPositions.mockRejectedValueOnce(failure);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();

        expect(mockLogger.error.mock.calls).toEqual([[{ err: failure, msg: 'Cannot read the reading positions at the loss of the connection to Discord: the catch-up starts at the loss, or at an earlier saved position' }]]);
        expect(inbox.loadUnread.mock.calls).toEqual([[{ at: LOST_AT, positions: new Map() }]]);
        expect(submitCatchUp).toHaveBeenCalledTimes(1);
    });

    test('searches the known channels when the channel list cannot be refreshed', async () => {
        warmCache.mockRejectedValueOnce(failure);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();

        expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, msg: 'Cannot refresh the channel list after a new connection to Discord: searching the known channels' }]]);
        expect(steps).toEqual(['positions', 'search', 'submit']);
    });

    test('searches the known channels when the channel list is not refreshed within 15 seconds', async () => {
        warmCache.mockImplementationOnce(() => Promise.withResolvers<never>().promise);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();
        jest.advanceTimersByTime(14_999);
        await settle();
        expect(steps).toEqual(['positions']);

        jest.advanceTimersByTime(1);
        await settle();
        expect(steps).toEqual(['positions', 'search', 'submit']);
        expect(mockLogger.warn.mock.calls).toEqual([[{ limitMs: 15_000, msg: 'The refresh of the channel list after a new connection to Discord is slow: searching the known channels' }]]);
    });

    test.each([
        ['search', () => inbox.loadUnread],
        ['submission', () => submitCatchUp],
    ])('a failed %s is logged and does not stop the next catch-up', async (_what, failing) => {
        failing().mockRejectedValueOnce(failure);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, msg: 'Catch-up after a new connection to Discord failed' }]]);
        expect(steps).not.toContain('submit');

        discord.emit('shardReconnecting');
        discord.emit('shardReady');
        await settle();
        expect(steps.at(-1)).toBe('submit');
    });
});

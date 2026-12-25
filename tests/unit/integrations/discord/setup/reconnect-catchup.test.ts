/**
 * When the bot searches for missed messages after a lost connection. The events come in the order
 * in which `discord.js` 14 sends them; what the search finds is tested with the `InboxManager`.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Client } from 'discord.js';
import { mockLogger } from '../../../../setup';
import { setupReconnectCatchUp } from '@/integrations/discord/setup/reconnect-catchup';

/** Runs the pending promise steps. */
async function settle(): Promise<void> {
    for(let turn = 0; turn < 20; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time
        await Promise.resolve();
    }
}

describe('setupReconnectCatchUp', () => {
    let discord: EventEmitter;
    /** The messages of the gateway, before the client has handled them. */
    let gateway: EventEmitter;
    /** What the bot did, in order. */
    let steps: string[];
    let lookUpDirectChannels: ReturnType<typeof mock>;
    let submitCatchUp: ReturnType<typeof mock>;

    /** Records `step`. */
    const does = (step: string) => mock(async () => {
        steps.push(step);
    });
    /** Records `step`, without a promise. */
    const notes = (step: string) => mock(() => {
        steps.push(step);
    });
    const createInbox = () => ({
        noteConnectionLost:     notes('lost'),
        noteConnectionResumed:  does('resumed'),
        noteConnectionReplaced: notes('replaced'),
        noteServerAvailable:    mock((channelIds: readonly string[]) => {
            steps.push(`available ${channelIds.join(' ')}`);
        }),
        loadUnread: mock(async () => {
            steps.push('search');
            return 0;
        }),
        recordUnreadReported: does('record'),
        hasUnreported:        true,
    });
    let inbox: ReturnType<typeof createInbox>;

    beforeEach(() => {
        jest.useFakeTimers();
        mockLogger.warn.mockClear();
        // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
        discord = new EventEmitter();
        // eslint-disable-next-line unicorn/prefer-event-target -- discord.js emits through Node's EventEmitter
        gateway = new EventEmitter();
        steps = [];
        inbox = createInbox();
        lookUpDirectChannels = does('channels');
        submitCatchUp = does('submit');
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    function setup(recovered: Promise<void> = Promise.resolve()): void {
        setupReconnectCatchUp({
            client:          Object.assign(discord, { ws: gateway }) as unknown as Client, // boundary cast: only its events are used
            inboxManager:    inbox,
            channelRegistry: { lookUpDirectChannels },
            recovered,
            submitCatchUp,
        });
    }

    /** Discord starts a new session, and the client has all of it at once. */
    function replaceSession(): void {
        gateway.emit('READY', {}, 0);
        discord.emit('shardReady', 0);
    }

    test.each(['shardReconnecting', 'shardDisconnect'])('tells the inbox of %s at once, and after the new connection refreshes the channels, searches and submits', async (loss) => {
        setup();
        discord.emit(loss);
        expect(steps).toEqual(['lost']);
        await settle();
        expect(steps).toEqual(['lost']);

        replaceSession();
        expect(steps).toEqual(['lost', 'replaced']);
        await settle();
        expect(steps).toEqual(['lost', 'replaced', 'channels', 'search', 'submit']);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('tells the inbox of each loss when the new connection fails again before it is ready, and searches once', async () => {
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardReconnecting');
        replaceSession();
        await settle();

        expect(steps).toEqual(['lost', 'lost', 'replaced', 'channels', 'search', 'submit']);
    });

    test('tells the inbox of a new session at once, and searches when that session is ready', async () => {
        setup();
        gateway.emit('READY', {}, 0);
        await settle();
        expect(steps).toEqual(['replaced']);

        discord.emit('shardReady', 0);
        await settle();
        expect(steps).toEqual(['replaced', 'channels', 'search', 'submit']);
    });

    test('tells the inbox at once of the channels of each server that becomes available, and searches again for one after the session is ready, but not for each before that', async () => {
        setup();
        const sendServer = (...ids: string[]) => discord.emit('guildAvailable', { channels: { cache: new Map(ids.map(id => [id, {}])) } });
        gateway.emit('READY', {}, 0);
        sendServer('1', '2');
        sendServer('3');
        discord.emit('shardReady', 0);
        const start = ['replaced', 'available 1 2', 'available 3'];
        expect(steps).toEqual(start);
        await settle();
        expect(steps).toEqual([...start, 'channels', 'search', 'submit']);

        sendServer('4');
        expect(steps.at(-1)).toBe('available 4');
        await settle();
        expect(steps).toEqual([...start, 'channels', 'search', 'submit', 'available 4', 'channels', 'search', 'submit']);
    });

    test('searches once when a new session is lost before it is ready and then resumes, also when it is called ready later', async () => {
        setup();
        discord.emit('shardReconnecting');
        gateway.emit('READY', {}, 0);
        discord.emit('shardReconnecting');
        discord.emit('shardResume');
        await settle();
        const once = ['lost', 'replaced', 'lost', 'resumed', 'channels', 'search', 'submit'];
        expect(steps).toEqual(once);

        discord.emit('shardReady', 0);
        await settle();
        expect(steps).toEqual(once);
    });

    test('searches nothing after a resume, but does after a later loss', async () => {
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardResume');
        await settle();
        expect(steps).toEqual(['lost', 'resumed']);

        discord.emit('shardReconnecting');
        replaceSession();
        await settle();
        expect(steps).toEqual(['lost', 'resumed', 'lost', 'replaced', 'channels', 'search', 'submit']);
    });

    test('searches after a new connection without a loss event, also after an earlier catch-up', async () => {
        setup();
        discord.emit('shardReconnecting');
        replaceSession();
        replaceSession();
        await settle();

        expect(steps).toEqual(['lost', 'replaced', 'replaced', 'channels', 'search', 'submit', 'channels', 'search', 'submit']);
    });

    test('submits nothing when Izzy knows of all the unread mail, and records that', async () => {
        inbox.hasUnreported = false;
        setup();
        discord.emit('shardReconnecting');
        replaceSession();
        await settle();

        expect(steps).toEqual(['lost', 'replaced', 'channels', 'search', 'record']);
    });

    test('waits for the boot recovery', async () => {
        const recovery = Promise.withResolvers<void>();
        setup(recovery.promise);
        discord.emit('shardReconnecting');
        replaceSession();
        await settle();
        expect(steps).toEqual(['lost', 'replaced']);

        recovery.resolve();
        await settle();
        expect(steps).toEqual(['lost', 'replaced', 'channels', 'search', 'submit']);
    });

    test('ends one catch-up before it starts the next', async () => {
        const told = Promise.withResolvers<void>();
        submitCatchUp.mockImplementationOnce(() => told.promise);
        setup();
        for(let loss = 0; loss < 2; loss += 1) {
            discord.emit('shardReconnecting');
            replaceSession();
        }
        const events = ['lost', 'replaced', 'lost', 'replaced'];
        await settle();
        expect(steps).toEqual([...events, 'channels', 'search']);

        told.resolve();
        await settle();
        expect(steps).toEqual([...events, 'channels', 'search', 'channels', 'search', 'submit']);
    });

    const failure = new Error('disk I/O error');

    test('a resume that cannot be recorded is logged, and does not stop the next catch-up', async () => {
        inbox.noteConnectionResumed.mockRejectedValueOnce(failure);
        setup();
        discord.emit('shardReconnecting');
        discord.emit('shardResume');
        await settle();
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, msg: 'Cannot record that the connection to Discord resumed: a later search can list answered messages again' }]]);

        replaceSession();
        await settle();
        expect(steps.at(-1)).toBe('submit');
    });

    test('does not wait for the names of the direct channels', async () => {
        lookUpDirectChannels.mockImplementationOnce(() => Promise.withResolvers<never>().promise);
        setup();
        discord.emit('shardReconnecting');
        replaceSession();
        await settle();
        expect(steps).toEqual(['lost', 'replaced', 'search', 'submit']);
    });

    test.each([
        ['search', true, () => inbox.loadUnread],
        ['submission', true, () => submitCatchUp],
        ['record', false, () => inbox.recordUnreadReported],
    ])('a failed %s is logged and does not stop the next catch-up', async (_what, hasUnreported, failing) => {
        inbox.hasUnreported = hasUnreported;
        failing().mockRejectedValueOnce(failure);
        setup();
        discord.emit('shardReconnecting');
        replaceSession();
        await settle();
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: failure, msg: 'Catch-up after a new connection to Discord failed' }]]);
        expect(steps).not.toContain('submit');
        expect(steps).not.toContain('record');

        discord.emit('shardReconnecting');
        replaceSession();
        await settle();
        expect(steps.at(-1)).toBe(hasUnreported ? 'submit' : 'record');
    });
});

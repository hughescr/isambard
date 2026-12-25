/**
 * Tests for the health notifier (Q5 / plan amendment B2).
 */
import { describe, test, expect, beforeEach, mock, type Mock } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import {
    createHealthNotifier,
    DEFAULT_HEALTH_OUTAGE_WINDOW_MS,
    DEFAULT_HEALTH_ALREADY_REPORTED_CAPACITY
} from '@/agent/session/health-notification';
import type { NotifyFn, NotifyParams } from '@/agent/session/notification-bridge';
import type { ServiceHealthChange } from '@/services';
import type { HealthState } from '@/services/types';

function change(overrides: Partial<ServiceHealthChange> = {}): ServiceHealthChange {
    return {
        service:       'discord',
        previousState: 'online',
        newState:      'offline',
        epoch:         0,
        timestamp:     new Date(0),
        ...overrides,
    };
}

describe('createHealthNotifier', () => {
    let clock: FakeClock;
    let notify: Mock<NotifyFn>;

    beforeEach(() => {
        clock = new FakeClock(0);
        // Default: every flush is delivered — matches an already-open, attached conductor.
        // Individual tests override this (mockReturnValueOnce(false)) to model a flush that
        // finds the bridge not yet ready.
        notify = mock((_params: NotifyParams) => true);
    });

    test.each<HealthState>(['online', 'starting', 'recovering'])('%s -> offline is an outage: it wakes once, at the end of the window', (previousState) => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ previousState, newState: 'offline', service: 'bsky', epoch: 3 }));
        expect(notify).not.toHaveBeenCalled();
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify.mock.calls).toEqual([[{ source: 'health', wake: true, key: 'bsky:3', text: 'Service(s) offline: bsky' }]]);
    });

    test.each<[HealthState, HealthState]>([
        ['offline', 'online'],
        ['offline', 'recovering'],
        ['offline', 'offline'],
        ['starting', 'online'],
        ['recovering', 'online'],
    ])('%s -> %s is announced at once, without a wake and without a batch', (previousState, newState) => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ previousState, newState, service: 'bsky', epoch: 3 }));

        expect(notify.mock.calls).toEqual([[{ source: 'health', wake: false, key: `bsky:3:${newState}`, text: `bsky: ${previousState} -> ${newState}` }]]);
        expect(clock.pending()).toBe(0);
    });

    test('an online <-> recovering flap announces each transition, without a wake', () => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ previousState: 'online', newState: 'recovering' }));
        notifier.report(change({ previousState: 'recovering', newState: 'online' }));

        expect(notify.mock.calls.map(([params]) => [params.wake, params.key])).toEqual([[false, 'discord:0:recovering'], [false, 'discord:0:online']]);
        expect(clock.pending()).toBe(0);
    });

    test('two services going offline inside the window submit exactly one envelope naming both, with the exact source/text/key', () => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS - 1);
        notifier.report(change({ service: 'email', epoch: 1 }));
        clock.advance(1);

        expect(notify).toHaveBeenCalledTimes(1);
        const [params] = notify.mock.calls[0];
        expect(params.source).toBe('health');
        expect(params.wake).toBe(true);
        expect(params.text).toBe('Service(s) offline: discord, email');
        expect(params.key).toBe('discord:1+email:1');
    });

    test('the notify key is order-independent: reporting the same two services in the opposite order yields the identical sorted key', () => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ service: 'email', epoch: 1 }));
        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(1);
        const [params] = notify.mock.calls[0];
        expect(params.source).toBe('health');
        expect(params.key).toBe('discord:1+email:1');
    });

    test('a transition at exactly windowMs is still coalesced; one tick past opens a second envelope', () => {
        const notifier = createHealthNotifier({ clock, notify });

        // Scheduled BEFORE notifier.report(A) below opens its own flush timer, so this fires
        // first among two timers sharing the same fireAt (FakeClock's insertion-order tiebreak) —
        // landing report(B) in the same batch as report(A), at exactly windowMs.
        clock.setTimer(() => {
            notifier.report(change({ service: 'email', epoch: 1 }));
        }, DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(1);
        const [firstBatch] = notify.mock.calls[0];
        expect(firstBatch.text).toContain('discord');
        expect(firstBatch.text).toContain('email');

        // A transition one tick past the already-fired window opens a fresh batch.
        notifier.report(change({ service: 'caldav', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(2);
        const [secondBatch] = notify.mock.calls[1];
        expect(secondBatch.text).toContain('caldav');
        expect(secondBatch.text).not.toContain('discord');
    });

    test('one service flapping within a single connection-loss epoch produces exactly one notification', () => {
        const notifier = createHealthNotifier({ clock, notify });

        // online -> offline (epoch 1)
        notifier.report(change({ service: 'bsky', previousState: 'online', newState: 'offline', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(1);

        // ... recovering -> offline again, same epoch (CONNECT_FAIL never increments epoch)
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS * 10);
        notifier.report(change({ service: 'bsky', previousState: 'recovering', newState: 'offline', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(1);
    });

    test('a genuinely new epoch for the same service notifies again', () => {
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ service: 'bsky', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(1);

        // CONNECTION_LOST bumped the epoch: a genuinely new outage episode.
        notifier.report(change({ service: 'bsky', epoch: 2 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(2);
    });

    test('documented default values hold the five-second batch latency bound and 200-key memory budget', () => {
        expect(DEFAULT_HEALTH_OUTAGE_WINDOW_MS).toBe(5000);
        expect(DEFAULT_HEALTH_ALREADY_REPORTED_CAPACITY).toBe(200);
    });

    test('the "already reported" memory is a bounded FIFO: once past capacity, the oldest key is evicted and can notify again', () => {
        const notifier = createHealthNotifier({ clock, notify, alreadyReportedCapacity: 2 });

        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        notifier.report(change({ service: 'email', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        // capacity is 2, and 'discord:1' + 'email:1' fill it; 'caldav:1' evicts the oldest ('discord:1')
        notifier.report(change({ service: 'caldav', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(3);

        // 'discord:1' was evicted, so a repeat of the exact same (service, epoch) notifies again.
        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(4);
    });

    test('capacity zero retains no reported keys, so the same outage is delivered again', () => {
        const notifier = createHealthNotifier({ clock, notify, alreadyReportedCapacity: 0 });

        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(2);
    });

    test('a key remains remembered when the FIFO is exactly at capacity', () => {
        const notifier = createHealthNotifier({ clock, notify, alreadyReportedCapacity: 1 });

        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        notifier.report(change({ service: 'discord', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

        expect(notify).toHaveBeenCalledTimes(1);
    });

    test('a notify() that reports the same outage again before it returns leaves the FIFO holding the key twice, so it is evicted at capacity and notifies again', () => {
        const outage = change({ service: 'discord', epoch: 1 });
        const notifier = createHealthNotifier({ clock, notify, alreadyReportedCapacity: 1 });
        // The first delivery re-reports its own outage before it is remembered, so a second
        // batch for the same key is delivered and the key is pushed into the FIFO a second time.
        notify.mockImplementationOnce(() => {
            notifier.report(outage);
            return true;
        });

        notifier.report(outage);
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(2);

        // Two FIFO entries exceed the capacity of one, so the shared key was evicted and a new report delivers.
        notifier.report(outage);
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(3);
    });

    test('a batch that fails to deliver (notify() returns false — e.g. the conductor is not open yet) is NOT remembered: the next report for the same (service, epoch) retries rather than being silently dropped for the epoch (review finding)', () => {
        notify.mockReturnValueOnce(false);
        const notifier = createHealthNotifier({ clock, notify });

        notifier.report(change({ service: 'bsky', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(1);

        // Still offline, same epoch (e.g. a subsequent reconnect attempt failing again): since
        // the first flush was never actually delivered, this reopens a batch and retries instead
        // of being suppressed by "already reported" memory that was never actually earned.
        notifier.report(change({ service: 'bsky', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(2);

        // The second flush DID deliver (default mock), so a further same-epoch repeat is
        // suppressed as usual.
        notifier.report(change({ service: 'bsky', epoch: 1 }));
        clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);
        expect(notify).toHaveBeenCalledTimes(2);
    });

    describe('stop()', () => {
        test('cancels a pending flush timer: notify is never called even long after the window elapses, and the clock has no timer left pending', () => {
            const notifier = createHealthNotifier({ clock, notify });
            notifier.report(change({ service: 'bsky', epoch: 1 }));
            expect(clock.pending()).toBe(1);

            notifier.stop();
            clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS * 10);

            expect(notify).not.toHaveBeenCalled();
            expect(clock.pending()).toBe(0);
        });

        test('is a harmless no-op when there is no pending batch', () => {
            const notifier = createHealthNotifier({ clock, notify });

            expect(() => {
                notifier.stop();
            }).not.toThrow();
        });

        test('drops the waiting outages but does not disable the notifier: a report() after stop() opens a fresh batch without them', () => {
            const notifier = createHealthNotifier({ clock, notify });
            notifier.report(change({ service: 'bsky', epoch: 1 }));
            notifier.stop();

            notifier.report(change({ service: 'email', epoch: 1 }));
            clock.advance(DEFAULT_HEALTH_OUTAGE_WINDOW_MS);

            expect(notify.mock.calls).toEqual([[{ source: 'health', wake: true, key: 'email:1', text: 'Service(s) offline: email' }]]);
        });
    });
});

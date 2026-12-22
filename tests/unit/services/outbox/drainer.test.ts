import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest, mock, spyOn } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { createChannelId } from '@/agent/types';
import { ChannelNotFoundByIdError } from '@/errors';
import type { ServiceHealthRegistry } from '@/services/health-registry';
import { OutboxBackend } from '@/services/outbox/backend';
import { createOutboxDrainer, OutboxDiscardRequestedError, OutboxSendRefusedError, OutboxVerificationPendingError, OUTBOX_DEFERRED_RETRY_DELAY_MS, type OutboxDrainerDeps, type OutboxDrainer } from '@/services/outbox/drainer';
import type { OutboxDiscardReporter, OutboxItem } from '@/services/outbox/types';
import type { ServiceName } from '@/services/types';
import { createEpochSeconds } from '@/storage';

const SERVICE: ServiceName = 'discord';
const ITEM_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
const CREATED = '2026-03-30T12:00:00.000Z';

function makeItem(overrides?: Partial<OutboxItem>): OutboxItem {
    return {
        id:          ITEM_ID,
        createdAt:   CREATED,
        type:        'agent_response',
        service:     'discord',
        destination: createChannelId('channel-123'),
        payload:     { text: 'Hello' },
        priority:    'medium',
        dedupeKey:   'dedup-abc',
        progress:    { attemptCount: 0 },
        epoch:       1,
        ...overrides,
    };
}

/** Enough microtask turns for a drain to reach its next await. */
async function flush(): Promise<void> {
    for(let turn = 0; turn < 20; turn++) {
        // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the drain's promise chain.
        await Promise.resolve();
    }
}

function makeEntry(epoch: number) {
    return {
        state:        'online' as const,
        epoch,
        failureCount: 0,
    };
}

describe('createOutboxDrainer', () => {
    let deps: OutboxDrainerDeps;
    let outboxBackend: {
        dequeue:              ReturnType<typeof mock>
        endBatch:             ReturnType<typeof mock>
        acknowledgeDelivered: ReturnType<typeof mock>
        discard:              ReturnType<typeof mock>
        markFailed:           ReturnType<typeof mock>
        markSending:          ReturnType<typeof mock>
        markUnknown:          ReturnType<typeof mock>
        markPendingDiscard:   ReturnType<typeof mock>
    };
    let registry: {
        isAvailable: ReturnType<typeof mock>
        getEntry:    ReturnType<typeof mock>
    };
    let deliverFn: ReturnType<typeof mock>;
    let logger: {
        debug: ReturnType<typeof mock>
        warn:  ReturnType<typeof mock>
        error: ReturnType<typeof mock>
        info:  ReturnType<typeof mock>
    };
    let drainer: OutboxDrainer;

    beforeEach(() => {
        jest.useFakeTimers();
        outboxBackend = {
            dequeue:              mock(async (): Promise<OutboxItem[]> => []),
            endBatch:             mock((): void => undefined),
            acknowledgeDelivered: mock(async (): Promise<void> => undefined),
            discard:              mock(async (): Promise<void> => undefined),
            markFailed:           mock(async (): Promise<void> => undefined),
            markSending:          mock(async (): Promise<void> => undefined),
            markUnknown:          mock(async (): Promise<void> => undefined),
            markPendingDiscard:   mock(async (): Promise<void> => undefined),
        };
        registry = {
            isAvailable: mock((): boolean => true),
            getEntry:    mock(() => makeEntry(1)),
        };
        deliverFn = mock(async (): Promise<void> => undefined);
        logger    = {
            debug: mock((): void => undefined),
            warn:  mock((): void => undefined),
            error: mock((): void => undefined),
            info:  mock((): void => undefined),
        };
        deps = {
            outboxBackend:   outboxBackend as unknown as OutboxBackend,
            registry:        registry as unknown as ServiceHealthRegistry,
            deliverFn,
            logger,
            batchSize:       3,
            drainIntervalMs: 100,
        };
        drainer = createOutboxDrainer(deps);
    });

    afterEach(async () => {
        await drainer.stop();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('does not schedule repeated sends after a full failed batch', async () => {
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [makeItem(), makeItem(), makeItem()]);
        deliverFn.mockImplementation(async (): Promise<void> => {
            throw new Error('transient');
        });
        const result = await drainer.drain(SERVICE);
        expect(result.failed).toBe(3);
        expect(jest.getTimerCount()).toBe(1);
    });

    test('reports delivered-but-unacknowledged separately and drains again only after the deferred delay', async () => {
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [makeItem(), makeItem(), makeItem()]);
        outboxBackend.acknowledgeDelivered.mockImplementationOnce(async (): Promise<void> => {
            throw new Error('delete unavailable');
        });
        const result = await drainer.drain(SERVICE);
        expect(result.unacknowledged).toBe(1);
        expect(result.failed).toBe(0);
        expect(outboxBackend.markFailed).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
    });

    test('a full batch that cannot be recorded before sending is tried again only after the deferred delay', async () => {
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [makeItem(), makeItem(), makeItem()]);
        const failure = new Error('database is locked');
        outboxBackend.markSending.mockImplementation(async (): Promise<void> => {
            throw failure;
        });
        deliverFn.mockImplementation(async (_item: OutboxItem, beforeSend: () => Promise<void>): Promise<void> => beforeSend());

        expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 3, discarded: 0, unacknowledged: 0 });

        expect(outboxBackend.markFailed).not.toHaveBeenCalled();
        expect(outboxBackend.acknowledgeDelivered).not.toHaveBeenCalled();
        expect(logger.error.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ service: SERVICE, itemId: ITEM_ID, error: failure }, 'Outbox item not sent: could not record that it was about to be']));
        jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
    });

    describe('drain() — stopped guard', () => {
        test('returns zero result immediately when stop() was called before drain()', async () => {
            await drainer.stop();

            const result = await drainer.drain(SERVICE);

            expect(result).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.dequeue).not.toHaveBeenCalled();
        });
    });

    describe('drain() — service unavailability', () => {
        test('returns zero result when service is not available', async () => {
            registry.isAvailable.mockImplementation((): boolean => false);

            const result = await drainer.drain(SERVICE);

            expect(result).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.dequeue).not.toHaveBeenCalled();
        });
    });

    describe('drain() — successful delivery', () => {
        test('does not start a second drain while delivery is in flight', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            const gate = Promise.withResolvers<void>();
            deliverFn.mockImplementation((): Promise<void> => gate.promise);

            const first = drainer.drain(SERVICE);
            await Promise.resolve();
            await Promise.resolve();
            const second = drainer.drain(SERVICE);
            gate.resolve();
            expect(await second).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            const result = await first;
            expect(result.delivered).toBe(1);
        });

        test('delivers items and marks them sent', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);

            const result = await drainer.drain(SERVICE);

            expect(result.delivered).toBe(1);
            expect(result.failed).toBe(0);
            expect(deliverFn).toHaveBeenCalledWith(item, expect.any(Function));
            expect(outboxBackend.acknowledgeDelivered).toHaveBeenCalledWith(item);
        });

        test('delivers multiple items and counts each', async () => {
            const items = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }),
            ];
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => items);

            const result = await drainer.drain(SERVICE);

            expect(result.delivered).toBe(2);
            expect(result.failed).toBe(0);
            expect(outboxBackend.acknowledgeDelivered).toHaveBeenCalledTimes(2);
        });
    });

    describe('drain() — delivery failure', () => {
        test('reports acknowledgement failure without misclassifying delivery', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            outboxBackend.acknowledgeDelivered.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delete unavailable');
            });

            const result = await drainer.drain(SERVICE);

            expect(result).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 1 });
            expect(outboxBackend.markFailed).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: item.id, attemptCount: 0 }),
                'Outbox item delivered but unacknowledged'
            );
        });

        test('logs retry persistence failure and continues to later items', async () => {
            const item = makeItem();
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item, next]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delivery unavailable');
            });
            outboxBackend.markFailed.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Write unavailable');
            });

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 1, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.acknowledgeDelivered).toHaveBeenCalledWith(next);
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: item.id, reason: 'retry', attemptCount: 1 }),
                'Failed to record outbox delivery failure'
            );
        });

        test('marks item failed and continues to next item when deliverFn throws Error', async () => {
            const item1 = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' });
            const item2 = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item1, item2]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Network error');
            });

            const result = await drainer.drain(SERVICE);

            expect(result.failed).toBe(1);
            expect(result.delivered).toBe(1);
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item1, 'Network error', expect.objectContaining({ retryable: true, nextAttemptAt: expect.any(String) }));
            expect(outboxBackend.acknowledgeDelivered).toHaveBeenCalledWith(item2);
        });

        test('marks item failed when deliverFn throws a non-Error value', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw { message: 'ignored', toString: () => 'plain string error' };
            });

            const result = await drainer.drain(SERVICE);

            expect(result.failed).toBe(1);
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'plain string error', expect.objectContaining({ retryable: true, nextAttemptAt: expect.any(String) }));
        });

        test('records a null delivery failure as the string null', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw null;
            });

            await drainer.drain(SERVICE);

            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'null', expect.objectContaining({ retryable: true, nextAttemptAt: expect.any(String) }));
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, error: 'null' }, 'Failed to deliver outbox item');
        });

        test('records an undefined delivery failure as an unclassified retry', async () => {
            const item = makeItem();
            const classify = mock(async () => ({ disposition: 'abandon' as const, confidence: 1 }));
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw undefined;
            });
            const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify }, now: () => 1000 });

            expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(classify).not.toHaveBeenCalled();
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'undefined', { retryable: true, nextAttemptAt: '1970-01-01T00:00:01.100Z' });
            await classified.stop();
        });

        test('logs error when delivery fails', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Boom');
            });

            await drainer.drain(SERVICE);

            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ service: SERVICE, itemId: item.id, error: 'Boom' }),
                'Failed to deliver outbox item'
            );
        });
    });

    test('schedules an already-past failed-delivery retry with zero delay', async () => {
        const item = makeItem();
        let clock = 1000;
        outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [item]);
        outboxBackend.markFailed.mockImplementationOnce(async (): Promise<void> => {
            clock = 2000;
        });
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new Error('offline');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => clock });
        const setTimeoutSpy = spyOn(globalThis, 'setTimeout');

        await retrying.drain(SERVICE);

        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'offline', { retryable: true, nextAttemptAt: '1970-01-01T00:00:01.100Z' });
        expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 0);
        jest.advanceTimersByTime(0);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        await retrying.stop();
    });

    test('persists a verification-pending failure as unknown with a scheduled retry', async () => {
        const item = makeItem({ progress: { attemptCount: 1, outcome: 'unknown' } });
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new OutboxVerificationPendingError('history unavailable');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });

        expect(await retrying.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
        expect(outboxBackend.markUnknown).toHaveBeenCalledWith(item, 'history unavailable', '1970-01-01T00:00:01.200Z');
        expect(outboxBackend.markFailed).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(1);
        await retrying.stop();
    });

    test('schedules an already-past unknown-outcome retry with zero delay', async () => {
        const item = makeItem();
        let clock = 1000;
        outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [item]);
        outboxBackend.markUnknown.mockImplementationOnce(async (): Promise<void> => {
            clock = 2000;
        });
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new OutboxVerificationPendingError('unverified');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => clock });
        const setTimeoutSpy = spyOn(globalThis, 'setTimeout');

        await retrying.drain(SERVICE);

        expect(outboxBackend.markUnknown).toHaveBeenCalledWith(item, 'unverified', '1970-01-01T00:00:01.100Z');
        expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 0);
        jest.advanceTimersByTime(0);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        await retrying.stop();
    });

    test('names verification-pending errors and uses their default message', () => {
        const error = new OutboxVerificationPendingError();
        expect(error.name).toBe('OutboxVerificationPendingError');
        expect(error.message).toBe('Discord delivery verification remains indeterminate');
    });

    test('waits for unknown-outcome persistence before scheduling its retry', async () => {
        const item = makeItem({ progress: { attemptCount: 0 } });
        const persisted = Promise.withResolvers<void>();
        outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [item]);
        outboxBackend.markUnknown.mockImplementationOnce(() => persisted.promise);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new OutboxVerificationPendingError('unverified');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });
        const draining = retrying.drain(SERVICE);

        await Promise.resolve();
        await Promise.resolve();
        expect(jest.getTimerCount()).toBe(0);
        persisted.resolve();
        expect(await draining).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
        expect(jest.getTimerCount()).toBe(1);
        await retrying.stop();
    });

    test.each<[string, unknown, string]>([
        ['an Error', new Error('read ECONNRESET'), 'read ECONNRESET'],
        ['a thrown value that is no Error', 'socket closed', 'socket closed'],
    ])('records the Discord error that %s cause of a pending verification carries', async (_name, cause, message) => {
        const item = makeItem();
        outboxBackend.dequeue.mockResolvedValueOnce([item]);
        deliverFn.mockRejectedValueOnce(new OutboxVerificationPendingError(undefined, { cause }));

        await drainer.drain(SERVICE);

        expect(outboxBackend.markUnknown.mock.calls).toEqual([[item, message, expect.any(String)]]);
    });

    describe('continuing past a full batch', () => {
        const REJECTED = Object.assign(new Error('Missing Access'), { status: 403 });
        let classified: OutboxDrainer;

        beforeEach(() => {
            classified = createOutboxDrainer({
                ...deps,
                failureClassifier: { classify: mock(async () => ({ disposition: 'abandon' as const, confidence: 0.97 })) },
            });
        });

        afterEach(async () => {
            await classified.stop();
        });

        /** The next drain starts exactly `delay` after the last one, on the only timer. */
        async function expectNextDrainAfter(delay: number): Promise<void> {
            const drains = outboxBackend.dequeue.mock.calls.length;
            expect(jest.getTimerCount()).toBe(1);
            jest.advanceTimersByTime(delay - 1);
            await flush();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(drains);
            jest.advanceTimersByTime(1);
            await flush();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(drains + 1);
        }

        test('goes on to the rows behind it after an abandoned row', async () => {
            outboxBackend.dequeue.mockResolvedValueOnce([makeItem(), makeItem(), makeItem()]);
            deliverFn.mockRejectedValueOnce(REJECTED);

            expect(await classified.drain(SERVICE)).toEqual({ delivered: 2, failed: 1, discarded: 1, unacknowledged: 0 });

            await expectNextDrainAfter(100);
        });

        test('goes on to the rows behind it after final failures only', async () => {
            const spent = makeItem({ progress: { attemptCount: 9 } });
            outboxBackend.dequeue.mockResolvedValueOnce([spent, spent, spent]);
            deliverFn.mockRejectedValue(new Error('Channel unavailable'));

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 3, discarded: 3, unacknowledged: 0 });

            await expectNextDrainAfter(100);
        });

        test('goes on at the usual interval when an unclear result was recorded with a longer backoff', async () => {
            outboxBackend.dequeue.mockResolvedValueOnce([makeItem({ progress: { attemptCount: 3 } }), makeItem(), makeItem()]);
            deliverFn.mockRejectedValueOnce(new OutboxVerificationPendingError());

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });

            await expectNextDrainAfter(100);
        });

        test('waits for the backoff of a retryable row, even with as many discards as failures', async () => {
            const stale = makeItem({ epoch: 2 });
            const retryable = makeItem({ progress: { attemptCount: 1 } });
            outboxBackend.dequeue.mockResolvedValueOnce([stale, retryable, makeItem()]);
            deliverFn.mockRejectedValueOnce(new Error('offline'));

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 1, failed: 1, discarded: 1, unacknowledged: 0 });

            await expectNextDrainAfter(200);
        });

        describe('when a write fails', () => {
            const LOCKED = new Error('database is locked');

            test.each<[string, () => OutboxItem]>([
                ['an unclear result', () => {
                    deliverFn.mockRejectedValueOnce(new OutboxVerificationPendingError());
                    outboxBackend.markUnknown.mockRejectedValueOnce(LOCKED);
                    return makeItem();
                }],
                ['a retryable failure', () => {
                    deliverFn.mockRejectedValueOnce(new Error('offline'));
                    outboxBackend.markFailed.mockRejectedValueOnce(LOCKED);
                    return makeItem();
                }],
                ['a final failure', () => {
                    deliverFn.mockRejectedValueOnce(new Error('offline'));
                    outboxBackend.markFailed.mockRejectedValueOnce(LOCKED);
                    return makeItem({ progress: { attemptCount: 9 } });
                }],
                ['an abandoned row', () => {
                    deliverFn.mockRejectedValueOnce(REJECTED);
                    outboxBackend.discard.mockRejectedValueOnce(LOCKED);
                    outboxBackend.markPendingDiscard.mockRejectedValueOnce(LOCKED);
                    return makeItem();
                }],
                ['a requested discard', () => {
                    deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('card_target_gone'));
                    outboxBackend.discard.mockRejectedValueOnce(LOCKED);
                    return makeItem();
                }],
                ['a decided discard', () => {
                    outboxBackend.discard.mockRejectedValueOnce(LOCKED);
                    outboxBackend.markPendingDiscard.mockRejectedValueOnce(LOCKED);
                    return makeItem({ epoch: 2 });
                }],
            ])('drains again only after the deferred delay: %s', async (_name, arrange) => {
                outboxBackend.dequeue.mockResolvedValueOnce([arrange(), makeItem(), makeItem()]);

                expect(await classified.drain(SERVICE)).toEqual(expect.objectContaining({ delivered: 2, discarded: 0 }));

                await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);
            });

            test('sends a row no more than once per deferred delay while its write keeps failing', async () => {
                outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [makeItem(), makeItem(), makeItem()]);
                deliverFn.mockRejectedValue(new OutboxVerificationPendingError());
                outboxBackend.markUnknown.mockRejectedValue(LOCKED);

                await drainer.drain(SERVICE);
                await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);
                await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);

                expect(deliverFn).toHaveBeenCalledTimes(9);
            });

            test('holds a drain requested meanwhile for the deferred delay, and runs it once', async () => {
                const gate = Promise.withResolvers<void>();
                outboxBackend.dequeue.mockResolvedValueOnce([makeItem()]);
                deliverFn.mockReturnValueOnce(gate.promise);
                outboxBackend.markUnknown.mockRejectedValueOnce(LOCKED);
                const active = drainer.drain(SERVICE);
                await flush();
                await drainer.drain(SERVICE);
                gate.reject(new OutboxVerificationPendingError());
                await active;

                await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);

                expect(jest.getTimerCount()).toBe(0);
            });

            test('continues at the usual interval once a later full batch is settled', async () => {
                const batch = [makeItem(), makeItem(), makeItem()];
                outboxBackend.dequeue.mockResolvedValueOnce(batch).mockResolvedValueOnce(batch);
                outboxBackend.acknowledgeDelivered.mockRejectedValueOnce(LOCKED);

                await drainer.drain(SERVICE);
                await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);

                await expectNextDrainAfter(100);
                expect(deliverFn).toHaveBeenCalledTimes(6);
            });
        });

        test('a drain that fails as a whole rejects to its caller and is tried again after the deferred delay', async () => {
            const failure = new Error('disk I/O error');
            outboxBackend.dequeue.mockRejectedValueOnce(failure);

            await expect(drainer.drain(SERVICE)).rejects.toBe(failure);

            expect(logger.error).not.toHaveBeenCalled();
            await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('logs a scheduled drain that fails, and tries again after the deferred delay', async () => {
            const failure = new Error('disk I/O error');
            outboxBackend.dequeue.mockRejectedValue(failure);
            await expect(drainer.drain(SERVICE)).rejects.toBe(failure);

            await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);

            expect(logger.error.mock.calls).toEqual([[{ service: SERVICE, error: failure }, 'Scheduled outbox drain failed']]);
            await expectNextDrainAfter(OUTBOX_DEFERRED_RETRY_DELAY_MS);
        });
    });

    test('logs a failed unknown-outcome persistence and schedules a recovery', async () => {
        const item = makeItem();
        const persistenceError = new Error('write unavailable');
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        outboxBackend.markUnknown.mockImplementationOnce(async (): Promise<void> => {
            throw persistenceError;
        });
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new OutboxVerificationPendingError('unverified');
        });

        expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
        expect(logger.error).toHaveBeenCalledWith(
            { service: SERVICE, itemId: item.id, error: persistenceError },
            'Failed to persist indeterminate outbox verification'
        );
        expect(jest.getTimerCount()).toBe(1);
    });

    test('waits exactly one backoff interval before retrying an unknown outcome', async () => {
        const item = makeItem();
        outboxBackend.dequeue
            .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
            .mockImplementationOnce(async (): Promise<OutboxItem[]> => []);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new OutboxVerificationPendingError('unverified');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });

        await retrying.drain(SERVICE);
        jest.advanceTimersByTime(99);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        await retrying.stop();
    });

    test('abandons a classified known rejection and records its decision', async () => {
        const item = makeItem();
        const classify = mock(async () => ({ disposition: 'abandon' as const, confidence: 0.97 }));
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw Object.assign(new Error('Missing Permissions'), { status: 403 });
        });
        const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify } });

        expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
        expect(classify).toHaveBeenCalledWith({ message: 'Missing Permissions', status: 403 });
        expect(outboxBackend.discard).toHaveBeenCalledWith({ ...item, progress: { attemptCount: 0, lastError: 'Missing Permissions' } }, 'classified_abandon');
        expect(logger.warn).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, decision: 'abandon', confidence: 0.97 }, 'Discarded classified outbox delivery failure');
        await classified.stop();
    });

    test('uses the deterministic retry fallback when no classifier is configured', async () => {
        const item = makeItem();
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw Object.assign(new Error('Discord unavailable'), { status: 503 });
        });

        expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Discord unavailable', { retryable: true, nextAttemptAt: expect.any(String) });
        expect(outboxBackend.discard).not.toHaveBeenCalled();
    });

    test('classifies a numeric code rejection with exactly its message and code', async () => {
        const item = makeItem();
        const classify = mock(async () => ({ disposition: 'retry' as const, confidence: 0.83 }));
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw Object.assign(new Error('rate limited'), { code: 429 });
        });
        const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify } });

        expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
        expect(classify).toHaveBeenCalledWith({ message: 'rate limited', code: 429 });
        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'rate limited', { retryable: true, nextAttemptAt: expect.any(String) });
        await classified.stop();
    });

    test('does not classify delivery errors without a numeric status or code', async () => {
        const item = makeItem();
        const classify = mock(async () => ({ disposition: 'abandon' as const, confidence: 1 }));
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new Error('connection reset');
        });
        const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify } });

        expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
        expect(classify).not.toHaveBeenCalled();
        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'connection reset', { retryable: true, nextAttemptAt: expect.any(String) });
        await classified.stop();
    });

    test('logs a failed classified discard and still reports the delivery failure', async () => {
        const item = makeItem();
        const discardError = new Error('delete unavailable');
        const classify = mock(async () => ({ disposition: 'abandon' as const, confidence: 0.97 }));
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
            throw discardError;
        });
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw Object.assign(new Error('Missing Permissions'), { status: 403 });
        });
        const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify } });

        expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
        expect(logger.error).toHaveBeenCalledWith(
            { service: SERVICE, itemId: item.id, reason: 'classified_abandon', error: discardError },
            'Failed to discard classified outbox item'
        );
        await classified.stop();
    });

    test('preserves the earliest pending retry from a batch', async () => {
        const early = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', progress: { attemptCount: 0 } });
        const late = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002', progress: { attemptCount: 8 } });
        outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [early, late]).mockImplementationOnce(async (): Promise<OutboxItem[]> => []);
        deliverFn.mockImplementation(async (): Promise<void> => {
            throw new Error('offline');
        });

        await drainer.drain(SERVICE);
        jest.advanceTimersByTime(100);
        await Promise.resolve();
        await Promise.resolve();

        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
    });

    test('replaces a later retry timer with an earlier one and clears the old timer', async () => {
        const late = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', progress: { attemptCount: 8 } });
        const early = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002', progress: { attemptCount: 0 } });
        outboxBackend.dequeue
            .mockImplementationOnce(async (): Promise<OutboxItem[]> => [late, early])
            .mockImplementation(async (): Promise<OutboxItem[]> => []);
        deliverFn.mockImplementation(async (): Promise<void> => {
            throw new Error('offline');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });

        await retrying.drain(SERVICE);
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(100);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(25_500);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        await retrying.stop();
    });

    test('keeps the pending retry timer when a later failure retries at the same instant', async () => {
        const first = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' });
        const second = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
        outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [first, second]);
        deliverFn.mockImplementation(async (): Promise<void> => {
            throw new Error('offline');
        });
        const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });
        const setTimeoutSpy = spyOn(globalThis, 'setTimeout');
        const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');

        expect(await retrying.drain(SERVICE)).toEqual({ delivered: 0, failed: 2, discarded: 0, unacknowledged: 0 });
        expect(outboxBackend.markFailed).toHaveBeenNthCalledWith(1, first, 'offline', { retryable: true, nextAttemptAt: '1970-01-01T00:00:01.100Z' });
        expect(outboxBackend.markFailed).toHaveBeenNthCalledWith(2, second, 'offline', { retryable: true, nextAttemptAt: '1970-01-01T00:00:01.100Z' });
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 100);
        expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
        await retrying.stop();
    });

    test('caps retry backoff at sixty seconds and schedules it from the injected clock', async () => {
        const item = makeItem({ progress: { attemptCount: 10 } });
        outboxBackend.dequeue
            .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
            .mockImplementationOnce(async (): Promise<OutboxItem[]> => []);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new Error('offline');
        });
        const retrying = createOutboxDrainer({ ...deps, maxAttempts: 12, now: () => 1000 });

        expect(await retrying.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'offline', { retryable: true, nextAttemptAt: '1970-01-01T00:01:01.000Z' });
        jest.advanceTimersByTime(59_999);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        await Promise.resolve();
        expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        await retrying.stop();
    });

    test('treats an unready channel after registry check as a retryable delivery error', async () => {
        const item = makeItem();
        outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
        deliverFn.mockImplementationOnce(async (): Promise<void> => {
            throw new ChannelNotFoundByIdError(item.destination);
        });
        const result = await drainer.drain(SERVICE);
        expect(result.failed).toBe(1);
        expect(result.discarded).toBe(0);
        expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, expect.any(String), expect.objectContaining({ retryable: true, nextAttemptAt: expect.any(String) }));
    });

    describe('drain() — bounded attempts', () => {
        test('custom maximum terminates at its configured boundary', async () => {
            const custom = createOutboxDrainer({ ...deps, maxAttempts: 2 });
            const item = makeItem({ progress: { attemptCount: 1 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('offline');
            });
            expect(await custom.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'offline', { retryable: false });
            await custom.stop();
        });

        test('eighth prior failure is still retryable on the ninth failed delivery', async () => {
            const item = makeItem({ progress: { attemptCount: 8 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });
            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Channel unavailable', expect.objectContaining({ retryable: true, nextAttemptAt: expect.any(String) }));
        });

        test('ninth prior failure is terminal on the tenth failed delivery', async () => {
            const item = makeItem({ progress: { attemptCount: 9 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });
            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Channel unavailable', { retryable: false });
        });

        test('schedules no retry timer after a terminal delivery failure', async () => {
            const item = makeItem({ progress: { attemptCount: 9 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Channel unavailable', { retryable: false });
            expect(jest.getTimerCount()).toBe(0);
        });

        test('already exhausted row is discarded without another send', async () => {
            const item = makeItem({ progress: { attemptCount: 10 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(deliverFn).not.toHaveBeenCalled();
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'permanent_error');
        });

        test('does not schedule a follow-up after a discard error in a full otherwise successful batch', async () => {
            const exhausted = makeItem({ progress: { attemptCount: 10 } });
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            const last = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [exhausted, next, last]);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delete unavailable');
            });

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.discard).toHaveBeenCalledWith(exhausted, 'permanent_error');
            expect(deliverFn).toHaveBeenCalledTimes(2);
            // The only timer is the kept row's 30 s retry, not a continuation of the batch.
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith(exhausted, 'permanent_error', expect.any(String));
            jest.advanceTimersByTime(100);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        });

        test('continues after exhausted-row discard failure and logs count', async () => {
            const item = makeItem({ progress: { attemptCount: 11 } });
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item, next]);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delete unavailable');
            });
            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 1, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: item.id, reason: 'permanent_error', attemptCount: 11 }),
                'Failed to discard outbox item'
            );
        });

        test('logs failed terminal persistence without rejecting or skipping later work', async () => {
            const item = makeItem({ progress: { attemptCount: 9 } });
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item, next]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });
            outboxBackend.markFailed.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delete unavailable');
            });
            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 1, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: item.id, reason: 'permanent_error', attemptCount: 10 }),
                'Failed to record outbox delivery failure'
            );
        });
    });

    describe('drain() — epoch skipping', () => {
        test('logs future-epoch discard failure and continues to later items', async () => {
            const futureItem = makeItem({ epoch: 2 });
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [futureItem, next]);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Delete unavailable');
            });

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 1, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.acknowledgeDelivered).toHaveBeenCalledWith(next);
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({ itemId: futureItem.id, reason: 'stale_epoch', attemptCount: 0 }),
                'Failed to discard outbox item'
            );
        });

        test('skips and deletes item with epoch greater than current epoch', async () => {
            registry.getEntry.mockImplementation(() => makeEntry(1));
            const futureItem = makeItem({ epoch: 2 });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [futureItem]);

            const result = await drainer.drain(SERVICE);

            expect(result.discarded).toBe(1);
            expect(result.delivered).toBe(0);
            expect(deliverFn).not.toHaveBeenCalled();
            expect(outboxBackend.discard).toHaveBeenCalledWith(futureItem, 'stale_epoch');
        });

        test('does not skip item with epoch equal to current epoch', async () => {
            registry.getEntry.mockImplementation(() => makeEntry(1));
            const currentEpochItem = makeItem({ epoch: 1 });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [currentEpochItem]);

            const result = await drainer.drain(SERVICE);

            expect(result.discarded).toBe(0);
            expect(result.delivered).toBe(1);
        });

        test('discards future-epoch item regardless of its attempt count', async () => {
            const futureItem = makeItem({ epoch: 5, progress: { attemptCount: 11 } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [futureItem]);
            await drainer.drain(SERVICE);
            expect(outboxBackend.discard).toHaveBeenCalledWith(futureItem, 'stale_epoch');
        });
    });

    describe('drain() — service goes offline mid-drain', () => {
        test('stops processing items when service goes offline between items', async () => {
            const item1 = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' });
            const item2 = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item1, item2]);

            let callCount = 0;
            registry.isAvailable.mockImplementation((): boolean => {
                callCount += 1;
                // First call (top-level guard) = available; second call (inside loop) = offline
                return callCount === 1;
            });

            const result = await drainer.drain(SERVICE);

            // item1 skipped because the per-item check fires before delivery
            expect(result.delivered).toBe(0);
            expect(outboxBackend.acknowledgeDelivered).not.toHaveBeenCalled();
            expect(logger.info).toHaveBeenCalledWith(
                expect.objectContaining({ service: SERVICE }),
                'Service went offline mid-drain, stopping'
            );
        });
    });

    describe('drain() — scheduling another drain', () => {
        test('uses default batch size and interval before scheduling the next drain', async () => {
            const defaultDrainer = createOutboxDrainer({
                ...deps,
                batchSize:       undefined,
                drainIntervalMs: undefined,
            });
            const items = Array.from({ length: 10 }, (_, index) => makeItem({
                id: `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, '0')}`,
            }));
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => items)
                .mockImplementation(async (): Promise<OutboxItem[]> => []);

            await defaultDrainer.drain(SERVICE);

            expect(outboxBackend.dequeue).toHaveBeenCalledWith(SERVICE, 10, expect.any(Function));
            expect(jest.getTimerCount()).toBe(1);

            jest.advanceTimersByTime(999);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);

            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            await defaultDrainer.stop();
        });

        test('schedules another drain when batch is full', async () => {
            // batchSize is 3; return exactly 3 items
            const items = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' }),
            ];
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => items)
                .mockImplementation(async (): Promise<OutboxItem[]> => []);

            await drainer.drain(SERVICE);

            // Timer should have been scheduled
            expect(jest.getTimerCount()).toBe(1);

            // Advance timer so second drain runs
            jest.advanceTimersByTime(200);
            await Promise.resolve();

            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        });

        test('keeps the later backoff retry instead of an immediate follow-up after a full batch with a failure', async () => {
            const failing = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', progress: { attemptCount: 1 } });
            const next = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' });
            const last = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' });
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [failing, next, last])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('offline');
            });
            const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });

            expect(await retrying.drain(SERVICE)).toEqual({ delivered: 2, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(failing, 'offline', { retryable: true, nextAttemptAt: '1970-01-01T00:00:01.200Z' });
            jest.advanceTimersByTime(199);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            await retrying.stop();
        });

        test('does NOT schedule another drain when batch is partial (less than batchSize)', async () => {
            const items = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
            ];
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => items);

            await drainer.drain(SERVICE);

            expect(jest.getTimerCount()).toBe(0);
        });

        test('does NOT schedule another drain when service is offline after batch', async () => {
            const items = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' }),
            ];
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => items);

            let callCount = 0;
            registry.isAvailable.mockImplementation((): boolean => {
                callCount += 1;
                // First (top-level guard) = available; inside-loop checks = available; post-loop check = offline
                return callCount <= 4;
            });

            await drainer.drain(SERVICE);

            expect(jest.getTimerCount()).toBe(0);
        });
    });

    describe('drain() — requested discards and deferrals', () => {
        test('discards an item whose delivery requested it, without classifying or recording a failure', async () => {
            const item = makeItem();
            const classify = mock(async () => ({ disposition: 'retry' as const, confidence: 0.9 }));
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw Object.assign(new OutboxDiscardRequestedError('reply_target_deleted'), { code: 10_008 });
            });
            const classified = createOutboxDrainer({ ...deps, failureClassifier: { classify } });

            expect(await classified.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(outboxBackend.discard).toHaveBeenCalledTimes(1);
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'reply_target_deleted');
            expect(classify).not.toHaveBeenCalled();
            expect(outboxBackend.markFailed).not.toHaveBeenCalled();
            expect(outboxBackend.markUnknown).not.toHaveBeenCalled();
            expect(outboxBackend.acknowledgeDelivered).not.toHaveBeenCalled();
            await classified.stop();
        });

        test('names the requested discard reason in its default error message', () => {
            const error = new OutboxDiscardRequestedError('reply_target_deleted');

            expect(error.message).toBe('Outbox item discard requested: reply_target_deleted');
            expect(error.name).toBe('OutboxDiscardRequestedError');
            expect(error.reason).toBe('reply_target_deleted');
            expect(new OutboxDiscardRequestedError('stale_epoch', 'custom').message).toBe('custom');
        });

        test('logs a failed requested discard and does not continue a full batch', async () => {
            const items = [makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' })];
            const failure = new Error('delete failed');
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => items);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw failure;
            });
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new OutboxDiscardRequestedError('reply_target_deleted');
            });

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: items[0].id, reason: 'reply_target_deleted', error: failure }, 'Failed to discard outbox item');
            expect(jest.getTimerCount()).toBe(1);
        });

        test('re-arms a deferred row\'s retry after a full-batch continuation displaced its timer', async () => {
            const items = [makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' })];
            let clock = 1000;
            outboxBackend.dequeue
                .mockImplementationOnce(async (_service: unknown, _limit: unknown, onDeferred: (at: string) => void): Promise<OutboxItem[]> => {
                    onDeferred('1970-01-01T00:00:31.000Z');
                    return items;
                })
                .mockImplementationOnce(async (_service: unknown, _limit: unknown, onDeferred: (at: string) => void): Promise<OutboxItem[]> => {
                    onDeferred('1970-01-01T00:00:31.000Z');
                    return [];
                })
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            const retrying = createOutboxDrainer({ ...deps, now: () => clock });

            expect(await retrying.drain(SERVICE)).toEqual({ delivered: 3, failed: 0, discarded: 0, unacknowledged: 0 });
            clock += 100;
            jest.advanceTimersByTime(100);
            await Promise.resolve();
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            expect(outboxBackend.dequeue).toHaveBeenNthCalledWith(2, SERVICE, 3, expect.any(Function));
            clock += 29_899;
            jest.advanceTimersByTime(29_899);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(3);
            await retrying.stop();
        });

        test('re-arms immediately for a deferred row that is already due by the drainer clock', async () => {
            outboxBackend.dequeue
                .mockImplementationOnce(async (_service: unknown, _limit: unknown, onDeferred: (at: string) => void): Promise<OutboxItem[]> => {
                    onDeferred('1970-01-01T00:00:00.500Z');
                    return [];
                })
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            const retrying = createOutboxDrainer({ ...deps, now: () => 1000 });

            await retrying.drain(SERVICE);
            jest.advanceTimersByTime(0);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            await retrying.stop();
        });
    });

    describe('drain() — requests during an active drain', () => {
        test('runs a deferred row\'s retry that fired mid-drain once the active drain settles', async () => {
            let clock = 1000;
            const gate = Promise.withResolvers<void>();
            deliverFn.mockImplementation((): Promise<void> => gate.promise);
            outboxBackend.dequeue
                .mockImplementationOnce(async (_service: unknown, _limit: unknown, onDeferred: (at: string) => void): Promise<OutboxItem[]> => {
                    onDeferred('1970-01-01T00:00:31.000Z');
                    return [makeItem()];
                })
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            const retrying = createOutboxDrainer({ ...deps, now: () => clock });

            const active = retrying.drain(SERVICE);
            await Promise.resolve();
            await Promise.resolve();
            expect(jest.getTimerCount()).toBe(1);
            clock += 30_000;
            jest.advanceTimersByTime(30_000);
            expect(jest.getTimerCount()).toBe(0);
            gate.resolve();
            expect(await active).toEqual({ delivered: 1, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(jest.getTimerCount()).toBe(1);
            jest.advanceTimersByTime(99);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            await Promise.resolve();
            await Promise.resolve();
            expect(jest.getTimerCount()).toBe(0);
            await retrying.stop();
        });

        test('runs a drain requested mid-drain exactly once', async () => {
            const gate = Promise.withResolvers<void>();
            deliverFn.mockImplementation((): Promise<void> => gate.promise);
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [makeItem()])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);

            const active = drainer.drain(SERVICE);
            await Promise.resolve();
            await Promise.resolve();
            await drainer.drain(SERVICE);
            await drainer.drain(SERVICE);
            gate.resolve();
            await active;
            jest.advanceTimersByTime(100);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('does not run a mid-drain request once the drainer is stopped', async () => {
            const gate = Promise.withResolvers<void>();
            deliverFn.mockImplementation((): Promise<void> => gate.promise);
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [makeItem()]);

            const active = drainer.drain(SERVICE);
            await Promise.resolve();
            await Promise.resolve();
            await drainer.drain(SERVICE);
            const stopping = drainer.stop();
            gate.resolve();
            await active;
            await stopping;
            expect(jest.getTimerCount()).toBe(0);
        });
    });

    describe('drain() — reporting discards', () => {
        const DEFERRED_AT = '1970-01-01T00:00:31.000Z';
        let reportDiscard: ReturnType<typeof mock>;
        let reporting: OutboxDrainer;

        function missingPermissions(): Error {
            return Object.assign(new Error('Missing Permissions'), { status: 403 });
        }

        beforeEach(() => {
            reportDiscard = mock((): boolean => true);
            reporting = createOutboxDrainer({
                ...deps,
                reportDiscard,
                now:               () => 1000,
                failureClassifier: { classify: mock(async () => ({ disposition: 'abandon' as const, confidence: 0.97 })) },
            });
        });

        afterEach(async () => {
            await reporting.stop();
        });

        test.each([9, 10])('does not delete a row twice when the reporter committed its discard at attempt %i', async (attemptCount) => {
            outboxBackend.dequeue.mockResolvedValueOnce([makeItem({ progress: { attemptCount } })]);
            deliverFn.mockRejectedValueOnce(new Error('Channel unavailable'));
            reportDiscard.mockReturnValueOnce('discarded');
            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: attemptCount === 9 ? 1 : 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledTimes(1);
            expect(outboxBackend.discard).not.toHaveBeenCalled();
            expect(outboxBackend.markFailed).not.toHaveBeenCalled();
        });

        test.each([10, 11])('an unknown row with %i attempts is looked for before it is reported, and refused a send', async (attemptCount) => {
            const error = new OutboxVerificationPendingError();
            const item = makeItem({ progress: { attemptCount, outcome: 'unknown', lastError: 'timed out' } });
            const unconfirmed = structuredClone(item);
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(error);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });

            expect(deliverFn.mock.calls).toEqual([[item, expect.any(Function)]]);
            expect(reportDiscard.mock.calls).toEqual([[unconfirmed, 'permanent_error']]);
            expect(outboxBackend.discard.mock.calls).toEqual([[unconfirmed, 'permanent_error']]);
            expect(reportDiscard.mock.invocationCallOrder[0]).toBeLessThan(outboxBackend.discard.mock.invocationCallOrder[0]);
            expect(outboxBackend.markUnknown).not.toHaveBeenCalled();
            expect(logger.warn.mock.calls).toEqual([[{ service: SERVICE, itemId: item.id, error }, 'Final look did not confirm the outbox item as delivered']]);
        });

        test('a final look that would have to send is refused, and what it found is kept as unconfirmed while Izzy cannot be told', async () => {
            const item = makeItem({ progress: { attemptCount: 10, outcome: 'unknown', lastError: 'timed out' } });
            const refusals: unknown[] = [];
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            reportDiscard.mockReturnValueOnce(false);
            deliverFn.mockImplementationOnce(async (looking: OutboxItem, beforeSend: () => Promise<void>): Promise<void> => {
                // As the replay does once history shows part of the message.
                looking.progress.outcome = 'retryable';
                looking.progress.deliveredParts = 1;
                await beforeSend().catch((error: unknown) => {
                    refusals.push(error);
                    throw error;
                });
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });

            expect(refusals).toEqual([expect.any(OutboxSendRefusedError)]);
            expect((refusals[0] as Error).name).toBe('OutboxSendRefusedError');
            expect((refusals[0] as Error).message).toBe('No delivery attempt is left: this item may be looked for, but not sent');
            expect(outboxBackend.markSending).not.toHaveBeenCalled();
            const unconfirmed = {
                ...item,
                progress: { attemptCount: 10, outcome: 'unknown', deliveredParts: 1, lastError: 'a last look did not find the rest of it among the newest 100 messages of its channel, but an earlier post would not show there' },
            };
            expect(outboxBackend.markPendingDiscard.mock.calls).toEqual([[unconfirmed, 'permanent_error', DEFERRED_AT]]);
        });

        test('a final look that settles the discard itself keeps its reason', async () => {
            const item = makeItem({ progress: { attemptCount: 10, outcome: 'unknown', lastError: 'timed out' } });
            const unchanged = structuredClone(item);
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('card_target_gone'));

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });

            expect(outboxBackend.discard.mock.calls).toEqual([[unchanged, 'card_target_gone']]);
            expect(reportDiscard).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalled();
        });

        test.each<[string, Partial<OutboxItem>, string]>([
            ['a known outcome', { progress: { attemptCount: 10, outcome: 'retryable' } }, 'permanent_error'],
            ['a pending discard', { progress: { attemptCount: 10, outcome: 'unknown', pendingDiscard: 'permanent_error' } }, 'permanent_error'],
            ['a future epoch', { epoch: 2, progress: { attemptCount: 10, outcome: 'unknown' } }, 'stale_epoch'],
        ])('an exhausted row with %s is reported without a final look', async (_name, overrides, reason) => {
            const item = makeItem(overrides);
            outboxBackend.dequeue.mockResolvedValueOnce([item]);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });

            expect(deliverFn).not.toHaveBeenCalled();
            expect(reportDiscard.mock.calls).toEqual([[item, reason]]);
        });

        test('reports a future-epoch row as stale without delivering it', async () => {
            const item = makeItem({ epoch: 2 });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(item, 'stale_epoch');
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'stale_epoch');
            expect(deliverFn).not.toHaveBeenCalled();
        });

        test('reports a classified abandon with the outcome its delivery settled before discarding it', async () => {
            const item = makeItem({ progress: { attemptCount: 2, outcome: 'unknown', lastError: 'earlier' } });
            const rejected = { ...item, progress: { attemptCount: 2, outcome: 'retryable', lastError: 'Missing Permissions' } };
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (delivering: OutboxItem): Promise<void> => {
                // As the replay does once history shows the uncertain part was not posted.
                delivering.progress.outcome = 'retryable';
                throw missingPermissions();
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(rejected, 'classified_abandon');
            expect(outboxBackend.discard).toHaveBeenCalledWith(rejected, 'classified_abandon');
            expect(reportDiscard.mock.invocationCallOrder[0]).toBeLessThan(outboxBackend.discard.mock.invocationCallOrder[0]);
            expect(outboxBackend.markPendingDiscard).not.toHaveBeenCalled();
        });

        test('keeps an unknown outcome in a classified abandon report when delivery failed before checking history', async () => {
            const item = makeItem({ progress: { attemptCount: 2, outcome: 'unknown', lastError: 'earlier' } });
            const unconfirmed = { ...item, progress: { attemptCount: 2, outcome: 'unknown', lastError: 'Missing Permissions' } };
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw missingPermissions();
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(unconfirmed, 'classified_abandon');
            expect(outboxBackend.discard).toHaveBeenCalledWith(unconfirmed, 'classified_abandon');
        });

        test('reports a final failed attempt with its error before recording it as terminal', async () => {
            const item = makeItem({ progress: { attemptCount: 9, outcome: 'retryable' } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith({ ...item, progress: { attemptCount: 9, outcome: 'retryable', lastError: 'Channel unavailable' } }, 'permanent_error');
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Channel unavailable', { retryable: false });
            expect(reportDiscard.mock.invocationCallOrder[0]).toBeLessThan(outboxBackend.markFailed.mock.invocationCallOrder[0]);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('keeps a row whose final attempt failed with its outcome still unknown, for the final look', async () => {
            const item = makeItem({ progress: { attemptCount: 9, outcome: 'unknown' } });
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new Error('Channel unavailable'));

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });

            expect(reportDiscard).not.toHaveBeenCalled();
            // The usual backoff: 100 ms doubled nine times, from the injected clock's 1 s.
            expect(outboxBackend.markFailed.mock.calls).toEqual([[item, 'Channel unavailable', { retryable: true, nextAttemptAt: '1970-01-01T00:00:52.200Z' }]]);
            expect(jest.getTimerCount()).toBe(1);
        });

        test('does not report a retryable failure, an unknown outcome or a delivery', async () => {
            const retrying = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', progress: { attemptCount: 8 } });
            const unknown = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002', progress: { attemptCount: 9 } });
            const delivered = makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [retrying, unknown, delivered]);
            deliverFn
                .mockImplementationOnce(async (): Promise<void> => {
                    throw new Error('offline');
                })
                .mockImplementationOnce(async (): Promise<void> => {
                    throw new OutboxVerificationPendingError();
                });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 1, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(reportDiscard).not.toHaveBeenCalled();
        });

        test('a deleted reply target is reported and discarded once, not deleted again', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('reply_target_deleted'));
            reportDiscard.mockReturnValueOnce('discarded');

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard.mock.calls).toEqual([[item, 'reply_target_deleted']]);
            expect(outboxBackend.discard).not.toHaveBeenCalled();
        });

        test('a failed deleted-reply notice retries the discard, never the send', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('reply_target_deleted'));
            reportDiscard.mockReturnValueOnce(false);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith(item, 'reply_target_deleted', DEFERRED_AT);
            expect(outboxBackend.discard).not.toHaveBeenCalled();
            const pending = { ...item, progress: { ...item.progress, pendingDiscard: 'reply_target_deleted' as const } };
            outboxBackend.dequeue.mockResolvedValueOnce([pending]);
            reportDiscard.mockReturnValueOnce('discarded');
            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenLastCalledWith(pending, 'reply_target_deleted');
            expect(deliverFn).toHaveBeenCalledTimes(1);
        });

        test('a vanished approval card is discarded without reporting', async () => {
            const item = makeItem();
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('card_target_gone'));

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).not.toHaveBeenCalled();
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'card_target_gone');
        });

        test('awaits deletion of a vanished approval card before counting its discard', async () => {
            const item = makeItem();
            const deletion = Promise.withResolvers<void>();
            outboxBackend.dequeue.mockResolvedValueOnce([item]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('card_target_gone'));
            outboxBackend.discard.mockReturnValueOnce(deletion.promise);

            const active = reporting.drain(SERVICE);
            try {
                await flush();
                expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'card_target_gone');
                expect(await Promise.race([active, Promise.resolve('pending')])).toBe('pending');
            } finally {
                deletion.resolve();
                await active;
            }
            expect(await active).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
        });

        test('a failed approval card discard is not counted and stops the full-batch continuation', async () => {
            const vanished = makeItem();
            const later = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', dedupeKey: 'later-1' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002', dedupeKey: 'later-2' }),
            ];
            const error = new Error('delete unavailable');
            outboxBackend.dequeue.mockResolvedValueOnce([vanished, ...later]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('card_target_gone'));
            outboxBackend.discard.mockRejectedValueOnce(error);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: vanished.id, reason: 'card_target_gone', error }, 'Failed to discard outbox item');
            jest.advanceTimersByTime(100);
            await flush();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        });

        test('keeps an exhausted row as a pending discard for thirty seconds while Izzy cannot be told', async () => {
            const item = makeItem({ progress: { attemptCount: 10, lastError: 'Missing Access' } });
            reportDiscard.mockImplementation((): boolean => false);
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith(item, 'permanent_error', DEFERRED_AT);
            expect(outboxBackend.discard).not.toHaveBeenCalled();
            expect(logger.info).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, reason: 'permanent_error' }, 'Outbox discard waits until Izzy can be told');
            jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        });

        test('keeps a classified abandon Izzy cannot be told about as a pending discard with its Discord error', async () => {
            const item = makeItem();
            reportDiscard.mockImplementation((): boolean => false);
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw missingPermissions();
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith({ ...item, progress: { attemptCount: 0, lastError: 'Missing Permissions' } }, 'classified_abandon', DEFERRED_AT);
            expect(outboxBackend.discard).not.toHaveBeenCalled();
            expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Discarded classified outbox delivery failure');
        });

        test('keeps a final failure Izzy cannot be told about as an exhausted marker for thirty seconds', async () => {
            const item = makeItem({ progress: { attemptCount: 9 } });
            reportDiscard.mockImplementation((): boolean => false);
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('Channel unavailable');
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(outboxBackend.markFailed).toHaveBeenCalledWith(item, 'Channel unavailable', { retryable: true, nextAttemptAt: DEFERRED_AT });
            jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        });

        test('logs a failed pending-discard write and does not continue a full batch', async () => {
            const items = [makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001', epoch: 2 }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }), makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' })];
            const failure = new Error('put failed');
            reportDiscard.mockImplementationOnce((): boolean => false);
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => items);
            outboxBackend.markPendingDiscard.mockImplementationOnce(async (): Promise<void> => {
                throw failure;
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: items[0].id, reason: 'stale_epoch', attemptCount: 0, error: failure }, 'Failed to discard outbox item');
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
            await flush();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        });

        test('waits to persist a decided discard after delete fails before completing the drain', async () => {
            const item = makeItem({ epoch: 2 });
            outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [item]).mockImplementation(async (): Promise<OutboxItem[]> => []);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('delete unavailable');
            });
            let release!: () => void;
            outboxBackend.markPendingDiscard.mockImplementation(() => new Promise<void>((resolve) => {
                release = resolve;
            }));
            let settled = false;
            const pending = reporting.drain(SERVICE).finally(() => {
                settled = true;
            });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledTimes(1);
            expect(settled).toBe(false);
            release();
            await pending;
            expect(settled).toBe(true);
        });

        test('keeps a stale-epoch row whose delete failed after Izzy was told, so a later epoch never resends it', async () => {
            const item = makeItem({ epoch: 2 });
            const discardError = new Error('delete unavailable');
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw discardError;
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(item, 'stale_epoch');
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith(item, 'stale_epoch', DEFERRED_AT);
            expect(outboxBackend.discard.mock.invocationCallOrder[0]).toBeLessThan(outboxBackend.markPendingDiscard.mock.invocationCallOrder[0]);
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, reason: 'stale_epoch', attemptCount: 0, error: discardError }, 'Failed to discard outbox item');
            expect(deliverFn).not.toHaveBeenCalled();
            jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        });

        test('reports and discards a pending discard with its recorded reason without delivering it', async () => {
            const item = makeItem({ progress: { attemptCount: 0, pendingDiscard: 'classified_abandon' } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(item, 'classified_abandon');
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'classified_abandon');
            expect(deliverFn).not.toHaveBeenCalled();
        });

        test('a recorded pending discard reason takes precedence over a stale epoch and exhausted attempts', async () => {
            const item = makeItem({ epoch: 5, progress: { attemptCount: 11, pendingDiscard: 'classified_abandon' } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);

            await reporting.drain(SERVICE);

            expect(reportDiscard).toHaveBeenCalledWith(item, 'classified_abandon');
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'classified_abandon');
        });

        test('discards a pending discard without delivering it when no reporter is configured', async () => {
            const item = makeItem({ progress: { attemptCount: 0, pendingDiscard: 'stale_epoch' } });
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);

            expect(await drainer.drain(SERVICE)).toEqual({ delivered: 0, failed: 0, discarded: 1, unacknowledged: 0 });
            expect(outboxBackend.discard).toHaveBeenCalledWith(item, 'stale_epoch');
            expect(deliverFn).not.toHaveBeenCalled();
        });

        test('keeps a classified abandon whose delete failed after Izzy was told, so it is never resent', async () => {
            const item = makeItem();
            const discardError = new Error('delete unavailable');
            const rejected = { ...item, progress: { attemptCount: 0, lastError: 'Missing Permissions' } };
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => [item])
                .mockImplementation(async (): Promise<OutboxItem[]> => []);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw discardError;
            });
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw missingPermissions();
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(reportDiscard).toHaveBeenCalledWith(rejected, 'classified_abandon');
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, reason: 'classified_abandon', error: discardError }, 'Failed to discard classified outbox item');
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledWith(rejected, 'classified_abandon', DEFERRED_AT);
            jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(2);
        });

        test('logs when a classified abandon can neither be deleted nor kept from being resent', async () => {
            const item = makeItem();
            const markError = new Error('put unavailable');
            outboxBackend.dequeue.mockImplementation(async (): Promise<OutboxItem[]> => [item]);
            outboxBackend.discard.mockImplementationOnce(async (): Promise<void> => {
                throw new Error('delete unavailable');
            });
            outboxBackend.markPendingDiscard.mockImplementationOnce(async (): Promise<void> => {
                throw markError;
            });
            deliverFn.mockImplementationOnce(async (): Promise<void> => {
                throw missingPermissions();
            });

            expect(await reporting.drain(SERVICE)).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });
            expect(logger.error).toHaveBeenCalledWith({ service: SERVICE, itemId: item.id, reason: 'classified_abandon', error: markError }, 'Failed to keep discarded outbox item from being resent');
            expect(jest.getTimerCount()).toBe(1);
        });
    });

    describe('stop()', () => {
        test('clears a pending timer when stop() is called', async () => {
            // Fill the batch to trigger a scheduled drain
            const items = [
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000001' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000002' }),
                makeItem({ id: 'aaaaaaaa-0000-4000-8000-000000000003' }),
            ];
            outboxBackend.dequeue
                .mockImplementationOnce(async (): Promise<OutboxItem[]> => items)
                .mockImplementation(async (): Promise<OutboxItem[]> => []);

            await drainer.drain(SERVICE);
            expect(jest.getTimerCount()).toBe(1);

            await drainer.stop();
            expect(jest.getTimerCount()).toBe(0);

            // Ensure dequeue was only called once (stop prevented the scheduled second drain)
            jest.advanceTimersByTime(500);
            await Promise.resolve();
            expect(outboxBackend.dequeue).toHaveBeenCalledTimes(1);
        });

        test('stop() with no drain in flight resolves, and every call returns the same promise', async () => {
            const stopping = drainer.stop();

            expect(drainer.stop()).toBe(stopping);
            await expect(stopping).resolves.toBeUndefined();
        });

        test('stop() settles, without rejecting, once a failing drain in flight has failed', async () => {
            const listing = Promise.withResolvers<OutboxItem[]>();
            outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => listing.promise);
            const draining = drainer.drain(SERVICE);
            let stopped = false;
            const stopping = drainer.stop().then(() => {
                stopped = true;
                return undefined;
            });
            await flush();
            expect(stopped).toBe(false);

            listing.reject(new Error('database is closed'));

            await expect(draining).rejects.toThrow('database is closed');
            await stopping;
            expect(stopped).toBe(true);
        });

        test('a pending discard recorded after stop() arms no retry timer', async () => {
            const deferring = Promise.withResolvers<undefined>();
            outboxBackend.dequeue.mockImplementationOnce(async (): Promise<OutboxItem[]> => [makeItem()]);
            deliverFn.mockRejectedValueOnce(new OutboxDiscardRequestedError('reply_target_deleted'));
            outboxBackend.markPendingDiscard.mockImplementationOnce(async (): Promise<undefined> => deferring.promise);
            const reporting = createOutboxDrainer({ ...deps, reportDiscard: () => false });
            const draining = reporting.drain(SERVICE);
            await flush();
            expect(outboxBackend.markPendingDiscard).toHaveBeenCalledTimes(1);

            const stopping = reporting.stop();
            deferring.resolve(undefined);
            await stopping;
            expect(await draining).toEqual({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 });

            expect(jest.getTimerCount()).toBe(0);
        });

        describe('against the real SQLite outbox', () => {
            const FIRST_ID = 'aaaaaaaa-0000-4000-8000-0000000000a1';
            const SECOND_ID = 'aaaaaaaa-0000-4000-8000-0000000000a2';
            const DAY_MS = 86_400_000;
            let db: Database;
            let backend: OutboxBackend;
            let real: OutboxDrainer;

            function queued(): { dedupe_key: string, item: string }[] {
                return db.query<{ dedupe_key: string, item: string }, []>('SELECT dedupe_key, item FROM outbox ORDER BY seq').all();
            }

            beforeEach(async () => {
                jest.setSystemTime(new Date(CREATED));
                db = createTestDatabase();
                backend = new OutboxBackend(db, logger, Date.now);
                await backend.enqueue(makeItem({ id: FIRST_ID, dedupeKey: 'first' }));
                await backend.enqueue(makeItem({ id: SECOND_ID, dedupeKey: 'second' }));
                real = createOutboxDrainer({ ...deps, outboxBackend: backend });
            });

            afterEach(async () => {
                await real.stop();
                db.close();
            });

            test('stop() waits for the delivery in flight and its acknowledgement, and starts no later item', async () => {
                const [, second] = queued();
                const delivering = Promise.withResolvers<undefined>();
                const delivery = Promise.withResolvers<undefined>();
                deliverFn.mockImplementationOnce(async (): Promise<void> => {
                    delivering.resolve(undefined);
                    await delivery.promise;
                });
                const draining = real.drain(SERVICE);
                await delivering.promise;

                let queuedAtStop: { dedupe_key: string, item: string }[] | undefined;
                const stopping = real.stop();
                expect(real.stop()).toBe(stopping);
                const observed = stopping.then(() => {
                    queuedAtStop = queued();
                    return undefined;
                });
                await flush();
                expect(queuedAtStop).toBeUndefined();

                delivery.resolve(undefined);
                await observed;

                expect(queuedAtStop).toEqual([second]);
                expect(deliverFn).toHaveBeenCalledTimes(1);
                expect(await draining).toEqual({ delivered: 1, failed: 0, discarded: 0, unacknowledged: 0 });
                expect(jest.getTimerCount()).toBe(0);
            });

            describe('when the expiry job runs during a drain', () => {
                let reported: string[];

                /** One pass of the expiry job, now; returns how many rows it deleted. */
                function expire(): number {
                    return backend.deleteExpired(createEpochSeconds(Math.floor(Date.now() / 1000)));
                }

                /** Both rows are past their 24 hours, still queued, and the first is being sent. */
                const holdFirstDelivery = async (): Promise<{ draining: Promise<unknown>, delivery: PromiseWithResolvers<undefined> }> => {
                    const delivering = Promise.withResolvers<undefined>();
                    const delivery = Promise.withResolvers<undefined>();
                    deliverFn.mockImplementationOnce(async (): Promise<void> => {
                        delivering.resolve(undefined);
                        await delivery.promise;
                    });
                    jest.setSystemTime(new Date(Date.parse(CREATED) + DAY_MS));
                    const draining = real.drain(SERVICE);
                    await delivering.promise;
                    return { draining, delivery };
                };

                beforeEach(() => {
                    reported = [];
                    const report: OutboxDiscardReporter = (item, reason) => {
                        reported.push(`${item.dedupeKey} ${reason}`);
                        return true;
                    };
                    backend.reportExpiredTo(report);
                });

                test('the row being sent and the row next in the batch are delivered, not reported as expired', async () => {
                    const { draining, delivery } = await holdFirstDelivery();

                    expect(expire()).toBe(0);
                    expect(queued()).toHaveLength(2);
                    delivery.resolve(undefined);

                    expect(await draining).toEqual({ delivered: 2, failed: 0, discarded: 0, unacknowledged: 0 });
                    expect(queued()).toEqual([]);
                    expect(expire()).toBe(0);
                    expect(reported).toEqual([]);
                });

                test('a failed send is retried for another 24 hours and a row never reached expires at the next pass', async () => {
                    const { draining, delivery } = await holdFirstDelivery();
                    expect(expire()).toBe(0);
                    registry.isAvailable.mockImplementation(() => false);
                    delivery.reject(new Error('socket hang up'));
                    expect(await draining).toEqual({ delivered: 0, failed: 1, discarded: 0, unacknowledged: 0 });

                    expect(expire()).toBe(1);
                    expect(reported).toEqual(['second expired']);
                    expect(queued().map(row => row.dedupe_key)).toEqual(['first']);
                    jest.setSystemTime(new Date(Date.parse(CREATED) + 2 * DAY_MS));
                    expect(expire()).toBe(1);
                    expect(reported).toEqual(['second expired', 'first expired']);
                    expect(queued()).toEqual([]);
                });

                test('a drain that fails partway leaves its rows to the next pass', async () => {
                    const { draining, delivery } = await holdFirstDelivery();
                    registry.isAvailable.mockImplementation(() => {
                        throw new Error('registry broken');
                    });
                    delivery.reject(new OutboxVerificationPendingError());
                    await expect(draining).rejects.toThrow('registry broken');

                    expect(expire()).toBe(1);
                    expect(reported).toEqual(['second expired']);
                });
            });
        });
    });
});

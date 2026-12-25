import { describe, expect, test, mock } from 'bun:test';
import { flushMicrotasks } from '../../../helpers/event-loop';
import type { OutboxDrainer } from '@/services/outbox/drainer';
import { createOutboxDrainListener } from '@/services/outbox/health-listener';
import type { ServiceHealthChange, ServiceName } from '@/services/types';

const change = (service: ServiceName, newState: ServiceHealthChange['newState']): ServiceHealthChange => ({
    service, newState, previousState: 'offline', epoch: 1, timestamp: new Date(0),
});

describe('createOutboxDrainListener', () => {
    test('logs a drain that fails instead of leaving its rejection unhandled', async () => {
        const failure = new Error('database is locked');
        const drain = mock(async () => {
            throw failure;
        });
        const error = mock(() => undefined);

        createOutboxDrainListener({ drain } as unknown as OutboxDrainer, { error })(change('discord', 'online'));
        flushMicrotasks();

        expect(error.mock.calls as unknown[][]).toEqual([[{ error: failure }, 'Outbox drain after Discord came online failed']]);
    });

    test('drains only when Discord comes online', () => {
        const drain = mock(async () => ({ delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 }));
        const listener = createOutboxDrainListener({ drain } as unknown as OutboxDrainer, { error: mock(() => undefined) });
        listener(change('email', 'online'));
        listener(change('bsky', 'online'));
        listener(change('discord', 'offline'));
        expect(drain).not.toHaveBeenCalled();
        listener(change('discord', 'online'));
        expect(drain).toHaveBeenCalledTimes(1);
        expect(drain).toHaveBeenCalledWith('discord');
    });
});

import type { HealthChangeListener, ServiceLogger } from '../types';
import type { OutboxDrainer } from './drainer';

export function createOutboxDrainListener(drainer: OutboxDrainer, logger: Pick<ServiceLogger, 'error'>): HealthChangeListener {
    return (change) => {
        if(change.service === 'discord' && change.newState === 'online') {
            drainer.drain('discord').catch((error: unknown) => {
                logger.error({ error }, 'Outbox drain after Discord came online failed');
            });
        }
    };
}

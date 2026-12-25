import type { ApprovedOutboundActionWriter, ApprovedRequestWriter } from './types';

type ActionWriter = ApprovedOutboundActionWriter & ApprovedRequestWriter;

/**
 * Wrap an action writer so every newly persisted approval wakes the executor, which then
 * sends within seconds instead of waiting up to its 5-minute backoff. The wake happens only
 * after the durable write resolves; a failed write propagates and wakes nothing, and neither does
 * one that recorded nothing. The approval code sees a plain {@link ApprovedOutboundActionWriter}
 * or {@link ApprovedRequestWriter} and never learns about the executor.
 */
export function createWakingActionWriter(writer: ActionWriter, wake: () => void): ActionWriter {
    const wakeIf = <T>(recorded: T): T => {
        if(recorded) {
            wake();
        }
        return recorded;
    };
    return {
        create:     async action => wakeIf(await writer.create(action)),
        createFrom: async take => wakeIf(await writer.createFrom(take)),
    };
}

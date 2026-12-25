import { logger } from '@hughescr/logger';
import { DateTime } from 'luxon';
import type { DiscordCapability } from '../capability';
import type { ResponseRouter } from '../channel-registry';
import { sendEnvelopeResponse } from '../response-sender';
import {
    type ContextBuilder, type PerchConfig, type PerchScheduler, type PerchDriver, type PerchSlotHooks, type ActivityLogger,
    type Clock, type Conductor, type QueryEnvelope, type SubmitOptions, type TimeHeaderProvider, type TurnResult,
    createPerchScheduler, createPerchDriver
} from '@/agent';

/** Parameters for {@link setupPerchDriverAndScheduler}. */
interface SetupPerchDriverParams {
    /** `submit` for the driver, and `deliver` for the wrapper below. */
    conductor:         Pick<Conductor, 'submit' | 'deliver'>
    perchConfig:       PerchConfig
    clock:             Clock
    contextBuilder?:   Pick<ContextBuilder, 'buildPerchContext'>
    activityLogger?:   ActivityLogger
    responseRouter:    ResponseRouter
    discordCapability: DiscordCapability
    /** Optional composed perch-pause predicate, forwarded to {@link createPerchDriver}'s deps unchanged. */
    isPerchPaused?:    () => boolean
    /** Session-peers block 4: forwarded to {@link createPerchDriver} unchanged — see its own `PerchDriverDeps.timeHeader` doc. */
    timeHeader:        TimeHeaderProvider
    /** Slot-boundary callbacks, forwarded to {@link createPerchDriver} unchanged — see `PerchSlotHooks`. Supplied by `createPerchConductor`, so an identity-driven system-prompt reopen waits for the open slot to end. */
    slotHooks:         PerchSlotHooks
}

/**
 * Wraps `conductor` for the perch driver, so that the response of a slot turn goes to the well-known
 * `perch-time` channel, or nowhere when there is none. It goes through `conductor.deliver` and never
 * by a raw send, so that the journal records the delivery and a shutdown waits for it. A crash before
 * the send loses the reply: recovery leaves out the kind `perch`, so the next boot neither sends nor
 * reports it.
 * Only the driver uses this wrapper. A live message in the perch channel is handled by `runPerchTurn`
 * and `settlePerchTurn` in `handlers.ts`, and its reply goes to the channel it came from.
 */
function wrapConductorWithDelivery(
    conductor: Pick<Conductor, 'submit' | 'deliver'>,
    deps: Pick<SetupPerchDriverParams, 'responseRouter' | 'discordCapability'>
): Pick<Conductor, 'submit'> {
    const { responseRouter, discordCapability } = deps;

    async function deliverResult(envelope: QueryEnvelope, result: TurnResult): Promise<void> {
        if(!result.response) {
            return;
        }
        try {
            await conductor.deliver(envelope.id, () => sendEnvelopeResponse({
                envelopeId: envelope.id,
                kind:       envelope.kind,
                channelId:  undefined,
                text:       result.response,
                responseRouter,
                discordCapability,
            }));
        } catch (err) {
            logger.error({ err, envelopeId: envelope.id, kind: envelope.kind, msg: 'Perch turn response delivery failed' });
        }
    }

    return {
        submit: async (envelope: QueryEnvelope, options: SubmitOptions) => {
            const result = await conductor.submit(envelope, options);
            await deliverResult(envelope, result);
            return result;
        },
    };
}

/**
 * Creates the perch driver, and the scheduler that calls it. The scheduler is already started. The
 * driver alone decides whether a slot may run, and the caller must stop both at shutdown.
 */
export function setupPerchDriverAndScheduler(params: SetupPerchDriverParams): {
    driver:    PerchDriver
    scheduler: PerchScheduler
} {
    const { conductor, perchConfig, clock, contextBuilder, activityLogger, responseRouter, discordCapability, isPerchPaused, timeHeader, slotHooks } = params;

    const getCurrentLocalHour = (): number => DateTime.now().setZone(perchConfig.timezone).hour;

    const deliveringConductor = wrapConductorWithDelivery(conductor, { responseRouter, discordCapability });

    const driver = createPerchDriver({
        conductor: deliveringConductor,
        contextBuilder,
        clock,
        config:    perchConfig,
        getCurrentLocalHour,
        isPerchPaused,
        activityLogger,
        timeHeader,
        slotHooks,
        logger,
    });

    const scheduler = createPerchScheduler({
        logger,
        config:         perchConfig,
        onPerchTrigger: (slot) => {
            driver.runSlot(slot);
        },
    });

    scheduler.start();
    logger.info({ msg: 'Perch driver and scheduler initialized and started (conductor mode)' });

    return { driver, scheduler };
}

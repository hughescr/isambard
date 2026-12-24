import { logger } from '@hughescr/logger';
import type { Client } from 'discord.js';
import { DateTime } from 'luxon';
import type { DiscordCapability } from '../capability';
import type { ResponseRouter } from '../channel-registry';
import type { DiscordRateLimiter } from '../rate-limiter';
import { sendEnvelopeResponse } from '../response-sender';
import {
    type ContextBuilder, type PerchConfig, type PerchScheduler, type PerchDriver, type PerchSlotHooks, type ActivityLogger,
    type Clock, type Conductor, type QueryEnvelope, type SubmitOptions, type TimeHeaderProvider, type TurnResult,
    createPerchScheduler, createPerchDriver
} from '@/agent';
import { ResponseUnavailableError } from '@/errors';

/** Parameters for {@link setupPerchDriverAndScheduler}. */
interface SetupPerchDriverParams {
    /** `submit` for the driver, and `deliver` for the wrapper below. */
    conductor:          Pick<Conductor, 'submit' | 'deliver'>
    perchConfig:        PerchConfig
    clock:              Clock
    contextBuilder?:    Pick<ContextBuilder, 'buildPerchContext'>
    activityLogger?:    ActivityLogger
    responseRouter:     ResponseRouter
    client:             Client
    rateLimiter:        DiscordRateLimiter
    /** Optional capability facade for outbox fallback when Discord is offline. */
    discordCapability?: DiscordCapability
    /** Optional composed perch-pause predicate, forwarded to {@link createPerchDriver}'s deps unchanged. */
    isPerchPaused?:     () => boolean
    /** Session-peers block 4: forwarded to {@link createPerchDriver} unchanged — see its own `PerchDriverDeps.timeHeader` doc. */
    timeHeader?:        TimeHeaderProvider
    /** Slot-boundary callbacks, forwarded to {@link createPerchDriver} unchanged — see `PerchSlotHooks`. Supplied by `createPerchConductor`, so an identity-driven system-prompt reopen waits for the open slot to end. */
    slotHooks?:         PerchSlotHooks
}

/**
 * Wraps `conductor` for the perch driver, so that a settled slot turn with a response is delivered
 * to the well-known `perch-time` channel — via `conductor.deliver` (the same idempotent,
 * journal-backed path `coordinator-setup.ts`/`handlers.ts` use for conversation turns), never a
 * raw send, so a crash between the turn settling and the send landing is recovered on the next
 * boot instead of silently lost or double-sent. Only the driver submits through this wrapper: a
 * live perch-channel message goes through `handlers.ts`'s own `submitPerchChannelMessage`, which
 * delivers its reply to the ORIGINATING channel.
 *
 * `perch` classifies as a well-known delivery target in the router; the sender
 * resolves the channel and turns a missing channel into an intentional skip.
 */
function wrapConductorWithDelivery(
    conductor: Pick<Conductor, 'submit' | 'deliver'>,
    deps: Pick<SetupPerchDriverParams, 'responseRouter' | 'client' | 'rateLimiter' | 'discordCapability'>
): Pick<Conductor, 'submit'> {
    const { responseRouter, client, rateLimiter, discordCapability } = deps;

    async function deliverResult(envelope: QueryEnvelope, result: TurnResult): Promise<void> {
        if(!result.response) {
            return;
        }
        try {
            await conductor.deliver(envelope.id, async () => {
                const sendResult = await sendEnvelopeResponse({
                    envelopeId: envelope.id,
                    kind:       envelope.kind,
                    channelId:  undefined,
                    text:       result.response,
                    responseRouter,
                    client,
                    rateLimiter,
                    discordCapability,
                });
                switch(sendResult.status) {
                    case 'sent': {
                        return { kind: 'committed', disposition: 'sent', channelId: sendResult.channelId, messageIds: sendResult.messageIds };
                    }
                    case 'queued': {
                        return { kind: 'committed', disposition: 'queued', channelId: sendResult.channelId, outboxIds: sendResult.outboxIds };
                    }
                    case 'skipped': {
                        return { kind: 'skipped', reason: sendResult.reason };
                    }
                    case 'unavailable': {
                        throw new ResponseUnavailableError();
                    }
                }
            });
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
 * Perch setup: builds a {@link createPerchDriver} bound to a {@link wrapConductorWithDelivery}-
 * wrapped perch conductor and a {@link createPerchScheduler} that calls `driver.runSlot()` on every
 * trigger — the driver alone decides whether a slot may run (see `perch-driver.ts`'s own doc).
 * Returns the driver so the caller (`bot.ts`) can `stop()` it during shutdown. There is no presence wiring
 * here — the perch conductor's own ledger feeds presence (see `bot.ts`'s presence composition).
 * @param params See {@link SetupPerchDriverParams}.
 * @returns The built driver and scheduler; the scheduler has already been started.
 */
export function setupPerchDriverAndScheduler(params: SetupPerchDriverParams): {
    driver:    PerchDriver
    scheduler: PerchScheduler
} {
    const { conductor, perchConfig, clock, contextBuilder, activityLogger, responseRouter, client, rateLimiter, discordCapability, isPerchPaused, timeHeader, slotHooks } = params;

    const getCurrentLocalHour = (): number => DateTime.now().setZone(perchConfig.timezone).hour;

    const deliveringConductor = wrapConductorWithDelivery(conductor, {
        responseRouter, client, rateLimiter, discordCapability,
    });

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

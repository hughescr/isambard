/**
 * The perch driver alone decides when a perch slot may run, and owns the slot's turn from start to
 * end: it refuses a slot while perch is paused, folds an overlapping trigger into a single pending
 * flag, submits the slot envelope, and limits how long the slot may take.
 *
 * A submitted slot can wait a long time behind another turn. Two things cover that wait:
 *
 * - `canStart`: the conductor asks it when it would start the turn, so a slot does not start while
 *   perch is paused, once its window (`endsAt`) has closed, or after `stop()`, which disarms the
 *   time limit.
 * - `signal`: aborted `interruptGraceMinutes` after `endsAt`. The conductor then withdraws a slot
 *   that still waits, or interrupts the slot's own running turn, and never another turn. The limit
 *   is armed before the perch context is built, so a slow build does not extend the slot.
 *
 * @module agent/perch/perch-driver
 */
import type { Logger } from '@hughescr/logger';
import type { ActivityLogger } from '../activity-types';
import { buildPerchSlotEnvelope, computeSlotEndsAt } from './envelope';
import { getSlotForHour } from './schedule';
import type { PerchConfig, PerchSlot } from './types';
import type { ContextBuilder } from '@/agent/context-builder';
import type { Clock, Conductor, TimeHeaderProvider } from '@/agent/session';

/** Grace period fallback (minutes) used when {@link PerchConfig.interruptGraceMinutes} is
 * omitted — mirrors `perchConfigSchema`'s own default in `@/config`. */
const DEFAULT_INTERRUPT_GRACE_MINUTES = 2;

/**
 * Called at both ends of a slot that was submitted, not of a trigger that was refused or deferred.
 * Every start gets exactly one end, also when the slot was withdrawn, interrupted or rejected.
 *
 * The perch session (`src/app/sessions.ts`) reopens for a changed identity from `onSlotEnd`, never
 * in the middle of a slot. The next slot then waits behind that reopen, which itself waits up to
 * `session.reopenTaskWaitMs` for background work of the old session (#97).
 */
export interface PerchSlotHooks {
    /** Called synchronously as a slot is submitted. */
    onSlotStart: () => void
    /** Called synchronously once that slot has settled, before any pending trigger is run. */
    onSlotEnd:   () => void
}

/** Dependencies for {@link createPerchDriver}. */
export interface PerchDriverDeps {
    /** Only the surface the driver needs: submitting the slot turn. */
    conductor:           Pick<Conductor, 'submit'>
    /** Builds the perch context block injected into the slot envelope. Omitted context renders as an empty block. */
    contextBuilder?:     Pick<ContextBuilder, 'buildPerchContext'>
    clock:               Clock
    config:              PerchConfig
    /** Current local hour (0-23), which decides the slot of every trigger that names none. */
    getCurrentLocalHour: () => number
    /**
     * Reports whether the daily cost ceiling or the quota window has paused perch. While it returns
     * true no slot starts; a running slot is left alone. Omitted, perch is never paused.
     */
    isPerchPaused?:      () => boolean
    activityLogger?:     Pick<ActivityLogger, 'log'>
    /**
     * Renders the slot envelope's time header. The composition root supplies a provider that
     * appends the ambient other-session/quota lines.
     */
    timeHeader:          TimeHeaderProvider
    slotHooks:           PerchSlotHooks
    logger:              Pick<Logger, 'info' | 'warn' | 'error' | 'debug'>
}

/** What {@link PerchDriver.runSlot} returns: `'started'` when a fresh slot was submitted,
 * `'deferred'` when a slot was already submitted and this trigger was folded into the single
 * pending flag instead, `'refused'` when perch is paused or the driver has stopped. */
export type RunSlotOutcome = 'started' | 'deferred' | 'refused';

/** The perch driver returned by {@link createPerchDriver}. */
export interface PerchDriver {
    /** Submits `slot` (by default the slot of the current local hour), if a slot may run now. */
    runSlot: (slot?: PerchSlot) => RunSlotOutcome
    /** Cancels triggers synchronously. Join the slot and its writes alongside conductor shutdown. */
    stop:    () => Promise<void>
}

/** There is no time limit to disarm before the first slot. */
const noLimit = (): void => undefined;

/**
 * Creates a perch driver. See the module doc for the overlap, pause and time-limit contract.
 * @param deps See {@link PerchDriverDeps}.
 * @returns A {@link PerchDriver}.
 */
export function createPerchDriver(deps: PerchDriverDeps): PerchDriver {
    const { conductor, contextBuilder, clock, config, getCurrentLocalHour, isPerchPaused, activityLogger, logger, slotHooks, timeHeader } = deps;
    const limitMs = (config.slotWindowMinutes + (config.interruptGraceMinutes ?? DEFAULT_INTERRUPT_GRACE_MINUTES)) * 60_000;

    let stopped = false;
    let slotDone = Promise.resolve();
    let activityDone = Promise.resolve();
    let slotRunning = false;
    let pending = false;
    /** Disarms the time limit of the latest slot. */
    let clearLimit = noLimit;

    function logActivity(type: 'perch-start' | 'perch-end', summary: string): void {
        if(activityLogger) {
            const write = activityLogger.log({ type, summary }).catch((err: unknown) => {
                logger.warn({ err, type }, 'Failed to log perch activity');
            });
            activityDone = activityDone.then(async () => write);
        }
    }

    /** Arms the slot's time limit and returns the signal that it aborts. */
    function armLimit(): AbortSignal {
        const limit = new AbortController();
        const timer = clock.setTimer(() => {
            limit.abort();
        }, limitMs);
        clearLimit = () => {
            clock.clearTimer(timer);
        };
        return limit.signal;
    }

    function onSlotSettled(summary: string): void {
        clearLimit();
        slotRunning = false;
        logActivity('perch-end', summary);
        // Before the pending-trigger branch below: a host deferring work to the slot boundary
        // (the identity-driven system-prompt reopen) must be told the slot is over BEFORE the
        // next one is started, or its "no slot is open" test would read the new slot instead.
        slotHooks.onSlotEnd();

        if(pending) {
            pending = false;
            // The slot of this moment, not of the deferred trigger: time has passed since then.
            runSlot();
        }
    }

    /**
     * Builds and submits the slot envelope, then runs {@link onSlotSettled} once the turn
     * resolves. When `contextBuilder` is omitted this never awaits before the `conductor.submit`
     * call below — so `runSlot`'s caller observes that submission synchronously; only an actual
     * `buildPerchContext` call introduces a real await point.
     */
    async function submitSlot(slot: PerchSlot, now: Date, signal: AbortSignal): Promise<void> {
        const endsAt = computeSlotEndsAt(now, config.slotWindowMinutes);
        let perchContext = '';
        if(contextBuilder) {
            try {
                perchContext = await contextBuilder.buildPerchContext(now);
            } catch (err) {
                logger.warn({ err, slot }, 'Failed to build perch context; continuing without it');
            }
        }

        const envelope = buildPerchSlotEnvelope({
            slot, now, timezone: config.timezone, endsAt, timeHeader: timeHeader(config.timezone), perchContext,
        });
        logActivity('perch-start', `Perch slot started (slot: ${slot})`);

        let summary = 'Perch slot completed';
        try {
            if(!stopped) {
                const { status } = await conductor.submit(envelope, {
                    priority: 'normal',
                    signal,
                    canStart: () => !stopped && !isPerchPaused?.() && clock.now() < endsAt.getTime(),
                });
                if(status === 'withdrawn') {
                    summary = 'Perch slot withdrawn before its turn started';
                    logger.info({ slot }, summary);
                }
            }
        } catch (err) {
            logger.error({ err, slot }, 'Perch slot turn failed');
        }
        onSlotSettled(summary);
    }

    function runSlot(slot: PerchSlot = getSlotForHour(getCurrentLocalHour())): RunSlotOutcome {
        if(stopped) {
            return 'refused';
        }
        if(isPerchPaused?.()) {
            logger.debug({ slot }, 'Perch slot refused - perch paused');
            return 'refused';
        }
        if(slotRunning) {
            pending = true;
            return 'deferred';
        }

        slotRunning = true;
        slotHooks.onSlotStart();
        logger.info({ slot }, 'Starting perch slot');
        slotDone = submitSlot(slot, new Date(clock.now()), armLimit());

        return 'started';
    }

    return {
        runSlot,
        async stop(): Promise<void> {
            stopped = true;
            clearLimit();
            pending = false;
            await slotDone;
            // The final perch-end write only exists once the slot has settled.
            await activityDone;
        },
    };
}

import { describe, test, expect, beforeEach, afterEach, mock, jest, type Mock } from 'bun:test';
import type { Logger } from '@hughescr/logger';
import { FakeClock } from '../../../helpers/fake-clock';
import type { ActivityLogger } from '@/agent/activity-types';
import { createPerchDriver, type PerchDriverDeps, type PerchSlotHooks } from '@/agent/perch/perch-driver';
import type { PerchConfig } from '@/agent/perch/types';
import type { Conductor, Envelope, SubmitOptions, TurnResult } from '@/agent/session';

/** Flushes enough microtask ticks for a promise chain (e.g. an awaited contextBuilder call) to settle. */
async function flush(): Promise<void> {
    for(let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

const RESULT_BASE = { envelopeId: 'envelope-id', sessionId: 'session-id', contextUsagePercent: 0 };

/** Minimal-but-complete completed TurnResult fixture. */
function makeTurnResult(): TurnResult {
    return { ...RESULT_BASE, status: 'completed', response: 'ok' };
}

/** A TurnResult for a turn that the slot's own signal interrupted. */
function makeInterruptedTurnResult(): TurnResult {
    return {
        ...RESULT_BASE, status: 'interrupted', response: null, partialWork: { thinking: '', text: '', pendingToolUse: null, sessionId: undefined }, cancellationSource: 'caller_signal',
    };
}

interface FakeSubmission {
    envelope: Envelope
    options:  SubmitOptions
    resolve:  (result: TurnResult) => void
    /** Typed `Error` (not `unknown`) so `submit`'s wrapper below can call the native Promise
     * executor's `reject` with it directly without tripping `prefer-promise-reject-errors`. */
    reject:   (error: Error) => void
}

/**
 * A fake conductor that captures every `submit()` call and never settles it by itself, so tests
 * control exactly when a turn "finishes". What the conductor does with the submission's `signal`
 * and `canStart` is covered on a real one in `perch-slot-limits.test.ts`.
 */
function createFakeConductor(): Pick<Conductor, 'submit'> & { submissions: FakeSubmission[] } {
    const submissions: FakeSubmission[] = [];
    return {
        submissions,
        submit: mock((envelope: Envelope, options: SubmitOptions) => new Promise<TurnResult>((resolve, reject) => {
            submissions.push({ envelope, options, resolve, reject });
        })),
    };
}

function createMockLogger(): Logger {
    return {
        debug: mock(() => {}),
        info:  mock(() => {}),
        warn:  mock(() => {}),
        error: mock(() => {}),
    } as unknown as Logger;
}

function createMockActivityLogger(): ActivityLogger {
    return { log: mock(() => Promise.resolve()) };
}

const MAX_SESSION_MINUTES = 20;
const INTERRUPT_GRACE_MINUTES = 7;
const MINUTE_MS = 60_000;

function makeConfig(overrides: Partial<PerchConfig> = {}): PerchConfig {
    return {
        enabled:               true,
        timezone:              'America/Los_Angeles',
        intervalMinutes:       60,
        slotWindowMinutes:     MAX_SESSION_MINUTES,
        interruptGraceMinutes: INTERRUPT_GRACE_MINUTES,
        ...overrides,
    };
}

describe('createPerchDriver', () => {
    let clock: FakeClock;
    let conductor: ReturnType<typeof createFakeConductor>;
    let activityLogger: ActivityLogger;
    let logger: Logger;
    let getCurrentLocalHour: Mock<() => number>;
    let deps: PerchDriverDeps;

    beforeEach(() => {
        clock = new FakeClock(Date.parse('2026-09-05T12:00:00.000Z'));
        conductor = createFakeConductor();
        activityLogger = createMockActivityLogger();
        logger = createMockLogger();
        getCurrentLocalHour = mock(() => 14);
        deps = {
            conductor,
            clock,
            config: makeConfig(),
            getCurrentLocalHour,
            activityLogger,
            logger,
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('runSlot submits a perch envelope, returns "started", and logs perch-start', () => {
        const driver = createPerchDriver(deps);

        const outcome = driver.runSlot('afternoon');

        expect(outcome).toBe('started');
        expect(conductor.submit).toHaveBeenCalledTimes(1);
        const { envelope, options } = conductor.submissions[0];
        expect(envelope.kind).toBe('perch');
        expect(options.priority).toBe('normal');
        expect(activityLogger.log).toHaveBeenCalledWith({
            type:    'perch-start',
            summary: 'Perch slot started (slot: afternoon)',
        });
        expect(envelope.text.endsWith('Deliberate breadth protects against attractor-capture, and convergence rarely notices itself from the inside.')).toBe(true);
    });

    test('renders the slot envelope\'s time header with formatTimeHeader and the perch timezone by default', () => {
        const driver = createPerchDriver(deps);

        driver.runSlot('afternoon');

        expect(conductor.submissions[0].envelope.text).toContain('## Current Time');
    });

    test('takes the slot envelope\'s time header from an injected provider, called with the perch timezone (session-peers block 4)', () => {
        const timeHeader = mock((_tz?: string) => 'AMBIENT-HEADER\n- Perch: idle');
        const driver = createPerchDriver({ ...deps, timeHeader });

        driver.runSlot('afternoon');

        expect(timeHeader).toHaveBeenCalledWith(makeConfig().timezone);
        expect(conductor.submissions[0].envelope.text).toContain('- Perch: idle');
    });

    test('stamps the slot envelope with the exact instant the slot started', () => {
        const startMs = clock.now();
        const driver = createPerchDriver(deps);

        driver.runSlot('afternoon');

        expect(conductor.submissions[0].envelope.createdAt).toEqual(new Date(startMs));
    });

    test('a trigger that names no slot gets the slot of the current local hour', () => {
        const driver = createPerchDriver(deps);

        expect(driver.runSlot()).toBe('started');

        expect(conductor.submissions[0].envelope.text).toContain('[PERCH · Afternoon (2pm-4pm Pacific) slot');
        expect(logger.info).toHaveBeenCalledWith({ slot: 'afternoon' }, 'Starting perch slot');
    });

    describe('the time limit', () => {
        test.each([
            ['the configured grace period', INTERRUPT_GRACE_MINUTES, INTERRUPT_GRACE_MINUTES],
            ['2 minutes when the grace period is omitted', undefined, 2],
        ])('aborts the slot\'s signal at endsAt plus %s', (_label, interruptGraceMinutes, grace) => {
            const driver = createPerchDriver({ ...deps, config: makeConfig({ interruptGraceMinutes }) });
            driver.runSlot('afternoon');
            const { signal } = conductor.submissions[0].options;

            clock.advance((MAX_SESSION_MINUTES + grace) * MINUTE_MS - 1);
            expect(signal?.aborted).toBe(false);
            clock.advance(1);
            expect(signal?.aborted).toBe(true);
        });

        test('counts from the trigger, not from the end of the context build', async () => {
            const context = Promise.withResolvers<string>();
            const driver = createPerchDriver({ ...deps, contextBuilder: { buildPerchContext: () => context.promise } });
            driver.runSlot('afternoon');
            clock.advance((MAX_SESSION_MINUTES + INTERRUPT_GRACE_MINUTES) * MINUTE_MS);
            context.resolve('');
            await flush();

            expect(conductor.submissions[0].options.signal?.aborted).toBe(true);
        });

        test('is disarmed when the slot ends, and the next slot has its own', async () => {
            const driver = createPerchDriver(deps);
            driver.runSlot('afternoon');
            conductor.submissions[0].resolve(makeTurnResult());
            await flush();
            clock.advance(MINUTE_MS);
            driver.runSlot('afternoon');

            clock.advance((MAX_SESSION_MINUTES + INTERRUPT_GRACE_MINUTES) * MINUTE_MS - 1);
            expect(conductor.submissions.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
            clock.advance(1);
            expect(conductor.submissions.map(({ options }) => options.signal?.aborted)).toEqual([false, true]);
        });
    });

    describe('a pause', () => {
        test('refuses a trigger, and the next trigger after the pause starts', () => {
            let paused = true;
            const driver = createPerchDriver({ ...deps, isPerchPaused: () => paused });

            expect(driver.runSlot('afternoon')).toBe('refused');
            expect(conductor.submit).not.toHaveBeenCalled();
            expect(activityLogger.log).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith({ slot: 'afternoon' }, 'Perch slot refused - perch paused');

            paused = false;
            expect(driver.runSlot('afternoon')).toBe('started');
        });

        test('refuses a trigger during a running slot instead of postponing it', async () => {
            let paused = false;
            const driver = createPerchDriver({ ...deps, isPerchPaused: () => paused });
            driver.runSlot('afternoon');
            paused = true;
            expect(driver.runSlot('afternoon')).toBe('refused');
            paused = false;
            conductor.submissions[0].resolve(makeTurnResult());
            await flush();

            expect(conductor.submit).toHaveBeenCalledTimes(1);
        });

        test('drops a postponed slot for good', async () => {
            let paused = false;
            const driver = createPerchDriver({ ...deps, isPerchPaused: () => paused });
            driver.runSlot('afternoon');
            expect(driver.runSlot('afternoon')).toBe('deferred');
            paused = true;
            conductor.submissions[0].resolve(makeTurnResult());
            await flush();
            expect(conductor.submit).toHaveBeenCalledTimes(1);

            paused = false;
            expect(driver.runSlot('afternoon')).toBe('started');
            conductor.submissions[1].resolve(makeTurnResult());
            await flush();
            expect(conductor.submit).toHaveBeenCalledTimes(2);
        });
    });

    test('a slot may start only before its end and while perch is not paused', () => {
        let paused = false;
        const driver = createPerchDriver({ ...deps, isPerchPaused: () => paused });
        driver.runSlot('afternoon');
        const { canStart } = conductor.submissions[0].options;

        expect(canStart?.()).toBe(true);
        paused = true;
        expect(canStart?.()).toBe(false);
        paused = false;
        clock.advance(MAX_SESSION_MINUTES * MINUTE_MS - 1);
        expect(canStart?.()).toBe(true);
        clock.advance(1);
        expect(canStart?.()).toBe(false);
    });

    test('a slot may start when no pause is wired', () => {
        createPerchDriver(deps).runSlot('afternoon');

        expect(conductor.submissions[0].options.canStart?.()).toBe(true);
    });

    test('a slot that was withdrawn before its turn started is not reported as completed', async () => {
        const driver = createPerchDriver(deps);
        driver.runSlot('afternoon');
        conductor.submissions[0].resolve({ ...RESULT_BASE, status: 'withdrawn', response: null, cancellationSource: 'caller_signal' });
        await flush();

        expect(activityLogger.log).toHaveBeenLastCalledWith({ type: 'perch-end', summary: 'Perch slot withdrawn before its turn started' });
        expect(logger.info).toHaveBeenLastCalledWith({ slot: 'afternoon' }, 'Perch slot withdrawn before its turn started');
        expect(driver.runSlot('afternoon')).toBe('started');
    });

    test('an overlapping trigger while a slot turn is running submits nothing and returns "deferred"', () => {
        const driver = createPerchDriver(deps);
        driver.runSlot('afternoon');

        const outcome = driver.runSlot('afternoon');

        expect(outcome).toBe('deferred');
        expect(conductor.submit).toHaveBeenCalledTimes(1);
    });

    test('repeated overlapping triggers submit exactly one slot envelope for the current hour, once the slot ends', async () => {
        getCurrentLocalHour.mockReturnValue(10); // mid-morning
        const driver = createPerchDriver(deps);
        driver.runSlot('mid-morning');

        // The 10:59 trigger:
        expect(driver.runSlot('mid-morning')).toBe('deferred');
        // The 11:00 trigger — hour has now rolled over, but the running slot's own envelope is unaffected:
        getCurrentLocalHour.mockReturnValue(11);
        expect(driver.runSlot('unscheduled')).toBe('deferred');

        expect(conductor.submit).toHaveBeenCalledTimes(1);

        conductor.submissions[0].resolve(makeTurnResult());
        await Promise.resolve();

        // Exactly one new submission, for the hour current at completion time (11 -> unscheduled).
        expect(conductor.submit).toHaveBeenCalledTimes(2);
        expect(conductor.submissions[1].envelope.kind).toBe('perch');
        expect(conductor.submissions[1].envelope.text).toContain('Unscheduled');

        conductor.submissions[1].resolve(makeTurnResult());
        await flush();
        expect(conductor.submit).toHaveBeenCalledTimes(2);
    });

    test('perch-end is logged once the slot turn settles', async () => {
        const driver = createPerchDriver(deps);
        driver.runSlot('afternoon');

        conductor.submissions[0].resolve(makeTurnResult());
        await Promise.resolve();

        expect(activityLogger.log).toHaveBeenCalledWith({
            type:    'perch-end',
            summary: 'Perch slot completed',
        });
    });

    describe('slot hooks', () => {
        /** Records the slot boundaries the driver reports, in order, as `'start'`/`'end'` strings. */
        function recordingHooks(): { calls: string[], hooks: PerchSlotHooks } {
            const calls: string[] = [];
            return {
                calls,
                hooks: {
                    onSlotStart: () => { calls.push('start'); },
                    onSlotEnd:   () => { calls.push('end'); },
                },
            };
        }

        test('onSlotStart fires when a slot turn is actually started', () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });

            expect(driver.runSlot('afternoon')).toBe('started');

            expect(calls).toEqual(['start']);
        });

        test('onSlotStart does not fire for a trigger that was merely folded into the pending flag', () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });
            driver.runSlot('afternoon');

            expect(driver.runSlot('afternoon')).toBe('deferred');

            expect(calls).toEqual(['start']);
        });

        test('onSlotEnd fires once the slot turn settles', async () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });
            driver.runSlot('afternoon');

            conductor.submissions[0].resolve(makeTurnResult());
            await flush();

            expect(calls).toEqual(['start', 'end']);
        });

        test('onSlotEnd fires when the time limit is what ends the slot', async () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });
            driver.runSlot('afternoon');

            clock.advance((MAX_SESSION_MINUTES + INTERRUPT_GRACE_MINUTES) * MINUTE_MS);
            expect(calls).toEqual(['start']);
            conductor.submissions[0].resolve(makeInterruptedTurnResult());
            await flush();

            expect(calls).toEqual(['start', 'end']);
        });

        test('a deferred trigger reports a second start after the first slot\'s end', async () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });
            driver.runSlot('afternoon');
            driver.runSlot('afternoon');

            conductor.submissions[0].resolve(makeTurnResult());
            await flush();

            expect(calls).toEqual(['start', 'end', 'start']);
        });

        test('a slot turn that rejects still reports its end', async () => {
            const { calls, hooks } = recordingHooks();
            const driver = createPerchDriver({ ...deps, slotHooks: hooks });
            driver.runSlot('afternoon');

            conductor.submissions[0].reject(new Error('slot turn failed'));
            await flush();

            expect(calls).toEqual(['start', 'end']);
        });

        test('the driver runs perfectly well with no slot hooks wired at all', async () => {
            const driver = createPerchDriver(deps);

            expect(driver.runSlot('afternoon')).toBe('started');
            conductor.submissions[0].resolve(makeTurnResult());
            await flush();

            expect(activityLogger.log).toHaveBeenCalledWith(expect.objectContaining({ type: 'perch-end' }));
        });
    });

    test('shutdown joins the slot and both activity writes without accepting a late trigger', async () => {
        const start = Promise.withResolvers<void>();
        const end = Promise.withResolvers<void>();
        const log = mock<ActivityLogger['log']>(event => (event.type === 'perch-start' ? start.promise : end.promise));
        const driver = createPerchDriver({ ...deps, activityLogger: { log } });
        driver.runSlot('afternoon');
        const close = mock(() => undefined);
        const stopping = Promise.resolve(driver.stop()).then(close);
        await flush();
        expect(close).not.toHaveBeenCalled();
        conductor.submissions[0].resolve(makeTurnResult());
        await flush();
        expect(log).toHaveBeenCalledTimes(2);
        expect(driver.runSlot('afternoon')).toBe('refused');
        end.resolve();
        await flush();
        expect(close).not.toHaveBeenCalled();
        start.resolve();
        await stopping;
        expect(close).toHaveBeenCalledTimes(1);
        expect(conductor.submit).toHaveBeenCalledTimes(1);
    });

    test('shutdown joins a context build without submitting another turn to the closing conductor', async () => {
        const context = Promise.withResolvers<string>();
        const end = Promise.withResolvers<void>();
        const log = mock<ActivityLogger['log']>(event => (event.type === 'perch-end' ? end.promise : Promise.resolve()));
        const driver = createPerchDriver({ ...deps, activityLogger: { log }, contextBuilder: { buildPerchContext: () => context.promise } });
        driver.runSlot('afternoon');
        const close = mock(() => undefined);
        const stopping = Promise.resolve(driver.stop()).then(close);
        context.resolve('context');
        await flush();
        expect(conductor.submit).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledTimes(2);
        expect(close).not.toHaveBeenCalled();
        end.resolve();
        await stopping;
        expect(close).toHaveBeenCalledTimes(1);
    });

    test('stop() before any slot resolves', async () => {
        await expect(createPerchDriver(deps).stop()).resolves.toBeUndefined();
    });

    test('stop() disarms the time limit and the pending flag: no abort, and no auto-resumed slot', async () => {
        const driver = createPerchDriver(deps);
        driver.runSlot('afternoon');
        expect(driver.runSlot('afternoon')).toBe('deferred');

        const stopping = driver.stop();

        clock.runAll();
        expect(conductor.submit).toHaveBeenCalledTimes(1);
        expect(conductor.submissions[0].options.signal?.aborted).toBe(false);

        conductor.submissions[0].resolve(makeTurnResult());
        await stopping;

        expect(conductor.submit).toHaveBeenCalledTimes(1);
        expect(getCurrentLocalHour).not.toHaveBeenCalled();
    });

    test('a failed slot turn is logged and still runs perch-end / the pending resolution', async () => {
        const driver = createPerchDriver(deps);
        driver.runSlot('afternoon');

        conductor.submissions[0].reject(new Error('SDK submit rejected'));
        await Promise.resolve();

        expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), slot: 'afternoon' }), 'Perch slot turn failed');
        expect(activityLogger.log).toHaveBeenCalledWith(expect.objectContaining({ type: 'perch-end' }));
    });

    test('a perch-activity log failure is itself logged as a warning, not thrown', async () => {
        activityLogger = { log: mock(() => Promise.reject(new Error('activity log store unavailable'))) };
        deps = { ...deps, activityLogger };
        const driver = createPerchDriver(deps);

        driver.runSlot('afternoon');
        await Promise.resolve();

        expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), type: 'perch-start' }), 'Failed to log perch activity');
    });

    describe('perch context (ContextBuilder)', () => {
        test('injects a successfully-built perch context into the slot envelope', () => {
            const buildPerchContext = mock(() => Promise.resolve('## Perch context\nQuiet night, nothing pending.'));
            deps = { ...deps, contextBuilder: { buildPerchContext } };
            const driver = createPerchDriver(deps);

            driver.runSlot('afternoon');

            expect(buildPerchContext).toHaveBeenCalledTimes(1);
        });

        test('builds the perch context for the instant the slot started, not for its end', () => {
            const startMs = clock.now();
            const buildPerchContext = mock((_now?: Date) => Promise.resolve(''));
            deps = { ...deps, contextBuilder: { buildPerchContext } };
            const driver = createPerchDriver(deps);

            driver.runSlot('afternoon');

            expect(buildPerchContext).toHaveBeenCalledWith(new Date(startMs));
        });

        test('a real (awaited) perch context still lands in the envelope text once the build resolves', async () => {
            const buildPerchContext = mock(() => Promise.resolve('## Perch context\nQuiet night, nothing pending.'));
            deps = { ...deps, contextBuilder: { buildPerchContext } };
            const driver = createPerchDriver(deps);

            driver.runSlot('afternoon');
            await flush();

            expect(conductor.submissions[0].envelope.text).toContain('Quiet night, nothing pending.');
        });

        test('a rejected perch context build degrades to an empty context block, logs a warning, and still submits the slot', async () => {
            const buildPerchContext = mock(() => Promise.reject(new Error('context store unavailable')));
            deps = { ...deps, contextBuilder: { buildPerchContext } };
            const driver = createPerchDriver(deps);

            driver.runSlot('afternoon');
            await flush();

            expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error), slot: 'afternoon' }), 'Failed to build perch context; continuing without it');
            expect(conductor.submit).toHaveBeenCalledTimes(1);
            expect(conductor.submissions[0].envelope.kind).toBe('perch');
        });
    });
});

/**
 * Behavioural tests for {@link setupPerchDriverAndScheduler} (P12): the conductor-mode branch of
 * perch setup — no `stateManager`/`PerchSessionRunner`, just a {@link createPerchDriver} wired to
 * a {@link createPerchScheduler} that triggers it unconditionally, and a conductor
 * wrapped so a settled slot turn's response is delivered to the well-known
 * `perch-time` channel.
 */
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { mockLogger } from '../../../../setup';
import * as agentModule from '@/agent';
import { type SendOutcome, type PerchConfig, type TurnResult  } from '@/agent';
import { createChannelId } from '@/agent/types';
import { ResponseUnavailableError } from '@/errors';
import { ResponseRouter } from '@/integrations/discord/channel-registry';
import * as responseSenderModule from '@/integrations/discord/response-sender';
import { setupPerchDriverAndScheduler } from '@/integrations/discord/setup/perch-setup';

type SetupParams = Parameters<typeof setupPerchDriverAndScheduler>[0];

const PERCH_CONFIG: PerchConfig = {
    enabled:               true,
    timezone:              'America/Los_Angeles',
    intervalMinutes:       60,
    slotWindowMinutes:     45,
    interruptGraceMinutes: 2,
};

/** Minimal-but-complete `TurnResult` fixture: `completed` when given a string `response`, else a reply-less `failed` turn. */
function makeTurnResult(overrides: { envelopeId?: string, response?: string } = {}): TurnResult {
    const base = { envelopeId: overrides.envelopeId ?? 'env-1', sessionId: 'session-id', contextUsagePercent: 0 };
    return overrides.response === undefined
        ? { ...base, status: 'failed', response: null, error: new Error('no reply') }
        : { ...base, status: 'completed', response: overrides.response };
}

/** A `TurnResult` for a turn the perch driver's own `interruptCurrent` cut short. */
function makeInterruptedTurnResult(envelopeId: string): TurnResult {
    return {
        envelopeId, sessionId: 'session-id', contextUsagePercent: 0, status: 'interrupted', response: null, partialWork: { thinking: '', text: '', pendingToolUse: null, sessionId: undefined }, cancellationSource: 'interrupt_current',
    };
}

function deliveryDeps(overrides: Record<string, unknown> = {}): Pick<SetupParams, 'responseRouter' | 'discordCapability'> {
    return {
        responseRouter:    { resolveDeliveryTarget: ResponseRouter.prototype.resolveDeliveryTarget },
        discordCapability: {},
        ...overrides,
    } as unknown as Pick<SetupParams, 'responseRouter' | 'discordCapability'>;
}

describe('setupPerchDriverAndScheduler', () => {
    // The shared `mockLogger` preload singleton can arrive carrying calls recorded by
    // whichever randomly-ordered file ran before this one; the `not.toHaveBeenCalled()`
    // assertions below must only see this test's own calls.
    beforeEach(() => {
        mockLogger.error.mockClear();
        mockLogger.info.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        mockLogger.error.mockClear();
        mockLogger.info.mockClear();
    });

    it('creates a driver on the wrapped conductor and starts a scheduler', async () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        const createPerchSchedulerSpy = jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };

        const result = setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy).toHaveBeenCalledTimes(1);
        const driverArgs = createPerchDriverSpy.mock.calls[0][0];
        const envelope = { id: 'env-perch-wired', kind: 'perch' } as unknown as Parameters<typeof driverArgs.conductor.submit>[0];
        const turnResult = makeTurnResult({ envelopeId: 'env-perch-wired' });
        conductor.submit.mockResolvedValueOnce(turnResult);
        // The driver's limits travel in the options, so the wrapper must pass them on untouched.
        const options = { priority: 'normal' as const, signal: new AbortController().signal, canStart: () => true };
        await expect(driverArgs.conductor.submit(envelope, options)).resolves.toBe(turnResult);
        expect(conductor.submit.mock.calls as unknown[][]).toEqual([[envelope, options]]);
        expect(driverArgs.clock).toBe(clock);
        expect(driverArgs.config).toBe(PERCH_CONFIG);
        expect(driverArgs.isPerchPaused).toBeUndefined();

        expect(createPerchSchedulerSpy).toHaveBeenCalledTimes(1);
        expect(createPerchSchedulerSpy.mock.calls[0][0].config).toBe(PERCH_CONFIG);

        expect(result.driver).toBe(fakeDriver);
        expect(result.scheduler).toBe(fakeScheduler);
        expect(fakeScheduler.start).toHaveBeenCalledTimes(1);
        expect(mockLogger.info).toHaveBeenCalledWith({ msg: 'Perch driver and scheduler initialized and started (conductor mode)' });
    });

    it('forwards the ambient time-header provider to the driver by identity (session-peers block 4)', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };
        const timeHeader = (): string => 'AMBIENT-HEADER';

        setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, timeHeader, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].timeHeader).toBe(timeHeader);
    });

    it('forwards the perch slot hooks to the driver by identity, so the identity-driven reopen lands between slots', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };
        const slotHooks = { onSlotStart: mock(), onSlotEnd: mock() };

        setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, slotHooks, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].slotHooks).toBe(slotHooks);
    });

    it('leaves the driver\'s slot hooks undefined when none are wired', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };

        setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].slotHooks).toBeUndefined();
    });

    it('leaves the driver\'s time-header provider undefined when none is wired', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };

        setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].timeHeader).toBeUndefined();
    });

    it('gives the driver the hour in the perch timezone', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-01T17:30:00.000Z'));
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue({ runSlot: mock(), stop: mock() });
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue({ start: mock(), stop: mock() });

        setupPerchDriverAndScheduler({
            conductor:   { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) },
            perchConfig: PERCH_CONFIG,
            clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
            ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].getCurrentLocalHour()).toBe(9);
    });

    it('forwards isPerchPaused to the driver deps by identity (Q3 / B4)', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        const fakeScheduler = { start: mock(), stop: mock() };
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue(fakeScheduler);
        const conductor = { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) };
        const clock = { now: () => 0, setTimer: mock(), clearTimer: mock() };
        const isPerchPaused = (): boolean => true;

        setupPerchDriverAndScheduler({
            conductor, perchConfig: PERCH_CONFIG, clock, isPerchPaused, ...deliveryDeps(),
        });

        expect(createPerchDriverSpy.mock.calls[0][0].isPerchPaused).toBe(isPerchPaused);
    });

    it('wires the scheduler\'s onPerchTrigger to call driver.runSlot', () => {
        const fakeDriver = { runSlot: mock(), stop: mock() };
        jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue(fakeDriver);
        let capturedTrigger: ((slot: string) => void) | undefined;
        jest.spyOn(agentModule, 'createPerchScheduler').mockImplementation((deps) => {
            capturedTrigger = deps.onPerchTrigger as unknown as (slot: string) => void;
            return { start: mock(), stop: mock() };
        });

        setupPerchDriverAndScheduler({
            conductor:   { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) },
            perchConfig: PERCH_CONFIG,
            clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
            ...deliveryDeps(),
        });

        expect(capturedTrigger).toBeDefined();
        capturedTrigger?.('mid-morning');
        expect(fakeDriver.runSlot).toHaveBeenCalledWith('mid-morning');
    });

    it('threads contextBuilder and activityLogger through to the driver when provided', () => {
        const createPerchDriverSpy = jest.spyOn(agentModule, 'createPerchDriver').mockReturnValue({ runSlot: mock(), stop: mock() });
        jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue({ start: mock(), stop: mock() });
        const contextBuilder = { buildPerchContext: mock(async () => '') };
        const activityLogger = { log: mock(async () => undefined) };

        setupPerchDriverAndScheduler({
            conductor:   { submit: mock(async () => makeTurnResult()), deliver: mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const })) },
            perchConfig: PERCH_CONFIG,
            clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
            contextBuilder,
            activityLogger,
            ...deliveryDeps(),
        });

        const driverArgs = createPerchDriverSpy.mock.calls[0][0];
        expect(driverArgs.contextBuilder).toBe(contextBuilder);
        expect(driverArgs.activityLogger).toBe(activityLogger);
    });

    describe('perch-turn result delivery (P12 folded gap)', () => {
        function captureDriverConductor(): { getConductor: () => { submit: (envelope: unknown, options: unknown) => Promise<TurnResult> } | undefined } {
            let captured: { submit: (envelope: unknown, options: unknown) => Promise<TurnResult> } | undefined;
            jest.spyOn(agentModule, 'createPerchDriver').mockImplementation((deps) => {
                captured = deps.conductor as unknown as { submit: (envelope: unknown, options: unknown) => Promise<TurnResult> };
                return { runSlot: mock(), stop: mock() };
            });
            jest.spyOn(agentModule, 'createPerchScheduler').mockReturnValue({ start: mock(), stop: mock() });
            return { getConductor: () => captured };
        }

        it('delivers a settled \'perch\'-kind turn\'s response to the well-known perch-time channel via conductor.deliver', async () => {
            const { getConductor } = captureDriverConductor();
            const sendEnvelopeResponseSpy = jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'sent', channelId: 'channel-1' as never, messageIds: [] });
            const innerSubmit = mock(async () => makeTurnResult({ envelopeId: 'env-perch-1', response: 'Perch summary text' }));
            let deliveredTarget: SendOutcome | undefined;
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                deliveredTarget = await send();
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });
            const deps = deliveryDeps();
            setupPerchDriverAndScheduler({
                conductor:   { submit: innerSubmit, deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deps,
            });

            const wrapped = getConductor();
            await wrapped?.submit({ id: 'env-perch-1', kind: 'perch' }, { priority: 'normal' });

            expect(innerDeliver).toHaveBeenCalledTimes(1);
            expect(deliveredTarget).toEqual({ kind: 'committed', disposition: 'sent', channelId: createChannelId('channel-1'), messageIds: [] });
            expect(sendEnvelopeResponseSpy).toHaveBeenCalledWith(expect.objectContaining({
                envelopeId: 'env-perch-1', kind: 'perch', text: 'Perch summary text',
            }));
            expect(sendEnvelopeResponseSpy.mock.calls[0][0].responseRouter).toBe(deps.responseRouter);
            expect(sendEnvelopeResponseSpy.mock.calls[0][0].discordCapability).toBe(deps.discordCapability);
        });

        it('forces a perch reply to perch-time even if its envelope carries an origin channel', async () => {
            const { getConductor } = captureDriverConductor();
            const sendEnvelopeResponseSpy = jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'sent', channelId: createChannelId('perch-time'), messageIds: ['msg-1'] });
            let deliveredTarget: SendOutcome | undefined;
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                deliveredTarget = await send();
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });
            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeTurnResult({ envelopeId: 'env-perch-origin', response: 'Perch reply' })), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            await getConductor()?.submit({ id: 'env-perch-origin', kind: 'perch', channelId: createChannelId('launch-channel') }, { priority: 'normal' });

            expect(innerDeliver).toHaveBeenCalledTimes(1);
            expect(deliveredTarget).toEqual({ kind: 'committed', disposition: 'sent', channelId: createChannelId('perch-time'), messageIds: ['msg-1'] });
            expect(sendEnvelopeResponseSpy).toHaveBeenCalledTimes(1);
            expect(sendEnvelopeResponseSpy).toHaveBeenCalledWith(expect.objectContaining({ envelopeId: 'env-perch-origin', kind: 'perch', channelId: undefined, text: 'Perch reply' }));
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        it('an unavailable send fails the conductor delivery with a ResponseUnavailableError, which is logged and not rethrown', async () => {
            const { getConductor } = captureDriverConductor();
            jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockRejectedValue(new ResponseUnavailableError());
            // Like the real conductor.deliver, let a failure of the send callback propagate to the caller.
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                await send();
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });
            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeTurnResult({ envelopeId: 'env-perch-unavailable', response: 'Perch reply' })), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            await expect(getConductor()?.submit({ id: 'env-perch-unavailable', kind: 'perch' }, { priority: 'normal' })).resolves.toMatchObject({ envelopeId: 'env-perch-unavailable', response: 'Perch reply' });

            expect(mockLogger.error).toHaveBeenCalledWith({
                err:        expect.any(ResponseUnavailableError),
                envelopeId: 'env-perch-unavailable',
                kind:       'perch',
                msg:        'Perch turn response delivery failed',
            });
        });

        it('does not deliver when the turn produced no response (null)', async () => {
            const { getConductor } = captureDriverConductor();
            const innerDeliver = mock(async () => ({ outcome: 'committed' as const, disposition: 'sent' as const }));

            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeInterruptedTurnResult('env-perch-2')), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            const wrapped = getConductor();
            await wrapped?.submit({ id: 'env-perch-2', kind: 'perch' }, { priority: 'normal' });

            expect(innerDeliver).not.toHaveBeenCalled();
        });

        it('a delivery failure is logged but does not reject the wrapped submit() call', async () => {
            const { getConductor } = captureDriverConductor();
            const error = new Error('Discord API down');
            jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockRejectedValue(error);
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                await send();
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });

            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeTurnResult({ envelopeId: 'env-perch-3', response: 'text' })), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            const wrapped = getConductor();
            await expect(wrapped?.submit({ id: 'env-perch-3', kind: 'perch' }, { priority: 'normal' })).resolves.toEqual(expect.objectContaining({ envelopeId: 'env-perch-3' }));
            expect(mockLogger.error).toHaveBeenCalledWith({
                err: error, envelopeId: 'env-perch-3', kind: 'perch', msg: 'Perch turn response delivery failed',
            });
        });

        it('the not-sent sentinel (sent:false, queued:false) is suppressed — no error log, no rejection of the wrapped submit() call', async () => {
            const { getConductor } = captureDriverConductor();
            jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'skipped', reason: 'no-response' });
            let sendCompleted = false;
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                await send();
                sendCompleted = true;
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });

            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeTurnResult({ envelopeId: 'env-perch-4', response: 'text' })), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            const wrapped = getConductor();
            await expect(wrapped?.submit({ id: 'env-perch-4', kind: 'perch' }, { priority: 'normal' })).resolves.toEqual(expect.objectContaining({ envelopeId: 'env-perch-4' }));
            expect(sendCompleted).toBe(true);
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        it('a queued perch response completes delivery and returns the empty-channel receipt', async () => {
            const { getConductor } = captureDriverConductor();
            jest.spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ kind: 'committed', disposition: 'queued', channelId: 'channel-1' as never, outboxIds: ['outbox-1'] });
            let deliveredTarget: SendOutcome | undefined;
            const innerDeliver = mock(async (_id: string, send: () => Promise<SendOutcome>) => {
                deliveredTarget = await send();
                return { outcome: 'committed' as const, disposition: 'sent' as const };
            });
            setupPerchDriverAndScheduler({
                conductor:   { submit: mock(async () => makeTurnResult({ response: 'queued' })), deliver: innerDeliver },
                perchConfig: PERCH_CONFIG,
                clock:       { now: () => 0, setTimer: mock(), clearTimer: mock() },
                ...deliveryDeps(),
            });

            await getConductor()?.submit({ id: 'env-1', kind: 'perch' }, { priority: 'normal' });

            expect(deliveredTarget).toEqual({ kind: 'committed', disposition: 'queued', channelId: createChannelId('channel-1'), outboxIds: ['outbox-1'] });
            expect(mockLogger.error).not.toHaveBeenCalled();
        });
    });
});

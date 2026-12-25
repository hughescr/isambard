/**
 * When a perch slot may start and when it must stop (#318), exercised with a REAL
 * {@link createPerchDriver} on a REAL {@link createConductor}: whether a slot is waiting in the
 * conductor's queue or running is the conductor's own state, so a fake conductor cannot show it.
 */
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import { FakeJournal } from '../../../helpers/fake-journal';
import { fakeQueryFn, type FakeQuery } from '../../../helpers/fake-query';
import { FakeResumeStore } from '../../../helpers/fake-resume-store';
import * as frames from '../../../helpers/sdk-frames';
import { createPerchDriver, type PerchDriver } from '@/agent/perch/perch-driver';
import { createConductor, type Conductor, type TurnResult } from '@/agent/session/conductor';
import { buildContinuationEnvelope } from '@/agent/session/envelope';
import { createLedgerStore } from '@/agent/session/ledger';
import { retryConfigSchema } from '@/config/retry-config';
import { sessionConfigSchema } from '@/config/schemas';

const MINUTE_MS = 60_000;
/** The production defaults: a slot ends after 45 minutes, and is stopped 2 minutes later. */
const SLOT_MINUTES = 45;
const LIMIT_MINUTES = 47;

/** Flushes enough microtask ticks for the conductor's promise chains to settle. */
async function flush(): Promise<void> {
    for(let i = 0; i < 20; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

describe('perch slot limits on a real conductor', () => {
    let clock: FakeClock;
    let conductor: Conductor;
    let driver: PerchDriver;
    let session: FakeQuery;
    let paused: boolean;
    let slotEnds: number;

    /** Submits a turn that is not a perch slot, like a message in the perch channel. */
    function submitOther(text: string): Promise<TurnResult> {
        return conductor.submit(buildContinuationEnvelope(text, new Date(clock.now())), { priority: 'normal' });
    }

    /** The perch slot prompts that reached the SDK. */
    function slotPrompts(): number {
        return session.consumedPrompts.filter(prompt => JSON.stringify(prompt).includes('[PERCH')).length;
    }

    /** Ends the running turn. */
    async function endTurn(frame: Parameters<FakeQuery['emit']>[0] = frames.resultSuccess()): Promise<void> {
        session.emit(frame);
        await flush();
    }

    /** Lets `ms` pass while the running turn keeps working: a turn that is silent for 30 minutes is ended. */
    async function work(ms: number): Promise<void> {
        clock.advance(ms / 2);
        session.emit(frames.assistantText('still working'));
        await flush();
        clock.advance(ms / 2);
        await flush();
    }

    beforeEach(async () => {
        const { queryFn, instances } = fakeQueryFn();
        const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
        clock = new FakeClock(Date.parse('2026-12-01T18:00:00.000Z'));
        paused = false;
        slotEnds = 0;
        conductor = createConductor({
            role:         'perch',
            queryFn,
            buildOptions: () => ({}),
            clock,
            ledgerStore:  createLedgerStore('perch', { logger: { error: jest.fn() } }),
            config:       sessionConfigSchema.parse({}),
            retryPolicy:  retryConfigSchema.parse({}).claude,
            journal:      new FakeJournal(),
            resumeStore:  new FakeResumeStore(),
            logger,
        });
        driver = createPerchDriver({
            conductor,
            clock,
            config:              { enabled: true, timezone: 'America/Los_Angeles',  slotWindowMinutes: SLOT_MINUTES, interruptGraceMinutes: LIMIT_MINUTES - SLOT_MINUTES },
            getCurrentLocalHour: () => 10,
            isPerchPaused:       () => paused,
            timeHeader:          () => 'TIME-HEADER',
            slotHooks:           { onSlotStart: () => undefined, onSlotEnd: () => { slotEnds += 1; } },
            logger,
        });
        const opening = conductor.open();
        await flush();
        session = instances[0];
        session.emit(frames.init('perch-sess-1'));
        await opening;
        await flush();
    });

    afterEach(() => {
        void driver.stop();
        jest.restoreAllMocks();
    });

    test('a slot still waiting at its limit is withdrawn, and the turn in front of it is left alone', async () => {
        void submitOther('a long turn');
        await flush();
        driver.runSlot('mid-morning');
        await flush();
        expect(conductor.status().queueLength).toBe(1);

        await work(LIMIT_MINUTES * MINUTE_MS);

        expect(conductor.status().queueLength).toBe(0);
        expect(slotEnds).toBe(1);
        expect(session.interruptCalls).toBe(0);

        clock.advance(MINUTE_MS);
        await endTurn();
        clock.advance(120 * MINUTE_MS);
        await flush();
        expect(slotPrompts()).toBe(0);
        expect(conductor.status().turn).toBeNull();
    });

    test('a slot that had to wait is still stopped at its limit, and gets no extra turn before that', async () => {
        void submitOther('a turn of ten minutes');
        await flush();
        driver.runSlot('mid-morning');
        clock.advance(10 * MINUTE_MS);
        await endTurn();
        expect(slotPrompts()).toBe(1);

        await work((LIMIT_MINUTES - 10) * MINUTE_MS - 2);
        clock.advance(1);
        await flush();
        expect(session.interruptCalls).toBe(0);
        expect(conductor.status().queueLength).toBe(0);

        clock.advance(1);
        await flush();
        expect(session.interruptCalls).toBe(1);

        session.resolveInterrupt();
        await endTurn(frames.resultInterrupted());
        expect(slotEnds).toBe(1);
    });

    test('a slot whose window has closed does not start in the grace period', async () => {
        void submitOther('a turn of 45 minutes');
        await flush();
        driver.runSlot('mid-morning');
        await work(SLOT_MINUTES * MINUTE_MS);
        await endTurn();

        expect(slotPrompts()).toBe(0);
        expect(slotEnds).toBe(1);
    });

    test('a slot still starts in the last instant of its window', async () => {
        void submitOther('a turn just short of 45 minutes');
        await flush();
        driver.runSlot('mid-morning');
        await work(SLOT_MINUTES * MINUTE_MS - 2);
        clock.advance(1);
        await endTurn();

        expect(slotPrompts()).toBe(1);
        expect(slotEnds).toBe(0);
    });

    test('a waiting slot does not start when perch was paused in the meantime, and the turn behind it still runs', async () => {
        void submitOther('the turn that reaches the ceiling');
        await flush();
        driver.runSlot('mid-morning');
        void submitOther('a message behind the slot');
        await flush();
        paused = true;
        await endTurn();

        expect(slotPrompts()).toBe(0);
        expect(slotEnds).toBe(1);
        expect(conductor.status().turn?.kind).toBe('continuation');
        expect(JSON.stringify(session.consumedPrompts.at(-1))).toContain('a message behind the slot');
    });

    test('a waiting slot does not start after stop(), the turn behind it still runs, and stop() resolves', async () => {
        void submitOther('the turn in front of the slot');
        await flush();
        driver.runSlot('mid-morning');
        void submitOther('a message behind the slot');
        await flush();
        const onStopped = jest.fn();
        void driver.stop().then(onStopped);
        await flush();
        expect(onStopped).not.toHaveBeenCalled();
        await endTurn();

        expect(slotPrompts()).toBe(0);
        expect(slotEnds).toBe(1);
        expect(onStopped).toHaveBeenCalledTimes(1);
        expect(conductor.status().turn?.kind).toBe('continuation');
        expect(JSON.stringify(session.consumedPrompts.at(-1))).toContain('a message behind the slot');
    });

    test('a postponed slot does not start when perch was paused in the meantime', async () => {
        driver.runSlot('mid-morning');
        await flush();
        expect(driver.runSlot('mid-morning')).toBe('deferred');
        paused = true;
        await endTurn();

        expect(slotPrompts()).toBe(1);
        expect(slotEnds).toBe(1);
    });

    test('a pause does not stop a slot that is already running', async () => {
        driver.runSlot('mid-morning');
        await flush();
        paused = true;
        await work(SLOT_MINUTES * MINUTE_MS);

        expect(session.interruptCalls).toBe(0);
        expect(slotEnds).toBe(0);
    });
});

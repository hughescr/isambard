/**
 * Integration tests for Discord presence flow.
 *
 * Drives `PresenceManager.applyView` with composed `PresenceView`s through the real active and
 * idle status generators and the real `renderPresenceText`, and whole turns through
 * `setupConductorPresence` with a real ledger and throttle; only the Discord client and the
 * Anthropic text generation are mocked.
 */

import { describe, it, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { ActivityType, type Client  } from 'discord.js';
import * as frames from '../../helpers/sdk-frames';
import { mockGenerateText, mockGenerateTextWithSystemPrompt, originalGenerateText, originalGenerateTextWithSystemPrompt } from '../../setup';
import { createLedgerStore, initialLedger, reduceLedger, type LedgerStore } from '@/agent';
import { PresenceManager } from '@/integrations/discord/presence/manager';
import { composePresence, createPresenceThrottle, type PresenceView } from '@/integrations/discord/presence/presence-view';
import { createActiveStatusGenerator } from '@/integrations/discord/presence/status-generator-active';
import { createIdleStatusGenerator } from '@/integrations/discord/presence/status-generator-idle';
import { IDLE_SETTLE_MS, setupConductorPresence, type ConductorPresenceSetupResult } from '@/integrations/discord/setup/presence-setup';

describe('Discord Presence Flow (Integration)', () => {
    let setActivity: ReturnType<typeof mock>;
    let mockDiscordClient: Client;

    beforeEach(() => {
        jest.useFakeTimers();
        mockGenerateText.mockReset();
        mockGenerateText.mockImplementation(() => Promise.resolve('Contemplating digital dreams'));
        mockGenerateTextWithSystemPrompt.mockReset();
        mockGenerateTextWithSystemPrompt.mockImplementation(() => Promise.resolve('Contemplating digital dreams'));

        setActivity = mock(() => undefined);
        mockDiscordClient = { user: { setActivity }, isReady: () => true } as unknown as Client;
    });

    afterEach(() => {
        jest.clearAllTimers();     // Clear while still in fake mode
        jest.useRealTimers();      // Then restore real timers
        mockGenerateText.mockReset();
        mockGenerateText.mockImplementation(originalGenerateText);
        mockGenerateTextWithSystemPrompt.mockReset();
        mockGenerateTextWithSystemPrompt.mockImplementation(originalGenerateTextWithSystemPrompt);
    });

    it('renders an active view through the real active generator, then an idle view through the real idle generator', async () => {
        const logger = {
            debug: mock(() => undefined),
            info:  mock(() => undefined),
            warn:  mock(() => undefined),
            error: mock(() => undefined),
        };

        const activeStatusGenerator = createActiveStatusGenerator({
            activityType: ActivityType.Custom,
            logger,
        });

        const idleStatusGenerator = createIdleStatusGenerator({
            logger,
            activityType:    ActivityType.Custom,
            identityContext: () => Promise.resolve('Test Bot'),
        });

        const presenceManager = new PresenceManager({
            discordClient: mockDiscordClient,
            config:        {
                updateThrottleMs:      50,
                idleTimeoutMs:         200,
                idleRefreshIntervalMs: 5000,
            },
            activeStatusGenerator,
            idleStatusGenerator,
            logger,
        });

        presenceManager.start();

        const thinkingView: PresenceView = {
            live:       ['conversation'],
            prefix:     '💬',
            compacting: false,
            phase:      { type: 'thinking', startedAt: new Date() },
            activeRole: 'conversation',
        };
        await presenceManager.applyView(thinkingView);

        expect(setActivity).toHaveBeenCalledTimes(1);
        expect(setActivity).toHaveBeenCalledWith({ name: '💬 • Thinking...', type: ActivityType.Custom });
        expect(mockGenerateTextWithSystemPrompt).not.toHaveBeenCalled();

        // Going idle starts the idle refresh loop, which drives the real idle status generator and
        // so invokes the (mocked) Haiku text generator that writes the idle line.
        const idleView: PresenceView = {
            live:       [],
            prefix:     '💤',
            compacting: false,
            phase:      { type: 'idle', since: new Date() },
            activeRole: null,
        };
        await presenceManager.applyView(idleView);

        expect(setActivity).toHaveBeenCalledTimes(2);
        expect(setActivity).toHaveBeenLastCalledWith({ name: '💤 • Contemplating digital dreams', type: ActivityType.Custom });

        // A background task starting while idle changes the prefix only: no second model call.
        await presenceManager.applyView({ ...idleView, prefix: '💤 • 1 🔬' });

        expect(setActivity).toHaveBeenLastCalledWith({ name: '💤 • 1 🔬 • Contemplating digital dreams', type: ActivityType.Custom });
        expect(mockGenerateTextWithSystemPrompt).toHaveBeenCalledTimes(1);

        presenceManager.stop();
    });

    it('says "compacting" exactly once while a turn is open during a compaction', async () => {
        const logger = {
            debug: mock(() => undefined),
            info:  mock(() => undefined),
            warn:  mock(() => undefined),
            error: mock(() => undefined),
        };
        const presenceManager = new PresenceManager({
            discordClient:         mockDiscordClient,
            config:                { updateThrottleMs: 50, idleTimeoutMs: 200, idleRefreshIntervalMs: 5000 },
            activeStatusGenerator: createActiveStatusGenerator({ activityType: ActivityType.Custom, logger }),
            idleStatusGenerator:   createIdleStatusGenerator({ logger, activityType: ActivityType.Custom, identityContext: () => Promise.resolve('Test Bot') }),
            logger,
        });
        presenceManager.start();
        const at = new Date(0);
        const opened = reduceLedger(initialLedger('conversation'), { type: 'turn_submitted', envelope: { id: 'env-1', kind: 'compact', queuedAt: at }, at });
        const compacting = reduceLedger(opened, { type: 'compaction_started', trigger: 'auto', at });

        await presenceManager.applyView(composePresence([compacting, initialLedger('perch')]));

        const [[{ name }]] = setActivity.mock.calls as unknown as [[{ name: string }]];
        expect(name).toBe('💬 • compacting • Thinking...');
        expect(name.match(/compacting/gi) ?? []).toHaveLength(1);

        presenceManager.stop();
    });

    describe('a short turn that the display throttle hides completely', () => {
        let ledger: LedgerStore;
        let presence: ConductorPresenceSetupResult;
        let previousStatus: string | undefined;
        /** One entry per model call, in call order: writes that call's answer. */
        let answers: ((text: string) => void)[];

        /** Lets a model answer travel through the generator and the manager to Discord. */
        async function settle(): Promise<void> {
            for(let i = 0; i < 30; i++) {
                // eslint-disable-next-line no-await-in-loop -- each turn must land one microtask tick later than the last (a chain, not a parallel batch)
                await Promise.resolve();
            }
        }

        function openTurn(): void {
            ledger.dispatch({ type: 'turn_submitted', envelope: { id: 'env-1', kind: 'discord', queuedAt: new Date() }, at: new Date() });
        }

        function closeTurn(): void {
            ledger.dispatch({ type: 'sdk_frame', frame: frames.resultSuccess(), at: new Date() });
        }

        beforeEach(async () => {
            answers = [];
            mockGenerateTextWithSystemPrompt.mockImplementation(() => new Promise<string>((resolve) => {
                answers.push(resolve);
            }));
            previousStatus = undefined;
            ledger = createLedgerStore('conversation', { logger: { error: mock() } });
            presence = setupConductorPresence({
                identityContext:   'Test Bot',
                presenceConfig:    { updateThrottleMs: 12_000, idleTimeoutMs: 60_000, idleRefreshIntervalMs: 300_000 },
                readyClient:       mockDiscordClient,
                ledgers:           [ledger],
                throttle:          createPresenceThrottle(12_000, () => Date.now()),
                getRecentContext:  () => Promise.resolve(undefined),
                getPreviousStatus: () => previousStatus,
                setPreviousStatus: (text) => {
                    previousStatus = text;
                },
            });
            await settle();
        });

        afterEach(() => {
            presence.unsubscribeLedgers();
            presence.presenceManager.stop();
        });

        it.each([
            { desc: 'while the turn is open', closeFirst: false },
            { desc: 'just after the turn closed', closeFirst: true },
        ])('ends the idle period: an answer arriving $desc is dropped, and one new line is written after the settle delay', async ({ closeFirst }) => {
            openTurn();
            if(closeFirst) {
                closeTurn();
            }
            answers[0]('Written before the turn');
            await settle();
            if(!closeFirst) {
                closeTurn();
            }

            jest.advanceTimersByTime(IDLE_SETTLE_MS - 1);
            await settle();
            expect(setActivity).not.toHaveBeenCalled();
            expect(previousStatus).toBeUndefined();
            expect(answers).toHaveLength(1);

            jest.advanceTimersByTime(1);
            await settle();
            expect(answers).toHaveLength(2);
            answers[1]('Written after the turn');
            await settle();

            expect(setActivity.mock.calls).toEqual([[{ name: '💤 • Written after the turn', type: ActivityType.Custom }]]);
            expect(previousStatus).toBe('Written after the turn');
        });

        it('a late answer from before the turn never becomes the line that an empty generation falls back to', async () => {
            openTurn();
            closeTurn();
            jest.advanceTimersByTime(IDLE_SETTLE_MS);
            await settle();
            answers[1]('Current line');
            await settle();
            answers[0]('Late line');
            await settle();

            jest.advanceTimersByTime(300_000);
            await settle();
            answers[2]('');
            await settle();

            const current = [{ name: '💤 • Current line', type: ActivityType.Custom }];
            expect(setActivity.mock.calls).toEqual([current, current]);
        });
    });
});

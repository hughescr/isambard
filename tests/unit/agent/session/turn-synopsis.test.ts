/**
 * The session core's turn synopsis producer: the one attachment point that gives EVERY conductor
 * turn — human, notification, wake, peer, catch-up, perch, wrapup, resume — a Haiku synopsis on
 * `LedgerTurn.synopsis`, where Discord presence renders it and the other session's ambient line
 * reads it. This file imports nothing from Discord.
 *
 * Driven against a REAL `createLedgerStore` and the real per-turn handler, so the id proof is
 * end-to-end: a synopsis only LANDS on `ledger.turn.synopsis` when the handler's `turnId` is the
 * ledger's own turn id.
 */
import { afterEach, describe, expect, it, jest, mock } from 'bun:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { FakeClock } from '../../../helpers/fake-clock';
import * as frames from '../../../helpers/sdk-frames';
import { createLedgerStore, type LedgerStore } from '@/agent/session/ledger';
import type { SynopsisContext, SynopsisGenerator } from '@/agent/session/synopsis-generator';
import { attachTurnSynopsis } from '@/agent/session/turn-synopsis';
import type { EnvelopeMeta } from '@/agent/session/types';

/** Drains the `await`-chain of a synopsis: the generator's answer, and the dispatch. */
const flushPromises = async (): Promise<void> => {
    for(let i = 0; i < 6; i++) {
        // eslint-disable-next-line no-await-in-loop -- each turn must land one microtask tick later than the last (a chain, not a parallel batch)
        await Promise.resolve();
    }
};

const T1 = new Date('2026-09-09T12:00:00Z');
const T2 = new Date('2026-09-09T12:00:01Z');
/** Long enough after a call for the next one to be allowed. */
const INTERVAL_MS = 12_000;

afterEach(() => {
    jest.restoreAllMocks();
});

interface ModelCall {
    context: SynopsisContext
    signal:  AbortSignal
    answer:  (text: string | null) => void
}

/** A real ledger and handler, a fake `subscribeTurn`, and a generator that answers `text` at once, or when the test does if `text` is undefined. */
function harness({ text, beforeAttach }: { text?: string, beforeAttach?: (store: LedgerStore) => void } = {}) {
    const ledgerStore = createLedgerStore('conversation', { logger: { error: jest.fn() } });
    beforeAttach?.(ledgerStore);
    const clock = new FakeClock(T1.getTime());
    const calls: ModelCall[] = [];
    const generator: SynopsisGenerator = {
        generateSynopsis: (context, { signal }) => new Promise((resolve) => {
            calls.push({ context, signal, answer: resolve });
            if(text !== undefined) {
                resolve(text);
            }
        }),
    };
    let frameHandler: ((turnId: string, frame: SDKMessage) => void) | undefined;
    const unsubscribeFrames = mock(() => undefined);
    const onThinkingContentUpdate = mock((_content: string) => undefined);
    const detach = attachTurnSynopsis({
        conductor: {
            subscribeTurn: (handler: (turnId: string, frame: SDKMessage) => void) => {
                frameHandler = handler;
                return unsubscribeFrames;
            },
        },
        ledgerStore, generator, clock, onThinkingContentUpdate,
    });
    return {
        ledgerStore, clock, calls, detach, unsubscribeFrames, onThinkingContentUpdate,
        submit: (envelope: Partial<EnvelopeMeta> = {}): void => {
            ledgerStore.dispatch({ type: 'turn_submitted', envelope: { id: 'env-1', kind: 'discord', ...envelope }, at: T1 });
        },
        /** Mirrors the conductor: notify turn subscribers, THEN fold the frame into the ledger. */
        frame: (frame: SDKMessage, turnId = ledgerStore.get().turn?.id ?? 'none'): void => {
            frameHandler?.(turnId, frame);
            ledgerStore.dispatch({ type: 'sdk_frame', frame, at: new Date(clock.now()) });
        },
    };
}

describe('attachTurnSynopsis', () => {
    it('gives a turn with a message its synopsis as soon as the model answers, with no frames at all', async () => {
        const h = harness({ text: 'Pondering' });

        h.submit({ seed: 'what should I cook' });
        await flushPromises();

        expect(h.ledgerStore.get().turn?.synopsis).toBe('Pondering');
        expect(h.calls.map(call => call.context)).toEqual([{ phase: 'thinking', userMessage: 'what should I cook' }]);
    });

    it('a turn without a message starts no call until a frame gives it something to say', async () => {
        const h = harness({ text: 'Searching' });

        h.submit();
        expect(h.calls).toHaveLength(0);

        h.frame(frames.assistantToolUse('Bash', { command: 'ls' }, 'toolu_1'));
        await flushPromises();
        expect(h.calls.map(call => call.context)).toEqual([expect.objectContaining({ phase: 'using_tool', toolName: 'Bash', userMessage: '' })]);
        expect(h.ledgerStore.get().turn?.synopsis).toBe('Searching');
    });

    it.each([
        ['a tool', frames.assistantToolUse('Bash', { command: 'ls' }, 'toolu_1'), 'using_tool'],
        ['reply text', frames.assistantText('Hello!'), 'responding'],
    ] as const)('a turn that begins with %s keeps the call for its message: the frame starts no second one', async (_name, frame, phase) => {
        const h = harness({ text: 'Chasing the bug' });

        h.submit({ seed: 'fix the bug' });
        h.frame(frame);
        await flushPromises();

        expect(h.calls).toHaveLength(1);
        expect(h.ledgerStore.get().turn?.synopsis).toBe('Chasing the bug');
        expect(h.ledgerStore.get().turn?.phase?.type).toBe(phase);
    });

    it('the synopsis of a spontaneous notification turn LANDS on the ledger, although the frame callback names another turn id', async () => {
        // The regression test for the dropped synopsis: `turnIdFor` reports the `'none'` sentinel for
        // a frame that belongs to no current turn, and only the ledger's own id survives the reducer.
        const h = harness({ text: 'catching up on mail' });

        h.ledgerStore.dispatch({ type: 'spontaneous_turn_opened', turnId: 'notification-1000', at: T1 });
        h.frame(frames.assistantText('unbidden'), 'none');
        await flushPromises();

        expect(h.ledgerStore.get().turn).toMatchObject({ id: 'notification-1000', synopsis: 'catching up on mail' });
    });

    it('stops the call under way when its turn ends, and drops the late answer although the next turn is open', async () => {
        const h = harness();
        h.submit({ id: 'env-a', seed: 'first' });
        expect(h.calls[0].signal.aborted).toBe(false);

        h.frame(frames.resultSuccess());
        expect(h.ledgerStore.get().turn).toBeNull();
        expect(h.calls[0].signal.aborted).toBe(true);

        h.submit({ id: 'env-b' });
        h.calls[0].answer('stale synopsis');
        await flushPromises();
        expect(h.ledgerStore.get().turn?.id).toBe('env-b');
        expect(h.ledgerStore.get().turn?.synopsis).toBeUndefined();
    });

    it('a frame after the end of the turn starts no call', () => {
        const h = harness();
        h.submit();
        h.frame(frames.resultSuccess());

        h.frame(frames.assistantText('after the turn'));

        expect(h.calls).toHaveLength(0);
    });

    it('starts at most one call in 12 s across the turns of a session, and shows the next one the last synopsis', async () => {
        const h = harness({ text: 'Sorting apples' });
        h.submit({ id: 'env-a', seed: 'sort the apples' });
        await flushPromises();
        h.frame(frames.resultSuccess());

        h.clock.advance(INTERVAL_MS - 1);
        h.submit({ id: 'env-b', seed: 'mend the lawnmower' });
        await flushPromises();
        expect(h.calls).toHaveLength(1);
        expect(h.ledgerStore.get().turn?.synopsis).toBeUndefined();

        h.clock.advance(1);
        h.frame(frames.assistantText('Done'));
        expect(h.calls).toHaveLength(2);
        expect(h.calls[1].context).toMatchObject({ userMessage: 'mend the lawnmower', previousStatus: 'Sorting apples' });
    });

    it('a ledger event that leaves the turn open starts nothing and stops nothing', () => {
        const h = harness();
        h.submit({ seed: 'long job' });
        h.clock.advance(INTERVAL_MS);

        h.ledgerStore.dispatch({ type: 'cost_update', cumulativeUsd: 1, at: T2 });

        expect(h.calls).toHaveLength(1);
        expect(h.calls[0].signal.aborted).toBe(false);
    });

    it('a compact turn gets no call, neither for its text nor for its frames', () => {
        const h = harness();

        h.submit({ kind: 'compact', seed: '/compact' });
        h.frame(frames.assistantText('compacting'));

        expect(h.calls).toHaveLength(0);
    });

    it('adopts a turn that is ALREADY open when it attaches, rather than waiting for the next ledger event', async () => {
        // `LedgerStore.subscribe` does not replay the current value, and the only frame left may be
        // the `result` that closes the turn.
        const h = harness({ text:         'adopted synopsis', beforeAttach: (store) => {
            store.dispatch({ type: 'turn_submitted', envelope: { id: 'env-inflight', kind: 'discord', seed: 'already running' }, at: T1 });
        } });
        await flushPromises();
        expect(h.ledgerStore.get().turn?.synopsis).toBe('adopted synopsis');

        h.clock.advance(INTERVAL_MS);
        h.ledgerStore.dispatch({ type: 'cost_update', cumulativeUsd: 1, at: T2 });
        expect(h.calls).toHaveLength(1);
        h.frame(frames.assistantText('mid-turn'));
        expect(h.calls).toHaveLength(2);
    });

    it('a retry with the same envelope id counts as a new turn', () => {
        const h = harness();
        h.submit({ id: 'env-retry', seed: 'try' });
        h.frame(frames.resultSuccess({ is_error: true }));
        h.clock.advance(INTERVAL_MS);

        h.submit({ id: 'env-retry', seed: 'try' });

        expect(h.calls.map(call => call.signal.aborted)).toEqual([true, false]);
    });

    it('passes the thinking content on', () => {
        const h = harness();
        h.submit();

        const { message } = frames.assistantText('');
        h.frame(frames.assistantText('', { message: { ...message, content: [{ type: 'thinking', thinking: 'weighing options', signature: '' }] } }));

        expect(h.onThinkingContentUpdate.mock.calls).toEqual([['weighing options']]);
    });

    it('detach() stops the call under way, unsubscribes from both sources, and goes inert', () => {
        const h = harness();
        h.submit({ seed: 'first' });

        h.detach();
        expect(h.calls[0].signal.aborted).toBe(true);
        expect(h.unsubscribeFrames).toHaveBeenCalledTimes(1);

        h.clock.advance(INTERVAL_MS);
        h.frame(frames.assistantText('later'));
        h.submit({ id: 'env-later', seed: 'later' });
        expect(h.calls).toHaveLength(1);
    });
});

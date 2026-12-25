/**
 * Tests for the P10 boot sequence: everything the conductor's own `open()` (recovery, task_lost,
 * boot-envelope injection via the SessionStart hook) does NOT already cover — delivering
 * undelivered responses once, replaying received-but-unhandled messages, opening the ingress
 * gate, and submitting the catch-up envelope.
 *
 * @module tests/unit/agent/session/boot-sequence
 */
import { describe, it, expect, mock } from 'bun:test';
import type { Logger } from '@hughescr/logger';
import { runBootSequence } from '@/agent/session/boot-sequence';
import type { UndeliveredEnvelope } from '@/agent/session/recovery';

function undeliveredEnvelope(overrides: Partial<UndeliveredEnvelope> = {}): UndeliveredEnvelope {
    return { envelopeId: 'env-1', envelopeKind: 'discord', responseText: 'a reply', ...overrides };
}

interface ReplayedItem {
    id: string
}

/** A replay in which every message's turn completes. */
async function completeEvery(messages: readonly ReplayedItem[]): Promise<ReadonlySet<string>> {
    return new Set(messages.map(message => message.id));
}

function makeLogger(): Pick<Logger, 'info'> {
    return { info: mock() };
}

describe('runBootSequence', () => {
    it('delivers every undelivered envelope exactly once', async () => {
        const delivered: string[] = [];
        const deliver = mock(async (item: UndeliveredEnvelope) => {
            delivered.push(item.envelopeId);
        });

        await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [undeliveredEnvelope({ envelopeId: 'env-1' }), undeliveredEnvelope({ envelopeId: 'env-2' })] },
            deliver,
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        });

        expect(deliver).toHaveBeenCalledTimes(2);
        expect(delivered).toEqual(['env-1', 'env-2']);
    });

    it('calling deliver a second time for an id the caller\'s guard already delivered does not send again (guard is the caller\'s responsibility)', async () => {
        const sent = new Set<string>();
        const deliver = mock(async (item: UndeliveredEnvelope) => {
            if(sent.has(item.envelopeId)) {
                return;
            }
            sent.add(item.envelopeId);
        });

        // Deliberately duplicated envelopeId, as if two crash-recovery windows both saw it —
        // the exactly-once guarantee is the injected `deliver`'s guard (Conductor.deliver), not
        // this module's own dedupe; this test proves runBootSequence calls it once per list entry
        // and trusts the guard rather than re-implementing dedupe here.
        await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [undeliveredEnvelope({ envelopeId: 'env-1' }), undeliveredEnvelope({ envelopeId: 'env-1' })] },
            deliver,
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        });

        expect(deliver).toHaveBeenCalledTimes(2);
        expect(sent.size).toBe(1);
    });

    it('orders deliver -> replay submit -> gate open -> catch-up submit', async () => {
        const callLog: string[] = [];
        const replayed: ReplayedItem[] = [{ id: 'msg-1' }, { id: 'msg-2' }];

        await runBootSequence<ReplayedItem>({
            recovery: { undelivered: [undeliveredEnvelope()] },
            deliver:  async () => {
                callLog.push('deliver');
            },
            replayUnhandled: async () => replayed,
            submitReplay:    async (messages) => {
                callLog.push('replay:submit');
                return completeEvery(messages);
            },
            submitCatchUp: async () => {
                callLog.push('catchup:submit');
            },
            unreadCount: () => 1,
            ingressGate: {
                open: () => {
                    callLog.push('gate:open');
                },
            },
            logger: makeLogger(),
        });

        expect(callLog).toEqual(['deliver', 'replay:submit', 'gate:open', 'catchup:submit']);
    });

    it('submits one replay envelope carrying every replayed message when non-empty', async () => {
        const replayed: ReplayedItem[] = [{ id: 'msg-1' }, { id: 'msg-2' }];
        const submitReplay = mock(completeEvery);

        const result = await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => replayed,
            submitReplay,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        });

        expect(submitReplay).toHaveBeenCalledTimes(1);
        expect(submitReplay).toHaveBeenCalledWith(replayed);
        expect(result.replayedCount).toBe(2);
    });

    it('opens the ingress gate with the replayed ids even when nothing was replayed', async () => {
        const submitReplay = mock(completeEvery);
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);

        const result = await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [],
            submitReplay,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          makeLogger(),
        });

        expect(submitReplay).not.toHaveBeenCalled();
        expect(openSpy).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenCalledWith(new Set());
        expect(result.replayedCount).toBe(0);
    });

    it('opens the gate with exactly the replayed message ids', async () => {
        const replayed: ReplayedItem[] = [{ id: 'msg-1' }, { id: 'msg-2' }];
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);

        await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => replayed,
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          makeLogger(),
        });

        expect(openSpy).toHaveBeenCalledWith(new Set(['msg-1', 'msg-2']));
    });

    it('opens the gate with only the ids whose replay completed, and still counts every replayed message', async () => {
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);
        const info = mock((_payload: object) => undefined);

        const result = await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [{ id: 'msg-1' }, { id: 'msg-2' }],
            submitReplay:    async () => new Set(['msg-2']),
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          { info } as unknown as Pick<Logger, 'info'>,
        });

        expect(openSpy).toHaveBeenCalledWith(new Set(['msg-2']));
        expect(result.replayedCount).toBe(2);
        expect(info).toHaveBeenLastCalledWith({ replayedCount: 1, msg: 'Boot recovery: ingress gate opened' });
    });

    it('submits the catch-up envelope and reports catchUpSubmitted when unreadCount() > 0', async () => {
        const submitCatchUp = mock(async () => undefined);

        const result = await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp,
            unreadCount:     () => 3,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        });

        expect(submitCatchUp).toHaveBeenCalledTimes(1);
        expect(result.catchUpSubmitted).toBe(true);
    });

    it('propagates a catch-up submission rejection when unread messages require it', async () => {
        const boom = new Error('catch-up boom');

        await expect(runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp:   async () => { throw boom; },
            unreadCount:     () => 1,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        })).rejects.toThrow(boom);
    });

    it('skips the catch-up envelope when unreadCount() is zero', async () => {
        const submitCatchUp = mock(async () => undefined);

        const result = await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp,
            unreadCount:     () => 0,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        });

        expect(submitCatchUp).not.toHaveBeenCalled();
        expect(result.catchUpSubmitted).toBe(false);
    });

    // ---------------------------------------------------------------------------
    // P10 fix: any rejection before the gate would open must not leave it stuck in
    // 'buffering' forever — the gate always opens (in a `finally`), and the error still
    // propagates to the caller (`runConductorInboxInit`'s own try/catch logs it).
    // ---------------------------------------------------------------------------

    it('opens the ingress gate with an empty set (not stuck buffering) when deliver() rejects, and still rethrows', async () => {
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);
        const boom = new Error('deliver boom');

        await expect(runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [undeliveredEnvelope()] },
            deliver:         async () => { throw boom; },
            replayUnhandled: async () => [],
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          makeLogger(),
        })).rejects.toThrow(boom);

        expect(openSpy).toHaveBeenCalledWith(new Set());
    });

    it('opens the ingress gate with an empty set when replayUnhandled() rejects, and still rethrows', async () => {
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);
        const boom = new Error('replayUnhandled boom');

        await expect(runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => { throw boom; },
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          makeLogger(),
        })).rejects.toThrow(boom);

        expect(openSpy).toHaveBeenCalledWith(new Set());
    });

    it('opens the ingress gate with an empty set (not the replayed ids) when submitReplay() rejects, since those messages were never actually resubmitted', async () => {
        const openSpy = mock((_ids: ReadonlySet<string>) => undefined);
        const boom = new Error('submitReplay boom');
        const replayed: ReplayedItem[] = [{ id: 'msg-1' }];

        await expect(runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => replayed,
            submitReplay:    async () => { throw boom; },
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: openSpy },
            logger:          makeLogger(),
        })).rejects.toThrow(boom);

        expect(openSpy).toHaveBeenCalledWith(new Set());
    });

    it('does not submit the catch-up envelope when an earlier step rejected', async () => {
        const submitCatchUp = mock(async () => undefined);

        await expect(runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [] },
            deliver:         async () => undefined,
            replayUnhandled: async () => { throw new Error('boom'); },
            submitReplay:    completeEvery,
            submitCatchUp,
            unreadCount:     () => 5,
            ingressGate:     { open: () => undefined },
            logger:          makeLogger(),
        })).rejects.toThrow('boom');

        expect(submitCatchUp).not.toHaveBeenCalled();
    });

    it('logs exact ordered success payloads for recovery and ingress opening', async () => {
        const info = mock((_payload: object) => undefined);

        await runBootSequence<ReplayedItem>({
            recovery:        { undelivered: [undeliveredEnvelope()] },
            deliver:         async () => undefined,
            replayUnhandled: async () => [{ id: 'msg-1' }, { id: 'msg-2' }],
            submitReplay:    completeEvery,
            submitCatchUp:   async () => undefined,
            unreadCount:     () => 0,
            ingressGate:     { open: () => undefined },
            logger:          { info } as unknown as Pick<Logger, 'info'>,
        });

        expect(info).toHaveBeenNthCalledWith(1, { redeliveryAttemptCount: 1, replayedCount: 2, msg: 'Boot recovery: response redelivery attempts and message replay complete' });
        expect(info).toHaveBeenNthCalledWith(2, { replayedCount: 2, msg: 'Boot recovery: ingress gate opened' });
        expect(info).toHaveBeenCalledTimes(2);
    });
});

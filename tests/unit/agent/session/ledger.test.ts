/**
 * Table-driven tests for the pure, clock-free ledger reducer (design doc section 7, P4).
 * Fake timers pin `Date.now()` to SENTINEL, far from every event's explicit `at`, so any output
 * Date that happens to equal SENTINEL proves the reducer read the clock instead of the event.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { SDKMessage, SDKPartialAssistantMessage, SDKToolProgressMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { EVERY_NON_DISCORD_ENVELOPE_KIND } from '../../../helpers/envelope-kinds';
import * as frames from '../../../helpers/sdk-frames';
import { mockLogger } from '../../../setup';
import {
    type Ledger,
    type LedgerEvent,
    finishedTaskStatus,
    initialLedger,
    reduceLedger
} from '@/agent/session/ledger';
import { type EnvelopeMeta } from '@/agent/session/types';
import { createChannelId } from '@/agent/types';

const SENTINEL = new Date('2099-01-01T00:00:00Z');
const T1 = new Date('2026-09-04T12:00:00Z');
const T2 = new Date('2026-09-04T12:00:01Z');
const T3 = new Date('2026-09-04T12:00:02Z');
const T4 = new Date('2026-09-04T12:00:03Z');

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(SENTINEL);
    mockLogger.debug.mockClear();
});

afterEach(() => {
    jest.useRealTimers();
    mockLogger.debug.mockClear();
});

/** Recursively freezes an object graph so mutation shows up as a thrown TypeError in strict mode. */
function deepFreeze<T>(value: T): T {
    if(value !== null && (typeof value === 'object')) {
        const objectValue = value as Record<string, unknown>;
        for(const key of Object.getOwnPropertyNames(value)) {
            deepFreeze(objectValue[key]);
        }
        Object.freeze(value);
    }
    return value;
}

/**
 * Defaults `origin` to a human origin exactly when the effective `kind` (an override's, or the
 * 'discord' default) is `'discord'` — mirroring how every real `discord` envelope is built — so
 * the existing `envelope()`-based assertions below keep testing the human/other split they always
 * meant to, now that the reducer reads `origin` instead of `kind`. An explicit `origin` override
 * (including `undefined`) always wins, since it is spread last.
 */
function envelope(overrides: Partial<EnvelopeMeta> = {}): EnvelopeMeta {
    const kind = overrides.kind ?? 'discord';
    return deepFreeze({
        id: 'env-1', kind, queuedAt: T1,
        ...(kind === 'discord' ? { origin: { role: 'human' as const, platform: 'discord' as const } } : {}),
        ...overrides,
    });
}

function frozenEvent(event: LedgerEvent): LedgerEvent {
    return deepFreeze(event);
}

describe('initialLedger', () => {
    it('sets role and an all-zero empty state', () => {
        expect(initialLedger('conversation')).toEqual({
            role:          'conversation',
            turn:          null,
            queued:        { human: 0, other: 0 },
            tasks:         [],
            finishedTasks: [],
            compaction:    'none',
            context:       { used: 0, window: 0, percentage: 0 },
            process:       { rssBytes: 0 },
            perch:         {},
            cost:          { cumulativeUsd: 0, lastTurnUsd: 0 },
            latency:       { bySource: {} },
        });
    });

    it('uses the role parameter (not hardcoded)', () => {
        expect(initialLedger('perch').role).toBe('perch');
    });
});

describe('reduceLedger: envelope_queued', () => {
    it('increments queued.human for kind discord with a human origin', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', origin: { role: 'human', platform: 'discord' }, at: T1 }));

        expect(ledger.queued).toEqual({ human: 1, other: 0 });
    });

    it.each(EVERY_NON_DISCORD_ENVELOPE_KIND)('increments queued.other for kind %s', (kind) => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind, at: T1 }));

        expect(ledger.queued).toEqual({ human: 0, other: 1 });
    });

    it('does not increment queued.human for kind discord without a human origin', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', at: T1 }));

        expect(ledger.queued).toEqual({ human: 0, other: 1 });
    });

    it('increments queued.human for a non-discord kind carrying a human origin', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'perch', origin: { role: 'human', platform: 'discord' }, at: T1 }));

        expect(ledger.queued).toEqual({ human: 1, other: 0 });
    });
});

describe('reduceLedger: turn_submitted', () => {
    it('decrements queued.human for a discord envelope and opens the turn', () => {
        const queued = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', origin: { role: 'human', platform: 'discord' }, at: T1 }));

        const ledger = reduceLedger(queued, frozenEvent({ type: 'turn_submitted', envelope: envelope({ queuedAt: T1, channelId: createChannelId('chan-1') }), at: T2 }));

        expect(ledger.queued).toEqual({ human: 0, other: 0 });
        expect(ledger.turn).toEqual({
            id:           'env-1',
            kind:         'discord',
            startedAt:    T2,
            queuedAt:     T1,
            envelopeId:   'env-1',
            channelId:    createChannelId('chan-1'),
            origin:       { role: 'human', platform: 'discord' },
            phase:        null,
            interrupting: false,
        });
    });

    it('consumes exactly one of two queued human envelopes when the first one starts', () => {
        const onceQueued = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', origin: { role: 'human', platform: 'discord' }, at: T1 }));
        const twiceQueued = reduceLedger(onceQueued, frozenEvent({ type: 'envelope_queued', kind: 'discord', origin: { role: 'human', platform: 'discord' }, at: T2 }));

        const started = reduceLedger(twiceQueued, frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T3 }));

        expect(started.queued).toEqual({ human: 1, other: 0 });
    });

    it('decrements queued.other, not queued.human, for a discord-kind envelope with no human origin', () => {
        const queued = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', at: T1 }));

        const ledger = reduceLedger(queued, frozenEvent({ type: 'turn_submitted', envelope: envelope({ origin: undefined }), at: T2 }));

        expect(ledger.queued).toEqual({ human: 0, other: 0 });
    });

    it('consumes exactly one of two queued non-human envelopes when the first one starts', () => {
        const onceQueued = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'notification', at: T1 }));
        const twiceQueued = reduceLedger(onceQueued, frozenEvent({ type: 'envelope_queued', kind: 'notification', at: T2 }));

        const started = reduceLedger(twiceQueued, frozenEvent({ type: 'turn_submitted', envelope: envelope({ kind: 'notification' }), at: T3 }));

        expect(started.queued).toEqual({ human: 0, other: 1 });
    });

    it('stamps turn.id from the envelope id', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-42' }), at: T2 }));

        expect(ledger.turn?.id).toBe('env-42');
    });

    it('floors queued.human at 0 when nothing was queued', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T2 }));

        expect(ledger.queued.human).toBe(0);
    });

    it('floors queued.other at 0 for a non-discord kind when nothing was queued', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope({ kind: 'notification' }), at: T2 }));

        expect(ledger.queued.other).toBe(0);
    });

    it('sets perch.slot/endsAt from the envelope for kind perch', () => {
        const endsAt = new Date('2026-09-04T19:00:00Z');
        const ledger = reduceLedger(initialLedger('perch'), frozenEvent({
            type:     'turn_submitted', at:       T2,
            envelope: envelope({ kind: 'perch', perch: { slot: 'evening', endsAt } }),
        }));

        expect(ledger.perch).toEqual({ slot: 'evening', endsAt });
    });

    it('leaves perch untouched for a non-perch kind', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T2 }));

        expect(ledger.perch).toEqual({});
    });

    it('leaves perch untouched for a discord envelope that happens to carry perch metadata', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:     'turn_submitted', at:       T2,
            envelope: envelope({ kind: 'discord', perch: { slot: 'evening', endsAt: T3 } }),
        }));

        expect(ledger.perch).toEqual({});
    });

    it('does not throw and leaves perch unchanged for a perch envelope with no perch metadata', () => {
        expect(() => {
            const ledger = reduceLedger(initialLedger('perch'), frozenEvent({
                type:     'turn_submitted', at:       T2,
                envelope: envelope({ kind: 'perch', perch: undefined }),
            }));
            expect(ledger.perch).toEqual({});
        }).not.toThrow();
    });
});

describe('reduceLedger: sdk_frame assistant + latency', () => {
    function submitted(): Ledger {
        return reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope({ queuedAt: T1 }), at: T2 }));
    }

    it('sets firstTokenAt and latency.bySource[kind] on the first assistant frame', () => {
        const ledger = reduceLedger(submitted(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('hi'), at: T3 }));

        expect(ledger.turn?.firstTokenAt).toEqual(T3);
        expect(ledger.latency.bySource.discord).toBe(T3.getTime() - T1.getTime());
        expect(ledger.turn?.phase).toEqual({ type: 'responding', startedAt: T3 });
    });

    it('records a new source latency without losing latency already measured for another source', () => {
        const perchQueued = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope({ kind: 'perch' }), at: T1 }));
        const perchResponded = reduceLedger(perchQueued, frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('perch response'), at: T2 }));
        const perchFinished = reduceLedger(perchResponded, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess(), at: T3 }));
        const discordQueued = reduceLedger(perchFinished, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2', kind: 'discord' }), at: T3 }));
        const at = new Date('2026-09-04T12:00:03Z');

        const ledger = reduceLedger(discordQueued, frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('discord response'), at }));

        expect(ledger.latency.bySource).toEqual({ perch: T2.getTime() - T1.getTime(), discord: at.getTime() - T1.getTime() });
    });

    it('leaves firstTokenAt unchanged on a second assistant frame', () => {
        const afterFirst = reduceLedger(submitted(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('hi'), at: T3 }));

        const afterSecond = reduceLedger(afterFirst, frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('more'), at: T4 }));

        expect(afterSecond.turn?.firstTokenAt).toEqual(T3);
        expect(afterSecond.latency.bySource.discord).toBe(T3.getTime() - T1.getTime());
    });

    it('returns the same reference for a second assistant tool_use frame naming the same tool (phase short-circuit)', () => {
        const first = reduceLedger(submitted(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantToolUse('Bash', {}, 'toolu_1'), at: T3 }));
        expect(first.turn?.phase).toEqual({ type: 'using_tool', toolName: 'Bash', startedAt: T3 });

        const second = reduceLedger(first, frozenEvent({ type: 'sdk_frame', frame: frames.assistantToolUse('Bash', {}, 'toolu_2'), at: new Date('2026-09-04T12:00:03Z') }));

        expect(second).toBe(first);
    });

    it('does not set a latency entry when the turn has no queuedAt (e.g. a notification turn)', () => {
        const notification = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('unsolicited'), at: T1 }));

        const ledger = reduceLedger(notification, frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('more'), at: T2 }));

        expect(ledger.latency.bySource).toEqual({});
    });

    it('opens a notification turn with startedAt === at when an assistant frame arrives with no turn open', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('unsolicited'), at: T1 }));

        expect(ledger.turn).toMatchObject({ kind: 'notification', interrupting: false, phase: { type: 'responding' } });
        // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
        expect(ledger.turn?.startedAt).toEqual(T1);
        expect(ledger.turn?.phase?.startedAt).toEqual(T1);
        expect(ledger.latency.bySource).toEqual({});
    });

    it('opens an idle root assistant turn but ignores an idle child assistant frame', () => {
        const initial = initialLedger('conversation');
        const child = reduceLedger(initial, frozenEvent({
            type: 'sdk_frame', frame: frames.assistantText('child progress', { parent_tool_use_id: 'toolu-parent' }), at: T1,
        }));
        const root = reduceLedger(initial, frozenEvent({
            type: 'sdk_frame', frame: frames.assistantText('root reply', { parent_tool_use_id: null }), at: T2,
        }));

        expect(child).toBe(initial);
        expect(child.turn).toBeNull();
        expect(root.turn).toMatchObject({ kind: 'notification', phase: { type: 'responding' } });
        // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
        expect(root.turn?.startedAt).toEqual(T2);
        expect(root.turn?.phase?.startedAt).toEqual(T2);
    });

    it('keeps child assistant progress on an already-open root turn', () => {
        const child = reduceLedger(submitted(), frozenEvent({
            type: 'sdk_frame', frame: frames.assistantText('child progress', { parent_tool_use_id: 'toolu-parent' }), at: T3,
        }));

        expect(child.turn).toMatchObject({ kind: 'discord', phase: { type: 'responding' } });
        // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
        expect(child.turn?.firstTokenAt).toEqual(T3);
        expect(child.turn?.phase?.startedAt).toEqual(T3);
        expect(child.latency.bySource.discord).toBe(T3.getTime() - T1.getTime());
    });

    it('stamps a spontaneously-opened notification turn with a non-empty id', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('unsolicited'), at: T1 }));

        expect(typeof ledger.turn?.id).toBe('string');
        expect(ledger.turn?.id.length).toBeGreaterThan(0);
    });

    // The id is not decoration: it must be the very expression the conductor mints through
    // `bareNotificationTurnId`, because the reducer matches every `turn_synopsis` against the
    // ledger's id and a mismatch is a silent drop — a bare `'notification'` here while the
    // conductor holds `notification-<ms>` is exactly how spontaneous turns lost their synopsis
    // before (see conductor.ts's `bareNotificationTurnId` doc comment).
    it('mints the notification turn id as notification-<epochMs>, matching the conductor\'s own id', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('unsolicited'), at: T1 }));

        expect(ledger.turn?.id).toBe(`notification-${T1.getTime()}`);
    });
});

describe('reduceLedger: spontaneous_turn_opened', () => {
    it('opens a notification turn carrying the conductor-minted id, with no queuedAt or envelopeId', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'spontaneous_turn_opened', turnId: 'notification-1000', at: T1 }));

        expect(ledger.turn).toEqual({
            id: 'notification-1000', kind: 'notification', startedAt: T1, phase: null, interrupting: false,
        });
    });

    it('returns the ledger by reference when a turn is already open (the awaitingTurnEnd id-skew window)', () => {
        const open = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));

        const ledger = reduceLedger(open, frozenEvent({ type: 'spontaneous_turn_opened', turnId: 'notification-2000', at: T2 }));

        expect(ledger).toBe(open);
        expect(ledger.turn?.id).toBe('env-1');
    });

    it('a following assistant frame sets the phase on that same turn rather than opening a second one', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'spontaneous_turn_opened', turnId: 'notification-1000', at: T1 }));

        const ledger = reduceLedger(opened, frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('unsolicited'), at: T2 }));

        expect(ledger.turn?.id).toBe('notification-1000');
        expect(ledger.turn?.startedAt).toBe(T1);
        expect(ledger.turn?.phase).toEqual({ type: 'responding', startedAt: T2 });
    });

    it('a turn_synopsis carrying that same id lands on the turn', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'spontaneous_turn_opened', turnId: 'notification-1000', at: T1 }));

        const ledger = reduceLedger(opened, frozenEvent({
            type: 'turn_synopsis', turnId: 'notification-1000', text: 'checking the inbox', at: T2,
        }));

        expect(ledger.turn?.synopsis).toBe('checking the inbox');
    });
});

describe('reduceLedger: turn_submitted seed', () => {
    it('carries envelope.seed onto turn.seed', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope({ seed: 'do the thing' }), at: T1 }));

        expect(ledger.turn?.seed).toBe('do the thing');
    });

    it('leaves turn.seed undefined when the envelope carries none', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));

        expect(ledger.turn?.seed).toBeUndefined();
    });
});

describe('reduceLedger: turn_synopsis', () => {
    function openTurn(): Ledger {
        return reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
    }

    function synopsis(text: string, turnId = 'env-1', at = T2): LedgerEvent {
        return frozenEvent({ type: 'turn_synopsis', turnId, text, at });
    }

    it('sets turn.synopsis on the matching turn and leaves turn.phase untouched (same reference)', () => {
        const responding = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantText('hi'), at: T2 }));

        const ledger = reduceLedger(responding, synopsis('writing a reply', 'env-1', T3));

        expect(ledger.turn?.synopsis).toBe('writing a reply');
        expect(ledger.turn?.phase).toBe(responding.turn!.phase);
    });

    it('drops a turn_synopsis whose turnId is stale (returns the same reference)', () => {
        const usingTool = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantToolUse('Bash', {}, 'toolu_1'), at: T2 }));

        const result = reduceLedger(usingTool, synopsis('irrelevant', 'stale-turn', T3));

        expect(result).toBe(usingTool);
    });

    it('drops a turn_synopsis when no turn is open (returns the same reference)', () => {
        const ledger = initialLedger('conversation');

        expect(reduceLedger(ledger, synopsis('irrelevant', 'env-1', T1))).toBe(ledger);
    });

    it('returns the same reference when the same synopsis text arrives twice, so no subscriber is re-notified', () => {
        const first = reduceLedger(openTurn(), synopsis('reading the diff'));

        expect(reduceLedger(first, synopsis('reading the diff', 'env-1', T3))).toBe(first);
    });

    it('replaces the synopsis when a fresher text arrives for the same turn', () => {
        const first = reduceLedger(openTurn(), synopsis('reading the diff'));

        expect(reduceLedger(first, synopsis('running the tests', 'env-1', T3)).turn?.synopsis).toBe('running the tests');
    });

    it('keeps the synopsis across an sdk_frame phase flip, and the new phase carries no synopsis of its own', () => {
        const withSynopsis = reduceLedger(openTurn(), synopsis('reading the diff'));

        const flipped = reduceLedger(withSynopsis, frozenEvent({ type: 'sdk_frame', frame: frames.assistantToolUse('Bash', {}, 'toolu_1'), at: T3 }));

        expect(flipped.turn?.synopsis).toBe('reading the diff');
        expect(flipped.turn?.phase).toStrictEqual({ type: 'using_tool', toolName: 'Bash', startedAt: T3 });
    });

    it('keeps the synopsis across a non-assistant frame phase flip too', () => {
        const withSynopsis = reduceLedger(
            reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.assistantToolUse('Bash', {}, 'toolu_1'), at: T2 })),
            synopsis('reading the diff')
        );

        const frame: SDKToolProgressMessage = {
            type:                 'tool_progress',
            tool_use_id:          'toolu_2',
            tool_name:            'Read',
            parent_tool_use_id:   null,
            elapsed_time_seconds: 1,
            uuid:                 'uuid-2' as SDKToolProgressMessage['uuid'],
            session_id:           'sess-1',
        };

        const progressed = reduceLedger(withSynopsis, frozenEvent({ type: 'sdk_frame', frame, at: T3 }));

        expect(progressed.turn?.phase).toStrictEqual({ type: 'using_tool', toolName: 'Read', startedAt: T3 });
        expect(progressed.turn?.synopsis).toBe('reading the diff');
    });

    it('keeps the synopsis across a phase_changed event, which swaps only the phase', () => {
        const withSynopsis = reduceLedger(openTurn(), synopsis('mulling it over'));

        const changed = reduceLedger(withSynopsis, frozenEvent({ type: 'phase_changed', phase: { type: 'thinking', startedAt: T3 }, at: T3 }));

        expect(changed.turn?.phase).toStrictEqual({ type: 'thinking', startedAt: T3 });
        expect(changed.turn?.synopsis).toBe('mulling it over');
    });

    it('a phase_changed to null clears the phase but not the synopsis', () => {
        const withSynopsis = reduceLedger(openTurn(), synopsis('mulling it over'));

        const cleared = reduceLedger(withSynopsis, frozenEvent({ type: 'phase_changed', phase: null, at: T3 }));

        expect(cleared.turn?.phase).toBeNull();
        expect(cleared.turn?.synopsis).toBe('mulling it over');
    });

    it('keeps the synopsis through an in-turn compaction (compaction_started then compaction_completed)', () => {
        const withSynopsis = reduceLedger(openTurn(), synopsis('mulling it over'));

        const compacting = reduceLedger(withSynopsis, frozenEvent({ type: 'compaction_started', trigger: 'auto', at: T3 }));
        expect(compacting.turn?.synopsis).toBe('mulling it over');

        const compacted = reduceLedger(compacting, frozenEvent({ type: 'compaction_completed', at: T3 }));
        expect(compacted.turn?.synopsis).toBe('mulling it over');
    });

    it('a synopsis on a turn with no phase yet leaves the phase null (no placeholder phase)', () => {
        const ledger = reduceLedger(openTurn(), synopsis('reading the brief'));

        expect(ledger.turn?.phase).toBeNull();
        expect(ledger.turn?.synopsis).toBe('reading the brief');
    });

    it('does not outlive its turn: after a result frame, the next turn starts with no synopsis', () => {
        const withSynopsis = reduceLedger(openTurn(), synopsis('writing a reply'));
        const ended = reduceLedger(withSynopsis, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess(), at: T3 }));
        expect(ended.turn).toBeNull();

        const next = reduceLedger(ended, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2' }), at: T3 }));

        expect(next.turn?.id).toBe('env-2');
        expect(next.turn?.synopsis).toBeUndefined();
    });
});

describe('reduceLedger: phaseFromFrame wiring on sdk_frame (non-assistant frames)', () => {
    function openTurn(): Ledger {
        return reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
    }

    it('sets turn.phase to using_tool from a tool_progress frame', () => {
        const frame: SDKToolProgressMessage = {
            type:                 'tool_progress',
            tool_use_id:          'toolu_1',
            tool_name:            'Bash',
            parent_tool_use_id:   null,
            elapsed_time_seconds: 3,
            uuid:                 'uuid-1' as SDKToolProgressMessage['uuid'],
            session_id:           'sess-1',
        };

        const ledger = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame, at: T2 }));

        expect(ledger.turn?.phase).toEqual({ type: 'using_tool', toolName: 'Bash', startedAt: T2 });
    });

    it('sets turn.phase to responding from a stream_event content_block_delta text_delta frame', () => {
        const frame: SDKPartialAssistantMessage = {
            type:               'stream_event',
            event:              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
            parent_tool_use_id: null,
            uuid:               'uuid-1' as SDKPartialAssistantMessage['uuid'],
            session_id:         'sess-1',
        };

        const ledger = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame, at: T2 }));

        expect(ledger.turn?.phase).toEqual({ type: 'responding', startedAt: T2 });
    });

    it('sets turn.phase to thinking from a task_progress frame with a summary when no phase was open', () => {
        const ledger = reduceLedger(openTurn(), frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ summary: 'Almost done' }),
        }));

        expect(ledger.turn?.phase).toEqual({ type: 'thinking', startedAt: T2 });
    });
});

describe('reduceLedger: sdk_frame result', () => {
    function openTurn(): Ledger {
        return reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
    }

    it('closes the turn and sets lastTurnUsd from the cost delta on a success result', () => {
        const withCost = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

        expect(withCost.turn).toBeNull();
        expect(withCost.cost).toEqual({ cumulativeUsd: 0.05, lastTurnUsd: 0.05 });
    });

    it('stamps lastTurnEndedAt with the result frame\'s own `at` when the turn closes', () => {
        const withCost = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

        expect(withCost.lastTurnEndedAt).toEqual(T2);
    });

    it('leaves lastTurnEndedAt untouched for a bare result that closes no turn', () => {
        const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

        const ledger = reduceLedger(afterTurn, frozenEvent({ type: 'sdk_frame', frame: frames.bareResult({ total_cost_usd: 0.07 }), at: T3 }));

        expect(ledger.lastTurnEndedAt).toEqual(T2);
    });

    it('closes the turn on any result subtype, including error_during_execution', () => {
        const ledger = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultInterrupted({ total_cost_usd: 0.02 }), at: T2 }));

        expect(ledger.turn).toBeNull();
        expect(ledger.cost.cumulativeUsd).toBeCloseTo(0.02);
    });

    it('closes an interrupting turn on a success result with terminal_reason aborted_streaming', () => {
        const interrupting = reduceLedger(openTurn(), frozenEvent({ type: 'interrupt_requested', at: T2 }));
        expect(interrupting.turn?.interrupting).toBe(true);

        const ledger = reduceLedger(interrupting, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.resultSuccess({ terminal_reason: 'aborted_streaming', total_cost_usd: 0.03 }),
        }));

        expect(ledger.turn).toBeNull();
    });

    it('computes the delta against the running cumulative total, not against zero', () => {
        const afterFirstTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));
        const secondTurn = reduceLedger(afterFirstTurn, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2' }), at: T2 }));

        const ledger = reduceLedger(secondTurn, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.08 }), at: T3 }));

        expect(ledger.cost).toEqual({ cumulativeUsd: 0.08, lastTurnUsd: 0.03 });
    });

    // A resumed or otherwise restarted session can report a cumulative below the one already
    // folded in, which would make the delta negative. The clamp is the whole reason the ledger
    // does not report a negative turn cost, so it is asserted at the boundary it protects.
    it('clamps lastTurnUsd at 0 when a result reports a cumulative below the running total', () => {
        const afterFirstTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));
        const secondTurn = reduceLedger(afterFirstTurn, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2' }), at: T2 }));

        const ledger = reduceLedger(secondTurn, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.02 }), at: T3 }));

        expect(ledger.cost).toEqual({ cumulativeUsd: 0.02, lastTurnUsd: 0 });
    });

    it('updates cumulativeUsd only, leaving lastTurnUsd untouched, when no turn is open (a bare result)', () => {
        // A real turn first, so lastTurnUsd is non-zero and cumulativeUsd is non-zero before the
        // bare result arrives — this is the only way to prove line 115 (the actual bare-result
        // update) runs, rather than the ledger.turn === null && cumulativeUsd === cost.cumulativeUsd
        // early-return at line 112-114 (which a cumulative-0-against-0 bare result would take
        // instead, without ever exercising the update or lastTurnUsd's preservation).
        const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));
        expect(afterTurn.turn).toBeNull();
        expect(afterTurn.cost).toEqual({ cumulativeUsd: 0.05, lastTurnUsd: 0.05 });

        const ledger = reduceLedger(afterTurn, frozenEvent({ type: 'sdk_frame', frame: frames.bareResult({ total_cost_usd: 0.07 }), at: T3 }));

        expect(ledger.turn).toBeNull();
        expect(ledger.cost).toEqual({ cumulativeUsd: 0.07, lastTurnUsd: 0.05 });
    });

    it('is a no-op (same reference) for a bare result whose cost matches the running cumulative', () => {
        const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

        const ledger = reduceLedger(afterTurn, frozenEvent({ type: 'sdk_frame', frame: frames.bareResult({ total_cost_usd: 0.05 }), at: T3 }));

        expect(ledger).toBe(afterTurn);
    });

    describe('cost_baseline (a shouldQuery:false acknowledgement\'s running total)', () => {
        it('sets cumulativeUsd while a turn is open, without closing the turn or touching lastTurnUsd', () => {
            const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));
            const secondTurn = reduceLedger(afterTurn, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2' }), at: T2 }));

            const ledger = reduceLedger(secondTurn, frozenEvent({ type: 'cost_baseline', cumulativeUsd: 0.3, at: T3 }));

            expect(ledger.turn).toBe(secondTurn.turn);
            expect(ledger.lastTurnEndedAt).toEqual(T2);
            expect(ledger.cost).toEqual({ cumulativeUsd: 0.3, lastTurnUsd: 0.05 });
        });

        it('makes the next turn\'s cost a delta against the baseline: a resumed session\'s restored total is not billed to its first turn', () => {
            const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));
            const turn = reduceLedger(opened, frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
            const baselined = reduceLedger(turn, frozenEvent({ type: 'cost_baseline', cumulativeUsd: 0.030103, at: T2 }));

            const ledger = reduceLedger(baselined, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.0320696 }), at: T3 }));

            expect(ledger.cost.cumulativeUsd).toBeCloseTo(0.0320696, 10);
            expect(ledger.cost.lastTurnUsd).toBeCloseTo(0.0019666, 10);
        });

        it('is a no-op (same reference) when a negative-zero baseline meets a zero running cumulative', () => {
            const ledger = initialLedger('conversation');

            expect(reduceLedger(ledger, frozenEvent({ type: 'cost_baseline', cumulativeUsd: -0, at: T3 }))).toBe(ledger);
        });

        it('is a no-op (same reference) when the baseline matches the running cumulative', () => {
            const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

            const ledger = reduceLedger(afterTurn, frozenEvent({ type: 'cost_baseline', cumulativeUsd: 0.05, at: T3 }));

            expect(ledger).toBe(afterTurn);
        });
    });

    describe('cost_update (a later acknowledgement\'s running total: live spend, e.g. a background subagent\'s)', () => {
        it('sets cumulativeUsd while a turn is open, without closing the turn or touching lastTurnUsd', () => {
            const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));
            const secondTurn = reduceLedger(afterTurn, frozenEvent({ type: 'turn_submitted', envelope: envelope({ id: 'env-2' }), at: T2 }));

            const ledger = reduceLedger(secondTurn, frozenEvent({ type: 'cost_update', cumulativeUsd: 0.3, at: T3 }));

            expect(ledger.turn).toBe(secondTurn.turn);
            expect(ledger.lastTurnEndedAt).toEqual(T2);
            expect(ledger.cost).toEqual({ cumulativeUsd: 0.3, lastTurnUsd: 0.05 });
        });

        it('is a no-op (same reference) when the total matches the running cumulative', () => {
            const afterTurn = reduceLedger(openTurn(), frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

            const ledger = reduceLedger(afterTurn, frozenEvent({ type: 'cost_update', cumulativeUsd: 0.05, at: T3 }));

            expect(ledger).toBe(afterTurn);
        });
    });

    // A foreground sub-agent cannot outlive the turn that launched it: an interrupted turn ends
    // without the `tool_result` that would normally finish it, so the result frame does it here.
    it('stops every running foreground task when the turn closes, leaving background tasks running', () => {
        const withForeground = startTask(openTurn(), { task_id: 'fg-1', is_backgrounded: false, description: 'foreground work' }, T1);
        const withBoth = startTask(withForeground, { task_id: 'bg-1', is_backgrounded: true, description: 'background work' }, T1);

        const ledger = reduceLedger(withBoth, frozenEvent({ type: 'sdk_frame', frame: frames.resultInterrupted({ total_cost_usd: 0.02 }), at: T2 }));

        expect(ledger.tasks).toMatchObject([{ id: 'bg-1', status: 'running' }]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'fg-1', status: 'stopped' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned with toEqual.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
    });

    it('keeps tasks and finishedTasks by reference when the closing turn had no foreground task', () => {
        const withBackground = startTask(openTurn(), { task_id: 'bg-1' }, T1);

        const ledger = reduceLedger(withBackground, frozenEvent({ type: 'sdk_frame', frame: frames.resultSuccess({ total_cost_usd: 0.05 }), at: T2 }));

        expect(ledger.tasks).toBe(withBackground.tasks);
        expect(ledger.finishedTasks).toBe(withBackground.finishedTasks);
    });

    it('leaves a running foreground task alone for a bare result that closes no turn', () => {
        const withForeground = startTask(initialLedger('conversation'), { task_id: 'fg-1', is_backgrounded: false }, T1);

        const ledger = reduceLedger(withForeground, frozenEvent({ type: 'sdk_frame', frame: frames.bareResult({ total_cost_usd: 0.07 }), at: T2 }));

        expect(ledger.tasks).toMatchObject([{ id: 'fg-1', status: 'running' }]);
        expect(ledger.finishedTasks).toEqual([]);
    });
});

describe('reduceLedger: interrupt_requested', () => {
    it('is a no-op (same reference) when no turn is open', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'interrupt_requested', at: T1 }));

        expect(next).toBe(ledger);
    });

    it('is a no-op (same reference) when the open turn is already interrupting', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
        const interrupting = reduceLedger(opened, frozenEvent({ type: 'interrupt_requested', at: T2 }));

        const again = reduceLedger(interrupting, frozenEvent({ type: 'interrupt_requested', at: T3 }));

        expect(again).toBe(interrupting);
    });

    it('sets turn.interrupting when a turn is open', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));

        const ledger = reduceLedger(opened, frozenEvent({ type: 'interrupt_requested', at: T2 }));

        expect(ledger.turn?.interrupting).toBe(true);
    });
});

/** Folds a `task_started` frame built from `overrides` into `ledger`. */
function startTask(ledger: Ledger, overrides: Parameters<typeof frames.taskStarted>[0], at: Date): Ledger {
    return reduceLedger(ledger, frozenEvent({ type: 'sdk_frame', at, frame: frames.taskStarted(overrides) }));
}

/** A `user` frame carrying one `tool_result` block — the SDK's end-of-foreground-task signal. */
function toolResult(toolUseId: string, isError?: boolean): SDKUserMessage {
    return {
        type:               'user',
        message:            { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done', is_error: isError }] },
        parent_tool_use_id: null,
    };
}

/**
 * A `task_progress` frame carrying `workflow_progress` — a field the CLI emits on every workflow
 * progress frame but the SDK `.d.ts` does not declare, hence `Object.assign` rather than a literal.
 */
function workflowProgress(taskId: string, entries: unknown): SDKMessage {
    return Object.assign(frames.taskProgress({ task_id: taskId }), { workflow_progress: entries });
}

describe('reduceLedger: tasks', () => {
    it.each([
        ['local_agent', 'subagent'],
        ['local_workflow', 'workflow'],
        ['local_bash', 'shell'],
        ['monitor', 'monitor'],
        ['local_monitor', 'monitor'],
        ['something_else', 'other'],
    ] as const)('task_started maps task_type %s to kind %s', (taskType, kind) => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: taskType, description: 'do a thing' }, T1);

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', taskType, kind, description: 'do a thing' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.tasks[0]?.startedAt).toEqual(T1);
    });

    it('task_started records the whole task: tool_use_id, label, background, running status', () => {
        const ledger = startTask(initialLedger('conversation'), {
            task_id: 'task-1', tool_use_id: 'toolu-1', task_type: 'local_agent', subagent_type: 'sonnet-high', description: 'do a thing',
        }, T1);

        expect(ledger.tasks).toEqual([{
            id:          'task-1',
            toolUseId:   'toolu-1',
            taskType:    'local_agent',
            kind:        'subagent',
            description: 'do a thing',
            label:       'sonnet-high',
            background:  true,
            channelId:   undefined,
            turnId:      undefined,
            startedAt:   T1,
            progress:    undefined,
            workflow:    undefined,
            status:      'running',
            finishedAt:  undefined,
        }]);
        expect(ledger.finishedTasks).toEqual([]);
    });

    it('task_started with no task_type defaults taskType to \'unknown\' and kind to \'other\'', () => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: undefined, description: 'do a thing' }, T1);

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', taskType: 'unknown', kind: 'other', description: 'do a thing' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.tasks[0]?.startedAt).toEqual(T1);
    });

    it('task_started stamps channelId and turnId from the open turn', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({
            type: 'turn_submitted', at: T1, envelope: envelope({ id: 'turn-7', channelId: createChannelId('chan-9') }),
        }));

        const ledger = startTask(opened, { task_id: 'task-1' }, T2);

        expect(ledger.tasks[0]?.turnId).toBe('turn-7');
        expect(ledger.tasks[0]?.channelId).toBe(createChannelId('chan-9'));
    });

    it('task_started leaves channelId and turnId unset when no turn is open', () => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        expect(ledger.tasks[0]?.turnId).toBeUndefined();
        expect(ledger.tasks[0]?.channelId).toBeUndefined();
    });

    it.each([
        ['local_workflow', 'plan-review', undefined, 'plan-review'],
        ['local_agent', undefined, 'gpt-terra-high', 'gpt-terra-high'],
        ['local_bash', 'plan-review', 'gpt-terra-high', undefined],
        ['local_workflow', undefined, 'gpt-terra-high', undefined],
        ['local_agent', 'plan-review', undefined, undefined],
    ] as const)('task_started on %s labels from workflow_name/subagent_type', (taskType, workflowName, subagentType, label) => {
        const ledger = startTask(initialLedger('conversation'), {
            task_id: 'task-1', task_type: taskType, workflow_name: workflowName, subagent_type: subagentType,
        }, T1);

        expect(ledger.tasks[0]?.label).toBe(label);
    });

    it('tracks a foreground task (is_backgrounded false) with background false', () => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', is_backgrounded: false }, T1);

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', background: false, status: 'running' }]);
    });

    it('treats a task_started with no is_backgrounded as foreground', () => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', is_backgrounded: undefined }, T1);

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', background: false }]);
    });

    it('does not add an ambient task', () => {
        const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', ambient: true }, T1);

        expect(ledger.tasks).toEqual([]);
    });

    it('is idempotent (same reference) on a duplicate task_started', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const again = startTask(started, { task_id: 'task-1' }, T2);

        expect(again).toBe(started);
    });

    // The two frames race: `background_tasks_changed` can create the entry first, with only what
    // that payload carries. The later `task_started` fills the rest in rather than being dropped.
    it('task_started enriches an entry background_tasks_changed created first, overwriting nothing already set', () => {
        const created = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'not this one' },
                { task_id: 'task-2', task_type: 'local_agent', description: 'from the payload' },
            ]),
        }));
        expect(created.tasks[1]).toMatchObject({ id: 'task-2', background: true });
        expect(created.tasks[1]?.toolUseId).toBeUndefined();
        expect(created.tasks[1]?.label).toBeUndefined();

        const ledger = startTask(created, {
            task_id:         'task-2',
            tool_use_id:     'toolu-1',
            task_type:       'local_agent',
            subagent_type:   'sonnet-high',
            description:     'from the start frame',
            is_backgrounded: false,
        }, T2);

        expect(ledger.tasks).toHaveLength(2);
        expect(ledger.tasks[0]).toBe(created.tasks[0]);
        expect(ledger.tasks[1]).toMatchObject({
            id:          'task-2',
            toolUseId:   'toolu-1',
            label:       'sonnet-high',
            description: 'from the payload',
            background:  false,
            status:      'running',
        });
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.tasks[1]?.startedAt).toEqual(T1);
    });

    it('a second task_started keeps the tool_use_id and label the first one recorded, and changes nothing (same reference)', () => {
        const started = startTask(initialLedger('conversation'), {
            task_id: 'task-1', tool_use_id: 'toolu-1', task_type: 'local_agent', subagent_type: 'sonnet-high', is_backgrounded: false,
        }, T1);

        const again = startTask(started, {
            task_id: 'task-1', tool_use_id: 'toolu-2', task_type: 'local_agent', subagent_type: 'opus-high', is_backgrounded: false,
        }, T2);

        expect(again).toBe(started);
        expect(again.tasks[0]).toMatchObject({ toolUseId: 'toolu-1', label: 'sonnet-high' });
    });

    it('a task_started with no is_backgrounded makes an entry background_tasks_changed created as background a foreground task', () => {
        const created = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([{ task_id: 'task-1', task_type: 'local_agent', description: 'from the payload' }]),
        }));
        expect(created.tasks[0]?.background).toBe(true);

        const ledger = startTask(created, { task_id: 'task-1', is_backgrounded: undefined }, T2);

        expect(ledger.tasks[0]?.background).toBe(false);
    });

    it('task_started fills the channel and turn of an entry created outside a turn', () => {
        const created = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([{ task_id: 'task-1', task_type: 'local_agent', description: 'from the payload' }]),
        }));
        expect(created.tasks[0]?.channelId).toBeUndefined();

        const opened = reduceLedger(created, frozenEvent({
            type: 'turn_submitted', at: T2, envelope: envelope({ id: 'turn-7', channelId: createChannelId('chan-9') }),
        }));
        const ledger = startTask(opened, { task_id: 'task-1' }, T3);

        expect(ledger.tasks[0]).toMatchObject({ channelId: createChannelId('chan-9'), turnId: 'turn-7' });
    });

    it('task_started never moves a tracked task onto the currently open turn', () => {
        const firstTurn = reduceLedger(initialLedger('conversation'), frozenEvent({
            type: 'turn_submitted', at: T1, envelope: envelope({ id: 'turn-7', channelId: createChannelId('chan-9') }),
        }));
        const started = startTask(firstTurn, { task_id: 'task-1' }, T1);
        const secondTurn = reduceLedger(started, frozenEvent({
            type: 'turn_submitted', at: T2, envelope: envelope({ id: 'turn-8', channelId: createChannelId('chan-4') }),
        }));

        const ledger = startTask(secondTurn, { task_id: 'task-1' }, T3);

        expect(ledger.tasks[0]).toMatchObject({ channelId: createChannelId('chan-9'), turnId: 'turn-7' });
    });

    it.each(['completed', 'failed', 'stopped'] as const)('task_notification with status %s moves the task to finishedTasks', (status) => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskNotification(status, { task_id: 'task-1', usage: undefined }),
        }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
    });

    it.each(['not_failed', 'failed_hard', 'FAILED'])('task_notification with the unrecognised status %s treats the task as completed', (status) => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskNotification('completed', { task_id: 'task-1', status: status as 'completed' }),
        }));

        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'completed' }]);
    });

    it('task_notification with no status treats the task as completed', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskNotification('completed', { task_id: 'task-1', status: undefined }),
        }));

        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'completed' }]);
    });

    it('task_notification merges its final usage into progress, keeping the last summary', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const progressed = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-1', summary: 'Halfway', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } }),
        }));

        const ledger = reduceLedger(progressed, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.taskNotification('completed', { task_id: 'task-1', usage: { total_tokens: 99, tool_uses: 7, duration_ms: 500 } }),
        }));

        expect(ledger.finishedTasks[0]?.progress).toEqual({ summary: 'Halfway', lastToolName: 'Bash', totalTokens: 99, toolUses: 7, durationMs: 500, at: T3 });
    });

    it('task_notification with no usage keeps the progress recorded so far', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const progressed = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-1', summary: 'Halfway', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } }),
        }));

        const ledger = reduceLedger(progressed, frozenEvent({
            type: 'sdk_frame', at: T3, frame: frames.taskNotification('completed', { task_id: 'task-1', usage: undefined }),
        }));

        expect(ledger.finishedTasks[0]?.progress).toEqual({ summary: 'Halfway', lastToolName: 'Bash', totalTokens: 10, toolUses: 1, durationMs: 5, at: T2 });
    });

    it('task_notification finishes only the task it names', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const both = startTask(first, { task_id: 'task-2' }, T1);

        const ledger = reduceLedger(both, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskNotification('failed', { task_id: 'task-2' }),
        }));

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', status: 'running' }]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-2', status: 'failed' }]);
    });

    // `background_tasks_changed` can drop a task from the payload a tick before its
    // `task_notification` arrives; the notification then corrects the finished row in place.
    it('task_notification corrects a task background_tasks_changed already finished, keeping its finishedAt', () => {
        const both = startTask(startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1), { task_id: 'task-2' }, T1);
        const progressed = reduceLedger(both, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: frames.taskProgress({ task_id: 'task-2', summary: 'Halfway', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } }),
        }));
        const vanished = reduceLedger(progressed, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.backgroundTasksChanged([]) }));
        expect(vanished.finishedTasks).toMatchObject([{ id: 'task-1', status: 'stopped' }, { id: 'task-2', status: 'stopped' }]);

        const ledger = reduceLedger(vanished, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.taskNotification('failed', { task_id: 'task-2', usage: { total_tokens: 99, tool_uses: 7, duration_ms: 500 } }),
        }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toHaveLength(2);
        expect(ledger.finishedTasks[0]).toBe(vanished.finishedTasks[0]);
        expect(ledger.finishedTasks[1]).toMatchObject({ id: 'task-2', status: 'failed' });
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[1]?.finishedAt).toEqual(T2);
        expect(ledger.finishedTasks[1]?.progress).toEqual({ summary: 'Halfway', lastToolName: 'Bash', totalTokens: 99, toolUses: 7, durationMs: 500, at: T3 });
    });

    it('task_notification for an id in neither list leaves the finished ones alone (same reference)', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const vanished = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.backgroundTasksChanged([]) }));

        const ledger = reduceLedger(vanished, frozenEvent({
            type: 'sdk_frame', at: T3, frame: frames.taskNotification('failed', { task_id: 'ghost' }),
        }));

        expect(ledger).toBe(vanished);
    });

    describe('a late task_notification for an id that finished twice', () => {
        /** Two finished runs of `task-1`: 'first run' completed (usage 10 tokens), 'second run' failed (no usage). */
        function twiceFinished(): Ledger {
            const first = reduceLedger(startTask(initialLedger('conversation'), { task_id: 'task-1', description: 'first run' }, T1), frozenEvent({
                type: 'sdk_frame', at: T2, frame: frames.taskNotification('completed', { task_id: 'task-1', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } }),
            }));
            return reduceLedger(startTask(first, { task_id: 'task-1', description: 'second run' }, T2), frozenEvent({
                type: 'sdk_frame', at: T3, frame: frames.taskNotification('failed', { task_id: 'task-1', usage: undefined }),
            }));
        }

        it('corrects only the most recent finished record, leaving the earlier run untouched', () => {
            const before = twiceFinished();
            expect(before.finishedTasks.map(task => [task.description, task.status])).toEqual([['first run', 'completed'], ['second run', 'failed']]);

            const ledger = reduceLedger(before, frozenEvent({
                type:  'sdk_frame', at:    T4,
                frame: frames.taskNotification('stopped', { task_id: 'task-1', usage: { total_tokens: 99, tool_uses: 7, duration_ms: 500 } }),
            }));

            expect(ledger.finishedTasks).toHaveLength(2);
            expect(ledger.finishedTasks[0]).toBe(before.finishedTasks[0]);
            expect(ledger.finishedTasks[1]).toMatchObject({ id: 'task-1', description: 'second run', status: 'stopped' });
            // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
            expect(ledger.finishedTasks[1]?.finishedAt).toEqual(before.finishedTasks[1]?.finishedAt);
            expect(ledger.finishedTasks[1]?.progress).toEqual({ totalTokens: 99, toolUses: 7, durationMs: 500, at: T4 });
            expect(ledger.tasks).toEqual([]);
        });

        it('leaves the other ids and the order of the finished records alone', () => {
            const withOther = reduceLedger(startTask(twiceFinished(), { task_id: 'task-2', description: 'other' }, T3), frozenEvent({
                type: 'sdk_frame', at: T3, frame: frames.taskNotification('completed', { task_id: 'task-2' }),
            }));

            const ledger = reduceLedger(withOther, frozenEvent({
                type: 'sdk_frame', at: T4, frame: frames.taskNotification('stopped', { task_id: 'task-1' }),
            }));

            expect(ledger.finishedTasks.map(task => [task.id, task.description, task.status])).toEqual([
                ['task-1', 'first run', 'completed'], ['task-1', 'second run', 'stopped'], ['task-2', 'other', 'completed'],
            ]);
            expect(ledger.finishedTasks[0]).toBe(withOther.finishedTasks[0]);
            expect(ledger.finishedTasks[2]).toBe(withOther.finishedTasks[2]);
        });

        it('with no usage keeps the latest record\'s own progress, not the earlier run\'s', () => {
            const before = twiceFinished();

            const ledger = reduceLedger(before, frozenEvent({
                type: 'sdk_frame', at: T4, frame: frames.taskNotification('stopped', { task_id: 'task-1', usage: undefined }),
            }));

            expect(ledger.finishedTasks[1]).toMatchObject({ description: 'second run', status: 'stopped' });
            expect(ledger.finishedTasks[1]?.progress).toBeUndefined();
            expect(ledger.finishedTasks[0]).toBe(before.finishedTasks[0]);
            expect(ledger.finishedTasks[0]?.progress).toEqual({ totalTokens: 10, toolUses: 1, durationMs: 5, at: T2 });
        });
    });

    it('task_notification with no usage leaves an already-finished task\'s progress as it was', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const progressed = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: frames.taskProgress({ task_id: 'task-1', summary: 'Halfway', usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } }),
        }));
        const vanished = reduceLedger(progressed, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.backgroundTasksChanged([]) }));

        const ledger = reduceLedger(vanished, frozenEvent({
            type: 'sdk_frame', at: T3, frame: frames.taskNotification('completed', { task_id: 'task-1', usage: undefined }),
        }));

        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'completed' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
        expect(ledger.finishedTasks[0]?.progress).toEqual({ summary: 'Halfway', lastToolName: 'Bash', totalTokens: 10, toolUses: 1, durationMs: 5, at: T2 });
    });

    it('is idempotent (same reference) on a task_notification for an unknown id', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({
            type: 'sdk_frame', at: T1, frame: frames.taskNotification('completed', { task_id: 'unknown-task' }),
        }));

        expect(next).toBe(ledger);
    });

    it('finishedTasks keeps only the 20 most recent, newest last', () => {
        let ledger = initialLedger('conversation');
        for(let index = 0; index < 21; index++) {
            ledger = startTask(ledger, { task_id: `task-${index}` }, T1);
            ledger = reduceLedger(ledger, frozenEvent({
                type: 'sdk_frame', at: T2, frame: frames.taskNotification('completed', { task_id: `task-${index}` }),
            }));
        }

        expect(ledger.finishedTasks).toHaveLength(20);
        expect(ledger.finishedTasks[0]?.id).toBe('task-1');
        expect(ledger.finishedTasks[19]?.id).toBe('task-20');
    });

    it('task_progress records summary, last tool and usage on a running task', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: frames.taskProgress({ task_id: 'task-1', summary: 'Reading files', last_tool_name: 'Read', usage: { total_tokens: 120, tool_uses: 3, duration_ms: 900 } }),
        }));

        expect(ledger.tasks[0]?.progress).toEqual({ summary: 'Reading files', lastToolName: 'Read', totalTokens: 120, toolUses: 3, durationMs: 900, at: T2 });
    });

    it('task_progress with no usage records the summary and leaves the usage numbers unset', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-1', summary: 'Thinking', last_tool_name: undefined, usage: undefined }),
        }));

        expect(ledger.tasks[0]?.progress).toEqual({ summary: 'Thinking', lastToolName: undefined, totalTokens: undefined, toolUses: undefined, durationMs: undefined, at: T2 });
    });

    it('task_progress only touches the task it names', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const both = startTask(first, { task_id: 'task-2' }, T1);

        const ledger = reduceLedger(both, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-2', summary: 'Only mine' }),
        }));

        expect(ledger.tasks[0]?.progress).toBeUndefined();
        expect(ledger.tasks[1]?.progress?.summary).toBe('Only mine');
    });

    it('task_progress for an unknown task id is ignored (same reference, never creates a task)', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({
            type: 'sdk_frame', at: T1, frame: frames.taskProgress({ task_id: 'ghost' }),
        }));

        expect(next).toBe(ledger);
    });

    it('task_progress parses workflow_progress into phases and agents, mapping states and ignoring workflow_log', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [
                { type: 'workflow_phase', index: 0, title: 'Plan', kind: 'sequential' },
                { type: 'workflow_phase', index: 1, title: 'Build', kind: 'parallel' },
                { type: 'workflow_agent', index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 100, toolCalls: 3 },
                { type: 'workflow_agent', index: 1, label: 'builder', phaseIndex: 1, state: 'start', tokens: 50, toolCalls: 1 },
                { type: 'workflow_agent', index: 2, label: 'checker', phaseIndex: 1, state: 'error', tokens: 5, toolCalls: 0 },
                { type: 'workflow_log', message: 'ignored' },
            ]),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({
            phases: [{ index: 0, title: 'Plan' }, { index: 1, title: 'Build' }],
            agents: [
                { index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 100, toolCalls: 3 },
                { index: 1, label: 'builder', phaseIndex: 1, state: 'running', tokens: 50, toolCalls: 1 },
                { index: 2, label: 'checker', phaseIndex: 1, state: 'error', tokens: 5, toolCalls: 0 },
            ],
        });
    });

    it('task_progress keys workflow phases and agents by index, so a later entry replaces an earlier one', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [
                { type: 'workflow_phase', index: 0, title: 'Plan' },
                { type: 'workflow_phase', index: 0, title: 'Plan (renamed)' },
                { type: 'workflow_agent', index: 0, label: 'planner', phaseIndex: 0, state: 'start', tokens: 1, toolCalls: 0 },
                { type: 'workflow_agent', index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 9, toolCalls: 2 },
            ]),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({
            phases: [{ index: 0, title: 'Plan (renamed)' }],
            agents: [{ index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 9, toolCalls: 2 }],
        });
    });

    // An entry with no usable `index` cannot be keyed, and defaulting it to 0 silently overwrote
    // the real phase/agent 0. Everything else about an entry may still be defaulted.
    it('task_progress skips workflow_progress entries with no finite index and defaults their other fields', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [
                null,
                undefined,
                'not an entry',
                42,
                { notype: true },
                { type: 'workflow_phase', index: 0, title: 'Plan' },
                { type: 'workflow_agent', index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 5, toolCalls: 2 },
                { type: 'workflow_phase', index: 1, title: 7 },
                { type: 'workflow_agent', index: 1, state: 'who knows', tokens: 'lots' },
                { type: 'workflow_phase', title: 'no index' },
                { type: 'workflow_agent', label: 'no index' },
                { type: 'workflow_phase', index: 'nope' },
                { type: 'workflow_agent', index: Number.NaN },
                { type: 'workflow_phase', index: Number.POSITIVE_INFINITY },
                { type: 'workflow_agent', index: Number.NEGATIVE_INFINITY },
            ]),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({
            phases: [{ index: 0, title: 'Plan' }, { index: 1, title: '' }],
            agents: [
                { index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: 5, toolCalls: 2 },
                { index: 1, label: '', phaseIndex: 0, state: 'running', tokens: 0, toolCalls: 0 },
            ],
        });
    });

    // The reducer is also fed frames in-process (the store dispatcher and injected queries are not
    // JSON round-trips), so it reads entry fields by plain property access and keeps a NaN count
    // as given. Both are quirks rather than designed behaviour: the CLI cannot emit either.
    it('task_progress reads an inherited entry title and stores an in-process NaN token count as given', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);
        const inheritedTitle = Object.assign(Object.create({ title: 'Inherited' }) as object, { type: 'workflow_phase', index: 0 });

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [
                inheritedTitle,
                { type: 'workflow_agent', index: 0, label: 'planner', phaseIndex: 0, state: 'done', tokens: Number.NaN, toolCalls: 2 },
            ]),
        }));

        expect(ledger.tasks[0]?.workflow?.phases).toEqual([{ index: 0, title: 'Inherited' }]);
        expect(Number.isNaN(ledger.tasks[0]?.workflow?.agents[0]?.tokens)).toBe(true);
    });

    it('task_progress with a non-array workflow_progress leaves workflow unset', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: workflowProgress('task-1', { phases: [] }),
        }));

        expect(ledger.tasks[0]?.workflow).toBeUndefined();
        expect(ledger.tasks[0]?.progress?.at).toBe(T2);
    });

    it('task_progress with no workflow_progress at all keeps the workflow parsed from an earlier frame', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);
        const withWorkflow = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [{ type: 'workflow_phase', index: 0, title: 'Plan' }]),
        }));

        const ledger = reduceLedger(withWorkflow, frozenEvent({
            type: 'sdk_frame', at: T3, frame: frames.taskProgress({ task_id: 'task-1' }),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({ phases: [{ index: 0, title: 'Plan' }], agents: [] });
    });

    it('logs the raw frame at debug level once per task id, the first time a workflow_progress array arrives', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);
        // The two frames differ so the assertion below pins WHICH frame was logged, not merely that
        // exactly one was: logging the second frame instead of the first is a different bug.
        const first = workflowProgress('task-1', [{ type: 'workflow_phase', index: 0, title: 'Plan' }]);
        const second = workflowProgress('task-1', [{ type: 'workflow_phase', index: 0, title: 'Build' }]);

        const once = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: first }));
        reduceLedger(once, frozenEvent({ type: 'sdk_frame', at: T3, frame: second }));

        expect(mockLogger.debug).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).toHaveBeenCalledWith({ taskId: 'task-1', frame: first }, 'Ledger: first workflow_progress frame for a task');
    });

    it('does not log for a task_progress frame with no workflow_progress', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-1' }) }));

        expect(mockLogger.debug).not.toHaveBeenCalled();
    });

    it('a later workflow_progress replaces the workflow parsed from an earlier frame', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);
        const withPlan = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T2, frame: workflowProgress('task-1', [{ type: 'workflow_phase', index: 0, title: 'Plan' }]),
        }));

        const ledger = reduceLedger(withPlan, frozenEvent({
            type: 'sdk_frame', at: T3, frame: workflowProgress('task-1', [{ type: 'workflow_phase', index: 0, title: 'Build' }]),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({ phases: [{ index: 0, title: 'Build' }], agents: [] });
    });

    it('task_progress keys workflow entries by any finite index, fractional or beyond the safe-integer range', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_workflow' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: workflowProgress('task-1', [
                { type: 'workflow_phase', index: 1.5, title: 'Half' },
                { type: 'workflow_agent', index: 2 ** 53, label: 'huge', phaseIndex: 0, state: 'done', tokens: 1, toolCalls: 1 },
            ]),
        }));

        expect(ledger.tasks[0]?.workflow).toEqual({
            phases: [{ index: 1.5, title: 'Half' }],
            agents: [{ index: 2 ** 53, label: 'huge', phaseIndex: 0, state: 'done', tokens: 1, toolCalls: 1 }],
        });
    });

    it('a task id listed twice by one background_tasks_changed payload creates one task, from the first listing', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'first listing' },
                { task_id: 'task-2', task_type: 'local_bash', description: 'other task' },
                { task_id: 'task-1', task_type: 'local_bash', description: 'second listing' },
            ]),
        }));

        expect(ledger.tasks).toMatchObject([
            { id: 'task-1', taskType: 'local_agent', kind: 'subagent', description: 'first listing', background: true, status: 'running' },
            { id: 'task-2', taskType: 'local_bash', kind: 'shell', description: 'other task', background: true, status: 'running' },
        ]);
        expect(ledger.tasks).toHaveLength(2);
        expect(ledger.finishedTasks).toEqual([]);
    });

    it('a tracked task id listed twice by one payload is refreshed once, from the first listing', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_bash', description: 'before' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'first listing' },
                { task_id: 'task-1', task_type: 'local_bash', description: 'second listing' },
            ]),
        }));

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', taskType: 'local_agent', kind: 'subagent', description: 'first listing', background: true }]);
        expect(ledger.tasks).toHaveLength(1);
        expect(ledger.tasks[0]?.startedAt).toEqual(T1);
        expect(ledger.finishedTasks).toEqual([]);
    });

    it('an ambient listing of a repeated task id does not count as its first occurrence', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'ambient listing', ambient: true },
                { task_id: 'task-1', task_type: 'local_agent', description: 'real listing' },
            ]),
        }));

        expect(ledger.tasks.map(task => task.description)).toEqual(['real listing']);
    });

    it('task_progress for a task id listed twice by a background_tasks_changed payload advances the one task', () => {
        const listed = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'sdk_frame', at:    T1,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'first listing' },
                { task_id: 'task-1', task_type: 'local_agent', description: 'second listing' },
            ]),
        }));

        const ledger = reduceLedger(listed, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.taskProgress({ task_id: 'task-1', summary: 'Halfway' }),
        }));

        expect(ledger.tasks.map(task => [task.description, task.progress?.summary])).toEqual([['first listing', 'Halfway']]);
    });

    it('background_tasks_changed replaces the background set, drops ambient entries, keeps startedAt for known ids and stamps at for new ids', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', task_type: 'local_agent' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'still running' },
                { task_id: 'task-2', task_type: 'local_bash', description: 'new task' },
                { task_id: 'task-3', task_type: 'local_bash', description: 'ambient one', ambient: true },
            ]),
        }));

        expect(ledger.tasks).toMatchObject([
            { id: 'task-1', taskType: 'local_agent', kind: 'subagent', description: 'still running', background: true, status: 'running' },
            { id: 'task-2', taskType: 'local_bash', kind: 'shell', description: 'new task', background: true, status: 'running' },
        ]);
        // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
        expect(ledger.tasks[0]?.startedAt).toEqual(T1);
        expect(ledger.tasks[1]?.startedAt).toEqual(T3);
    });

    it('background_tasks_changed leaves foreground tasks alone', () => {
        const withForeground = startTask(initialLedger('conversation'), { task_id: 'fg-1', is_backgrounded: false, description: 'foreground work' }, T1);
        const withBoth = startTask(withForeground, { task_id: 'bg-1', description: 'background work' }, T1);

        const ledger = reduceLedger(withBoth, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.backgroundTasksChanged([{ task_id: 'bg-1', task_type: 'local_agent', description: 'background work' }]),
        }));

        expect(ledger.tasks.map(task => task.id)).toEqual(['fg-1', 'bg-1']);
        expect(ledger.tasks[0]).toBe(withBoth.tasks[0]);
        expect(ledger.finishedTasks).toEqual([]);
    });

    // The array's order is what the boot bundle renders its `Background tasks` list in
    // (`ledgerStore.get().tasks.map(task => task.description)`, joined in order), so the reducer
    // preserves it. The task left untouched has to sit AFTER the one refreshed from the payload
    // for that to be visible: with it first, pushing and unshifting coincide.
    it('background_tasks_changed preserves the ledger\'s task order', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1', description: 'in the payload' }, T1);
        const withBoth = startTask(first, { task_id: 'task-2', is_backgrounded: false, description: 'absent from the payload' }, T1);

        const ledger = reduceLedger(withBoth, frozenEvent({
            type:  'sdk_frame', at:    T3,
            frame: frames.backgroundTasksChanged([{ task_id: 'task-1', task_type: 'local_agent', description: 'in the payload' }]),
        }));

        expect(ledger.tasks.map(task => task.id)).toEqual(['task-1', 'task-2']);
    });

    // An entry this frame creates exists only for as long as it can be attributed to the turn that
    // spawned it: `composeTaskBoards` drops any task whose `turnId` is undefined from the board
    // entirely, and files the rest under `${channelId}:${turnId}`.
    it('background_tasks_changed stamps a new entry with the open turn\'s channelId and turnId', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({
            type: 'turn_submitted', at: T1, envelope: envelope({ id: 'turn-7', channelId: createChannelId('chan-9') }),
        }));

        const ledger = reduceLedger(opened, frozenEvent({
            type: 'sdk_frame', at: T2, frame: frames.backgroundTasksChanged([{ task_id: 'task-2', task_type: 'local_agent', description: 'new task' }]),
        }));

        expect(ledger.tasks[0]?.channelId).toBe(createChannelId('chan-9'));
        expect(ledger.tasks[0]?.turnId).toBe('turn-7');
    });

    it('background_tasks_changed backgrounds a foreground task that shows up in the payload', () => {
        const withForeground = startTask(initialLedger('conversation'), { task_id: 'fg-1', is_backgrounded: false, description: 'moved to background' }, T1);

        const ledger = reduceLedger(withForeground, frozenEvent({
            type:  'sdk_frame', at:    T2,
            frame: frames.backgroundTasksChanged([{ task_id: 'fg-1', task_type: 'local_agent', description: 'moved to background' }]),
        }));

        expect(ledger.tasks).toMatchObject([{ id: 'fg-1', background: true }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.tasks[0]?.startedAt).toEqual(T1);
    });

    // Changed from the pre-task-board behaviour: a background task that vanishes from the payload
    // with no task_notification used to be dropped silently; the board needs the finished row, so
    // it is now moved to finishedTasks as 'stopped'.
    it('background_tasks_changed stops a background task that vanished without a notification', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({
            type: 'sdk_frame', at: T3, frame: frames.backgroundTasksChanged([]),
        }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'stopped' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T3);
    });

    it('task_lost moves the task to finishedTasks as stopped', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

        const ledger = reduceLedger(started, frozenEvent({ type: 'task_lost', taskId: 'task-1', at: T2 }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'stopped' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
    });

    it('task_lost stops only the task it names', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);
        const both = startTask(first, { task_id: 'task-2' }, T1);

        const ledger = reduceLedger(both, frozenEvent({ type: 'task_lost', taskId: 'task-2', at: T2 }));

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', status: 'running' }]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-2', status: 'stopped' }]);
    });

    it('task_lost on an unknown id is a no-op (same reference)', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'task_lost', taskId: 'unknown', at: T1 }));

        expect(next).toBe(ledger);
    });

    it('a tool_result for a running foreground task finishes it as completed', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);

        const ledger = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: toolResult('toolu-1') }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'completed' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
    });

    it('a tool_result with is_error true finishes the foreground task as failed', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);

        const ledger = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: toolResult('toolu-1', true) }));

        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'failed' }]);
        // toMatchObject ignores Date differences, so the stamp is pinned explicitly.
        expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
    });

    it('a tool_result never finishes a background task with the same tool_use_id', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: true }, T1);

        const ledger = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: toolResult('toolu-1') }));

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', status: 'running' }]);
        expect(ledger.finishedTasks).toEqual([]);
    });

    it('a tool_result for an unknown tool_use_id is a no-op (same reference)', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);

        const next = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame: toolResult('toolu-other') }));

        expect(next).toBe(started);
    });

    it('a tool_result finishes only the task it names, leaving other foreground tasks running', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);
        const both = startTask(first, { task_id: 'task-2', tool_use_id: 'toolu-2', is_backgrounded: false }, T1);

        const ledger = reduceLedger(both, frozenEvent({ type: 'sdk_frame', at: T2, frame: toolResult('toolu-2') }));

        expect(ledger.tasks).toMatchObject([{ id: 'task-1', status: 'running' }]);
        expect(ledger.finishedTasks).toMatchObject([{ id: 'task-2', status: 'completed' }]);
    });

    it('a block that is not a tool_result never finishes a task, not even one launched with no tool_use_id', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: undefined, is_backgrounded: false }, T1);
        const frame: SDKUserMessage = {
            type:               'user',
            message:            { role: 'user', content: [{ type: 'text', text: 'no tool results here' }] },
            parent_tool_use_id: null,
        };

        const next = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame }));

        expect(next).toBe(started);
    });

    it('a user frame with string content is a no-op (same reference)', () => {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);
        const frame: SDKUserMessage = { type: 'user', message: { role: 'user', content: 'just text' }, parent_tool_use_id: null };

        const next = reduceLedger(started, frozenEvent({ type: 'sdk_frame', at: T2, frame }));

        expect(next).toBe(started);
    });

    it('a user frame finishes every foreground task its tool_result blocks name', () => {
        const first = startTask(initialLedger('conversation'), { task_id: 'task-1', tool_use_id: 'toolu-1', is_backgrounded: false }, T1);
        const both = startTask(first, { task_id: 'task-2', tool_use_id: 'toolu-2', is_backgrounded: false }, T1);
        const frame: SDKUserMessage = {
            type:    'user',
            message: { role:    'user', content: [
                { type: 'text', text: 'here you go' },
                { type: 'tool_result', tool_use_id: 'toolu-1', content: 'ok' },
                { type: 'tool_result', tool_use_id: 'toolu-2', content: 'boom', is_error: true },
            ] },
            parent_tool_use_id: null,
        };

        const ledger = reduceLedger(both, frozenEvent({ type: 'sdk_frame', at: T2, frame }));

        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks.map(task => [task.id, task.status])).toEqual([['task-1', 'completed'], ['task-2', 'failed']]);
    });
});

/**
 * The SDK reuses a task id across runs and stamps each run with its own `run_id` (sdk.d.ts: "a
 * resumed task keeps its task_id and gets a new one"; run ids of one task sort, by plain string
 * comparison, in the order the runs opened; "a frame that names a run sorting before the one a
 * reader shows is late"). A frame that carries a run id must never be applied to a record of a
 * different run (#240). Every id below sorts as `run-a` < `run-b` < `run-c`.
 */
describe('reduceLedger: task run ids', () => {
    const USAGE = { total_tokens: 99, tool_uses: 7, duration_ms: 500 };

    function frame(ledger: Ledger, at: Date, sdkFrame: SDKMessage): Ledger {
        return reduceLedger(ledger, frozenEvent({ type: 'sdk_frame', at, frame: sdkFrame }));
    }

    function notify(ledger: Ledger, status: 'completed' | 'failed' | 'stopped', overrides: Parameters<typeof frames.taskNotification>[1], at: Date): Ledger {
        return frame(ledger, at, frames.taskNotification(status, overrides));
    }

    /** Run `run-a` of `task-1` began and was dropped by an empty `background_tasks_changed`, finishing it `'stopped'`. */
    function runAStopped(): Ledger {
        const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a', description: 'run A' }, T1);
        return frame(started, T2, frames.backgroundTasksChanged([]));
    }

    /** {@link runAStopped}, then run `run-b` reused the id and is still running. */
    function runBRunning(): Ledger {
        return startTask(runAStopped(), { task_id: 'task-1', run_id: 'run-b', description: 'run B' }, T3);
    }

    /** {@link runAStopped}, then run `run-b` reused the id and completed. */
    function runBFinished(): Ledger {
        return notify(runBRunning(), 'completed', { task_id: 'task-1', run_id: 'run-b', usage: undefined }, T4);
    }

    function staleLog(taskId: string, frameRunId: string | undefined, recordRunId: string | undefined, subtype: string): void {
        expect(mockLogger.debug).toHaveBeenCalledTimes(1);
        expect(mockLogger.debug).toHaveBeenCalledWith(
            { taskId, frameRunId, recordRunId, subtype },
            'Ledger: dropped a task frame that names a different run than the tracked record'
        );
    }

    describe('recording the run id', () => {
        it('task_started records the frame\'s run_id on the running record', () => {
            const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            expect(ledger.tasks[0]?.runId).toBe('run-a');
        });

        it('task_started without a run_id leaves the record without one', () => {
            const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

            expect(ledger.tasks[0]?.runId).toBeUndefined();
        });

        it('a background_tasks_changed entry creates its record with the entry\'s run_id', () => {
            const ledger = frame(initialLedger('conversation'), T1, frames.backgroundTasksChanged([
                { task_id: 'task-1', run_id: 'run-a', task_type: 'local_agent', description: 'listed' },
                { task_id: 'task-2', task_type: 'local_agent', description: 'listed without one' },
            ]));

            expect(ledger.tasks.map(task => [task.id, task.runId])).toEqual([['task-1', 'run-a'], ['task-2', undefined]]);
        });

        it('the run id survives onto the finished record (notification, vanishing from the payload)', () => {
            const started = startTask(startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1), { task_id: 'task-2', run_id: 'run-x' }, T1);
            const notified = notify(started, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T2);
            const dropped = frame(notified, T3, frames.backgroundTasksChanged([]));

            expect(dropped.finishedTasks.map(task => [task.id, task.runId, task.status])).toEqual([['task-1', 'run-a', 'failed'], ['task-2', 'run-x', 'stopped']]);
        });

        it('the run id survives onto the finished record of a foreground task stopped by its turn closing', () => {
            const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', at: T1, envelope: envelope() }));
            const started = startTask(opened, { task_id: 'task-1', run_id: 'run-a', is_backgrounded: false }, T1);
            const closed = frame(started, T2, frames.resultSuccess());

            expect(closed.finishedTasks.map(task => [task.id, task.runId, task.status])).toEqual([['task-1', 'run-a', 'stopped']]);
        });
    });

    describe('a late notification for an older run (issue scenarios)', () => {
        it('applies to the older run\'s own finished record and leaves the newer, finished run untouched', () => {
            const before = runBFinished();
            expect(before.finishedTasks.map(task => [task.description, task.runId, task.status])).toEqual([['run A', 'run-a', 'stopped'], ['run B', 'run-b', 'completed']]);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T4);

            expect(ledger.finishedTasks).toHaveLength(2);
            expect(ledger.finishedTasks[1]).toBe(before.finishedTasks[1]);
            expect(ledger.finishedTasks[0]).toMatchObject({ id: 'task-1', description: 'run A', runId: 'run-a', status: 'failed' });
            expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
            expect(ledger.finishedTasks[0]?.progress).toEqual({ totalTokens: 99, toolUses: 7, durationMs: 500, at: T4 });
            expect(ledger.tasks).toEqual([]);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('leaves a still-running newer run in the running list while correcting the older run\'s finished record', () => {
            const before = runBRunning();

            const ledger = notify(before, 'completed', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T4);

            expect(ledger.tasks).toHaveLength(1);
            expect(ledger.tasks[0]).toBe(before.tasks[0]);
            expect(ledger.tasks[0]).toMatchObject({ description: 'run B', runId: 'run-b', status: 'running' });
            expect(ledger.finishedTasks).toHaveLength(1);
            expect(ledger.finishedTasks[0]).toMatchObject({ description: 'run A', runId: 'run-a', status: 'completed' });
            expect(ledger.finishedTasks[0]?.progress).toEqual({ totalTokens: 99, toolUses: 7, durationMs: 500, at: T4 });
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('is dropped (same reference, one debug line) when the newer run is running and no record of the older run exists', () => {
            const before = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-b' }, T1);

            const ledger = notify(before, 'stopped', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T2);

            expect(ledger).toBe(before);
            staleLog('task-1', 'run-a', 'run-b', 'task_notification');
        });

        it('is dropped (same reference, one debug line) when only a finished record of a different run exists', () => {
            const before = notify(startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-b' }, T1), 'completed', { task_id: 'task-1', run_id: 'run-b' }, T2);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T3);

            expect(ledger).toBe(before);
            staleLog('task-1', 'run-a', 'run-b', 'task_notification');
        });

        it('reports the LATEST finished record\'s run id when several finished records exist and none matches', () => {
            const before = runBFinished();

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-c' }, T4);

            expect(ledger).toBe(before);
            staleLog('task-1', 'run-c', 'run-b', 'task_notification');
        });

        it('a notification for an id in neither list is ignored silently even when it carries a run id', () => {
            const ledger = initialLedger('conversation');

            const next = notify(ledger, 'completed', { task_id: 'ghost', run_id: 'run-a' }, T1);

            expect(next).toBe(ledger);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });
    });

    describe('task_notification matching', () => {
        it('moves a running record with the same run id to finished with the frame\'s status and usage', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = notify(started, 'failed', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T2);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', status: 'failed' }]);
            expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T2);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('does not move a running record of a different run, and a running record with an older run is also kept', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = notify(started, 'completed', { task_id: 'task-1', run_id: 'run-b' }, T2);

            expect(ledger).toBe(started);
            staleLog('task-1', 'run-b', 'run-a', 'task_notification');
        });

        it('a notice matching no finished record is logged against the running record\'s run, not a finished record\'s', () => {
            // run-a finished 'stopped', run-b is running; a notice for the older run-0 matches neither.
            const before = runBRunning();

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-0' }, T4);

            expect(ledger).toBe(before);
            staleLog('task-1', 'run-0', 'run-b', 'task_notification');
        });

        it('a running record without a run id adopts the notification\'s and finishes with it', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

            const ledger = notify(started, 'completed', { task_id: 'task-1', run_id: 'run-a' }, T2);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', status: 'completed' }]);
        });

        it('a notification without a run id finishes a running record that has one, keeping its run id', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = notify(started, 'completed', { task_id: 'task-1' }, T2);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', status: 'completed' }]);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a notification without a run id corrects the LATEST finished record, as before', () => {
            const before = runBFinished();

            const ledger = notify(before, 'failed', { task_id: 'task-1', usage: USAGE }, T4);

            expect(ledger.finishedTasks[0]).toBe(before.finishedTasks[0]);
            expect(ledger.finishedTasks[1]).toMatchObject({ description: 'run B', runId: 'run-b', status: 'failed' });
            expect(ledger.finishedTasks[1]?.progress).toEqual({ totalTokens: 99, toolUses: 7, durationMs: 500, at: T4 });
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a repeated notification for the same run corrects the same record to the same values', () => {
            const before = runBFinished();

            const ledger = notify(before, 'completed', { task_id: 'task-1', run_id: 'run-b', usage: undefined }, T4);

            expect(ledger.finishedTasks).toEqual(before.finishedTasks);
        });
    });

    describe('correcting a finished record', () => {
        /** Two finished records of `task-1` in order, each with the given run id (undefined = unknown). */
        function finishedRuns(...runIds: (string | undefined)[]): Ledger {
            let ledger = initialLedger('conversation');
            for(const [index, runId] of runIds.entries()) {
                ledger = startTask(ledger, { task_id: 'task-1', run_id: runId, description: `record ${index}` }, T1);
                ledger = notify(ledger, 'completed', { task_id: 'task-1', run_id: runId }, T2);
            }
            return ledger;
        }

        it('prefers the record with the same run id over a later record without one', () => {
            const before = finishedRuns('run-a', undefined);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T3);

            expect(ledger.finishedTasks[0]).toMatchObject({ description: 'record 0', runId: 'run-a', status: 'failed' });
            expect(ledger.finishedTasks[1]).toBe(before.finishedTasks[1]);
        });

        it('falls back to the latest record without a run id, which adopts the frame\'s', () => {
            const before = finishedRuns(undefined, 'run-a', undefined);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-c' }, T3);

            expect(ledger.finishedTasks[0]).toBe(before.finishedTasks[0]);
            expect(ledger.finishedTasks[1]).toBe(before.finishedTasks[1]);
            expect(ledger.finishedTasks[2]).toMatchObject({ description: 'record 2', runId: 'run-c', status: 'failed' });
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('with the same run id on two records corrects the later one', () => {
            const before = finishedRuns('run-a', 'run-a');

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T3);

            expect(ledger.finishedTasks[0]).toBe(before.finishedTasks[0]);
            expect(ledger.finishedTasks[1]).toMatchObject({ description: 'record 1', status: 'failed' });
        });

        it('leaves a finished record of another id alone even when its run id equals the frame\'s', () => {
            const other = startTask(initialLedger('conversation'), { task_id: 'task-2', run_id: 'run-a' }, T1);
            const before = notify(other, 'completed', { task_id: 'task-2', run_id: 'run-a' }, T2);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T3);

            expect(ledger).toBe(before);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('does not adopt into a record without a run id belonging to another id', () => {
            const other = startTask(initialLedger('conversation'), { task_id: 'task-2' }, T1);
            const before = notify(other, 'completed', { task_id: 'task-2' }, T2);

            const ledger = notify(before, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T3);

            expect(ledger).toBe(before);
        });
    });

    describe('task_progress matching', () => {
        it('advances a record with the same run id', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = frame(started, T2, frames.taskProgress({ task_id: 'task-1', run_id: 'run-a', summary: 'Halfway' }));

            expect(ledger.tasks[0]?.progress?.summary).toBe('Halfway');
            expect(ledger.tasks[0]?.runId).toBe('run-a');
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it.each(['run-a', 'run-c'])('does not advance a run-b record from a progress frame of run %s', (runId) => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-b' }, T1);

            const ledger = frame(started, T2, frames.taskProgress({ task_id: 'task-1', run_id: runId, summary: 'Late' }));

            expect(ledger).toBe(started);
            staleLog('task-1', runId, 'run-b', 'task_progress');
        });

        it('a stale progress frame for the older run leaves the newer running run\'s progress alone', () => {
            const advanced = frame(runBRunning(), T3, frames.taskProgress({ task_id: 'task-1', run_id: 'run-b', summary: 'B is at 50%' }));
            mockLogger.debug.mockClear();

            const ledger = frame(advanced, T4, frames.taskProgress({ task_id: 'task-1', run_id: 'run-a', summary: 'A, late' }));

            expect(ledger).toBe(advanced);
            expect(ledger.tasks[0]?.progress?.summary).toBe('B is at 50%');
        });

        it('adopts the frame\'s run id onto a record that had none', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

            const ledger = frame(started, T2, frames.taskProgress({ task_id: 'task-1', run_id: 'run-a', summary: 'Halfway' }));

            expect(ledger.tasks[0]?.runId).toBe('run-a');
            expect(ledger.tasks[0]?.progress?.summary).toBe('Halfway');
        });

        it('a frame without a run id advances a record that has one, as before, keeping its run id', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = frame(started, T2, frames.taskProgress({ task_id: 'task-1', summary: 'Halfway' }));

            expect(ledger.tasks[0]?.runId).toBe('run-a');
            expect(ledger.tasks[0]?.progress?.summary).toBe('Halfway');
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a progress frame of an unknown id with a run id is ignored silently', () => {
            const ledger = initialLedger('conversation');

            const next = frame(ledger, T1, frames.taskProgress({ task_id: 'ghost', run_id: 'run-a' }));

            expect(next).toBe(ledger);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });
    });

    describe('task_started matching', () => {
        it('a repeated task_started of the same run changes nothing (same reference)', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const again = startTask(started, { task_id: 'task-1', run_id: 'run-a' }, T2);

            expect(again).toBe(started);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('enrichment adopts the run id of a record that had none', () => {
            const created = frame(initialLedger('conversation'), T1, frames.backgroundTasksChanged([
                { task_id: 'task-1', task_type: 'local_agent', description: 'from the payload' },
            ]));

            const ledger = startTask(created, { task_id: 'task-1', run_id: 'run-a', task_type: 'local_agent' }, T2);

            expect(ledger.tasks[0]?.runId).toBe('run-a');
            expect(ledger.tasks[0]?.description).toBe('from the payload');
        });

        it('a task_started without a run id leaves a record\'s run id alone (same reference)', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const again = startTask(started, { task_id: 'task-1' }, T2);

            expect(again).toBe(started);
        });

        it('a task_started of an OLDER run than the running record is dropped and logged', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-b', description: 'run B' }, T1);

            const ledger = startTask(started, { task_id: 'task-1', run_id: 'run-a', description: 'run A, late' }, T2);

            expect(ledger).toBe(started);
            staleLog('task-1', 'run-a', 'run-b', 'task_started');
        });

        it('compares run ids as plain strings, not as numbers', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-2', description: 'second' }, T1);

            const ledger = startTask(started, { task_id: 'task-1', run_id: 'run-10', description: 'tenth' }, T2);

            expect(ledger).toBe(started);
            staleLog('task-1', 'run-10', 'run-2', 'task_started');
        });

        it('a task_started of a NEWER run than the running record finishes that record as stopped and starts the new run in its place', () => {
            const other = startTask(initialLedger('conversation'), { task_id: 'task-0', run_id: 'run-z', description: 'zero' }, T1);
            const first = startTask(other, { task_id: 'task-1', run_id: 'run-a', description: 'run A' }, T1);
            const both = startTask(first, { task_id: 'task-2', run_id: 'run-y', description: 'two' }, T1);

            const ledger = startTask(both, { task_id: 'task-1', run_id: 'run-b', description: 'run B' }, T3);

            expect(ledger.tasks.map(task => [task.id, task.runId, task.description])).toEqual([['task-0', 'run-z', 'zero'], ['task-1', 'run-b', 'run B'], ['task-2', 'run-y', 'two']]);
            expect(ledger.tasks[1]).toMatchObject({ status: 'running' });
            expect(ledger.tasks[1]?.startedAt).toEqual(T3);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', description: 'run A', status: 'stopped' }]);
            expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T3);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a task_started of a new run after the old one finished simply starts a record', () => {
            const ledger = runBRunning();

            expect(ledger.tasks).toMatchObject([{ runId: 'run-b', status: 'running' }]);
            expect(ledger.finishedTasks).toMatchObject([{ runId: 'run-a', status: 'stopped' }]);
        });

        it('an ambient task_started is still ignored', () => {
            const ledger = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a', ambient: true }, T1);

            expect(ledger.tasks).toEqual([]);
        });
    });

    describe('background_tasks_changed matching', () => {
        const entry = (runId: string | undefined, description: string): Parameters<typeof frames.backgroundTasksChanged>[0][number] => (
            { task_id: 'task-1', run_id: runId, task_type: 'local_agent', description }
        );

        it('refreshes a record whose run id matches the entry\'s', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = frame(started, T2, frames.backgroundTasksChanged([entry('run-a', 'refreshed')]));

            expect(ledger.tasks).toMatchObject([{ id: 'task-1', runId: 'run-a', description: 'refreshed', background: true }]);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('refreshes a record from an entry without a run id as before, keeping the record\'s run id', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = frame(started, T2, frames.backgroundTasksChanged([entry(undefined, 'refreshed')]));

            expect(ledger.tasks).toMatchObject([{ id: 'task-1', runId: 'run-a', description: 'refreshed' }]);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a record without a run id adopts the entry\'s', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1);

            const ledger = frame(started, T2, frames.backgroundTasksChanged([entry('run-a', 'refreshed')]));

            expect(ledger.tasks).toMatchObject([{ id: 'task-1', runId: 'run-a', description: 'refreshed' }]);
        });

        it('an entry of an OLDER run leaves the newer record untouched in place, logging the drop', () => {
            const started = startTask(startTask(initialLedger('conversation'), { task_id: 'task-2', run_id: 'run-x', is_backgrounded: false }, T1), { task_id: 'task-1', run_id: 'run-b', description: 'run B' }, T1);

            const ledger = frame(started, T2, frames.backgroundTasksChanged([entry('run-a', 'run A, late')]));

            expect(ledger.tasks.map(task => task.id)).toEqual(['task-2', 'task-1']);
            expect(ledger.tasks).toEqual(started.tasks);
            expect(ledger.tasks[1]).toBe(started.tasks[1]);
            expect(ledger.finishedTasks).toEqual([]);
            staleLog('task-1', 'run-a', 'run-b', 'background_tasks_changed');
        });

        describe('an ambient entry', () => {
            const ambientEntry = (runId: string | undefined): Parameters<typeof frames.backgroundTasksChanged>[0][number] => (
                { task_id: 'task-1', run_id: runId, task_type: 'local_agent', description: 'ambient', ambient: true }
            );
            const backgroundedB = (): Ledger => startTask(startTask(initialLedger('conversation'), { task_id: 'task-2', run_id: 'run-x', is_backgrounded: false }, T1), { task_id: 'task-1', run_id: 'run-b', description: 'run B' }, T1);

            it('of an OLDER run than a tracked background record is a stale listing: the record is left untouched, logging the drop', () => {
                const started = backgroundedB();

                const ledger = frame(started, T2, frames.backgroundTasksChanged([ambientEntry('run-a')]));

                expect(ledger.tasks).toEqual(started.tasks);
                expect(ledger.tasks[1]).toBe(started.tasks[1]);
                expect(ledger.finishedTasks).toEqual([]);
                staleLog('task-1', 'run-a', 'run-b', 'background_tasks_changed');
            });

            it('of an OLDER run than a tracked foreground record is logged as stale too', () => {
                const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-b', is_backgrounded: false }, T1);

                const ledger = frame(started, T2, frames.backgroundTasksChanged([ambientEntry('run-a')]));

                expect(ledger.tasks).toEqual(started.tasks);
                expect(ledger.finishedTasks).toEqual([]);
                staleLog('task-1', 'run-a', 'run-b', 'background_tasks_changed');
            });

            it.each([
                ['the SAME run', 'run-b'],
                ['a NEWER run', 'run-c'],
            ])('naming %s is not background activity: a background record absent from the payload still stops', (_name, runId) => {
                const ledger = frame(backgroundedB(), T2, frames.backgroundTasksChanged([ambientEntry(runId)]));

                expect(ledger.tasks.map(task => task.id)).toEqual(['task-2']);
                expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-b', status: 'stopped' }]);
                expect(mockLogger.debug).not.toHaveBeenCalled();
            });

            it('naming no run is not background activity either', () => {
                const ledger = frame(backgroundedB(), T2, frames.backgroundTasksChanged([ambientEntry(undefined)]));

                expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-b', status: 'stopped' }]);
                expect(mockLogger.debug).not.toHaveBeenCalled();
            });

            it('naming a run, against a record that knows none, is not background activity: the record stops', () => {
                const started = startTask(initialLedger('conversation'), { task_id: 'task-1', description: 'no run id' }, T1);

                const ledger = frame(started, T2, frames.backgroundTasksChanged([ambientEntry('run-a')]));

                expect(ledger.tasks).toEqual([]);
                expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'stopped' }]);
                expect(mockLogger.debug).not.toHaveBeenCalled();
            });

            it('of an older run does not hide a real listing of the record in the same payload', () => {
                const ledger = frame(backgroundedB(), T2, frames.backgroundTasksChanged([ambientEntry('run-a'), entry('run-b', 'refreshed')]));

                expect(ledger.tasks[1]).toMatchObject({ id: 'task-1', runId: 'run-b', description: 'refreshed', background: true });
                expect(ledger.finishedTasks).toEqual([]);
                expect(mockLogger.debug).not.toHaveBeenCalled();
            });

            it('of an older run than the record, for ANOTHER task id, leaves a background record absent from the payload to stop', () => {
                const other = { ...ambientEntry('run-a'), task_id: 'task-9' };

                const ledger = frame(backgroundedB(), T2, frames.backgroundTasksChanged([other]));

                expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', status: 'stopped' }]);
                expect(mockLogger.debug).not.toHaveBeenCalled();
            });
        });

        it('an entry of a NEWER run finishes the old record as stopped and lists the new run in its place', () => {
            const first = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a', description: 'run A' }, T1);
            const withForeground = startTask(first, { task_id: 'task-2', run_id: 'run-y', is_backgrounded: false }, T1);

            const ledger = frame(withForeground, T3, frames.backgroundTasksChanged([entry('run-b', 'run B')]));

            expect(ledger.tasks).toMatchObject([{ id: 'task-2', runId: 'run-y' }, { id: 'task-1', runId: 'run-b', description: 'run B', background: true, status: 'running' }]);
            expect(ledger.tasks[1]?.startedAt).toEqual(T3);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', description: 'run A', status: 'stopped' }]);
            expect(ledger.finishedTasks[0]?.finishedAt).toEqual(T3);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('an entry of a newer run does not stop a record of ANOTHER id that is absent from the payload when it is foreground', () => {
            const foreground = startTask(initialLedger('conversation'), { task_id: 'task-9', run_id: 'run-q', is_backgrounded: false }, T1);

            const ledger = frame(foreground, T2, frames.backgroundTasksChanged([entry('run-b', 'run B')]));

            expect(ledger.tasks.map(task => task.id)).toEqual(['task-9', 'task-1']);
            expect(ledger.finishedTasks).toEqual([]);
        });

        it('a record that vanishes from the payload is stopped and keeps its run id', () => {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a' }, T1);

            const ledger = frame(started, T2, frames.backgroundTasksChanged([]));

            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a', status: 'stopped' }]);
        });

        it('creates a record for an id that only has a finished record of an earlier run', () => {
            const ledger = frame(runAStopped(), T3, frames.backgroundTasksChanged([entry('run-b', 'run B')]));

            expect(ledger.tasks).toMatchObject([{ id: 'task-1', runId: 'run-b', description: 'run B' }]);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', runId: 'run-a' }]);
        });
    });

    describe('an exact finished match beats adoption by a running record without a run id', () => {
        /** `task-1` run A (foreground) ended by its tool_result and kept `run-a`; a record without a run id then started. */
        function runAFinishedThenRunWithoutId(): Ledger {
            const started = startTask(initialLedger('conversation'), { task_id: 'task-1', run_id: 'run-a', tool_use_id: 'toolu-a', is_backgrounded: false, description: 'run A' }, T1);
            const finished = frame(started, T2, toolResult('toolu-a'));
            return startTask(finished, { task_id: 'task-1', description: 'run B' }, T3);
        }

        it('a late notice of the finished run corrects that record and leaves the record without a run id running', () => {
            const ledger = notify(runAFinishedThenRunWithoutId(), 'failed', { task_id: 'task-1', run_id: 'run-a', usage: USAGE }, T4);

            expect(ledger.tasks).toMatchObject([{ id: 'task-1', description: 'run B', status: 'running' }]);
            expect(ledger.tasks[0]?.runId).toBeUndefined();
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-1', description: 'run A', runId: 'run-a', status: 'failed' }]);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a finished record of ANOTHER id with the notice\'s run id does not stop the notice finishing the record without a run id', () => {
            const other = notify(startTask(initialLedger('conversation'), { task_id: 'task-2', run_id: 'run-a' }, T1), 'completed', { task_id: 'task-2', run_id: 'run-a' }, T2);
            const running = startTask(other, { task_id: 'task-1', description: 'no run id' }, T3);

            const ledger = notify(running, 'failed', { task_id: 'task-1', run_id: 'run-a' }, T4);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ id: 'task-2', status: 'completed' }, { id: 'task-1', runId: 'run-a', status: 'failed' }]);
        });

        it('a notice naming a run no finished record has still finishes the record without a run id, which adopts it', () => {
            const ledger = notify(runAFinishedThenRunWithoutId(), 'completed', { task_id: 'task-1', run_id: 'run-b' }, T4);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ description: 'run A', runId: 'run-a', status: 'completed' }, { description: 'run B', runId: 'run-b', status: 'completed' }]);
        });

        it('a notice naming no run still finishes the record without a run id', () => {
            const ledger = notify(runAFinishedThenRunWithoutId(), 'completed', { task_id: 'task-1' }, T4);

            expect(ledger.tasks).toEqual([]);
            expect(ledger.finishedTasks).toMatchObject([{ description: 'run A', runId: 'run-a', status: 'completed' }, { description: 'run B', status: 'completed' }]);
        });
    });

    describe('finishedTaskStatus with a run id', () => {
        it('reads the status of the record of that run, not of the latest one', () => {
            const ledger = notify(runBFinished(), 'failed', { task_id: 'task-1', run_id: 'run-a' }, T4);

            expect(finishedTaskStatus(ledger, 'task-1')).toBe('completed');
            expect(finishedTaskStatus(ledger, 'task-1', 'run-a')).toBe('failed');
            expect(finishedTaskStatus(ledger, 'task-1', 'run-b')).toBe('completed');
        });

        it('is undefined when no finished record of that id has that run id and none lacks one', () => {
            expect(finishedTaskStatus(runBFinished(), 'task-1', 'run-c')).toBeUndefined();
            expect(finishedTaskStatus(runBFinished(), 'ghost', 'run-a')).toBeUndefined();
        });

        it('falls back to the latest record without a run id when none has that run id', () => {
            const unknownRun = notify(startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1), 'failed', { task_id: 'task-1' }, T2);

            expect(finishedTaskStatus(unknownRun, 'task-1', 'run-a')).toBe('failed');
        });

        it('with no run id reads the latest record of the id, as before', () => {
            expect(finishedTaskStatus(runBFinished(), 'task-1', undefined)).toBe('completed');
        });
    });
});

describe('reduceLedger: compaction', () => {
    it('compaction_started with a turn open flips the compaction flag and leaves the turn untouched', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
        const thinking = reduceLedger(opened, frozenEvent({ type: 'phase_changed', phase: { type: 'thinking', startedAt: T1 }, at: T1 }));

        const ledger = reduceLedger(thinking, frozenEvent({ type: 'compaction_started', trigger: 'auto', at: T2 }));

        expect(ledger.compaction).toBe('compacting');
        expect(ledger.turn).toBe(thinking.turn);
        expect(ledger.turn?.phase).toEqual({ type: 'thinking', startedAt: T1 });
    });

    it('compaction_started is a no-op (same reference) when already compacting with a turn open', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
        const compacting = reduceLedger(opened, frozenEvent({ type: 'compaction_started', trigger: 'auto', at: T1 }));

        const next = reduceLedger(compacting, frozenEvent({ type: 'compaction_started', trigger: 'manual', at: T2 }));

        expect(next).toBe(compacting);
    });

    it('compaction_started with no turn open just flips the compaction flag', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));

        expect(ledger.compaction).toBe('compacting');
        expect(ledger.turn).toBeNull();
    });

    it('compaction_started is a no-op (same reference) when already compacting with no turn open', () => {
        const compacting = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));

        const next = reduceLedger(compacting, frozenEvent({ type: 'compaction_started', at: T2 }));

        expect(next).toBe(compacting);
    });

    it('compaction_completed sets compaction to none and stamps lastCompactionAt', () => {
        const compacting = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));

        const ledger = reduceLedger(compacting, frozenEvent({ type: 'compaction_completed', at: T2 }));

        expect(ledger.compaction).toBe('none');
        expect(ledger.context.lastCompactionAt).toEqual(T2);
    });

    it('compaction_completed is a no-op (same reference) when compaction is already none', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'compaction_completed', at: T1 }));

        expect(next).toBe(ledger);
    });

    it('an sdk_frame compact_boundary alone no longer ends a compaction or stamps lastCompactionAt', () => {
        const compacting = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));

        const ledger = reduceLedger(compacting, frozenEvent({ type: 'sdk_frame', frame: frames.compactBoundary(), at: T2 }));

        expect(ledger).toBe(compacting);
        expect(ledger.compaction).toBe('compacting');
        expect(ledger.context.lastCompactionAt).toBeUndefined();
    });

    it('compaction_failed returns compaction to none without stamping lastCompactionAt', () => {
        const compacting = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));

        const ledger = reduceLedger(compacting, frozenEvent({ type: 'compaction_failed', reason: 'timeout', at: T2 }));

        expect(ledger.compaction).toBe('none');
        expect(ledger.context.lastCompactionAt).toBeUndefined();
    });

    it('compaction_failed is a no-op (same reference) when compaction is already none', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'compaction_failed', at: T1 }));

        expect(next).toBe(ledger);
    });
});

describe('reduceLedger: context, process, phase, session', () => {
    it('context_usage_polled sets used/window/percentage', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({
            type:  'context_usage_polled', at:    T1,
            usage: { totalTokens: 1000, maxTokens: 200_000, percentage: 0.5 },
        }));

        expect(ledger.context).toEqual({ used: 1000, window: 200_000, percentage: 0.5 });
    });

    it('keeps the compaction timestamp when a later context usage reading changes', () => {
        const compacting = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'compaction_started', at: T1 }));
        const compacted = reduceLedger(compacting, frozenEvent({ type: 'compaction_completed', at: T2 }));

        const ledger = reduceLedger(compacted, frozenEvent({
            type:  'context_usage_polled', at:    T3,
            usage: { totalTokens: 1000, maxTokens: 200_000, percentage: 0.5 },
        }));

        expect(ledger.context).toEqual({ used: 1000, window: 200_000, percentage: 0.5, lastCompactionAt: T2 });
    });

    it('context_usage_polled is a no-op (same reference) when the usage is unchanged', () => {
        const usage = { totalTokens: 1000, maxTokens: 200_000, percentage: 0.5 };
        const polled = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'context_usage_polled', at: T1, usage }));

        const next = reduceLedger(polled, frozenEvent({ type: 'context_usage_polled', at: T2, usage: { ...usage } }));

        expect(next).toBe(polled);
    });

    it.each([
        ['used', { totalTokens: 1001, maxTokens: 200_000, percentage: 0.5 }],
        ['window', { totalTokens: 1000, maxTokens: 199_999, percentage: 0.5 }],
        ['percentage', { totalTokens: 1000, maxTokens: 200_000, percentage: 0.6 }],
    ] as const)('context_usage_polled updates when only %s changes', (_field, changedUsage) => {
        const usage = { totalTokens: 1000, maxTokens: 200_000, percentage: 0.5 };
        const polled = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'context_usage_polled', at: T1, usage }));

        const next = reduceLedger(polled, frozenEvent({ type: 'context_usage_polled', at: T2, usage: changedUsage }));

        expect(next).not.toBe(polled);
        expect(next.context).toEqual({
            used:       changedUsage.totalTokens,
            window:     changedUsage.maxTokens,
            percentage: changedUsage.percentage,
        });
    });

    it('tick sets process.rssBytes', () => {
        const ledger = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'tick', rssBytes: 123_456, at: T1 }));

        expect(ledger.process).toEqual({ rssBytes: 123_456 });
    });

    it('tick is a no-op (same reference) when rssBytes is unchanged', () => {
        const ticked = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'tick', rssBytes: 42, at: T1 }));

        const next = reduceLedger(ticked, frozenEvent({ type: 'tick', rssBytes: 42, at: T2 }));

        expect(next).toBe(ticked);
    });

    it('phase_changed with no turn open is a no-op (same reference)', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'phase_changed', phase: { type: 'thinking', startedAt: T1 }, at: T1 }));

        expect(next).toBe(ledger);
    });

    it('phase_changed to null clears a phase the open turn already carries', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));
        const responding = reduceLedger(opened, frozenEvent({ type: 'phase_changed', phase: { type: 'responding', startedAt: T2 }, at: T2 }));

        const cleared = reduceLedger(responding, frozenEvent({ type: 'phase_changed', phase: null, at: T3 }));

        expect(cleared.turn?.phase).toBeNull();
    });

    it('phase_changed with a turn open sets turn.phase', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));

        const ledger = reduceLedger(opened, frozenEvent({ type: 'phase_changed', phase: { type: 'responding', startedAt: T2 }, at: T2 }));

        expect(ledger.turn?.phase).toEqual({ type: 'responding', startedAt: T2 });
    });

    // A new session id means the old session's tasks can never report again; they are stopped
    // rather than dropped, so the board still shows how the interrupted work ended.
    it('session_opened sets sessionId, stops every running task and resets cost.cumulativeUsd', () => {
        const withTasks = startTask(
            startTask(initialLedger('conversation'), { task_id: 'fg-1', is_backgrounded: false }, T1),
            { task_id: 'bg-1', is_backgrounded: true }, T1
        );
        const withState = reduceLedger(withTasks, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.resultSuccess({ total_cost_usd: 0.09 }) }));
        expect(withState.tasks).toHaveLength(2);
        expect(withState.cost.cumulativeUsd).toBeCloseTo(0.09);

        const ledger = reduceLedger(withState, frozenEvent({ type: 'session_opened', sessionId: 'sess-2', at: T3 }));

        expect(ledger.sessionId).toBe('sess-2');
        expect(ledger.tasks).toEqual([]);
        expect(ledger.finishedTasks).toMatchObject([
            { id: 'fg-1', status: 'stopped' },
            { id: 'bg-1', status: 'stopped' },
        ]);
        // toMatchObject ignores Date differences, so the stamps are pinned explicitly.
        expect(ledger.finishedTasks.map(task => task.finishedAt)).toEqual([T3, T3]);
        expect(ledger.cost.cumulativeUsd).toBe(0);
    });

    it('session_opened resets a non-zero cumulative cost even when the sessionId has not changed', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));
        const withCost = reduceLedger(opened, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.bareResult({ total_cost_usd: 0.09 }) }));
        expect(withCost.tasks).toEqual([]);
        expect(withCost.cost.cumulativeUsd).toBeCloseTo(0.09);

        const ledger = reduceLedger(withCost, frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T3 }));

        expect(ledger.cost.cumulativeUsd).toBe(0);
    });

    it('session_opened keeps finishedTasks by reference when nothing was running', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));

        const ledger = reduceLedger(opened, frozenEvent({ type: 'session_opened', sessionId: 'sess-2', at: T2 }));

        expect(ledger.sessionId).toBe('sess-2');
        expect(ledger.finishedTasks).toBe(opened.finishedTasks);
    });

    it('session_opened is a no-op (same reference) when sessionId is unchanged and there is nothing to reset', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));

        const next = reduceLedger(opened, frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T2 }));

        expect(next).toBe(opened);
    });

    it('session_opened with a new sessionId closes a turn the dead session left open', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));
        const inTurn = reduceLedger(opened, frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T2 }));
        expect(inTurn.turn).not.toBeNull();

        const ledger = reduceLedger(inTurn, frozenEvent({ type: 'session_opened', sessionId: 'sess-2', at: T3 }));

        expect(ledger.turn).toBeNull();
        expect(ledger.sessionId).toBe('sess-2');
    });

    it('session_opened with an unchanged sessionId and nothing else to reset still closes a turn the dead session left open', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T1 }));
        const inTurn = reduceLedger(opened, frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T2 }));
        expect(inTurn.tasks).toEqual([]);
        expect(inTurn.cost.cumulativeUsd).toBe(0);

        const ledger = reduceLedger(inTurn, frozenEvent({ type: 'session_opened', sessionId: 'sess-1', at: T3 }));

        expect(ledger.turn).toBeNull();
        expect(ledger.sessionId).toBe('sess-1');
    });
});

describe('finishedTaskStatus', () => {
    function notified(ledger: Ledger, taskId: string, status: 'completed' | 'failed' | 'stopped'): Ledger {
        return reduceLedger(ledger, frozenEvent({ type: 'sdk_frame', at: T2, frame: frames.taskNotification(status, { task_id: taskId }) }));
    }

    it('reads each finished task\'s own terminal status', () => {
        const started = startTask(startTask(startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1), { task_id: 'task-2' }, T1), { task_id: 'task-3' }, T1);
        const ledger = notified(notified(notified(started, 'task-1', 'completed'), 'task-2', 'failed'), 'task-3', 'stopped');

        expect(finishedTaskStatus(ledger, 'task-1')).toBe('completed');
        expect(finishedTaskStatus(ledger, 'task-2')).toBe('failed');
        expect(finishedTaskStatus(ledger, 'task-3')).toBe('stopped');
    });

    it('reads the latest finished record when an id finished more than once', () => {
        const once = notified(startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1), 'task-1', 'failed');
        const twice = notified(startTask(once, { task_id: 'task-1' }, T3), 'task-1', 'completed');

        expect(twice.finishedTasks).toMatchObject([{ id: 'task-1', status: 'failed' }, { id: 'task-1', status: 'completed' }]);
        expect(finishedTaskStatus(twice, 'task-1')).toBe('completed');
    });

    it('matches a task id exactly, including its letter case', () => {
        const ledger = notified(startTask(initialLedger('conversation'), { task_id: 'Task-A' }, T1), 'Task-A', 'failed');

        expect(finishedTaskStatus(ledger, 'Task-A')).toBe('failed');
        expect(finishedTaskStatus(ledger, 'task-a')).toBeUndefined();
    });

    it('is undefined for a task that is still running or was never tracked', () => {
        const ledger = notified(startTask(startTask(initialLedger('conversation'), { task_id: 'task-1' }, T1), { task_id: 'task-2' }, T1), 'task-2', 'failed');

        expect(finishedTaskStatus(ledger, 'task-1')).toBeUndefined();
        expect(finishedTaskStatus(ledger, 'ghost')).toBeUndefined();
    });
});

describe('reduceLedger: unrelated frames and structural sharing', () => {
    it('returns the same reference for an unrelated sdk frame when no turn is open', () => {
        const ledger = initialLedger('conversation');

        const next = reduceLedger(ledger, frozenEvent({ type: 'sdk_frame', frame: frames.hookStarted(), at: T1 }));

        expect(next).toBe(ledger);
    });

    it('returns the same reference for an unrelated sdk frame when a turn is open and the phase does not change', () => {
        const opened = reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T1 }));

        const next = reduceLedger(opened, frozenEvent({ type: 'sdk_frame', frame: frames.hookStarted(), at: T2 }));

        expect(next).toBe(opened);
    });

    it('keeps unrelated sub-objects by reference after an unrelated event (tick does not touch tasks/cost/queued)', () => {
        const started = reduceLedger(initialLedger('conversation'), frozenEvent({
            type: 'sdk_frame', at: T1, frame: frames.taskStarted({ task_id: 'task-1' }),
        }));

        const ledger = reduceLedger(started, frozenEvent({ type: 'tick', rssBytes: 42, at: T2 }));

        expect(ledger.tasks).toBe(started.tasks);
        expect(ledger.cost).toBe(started.cost);
        expect(ledger.queued).toBe(started.queued);
    });
});

/** Recursively collects every `Date` instance anywhere in an object graph (arrays and plain objects). */
function collectDates(value: unknown, acc: Date[] = []): Date[] {
    if(value instanceof Date) {
        acc.push(value);
    } else if(Array.isArray(value)) {
        for(const item of value) {
            collectDates(item, acc);
        }
    } else if(value !== null && typeof value === 'object') {
        for(const key of Object.keys(value)) {
            collectDates((value as Record<string, unknown>)[key], acc);
        }
    }
    return acc;
}

describe('reduceLedger: clock-free', () => {
    it('never reads Date.now()/new Date(): no Date anywhere in a fully-populated ledger (open turn, tasks, perch) equals SENTINEL', () => {
        let ledger = initialLedger('perch');
        const events: LedgerEvent[] = [
            { type: 'session_opened', sessionId: 'sess-1', at: T1 },
            { type: 'envelope_queued', kind: 'perch', at: T1 },
            { type: 'turn_submitted', envelope: envelope({ kind: 'perch', queuedAt: T1, perch: { slot: 'evening', endsAt: T2 } }), at: T2 },
            { type: 'sdk_frame', frame: frames.assistantText('hi'), at: T3 },
            { type: 'sdk_frame', frame: frames.taskStarted({ task_id: 't1' }), at: T3 },
            { type: 'compaction_started', trigger: 'auto', at: T1 },
            { type: 'compaction_completed', at: T2 },
            { type: 'context_usage_polled', at: T1, usage: { totalTokens: 1, maxTokens: 2, percentage: 0.5 } },
            { type: 'tick', rssBytes: 1, at: T1 },
        ];

        for(const event of events) {
            ledger = reduceLedger(ledger, frozenEvent(event));
        }

        // Prove the sequence actually leaves the interesting sub-objects populated, otherwise the
        // Date scan below would trivially pass by finding nothing.
        expect(ledger.turn).not.toBeNull();
        expect(ledger.tasks.length).toBeGreaterThan(0);
        expect(ledger.perch.slot).toBeDefined();

        const dates = collectDates(ledger);
        expect(dates.length).toBeGreaterThan(0);
        for(const d of dates) {
            expect(d.getTime()).not.toBe(SENTINEL.getTime());
        }
    });

    it('never mutates a deep-frozen ledger or event', () => {
        const ledger = deepFreeze(reduceLedger(initialLedger('conversation'), frozenEvent({ type: 'envelope_queued', kind: 'discord', at: T1 })));

        expect(() => reduceLedger(ledger, frozenEvent({ type: 'turn_submitted', envelope: envelope(), at: T2 }))).not.toThrow();
    });
});

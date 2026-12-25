import { describe, test, expect, mock } from 'bun:test';
import { FakeClock } from '../../../../helpers/fake-clock';
import { type Ledger, initialLedger  } from '@/agent';
import {
    composePresence,
    renderPresenceText,
    createPresenceThrottle,
    planPresenceUpdate,
    type PresenceView
} from '@/integrations/discord/presence/presence-view';

/** A minimal conversation-kind turn open since `startedAt`, with an optional explicit phase. */
function openTurn(overrides: Partial<Ledger['turn']> = {}): NonNullable<Ledger['turn']> {
    return {
        id:        'turn-1',
        kind:      'discord',
        startedAt: new Date(0),
        phase:     null,
        ...overrides,
    };
}

function task(kind: string, id: string): Ledger['tasks'][number] {
    return { id, kind: kind as Ledger['tasks'][number]['kind'], description: 'x', background: true, startedAt: new Date(0), status: 'running' };
}

describe('presence-view', () => {
    describe('composePresence: the winning turn\'s synopsis and id', () => {
        test('both live with different synopses: synopsis and turnId come from the conversation turn', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn({ id: 'conv-1', synopsis: 'Replying to Craig' }) };
            const perch: Ledger = { ...initialLedger('perch'), turn: openTurn({ id: 'perch-1', kind: 'perch', synopsis: 'Tidying notes' }) };

            const view = composePresence([conversation, perch]);

            expect(view.synopsis).toBe('Replying to Craig');
            expect(view.turnId).toBe('conv-1');
        });

        test('conversation live without a synopsis: perch\'s synopsis is not borrowed', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn({ id: 'conv-1' }) };
            const perch: Ledger = { ...initialLedger('perch'), turn: openTurn({ id: 'perch-1', kind: 'perch', synopsis: 'Tidying notes' }) };

            const view = composePresence([conversation, perch]);

            expect(view.synopsis).toBeUndefined();
            expect(view.turnId).toBe('conv-1');
        });

        test('perch only: perch\'s synopsis and turn id', () => {
            const perch: Ledger = { ...initialLedger('perch'), turn: openTurn({ id: 'perch-1', kind: 'perch', synopsis: 'Tidying notes' }) };

            const view = composePresence([initialLedger('conversation'), perch]);

            expect(view.synopsis).toBe('Tidying notes');
            expect(view.turnId).toBe('perch-1');
        });

        test('idle: no synopsis and no turn id', () => {
            const view = composePresence([initialLedger('conversation'), initialLedger('perch')]);

            expect(view.synopsis).toBeUndefined();
            expect(view.turnId).toBeUndefined();
        });
    });

    describe('composePresence', () => {
        test('conversation turn only: live [conversation], prefix 💬', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn() };
            const perch: Ledger = initialLedger('perch');

            const view = composePresence([conversation, perch]);

            expect(view.live).toEqual(['conversation']);
            expect(view.prefix).toBe('💬');
            expect(view.activeRole).toBe('conversation');
        });

        test('perch turn only: live [perch], prefix 🦉', () => {
            const conversation: Ledger = initialLedger('conversation');
            const perch: Ledger = { ...initialLedger('perch'), turn: openTurn({ kind: 'perch' }) };

            const view = composePresence([conversation, perch]);

            expect(view.live).toEqual(['perch']);
            expect(view.prefix).toBe('🦉');
            expect(view.activeRole).toBe('perch');
        });

        test('both turns open: prefix 💬🦉, conversation phase wins', () => {
            const convPhase = { type: 'thinking' as const, startedAt: new Date(1) };
            const perchPhase = { type: 'responding' as const, startedAt: new Date(2) };
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn({ phase: convPhase }) };
            const perch: Ledger = { ...initialLedger('perch'), turn: openTurn({ kind: 'perch', phase: perchPhase }) };

            const view = composePresence([conversation, perch]);

            expect(view.live).toEqual(['conversation', 'perch']);
            expect(view.prefix).toBe('💬🦉');
            expect(view.activeRole).toBe('conversation');
            expect(view.phase).toBe(convPhase);
        });

        test('neither turn open: prefix 💤, phase idle, activeRole null', () => {
            const conversation: Ledger = initialLedger('conversation');
            const perch: Ledger = initialLedger('perch');

            const view = composePresence([conversation, perch]);

            expect(view.live).toEqual([]);
            expect(view.prefix).toBe('💤');
            expect(view.phase).toEqual({ type: 'idle', since: expect.any(Date) as unknown as Date });
            expect(view.activeRole).toBeNull();
        });

        test('open turn with no phase yet resolves to a synthesized thinking phase at turn.startedAt', () => {
            const startedAt = new Date(5);
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn({ startedAt, phase: null }) };
            const perch: Ledger = initialLedger('perch');

            const view = composePresence([conversation, perch]);

            expect(view.phase).toEqual({ type: 'thinking', startedAt });
        });

        test('task counts: union of both ledgers, zeros omitted, in 🔬 🪾 ⌚ order', () => {
            const conversation: Ledger = {
                ...initialLedger('conversation'),
                turn:  openTurn(),
                tasks: [task('subagent', 't1'), task('subagent', 't2'), task('shell', 't3')],
            };
            const perch: Ledger = {
                ...initialLedger('perch'),
                tasks: [task('workflow', 't4'), task('monitor', 't5')],
            };

            const view = composePresence([conversation, perch]);

            expect(view.prefix).toBe('💬 • 2 🔬 1 🪾 1 ⌚');
        });

        test('task counts omitted entirely when there are none', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn() };
            const perch: Ledger = initialLedger('perch');

            const view = composePresence([conversation, perch]);

            expect(view.prefix).toBe('💬');
        });

        test('shell tasks are never rendered even alone', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), tasks: [task('shell', 't1')] };
            const perch: Ledger = initialLedger('perch');

            const view = composePresence([conversation, perch]);

            expect(view.prefix).toBe('💤');
        });

        test('compacting true when the conversation ledger is compacting', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), compaction: 'compacting' };
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch]).compacting).toBe(true);
        });

        test('compacting true when the perch ledger is compacting', () => {
            const conversation: Ledger = initialLedger('conversation');
            const perch: Ledger = { ...initialLedger('perch'), compaction: 'compacting' };

            expect(composePresence([conversation, perch]).compacting).toBe(true);
        });

        test('compacting false when neither ledger is compacting', () => {
            const conversation: Ledger = initialLedger('conversation');
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch]).compacting).toBe(false);
        });
    });

    describe('composePresence — perchPaused (Q3 / B4)', () => {
        test('perchPaused omitted: no pause marker, prefix unchanged', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn() };
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch]).prefix).toBe('💬');
        });

        test('perchPaused false: no pause marker', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn() };
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch], false).prefix).toBe('💬');
        });

        test('perchPaused true with no task counts: marker appended after the session indicator', () => {
            const conversation: Ledger = { ...initialLedger('conversation'), turn: openTurn() };
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch], true).prefix).toBe('💬 • ⏸ perch');
        });

        test('perchPaused true while idle: marker appended after 💤', () => {
            const conversation: Ledger = initialLedger('conversation');
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch], true).prefix).toBe('💤 • ⏸ perch');
        });

        test('perchPaused true with task counts: marker appended after the counts, never truncated', () => {
            const conversation: Ledger = {
                ...initialLedger('conversation'),
                turn:  openTurn(),
                tasks: [task('subagent', 't1'), task('subagent', 't2')],
            };
            const perch: Ledger = initialLedger('perch');

            expect(composePresence([conversation, perch], true).prefix).toBe('💬 • 2 🔬 • ⏸ perch');
        });
    });

    describe('renderPresenceText', () => {
        const baseView: PresenceView = {
            live:       ['conversation'],
            prefix:     '💬',
            compacting: false,
            phase:      { type: 'thinking', startedAt: new Date(0) },
            activeRole: 'conversation',
        };

        test.each([
            { name: 'bare prefix without a digest', compacting: false, digest: undefined, expected: '💬' },
            { name: 'prefix joined to the digest', compacting: false, digest: 'short digest', expected: '💬 • short digest' },
            { name: 'compacting marker before the digest', compacting: true, digest: 'thinking hard', expected: '💬 • compacting • thinking hard' },
            { name: 'compacting marker without a digest', compacting: true, digest: undefined, expected: '💬 • compacting' },
        ])('renders the $name', ({ compacting, digest, expected }) => {
            expect(renderPresenceText({ ...baseView, compacting }, digest)).toBe(expected);
        });

        test('digest is truncated at a word boundary to fit the 128 code-unit budget', () => {
            const longDigest = 'word '.repeat(40).trim();

            expect(renderPresenceText(baseView, longDigest)).toBe(`💬 • ${'word '.repeat(24).trim()}…`);
        });

        test.each([
            { name: '12 units left', prefixLength: 113, digest: 'twelve chars', suffix: ' • twelve chars' },
            { name: '11 units left', prefixLength: 114, digest: 'twelve chars', suffix: '' },
            { name: '5 units left', prefixLength: 120, digest: 'this would not fit', suffix: '' },
            { name: 'prefix already over budget', prefixLength: 200, digest: 'anything at all here', suffix: '' },
        ])('preserves the prefix and fits the digest when $name', ({ prefixLength, digest, suffix }) => {
            const prefix = 'X'.repeat(prefixLength);

            expect(renderPresenceText({ ...baseView, prefix }, digest)).toBe(`${prefix}${suffix}`);
        });
    });

    describe('createPresenceThrottle', () => {
        test.each([
            { name: 'an explicit 5-second window', throttleMs: 5000, interval: 5000 },
            { name: 'the default 12-second window', throttleMs: undefined, interval: 12_000 },
        ])('admits the first update and reopens at the end of $name', ({ throttleMs, interval }) => {
            const clock = new FakeClock(0);
            const throttle = createPresenceThrottle(throttleMs, clock.now);

            expect(throttle.shouldUpdate()).toBe(true);
            throttle.record();
            clock.advance(interval - 1);
            expect(throttle.shouldUpdate()).toBe(false);
            clock.advance(1);
            expect(throttle.shouldUpdate()).toBe(true);
        });
    });

    describe('planPresenceUpdate', () => {
        const idleView: PresenceView = {
            live:       [],
            prefix:     '💤',
            compacting: false,
            phase:      { type: 'idle', since: new Date(0) },
            activeRole: null,
        };
        const activeView: PresenceView = {
            live:       ['conversation'],
            prefix:     '💬',
            compacting: false,
            phase:      { type: 'thinking', startedAt: new Date(0) },
            activeRole: 'conversation',
        };

        test('idle is always applied and recorded even inside the throttle window', () => {
            const clock = new FakeClock(0);
            const throttle = createPresenceThrottle(12_000, clock.now);
            throttle.record();
            clock.advance(1);

            const plan = planPresenceUpdate(idleView, throttle);

            expect(plan).toEqual({ kind: 'idle' });
            // Recording resets the window: a subsequent active plan right after is blocked.
            expect(planPresenceUpdate(activeView, throttle)).toBeNull();
        });

        test('idle records exactly once on the supplied throttle', () => {
            const throttle = { shouldUpdate: mock(() => false), record: mock(() => undefined) };

            expect(planPresenceUpdate(idleView, throttle)).toEqual({ kind: 'idle' });
            expect(throttle.record).toHaveBeenCalledTimes(1);
            expect(throttle.shouldUpdate).not.toHaveBeenCalled();
        });

        test('active is blocked inside the throttle window and does not record', () => {
            const clock = new FakeClock(0);
            const throttle = createPresenceThrottle(12_000, clock.now);
            throttle.record();
            clock.advance(1);

            const plan = planPresenceUpdate(activeView, throttle);

            expect(plan).toBeNull();
            // Not recorded: the window is unchanged, so it's still blocked a moment later too.
            clock.advance(1);
            expect(planPresenceUpdate(activeView, throttle)).toBeNull();
        });

        test('active is allowed and recorded once the throttle window has passed', () => {
            const clock = new FakeClock(0);
            const throttle = createPresenceThrottle(12_000, clock.now);
            throttle.record();
            clock.advance(12_000);

            const plan = planPresenceUpdate(activeView, throttle);

            expect(plan).toEqual({ kind: 'active', view: activeView });
            // Recorded: immediately blocked again.
            expect(planPresenceUpdate(activeView, throttle)).toBeNull();
        });
    });
});

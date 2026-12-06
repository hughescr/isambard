/**
 * The per-turn ambient lines (docs/plans/session-peers-and-quota.md block 4): the other
 * session's one-line summary and the shared-subscription quota line, composed purely from the
 * two ledgers. No clock is read — `now` is passed in, exactly as every envelope builder does.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { Settings } from 'luxon';
import { QUOTA_LINE_PREFIX, composeAmbientLines, withAmbientLines, type ComposeAmbientLinesParams } from '@/agent/session/ambient-lines';
import { initialLedger, type Ledger, type LedgerQuota, type LedgerTask, type LedgerTurn, type QuotaSource, type QuotaWindow } from '@/agent/session/ledger';
import type { VendorSnapshot } from '@/agent/session/provider-snapshot';

const TIMEZONE = 'America/Los_Angeles';
// tests/setup.ts mocks Intl.DateTimeFormat with a fixed, DST-free -8 offset for this zone, so
// every stamp below is UTC-8 rather than the real September (PDT) offset.
/** Wednesday 2026-09-09, 14:07 in {@link TIMEZONE}. */
const NOW = new Date('2026-09-09T22:07:00Z');
/** Same local day as {@link NOW}: 14:02. */
const TODAY_1402 = new Date('2026-09-09T22:02:00Z');
/** Same local day as {@link NOW}: 15:00. */
const TODAY_1500 = new Date('2026-09-09T23:00:00Z');
/** The next local day: Thursday 09:00. */
const THU_0900 = new Date('2026-09-10T17:00:00Z');

function turn(overrides: Partial<LedgerTurn> = {}): LedgerTurn {
    return { id: 'turn-1', kind: 'discord', startedAt: NOW, phase: null, interrupting: false, ...overrides };
}

function task(overrides: Partial<LedgerTask> = {}): LedgerTask {
    return {
        id:          'task-1',
        taskType:    'local_agent',
        kind:        'subagent',
        description: 'some work',
        background:  true,
        startedAt:   NOW,
        status:      'running',
        ...overrides,
    };
}

function ledger(role: Ledger['role'], overrides: Partial<Ledger> = {}): Ledger {
    return { ...initialLedger(role), ...overrides };
}

function compose(overrides: Partial<ComposeAmbientLinesParams> = {}): string[] {
    return composeAmbientLines({ self: ledger('conversation'), now: NOW, timezone: TIMEZONE, ...overrides });
}

function quotaJson(line: string | undefined): Record<string, unknown> {
    const prefix = `${QUOTA_LINE_PREFIX}\n\`\`\`json\n`;
    expect(line?.startsWith(prefix)).toBe(true);
    expect(line?.endsWith('\n```')).toBe(true);
    return JSON.parse(line!.slice(prefix.length, -'\n```'.length)) as Record<string, unknown>;
}

describe('composeAmbientLines: the other-session line', () => {
    it('renders nothing at all when there is no other ledger and no quota', () => {
        expect(compose()).toEqual([]);
    });

    it('renders `idle since <local time>` from the other ledger\'s last turn end', () => {
        const other = ledger('perch', { lastTurnEndedAt: TODAY_1402 });

        expect(compose({ other })).toEqual(['Perch: idle since 14:02']);
    });

    it('renders a bare `idle` when the other session has not finished a turn on this process', () => {
        expect(compose({ other: ledger('perch') })).toEqual(['Perch: idle']);
    });

    it('labels the conversation ledger `Conversation`', () => {
        expect(compose({ self: ledger('perch'), other: ledger('conversation') })).toEqual(['Conversation: idle']);
    });

    it('zero-pads an hour before ten on a same-day stamp', () => {
        const other = ledger('perch', { lastTurnEndedAt: new Date('2026-09-09T16:05:00Z') });

        expect(compose({ other })).toEqual(['Perch: idle since 08:05']);
    });

    describe('when the process default zone differs from the requested zone', () => {
        const originalZone = Settings.defaultZone;
        afterEach(() => {
            Settings.defaultZone = originalZone;
        });

        it('judges "same local day" in the requested zone, not the process default zone', () => {
            // 14:02 and 14:07 on 09-09 in Los Angeles, but 07:02 and 07:07 on 09-10 in Tokyo: the
            // `now` day must be computed in the requested zone for the two to read as the same day.
            Settings.defaultZone = 'Asia/Tokyo';
            const other = ledger('perch', { lastTurnEndedAt: TODAY_1402 });

            expect(compose({ other })).toEqual(['Perch: idle since 14:02']);
        });
    });

    it('stamps an idle time from a previous local day with its weekday', () => {
        const other = ledger('perch', { lastTurnEndedAt: new Date('2026-09-08T22:02:00Z') });

        expect(compose({ other })).toEqual(['Perch: idle since Tue 14:02']);
    });

    it('renders the perch slot and its end time from the open perch turn\'s envelope meta', () => {
        const other = ledger('perch', { turn: turn({ kind: 'perch' }), perch: { slot: 'reflection', endsAt: TODAY_1500 } });

        expect(compose({ other })).toEqual(['Perch: slot "reflection" until 15:00']);
    });

    it('omits the `until` clause when the open perch turn carried no slot end', () => {
        const other = ledger('perch', { turn: turn({ kind: 'perch' }), perch: { slot: 'reflection' } });

        expect(compose({ other })).toEqual(['Perch: slot "reflection"']);
    });

    it('falls back to the phase verb for a perch turn whose envelope carried no slot at all', () => {
        const other = ledger('perch', { turn: turn({ kind: 'perch' }) });

        expect(compose({ other })).toEqual(['Perch: working']);
    });

    it('ignores the sticky perch slot once the perch turn has ended', () => {
        const other = ledger('perch', { perch: { slot: 'reflection', endsAt: TODAY_1500 }, lastTurnEndedAt: TODAY_1402 });

        expect(compose({ other })).toEqual(['Perch: idle since 14:02']);
    });

    it('ignores the sticky perch slot for a non-perch turn running on the perch session', () => {
        const other = ledger('perch', { turn: turn({ kind: 'discord', phase: { type: 'responding', startedAt: NOW } }), perch: { slot: 'reflection' } });

        expect(compose({ other })).toEqual(['Perch: replying']);
    });

    it.each([
        ['responding', { type: 'responding', startedAt: NOW }, 'Conversation: replying'],
        ['thinking', { type: 'thinking', startedAt: NOW }, 'Conversation: thinking'],
        ['using_tool', { type: 'using_tool', toolName: 'Read', startedAt: NOW }, 'Conversation: using Read'],
    ] as const)('renders the %s phase as its own verb', (_name, phase, expected) => {
        const other = ledger('conversation', { turn: turn({ phase }) });

        expect(compose({ self: ledger('perch'), other })).toEqual([expected]);
    });

    it('renders a tool name verbatim, without trimming surrounding whitespace', () => {
        const other = ledger('conversation', { turn: turn({ phase: { type: 'using_tool', toolName: ' Read ', startedAt: NOW } }) });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: using  Read ']);
    });

    it('falls back to `working` for an open turn with no phase yet', () => {
        const other = ledger('conversation', { turn: turn() });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: working']);
    });

    it('appends the turn synopsis the other ledger\'s turn carries', () => {
        const other = ledger('conversation', { turn: turn({ phase: { type: 'using_tool', toolName: 'Bash', startedAt: NOW }, synopsis: 'drafting the note' }) });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: using Bash, working on drafting the note']);
    });

    it('adds no `working on` clause when the other turn has no synopsis', () => {
        const other = ledger('conversation', { turn: turn({ phase: { type: 'using_tool', toolName: 'Bash', startedAt: NOW } }) });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: using Bash']);
    });

    it('reads the synopsis of a turn with no phase yet as `working, working on …`', () => {
        const other = ledger('conversation', { turn: turn({ synopsis: 'reading the brief' }) });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: working, working on reading the brief']);
    });

    it('renders `compacting` for an open turn while the ledger is compacting, whatever its phase', () => {
        const other = ledger('conversation', { turn: turn({ phase: { type: 'thinking', startedAt: NOW } }), compaction: 'compacting' });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: compacting']);
    });

    it('keeps the turn synopsis alongside `compacting`', () => {
        const other = ledger('conversation', { turn: turn({ phase: { type: 'thinking', startedAt: NOW }, synopsis: 'drafting the reply' }), compaction: 'compacting' });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: compacting, working on drafting the reply']);
    });

    it('stays idle while compacting with no turn open', () => {
        const other = ledger('conversation', { compaction: 'compacting' });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: idle']);
    });

    it('shows the live perch slot rather than `compacting`', () => {
        const other = ledger('perch', { turn: turn({ kind: 'perch' }), perch: { slot: 'reflection' }, compaction: 'compacting' });

        expect(compose({ other })).toEqual(['Perch: slot "reflection"']);
    });

    it('counts one running workflow', () => {
        const other = ledger('perch', { turn: turn({ kind: 'perch' }), perch: { slot: 'reflection', endsAt: TODAY_1500 }, tasks: [task({ kind: 'workflow' })] });

        expect(compose({ other })).toEqual(['Perch: slot "reflection" until 15:00, 1 workflow running']);
    });

    it('pluralises workflows and counts every other running task separately', () => {
        const other = ledger('perch', {
            tasks: [task({ id: 'w1', kind: 'workflow' }), task({ id: 'w2', kind: 'workflow' }), task({ id: 's1', kind: 'subagent' })],
        });

        expect(compose({ other })).toEqual(['Perch: idle, 2 workflows running, 1 task running']);
    });

    it('pluralises non-workflow tasks', () => {
        const other = ledger('perch', { tasks: [task({ id: 's1' }), task({ id: 's2' })] });

        expect(compose({ other })).toEqual(['Perch: idle, 2 tasks running']);
    });

    it('orders the parts as activity, synopsis, then task counts', () => {
        const other = ledger('conversation', {
            turn:  turn({ phase: { type: 'responding', startedAt: NOW }, synopsis: 'summarising' }),
            tasks: [task({ kind: 'workflow' })],
        });

        expect(compose({ self: ledger('perch'), other })).toEqual(['Conversation: replying, working on summarising, 1 workflow running']);
    });
});

const QUOTA: LedgerQuota = {
    fiveHour:  { utilization: 42, resetsAt: TODAY_1500, source: 'headers', observedAt: NOW },
    sevenDay:  { utilization: 61, resetsAt: THU_0900, source: 'headers', observedAt: NOW },
    revisedAt: NOW,
};

/** {@link QUOTA} with every window re-stamped `source: 'poll'` — for tests exercising a fully poll-sourced ledger. */
function pollQuota(quota: LedgerQuota): LedgerQuota {
    return {
        fiveHour:  quota.fiveHour === undefined ? undefined : { ...quota.fiveHour, source: 'poll' },
        sevenDay:  quota.sevenDay === undefined ? undefined : { ...quota.sevenDay, source: 'poll' },
        perModel:  quota.perModel,
        revisedAt: quota.revisedAt,
    };
}

/** One-off `LedgerQuota` builder: every given window is stamped with the SAME `source`/`observedAt`, mirroring the old flat `{ ...windows, source, at }` shape now that each window carries its own provenance. */
function quotaAt(
    source: QuotaSource,
    at: Date,
    windows: { fiveHour?: QuotaWindow, sevenDay?: QuotaWindow, perModel?: Record<string, QuotaWindow> }
): LedgerQuota {
    return {
        fiveHour: windows.fiveHour === undefined ? undefined : { ...windows.fiveHour, source, observedAt: at },
        sevenDay: windows.sevenDay === undefined ? undefined : { ...windows.sevenDay, source, observedAt: at },
        perModel: windows.perModel === undefined
            ? undefined
            : Object.fromEntries(Object.entries(windows.perModel).map(([key, window]) => [key, { ...window, source, observedAt: at }])),
        revisedAt: at,
    };
}

describe('composeAmbientLines: the quota line', () => {
    it('renders both windows with their reset stamps', () => {
        const self = ledger('conversation', { quota: QUOTA });
        expect(quotaJson(compose({ self })[0])).toEqual({
            anthropic: {
                quota_lookup: { status: 'unknown', error: 'quota_api_not_checked' },
                quota_values: { source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
                quotas:       [
                    { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
                    { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39, resets_at: '2026-09-10T17:00:00.000Z' },
                ],
            },
        });
    });

    it('omits the quota line entirely when no window is known', () => {
        expect(compose({ self: ledger('conversation'), other: ledger('perch') })).toEqual(['Perch: idle']);
    });

    it('omits the quota line when only per-model windows are known', () => {
        const self = ledger('conversation', { quota: quotaAt('poll', NOW, { perModel: { seven_day_opus: { utilization: 12 } } }) });

        expect(compose({ self })).toEqual([]);
    });

    it('renders a window with no reset stamp as a bare percentage', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 42 } }) });

        expect(compose({ self })[0]).toContain('"used_percent": 42');
    });

    it('labels a fallback window expired instead of showing old headroom', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 99, resetsAt: new Date(NOW.getTime() - 1) } }) });
        expect(compose({ self })[0]).toContain('"status": "expired"');
    });

    it('renders the weekly window alone when the five-hour window is unknown', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { sevenDay: { utilization: 61 } }) });

        const line = compose({ self })[0] ?? '';
        expect(line).toContain('"window": "1w"');
        expect(line).not.toContain('"window": "5h"');
    });

    it('preserves fractional utilization', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 42.5 }, sevenDay: { utilization: 61.4 } }) });

        const line = compose({ self })[0] ?? '';
        expect(line).toContain('"used_percent": 42.5');
        expect(line).toContain('"used_percent": 61.4');
    });

    it('labels poll-updated ledger values without calling them SDK observations', () => {
        const self = ledger('conversation', {
            quota: quotaAt('poll', NOW, { fiveHour: { utilization: 42 } }),
        });

        expect(quotaJson(compose({ self })[0])).toEqual({
            anthropic: {
                quota_lookup: { status: 'unknown', error: 'quota_api_not_checked' },
                quota_values: { source: 'session_ledger', last_update_source: 'quota_poller', age: 'unknown' },
                quotas:       [{ id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58 }],
            },
        });
    });

    it('labels ledger fallback provenance mixed when selected windows came from different last updates', () => {
        const self = ledger('conversation', {
            quota: quotaAt('headers', NOW, { fiveHour: { utilization: 42 } }),
        });
        const other = ledger('perch', {
            quota: quotaAt('poll', NOW, { sevenDay: { utilization: 61 } }),
        });

        expect(quotaJson(compose({ self, other })[1])).toEqual({
            anthropic: {
                quota_lookup: { status: 'unknown', error: 'quota_api_not_checked' },
                quota_values: { source: 'session_ledger', last_update_source: 'mixed', age: 'unknown' },
                quotas:       [
                    { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58 },
                    { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39 },
                ],
            },
        });
    });

    it('falls back to the other session\'s quota when this session has seen none', () => {
        const other = ledger('perch', { quota: QUOTA });

        const lines = compose({ other });
        expect(lines[0]).toBe('Perch: idle');
        expect(lines[1]).toContain('"used_percent": 42');
        expect(lines[1]).toContain('"used_percent": 61');
    });

    it('prefers this session\'s own reading of a window when the two ledgers are equally fresh', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 7 }, sevenDay: { utilization: 8 } }) });
        const other = ledger('perch', { quota: QUOTA });

        const line = compose({ self, other })[1] ?? '';
        expect(line).toContain('"used_percent": 7');
        expect(line).toContain('"used_percent": 8');
    });

    it('takes the other session\'s reading of a window when it is the newer of the two', () => {
        // rate_limit_event frames fold only into the emitting role's ledger, so a quiet
        // conversation can hold an arbitrarily old reading while perch's is current.
        const self = ledger('conversation', { quota: quotaAt('headers', TODAY_1402, { fiveHour: { utilization: 20 } }) });
        const other = ledger('perch', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 80 }, sevenDay: { utilization: 70 } }) });

        const line = compose({ self, other })[1] ?? '';
        expect(line).toContain('"used_percent": 80');
        expect(line).toContain('"used_percent": 70');
    });

    it('keeps this session\'s reading of a window the newer ledger does not carry at all', () => {
        // quotaWindowsFromFrame files only the window that tripped the emit when the frame
        // carries no unifiedWindows, so the newer ledger can legitimately know less.
        const self = ledger('conversation', { quota: quotaAt('headers', TODAY_1402, { sevenDay: { utilization: 61, resetsAt: THU_0900 } }) });
        const other = ledger('perch', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 80 } }) });

        const line = compose({ self, other })[1] ?? '';
        expect(line).toContain('"used_percent": 80');
        expect(line).toContain('"used_percent": 61');
        expect(line).toContain('"resets_at": "2026-09-10T17:00:00.000Z"');
    });

    it('keeps this session\'s reading of every window when it is the newer ledger', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 20 } }) });
        const other = ledger('perch', { quota: quotaAt('headers', TODAY_1402, { fiveHour: { utilization: 80 }, sevenDay: { utilization: 70 } }) });

        const line = compose({ self, other })[1] ?? '';
        expect(line).toContain('"used_percent": 20');
        expect(line).toContain('"used_percent": 70');
    });

    it('keeps a genuinely stale retained window from out-aging a fresher sibling in the same ledger — the AC-2 regression', () => {
        // self folded BOTH windows from a poll at TODAY_1402, then a headers frame at NOW that
        // named only fiveHour: sevenDay legitimately stays the T0 poll reading (it was never
        // retouched), it must NOT inherit NOW just because fiveHour, its sibling, did.
        const self = ledger('conversation', {
            quota: {
                fiveHour:  { utilization: 20, source: 'headers', observedAt: NOW },
                sevenDay:  { utilization: 8, source: 'poll', observedAt: TODAY_1402 },
                revisedAt: NOW,
            },
        });
        // other genuinely refreshed sevenDay in between (TODAY_1402 < THU_0900... use TODAY_1500,
        // which sits strictly between TODAY_1402 and NOW).
        const other = ledger('perch', { quota: quotaAt('headers', TODAY_1500, { sevenDay: { utilization: 70 } }) });

        const line = compose({ self, other })[1] ?? '';
        expect(line).toContain('"used_percent": 20');
        expect(line).toContain('"used_percent": 70');
        expect(line).not.toContain('"used_percent": 8');
    });

    it('appends the shared-subscription note when asked for it', () => {
        const self = ledger('conversation', { quota: QUOTA });

        expect(compose({ self, sharedQuotaNote: true })[0]).toContain('"note": "Anthropic quota is shared with Craig\'s own sessions."');
    });

    it('renders no note, and no quota line at all, when the note is asked for but nothing is known', () => {
        expect(compose({ sharedQuotaNote: true })).toEqual([]);
    });

    it('every rendered quota line starts with the exported prefix the caller keys the once-note off', () => {
        const self = ledger('conversation', { quota: QUOTA });

        expect(compose({ self })[0]?.startsWith(QUOTA_LINE_PREFIX)).toBe(true);
    });
});

function vendorSnapshot(usedPercent: number, reset = THU_0900): VendorSnapshot {
    return {
        generatedAt: NOW,
        expiresAt:   new Date(NOW.getTime() + 600_000),
        providers:   [{
            provider:    'codex', status:      'ok', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, errors:      [],
            quota:       {
                collectedAt: NOW, available:   true,
                quotas:      [{ id: 'weekly_primary', bucket: 'weekly_primary', kind: 'weekly', slot: 'primary', group: 'general', usedPercent, durationSeconds: 604_800, resetsAt: reset }],
                balances:    [], spendLimits: [],
            },
        }, {
            provider:    'deepseek', status:      'ok', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, errors:      [],
            quota:       {
                collectedAt: NOW, available:   true, quotas:      [], spendLimits: [],
                balances:    [{ kind: 'account_balance', currency: 'USD', amountUnit: 'currency', remaining: '9.35' }],
            },
        }],
    };
}

describe('composeAmbientLines: provider reports', () => {
    it('preserves quota id, slot, group, duration and reset while keeping money a balance', () => {
        const line = compose({ providerSnapshot: vendorSnapshot(35) })[0] ?? '';
        expect(line).toContain('"id": "weekly_primary"');
        expect(line).toContain('"group": "general"');
        expect(line).toContain('"window": "1w"');
        expect(line).toContain('"remaining_percent": 65');
        expect(line).toContain('"remaining": "9.35"');
    });

    it('shows burn only for comparable samples in the same reset window', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.providers[0].quota!.collectedAt = new Date(NOW.getTime() - 30 * 60_000);
        const prior = vendorSnapshot(25);
        prior.generatedAt = new Date(NOW.getTime() - 90 * 60_000);
        const priorCodex = prior.providers[0];
        priorCodex.quota!.collectedAt = prior.generatedAt;
        // A previous snapshot can use a different provider order; burn must match by provider id.
        prior.providers = [prior.providers[1], priorCodex];
        snapshot.previous = prior;
        expect(compose({ providerSnapshot: snapshot })[0]).toContain('"shared_burn_percent_per_hour": 10');

        priorCodex.quota!.quotas[0].resetsAt = new Date(THU_0900.getTime() - 1000);
        expect(compose({ providerSnapshot: snapshot })[0]).not.toContain('pp/h');
    });

    it('shows urgent burn above 100pp/h, but suppresses pace when reset identity is unknown', () => {
        const snapshot = vendorSnapshot(35);
        const prior = vendorSnapshot(25);
        prior.generatedAt = new Date(NOW.getTime() - 5 * 60_000);
        prior.providers[0].quota!.collectedAt = prior.generatedAt;
        snapshot.previous = prior;
        expect(compose({ providerSnapshot: snapshot })[0]).toContain('"shared_burn_percent_per_hour": 120');

        snapshot.providers[0].quota!.quotas[0].resetsAt = undefined;
        prior.providers[0].quota!.quotas[0].resetsAt = undefined;
        expect(compose({ providerSnapshot: snapshot })[0]).not.toContain('pp/h');
    });

    it('uses a fresh direct Claude fallback without hiding stale Codex and DeepSeek state', () => {
        const snapshot = vendorSnapshot(35);
        for(const provider of snapshot.providers) {
            provider.freshness.stale = true;
        }
        snapshot.generatedAt = NOW;
        snapshot.anthropicFallback = { collectedAt: NOW, expiresAt: new Date(NOW.getTime() + 60_000), windows: { fiveHour: { utilization: 42 } } };
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 17 } }) });
        const line = compose({ self, providerSnapshot: snapshot })[0] ?? '';
        expect(line).toContain('"source": "direct_anthropic"');
        expect(line).toContain('"used_percent": 42');
        expect(line.match(/"status": "unknown"/g)).toHaveLength(2);
    });

    it('uses SDK ledger quota without exposing the deliberately skipped Anthropic lookup', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.providers = [{
            provider:    'anthropic', status:      'partial', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, quota:       undefined,
            errors:      [{ section: 'quota', code: 'http_429', retryAt: TODAY_1500 }],
        }, ...snapshot.providers];
        const data = quotaJson(compose({
            self: ledger('conversation', { quota: QUOTA }), providerSnapshot: snapshot, anthropicQuotaSource: 'sdk',
        })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [
                { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
                { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39, resets_at: '2026-09-10T17:00:00.000Z' },
            ],
        });
        expect(Object.keys(data)).toEqual(['codex', 'deepseek', 'anthropic']);
    });

    it('adds SDK ledger values when an otherwise mixed provider report omits Anthropic', () => {
        const data = quotaJson(compose({
            self: ledger('conversation', { quota: QUOTA }), providerSnapshot: vendorSnapshot(35), anthropicQuotaSource: 'sdk',
        })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [
                { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
                { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39, resets_at: '2026-09-10T17:00:00.000Z' },
            ],
        });
        expect(Object.keys(data)).toEqual(['codex', 'deepseek', 'anthropic']);
    });

    it('keeps a fresh Anthropic provider observation authoritative over the SDK ledger', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.providers = [{
            provider:    'anthropic', status:      'ok', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, errors:      [],
            quota:       {
                collectedAt: NOW,
                available:   true,
                balances:    [],
                spendLimits: [],
                quotas:      [{ id: 'provider_five_hour', bucket: 'five_hour', kind: 'session', usedPercent: 17, durationSeconds: 18_000, resetsAt: TODAY_1500 }],
            },
        }, ...snapshot.providers];
        const data = quotaJson(compose({ self: ledger('conversation', { quota: QUOTA }), providerSnapshot: snapshot })[0]);

        expect(data.anthropic).toEqual({
            quota_lookup: { status: 'ok', last_attempt_at: '2026-09-09T22:07:00.000Z' },
            observed_at:  '2026-09-09T22:07:00.000Z',
            quotas:       [{
                id: 'provider_five_hour', window: '5h', used_percent: 17, remaining_percent: 83, resets_at: '2026-09-09T23:00:00.000Z',
            }],
        });
    });

    it('does not present a poll-updated ledger as an SDK fallback', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.providers = [{
            provider:    'anthropic', status:      'error', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, errors:      [], quota:       undefined,
        }, ...snapshot.providers];
        const data = quotaJson(compose({
            self:                 ledger('conversation', { quota: pollQuota(QUOTA) }), providerSnapshot:     snapshot,
            anthropicQuotaSource: 'sdk',
        })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' },
        });
    });

    it('surfaces a headers-sourced window in SDK-only mode even when this SAME session\'s other window is poll-sourced — the AC-4 regression', () => {
        // Before this issue's fix, a whole LedgerQuota shared one `source`, so a ledger with one
        // poll-sourced window nulled the entire SDK-only render. Now each window is filtered on
        // its OWN provenance: fiveHour (headers) must still render even though sevenDay (poll)
        // does not.
        const self = ledger('conversation', {
            quota: {
                fiveHour:  { utilization: 42, resetsAt: TODAY_1500, source: 'headers', observedAt: NOW },
                sevenDay:  { utilization: 61, resetsAt: THU_0900, source: 'poll', observedAt: NOW },
                revisedAt: NOW,
            },
        });
        const data = quotaJson(compose({ self, anthropicQuotaSource: 'sdk' })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [
                { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
            ],
        });
    });

    it('labels an SDK fallback window expired at its reset boundary', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.providers = [{
            provider:    'anthropic', status:      'error', lastAttempt: NOW,
            freshness:   { cached: false, stale: false, ageSeconds: 0 }, errors:      [], quota:       undefined,
        }, ...snapshot.providers];
        const self = ledger('conversation', {
            quota: quotaAt('headers', NOW, { fiveHour: { utilization: 99, resetsAt: NOW } }),
        });
        const data = quotaJson(compose({ self, providerSnapshot: snapshot, anthropicQuotaSource: 'sdk' })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [{ id: 'five_hour', window: '5h', status: 'expired' }],
        });
    });

    it('reports missing SDK quota explicitly when other providers are present', () => {
        const data = quotaJson(compose({
            providerSnapshot: vendorSnapshot(35), anthropicQuotaSource: 'sdk', sharedQuotaNote: true,
        })[0]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' },
        });
        expect(Object.keys(data)).toEqual(['codex', 'deepseek', 'anthropic', 'note']);
        expect(data.note).toBe('Subscription quotas are shared; provider balances are separate.');
    });

    it('uses SDK-only policy without a provider snapshot and rejects poll-last values', () => {
        const valid = quotaJson(compose({
            self: ledger('conversation', { quota: QUOTA }), anthropicQuotaSource: 'sdk', sharedQuotaNote: true,
        })[0]);
        const missing = quotaJson(compose({
            self: ledger('conversation', { quota: pollQuota(QUOTA) }), anthropicQuotaSource: 'sdk',
        })[0]);

        expect(valid).toEqual({
            anthropic: {
                quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
                quotas:       [
                    { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
                    { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39, resets_at: '2026-09-10T17:00:00.000Z' },
                ],
            },
            note: 'Anthropic quota is shared with Craig\'s own sessions.',
        });
        expect(missing).toEqual({
            anthropic: { quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' } },
        });
    });

    it('uses only SDK-updated quota from the other session', () => {
        const fromSdk = quotaJson(compose({
            other: ledger('perch', { quota: QUOTA }), anthropicQuotaSource: 'sdk',
        })[1]);
        const fromPoll = quotaJson(compose({
            other: ledger('perch', { quota: pollQuota(QUOTA) }), anthropicQuotaSource: 'sdk',
        })[1]);

        expect(fromSdk.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [
                { id: 'five_hour', window: '5h', used_percent: 42, remaining_percent: 58, resets_at: '2026-09-09T23:00:00.000Z' },
                { id: 'seven_day', window: '1w', used_percent: 61, remaining_percent: 39, resets_at: '2026-09-10T17:00:00.000Z' },
            ],
        });
        expect(fromPoll).toEqual({
            anthropic: { quota_values: { status: 'unknown', reason: 'no_sdk_quota_reading' } },
        });
    });

    it('prefers this session\'s window over the other session\'s on an observedAt tie in SDK-only mode', () => {
        const self = ledger('conversation', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 10 } }) });
        const other = ledger('perch', { quota: quotaAt('headers', NOW, { fiveHour: { utilization: 20 } }) });

        const data = quotaJson(compose({ self, other, anthropicQuotaSource: 'sdk' })[1]);

        expect(data.anthropic).toEqual({
            quota_values: { status: 'ok', source: 'session_ledger', last_update_source: 'sdk_rate_limit_event', age: 'unknown' },
            quotas:       [{ id: 'five_hour', window: '5h', used_percent: 10, remaining_percent: 90 }],
        });
    });

    it('does not render an expired report as fresh capacity', () => {
        const snapshot = vendorSnapshot(35);
        snapshot.expiresAt = new Date(NOW.getTime() - 1);
        const line = compose({ providerSnapshot: snapshot })[0] ?? '';
        expect(line).toContain('"status": "unknown"');
        expect(line).toContain('"report_expired_at": "2026-09-09T22:06:59.999Z"');
    });
});

describe('withAmbientLines', () => {
    it('returns the header unchanged when there are no lines', () => {
        expect(withAmbientLines('## Current Time\n- UTC: now', [])).toBe('## Current Time\n- UTC: now');
    });

    it('appends each line as one more bullet under the header', () => {
        expect(withAmbientLines('## Current Time\n- UTC: now', ['Perch: idle', 'Quota: 5-hour 42% used']))
            .toBe('## Current Time\n- UTC: now\n- Perch: idle\n- Quota: 5-hour 42% used');
    });
});

it('marks a direct-fallback seven-day quota expired at the render-time reset boundary, even when it was collected earlier', () => {
    const snapshot = vendorSnapshot(35);
    snapshot.anthropicFallback = {
        collectedAt: new Date(NOW.getTime() - 60_000),
        expiresAt:   new Date(NOW.getTime() + 60_000),
        windows:     { sevenDay: { utilization: 61, resetsAt: NOW } },
    };
    const data = quotaJson(compose({ providerSnapshot: snapshot })[0]);

    expect(data.anthropic).toEqual({
        quota_lookup: { status: 'ok', last_attempt_at: '2026-09-09T22:06:00.000Z', source: 'direct_anthropic' },
        observed_at:  '2026-09-09T22:06:00.000Z',
        quotas:       [{ id: 'seven_day', window: '1w', status: 'expired' }],
    });
});

it('marks a direct-fallback quota expired at the render-time reset boundary, even when it was collected earlier', () => {
    const snapshot = vendorSnapshot(35);
    snapshot.anthropicFallback = {
        collectedAt: new Date(NOW.getTime() - 60_000),
        expiresAt:   new Date(NOW.getTime() + 60_000),
        windows:     { fiveHour: { utilization: 42, resetsAt: NOW } },
    };
    const data = quotaJson(compose({ providerSnapshot: snapshot })[0]);

    expect(data.anthropic).toEqual({
        quota_lookup: { status: 'ok', last_attempt_at: '2026-09-09T22:06:00.000Z', source: 'direct_anthropic' },
        observed_at:  '2026-09-09T22:06:00.000Z',
        quotas:       [{ id: 'five_hour', window: '5h', status: 'expired' }],
    });
});

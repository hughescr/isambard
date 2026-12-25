import { describe, expect, it, jest } from 'bun:test';
import { DEFAULT_VENDOR_REPORT_URL, fetchVendorSnapshot, parseVendorSnapshot } from '@/integrations/utraque/provider-capacity';
import type { QuotaFetch } from '@/utils';

describe('utraque provider capacity adapter', () => {
    const generatedAt = '2026-09-11T20:00:01Z';
    const report = (overrides: Record<string, unknown> = {}) => ({
        schema_version: 2,
        generated_at:   generatedAt,
        providers:      [{
            provider:         'anthropic',
            status:           'ok',
            last_attempt:     generatedAt,
            source_freshness: { cached: false, stale: false, age_seconds: 0 },
            errors:           [],
            quota:            { collected_at: generatedAt, quotas:       [
                { id: 'session', bucket: 'session', kind: 'session', used_percent: 31.5, unit: 'percent_0_100' },
            ] },
            ...overrides,
        }],
    });

    it('uses the documented local report endpoint and fails closed on all other schema versions', () => {
        expect(DEFAULT_VENDOR_REPORT_URL).toBe('http://127.0.0.1:8317/utraque/providers/v2');
        expect(parseVendorSnapshot(report())?.providers[0]?.quota?.quotas[0]?.usedPercent).toBe(31.5);
        expect(parseVendorSnapshot({ ...report(), schema_version: 1 })).toBeUndefined();
        expect(parseVendorSnapshot({ ...report(), schema_version: 3 })).toBeUndefined();
        expect(parseVendorSnapshot({ ...report(), schema_version: '2' })).toBeUndefined();
    });

    it('preserves scoped quota identities and monetary balances without projecting away provider details', () => {
        const parsed = parseVendorSnapshot(report({ quota: {
            collected_at: generatedAt,
            quotas:       [{ id:               'weekly_scoped:model=opus', bucket:           'weekly_scoped', kind:             'weekly_scoped', used_percent:     5,
                unit:             'percent_0_100', duration_seconds: 604_800, active:           false, scope:            { model: { id: 'opus', display_name: 'Opus' } } },
            { id: 'weekly_scoped:surface=cli', bucket: 'weekly_scoped', kind: 'weekly_scoped', used_percent: 6, unit: 'percent_0_100', scope: { surface: { id: 'cli' } } }],
            balances:     [{ kind: 'workspace_credits', limit_id: 'codex', remaining: '0', amount_unit: 'credits', available: false }],
            spend_limits: [{ limit_id: 'codex', reached: false }],
        } }));
        expect(parsed?.providers[0]?.quota).toMatchObject({
            quotas: [
                { id: 'weekly_scoped:model=opus', durationSeconds: 604_800, active: false, scope: { model: { id: 'opus', displayName: 'Opus' } } },
                { id: 'weekly_scoped:surface=cli', scope: { surface: { id: 'cli' } } },
            ],
            balances:    [{ kind: 'workspace_credits', limitId: 'codex', remaining: '0', amountUnit: 'credits', available: false }],
            spendLimits: [{ limitId: 'codex', reached: false }],
        });
    });

    it('rejects malformed provider metadata and out-of-range or non-percent quota rows independently', () => {
        expect(parseVendorSnapshot(report({ provider: '' }))).toBeUndefined();
        expect(parseVendorSnapshot(report({ last_attempt: '2026-09-11T20:00:02Z' }))).toBeUndefined();
        expect(parseVendorSnapshot(report({ source_freshness: { cached: false, stale: false, age_seconds: -1 } }))).toBeUndefined();
        const parsed = parseVendorSnapshot(report({ quota: { collected_at: generatedAt, quotas:       [
            { id: 'empty', bucket: 'session', kind: 'session', used_percent: 0, unit: 'percent_0_100' },
            { id: 'full', bucket: 'session', kind: 'session', used_percent: 100, unit: 'percent_0_100' },
            { id: 'negative', bucket: 'session', kind: 'session', used_percent: -1, unit: 'percent_0_100' },
            { id: 'fraction', bucket: 'session', kind: 'session', used_percent: 0.5, unit: 'fraction_0_1' },
        ] } }));
        expect(parsed?.providers[0]?.quota?.quotas.map(quota => [quota.id, quota.usedPercent])).toEqual([['empty', 0], ['full', 100]]);
    });

    describe('usage history, reference prices and balances', () => {
        const earlier = '2026-09-11T19:00:00Z';
        const latest = '2026-09-11T20:00:00Z';
        const tokens = (input: number, rest = 0) => ({
            input_tokens: input, output_tokens: rest, cache_creation_tokens: 0, cache_read_tokens: 0,
        });
        const block = (overrides: Record<string, unknown> = {}) => ({
            start_time:     '2026-09-11T18:00:00Z',
            end_time:       '2026-09-11T18:30:00Z',
            is_active:      false,
            is_gap:         false,
            mixed_provider: false,
            models:         [{ model: 'claude-x', provider: 'anthropic' }],
            ...tokens(1),
            cost_status:    'not_available',
            ...overrides,
        });
        const history = (overrides: Record<string, unknown> = {}) => ({
            collector:   'ccusage',
            coverage:    'local_only',
            cost_basis:  'calculated_api_reference_usd',
            started_at:  earlier,
            finished_at: latest,
            seven_days:  {
                since:  '2026-09-04T20:00:00Z',
                until:  '2026-09-10T20:00:00Z',
                models: [{ model: 'claude-x', provider: 'anthropic', ...tokens(2), cost_status: 'available', cost_usd: 1.5 }],
            },
            blocks: [block()],
            ...overrides,
        });
        const historyOf = (value: unknown) => parseVendorSnapshot(report({ history: value }))?.providers[0]?.history;
        const priceBook = (overrides: Record<string, unknown> = {}) => ({
            catalog:     'models.dev',
            unit:        'usd_per_million_tokens',
            observed_at: latest,
            models:      [{ model: 'claude-x', input: 3, output: 15, eligible: true }],
            ...overrides,
        });
        const pricesOf = (value: unknown) => parseVendorSnapshot(report({ reference_prices: value }))?.providers[0]?.prices;

        it('parses a well-formed history with every block field in its own slot', () => {
            const parsed = historyOf(history({ blocks: [
                block({ is_active: true, is_gap: false, mixed_provider: false }),
                block({ is_active: false, is_gap: true, mixed_provider: false }),
                block({ is_active: false, is_gap: false, mixed_provider: true }),
            ] }));
            expect(parsed?.recentTokens).toEqual({ inputTokens: 2, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 2 });
            expect(parsed?.recentModels).toEqual([{ model: 'claude-x', tokens: { inputTokens: 2, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 2 }, costUsd: 1.5 }]);
            expect(parsed?.blocks.map(entry => [entry.active, entry.gap, entry.mixedVendor])).toEqual([
                [true, false, false], [false, true, false], [false, false, true],
            ]);
        });

        it('checks history timestamps against the report time rather than the provider attempt time', () => {
            // last_attempt is earlier than finished_at and observed_at, yet both are still before generated_at
            const lateAttempt = { last_attempt: earlier };
            expect(historyOf(history())).toBeDefined();
            expect(parseVendorSnapshot(report({ ...lateAttempt, history: history() }))?.providers[0]?.history?.finishedAt)
                .toEqual(new Date(latest));
            expect(parseVendorSnapshot(report({ ...lateAttempt, reference_prices: priceBook() }))?.providers[0]?.prices?.observedAt)
                .toEqual(new Date(latest));
            expect(historyOf(history({ finished_at: '2026-09-11T20:00:02Z' }))).toBeUndefined();
            expect(pricesOf(priceBook({ observed_at: '2026-09-11T20:00:02Z' }))).toBeUndefined();
        });

        it.each([
            ['the largest safe integer', tokens(Number.MAX_SAFE_INTEGER), true],
            ['an integer one past the safe range', tokens(Number.MAX_SAFE_INTEGER + 1), false],
            ['fractions that add up to a whole number', tokens(0.5, 0.5), false],
            ['a negative count balanced by a positive one', tokens(-1, 1), false],
            ['zero', tokens(0), true],
        ])('accepts a token count only when it is a non-negative safe integer: %s', (_name, counts, accepted) => {
            expect(historyOf(history({ blocks: [block(counts)] })) !== undefined).toBe(accepted);
        });

        it.each([
            ['a fraction', 1.5],
            ['a negative integer', -4],
            ['an integer beyond the safe range', Number.MAX_SAFE_INTEGER + 1],
        ])('treats a malformed total_tokens as absent rather than as a mismatch: %s', (_name, reported) => {
            // Current behaviour: tokenCount() maps an invalid total_tokens to undefined, which the
            // total check reads as "not reported"; only a well-formed total can contradict the sum.
            expect(historyOf(history({ blocks: [block({ ...tokens(1, 2), total_tokens: reported })] }))?.blocks[0]?.tokens.totalTokens).toBe(3);
        });

        it('rejects a block whose token total leaves the safe integer range', () => {
            expect(historyOf(history({ blocks: [block(tokens(Number.MAX_SAFE_INTEGER, 0))] }))).toBeDefined();
            expect(historyOf(history({ blocks: [block(tokens(Number.MAX_SAFE_INTEGER, 1))] }))).toBeUndefined();
        });

        it('rejects a recent-model aggregate that leaves the safe integer range', () => {
            const model = (count: number) => ({ model: 'claude-x', provider: 'anthropic', ...tokens(count), cost_status: 'not_available' });
            const since = '2026-09-04T20:00:00Z';
            const until = '2026-09-10T20:00:00Z';
            expect(historyOf(history({ seven_days: { since, until, models: [model(Number.MAX_SAFE_INTEGER)] } }))).toBeDefined();
            expect(historyOf(history({ seven_days: { since, until, models: [model(Number.MAX_SAFE_INTEGER), model(1)] } }))).toBeUndefined();
        });

        it('rejects a reported total that disagrees with the component sum and keeps one that agrees', () => {
            expect(historyOf(history({ blocks: [block({ ...tokens(1, 2), total_tokens: 3 })] }))?.blocks[0]?.tokens.totalTokens).toBe(3);
            expect(historyOf(history({ blocks: [block({ ...tokens(1, 2), total_tokens: 4 })] }))).toBeUndefined();
        });

        it('drops the balance entries that have no kind but keeps the rest', () => {
            const balances = [{ remaining: '3' }, 'not a record', { kind: 'credits', remaining: '4' }];
            const parsed = parseVendorSnapshot(report({ quota: { collected_at: generatedAt, balances } }));
            expect(parsed?.providers[0]?.quota?.balances).toEqual([
                { kind: 'credits', limitId: undefined, currency: undefined, amountUnit: undefined, remaining: '4', available: undefined, unlimited: undefined },
            ]);
        });
    });

    it('distinguishes invalid schema and non-OK response', async () => {
        const signal = new AbortController().signal;
        const fetch = jest.fn<QuotaFetch>(async () => ({ ok: true, status: 200, json: async () => ({ schema_version: 1 }) }));
        expect(await fetchVendorSnapshot(fetch, 'http://localhost/report', signal, { 'X-Utraque-Token': 'secret' })).toEqual({ kind: 'invalid-schema' });
        expect(fetch).toHaveBeenCalledWith('http://localhost/report', { signal, headers: { 'X-Utraque-Token': 'secret' } });
        fetch.mockImplementation(async () => ({ ok: false, status: 499, json: async () => ({}) }));
        expect(await fetchVendorSnapshot(fetch, 'http://localhost/report', signal, {})).toEqual({ kind: 'http-error', status: 499 });
    });
    it('judges success by the ok flag, not by the literal status 200', async () => {
        const signal = new AbortController().signal;
        expect(await fetchVendorSnapshot(async () => ({ ok: true, status: 203, json: async () => report() }), 'x', signal, {}))
            .toMatchObject({ kind: 'valid', snapshot: { providers: [{ provider: 'anthropic' }] } });
        expect(await fetchVendorSnapshot(async () => ({ ok: false, status: 200, json: async () => report() }), 'x', signal, {}))
            .toEqual({ kind: 'http-error', status: 200 });
    });
    it('propagates fetch and JSON failures unchanged', async () => {
        const error = new Error('body');
        const signal = new AbortController().signal;
        await expect(fetchVendorSnapshot(async () => {
            throw error;
        }, 'x', signal, {})).rejects.toBe(error);
        await expect(fetchVendorSnapshot(async () => ({ ok:     true, status: 200, json:   async () => {
            throw error;
        } }), 'x', signal, {})).rejects.toBe(error);
    });
});

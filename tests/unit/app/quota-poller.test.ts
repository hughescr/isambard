import { describe, expect, it, jest, type Mock } from 'bun:test';
import type { Logger } from '@hughescr/logger';
import { flushMicrotasks } from '../../helpers/event-loop';
import { FakeClock } from '../../helpers/fake-clock';
import { DEFAULT_QUOTA_REQUEST_TIMEOUT_MS, DEFAULT_QUOTA_RESULT_DEBOUNCE_MS, type CreateQuotaPollerParams, createQuotaPoller } from '@/app/quota-poller';
import { DEFAULT_VENDOR_REPORT_URL, parseVendorSnapshot } from '@/integrations/utraque/provider-capacity';
import type { QuotaFetch, QuotaFetchResponse } from '@/utils/http-fetch';

const RESET = '2026-09-11T22:00:00Z';
const GENERATED = '2026-09-11T20:00:01Z';

function providerReport(overrides: Record<string, unknown> = {}) {
    return {
        schema_version: 2,
        generated_at:   GENERATED,
        providers:      [{
            provider:         'anthropic',
            status:           'ok',
            last_attempt:     GENERATED,
            source_freshness: { cached: false, stale: false, age_seconds: 0 },
            errors:           [],
            quota:            {
                collected_at: GENERATED,
                quotas:       [
                    { id: 'session', bucket: 'session', kind: 'session', group: 'session', used_percent: 31.5, unit: 'percent_0_100', duration_seconds: 18_000, resets_at: RESET },
                    { id: 'weekly_all', bucket: 'weekly_all', kind: 'weekly', group: 'weekly', used_percent: 35, unit: 'percent_0_100', duration_seconds: 604_800, resets_at: RESET },
                    { id: 'weekly_scoped:model=opus', bucket: 'weekly_scoped', kind: 'weekly_scoped', group: 'weekly', used_percent: 5, unit: 'percent_0_100', scope: { model: { id: 'opus', display_name: 'Opus' } } },
                ],
            },
            ...overrides,
        }],
    };
}

/** The live Codex `quota` section shape (schema 2): a slotted window, workspace credits and a reached-only spend limit. */
function codexQuota(overrides: Record<string, unknown> = {}) {
    return {
        collected_at: GENERATED,
        quotas:       [{
            id:               'codex:primary', bucket:           'codex', kind:             'session', slot:             'primary', used_percent:     17, unit:             'percent_0_100',
            duration_seconds: 604_800, resets_at:        RESET, plan:             { type: 'pro' },
        }],
        balances:     [{ kind: 'workspace_credits', limit_id: 'codex', amount_unit: 'credits', remaining: '0', available: false, unlimited: false }],
        spend_limits: [{ limit_id: 'codex', reached: false }],
        plan:         { type: 'pro' },
        ...overrides,
    };
}

function historyReport(provider = 'anthropic') {
    let model = 'deepseek-flash';
    if(provider === 'anthropic') {
        model = 'claude-sonnet-5';
    } else if(provider === 'codex') {
        model = 'gpt-5.6-luna';
    }
    return {
        collector:   'ccusage', coverage:    'local_only', cost_basis:  'calculated_api_reference_usd',
        started_at:  '2026-09-11T20:00:00Z', finished_at: GENERATED,
        seven_days:  {
            since:  '2026-09-05T00:00:00Z', until:  '2026-09-11T00:00:00Z',
            models: [{
                log_source:            'claude', model, provider,
                input_tokens:          100, output_tokens:         200, cache_creation_tokens: 300, cache_read_tokens:     400,
                total_tokens:          1000, cost_usd:              0.003, cost_status:           'available',
            }],
        },
        blocks: [{
            id:                    'current', source:                'claude', start_time:            '2026-09-11T17:00:00Z', end_time:              RESET,
            actual_end_time:       GENERATED, is_active:             true, is_gap:                false, mixed_provider:        false, entries:               1,
            input_tokens:          10, output_tokens:         20, cache_creation_tokens: 30, cache_read_tokens:     40,
            total_tokens:          100, cost_usd:              0.0003, cost_status:           'available',
            models:                [{ model, provider }],
        }],
    };
}

function referencePrices(model = 'claude-haiku-4-5-20251001') {
    return {
        catalog:     'models.dev', observed_at: GENERATED, unit:        'usd_per_million_tokens', assumptions: ['base_tier', 'cache_write_5m'],
        models:      [{ model, input: 1, output: 5, cache_read: 0.1, cache_write: 1.25, eligible: true }],
    };
}

function ok(body: unknown): QuotaFetchResponse {
    return { ok: true, status: 200, json: async () => body };
}

interface Harness {
    clock:  FakeClock
    fetch:  Mock<QuotaFetch>
    logger: { debug: Mock<Logger['debug']> }
    poller: ReturnType<typeof createQuotaPoller>
}

function harness(overrides: Partial<CreateQuotaPollerParams> = {}): Harness {
    const clock = overrides.clock instanceof FakeClock ? overrides.clock : new FakeClock(Date.parse(GENERATED));
    const fetch = jest.fn<QuotaFetch>(overrides.fetch ?? (async () => ok(providerReport())));
    const logger = { debug: jest.fn<Logger['debug']>() };
    const poller = createQuotaPoller({ ...overrides, clock, fetch, logger });
    return { clock, fetch, logger, poller };
}

describe('provider report parsing', () => {
    it('keeps the documented result debounce and request timeout defaults exact', () => {
        expect(DEFAULT_QUOTA_RESULT_DEBOUNCE_MS).toBe(30_000);
        expect(DEFAULT_QUOTA_REQUEST_TIMEOUT_MS).toBe(100_000);
    });

    it('preserves quota identifiers, scopes, durations, freshness and monetary balances', () => {
        const body = providerReport({
            source_freshness: { cached: true, stale: false, age_seconds: 12 },
            quota:            {
                collected_at: GENERATED,
                quotas:       [{ id: 'weekly_scoped:model=opus:surface=cli', bucket: 'weekly_scoped', kind: 'weekly_scoped', group: 'weekly', slot: 'secondary', used_percent: 5, unit: 'percent_0_100', duration_seconds: 604_800, scope: { model: { id: 'opus', display_name: 'Opus' }, surface: { id: 'cli' } } }],
                balances:     [{ kind: 'account_balance', currency: 'USD', amount_unit: 'currency', remaining: '9.35', parts: [{ name: 'topped_up', amount: '9.35' }] }],
                spend_limits: [{ limit_id: 'codex', reached: false }],
            },
        });

        const snapshot = parseVendorSnapshot(body);

        expect(snapshot?.providers[0]).toMatchObject({
            freshness: { cached: true, stale: false, ageSeconds: 12 },
            quota:     {
                quotas:      [{ id: 'weekly_scoped:model=opus:surface=cli', bucket: 'weekly_scoped', kind: 'weekly_scoped', group: 'weekly', slot: 'secondary', durationSeconds: 604_800, scope: { model: { id: 'opus', displayName: 'Opus' }, surface: { id: 'cli' } } }],
                balances:    [{ kind: 'account_balance', currency: 'USD', amountUnit: 'currency', remaining: '9.35' }],
                spendLimits: [{ limitId: 'codex', reached: false }],
            },
        });
    });

    it('parses the live Codex quota section: slotted window, workspace credits by limit id, and a reached-only spend limit', () => {
        const snapshot = parseVendorSnapshot(providerReport({ provider: 'codex', quota: codexQuota() }));

        expect(snapshot?.providers[0]?.quota).toEqual({
            collectedAt: new Date(GENERATED),
            available:   undefined,
            quotas:      [{
                id:              'codex:primary', bucket:          'codex', kind:            'session', slot:            'primary', usedPercent:     17,
                name:            undefined, group:           undefined, durationSeconds: 604_800, resetsAt:        new Date(RESET), active:          undefined, scope:           undefined,
            }],
            balances: [{
                kind: 'workspace_credits', limitId: 'codex', currency: undefined, amountUnit: 'credits', remaining: '0', available: false, unlimited: false,
            }],
            spendLimits: [{
                limitId:     'codex', reached:     false, enabled:     undefined, limit:       undefined, used:        undefined, amountUnit:  undefined,
                currency:    undefined, usedPercent: undefined, resetsAt:    undefined,
            }],
        });
    });

    it('parses a full Codex spend limit and an Anthropic extra-usage row that has no limit id', () => {
        const codex = parseVendorSnapshot(providerReport({ provider: 'codex', quota:    codexQuota({ spend_limits: [{
            limit_id: 'codex', limit: '50.00', used: '12.25', amount_unit: 'provider_units', used_percent: 24.5, unit: 'percent_0_100', resets_at: RESET, reached: false,
        }] }) }));
        const anthropic = parseVendorSnapshot(providerReport({ quota: { collected_at: GENERATED, spend_limits: [{
            enabled: true, limit: '100.00', used: '3.50', amount_unit: 'provider_units', currency: 'USD', used_percent: 3.5, unit: 'percent_0_100',
        }] } }));

        expect(codex?.providers[0]?.quota?.spendLimits).toEqual([{
            limitId:     'codex', enabled:     undefined, limit:       '50.00', used:        '12.25', amountUnit:  'provider_units', currency:    undefined,
            usedPercent: 24.5, resetsAt:    new Date(RESET), reached:     false,
        }]);
        expect(anthropic?.providers[0]?.quota?.spendLimits).toEqual([{
            limitId:     undefined, enabled:     true, limit:       '100.00', used:        '3.50', amountUnit:  'provider_units', currency:    'USD',
            usedPercent: 3.5, resetsAt:    undefined, reached:     undefined,
        }]);
    });

    it('keeps a spend limit row while dropping an unusable used_percent and non-object rows', () => {
        const snapshot = parseVendorSnapshot(providerReport({ quota: { collected_at: GENERATED, spend_limits: [
            { limit_id: 'fraction', used_percent: 0.5, unit: 'fraction_0_1' },
            { limit_id: 'unitless', used_percent: 50 },
            { limit_id: 'over', used_percent: 100.01, unit: 'percent_0_100' },
            { limit_id: 'negative', used_percent: -0.01, unit: 'percent_0_100' },
            { limit_id: 'full', used_percent: 100, unit: 'percent_0_100' },
            { limit_id: 'empty', used_percent: 0, unit: 'percent_0_100' },
            null, 'reached', 42,
        ] } }));

        expect(snapshot?.providers[0]?.quota?.spendLimits.map(limit => [limit.limitId, limit.usedPercent])).toEqual([
            ['fraction', undefined], ['unitless', undefined], ['over', undefined], ['negative', undefined], ['full', 100], ['empty', 0],
        ]);
    });

    it('drops a quota row that lacks a bucket or carries a kind outside the closed vocabulary', () => {
        const snapshot = parseVendorSnapshot(providerReport({ quota: { collected_at: GENERATED, quotas:       [
            { id: 'no-bucket', kind: 'session', used_percent: 1, unit: 'percent_0_100' },
            { id: 'empty-bucket', bucket: '', kind: 'session', used_percent: 2, unit: 'percent_0_100' },
            { id: 'no-kind', bucket: 'five_hour', used_percent: 3, unit: 'percent_0_100' },
            { id: 'v1-kind', bucket: 'weekly_all', kind: 'weekly_all', used_percent: 4, unit: 'percent_0_100' },
            { id: 'spend-control', bucket: 'codex', kind: 'spend_control', used_percent: 5, unit: 'percent_0_100' },
            { id: 'other', bucket: 'cinder_cove', kind: 'other', used_percent: 6, unit: 'percent_0_100' },
            { id: 'scoped', bucket: 'weekly_scoped', kind: 'weekly_scoped', used_percent: 7, unit: 'percent_0_100' },
        ] } }));

        expect(snapshot?.providers[0]?.quota?.quotas.map(quota => [quota.id, quota.bucket, quota.kind])).toEqual([
            ['other', 'cinder_cove', 'other'], ['scoped', 'weekly_scoped', 'weekly_scoped'],
        ]);
    });

    it('takes a quota display name from its own field rather than borrowing the identifier', () => {
        const body = providerReport({ quota: {
            collected_at: GENERATED,
            quotas:       [{ id: 'session', bucket: 'session', kind: 'session', group: 'session', used_percent: 31.5, unit: 'percent_0_100', name: 'Claude session' }],
        } });

        expect(parseVendorSnapshot(body)?.providers[0]?.quota?.quotas[0]).toMatchObject({
            id:   'session',
            name: 'Claude session',
        });
    });

    it('parses compact history inputs and models.dev reference prices from the report contract', () => {
        const snapshot = parseVendorSnapshot(providerReport({
            history: historyReport(), reference_prices: referencePrices(),
        }));

        expect(snapshot?.providers[0]?.history).toMatchObject({
            collector:    'ccusage', coverage:     'local_only', costBasis:    'calculated_api_reference_usd', recentDays:   7,
            recentTokens: { inputTokens: 100, outputTokens: 200, cacheCreationTokens: 300, cacheReadTokens: 400, totalTokens: 1000 },
            recentModels: [{ model: 'claude-sonnet-5', costUsd: 0.003 }],
            blocks:       [{ active: true, gap: false, mixedVendor: false, costUsd: 0.0003, modelVendors: ['anthropic'] }],
        });
        expect(snapshot?.providers[0]?.prices).toEqual({
            catalog:     'models.dev', observedAt:  new Date(GENERATED), stale:       false, unit:        'usd_per_million_tokens',
            assumptions: ['base_tier', 'cache_write_5m'],
            models:      [{ model: 'claude-haiku-4-5-20251001', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, eligible: true }],
        });
    });

    it('preserves source order across history models, block identities, blocks, and reference prices', () => {
        const history = historyReport();
        history.seven_days.models.push({
            ...history.seven_days.models[0], model: 'claude-opus-5', input_tokens: 101, total_tokens: 1001,
        });
        history.blocks[0].mixed_provider = true;
        history.blocks[0].models.push({ model: 'claude-opus-5', provider: 'codex' });
        history.blocks.push({
            ...history.blocks[0],
            id:         'next',
            start_time: '2026-09-11T18:00:00Z',
            models:     [{ model: 'claude-haiku-5', provider: 'anthropic' }],
        });
        const prices = referencePrices();
        prices.models.push({ ...prices.models[0], model: 'claude-opus-5', input: 2 });

        const parsed = parseVendorSnapshot(providerReport({ history, reference_prices: prices }))?.providers[0];

        expect(parsed?.history?.recentModels.map(model => model.model)).toEqual(['claude-sonnet-5', 'claude-opus-5']);
        expect(parsed?.history?.blocks.map(block => block.modelNames)).toEqual([
            ['claude-sonnet-5', 'claude-opus-5'],
            ['claude-haiku-5'],
        ]);
        expect(parsed?.history?.blocks[0]?.modelVendors).toEqual(['anthropic', 'codex']);
        expect(parsed?.prices?.models.map(model => model.model)).toEqual(['claude-haiku-4-5-20251001', 'claude-opus-5']);
    });

    it('reports zero recent tokens for empty and Spark-only Codex history', () => {
        const empty = historyReport('codex');
        empty.seven_days.models = [];
        const sparkOnly = historyReport('codex');
        sparkOnly.seven_days.models[0].model = 'gpt-5.3-codex-spark';
        const parse = (history: ReturnType<typeof historyReport>) => parseVendorSnapshot(providerReport({
            provider: 'codex', quota: { collected_at: GENERATED }, history,
        }))?.providers[0]?.history;

        expect(parse(empty)?.recentTokens.totalTokens).toBe(0);
        expect(parse(sparkOnly)?.recentTokens.totalTokens).toBe(0);
    });

    it('accepts zero-valued history usage and cost while preserving exact block model identities', () => {
        const history = historyReport();
        Object.assign(history.seven_days.models[0], {
            input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost_usd: 0,
        });
        Object.assign(history.blocks[0], {
            input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost_usd: 0,
        });

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history).toEqual({
            collector:    'ccusage',
            coverage:     'local_only',
            costBasis:    'calculated_api_reference_usd',
            startedAt:    new Date('2026-09-11T20:00:00Z'),
            finishedAt:   new Date(GENERATED),
            recentSince:  new Date('2026-09-05T00:00:00Z'),
            recentUntil:  new Date('2026-09-11T00:00:00Z'),
            recentDays:   7,
            recentTokens: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
            recentModels: [{
                model: 'claude-sonnet-5', tokens: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0 }, costUsd: 0,
            }],
            blocks: [{
                startTime:    new Date('2026-09-11T17:00:00Z'),
                endTime:      new Date(RESET),
                active:       true,
                gap:          false,
                mixedVendor:  false,
                modelNames:   ['claude-sonnet-5'],
                modelVendors: ['anthropic'],
                tokens:       { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
                costUsd:      0,
            }],
        });
    });

    it('drops malformed history and reference prices without rejecting live quota', () => {
        const snapshot = parseVendorSnapshot(providerReport({
            history:          { ...historyReport(), seven_days: { ...historyReport().seven_days, until: '2026-09-10T00:00:00Z' } },
            reference_prices: { ...referencePrices(), models: [{ model: 'claude-haiku', input: 0, output: 5, eligible: true }] },
        }));

        expect(snapshot?.providers[0]?.quota).toBeDefined();
        expect(snapshot?.providers[0]?.history).toBeUndefined();
        expect(snapshot?.providers[0]?.prices).toBeUndefined();
    });

    it('requires trusted local API-reference history and internally consistent token totals', () => {
        const wrongCoverage = parseVendorSnapshot(providerReport({
            history: { ...historyReport(), coverage: 'remote' },
        }));
        const wrongTotal = historyReport();
        wrongTotal.seven_days.models[0].total_tokens = 999;
        const mismatched = parseVendorSnapshot(providerReport({ history: wrongTotal }));

        expect(wrongCoverage?.providers[0]?.history).toBeUndefined();
        expect(mismatched?.providers[0]?.history).toBeUndefined();
    });

    it('rejects a negative history token count even when the reported total matches', () => {
        const history = historyReport();
        history.seven_days.models[0].input_tokens = -1;
        history.seven_days.models[0].total_tokens = 899;

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history).toBeUndefined();
    });

    it('filters Spark from Codex history aggregates without dropping current Codex history', () => {
        const current = historyReport('codex').seven_days.models[0];
        const spark = { ...current, model: 'GPT-5.3-Codex-Spark', input_tokens: 1, total_tokens: 901 };
        const sparkId = { ...current, model: 'CODEX_BENGALFOX', input_tokens: 1, total_tokens: 901 };
        const rawHistory = historyReport('codex');
        rawHistory.seven_days.models = [spark, sparkId, current];
        const snapshot = parseVendorSnapshot(providerReport({
            provider: 'codex',
            quota:    { collected_at: GENERATED },
            history:  rawHistory,
        }));

        expect(snapshot?.providers[0]?.history?.recentTokens).toEqual({
            inputTokens: 100, outputTokens: 200, cacheCreationTokens: 300, cacheReadTokens: 400, totalTokens: 1000,
        });
        expect(snapshot?.providers[0]?.history?.recentModels.map(model => model.model)).toEqual(['gpt-5.6-luna']);
    });

    it('retains a Spark-named history sample when it belongs to another provider', () => {
        const history = historyReport();
        history.seven_days.models[0].model = 'GPT-5.3-Codex-Spark';

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history?.recentModels.map(model => model.model))
            .toEqual(['GPT-5.3-Codex-Spark']);
    });

    it('requires a cost status and rejects negative available costs', () => {
        const missingStatus = historyReport();
        delete (missingStatus.seven_days.models[0] as { cost_status?: string }).cost_status;
        const negativeCost = historyReport();
        negativeCost.seven_days.models[0].cost_usd = -0.001;

        expect(parseVendorSnapshot(providerReport({ history: missingStatus }))?.providers[0]?.history).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ history: negativeCost }))?.providers[0]?.history).toBeUndefined();
    });

    it.each([
        ['a numeric', 1],
        ['an empty', ''],
    ])('rejects %s cost status without admitting the sample', (_description, costStatus) => {
        const history = historyReport();
        const model: Record<string, unknown> = { ...history.seven_days.models[0], cost_status: costStatus };
        history.seven_days.models = [model as typeof history.seven_days.models[number]];

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history).toBeUndefined();
    });

    it('accepts an unavailable cost status without inventing a cost sample', () => {
        const history = historyReport();
        const model: Record<string, unknown> = { ...history.seven_days.models[0], cost_status: 'unavailable' };
        delete model.cost_usd;
        history.seven_days.models = [model as typeof history.seven_days.models[number]];

        const parsed = parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history?.recentModels[0];
        expect(parsed).toEqual({
            model:   'claude-sonnet-5',
            tokens:  { inputTokens: 100, outputTokens: 200, cacheCreationTokens: 300, cacheReadTokens: 400, totalTokens: 1000 },
            costUsd: undefined,
        });
        expect(Object.hasOwn(parsed!, 'costUsd')).toBe(true);
    });

    it('requires each history sample to name the report provider', () => {
        const history = historyReport();
        history.seven_days.models[0].provider = 'codex';

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history).toBeUndefined();
    });

    it.each([
        ['an empty block', '2026-09-11T17:00:00Z', '2026-09-11T17:00:00Z'],
        ['a reversed block', RESET, '2026-09-11T17:00:00Z'],
    ])('rejects %s time interval', (_description, startTime, endTime) => {
        const history = historyReport();
        history.blocks[0].start_time = startTime;
        history.blocks[0].end_time = endTime;

        expect(parseVendorSnapshot(providerReport({ history }))?.providers[0]?.history).toBeUndefined();
    });

    it('rejects reversed collection times and histories completed after report generation', () => {
        const reversed = historyReport();
        reversed.started_at = '2026-09-11T20:00:02Z';
        const future = historyReport();
        future.finished_at = '2026-09-11T20:00:02Z';

        expect(parseVendorSnapshot(providerReport({ history: reversed }))?.providers[0]?.history).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ history: future }))?.providers[0]?.history).toBeUndefined();
    });

    it('parses stale price provenance and rejects malformed optional price fields', () => {
        const stale = parseVendorSnapshot(providerReport({
            reference_prices: { ...referencePrices(), stale: true },
        }));
        const malformed = parseVendorSnapshot(providerReport({
            reference_prices: { ...referencePrices(), stale: 'yes' },
        }));

        expect(stale?.providers[0]?.prices?.stale).toBe(true);
        expect(malformed?.providers[0]?.prices).toBeUndefined();
    });

    it('rejects reference prices expressed in the wrong unit', () => {
        const prices = { ...referencePrices(), unit: 'usd_per_token' };

        expect(parseVendorSnapshot(providerReport({ reference_prices: prices }))?.providers[0]?.prices).toBeUndefined();
    });

    it('accepts omitted cache prices without manufacturing values', () => {
        const prices = referencePrices();
        delete (prices.models[0] as { cache_read?: number }).cache_read;
        delete (prices.models[0] as { cache_write?: number }).cache_write;

        const parsed = parseVendorSnapshot(providerReport({ reference_prices: prices }))?.providers[0]?.prices?.models[0];
        expect(parsed).toEqual({
            model: 'claude-haiku-4-5-20251001', input: 1, output: 5, cacheRead: undefined, cacheWrite: undefined, eligible: true,
        });
        expect(Object.hasOwn(parsed!, 'cacheRead')).toBe(true);
        expect(Object.hasOwn(parsed!, 'cacheWrite')).toBe(true);
    });

    it.each([
        ['output', { output: 0 }],
        ['cache-read', { cache_read: 0 }],
        ['cache-write', { cache_write: 0 }],
    ])('rejects a non-positive %s reference price', (_category, overrides) => {
        const prices = referencePrices();
        prices.models = [{ ...prices.models[0], ...overrides }];

        expect(parseVendorSnapshot(providerReport({ reference_prices: prices }))?.providers[0]?.prices).toBeUndefined();
    });

    it('rejects future observations and a missing reference-price sample list', () => {
        const future = { ...referencePrices(), observed_at: '2026-09-11T20:00:02Z' };
        const missingModels = { ...referencePrices(), models: undefined };

        expect(parseVendorSnapshot(providerReport({ reference_prices: future }))?.providers[0]?.prices).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ reference_prices: missingModels }))?.providers[0]?.prices).toBeUndefined();
    });

    it('rejects schema 1 and every other schema version, and refuses a future or negative-age reading', () => {
        expect(parseVendorSnapshot({ ...providerReport(), schema_version: 1 })).toBeUndefined();
        expect(parseVendorSnapshot({ ...providerReport(), schema_version: 3 })).toBeUndefined();
        expect(parseVendorSnapshot({ ...providerReport(), schema_version: '2' })).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ source_freshness: { cached: false, stale: false, age_seconds: -1 } }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ last_attempt: '2026-09-11T20:00:02Z' }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ quota: { collected_at: '2026-09-11T20:00:02Z' } }))?.providers[0]?.quota).toBeUndefined();
    });

    it('accepts an observation without a source field and keeps its reading under whichever provider carries it', () => {
        const snapshot = parseVendorSnapshot(providerReport({ provider: 'codex', quota: { collected_at: GENERATED } }));
        expect(snapshot?.providers[0]?.quota).toMatchObject({ quotas: [], balances: [], spendLimits: [] });
        expect(snapshot?.providers[0]?.quota?.collectedAt.getTime()).toBe(new Date(GENERATED).getTime());
    });

    it('rejects empty or non-string required provider fields', () => {
        expect(parseVendorSnapshot(providerReport({ provider: '' }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ provider: 42 }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ status: '' }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ quota: { collected_at: '' } }))?.providers[0]?.quota).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ quota: [] }))?.providers[0]?.quota).toBeUndefined();
    });

    it('accepts one-character required strings and requires both freshness flags', () => {
        const oneCharacter = providerReport({
            provider: 'p',
            status:   'o',
            quota:    { collected_at: GENERATED, quotas:       [
                { id: 'x', bucket: 'b', kind: 'other', used_percent: 1, unit: 'percent_0_100' },
            ] },
        });
        expect(parseVendorSnapshot(oneCharacter)?.providers[0]?.quota?.quotas[0]).toMatchObject({ id: 'x', bucket: 'b', kind: 'other' });
        expect(parseVendorSnapshot(providerReport({ source_freshness: { stale: false, age_seconds: 0 } }))).toBeUndefined();
        expect(parseVendorSnapshot(providerReport({ source_freshness: { cached: false, age_seconds: 0 } }))).toBeUndefined();
    });

    it('rejects report-shaped arrays and callable values at the unknown input boundary', () => {
        expect(parseVendorSnapshot(null)).toBeUndefined();
        expect(parseVendorSnapshot(Object.assign([], providerReport()))).toBeUndefined();
        expect(parseVendorSnapshot(Object.assign(() => undefined, providerReport()))).toBeUndefined();
    });

    it('preserves display-name-only scopes, omits an absent scope, and validates error entries independently', () => {
        const snapshot = parseVendorSnapshot(providerReport({
            errors: [{ section: 'quota', code: 'expired' }, { section: '', code: 'ignored' }, null],
            quota:  {
                collected_at: GENERATED,
                quotas:       [
                    { id: 'named-scope', bucket: 'weekly_scoped', kind: 'weekly_scoped', used_percent: 5, unit: 'percent_0_100', scope: { model: { display_name: 'Named model' } } },
                    { id: 'unscoped', bucket: 'weekly_all', kind: 'weekly', used_percent: 6, unit: 'percent_0_100' },
                ],
            },
        }));

        expect(snapshot?.providers[0]?.errors).toEqual([{ section: 'quota', code: 'expired' }]);
        expect(snapshot?.providers[0]?.quota?.quotas[0]?.scope).toEqual({ model: { displayName: 'Named model' } });
        expect(snapshot?.providers[0]?.quota?.quotas[1]?.scope).toBeUndefined();
    });

    it('preserves an optional quota API retry timestamp after a rate-limited lookup', () => {
        const retryAt = '2026-09-11T20:05:00Z';
        const snapshot = parseVendorSnapshot(providerReport({
            status: 'partial',
            errors: [{ section: 'quota', code: 'rate_limited', retry_at: retryAt }],
        }));

        expect(snapshot?.providers[0]?.errors).toEqual([
            { section: 'quota', code: 'rate_limited', retryAt: new Date(retryAt) },
        ]);
    });

    it('preserves the real upstream attempt time on a quota error, even one predating the collection', () => {
        const attemptedAt = '2026-09-11T19:58:00Z';
        const snapshot = parseVendorSnapshot(providerReport({
            status: 'partial',
            errors: [
                { section: 'quota', code: 'rate_limited', retryable: true, retry_at: '2026-09-11T20:05:00Z', attempted_at: attemptedAt, message: 'provider reading unavailable' },
                { section: 'history', code: 'timeout', retryable: true, message: 'local usage history unavailable' },
                { section: 'quota', code: 'unavailable', attempted_at: 'not-a-date' },
            ],
        }));

        expect(snapshot?.providers[0]?.errors).toEqual([
            { section: 'quota', code: 'rate_limited', retryAt: new Date('2026-09-11T20:05:00Z'), attemptedAt: new Date(attemptedAt) },
            { section: 'history', code: 'timeout', retryAt: undefined, attemptedAt: undefined },
            { section: 'quota', code: 'unavailable', retryAt: undefined, attemptedAt: undefined },
        ]);
    });

    it('leaves retry metadata undefined when the report has no valid retry timestamp', () => {
        const snapshot = parseVendorSnapshot(providerReport({
            errors: [{ section: 'quota', code: 'timed_out' }, { section: 'quota', code: 'rate_limited', retry_at: 'invalid' }],
        }));
        expect(snapshot?.providers[0]?.errors.map(error => error.retryAt)).toEqual([undefined, undefined]);
    });

    it('accepts inclusive percentage boundaries and drops out-of-range or wrongly-unitized quotas', () => {
        const snapshot = parseVendorSnapshot(providerReport({ quota: {
            collected_at: GENERATED,
            quotas:       [
                { id: 'empty', bucket: 'five_hour', kind: 'session', used_percent: 0, unit: 'percent_0_100' },
                { id: 'full', bucket: 'five_hour', kind: 'session', used_percent: 100, unit: 'percent_0_100' },
                { id: 'negative', bucket: 'five_hour', kind: 'session', used_percent: -0.01, unit: 'percent_0_100' },
                { id: 'over', bucket: 'five_hour', kind: 'session', used_percent: 100.01, unit: 'percent_0_100' },
                { id: 'fraction', bucket: 'five_hour', kind: 'session', used_percent: 0.5, unit: 'fraction_0_1' },
            ],
        } }));

        expect(snapshot?.providers[0]?.quota?.quotas.map(quota => [quota.id, quota.usedPercent])).toEqual([
            ['empty', 0], ['full', 100],
        ]);
    });
});

describe('provider polling', () => {
    it('starts one nonblocking initial poll immediately', async () => {
        const { fetch, poller } = harness();
        poller.start();
        expect(fetch).toHaveBeenCalledTimes(1);
        await poller.poll();
    });

    it('fetches utraque with a bounded signal and stores the snapshot', async () => {
        const { clock, fetch, poller } = harness();
        poller.start();
        await poller.poll();

        expect(fetch.mock.calls).toEqual([[DEFAULT_VENDOR_REPORT_URL, { headers: {}, signal: expect.any(AbortSignal) }]]);
        expect(poller.getSnapshot?.()?.providers[0]?.provider).toBe('anthropic');
        expect(poller.getSnapshot?.()?.expiresAt).toEqual(new Date(clock.now() + 600_000));
    });

    it('sends the configured headers to the configured report address', async () => {
        const headers = jest.fn(() => ({ 'X-Utraque-Token': 'local-token' }));
        const { fetch, poller } = harness({ headers, url: 'http://gateway.test/report' });
        poller.start();
        await poller.poll();

        expect(headers).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls).toEqual([
            ['http://gateway.test/report', { headers: { 'X-Utraque-Token': 'local-token' }, signal: expect.any(AbortSignal) }],
        ]);
    });

    it('retains Anthropic history beside the other providers', async () => {
        const report = providerReport({ history: historyReport(), reference_prices: referencePrices() });
        const codex = {
            ...report.providers[0],
            provider: 'codex',
            quota:    { ...report.providers[0].quota },
        };
        const { poller } = harness({ fetch: async () => ok({ ...report, providers: [report.providers[0], codex] }) });

        poller.start();
        await poller.poll();

        expect(poller.getSnapshot?.()?.providers.map(provider => provider.provider)).toEqual(['anthropic', 'codex']);
        expect(poller.getSnapshot?.()?.providers[0]?.history?.recentTokens.totalTokens).toBe(1000);
    });

    it('makes one request and logs the status when the report answers with an error status', async () => {
        const { fetch, logger, poller } = harness({ fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
        poller.start();
        await poller.poll();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(poller.getSnapshot?.()).toBeUndefined();
        expect(logger.debug.mock.calls).toEqual([[{ status: 404 }, 'Quota poll: utraque provider report returned a non-OK status']]);
    });

    it('fetches nothing when the gateway is off', async () => {
        const { fetch, poller } = harness({ preferVendorReport: false });

        poller.start();
        await poller.poll();

        expect(fetch).not.toHaveBeenCalled();
        expect(poller.getSnapshot?.()).toBeUndefined();
    });

    it('retains the known provider set as stale when a later report fails', async () => {
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport()))
            .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) });
        const { poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        await poller.poll();
        expect(poller.getSnapshot?.()?.providers).toHaveLength(1);
        expect(poller.getSnapshot?.()?.providers[0]?.freshness.stale).toBe(true);
    });

    it('accumulates source age across repeated report failures', async () => {
        const clock = new FakeClock(Date.parse(GENERATED));
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport({ source_freshness: { cached: true, stale: false, age_seconds: 12 } })))
            .mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
        const { poller } = harness({ clock, fetch });
        poller.start();
        await poller.poll();

        clock.advance(300_000);
        await poller.poll();
        expect(poller.getSnapshot?.()?.providers[0]?.freshness.ageSeconds).toBe(312);

        clock.advance(300_000);
        await poller.poll();
        expect(poller.getSnapshot?.()?.providers[0]?.freshness.ageSeconds).toBe(612);
    });

    it('clamps stale age at zero when the clock moves behind the retained report', async () => {
        const clock = new FakeClock(Date.parse(GENERATED));
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport({ source_freshness: { cached: true, stale: false, age_seconds: 12 } })))
            .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) });
        const { poller } = harness({ clock, fetch });
        poller.start();
        await poller.poll();
        clock.advance(-1000);
        await poller.poll();

        expect(poller.getSnapshot?.()?.providers[0]?.freshness.ageSeconds).toBe(12);
    });

    it('retains the latest successful report and its previous provenance when a later poll fails', async () => {
        const first = providerReport({ status: 'first' });
        const second = { ...providerReport({ status: 'second' }), generated_at: '2026-09-11T20:00:02Z' };
        second.providers[0].last_attempt = '2026-09-11T20:00:02Z';
        second.providers[0].quota.collected_at = '2026-09-11T20:00:02Z';
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(first))
            .mockResolvedValueOnce(ok(second))
            .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) });
        const { poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        await poller.poll();
        await poller.poll();

        const snapshot = poller.getSnapshot?.();
        expect(snapshot?.providers[0]?.status).toBe('second');
        expect(snapshot?.previous?.providers[0]?.status).toBe('first');
        expect(snapshot?.previous?.generatedAt).toEqual(new Date(GENERATED));
    });

    it.each([
        ['a schema 1 body', { ...providerReport(), schema_version: 1 }],
        ['a schema 2 body without providers', { schema_version: 2, generated_at: GENERATED }],
    ] as const)('marks a prior report stale and logs when a later 200 response is %s', async (_case, body) => {
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport()))
            .mockResolvedValueOnce(ok(body));
        const { logger, poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        await poller.poll();

        expect(poller.getSnapshot?.()?.providers[0]?.freshness.stale).toBe(true);
        expect(logger.debug).toHaveBeenCalledWith('Quota poll: utraque provider report was not valid schema version 2');
    });

    it('joins a single in-flight request', async () => {
        let release = (_response: QuotaFetchResponse): void => {};
        const gate = new Promise<QuotaFetchResponse>((resolve) => {
            release = resolve;
        });
        const { fetch, poller } = harness({ fetch: async () => gate });
        poller.start();
        const first = poller.poll();
        const second = poller.poll();
        expect(fetch).toHaveBeenCalledTimes(1);
        release(ok(providerReport()));
        await Promise.all([first, second]);
    });

    it('aborts at the default injected-clock deadline', async () => {
        const { clock, logger, poller } = harness({
            fetch: (_url, init) => new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        });
        poller.start();
        const attempt = poller.poll();
        clock.advance(99_999);
        expect(logger.debug).not.toHaveBeenCalled();
        clock.advance(1);
        await attempt;
        expect(logger.debug).toHaveBeenCalledWith({ errorName: 'Error' }, 'Quota poll failed; keeping the last known readings');
    });

    it('clears the request timeout and completed controller after a successful attempt', async () => {
        let requestSignal: AbortSignal | undefined;
        const { clock, poller } = harness({ fetch: async (_url, init) => {
            requestSignal = init.signal;
            return ok(providerReport());
        } });
        poller.start();
        await poller.poll();

        expect(clock.pending()).toBe(1); // recurring poll only
        poller.stop();
        expect(requestSignal?.aborted).toBe(false);
        expect(clock.pending()).toBe(0);
    });

    it('marks providers stale when a later report request throws, and makes no other request', async () => {
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport()))
            .mockRejectedValueOnce(new TypeError('network down'));
        const { logger, poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        await poller.poll();

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(poller.getSnapshot?.()?.providers[0]?.freshness.stale).toBe(true);
        expect(poller.getSnapshot?.()?.expiresAt).toEqual(new Date(GENERATED));
        expect(logger.debug.mock.calls).toEqual([[{ errorName: 'TypeError' }, 'Quota poll: utraque provider report failed']]);
    });

    it('labels a non-Error provider failure unknown', async () => {
        const { fetch, logger, poller } = harness({ fetch: jest.fn<QuotaFetch>().mockRejectedValueOnce('network down') });
        poller.start();
        await poller.poll();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(poller.getSnapshot?.()).toBeUndefined();
        expect(logger.debug.mock.calls).toEqual([[{ errorName: 'unknown' }, 'Quota poll: utraque provider report failed']]);
    });

    it('does not publish an old response after stop and restart, and starts a new-generation poll', async () => {
        let releaseOld = (_response: QuotaFetchResponse): void => {};
        let releaseCurrent = (_response: QuotaFetchResponse): void => {};
        const oldGate = new Promise<QuotaFetchResponse>((resolve) => {
            releaseOld = resolve;
        });
        const currentGate = new Promise<QuotaFetchResponse>((resolve) => {
            releaseCurrent = resolve;
        });
        const fetch = jest.fn<QuotaFetch>()
            .mockImplementationOnce(async () => oldGate)
            .mockImplementationOnce(async () => currentGate);
        const { poller } = harness({ fetch });
        poller.start();
        const attempt = poller.poll();
        poller.stop();
        poller.start();
        releaseOld(ok(providerReport()));
        await attempt;
        flushMicrotasks();

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(poller.getSnapshot?.()).toBeUndefined();

        releaseCurrent(ok(providerReport({ quota: {
            collected_at: GENERATED,
            quotas:       [{ id: 'session', bucket: 'session', kind: 'session', group: 'session', used_percent: 55, unit: 'percent_0_100' }],
        } })));
        await poller.poll();
        expect(poller.getSnapshot?.()?.providers[0]?.quota?.quotas.map(({ id, usedPercent }) => ({ id, usedPercent })))
            .toEqual([{ id: 'session', usedPercent: 55 }]);
        expect(poller.getSnapshot?.()?.previous).toBeUndefined();
    });

    it('does not let an obsolete failed attempt stale the prior snapshot after restart', async () => {
        let releaseOld = (_response: QuotaFetchResponse): void => {};
        let releaseCurrent = (_response: QuotaFetchResponse): void => {};
        const oldGate = new Promise<QuotaFetchResponse>((resolve) => {
            releaseOld = resolve;
        });
        const currentGate = new Promise<QuotaFetchResponse>((resolve) => {
            releaseCurrent = resolve;
        });
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport()))
            .mockImplementationOnce(async () => oldGate)
            .mockImplementationOnce(async () => currentGate);
        const { poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        const attempt = poller.poll();
        poller.stop();
        poller.start();
        releaseOld({ ok: false, status: 500, json: async () => ({}) });
        await attempt;
        flushMicrotasks();

        expect(poller.getSnapshot?.()?.providers[0]?.freshness.stale).toBe(false);
        releaseCurrent(ok(providerReport()));
        await poller.poll();
    });

    it('starts idempotently and schedules only one recurring poll', async () => {
        let release = (_response: QuotaFetchResponse): void => {};
        const gate = new Promise<QuotaFetchResponse>((resolve) => {
            release = resolve;
        });
        const { clock, fetch, poller } = harness({ fetch: async () => gate });
        poller.start();
        poller.start();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(clock.pending()).toBe(2); // one recurrence and one request timeout
        release(ok(providerReport()));
        await poller.poll();
    });

    it('polls on a result only after the debounce boundary and never while stopped', async () => {
        const { clock, fetch, poller } = harness();
        poller.start();
        await poller.poll();
        clock.advance(29_999);
        poller.noteResult();
        expect(fetch).toHaveBeenCalledTimes(1);
        clock.advance(1);
        poller.noteResult();
        expect(fetch).toHaveBeenCalledTimes(2);
        await Promise.resolve();
        poller.stop();
        clock.advance(30_000);
        poller.noteResult();
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('never polls on a result once stopped, even when the debounce has long passed and no poll is in flight', async () => {
        const { clock, fetch, poller } = harness();
        poller.start();
        await poller.poll();
        poller.stop();
        clock.advance(DEFAULT_QUOTA_RESULT_DEBOUNCE_MS);
        poller.noteResult();
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('never polls on a result before it has been started', () => {
        const { fetch, poller } = harness();
        poller.noteResult();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('publishes nothing from a successful poll made while the poller is not running', async () => {
        const { fetch, poller } = harness();
        await poller.poll();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(poller.getSnapshot?.()).toBeUndefined();
    });

    it('does not mark the snapshot stale when a poll made after stop fails', async () => {
        const fetch = jest.fn<QuotaFetch>()
            .mockResolvedValueOnce(ok(providerReport()))
            .mockRejectedValueOnce(new TypeError('network down'));
        const { poller } = harness({ fetch });
        poller.start();
        await poller.poll();
        poller.stop();
        await poller.poll();

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(poller.getSnapshot?.()?.providers[0]?.freshness.stale).toBe(false);
    });

    it('releases the in-flight slot when an attempt rejects, so the next poll makes a new request', async () => {
        const { fetch, logger, poller } = harness({ fetch: async () => {
            throw new Error('offline');
        } });
        logger.debug.mockImplementation(() => {
            throw new Error('log sink down');
        });
        await expect(poller.poll()).rejects.toThrow('log sink down');
        await expect(poller.poll()).rejects.toThrow('log sink down');
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('keeps recurring polls scheduled after every interval', async () => {
        const { clock, fetch, poller } = harness();
        poller.start();
        await poller.poll();

        clock.advance(300_000);
        expect(fetch).toHaveBeenCalledTimes(2);
        await poller.poll();
        clock.advance(300_000);
        expect(fetch).toHaveBeenCalledTimes(3);
        await poller.poll();
    });

    it('leaves no timer pending when stopped while a request is still in flight', () => {
        const { clock, poller } = harness({
            fetch: async () => new Promise<QuotaFetchResponse>(() => {
                // Never settles: the attempt is still in flight when stop() runs
            }),
        });
        poller.start();
        // The next-poll timer plus the in-flight attempt's request-timeout timer
        expect(clock.pending()).toBe(2);
        poller.stop();
        expect(clock.pending()).toBe(0);
    });

    it('clears each request-timeout timer exactly once when the attempt settles before stop', async () => {
        const { clock, poller } = harness();
        const clearTimer = clock.clearTimer;
        let cleared = 0;
        clock.clearTimer = (handle) => {
            cleared += 1;
            clearTimer(handle);
        };
        poller.start();
        await poller.poll();
        expect(cleared).toBe(1);
        poller.stop();
        // stop() clears only the next-poll timer: the settled attempt's handle is already gone
        expect(cleared).toBe(2);
        expect(clock.pending()).toBe(0);
    });

    it('does not queue a replacement poll when stopped before an in-flight attempt settles', async () => {
        let release = (_response: QuotaFetchResponse): void => {};
        const gate = new Promise<QuotaFetchResponse>((resolve) => {
            release = resolve;
        });
        const { fetch, poller } = harness({ fetch: async () => gate });
        poller.start();
        const attempt = poller.poll();
        poller.stop();
        poller.start();
        poller.stop();
        release(ok(providerReport()));
        await attempt;
        flushMicrotasks();
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

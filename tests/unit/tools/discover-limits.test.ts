import { describe, expect, test } from 'bun:test';
import { discoverLimitOverrides } from '../../../tools/discover-limits';

describe('discoverLimitOverrides', () => {
    test('sets nothing when none of the variables is set, so the plugin defaults apply', () => {
        expect(discoverLimitOverrides({})).toStrictEqual({ budget: {}, targeting: {} });
    });

    test('treats empty values as unset', () => {
        expect(discoverLimitOverrides({
            MUTATE_DISCOVER_MAX_CALLS:      '',
            MUTATE_DISCOVER_MAX_USD:        '',
            MUTATE_DISCOVER_SPANS_PER_FILE: '',
        })).toStrictEqual({ budget: {}, targeting: {} });
    });

    test('maps each variable to its plugin setting', () => {
        expect(discoverLimitOverrides({
            MUTATE_DISCOVER_MAX_CALLS:      '1000',
            MUTATE_DISCOVER_MAX_USD:        '7.5',
            MUTATE_DISCOVER_SPANS_PER_FILE: '200',
        })).toStrictEqual({
            budget:    { maxLlmCallsPerRun: 1000, maxCostUsd: 7.5 },
            targeting: { topSpansPerFile: 200 },
        });
    });

    test('sets only the variables that are given', () => {
        expect(discoverLimitOverrides({ MUTATE_DISCOVER_MAX_USD: '2' })).toStrictEqual({ budget: { maxCostUsd: 2 }, targeting: {} });
        expect(discoverLimitOverrides({ MUTATE_DISCOVER_SPANS_PER_FILE: '3' })).toStrictEqual({ budget: {}, targeting: { topSpansPerFile: 3 } });
        expect(discoverLimitOverrides({ MUTATE_DISCOVER_MAX_CALLS: '4' })).toStrictEqual({ budget: { maxLlmCallsPerRun: 4 }, targeting: {} });
    });

    test('accepts a count of exactly one, the smallest positive integer', () => {
        expect(discoverLimitOverrides({
            MUTATE_DISCOVER_MAX_CALLS:      '1',
            MUTATE_DISCOVER_SPANS_PER_FILE: '1',
        })).toStrictEqual({ budget: { maxLlmCallsPerRun: 1 }, targeting: { topSpansPerFile: 1 } });
    });

    test.each([
        ['12'],
        ['100'],
        ['12.5'],
        ['100.25'],
    ])('accepts a dollar amount with several integer digits: %s', (raw) => {
        expect(discoverLimitOverrides({ MUTATE_DISCOVER_MAX_USD: raw })).toStrictEqual({ budget: { maxCostUsd: Number(raw) }, targeting: {} });
    });

    test('accepts a fractional dollar amount below one', () => {
        expect(discoverLimitOverrides({ MUTATE_DISCOVER_MAX_USD: '0.25' })).toStrictEqual({ budget: { maxCostUsd: 0.25 }, targeting: {} });
    });

    test.each([
        ['MUTATE_DISCOVER_MAX_CALLS'],
        ['MUTATE_DISCOVER_SPANS_PER_FILE'],
    ])('%s rejects zero, signs, fractions, exponents, hex, padding, text and unsafe integers, naming the variable and the value', (name) => {
        for(const bad of ['0', '00', '-5', '+5', '1.5', '1e3', '0x10', ' 5', '5 ', 'many', '9007199254740993']) {
            expect(() => discoverLimitOverrides({ [name]: bad })).toThrow(`${name} must be a positive integer, got "${bad}"`);
        }
    });

    test('MUTATE_DISCOVER_MAX_USD rejects zero, signs, exponents, hex, padding, a bare dot and text, naming the variable and the value', () => {
        for(const bad of ['0', '0.0', '-1', '+1', '1e2', '0x10', ' 5', '5 ', '.5', '5.', 'lots']) {
            expect(() => discoverLimitOverrides({ MUTATE_DISCOVER_MAX_USD: bad })).toThrow(`MUTATE_DISCOVER_MAX_USD must be a positive number, got "${bad}"`);
        }
    });

    test('rejects an amount too large to be a finite number', () => {
        expect(() => discoverLimitOverrides({ MUTATE_DISCOVER_MAX_USD: '9'.repeat(400) })).toThrow('MUTATE_DISCOVER_MAX_USD must be a positive number');
    });
});

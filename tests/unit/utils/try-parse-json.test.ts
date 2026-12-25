import { expect, test } from 'bun:test';
import { tryParseJson } from '@/utils/try-parse-json';

test('returns parsed values, including null and false', () => {
    expect(tryParseJson('{"value":0}')).toEqual({ value: 0 });
    expect(tryParseJson('null')).toBeNull();
    expect(tryParseJson('false')).toBe(false);
});

test('returns undefined for invalid JSON, not null', () => {
    expect(tryParseJson('')).toBeUndefined();
    expect(tryParseJson('{')).toBeUndefined();
});

test('uses an explicit fallback only for invalid JSON', () => {
    expect(tryParseJson('{', null)).toBeNull();
    expect(tryParseJson('false', null)).toBe(false);
    expect(tryParseJson('null', 'invalid')).toBeNull();
});

import { describe, test, expect } from 'bun:test';
import { inboundPreviewMatches, newInboundPreviewMeta, withInboundPreviewMeta } from '@/integrations/email/inbound-preview-meta';

const META = { token: 'tok-abc', folder: 'Review', uid: 42 };

describe('newInboundPreviewMeta', () => {
    test('binds a fresh token to the folder and uid', () => {
        const meta = newInboundPreviewMeta('Review', 42);
        expect(Object.keys(meta).toSorted((a, b) => a.localeCompare(b))).toEqual(['folder', 'token', 'uid']);
        expect(meta.folder).toBe('Review');
        expect(meta.uid).toBe(42);
        expect(meta.token).toMatch(/^[\w-]{43}$/u);
    });

    test('makes a different token every time', () => {
        expect(newInboundPreviewMeta('Review', 42).token).not.toBe(newInboundPreviewMeta('Review', 42).token);
    });
});

describe('withInboundPreviewMeta', () => {
    test('stores the meta under inboundPreview, keeping what was there', () => {
        expect(withInboundPreviewMeta({ other: 1, nested: { a: true } }, META)).toEqual({ other: 1, nested: { a: true }, inboundPreview: META });
    });

    test('replaces an earlier inboundPreview', () => {
        expect(withInboundPreviewMeta({ inboundPreview: { token: 'old', folder: 'Review', uid: 1 } }, META)).toEqual({ inboundPreview: META });
    });

    test.each([
        ['undefined', undefined],
        ['null', null],
        ['a string', 'text'],
        ['a number', 7],
        ['an array', [1, 2]],
    ])('counts %s as empty', (_name, existing) => {
        expect(withInboundPreviewMeta(existing, META)).toEqual({ inboundPreview: META });
    });

    test('does not change the metaData it was given', () => {
        const existing = { other: 1 };
        withInboundPreviewMeta(existing, META);
        expect(existing).toEqual({ other: 1 });
    });
});

describe('inboundPreviewMatches', () => {
    const stored = { inboundPreview: META };

    test('matches the stored token at the stored folder and uid', () => {
        expect(inboundPreviewMatches(stored, 'Review', 42, 'tok-abc')).toBe(true);
    });

    test('matches metaData that carries other keys too', () => {
        expect(inboundPreviewMatches({ other: 1, ...stored }, 'Review', 42, 'tok-abc')).toBe(true);
    });

    test('does not match another token', () => {
        expect(inboundPreviewMatches(stored, 'Review', 42, 'tok-abd')).toBe(false);
    });

    test('does not match a token of another length', () => {
        expect(inboundPreviewMatches(stored, 'Review', 42, 'tok-abcd')).toBe(false);
        expect(inboundPreviewMatches(stored, 'Review', 42, 'tok-ab')).toBe(false);
    });

    test('does not match an empty candidate', () => {
        expect(inboundPreviewMatches(stored, 'Review', 42, '')).toBe(false);
    });

    test('does not match the same metaData at another uid, as after a move', () => {
        expect(inboundPreviewMatches(stored, 'Review', 43, 'tok-abc')).toBe(false);
        expect(inboundPreviewMatches(stored, 'Review', 41, 'tok-abc')).toBe(false);
    });

    test('does not match the same metaData in another folder, as after a move', () => {
        expect(inboundPreviewMatches(stored, 'Quarantine', 42, 'tok-abc')).toBe(false);
        expect(inboundPreviewMatches(stored, 'review', 42, 'tok-abc')).toBe(false);
    });

    test('does not match when the folder and the uid both differ', () => {
        expect(inboundPreviewMatches(stored, 'CleanInbox', 7, 'tok-abc')).toBe(false);
    });

    test('does not match a stored empty token, even for an empty candidate', () => {
        expect(inboundPreviewMatches({ inboundPreview: { token: '', folder: 'Review', uid: 42 } }, 'Review', 42, '')).toBe(false);
    });

    test.each([
        ['no metaData', undefined],
        ['null metaData', null],
        ['a string for metaData', 'inboundPreview'],
        ['an array for metaData', [META]],
        ['metaData without the key', { previewToken: 'tok-abc' }],
        ['a null value', { inboundPreview: null }],
        ['a string value', { inboundPreview: 'tok-abc' }],
        ['a value without a token', { inboundPreview: { folder: 'Review', uid: 42 } }],
        ['a value without a folder', { inboundPreview: { token: 'tok-abc', uid: 42 } }],
        ['a value without a uid', { inboundPreview: { token: 'tok-abc', folder: 'Review' } }],
        ['a numeric token', { inboundPreview: { token: 5, folder: 'Review', uid: 42 } }],
        ['a numeric folder', { inboundPreview: { token: 'tok-abc', folder: 5, uid: 42 } }],
        ['a string uid', { inboundPreview: { token: 'tok-abc', folder: 'Review', uid: '42' } }],
        ['a fractional uid', { inboundPreview: { token: 'tok-abc', folder: 'Review', uid: 42.5 } }],
    ])('does not match, and does not throw, for %s', (_name, metaData) => {
        expect(inboundPreviewMatches(metaData, 'Review', 42, 'tok-abc')).toBe(false);
    });

    test('matches what withInboundPreviewMeta wrote', () => {
        const meta = newInboundPreviewMeta('Quarantine', 9);
        const metaData = withInboundPreviewMeta({ other: 1 }, meta);
        expect(inboundPreviewMatches(metaData, 'Quarantine', 9, meta.token)).toBe(true);
        expect(inboundPreviewMatches(metaData, 'Review', 9, meta.token)).toBe(false);
    });
});

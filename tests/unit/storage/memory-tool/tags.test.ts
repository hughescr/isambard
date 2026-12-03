import { describe, expect, test } from 'bun:test';
import { generateContentPreview, normalizeTags } from '@/storage/memory-tool/tags';

describe('generateContentPreview', () => {
    test.each(['', 'Short content', 'a'.repeat(100)])('returns content up to 100 characters verbatim: %j', (content) => {
        expect(generateContentPreview(content)).toBe(content);
    });

    test.each([101, 150])('truncates %i characters to exactly 100', (length) => {
        expect(generateContentPreview('a'.repeat(length))).toBe('a'.repeat(100));
    });

    test('truncates at a character boundary rather than a word boundary', () => {
        const prefix = 'first word '.repeat(9);
        expect(generateContentPreview(`${prefix}last word`)).toBe(`${prefix}l`);
    });
});

describe('normalizeTags', () => {
    test.each([undefined, new Set<string>()])('returns an empty Set for %j', (tags) => {
        expect(normalizeTags(tags)).toEqual(new Set());
    });

    test('lowercases all tags', () => {
        expect(normalizeTags(new Set(['UPPERCASE', 'MixedCase', 'lowercase']))).toEqual(
            new Set(['uppercase', 'mixedcase', 'lowercase'])
        );
    });

    test('deduplicates tags', () => {
        expect(normalizeTags(new Set(['tag1', 'tag2', 'tag1', 'tag3']))).toEqual(new Set(['tag1', 'tag2', 'tag3']));
    });

    test('deduplicates mixed-case forms of a tag', () => {
        expect(normalizeTags(new Set(['Craig', 'craig', 'CRAIG']))).toEqual(new Set(['craig']));
    });
});

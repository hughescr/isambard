/**
 * Mutation-kill tests for the LLM-proposed survivors in `src/agent/zotero/format.ts` (#157). A
 * separate file from `format.test.ts` so parallel mutant-killing work does not conflict.
 */
import { describe, expect, test } from 'bun:test';
import {
    collectionRows,
    formatAnnotation,
    formatAttachment,
    formatNote,
    itemFields,
    summarizeItem
} from '../../../../src/agent/zotero/format';
import type { ZoteroCollection, ZoteroItem } from '../../../../src/integrations/zotero';

const IZZY = 21_862_647;

function item(data: Record<string, unknown>, meta: Record<string, unknown> = {}): ZoteroItem {
    const key = typeof data.key === 'string' ? data.key : 'ABCD2345';
    return { key, version: 3, meta, data: { key, version: 3, itemType: 'journalArticle', ...data } };
}

const BY_IZZY = { createdByUser: { id: IZZY, username: 'isambard' } };

describe('trash flag is strict', () => {
    test.each([
        ['true', true, true],
        ['1', 1, true],
        ['false', false, false],
        ['0', 0, false],
        ['the string "1"', '1', false],
        ['the string "true"', 'true', false],
        ['2', 2, false],
        ['a non-empty string', 'yes', false],
        ['null', null, false],
    ])('an item with deleted = %s is inTrash %p', (_label, deleted, inTrash) => {
        expect(summarizeItem(item({ deleted }), IZZY).inTrash).toBe(inTrash);
    });

    test.each([
        ['true', true, true],
        ['1', 1, true],
        ['the string "1"', '1', false],
        ['2', 2, false],
    ])('a collection with deleted = %s is inTrash %p', (_label, deleted, inTrash) => {
        const collection: ZoteroCollection = { key: 'AAAA2345', version: 1, data: { key: 'AAAA2345', version: 1, name: 'A', parentCollection: false, deleted } };

        expect(collectionRows([collection])[0]?.inTrash).toBe(inTrash);
    });
});

describe('summarizeItem', () => {
    test('treats an empty or whitespace-only title, date, DOI and url as absent', () => {
        const summary = summarizeItem(item({ title: '  ', date: ' ', DOI: '\t\n', url: '' }), IZZY);

        expect(summary.title).toBe('');
        expect(summary).not.toHaveProperty('date');
        expect(summary).not.toHaveProperty('DOI');
        expect(summary).not.toHaveProperty('url');
    });

    test('keeps a title, date, DOI and url with surrounding whitespace verbatim', () => {
        const summary = summarizeItem(item({ title: ' T ', date: ' 2026 ', DOI: '10.1/x ', url: ' https://x.test' }), IZZY);

        expect(summary).toMatchObject({ title: ' T ', date: ' 2026 ', DOI: '10.1/x ', url: ' https://x.test' });
    });

    test('echoes the key exactly as given', () => {
        expect(summarizeItem(item({ key: 'abcd2345' }), IZZY).key).toBe('abcd2345');
    });

    test('a tags value that is not an array yields no tags', () => {
        expect(summarizeItem(item({ tags: 'oops' }), IZZY).tags).toEqual([]);
        expect(summarizeItem(item({ tags: { tag: 'x' } }), IZZY).tags).toEqual([]);
    });

    test('skips a tag whose name is empty or whitespace-only, or not a string, and keeps a padded name verbatim', () => {
        expect(summarizeItem(item({ tags: [{ tag: '' }, { tag: 'x' }, { tag: 5 }, {}, { tag: '  \t' }, { tag: ' y ' }, null] }), IZZY).tags).toEqual(['x', ' y ']);
    });

    test('skips blank tag names in a note too', () => {
        expect(formatNote(item({ itemType: 'note', tags: [{ tag: ' ' }, { tag: 'todo' }, { tag: '' }] }), IZZY).tags).toEqual(['todo']);
    });
});

describe('itemFields', () => {
    test('drops an empty or whitespace-only string field and keeps one with padding verbatim', () => {
        expect(itemFields({ title: 'T', publisher: '   ', place: '', series: '\t\n', edition: ' 2nd ' })).toEqual({ title: 'T', edition: ' 2nd ' });
    });
});

describe('formatAnnotation', () => {
    test('clips the text and the comment separately, each to the per-field limit', () => {
        const annotation = item({ itemType: 'annotation', annotationType: 'highlight', annotationText: 't'.repeat(8001), annotationComment: 'short' });

        expect(formatAnnotation(annotation, IZZY)).toEqual({ key: 'ABCD2345', type: 'highlight', text: 't'.repeat(8000), comment: 'short', truncated: true, addedBy: 'unknown' });
    });

    test('flags truncation when only the comment is over the limit', () => {
        const annotation = item({ itemType: 'annotation', annotationType: 'note', annotationText: 'short', annotationComment: 'c'.repeat(8001) });

        expect(formatAnnotation(annotation, IZZY)).toEqual({ key: 'ABCD2345', type: 'note', text: 'short', comment: 'c'.repeat(8000), truncated: true, addedBy: 'unknown' });
    });

    test('names Izzy as the author of her own annotation, and nobody else', () => {
        const mine = formatAnnotation(item({ itemType: 'annotation' }, BY_IZZY), IZZY);
        const next = formatAnnotation(item({ itemType: 'annotation' }, { createdByUser: { id: IZZY + 1, username: 'craig' } }), IZZY);

        expect(mine.addedBy).toBe('izzy');
        expect(next.addedBy).toBe('craig');
    });
});

describe('tag names', () => {
    test('a null entry in the untyped tags array is skipped like any entry without a string tag', () => {
        const tags = [null, { tag: 'keep' }, { tag: 7 }, {}];

        expect(summarizeItem(item({ tags }), IZZY).tags).toEqual(['keep']);
    });
});

describe('formatAttachment', () => {
    test('passes the caller\'s Izzy id on to its annotations', () => {
        const attachment = item({ itemType: 'attachment', linkMode: 'imported_file', contentType: 'application/pdf' });
        const annotation = item({ key: 'ANNA2345', itemType: 'annotation', annotationType: 'highlight' }, BY_IZZY);

        const formatted = formatAttachment(attachment, [annotation], IZZY);

        expect(formatted.annotations).toEqual([{ key: 'ANNA2345', type: 'highlight', addedBy: 'izzy' }]);
    });
});

describe('collectionRows', () => {
    test('reports the collection\'s own version, not the version inside its data', () => {
        const collection: ZoteroCollection = { key: 'AAAA2345', version: 9, data: { key: 'AAAA2345', version: 4, name: 'A', parentCollection: false } };

        expect(collectionRows([collection])[0]?.version).toBe(9);
    });
});

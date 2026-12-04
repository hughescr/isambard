import { describe, expect, it } from 'bun:test';
import { compileMatchQuery, MAX_QUERY_TERMS } from '@/storage/memory-fts/query';

describe('compileMatchQuery', () => {
    it('quotes every term and joins them with OR', () => {
        expect(compileMatchQuery('glacier trip')).toBe('"glacier" OR "trip"');
    });

    it('treats punctuation as a separator and keeps digits, accents and non-Latin scripts', () => {
        expect(compileMatchQuery('did,glacier; v2.0')).toBe('"did" OR "glacier" OR "v2" OR "0"');
        expect(compileMatchQuery('Café 東京')).toBe('"Café" OR "東京"');
    });

    it('keeps a combining mark inside its word but ignores a stray one', () => {
        expect(compileMatchQuery('e\u{301}tude')).toBe('"e\u{301}tude"');
        expect(compileMatchQuery('\u{301}')).toBeUndefined();
    });

    it('turns a quoted span into one phrase of its terms', () => {
        expect(compileMatchQuery('"ice,  cream" cone')).toBe('"ice cream" OR "cone"');
    });

    it('drops a quoted span that holds no term', () => {
        expect(compileMatchQuery('"..." cone')).toBe('"cone"');
        expect(compileMatchQuery('""')).toBeUndefined();
    });

    it('treats an unterminated quote as ordinary text', () => {
        expect(compileMatchQuery('say "ice cream')).toBe('"say" OR "ice" OR "cream"');
        expect(compileMatchQuery('"a" b" c')).toBe('"a" OR "b" OR "c"');
    });

    it('makes a star directly after a term or a phrase a prefix query, outside the quotes', () => {
        expect(compileMatchQuery('glac* trip')).toBe('"glac"* OR "trip"');
        expect(compileMatchQuery('"ice cr"* trip')).toBe('"ice cr"* OR "trip"');
        expect(compileMatchQuery('glac** x *y')).toBe('"glac"* OR "x" OR "y"');
        expect(compileMatchQuery('glac *')).toBe('"glac"');
    });

    it('does not let a star after a dropped phrase attach to the next term', () => {
        expect(compileMatchQuery('"..."* cone')).toBe('"cone"');
    });

    it('returns undefined when no term is usable', () => {
        expect(compileMatchQuery('')).toBeUndefined();
        expect(compileMatchQuery('  ,;: -- () * "')).toBeUndefined();
    });

    it('never lets FTS5 operators, column filters or NEAR change the meaning', () => {
        expect(compileMatchQuery('NEAR(a b) AND c OR NOT d')).toBe('"NEAR" OR "a" OR "b" OR "AND" OR "c" OR "OR" OR "NOT" OR "d"');
        expect(compileMatchQuery('path:secret -content:x ^start (a)')).toBe('"path" OR "secret" OR "content" OR "x" OR "start" OR "a"');
    });

    it('never emits a quote that came from the input', () => {
        expect(compileMatchQuery('a"b"c"d"" e')).toBe('"a" OR "b" OR "c" OR "d" OR "e"');
    });

    it('keeps only the first 64 terms', () => {
        expect(MAX_QUERY_TERMS).toBe(64);
        const words = Array.from({ length: 100 }, (_, index) => `w${index}`);
        const compiled = compileMatchQuery(words.join(' '))!;
        expect(compiled.split(' OR ')).toHaveLength(64);
        expect(compiled.endsWith('"w63"')).toBe(true);
    });

    it('keeps exactly 64 terms when it is given exactly 64', () => {
        const words = Array.from({ length: 64 }, (_, index) => `w${index}`);
        expect(compileMatchQuery(words.join(' '))!.split(' OR ')).toHaveLength(64);
    });

    it('counts the words inside a phrase against the cap, cutting a phrase that crosses it', () => {
        const singles = Array.from({ length: 62 }, (_, index) => `w${index}`);
        const crossed = compileMatchQuery(`${singles.join(' ')} "a b c d" tail`)!.split(' OR ');
        expect(crossed).toHaveLength(63);
        expect(crossed.slice(61)).toEqual(['"w61"', '"a b"']);
        expect(compileMatchQuery(`${singles.join(' ')} "a b c d"* tail`)!.split(' OR ').slice(61)).toEqual(['"w61"', '"a b"*']);
        expect(compileMatchQuery(`${singles.join(' ')} a "b c d"`)!.split(' OR ').slice(61)).toEqual(['"w61"', '"a"', '"b"']);
    });

    it('drops a phrase, and everything after it, when no word of the budget remains', () => {
        const singles = Array.from({ length: 64 }, (_, index) => `w${index}`);
        const compiled = compileMatchQuery(`${singles.join(' ')} "a b" tail`)!;
        expect(compiled.split(' OR ')).toHaveLength(64);
        expect(compiled.endsWith('"w63"')).toBe(true);
    });

    it('keeps a phrase that exactly fills the budget, and stops there', () => {
        const singles = Array.from({ length: 62 }, (_, index) => `w${index}`);
        expect(compileMatchQuery(`${singles.join(' ')} "a b" tail`)!.split(' OR ').slice(61)).toEqual(['"w61"', '"a b"']);
    });

    it('cuts a single phrase of 100 words to its first 64', () => {
        const words = Array.from({ length: 100 }, (_, index) => `w${index}`);
        const compiled = compileMatchQuery(`"${words.join(' ')}"`)!;
        expect(compiled).toBe(`"${words.slice(0, 64).join(' ')}"`);
    });
});

import { describe, expect, it } from 'bun:test';
import { alignJournal, type LocatedRow } from '../../../../tools/migrate/verify/journal-order';

const T1 = '2026-01-01T00:00:00.001Z';
const T2 = '2026-01-01T00:00:00.002Z';
const T9 = '2026-01-01T00:00:00.009Z';

function want(sortKey: string, values: Record<string, unknown>): LocatedRow {
    return { keys: { PK: 'SESSION_JOURNAL#perch', SK: sortKey }, values };
}

/** One summary per pair: which sort key was paired with which found `tag`, and its order flag. */
function summary(result: ReturnType<typeof alignJournal>): [string, unknown, boolean][] {
    return result.pairs.map(({ row, actual, inOrder }) => [row.keys.SK, actual.tag, inOrder]);
}

describe('journal alignment', () => {
    it('walks the expected rows in legacy sort-key order, keeping rows that share a sort key in the given order', () => {
        const rows = [want('c', { role: 'r' }), want('a', { role: 'r' }), want('b', { role: 'r' }), want('b', { role: 'q' })];
        const result = alignJournal(rows, []);
        expect(result.pairs).toEqual([]);
        expect(result.extra).toEqual([]);
        expect(result.missing).toEqual([rows[1], rows[2], rows[3], rows[0]]);
    });

    it('lists unpaired found rows in the order they were read', () => {
        const found = [{ tag: 1, role: 'x' }, { tag: 2, role: 'y' }, { tag: 3, role: 'z' }];
        const result = alignJournal([], found);
        expect(result.extra).toEqual(found);
        expect(result.missing).toEqual([]);
    });

    it('pairs identical bodies first-come: the first expected row takes the first found row', () => {
        const body = { type: 'shutdown' };
        const result = alignJournal(
            [want('1', { role: 'perch', at: T1, entry: body }), want('2', { role: 'perch', at: T1, entry: body })],
            [{ tag: 'first', role: 'perch', at: T1, entry: body }, { tag: 'second', role: 'perch', at: T1, entry: body }]
        );
        expect(summary(result)).toEqual([['1', 'first', true], ['2', 'second', true]]);
    });

    it('pairs by role and body before body alone', () => {
        const body = { type: 'shutdown' };
        const result = alignJournal(
            [want('1', { role: 'conversation', at: T1, entry: body }), want('2', { role: 'perch', at: T1, entry: body })],
            [{ tag: 'perch', role: 'perch', at: T1, entry: body }, { tag: 'conversation', role: 'conversation', at: T1, entry: body }]
        );
        expect(summary(result)).toEqual([['1', 'conversation', true], ['2', 'perch', true]]);
    });

    it('pairs a row whose role changed by its body alone', () => {
        const result = alignJournal(
            [want('1', { role: 'conversation', at: T1, entry: { n: 1 } }), want('2', { role: 'conversation', at: T2, entry: { n: 2 } })],
            [{ tag: 'two', role: 'perch', at: T2, entry: { n: 2 } }, { tag: 'one', role: 'perch', at: T1, entry: { n: 1 } }]
        );
        expect(summary(result)).toEqual([['1', 'one', true], ['2', 'two', false]]);
    });

    it('pairs a row whose body is damaged by role and time', () => {
        const result = alignJournal(
            [want('1', { role: 'perch', at: T1, entry: { n: 1 } }), want('2', { role: 'perch', at: T2, entry: { n: 2 } })],
            [{ tag: 'two', role: 'perch', at: T2, entry: { n: 'damaged' } }, { tag: 'one', role: 'perch', at: T1, entry: { n: 'bad' } }]
        );
        expect(summary(result)).toEqual([['1', 'one', true], ['2', 'two', false]]);
    });

    it('does not pair a damaged row across roles at the same time', () => {
        const result = alignJournal(
            [want('1', { role: 'conversation', at: T1, entry: { n: 1 } }), want('2', { role: 'perch', at: T1, entry: { n: 2 } })],
            [{ tag: 'perch', role: 'perch', at: T1, entry: { n: 'x' } }, { tag: 'conversation', role: 'conversation', at: T1, entry: { n: 'y' } }]
        );
        expect(summary(result)).toEqual([['1', 'conversation', true], ['2', 'perch', true]]);
    });

    it('pairs a row damaged in time and body by role alone', () => {
        const result = alignJournal(
            [want('1', { role: 'conversation', at: T1, entry: { n: 1 } }), want('2', { role: 'perch', at: T2, entry: { n: 2 } })],
            [{ tag: 'perch', role: 'perch', at: T9, entry: { n: 'x' } }, { tag: 'conversation', role: 'conversation', at: T9, entry: { n: 'y' } }]
        );
        expect(summary(result)).toEqual([['1', 'conversation', true], ['2', 'perch', true]]);
    });

    it('treats object member order, numbers and booleans as part of a body, but not the order members are written in', () => {
        const result = alignJournal(
            [want('1', { role: 'perch', at: T1, entry: { x: 1, y: true, z: { p: 1, q: 2 } } }), want('2', { role: 'perch', at: T1, entry: { x: 2, y: false, z: { p: 3, q: 4 } } })],
            [{ tag: 'two', role: 'perch', at: T1, entry: { z: { q: 4, p: 3 }, y: false, x: 2 } }, { tag: 'one', role: 'perch', at: T1, entry: { z: { q: 2, p: 1 }, y: true, x: 1 } }]
        );
        expect(summary(result)).toEqual([['1', 'one', true], ['2', 'two', false]]);
    });

    it('distinguishes array members by position and tolerates a null body', () => {
        const result = alignJournal(
            [want('1', { role: 'perch', at: T1, entry: { ids: ['a', 'b'] } }), want('2', { role: 'perch', at: T1, entry: { ids: ['b', 'a'] } }), want('3', { role: 'perch', at: T2, entry: { n: 3 } })],
            [{ tag: 'two', role: 'perch', at: T1, entry: { ids: ['b', 'a'] } }, { tag: 'one', role: 'perch', at: T1, entry: { ids: ['a', 'b'] } }, { tag: 'null', role: 'perch', at: T2, entry: null }]
        );
        expect(summary(result)).toEqual([['1', 'one', true], ['2', 'two', false], ['3', 'null', true]]);
    });

    it('flags a row out of order against the latest in-order row of its role, not against an earlier out-of-order one', () => {
        const rows = ['1', '2', '3'].map(sortKey => want(sortKey, { role: 'perch', at: T1, entry: { sortKey } }));
        const result = alignJournal(rows, [
            { tag: '2', role: 'perch', at: T1, entry: { sortKey: '2' } },
            { tag: '3', role: 'perch', at: T1, entry: { sortKey: '3' } },
            { tag: '1', role: 'perch', at: T1, entry: { sortKey: '1' } },
        ]);
        expect(summary(result)).toEqual([['1', '1', true], ['2', '2', false], ['3', '3', false]]);
    });

    it('keeps order per role', () => {
        const result = alignJournal(
            [want('1', { role: 'conversation', entry: { n: 1 } }), want('2', { role: 'perch', entry: { n: 2 } })],
            [{ tag: 'perch', role: 'perch', entry: { n: 2 } }, { tag: 'conversation', role: 'conversation', entry: { n: 1 } }]
        );
        expect(summary(result)).toEqual([['1', 'conversation', true], ['2', 'perch', true]]);
    });

    it('lists unpaired expected rows in sort-key order after the pairs', () => {
        const first = want('1', { role: 'perch', entry: { n: 1 } });
        const second = want('2', { role: 'conversation', entry: { n: 2 } });
        const third = want('3', { role: 'perch', entry: { n: 3 } });
        const result = alignJournal([third, second, first], [{ tag: 'only', role: 'perch', entry: { n: 1 } }]);
        expect(summary(result)).toEqual([['1', 'only', true]]);
        expect(result.missing).toEqual([second, third]);
        expect(result.extra).toEqual([]);
    });
});

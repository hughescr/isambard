import { describe, expect, test } from 'bun:test';
import { compareFusedRanks, fuseByReciprocalRank } from '../../../src/agent/memory-content-search';

describe('fuseByReciprocalRank', () => {
    test('returns nothing for no rankings or only empty rankings', () => {
        expect(fuseByReciprocalRank([], 5)).toEqual([]);
        expect(fuseByReciprocalRank([[], []], 5)).toEqual([]);
    });

    test('scores rank r as 1 / (60 + r) with ranks starting at 1, and keeps a single list in its own order', () => {
        expect(fuseByReciprocalRank([['a', 'b', 'c']], 10)).toEqual([
            { path: 'a', score: 1 / 61 },
            { path: 'b', score: 1 / 62 },
            { path: 'c', score: 1 / 63 },
        ]);
    });

    test('sums the scores of a path that appears in both lists, so it outranks paths in one list', () => {
        expect(fuseByReciprocalRank([['x', 'y'], ['y']], 10)).toEqual([
            { path: 'y', score: 1 / 62 + 1 / 61 },
            { path: 'x', score: 1 / 61 },
        ]);
    });

    test('orders a four-path fusion by summed score', () => {
        // a: 1/61; b: 1/62 + 1/62; c: 1/63 + 1/61; d: 1/63
        expect(fuseByReciprocalRank([['a', 'b', 'c'], ['c', 'b', 'd']], 10)).toEqual([
            { path: 'c', score: 1 / 63 + 1 / 61 },
            { path: 'b', score: 1 / 62 + 1 / 62 },
            { path: 'a', score: 1 / 61 },
            { path: 'd', score: 1 / 63 },
        ]);
    });

    test('orders equal scores by path ascending whichever list each path came from', () => {
        expect(fuseByReciprocalRank([['z'], ['a']], 10).map(hit => hit.path)).toEqual(['a', 'z']);
        expect(fuseByReciprocalRank([['a'], ['z']], 10).map(hit => hit.path)).toEqual(['a', 'z']);
        expect(fuseByReciprocalRank([['b', 'a'], ['a', 'b']], 10).map(hit => hit.path)).toEqual(['a', 'b']);
    });

    test.each([
        [['a'], ['m'], ['z']],
        [['a'], ['z'], ['m']],
        [['m'], ['a'], ['z']],
        [['m'], ['z'], ['a']],
        [['z'], ['a'], ['m']],
        [['z'], ['m'], ['a']],
    ])('orders a three-way tie by path whatever the order the paths arrive in (%j, %j, %j)', (first, second, third) => {
        expect(fuseByReciprocalRank([first, second, third], 10).map(hit => hit.path)).toEqual(['a', 'm', 'z']);
    });

    test('orders equal scores by code unit, not by locale', () => {
        expect(fuseByReciprocalRank([['b'], ['B']], 10).map(hit => hit.path)).toEqual(['B', 'b']);
    });

    test.each([
        ['a-path', 'z-path'],
        ['z-path', 'a-path'],
    ])('treats the equal sums 1/66 + 1/99 and 1/72 + 1/88 as a tie, by path, whichever path has the larger float (%s ranks 6 and 39, %s ranks 12 and 28)', (six, twelve) => {
        // Both sums are exactly 5/198, but in floating point the first is larger by one unit in the last place.
        const keyword = Array.from({ length: 12 }, (_unused, index) => `kw-filler-${index}`);
        const vector = Array.from({ length: 39 }, (_unused, index) => `vec-filler-${index}`);
        keyword[5] = six;
        keyword[11] = twelve;
        vector[27] = twelve;
        vector[38] = six;

        const fused = fuseByReciprocalRank([keyword, vector], 100);

        expect(fused.find(hit => hit.path === six)!.score).not.toBe(fused.find(hit => hit.path === twelve)!.score);
        expect(fused.map(hit => hit.path).filter(path => path === six || path === twelve)).toEqual(['a-path', 'z-path']);
    });

    test('keeps only the best limit paths', () => {
        const rankings = [['a', 'b', 'c'], ['c', 'b', 'd']];

        expect(fuseByReciprocalRank(rankings, 2).map(hit => hit.path)).toEqual(['c', 'b']);
        expect(fuseByReciprocalRank(rankings, 1).map(hit => hit.path)).toEqual(['c']);
        expect(fuseByReciprocalRank(rankings, 4).map(hit => hit.path)).toEqual(['c', 'b', 'a', 'd']);
        expect(fuseByReciprocalRank(rankings, 9).map(hit => hit.path)).toEqual(['c', 'b', 'a', 'd']);
    });

    test('does not change the rankings it is given', () => {
        const rankings = [['b', 'a'], ['a']];

        fuseByReciprocalRank(rankings, 1);

        expect(rankings).toEqual([['b', 'a'], ['a']]);
    });
});

describe('compareFusedRanks', () => {
    const rank = (path: string, score: number) => ({ path, score });

    test('puts the higher score first', () => {
        expect(compareFusedRanks(rank('z', 0.5), rank('a', 0.25))).toBeLessThan(0);
        expect(compareFusedRanks(rank('a', 0.25), rank('z', 0.5))).toBeGreaterThan(0);
    });

    test('lets a difference above the tolerance decide, whatever the paths', () => {
        expect(compareFusedRanks(rank('z', 0.5 + 1e-9), rank('a', 0.5))).toBeLessThan(0);
        expect(compareFusedRanks(rank('a', 0.5), rank('z', 0.5 + 1e-9))).toBeGreaterThan(0);
    });

    test('treats scores within one part in 10^12 as tied, the boundary included, and orders them by path', () => {
        expect(compareFusedRanks(rank('b', 0), rank('a', 1e-12))).toBe(1);
        expect(compareFusedRanks(rank('a', 1e-12), rank('b', 0))).toBe(-1);
        expect(compareFusedRanks(rank('z', 0.5), rank('a', 0.5 + 1e-15))).toBe(1);
        expect(compareFusedRanks(rank('a', 0.5), rank('z', 0.5 + 1e-15))).toBe(-1);
    });

    test('orders tied paths by code unit and treats the same path and score as equal', () => {
        expect(compareFusedRanks(rank('a', 1), rank('b', 1))).toBe(-1);
        expect(compareFusedRanks(rank('b', 1), rank('a', 1))).toBe(1);
        expect(compareFusedRanks(rank('B', 1), rank('a', 1))).toBe(-1);
        expect(compareFusedRanks(rank('a', 1), rank('a', 1))).toBe(0);
    });
});

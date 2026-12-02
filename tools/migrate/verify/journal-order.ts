import type { Keys } from './model';

export interface LocatedRow {
    keys:   Keys
    values: Record<string, unknown>
}

type Row = Record<string, unknown>;

// Use structurally equal JSON as an identity hint; JSON object member order is not persisted information.
// An array becomes an object keyed by its indices, which is as good a hint and needs no second branch.
function canonical(value: unknown): unknown {
    if(value !== null && typeof value === 'object') {
        const members = new Map(Object.entries(value));
        // The default sort compares UTF-16 code units, which is a total order on distinct keys.
        // eslint-disable-next-line typescript/require-array-sort-compare -- a comparator would only restate code-unit order, and needs a branch for equal keys that cannot occur here.
        return Object.fromEntries([...members.keys()].toSorted().map(key => [key, canonical(members.get(key))]));
    }
    return value;
}

/** Pair equal bodies first, then damaged bodies by the available role/time identity. Never guess an assigned ID. */
export function alignJournal(expected: LocatedRow[], found: Row[]): { pairs: { row: LocatedRow, actual: Row, inOrder: boolean }[], missing: LocatedRow[], extra: Row[] } {
    // Sort the distinct sort keys, not the rows: rows that share one keep their given order.
    const bySortKey = Map.groupBy(expected, row => row.keys.SK);
    // eslint-disable-next-line typescript/require-array-sort-compare -- code-unit order is the legacy order; a comparator would only restate it, with an equal-keys branch that cannot occur among distinct keys.
    const byLegacyOrder = [...bySortKey.keys()].toSorted().flatMap(sortKey => bySortKey.get(sortKey)!);
    const paired = new Map<LocatedRow, Row>();
    const used = new Set<Row>();
    for(const columns of [['role', 'entry'], ['entry'], ['role', 'at'], ['role']]) {
        const key = (row: Row): string => JSON.stringify(columns.map(column => canonical(row[column])));
        const groups = Map.groupBy(found.filter(row => !used.has(row)).toReversed(), key);
        for(const row of byLegacyOrder) {
            if(!paired.has(row)) {
                const actual = groups.get(key(row.values))?.pop();
                if(actual) {
                    paired.set(row, actual);
                    used.add(actual);
                }
            }
        }
    }
    // SQLite sorted the 64-bit IDs. Compare ranks, not the potentially rounded JS numbers.
    const rank = new Map(found.map((row, position) => [row, position]));
    const last = new Map<unknown, number>();
    const pairs = [];
    const missing = [];
    for(const row of byLegacyOrder) {
        const actual = paired.get(row);
        if(!actual) {
            missing.push(row);
            continue;
        }
        const prior = last.get(row.values.role);
        // Paired rows are references into `found`, the same array that built `rank`.
        const position = rank.get(actual)!;
        // Stryker disable next-line EqualityOperator: distinct paired rows have distinct ranks, so `>` and `>=` agree.
        const inOrder = prior === undefined || position > prior;
        pairs.push({ row, actual, inOrder });
        if(inOrder) {
            last.set(row.values.role, position);
        }
    }
    return { pairs, missing, extra: found.filter(row => !used.has(row)) };
}

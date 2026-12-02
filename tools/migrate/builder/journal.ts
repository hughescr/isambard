/**
 * The session journal (#155, design §5.5, §8.2 step 4).
 *
 * The auto-incrementing `id` replaces the legacy sort key `<ISO time>#<sequence>`, so the insert
 * order is the order the runtime reads back (`ORDER BY at, id`). Rows are inserted by their legacy
 * sort key in code-unit order, which is DynamoDB's order for these ASCII keys, then by role: every
 * role's entries keep their old sort-key order, so entries of the same millisecond keep theirs.
 * `entry` is the JSON text of the validated entry, as the runtime's `append` writes it; `at` and
 * `type` are the entry's own; `expires_at` is the legacy `TTL`.
 *
 * @module tools/migrate/builder/journal
 */
import type { LiveRows } from '../cutoff';
import { compareText } from '../legacy/shared';
import { BuildError, insert, type BuildContext } from './insert';

type JournalRow = LiveRows['sessionJournal'][number];

function bySortKeyThenRole(left: JournalRow, right: JournalRow): number {
    return compareText(left.value.sortKey, right.value.sortKey) || compareText(left.value.role, right.value.role);
}

function sameKeys(left: JournalRow, right: JournalRow): boolean {
    return left.keys.PK === right.keys.PK && left.keys.SK === right.keys.SK;
}

/**
 * The auto-incrementing `id` would silently accept two rows with the same legacy keys, so the build
 * stops on them: in the sorted rows they are adjacent. Each repeated key is named once.
 */
function refuseDuplicateKeys(sorted: readonly JournalRow[]): void {
    const duplicated = sorted.filter((row, index) => index > 0 && sameKeys(sorted[index - 1], row) && !(index > 1 && sameKeys(sorted[index - 2], row)));
    if(duplicated.length > 0) {
        throw new BuildError('sessionJournal', duplicated.map(row => row.keys), 'the same journal key appears more than once');
    }
}

export function writeJournal(context: BuildContext, rows: LiveRows['sessionJournal']): void {
    const sorted = rows.toSorted(bySortKeyThenRole);
    refuseDuplicateKeys(sorted);
    for(const row of sorted) {
        const { role, at, type, entry } = row.value;
        insert(context, 'session_journal', row, { role, at, type, entry: JSON.stringify(entry), expires_at: row.expiresAt ?? null });
    }
}

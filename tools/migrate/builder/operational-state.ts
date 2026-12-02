/**
 * Operational state (#155, design §5.6, §8.2 step 4): the owner is the legacy key's suffix after
 * `OPERATIONAL_STATE#`, the name is the legacy sort key, and `content` is the stored text
 * verbatim, valid JSON or not (validity stays the reader's decision).
 *
 * @module tools/migrate/builder/operational-state
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

export function writeOperationalState(context: BuildContext, rows: LiveRows['operationalState']): void {
    for(const row of rows) {
        const { owner, name, content, updatedAt } = row.value;
        insert(context, 'operational_state', row, { owner, name, content, updated_at: updatedAt });
    }
}

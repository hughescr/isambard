/**
 * The outbox (#155, design §5.7, §8.2 steps 4 and the preflight): no outbox rows are migrated. A
 * queued item carries an epoch tied to the old process, so copying it does not guarantee delivery,
 * and the outbox must be empty at cutover. The preflight already fails on any outbox row; if one
 * still reaches the build, the build stops and names every such row rather than drop it.
 *
 * @module tools/migrate/builder/outbox
 */
import type { LiveRows } from '../cutoff';
import { BuildError } from './insert';

export function refuseOutbox(rows: LiveRows['outbox']): void {
    if(rows.length > 0) {
        throw new BuildError('outbox', rows.map(row => row.keys), 'the outbox must be empty at cutover; queued items are never copied');
    }
}

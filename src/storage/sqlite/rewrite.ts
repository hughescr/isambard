/**
 * Rewriting the database file (#218), to remove what earlier deletes and updates left in it.
 *
 * SQLite does not clear deleted text by default: it stays in free space of the file and in the WAL.
 * `secure_delete` clears only what is deleted after it is set, so only a `VACUUM` removes older
 * remains. In WAL mode the old frames go away only at a checkpoint that resets the log.
 */
import type { Database } from 'bun:sqlite';
import { StorageError } from '@/errors';

/**
 * Rebuilds the file from its live rows and empties the WAL. It blocks for a time that grows with the
 * file size, and needs free disk space of up to twice that size. Row ids stay the same, because every
 * table has an INTEGER PRIMARY KEY or an index: VACUUM renumbers only tables with neither.
 *
 * @throws when another connection holds the write lock for longer than the busy timeout, or still
 * reads an older state, so that the old content cannot go away yet; run it again later
 */
export function rewriteDatabaseFile(db: Database): void {
    db.run('VACUUM');
    // The pragma always returns exactly one row.
    const { busy } = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
    if(busy !== 0) {
        throw new StorageError('The WAL could not be emptied: another connection still uses the database');
    }
}

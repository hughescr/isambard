/**
 * Rewriting the database file (#218), to remove what earlier deletes and updates left in it.
 *
 * SQLite does not clear deleted text by default (`secure_delete` is off in Homebrew's build): it
 * stays in free pages, in the free space of pages in use and in the WAL. `secure_delete` clears
 * only what is deleted after it is set, so it cannot remove older remains; a `VACUUM` can, because
 * it builds the whole file again from the live rows. In WAL mode the new content reaches the main
 * file, and the old WAL frames go away, only at a checkpoint that resets the log.
 */
import type { Database } from 'bun:sqlite';
import { StorageError } from '@/errors';

/**
 * Rebuilds the file from its live rows and empties the WAL. Synchronous, and it blocks: the cost
 * grows with the file size, and it needs free disk space of up to twice that size. Row ids stay the same
 * in every table of this schema, the vector tables included (each has an INTEGER PRIMARY KEY or an
 * index, and VACUUM renumbers only tables with neither).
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

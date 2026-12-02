/**
 * Builds the SQLite file from the decoded, cutoff-filtered legacy rows (#155, design §5, §8.2
 * step 4).
 *
 * The database must already hold the production schema at the current `user_version`, created by
 * the shared `openDatabase`/`migrate` path, with foreign keys enforced; anything else is refused
 * before a row is written, and inside the transaction every table must exist and be empty. The
 * whole build is one `BEGIN IMMEDIATE` transaction: any row that
 * cannot be represented, any constraint failure, duplicate key or orphan child throws a
 * `BuildError` naming the store and the legacy keys, and everything rolls back. Parents are
 * written before children whatever the input order, and the rowid tables (`memories`,
 * `session_journal`) are written in a fixed order, so the same set of rows always builds the same
 * logical database. The vector tables are not created here: the embedding worker creates and
 * fills them after cutover (design §6).
 *
 * @module tools/migrate/builder/build
 */
import type { Database } from 'bun:sqlite';
import type { LiveRows } from '../cutoff';
import { writeApprovedActions } from './approved-actions';
import { writeCalendars } from './calendar';
import { writeChannels } from './channels';
import { writeContacts } from './contacts';
import { BuildRefusedError, createContext, TABLES, type TableCounts } from './insert';
import { writeJournal } from './journal';
import { writeMemories, type MemoryNormalizations } from './memory';
import { writeOperationalState } from './operational-state';
import { refuseOutbox } from './outbox';
import { writeRejections } from './rejections';
import { writeResume } from './resume';
import { writeSagas } from './saga';
import { immediateTransaction, readUserVersion, SCHEMA_VERSION } from '@/storage';

/** What one build wrote, for the report (design §8.2 step 6). */
export interface BuildResult {
    /** Rows inserted per table. */
    readonly rows:           TableCounts
    /** Distinct tags of the permanent memories (no expiry) written, to set against the legacy tag counters (information only). */
    readonly distinctTags:   number
    readonly normalizations: MemoryNormalizations
}

function refuseUnfitDatabase(db: Database): void {
    const version = readUserVersion(db);
    if(version !== SCHEMA_VERSION) {
        throw new BuildRefusedError(`the database is at schema version ${version}, not ${SCHEMA_VERSION}`);
    }
    // The pragma always returns exactly one row.
    const { foreign_keys: foreignKeys } = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get() as { foreign_keys: number };
    if(foreignKeys !== 1) {
        throw new BuildRefusedError('the connection does not enforce foreign keys');
    }
}

/**
 * Inside the transaction, before the first insert: every table the build writes (or, for the
 * outbox, must leave empty) must exist and be empty, so a database with the right version but a
 * damaged schema, or one that already holds rows, is refused rather than built into.
 */
function refuseUnfitTables(db: Database): void {
    const present = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
    const missing = TABLES.find(table => !present.has(table));
    if(missing !== undefined) {
        throw new BuildRefusedError(`the database has no table ${missing}`);
    }
    // One query for every table; the rows come back in the order of TABLES.
    const occupied = db.query<{ name: string }, []>(TABLES.map(table => `SELECT '${table}' AS name WHERE EXISTS (SELECT 1 FROM ${table})`).join(' UNION ALL ')).all().at(0);
    if(occupied !== undefined) {
        throw new BuildRefusedError(`the table ${occupied.name} is not empty`);
    }
}

/** Writes every live row into `db` in one transaction and returns the row counts and normalization lists. */
export function buildDatabase(db: Database, live: LiveRows): BuildResult {
    refuseUnfitDatabase(db);
    return immediateTransaction(db, () => {
        refuseUnfitTables(db);
        refuseOutbox(live.outbox);
        const context = createContext(db);
        const normalizations = writeMemories(context, live.memory);
        writeContacts(context, live.contact, live.allowlistPerson);
        writeCalendars(context, live.calendar);
        writeChannels(context, live.discordChannel);
        writeJournal(context, live.sessionJournal);
        writeResume(context, live.sessionResume);
        writeOperationalState(context, live.operationalState);
        writeSagas(context, live.allowlistSaga);
        writeApprovedActions(context, live.approvedAction, live.adminPing);
        writeRejections(context, live.bskyRejection);
        // Permanent memories only (no expiry), as the production tag counts are; count() always returns exactly one row.
        const { n: distinctTags } = db.query<{ n: number }, []>(
            'SELECT count(DISTINCT memory_tags.tag) AS n FROM memory_tags JOIN memories ON memories.id = memory_tags.memory_id WHERE memories.expires_at IS NULL'
        ).get() as { n: number };
        return { rows: context.counts, distinctTags, normalizations };
    });
}

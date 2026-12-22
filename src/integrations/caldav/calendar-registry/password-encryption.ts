/**
 * The start-time work on the stored CalDAV passwords (#218): check that the key decrypts every
 * encrypted one, encrypt every plain-text one, and remove plain-text remains from the file.
 *
 * One `operational_state` row records how far that has come. Without the row no password in this
 * file was ever encrypted, so every value is plain text, whatever it begins with. With it, a value
 * with the encrypted prefix is encrypted, and one without is plain text that an older build wrote.
 */
import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { immediateTransaction, isEncryptedColumnValue, rewriteDatabaseFile, type ColumnCell, type ColumnCipher, type OperationalStateKey } from '@/storage';

const PROGRESS_KEY: OperationalStateKey = { owner: 'caldav', name: 'password-encryption' };
/** Every password is encrypted, but the file can still hold remains of plain text. */
const REMAINS_LEFT = JSON.stringify({ plainTextRemains: true });
const DONE = JSON.stringify({ plainTextRemains: false });

/**
 * The cell of a stored password. Its row identity is the scope and the server id: an edit of a
 * registration deletes the scope's rows and inserts them again with new positions, but it copies
 * both of these. Two servers of one scope can have the same id (nothing makes it unique); each
 * password then decrypts in either row, which the binding cannot tell apart.
 */
export function passwordCell(scope: string, serverId: string): ColumnCell {
    return { table: 'calendar_servers', column: 'password', row: [scope, serverId] };
}

function readProgress(db: Database): string | undefined {
    return db.query<{ content: string }, { owner: string, name: string }>(
        'SELECT content FROM operational_state WHERE owner = $owner AND name = $name'
    ).get({ ...PROGRESS_KEY })?.content;
}

function writeProgress(db: Database, content: string): void {
    db.query(`
        INSERT INTO operational_state (owner, name, content, updated_at) VALUES ($owner, $name, $content, $now)
        ON CONFLICT (owner, name) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
    `).run({ ...PROGRESS_KEY, content, now: new Date().toISOString() });
}

/**
 * Decrypts every encrypted password, to check the key, and encrypts every plain-text one, all in
 * one transaction. When one does not decrypt, nothing changes.
 *
 * @throws ColumnDecryptionError when an encrypted password does not decrypt
 */
export function encryptStoredPasswords(db: Database, cipher: ColumnCipher): void {
    const encrypted = immediateTransaction(db, () => {
        const neverEncrypted = readProgress(db) === undefined;
        const rows = db.query<{ scope: string, position: number, serverId: string, password: string }, []>(
            'SELECT scope, position, server_id AS serverId, password FROM calendar_servers'
        ).all();
        const update = db.query('UPDATE calendar_servers SET password = $password WHERE scope = $scope AND position = $position');
        let count = 0;
        for(const { scope, position, serverId, password } of rows) {
            const cell = passwordCell(scope, serverId);
            if(neverEncrypted || !isEncryptedColumnValue(password)) {
                update.run({ scope, position, password: cipher.encrypt(password, cell) });
                count++;
            } else {
                cipher.decrypt(password, cell);
            }
        }
        // Also with no password to encrypt: the file can hold remains of servers removed earlier.
        if(neverEncrypted || count > 0) {
            writeProgress(db, REMAINS_LEFT);
        }
        return count;
    });
    if(encrypted > 0) {
        logger.info({ encrypted, msg: 'Plain-text calendar passwords encrypted' });
    }
}

/**
 * A database error as plain values for a log line: the logger prints an Error object without its
 * message. Leaves out the stack, the cause and any other property.
 */
export function databaseErrorForLog(error: unknown): { code: unknown, message: string } {
    return { code: (error as { code?: unknown }).code, message: String(error) };
}

/**
 * Rewrites the database file once after passwords were encrypted, so that neither it nor its WAL
 * holds their plain text. A failure is logged and the next start tries again: the live passwords
 * are encrypted already, so calendars work meanwhile.
 */
export function removePlainTextRemains(db: Database): void {
    if(readProgress(db) === DONE) {
        return;
    }
    try {
        rewriteDatabaseFile(db);
        writeProgress(db, DONE);
        logger.info({ msg: 'Database file rewritten: no plain-text calendar password remains in it' });
    } catch (error) {
        logger.warn({ error: databaseErrorForLog(error), msg: 'Could not rewrite the database file; old plain-text calendar passwords can remain in it until a later start succeeds' });
    }
}

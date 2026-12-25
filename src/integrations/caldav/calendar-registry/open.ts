import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { CalendarRegistryBackend } from './backend';
import { encryptStoredPasswords, removePlainTextRemains } from './password-encryption';
import { withoutUrlCredentials } from './types';
import { ColumnDecryptionError } from '@/errors';
import { ColumnCipher } from '@/storage';

/** The registry, or why calendars are off. The reason is safe to log and to show to a user. */
export type CalendarRegistryOutcome = { readonly registry: CalendarRegistryBackend } | { readonly registry?: undefined, readonly unavailable: string };

/** Warns once about the servers whose stored URL holds a user name or password (#262). Changes nothing in the database. */
function warnAboutUrlCredentials(db: Database): void {
    const servers = db.query<{ scope: string, description: string, serverUrl: string }, []>(
        'SELECT scope, description, server_url AS serverUrl FROM calendar_servers ORDER BY scope, position'
    ).all()
        .filter(({ serverUrl }) => withoutUrlCredentials(serverUrl) !== serverUrl)
        .map(({ scope, description }) => ({ scope, description }));
    if(servers.length > 0) {
        logger.warn({ servers, msg: 'The stored URL of these calendar servers holds a user name or password in plain text; remove each server with /calendar and add it again without them' });
    }
}

/**
 * Opens the calendar registry with the key that encrypts its passwords. Without a usable key, or
 * when a stored password does not decrypt with it, there is no registry and nothing in the
 * database changes. Otherwise it first encrypts any plain-text password and removes the remains.
 * Synchronous: the one-time removal blocks while it rewrites the file. Any other database error,
 * such as a lock that another program holds, is thrown.
 */
export function openCalendarRegistry(db: Database, encryptionKey: string | undefined): CalendarRegistryOutcome {
    if(!encryptionKey) {
        return { unavailable: 'DATABASE_ENCRYPTION_KEY is not set' };
    }
    const cipher = ColumnCipher.fromBase64Key(encryptionKey);
    if(cipher === undefined) {
        return { unavailable: 'DATABASE_ENCRYPTION_KEY is not 32 bytes in base64' };
    }
    try {
        encryptStoredPasswords(db, cipher);
    } catch (error) {
        if(error instanceof ColumnDecryptionError) {
            return { unavailable: 'a stored calendar password cannot be decrypted with DATABASE_ENCRYPTION_KEY (nothing was changed)' };
        }
        throw error;
    }
    removePlainTextRemains(db);
    warnAboutUrlCredentials(db);
    return { registry: new CalendarRegistryBackend(db, cipher) };
}

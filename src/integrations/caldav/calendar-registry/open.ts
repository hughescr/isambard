import type { Database } from 'bun:sqlite';
import { CalendarRegistryBackend } from './backend';
import { encryptStoredPasswords, removePlainTextRemains } from './password-encryption';
import { ColumnDecryptionError } from '@/errors';
import { ColumnCipher } from '@/storage';

/** The registry, or why calendars are off. The reason is safe to log and to show to a user. */
export type CalendarRegistryOutcome = { readonly registry: CalendarRegistryBackend } | { readonly registry?: undefined, readonly unavailable: string };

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
    return { registry: new CalendarRegistryBackend(db, cipher) };
}

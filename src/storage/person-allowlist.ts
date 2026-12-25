import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import {
    CONTACT_ORDER,
    CONTACT_SELECT,
    contactsFromRows,
    type ContactRow
} from './contacts/backend';
import { type Contact, type ContactIdentifier, type ContactIdentifierKey, type PersonId, type PlatformType, contactIdentifierKey, createPersonId } from './contacts/types';
import { type PersonAllowlistEntry } from './person-allowlist-types';
import { immediateTransaction } from './sqlite/transaction';
import { ContactNotFoundError } from '@/errors';

/** Every allowlisted contact with its identifiers: one join of `allowlist`, `contacts` and `contact_identifiers`. */
const LOAD_ALLOWLISTED_CONTACTS = `${CONTACT_SELECT} JOIN allowlist a ON a.person_id = c.person_id ${CONTACT_ORDER}`;

/**
 * Inserts the membership row only when the contact exists (so an unknown person id changes zero
 * rows), and re-adding a member overwrites the row.
 */
const ADD_MEMBER = `INSERT INTO allowlist (person_id, added_at, added_by, notes)
SELECT $personId, $addedAt, $addedBy, $notes FROM contacts WHERE person_id = $personId
ON CONFLICT(person_id) DO UPDATE SET
  added_at = excluded.added_at,
  added_by = excluded.added_by,
  notes    = excluded.notes`;

interface AllowlistRow {
    person_id: string
    added_at:  string
    added_by:  string
    notes:     string | null
}

/**
 * Everything that a contact on the allowlist is allowed under: every platform+value identifier,
 * plus (when present) the Discord snowflake user id from `_internal.discordUserId` under the
 * 'discord' platform, so `isAllowed('discord', <id-or-username>)` matches either space.
 */
export function allowedIdentifiers(contact: Contact): ContactIdentifier[] {
    const discordUserId = contact._internal?.discordUserId;
    return [
        ...contact.identifiers,
        ...(discordUserId ? [{ platform: 'discord' as const, value: discordUserId }] : []),
    ];
}

/** {@link allowedIdentifiers} as the keys that `isAllowed` compares. */
function contactKeys(contact: Contact): ContactIdentifierKey[] {
    // Stryker disable next-line llm: contactIdentifierKey normalizes with toLowerCase then trim, which are idempotent and do not interact (lower-casing neither creates nor removes whitespace), so lower-casing or trimming the value first gives the same key.
    return allowedIdentifiers(contact).map(identifier => contactIdentifierKey(identifier.platform, identifier.value));
}

/**
 * The allowlist of people (#155): membership is a row in `allowlist`, which references
 * `contacts`. Nothing is kept in memory: every question is answered from the database, so a
 * changed contact counts from the next check on (#286).
 */
export class PersonAllowlist {
    /** @param db - The open database holding `contacts`, `contact_identifiers` and `allowlist`. */
    constructor(private readonly db: Database) {}

    /**
     * Read and validate every allowlisted contact. Each check starts here; the application also
     * calls it once at its start, to stop on a damaged contact.
     *
     * @throws {ZodError} if a stored contact is malformed
     */
    load(): Contact[] {
        return contactsFromRows(this.db.query<ContactRow, []>(LOAD_ALLOWLISTED_CONTACTS).all());
    }

    /**
     * Whether every one of `values` is an identifier, on `platform`, of a person on the allowlist.
     * Ask once for all the recipients of a message: each call reads the allowlist once. No value,
     * or an allowlist that cannot be read, is "not allowed", so the message goes to the owner for
     * approval.
     */
    isAllowed(platform: PlatformType, ...values: string[]): boolean {
        let contacts: Contact[];
        try {
            contacts = this.load();
        } catch (err: unknown) {
            logger.error({ err, platform, msg: 'PersonAllowlist cannot be read; nobody counts as allowed' });
            return false;
        }
        const allowed = new Set(contacts.flatMap(contact => contactKeys(contact)));
        // Stryker disable next-line llm: contactIdentifierKey normalizes with toLowerCase then trim, which are idempotent and do not interact (lower-casing neither creates nor removes whitespace), so lower-casing or trimming the value first gives the same key; an array length cannot be negative.
        return values.length > 0 && values.every(value => allowed.has(contactIdentifierKey(platform, value)));
    }

    /**
     * Whether a person has a membership row. This does not read their contact, so a member whose
     * contact is damaged can still be removed; a failed read throws.
     */
    isPersonAllowed(personId: PersonId): boolean {
        return this.db.query('SELECT 1 FROM allowlist WHERE person_id = $personId').get({ personId }) !== null;
    }

    /**
     * Add a person to the allowlist (one row). Adding a member again replaces its row.
     *
     * @throws {ContactNotFoundError} if no contact has this person id
     */
    async addPerson(personId: PersonId, opts: { notes?: string, addedBy: string }): Promise<void> {
        immediateTransaction(this.db, () => {
            this.addMember(personId, opts);
        });

        logger.info({ personId, msg: 'PersonAllowlist: person added' });
    }

    /** {@link addPerson} as one part of a larger change; call inside a transaction and log its commit. */
    addMember(personId: PersonId, opts: { notes?: string, addedBy: string }): void {
        const { changes } = this.db.query(ADD_MEMBER).run({
            personId,
            addedAt: new Date().toISOString(),
            addedBy: opts.addedBy,
            notes:   opts.notes ?? null,
        });
        if(changes < 1) {
            throw new ContactNotFoundError(personId);
        }
    }

    /** Remove a person from the allowlist (one row). */
    async removePerson(personId: PersonId): Promise<void> {
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM allowlist WHERE person_id = $personId').run({ personId });
        });

        logger.info({ personId, msg: 'PersonAllowlist: person removed' });
    }

    /**
     * List all allowed person entries, ordered by person id.
     */
    async list(): Promise<PersonAllowlistEntry[]> {
        const rows = this.db.query<AllowlistRow, []>('SELECT person_id, added_at, added_by, notes FROM allowlist ORDER BY person_id').all();
        return rows.map((row) => {
            const entry: PersonAllowlistEntry = {
                personId: createPersonId(row.person_id),
                addedAt:  row.added_at,
                // Stryker disable next-line llm: allowlist.added_by is declared NOT NULL, so the row value is never nullish and a `?? 'system'` fallback is unreachable.
                addedBy:  row.added_by,
            };
            if(row.notes !== null) {
                entry.notes = row.notes;
            }
            return entry;
        });
    }
}

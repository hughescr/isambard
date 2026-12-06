import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import {
    CONTACT_ORDER,
    CONTACT_SELECT,
    contactsFromRows,
    type ContactRow
} from './contacts/backend';
import { type Contact, type ContactIdentifierKey, type PersonId, type PlatformType, contactIdentifierKey, createPersonId } from './contacts/types';
import { type PersonAllowlistEntry } from './person-allowlist-types';
import { immediateTransaction } from './sqlite';
import { ContactNotFoundError } from '@/errors';

/** The allowlisted contacts with their identifiers: one join of `allowlist`, `contacts` and `contact_identifiers`. */
const ALLOWLISTED_CONTACTS = `${CONTACT_SELECT} JOIN allowlist a ON a.person_id = c.person_id`;

/** Every allowlisted contact. */
const LOAD_ALLOWLISTED_CONTACTS = `${ALLOWLISTED_CONTACTS} ${CONTACT_ORDER}`;

/** One person's contact, only when the person has a membership row: the same join, scoped to the person. */
const READ_MEMBER_CONTACT = `${ALLOWLISTED_CONTACTS} WHERE c.person_id = $personId ${CONTACT_ORDER}`;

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
 * The allowlist of people (#155): membership is a row in `allowlist`, which
 * references `contacts`. An in-memory lookup answers `isAllowed` and `isPersonAllowed`; `load`
 * rebuilds it.
 */
export class PersonAllowlist {
    /** Set of allowed personIds */
    private personIds = new Set<string>();

    /**
     * Reverse map: contactIdentifierKey(platform, value) → every person holding that identifier.
     * The schema lets two people share an identifier, so a key keeps all its owners; an entry
     * exists only while it has an owner.
     */
    private reverseMap = new Map<ContactIdentifierKey, Set<PersonId>>();

    /**
     * @param db - The open database holding `contacts`, `contact_identifiers` and `allowlist`. The
     *   allowlist reads the contact it indexes with its own synchronous join, so the read and the
     *   cache update share one turn.
     */
    constructor(private readonly db: Database) {}

    /**
     * Add reverse map entries for one contact: every platform+value identifier,
     * plus (when present) the Discord snowflake user id from `_internal.discordUserId`
     * indexed under the 'discord' platform alongside the username-keyed identifier.
     * This lets `isAllowed('discord', <id-or-username>)` match either space.
     */
    private static indexContact(reverseMap: Map<ContactIdentifierKey, Set<PersonId>>, contact: Contact): void {
        const discordUserId = contact._internal?.discordUserId;
        const keys = [
            // Stryker disable next-line llm: contactIdentifierKey normalizes with toLowerCase then trim, which are idempotent and do not interact (lower-casing neither creates nor removes whitespace), so lower-casing or trimming the value first gives the same key.
            ...contact.identifiers.map(identifier => contactIdentifierKey(identifier.platform, identifier.value)),
            ...(discordUserId ? [contactIdentifierKey('discord', discordUserId)] : []),
        ];
        for(const key of keys) {
            const owners = reverseMap.get(key) ?? new Set<PersonId>();
            owners.add(contact.personId);
            reverseMap.set(key, owners);
        }
    }

    /**
     * Load the allowlist and build the reverse map from the contacts, in one query. The state is
     * replaced only once the whole result has been read and validated.
     */
    async load(): Promise<void> {
        const contacts = contactsFromRows(this.db.query<ContactRow, []>(LOAD_ALLOWLISTED_CONTACTS).all());
        const personIds = new Set<string>();
        const reverseMap = new Map<ContactIdentifierKey, Set<PersonId>>();
        for(const contact of contacts) {
            personIds.add(contact.personId);
            PersonAllowlist.indexContact(reverseMap, contact);
        }
        this.personIds = personIds;
        this.reverseMap = reverseMap;

        logger.info({ count: this.personIds.size, msg: 'PersonAllowlist loaded' });
    }

    /**
     * Check if a platform+value identifier belongs to an allowed person: at least one of its
     * owners must be in the set of allowed person ids. The cache is never trusted to hold only
     * members, because a wrong "allowed" lets a message past the owner's approval.
     * O(1) — a map lookup, then a set lookup per owner (almost always one).
     */
    isAllowed(platform: PlatformType, value: string): boolean {
        // Stryker disable next-line llm: contactIdentifierKey normalizes with toLowerCase then trim, which are idempotent and do not interact (lower-casing neither creates nor removes whitespace), so lower-casing or trimming the value first gives the same key.
        const owners = this.reverseMap.get(contactIdentifierKey(platform, value));
        if(owners === undefined) {
            return false;
        }
        for(const owner of owners) {
            if(this.personIds.has(owner)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Check if a personId is directly allowed.
     */
    isPersonAllowed(personId: PersonId): boolean {
        return this.personIds.has(personId);
    }

    /**
     * Add a person to the allowlist (one row), then update the in-memory state. Adding a member
     * again replaces its row.
     *
     * @throws {ContactNotFoundError} if no contact has this person id
     */
    async addPerson(personId: PersonId, opts: { notes?: string, addedBy: string }): Promise<void> {
        immediateTransaction(this.db, () => {
            const { changes } = this.db.query(ADD_MEMBER).run({
                personId,
                addedAt: new Date().toISOString(),
                addedBy: opts.addedBy,
                notes:   opts.notes ?? null,
            });
            if(changes < 1) {
                throw new ContactNotFoundError(personId);
            }
        });

        // No await between the commit above and the cache update below: a removePerson cannot run in the gap.
        this.syncMember(personId);

        logger.info({ personId, msg: 'PersonAllowlist: person added' });
    }

    /**
     * Remove a person from the allowlist (one row), then purge in-memory state.
     */
    async removePerson(personId: PersonId): Promise<void> {
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM allowlist WHERE person_id = $personId').run({ personId });
        });

        // Update in-memory state
        this.personIds.delete(personId);
        this.purgeReverseMapEntries(personId);

        logger.info({ personId, msg: 'PersonAllowlist: person removed' });
    }

    /**
     * Rebuild the cache for a person (e.g., after their identifiers changed) from the database:
     * the identifiers are indexed only while the person has a stored membership row. Without
     * one (the row or the contact is gone, or the contact was recreated under the same id) the
     * person leaves the set of allowed ids and every entry of theirs is purged.
     *
     * @throws {ZodError} if the member's stored contact is malformed; its entries are purged first
     */
    async refreshPerson(personId: PersonId): Promise<void> {
        this.syncMember(personId);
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

    /**
     * Brings the cache in line with the database for one person, synchronously: purges every
     * entry of theirs, then reads their contact through the allowlist join (so only a stored
     * member yields one) and indexes it. No person who is not a stored member stays in the set of
     * allowed ids. Callers must not await between their database write and this call.
     */
    private syncMember(personId: PersonId): void {
        this.purgeReverseMapEntries(personId);
        const [contact] = contactsFromRows(this.db.query<ContactRow, { personId: string }>(READ_MEMBER_CONTACT).all({ personId }));
        if(contact === undefined) {
            this.personIds.delete(personId);
            return;
        }
        this.personIds.add(personId);
        PersonAllowlist.indexContact(this.reverseMap, contact);
    }

    /** Removes the given person from the owners of every key, dropping keys left without an owner. */
    private purgeReverseMapEntries(personId: PersonId): void {
        for(const [key, owners] of this.reverseMap) {
            owners.delete(personId);
            if(owners.size === 0) {
                this.reverseMap.delete(key);
            }
        }
    }
}

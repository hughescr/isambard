import type { Database } from 'bun:sqlite';
import { immediateTransaction } from '../sqlite';
import {
    contactIdentifierKey,
    contactIdentifierSchema,
    contactSchema,
    createPersonId,
    normalizeIdentifierValue,
    type Contact,
    type ContactIdentifier,
    type ContactUpdateRequest,
    type PersonId,
    type PlatformType
} from './types';
import { contactFingerprint, generatePersonId } from './utils';
import { ContactLastIdentifierError, ContactNoIdentifiersError, ContactNotFoundError } from '@/errors';

/** One contact-identifier pair as the join below returns it: contact columns repeat on every row. */
export interface ContactRow {
    person_id:    string
    display_name: string
    notes:        string | null
    internal:     string | null
    created_at:   string
    updated_at:   string
    platform:     string
    value:        string
}

/**
 * The join every contact read shares (contacts × their identifiers). A contact always has at
 * least one identifier (putContact refuses none and removeIdentifier keeps the last), so the
 * inner join drops no contact.
 */
export const CONTACT_SELECT = `SELECT c.person_id, c.display_name, c.notes, c.internal, c.created_at, c.updated_at, i.platform, i.value
FROM contacts c JOIN contact_identifiers i ON i.person_id = c.person_id`;

/** The order of {@link CONTACT_SELECT}: by person id, each contact's identifiers in stored order. */
export const CONTACT_ORDER = 'ORDER BY c.person_id, i.position';

function keyOf(identifier: ContactIdentifier): ReturnType<typeof contactIdentifierKey> {
    return contactIdentifierKey(identifier.platform, identifier.value);
}

/**
 * Assembles contacts from joined rows ordered by {@link CONTACT_ORDER}, validating each with the
 * contact schema.
 */
export function contactsFromRows(rows: readonly ContactRow[]): Contact[] {
    const grouped = new Map<string, { row: ContactRow, identifiers: { platform: string, value: string }[] }>();
    for(const row of rows) {
        const entry = grouped.get(row.person_id) ?? { row, identifiers: [] };
        entry.identifiers.push({ platform: row.platform, value: row.value });
        grouped.set(row.person_id, entry);
    }
    return [...grouped.values()].map(({ row, identifiers }) => contactSchema.parse({
        personId:    row.person_id,
        displayName: row.display_name,
        identifiers,
        ...(row.notes === null ? {} : { notes: row.notes }),
        // ast-grep-ignore: no-unwrapped-json-parse -- the column's CHECK (json_valid) guarantees the text is valid JSON.
        ...(row.internal === null ? {} : { _internal: JSON.parse(row.internal) as unknown }),
        createdAt:   row.created_at,
        updatedAt:   row.updated_at,
    }));
}

const INSERT_CONTACT = `INSERT INTO contacts (person_id, display_name, notes, internal, created_at, updated_at)
VALUES ($personId, $displayName, $notes, $internal, $createdAt, $updatedAt)`;

const UPSERT_CONTACT = `${INSERT_CONTACT}
ON CONFLICT(person_id) DO UPDATE SET
  display_name = excluded.display_name,
  notes        = excluded.notes,
  internal     = excluded.internal,
  created_at   = excluded.created_at,
  updated_at   = excluded.updated_at`;

const DELETE_IDENTIFIERS = 'DELETE FROM contact_identifiers WHERE person_id = $personId';

const INSERT_IDENTIFIER = `INSERT INTO contact_identifiers (person_id, position, platform, value, normalized_value)
VALUES ($personId, $position, $platform, $value, $normalizedValue)`;

const MATCHING_PERSON_IDS = `SELECT person_id FROM contact_identifiers
WHERE platform = $platform AND normalized_value = $normalizedValue`;

/**
 * Score a contact against an already lower-cased, trimmed query.
 * 3 = exact match, 2 = prefix match, 1 = substring match, 0 = no match.
 */
function scoreContact(contact: Contact, query: string): number {
    const candidates = [
        contact.displayName,
        ...contact.identifiers.map(id => id.value),
    ];
    // Stryker disable next-line NumberLiteralValue: an unmatched score is filtered out whether initialized to 0 or -1.
    let best = 0;
    for(const candidate of candidates) {
        const lowered = candidate.toLowerCase();
        if(lowered === query) {
            // Stryker disable next-line NumberLiteralValue: only rank is observable, and both 3 and 4 rank above the other tiers.
            return 3;
        }
        if(lowered.startsWith(query)) {
            best = Math.max(best, 2);
        } else if(lowered.includes(query)) {
            best = Math.max(best, 1);
        }
    }
    return best;
}

/** What {@link ContactBackend.updateContact} can change. */
type ContactChange = Pick<ContactUpdateRequest, 'addIdentifiers' | 'removeIdentifiers' | 'notes'>;

/**
 * Contact/address book storage (#155): the SQLite tables `contacts` and
 * `contact_identifiers`.
 */
export class ContactBackend {
    constructor(private readonly db: Database) {}

    /** Every contact in `where` (a fixed SQL fragment), in person-id order. */
    private readContacts(where: string, params: Record<string, string>): Contact[] {
        const rows = this.db.query<ContactRow, Record<string, string>>(`${CONTACT_SELECT} ${where} ${CONTACT_ORDER}`).all(params);
        return contactsFromRows(rows);
    }

    /** {@link getContact}, synchronously: also for use inside a transaction. */
    readContact(personId: PersonId): Contact | undefined {
        return this.readContacts('WHERE c.person_id = $personId', { personId })[0];
    }

    /**
     * Validates a contact, then writes its row and its identifiers. Only an upsert may replace
     * existing identifiers. A contact that could not be read back would stop the next start and,
     * on the allowlist, send every message to the owner for approval.
     */
    private writeContact(contact: Contact, mode: 'upsert' | 'insert' = 'upsert'): void {
        contactSchema.parse(contact);
        const personId = contact.personId;
        this.db.query(mode === 'upsert' ? UPSERT_CONTACT : INSERT_CONTACT).run({
            personId,
            displayName: contact.displayName,
            notes:       contact.notes ?? null,
            // Stryker disable next-line ConditionalExpression: JSON.stringify(undefined) is undefined, which bun:sqlite binds as NULL, exactly like the explicit null.
            internal:    contact._internal === undefined ? null : JSON.stringify(contact._internal),
            createdAt:   contact.createdAt,
            updatedAt:   contact.updatedAt,
        });
        if(mode === 'upsert') {
            this.db.query(DELETE_IDENTIFIERS).run({ personId });
        }
        const insert = this.db.query(INSERT_IDENTIFIER);
        for(const [position, identifier] of contact.identifiers.entries()) {
            insert.run({
                personId,
                position,
                platform:        identifier.platform,
                value:           identifier.value,
                normalizedValue: normalizeIdentifierValue(identifier.value),
            });
        }
    }

    private static requireIdentifier(contact: Contact): void {
        // Stryker disable next-line llm: an array length cannot be negative, so === 0 and <= 0 are equivalent.
        if(contact.identifiers.length === 0) {
            throw new ContactNoIdentifiersError(contact.personId);
        }
    }

    /**
     * Get a contact by personId.
     * Returns undefined if not found.
     */
    async getContact(personId: PersonId): Promise<Contact | undefined> {
        return this.readContact(personId);
    }

    /**
     * Write a contact and its identifiers in one transaction.
     * Replaces any existing contact with the same personId; its allowlist membership is kept.
     *
     * @throws {ContactNoIdentifiersError} if the contact has no identifiers
     */
    async putContact(contact: Contact): Promise<void> {
        // Fail fast: a contact with no identifiers is unreachable via resolveIdentifier
        ContactBackend.requireIdentifier(contact);
        immediateTransaction(this.db, () => {
            this.writeContact(contact);
        });
    }

    /**
     * Delete a contact; its identifiers and allowlist membership go with it by cascade.
     *
     * @param shown the {@link contactFingerprint} of the contact to delete, when somebody chose it
     *   earlier: an edited contact, or another one under the id, then counts as not found
     * @throws {ContactNotFoundError} if the contact does not exist
     */
    async deleteContact(personId: PersonId, shown?: string): Promise<void> {
        immediateTransaction(this.db, () => {
            if(shown !== undefined && contactFingerprint(personId, this.readContact(personId)) !== shown) {
                throw new ContactNotFoundError(personId);
            }
            const { changes } = this.db.query('DELETE FROM contacts WHERE person_id = $personId').run({ personId });
            // Stryker disable next-line llm: person_id is the table's PRIMARY KEY, so this DELETE changes exactly 0 or 1 rows (SQLite's changes count excludes cascaded deletes), and `changes < 1` and `changes !== 1` agree.
            if(changes < 1) {
                throw new ContactNotFoundError(personId);
            }
        });
    }

    /**
     * Resolve a platform+value to matching contacts, case- and whitespace-insensitively.
     * Returns an array (may be multiple for common names), ordered by person id.
     */
    async resolveIdentifier(platform: PlatformType, value: string): Promise<Contact[]> {
        return this.resolveContacts(platform, value);
    }

    /** {@link resolveIdentifier}, synchronously: also for use inside a transaction. */
    resolveContacts(platform: PlatformType, value: string): Contact[] {
        return this.readContacts(
            `WHERE c.person_id IN (${MATCHING_PERSON_IDS})`,
            { platform, normalizedValue: normalizeIdentifierValue(value) }
        );
    }

    /**
     * Apply one change to an existing contact: the new identifiers are added (one that exists
     * already, normalized, is skipped), then the named ones are removed, then the notes are
     * replaced. The result is written once, so a refused change leaves the contact as it was.
     *
     * @param createdAt when the contact to change was created, when somebody chose it earlier. It
     *   stays the same through every edit, so only another contact under the id counts as not found
     * @throws {ContactNotFoundError} if the contact does not exist
     * @throws {ContactLastIdentifierError} if the change would leave no identifiers
     * @throws {ZodError} if the changed contact is not a valid contact
     */
    async updateContact(personId: PersonId, change: ContactChange, createdAt?: string): Promise<void> {
        immediateTransaction(this.db, () => {
            if(createdAt !== undefined && this.readContact(personId)?.createdAt !== createdAt) {
                throw new ContactNotFoundError(personId);
            }
            this.changeContact(personId, change);
        });
    }

    /** {@link updateContact} as one part of a larger change; call inside a transaction. */
    changeContact(personId: PersonId, change: ContactChange): void {
        const existing = this.readContact(personId);
        if(!existing) {
            throw new ContactNotFoundError(personId);
        }
        const identifiers = [...existing.identifiers];
        // Stryker disable next-line llm: addIdentifiers is undefined or a (truthy) array, so ?? and || iterate the same input
        for(const added of change.addIdentifiers ?? []) {
            if(!identifiers.some(id => keyOf(id) === keyOf(added))) {
                identifiers.push(added);
            }
        }
        if(identifiers.length === existing.identifiers.length && change.removeIdentifiers === undefined && change.notes === undefined) {
            return;
        }
        const removed = new Set(change.removeIdentifiers?.map(id => keyOf(id)));
        const remaining = identifiers.filter(id => !removed.has(keyOf(id)));
        // Stryker disable next-line llm: an array length cannot be negative, so === 0 and <= 0 are equivalent.
        if(remaining.length === 0) {
            throw new ContactLastIdentifierError(personId);
        }
        this.writeContact({
            ...existing,
            identifiers: remaining,
            notes:       change.notes ?? existing.notes,
            updatedAt:   new Date().toISOString(),
        });
    }

    /** Add one identifier to an existing contact; see {@link updateContact}. */
    async addIdentifier(personId: PersonId, identifier: ContactIdentifier): Promise<void> {
        await this.updateContact(personId, { addIdentifiers: [identifier] });
    }

    /** Remove one identifier from an existing contact; see {@link updateContact}. */
    async removeIdentifier(personId: PersonId, platform: PlatformType, value: string): Promise<void> {
        await this.updateContact(personId, { removeIdentifiers: [{ platform, value }] });
    }

    /** List all contacts, ordered by person id. */
    async listContacts(): Promise<Contact[]> {
        return this.readContacts('', {});
    }

    /**
     * Fuzzy lookup across all contacts.
     * Returns results ranked: exact match > prefix match > substring match.
     * Matching is case-insensitive and checks displayName + all identifier values.
     */
    async fuzzyLookup(query: string): Promise<Contact[]> {
        const all = await this.listContacts();
        const q = query.toLowerCase().trim();
        const scored = all
            .map(contact => ({ contact, score: scoreContact(contact, q) }))
            .filter(({ score }) => score > 0);

        scored.sort((a, b) => b.score - a.score);

        return scored.map(({ contact }) => contact);
    }

    /**
     * Resolve an identifier to an existing contact, or create a new contact if none exists. Call
     * inside a transaction, so that the lookup, the choice of a free person id and the write
     * cannot interleave with another writer.
     *
     * @param platform - The platform type of the identifier (e.g., 'email', 'bsky')
     * @param value - The identifier value (e.g., 'alice@example.com')
     * @param displayName - Display name for the new contact (used only if creating)
     * @param opts - Optional notes for the new contact
     * @returns The existing (first by person id) or newly created contact
     */
    findOrCreate(
        platform: PlatformType,
        value: string,
        displayName: string,
        opts?: { notes?: string }
    ): Contact {
        const identifier = contactIdentifierSchema.parse({ platform, value });
        // Every matched contact is read through the validating reader, so a malformed match fails the call.
        const [match] = this.resolveContacts(identifier.platform, identifier.value);
        if(match) {
            return match;
        }

        const now = new Date().toISOString();
        const created: Contact = {
            personId:    this.freePersonId(generatePersonId(displayName)),
            displayName,
            identifiers: [identifier],
            notes:       opts?.notes,
            createdAt:   now,
            updatedAt:   now,
        };
        this.writeContact(created, 'insert');
        return created;
    }

    /**
     * The first free person id among `baseId`, `baseId-2`, `baseId-3`, …; call inside a
     * transaction. A contact row occupies its id even if it has no identifiers. A candidate id
     * must be valid; an occupied id with readable identifier rows must pass contact validation.
     */
    private freePersonId(baseId: string): PersonId {
        const occupied = this.db.query('SELECT 1 FROM contacts WHERE person_id = $personId');
        let personId = createPersonId(baseId);
        let suffix = 2;
        while(occupied.get({ personId })) {
            // Preserve validation of existing joined contact records; occupancy does not depend on it.
            this.readContact(personId);
            personId = createPersonId(`${baseId}-${suffix}`);
            suffix++;
        }
        return personId;
    }

    /**
     * Stores a new contact under the first free person id among `baseId`, `baseId-2`, `baseId-3`,
     * …, choosing the id and writing the contact and its identifiers in one transaction, so a
     * concurrent writer cannot take the id in between. Unlike {@link findOrCreate} it never looks
     * the identifiers up: an explicitly created contact may share an identifier with another.
     *
     * @returns The person id the contact was stored under
     * @throws {ContactNoIdentifiersError} if the contact has no identifiers
     * @throws {ZodError} if a candidate id is not a valid person id, or the contact holding one is malformed
     */
    createWithFreeId(baseId: string, fields: Omit<Contact, 'personId'>): PersonId {
        const candidate = { ...fields, personId: createPersonId(baseId) };
        ContactBackend.requireIdentifier(candidate);
        return immediateTransaction(this.db, () => {
            const personId = this.freePersonId(baseId);
            this.writeContact({ ...candidate, personId }, 'insert');
            return personId;
        });
    }
}

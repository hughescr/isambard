/**
 * Contacts, their identifiers and the allowlist (#155, design §5.2, §8.2 step 4).
 *
 * Every contact is written before any allowlist row, so the allowlist's foreign key sees its
 * parent whatever order the scan returned. Identifiers come from each contact's own
 * `identifiers` array (the legacy lookup rows are never read): `position` is the array index from
 * 0, `normalized_value` is the production rule (`normalizeIdentifierValue`: lower-case, trimmed).
 * `_internal` is kept whole as JSON text: absent is NULL, an empty object is `{}`. Allowlist rows
 * come from the per-person rows (the index row is never read); one whose person has no contact
 * fails on the foreign key and stops the build, it is never skipped.
 *
 * @module tools/migrate/builder/contacts
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';
import { normalizeIdentifierValue } from '@/storage/contacts/types';

export function writeContacts(context: BuildContext, contacts: LiveRows['contact'], allowlist: LiveRows['allowlistPerson']): void {
    for(const row of contacts) {
        const { personId, displayName, identifiers, notes, _internal: internal, createdAt, updatedAt } = row.value;
        insert(context, 'contacts', row, {
            person_id:    personId,
            display_name: displayName,
            notes:        notes ?? null,
            // Stryker disable next-line ConditionalExpression: JSON.stringify(undefined) is undefined, which bun:sqlite binds as NULL too; the explicit null states the intent.
            internal:     internal === undefined ? null : JSON.stringify(internal),
            created_at:   createdAt,
            updated_at:   updatedAt,
        });
        for(const [position, { platform, value }] of identifiers.entries()) {
            insert(context, 'contact_identifiers', row, {
                person_id:        personId,
                position,
                platform,
                value,
                normalized_value: normalizeIdentifierValue(value),
            });
        }
    }
    for(const row of allowlist) {
        const { personId, addedAt, addedBy, notes } = row.value;
        insert(context, 'allowlist', row, { person_id: personId, added_at: addedAt, added_by: addedBy, notes: notes ?? null });
    }
}

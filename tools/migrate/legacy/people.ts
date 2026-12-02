/**
 * Legacy readers for the people rows of the DynamoDB table (#155 migration): the contact profiles
 * and the person allowlist, with the derived rows that belong to them (the contact lookup rows and
 * the allowlist index row). Each reader recognises its key shape, checks that the key and the body
 * agree, and decodes the body with the schema the production code validated it with. They never
 * write and never touch AWS. None of these rows carries a `TTL`. A row that cannot be represented
 * faithfully stops the migration (`invalidRow`, or the schema's own `ZodError`), it is never
 * skipped. Failure reasons are fixed text: they never carry a person, an identifier or any stored
 * value.
 *
 * The lookup reader returns `undefined`: it validates what the old code wrote, so a damaged row is
 * noticed, and carries nothing forward, because the new schema derives lookups from the profile
 * rows. The allowlist index reader returns the index's member ids, which stay in the classification
 * only so a preflight check can compare them with the per-person rows.
 *
 * @module tools/migrate/legacy/people
 */
import { z } from 'zod';
import { compareText, invalidRow, type LegacyKeys } from './shared';
import {
    contactSchema,
    normalizeIdentifierValue,
    personIdSchema,
    platformTypeSchema,
    type Contact,
    type PersonId
} from '@/storage/contacts/types';
import { type PersonAllowlistEntry } from '@/storage/person-allowlist-types';

const CONTACT_PREFIX        = 'CONTACT#';
const LOOKUP_PREFIX         = 'CONTACT_LOOKUP#';
const PROFILE_KEY           = 'PROFILE';
const CONTACTS_INDEX        = 'CONTACTS';
const CONTACT_LOOKUPS_INDEX = 'CONTACT_LOOKUPS';
const ALLOWLIST_PK          = 'PERSON#ALLOWLIST';
const PERSON_PREFIX         = 'PERSON#';
const INDEX_KEY             = 'INDEX';

// Rows written before the secondary index keys existed carry none; the index keys are not data.
const contactRowSchema = contactSchema.extend({
    GSI2PK: z.string().optional(),
    GSI2SK: z.string().optional(),
});

const lookupRowSchema = z.object({
    personId:  z.string(),
    createdAt: z.iso.datetime().optional(),
    GSI2PK:    z.string().optional(),
    GSI2SK:    z.string().optional(),
});

const allowlistPersonSchema = z.object({
    personId: z.string(),
    addedAt:  z.string().min(1),
    addedBy:  z.string(),
    notes:    z.string().optional(),
});

// Absent when the last member was removed: DynamoDB drops an empty set.
const allowlistIndexSchema = z.object({
    personIds: z.set(z.string()).optional(),
});

function personIdFrom(text: string): PersonId {
    const parsed = personIdSchema.safeParse(text);
    return parsed.success ? parsed.data : invalidRow('person key does not hold a person id');
}

function readContact(keys: LegacyKeys, value: Record<string, unknown>): Contact {
    const personId = personIdFrom(keys.PK.slice(CONTACT_PREFIX.length));
    const { GSI2PK, GSI2SK, ...contact } = contactRowSchema.parse(value);
    if(contact.personId !== personId) {
        return invalidRow('contact person differs from its key');
    }
    if((GSI2PK !== undefined && GSI2PK !== CONTACTS_INDEX) || (GSI2SK !== undefined && GSI2SK !== keys.PK)) {
        return invalidRow('contact collection index key differs from its person');
    }
    return contact;
}

function readContactLookup(keys: LegacyKeys, value: Record<string, unknown>): undefined {
    const identifier = keys.PK.slice(LOOKUP_PREFIX.length);
    const separator = identifier.indexOf('#');
    const platform = separator === -1 ? undefined : platformTypeSchema.safeParse(identifier.slice(0, separator));
    if(platform?.success !== true) {
        return invalidRow('contact lookup key does not hold a platform and a value');
    }
    const normalized = identifier.slice(separator + 1);
    if(normalized !== normalizeIdentifierValue(normalized)) {
        return invalidRow('contact lookup value is not normalized');
    }
    const personId = personIdFrom(keys.SK.slice(CONTACT_PREFIX.length));
    const row = lookupRowSchema.parse(value);
    if(row.personId !== personId) {
        return invalidRow('contact lookup person differs from its key');
    }
    if(row.GSI2PK !== undefined && row.GSI2PK !== CONTACT_LOOKUPS_INDEX) {
        return invalidRow('contact lookup index partition is not the lookup partition');
    }
    if(row.GSI2SK !== undefined && row.GSI2SK !== `${keys.SK}#${platform.data}#${normalized}`) {
        return invalidRow('contact lookup index key differs from its row');
    }
    return undefined;
}

function readAllowlistPerson(keys: LegacyKeys, value: Record<string, unknown>): PersonAllowlistEntry {
    const personId = personIdFrom(keys.SK.slice(PERSON_PREFIX.length));
    const row = allowlistPersonSchema.parse(value);
    if(row.personId !== personId) {
        return invalidRow('allowlist person differs from its key');
    }
    return { personId, addedAt: row.addedAt, addedBy: row.addedBy, ...row.notes === undefined ? {} : { notes: row.notes } };
}

/**
 * The index row's member ids, sorted. The running program takes allowlist membership from this one
 * row alone (`personIds`), so the migration keeps it to compare against the per-person rows. The
 * attribute is absent once the last member was removed (DynamoDB cannot store an empty set), which
 * reads as no members.
 */
function readAllowlistIndex(_keys: LegacyKeys, value: Record<string, unknown>): string[] {
    const { personIds } = allowlistIndexSchema.parse(value);
    return [...personIds ?? []].toSorted(compareText);
}

/** Readers for the people rows. None of these rows carries a TTL. */
export const peopleReaders = [
    {
        kind:    'contact',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(CONTACT_PREFIX) && keys.SK === PROFILE_KEY,
        read:    readContact,
    },
    {
        kind:    'contactLookup',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(LOOKUP_PREFIX) && keys.SK.startsWith(CONTACT_PREFIX),
        read:    readContactLookup,
    },
    {
        kind:    'allowlistPerson',
        matches: (keys: LegacyKeys): boolean => keys.PK === ALLOWLIST_PK && keys.SK.startsWith(PERSON_PREFIX),
        read:    readAllowlistPerson,
    },
    {
        kind:    'allowlistIndex',
        matches: (keys: LegacyKeys): boolean => keys.PK === ALLOWLIST_PK && keys.SK === INDEX_KEY,
        read:    readAllowlistIndex,
    },
] as const;

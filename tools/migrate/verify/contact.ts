import { z } from 'zod';
import type { Expectation, Source } from './model';
import { InvariantViolationError } from '@/errors';
import { contactIdentifierSchema, personIdSchema } from '@/storage';

// The production Contact type's row schema is private to the storage module.
const contactFields = z.strictObject({
    personId:    personIdSchema,
    displayName: z.string().min(1).max(200),
    identifiers: z.array(contactIdentifierSchema.strict()).min(1),
    notes:       z.string().optional(),
    _internal:   z.object({ discordUserId: z.string().optional(), bskyDid: z.string().optional() }).catchall(z.json()).optional(),
    createdAt:   z.iso.datetime(),
    updatedAt:   z.iso.datetime(),
});

/** Compare the contact and its lookup values in their original identifier order. */
export function contact(source: Source): Expectation {
    const { PK: _pk, SK: _sk, GSI2PK: _collection, GSI2SK: _member, ...fields } = source.fields;
    const item = contactFields.parse(fields);
    const id = item.personId;
    if(source.PK !== `CONTACT#${id}` || source.SK !== 'PROFILE') {
        throw new InvariantViolationError('verify.contact', 'contact key disagrees with profile identity');
    }
    return {
        rows: [
            {
                table:  'contacts',
                values: {
                    person_id:    id,
                    display_name: item.displayName,
                    notes:        item.notes ?? null,
                    internal:     item._internal ?? null,
                    created_at:   item.createdAt,
                    updated_at:   item.updatedAt,
                },
            },
            ...item.identifiers.map(({ platform, value }, position) => ({
                table:  'contact_identifiers',
                values: { person_id: id, position, platform, value, normalized_value: value.toLowerCase().trim() },
            })),
        ],
    };
}

import { z } from 'zod';
import type { Expectation, Source } from './model';
import { InvariantViolationError } from '@/errors';
import { personIdSchema } from '@/storage';

const allowlistFields = z.strictObject({
    personId: personIdSchema,
    addedAt:  z.iso.datetime(),
    addedBy:  z.string(),
    notes:    z.string().optional(),
});

/** Compare one person's membership; the DynamoDB index is verified separately. */
export function allowlistPerson(source: Source): Expectation {
    const { PK: _pk, SK: _sk, ...fields } = source.fields;
    const item = allowlistFields.parse(fields);
    if(source.PK !== 'PERSON#ALLOWLIST' || source.SK !== `PERSON#${item.personId}`) {
        throw new InvariantViolationError('verify.allowlistPerson', 'allowlist key disagrees with person identity');
    }
    return {
        rows: [{
            table:  'allowlist',
            values: { person_id: item.personId, added_at: item.addedAt, added_by: item.addedBy, notes: item.notes ?? null },
        }],
    };
}

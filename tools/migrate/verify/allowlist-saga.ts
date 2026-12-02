import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { epochSecondsSchema, personIdSchema } from '@/storage';

const base = {
    id:              z.uuid(),
    platform:        z.enum(['email', 'bsky']),
    identifierValue: z.string(),
    displayNameHint: z.string().optional(),
    addedBy:         z.string(),
    createdAt:       z.iso.datetime(),
    updatedAt:       z.iso.datetime(),
    TTL:             epochSecondsSchema,
};
const sourceSchema = z.discriminatedUnion('state', [
    z.strictObject({ ...base, state: z.literal('pending_name') }),
    z.strictObject({
        ...base,
        state:            z.literal('pending_review'),
        adminDisplayName: z.string().optional(),
        fuzzyMatches:     z.array(personIdSchema).nonempty(),
        matchIndex:       z.number().int().nonnegative(),
    }).refine(saga => saga.matchIndex < saga.fuzzyMatches.length),
    z.strictObject({ ...base, state: z.literal('completed'), resultPersonId: personIdSchema }),
]);

/** Derive the whole saga and independently check its key and extracted columns. */
export function allowlistSaga(source: Source): Expectation {
    const { PK: _pk, SK: _sk, ...fields } = source.fields;
    const { TTL, ...saga } = sourceSchema.parse(fields);
    if(source.PK !== 'ALLOWLIST#SAGA' || source.SK !== `SAGA#${saga.id}`) {
        throw new InvalidSource();
    }
    return {
        expiresAt: TTL,
        rows:      [{
            table:  'allowlist_sagas',
            values: { id: saga.id, state: saga.state, saga, created_at: saga.createdAt, updated_at: saga.updatedAt, expires_at: TTL },
        }],
    };
}

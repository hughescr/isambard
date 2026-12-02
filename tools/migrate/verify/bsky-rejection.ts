import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { atUriSchema, cidSchema } from '@/integrations/bsky';
import { epochSecondsSchema } from '@/storage';

const base = {
    uuid:       z.uuid(),
    text:       z.string(),
    reason:     z.string(),
    rejectedAt: z.string(),
    TTL:        epochSecondsSchema,
};
const sourceSchema = z.discriminatedUnion('type', [
    z.strictObject({
        ...base,
        type:         z.literal('reply'),
        targetHandle: z.string(),
        parentUri:    atUriSchema,
        parentCid:    cidSchema,
        rootUri:      z.string().optional(),
        rootCid:      z.string().optional(),
    }),
    z.strictObject({
        ...base,
        type:             z.literal('dm'),
        recipientHandles: z.array(z.string()),
        convoId:          z.string(),
    }),
]);

/** Derive the unchanged persisted rejection body and the columns extracted for lookup and ordering. */
export function bskyRejection(source: Source): Expectation {
    const { PK: _pk, SK: _sk, ...fields } = source.fields;
    const { TTL, ...rejection } = sourceSchema.parse(fields);
    if(source.PK !== 'BSKY#REJECTED' || source.SK !== `REJECTION#${rejection.uuid}`) {
        throw new InvalidSource();
    }
    // Legacy root fields are independently optional; the reader only constructs a ref from the pair.
    if(rejection.type === 'reply' && rejection.rootUri !== undefined && rejection.rootCid !== undefined) {
        atUriSchema.parse(rejection.rootUri);
        cidSchema.parse(rejection.rootCid);
    }
    return {
        expiresAt: TTL,
        rows:      [{
            table:  'bsky_rejections',
            values: { uuid: rejection.uuid, rejected_at: rejection.rejectedAt, rejection, expires_at: TTL },
        }],
    };
}

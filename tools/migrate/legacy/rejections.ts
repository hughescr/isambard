/**
 * Legacy reader for the Bluesky rejection rows of the DynamoDB table (#155 migration). It
 * recognises the partition by exact key, checks that the sort key and the body agree, and decodes
 * the body with the persisted (flat, wire) schema, which is also the shape the new store keeps. It
 * never writes and never touches AWS; the raw `TTL` attribute (30 days from the rejection, always
 * present, required) is left to the caller. A row the schema refuses stops the migration, it is
 * never skipped; a reply whose stored strong ref is empty is carried exactly as stored, because the
 * runtime listing already skips such a row itself.
 *
 * @module tools/migrate/legacy/rejections
 */
import type { z } from 'zod';
import { invalidRow, type LegacyKeys } from './shared';
import { StoredBskyRejectionItemSchema } from '@/integrations/bsky/rejection-types';

const REJECTION_PK            = 'BSKY#REJECTED';
const REJECTION_SORT_KEY_PREFIX = 'REJECTION#';

/** A rejection in its persisted shape (a reply is flat: `parentUri`, `parentCid`, optional `rootUri` and `rootCid`). */
export type StoredBskyRejection = z.infer<typeof StoredBskyRejectionItemSchema>;

/** One Bluesky rejection: the columns the legacy key and body carried, plus the persisted shape. */
export interface BskyRejectionRow {
    readonly uuid:       string
    readonly rejectedAt: string
    readonly rejection:  StoredBskyRejection
}

function readBskyRejection(keys: LegacyKeys, value: Record<string, unknown>): BskyRejectionRow {
    const rejection = StoredBskyRejectionItemSchema.parse(value);
    if(keys.SK !== `${REJECTION_SORT_KEY_PREFIX}${rejection.uuid}`) {
        return invalidRow('Bluesky rejection sort key is not REJECTION#<uuid> of the row');
    }
    return { uuid: rejection.uuid, rejectedAt: rejection.rejectedAt, rejection };
}

/** Readers for the Bluesky rejection store. */
export const rejectionReaders = [
    {
        kind:    'bskyRejection',
        matches: (keys: LegacyKeys): boolean => keys.PK === REJECTION_PK,
        read:    readBskyRejection,
    },
] as const;

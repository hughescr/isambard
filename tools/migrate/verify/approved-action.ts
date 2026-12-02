import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { discordSnowflakeSchema } from '@/config';
import { epochSecondsSchema } from '@/storage';

const paramsSchema = z.record(z.string(), z.json());
const losslessParams = z.custom<Record<string, unknown>>((value) => {
    const parsed = paramsSchema.safeParse(value);
    return parsed.success && isDeepStrictEqual(parsed.data, value);
});

const sourceSchema = z.strictObject({
    id:                   z.uuid(),
    state:                z.enum(['approved', 'sending', 'executed', 'failed', 'unverified']),
    type:                 z.enum(['bsky_reply', 'bsky_dm', 'email_send']),
    params:               losslessParams,
    approvalCard:         z.strictObject({ channelId: discordSnowflakeSchema, messageId: discordSnowflakeSchema }),
    claimId:              z.uuid().optional(),
    failureKind:          z.enum(['transient', 'permanent']).optional(),
    lastError:            z.string().optional(),
    firstClaimedAt:       z.iso.datetime().optional(),
    ambiguousSends:       z.number().int().nonnegative().optional(),
    resolvedBy:           z.literal('admin').optional(),
    outcomeReportPending: z.boolean().optional(),
    outcomeNotified:      z.boolean().optional(),
    escalated:            z.boolean().optional(),
    createdAt:            z.iso.datetime(),
    updatedAt:            z.iso.datetime(),
    TTL:                  epochSecondsSchema,
}).refine(row => row.state !== 'failed' || row.failureKind !== undefined)
    .refine(row => row.state === 'approved' || row.firstClaimedAt !== undefined);

function marker(value: boolean | undefined): number | null {
    return value === undefined ? null : Number(value);
}

/** Derive an approved action without collapsing absent, false and true outcome markers. */
export function approvedAction(source: Source): Expectation {
    const { PK: _pk, SK: _sk, ...fields } = source.fields;
    const action = sourceSchema.parse(fields);
    if(source.PK !== 'APPROVAL#SAGA' || source.SK !== `SAGA#${action.id}`) {
        throw new InvalidSource();
    }
    return {
        expiresAt: action.TTL,
        rows:      [{
            table:  'approved_actions',
            values: {
                id:                     action.id,
                state:                  action.state,
                type:                   action.type,
                params:                 action.params,
                approval_channel_id:    action.approvalCard.channelId,
                approval_message_id:    action.approvalCard.messageId,
                claim_id:               action.claimId ?? null,
                failure_kind:           action.failureKind ?? null,
                last_error:             action.lastError ?? null,
                first_claimed_at:       action.firstClaimedAt ?? null,
                ambiguous_sends:        action.ambiguousSends ?? null,
                resolved_by:            action.resolvedBy ?? null,
                outcome_report_pending: marker(action.outcomeReportPending),
                outcome_notified:       marker(action.outcomeNotified),
                escalated:              marker(action.escalated),
                created_at:             action.createdAt,
                updated_at:             action.updatedAt,
                expires_at:             action.TTL,
            },
        }],
    };
}

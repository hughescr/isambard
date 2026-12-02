/**
 * Approved outbound actions and their admin pings (#155, design §5.9, §8.2 step 4).
 *
 * Every field of an action is a column: an absent optional field is NULL, and the three optional
 * booleans are NULL (absent), 0 (false) or 1 (true), because the guards tell absent from false. The
 * approval card's two ids become the two `approval_*` columns; `params` is JSON text. A `sending`
 * claim would be copied as it is, never reset (the preflight refuses `approved` and `sending`
 * rows before any build). Admin pings (`APPROVAL#ADMIN_PING`) become their own rows, with the
 * message ids NULL when the ping carried no controls; they have no foreign key on purpose.
 * `expires_at` is the legacy `TTL` of each row.
 *
 * @module tools/migrate/builder/approved-actions
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

/** An optional boolean as its column: NULL when absent. */
function optionalFlag(value: boolean | undefined): number | null {
    if(value === undefined) {
        return null;
    }
    return value ? 1 : 0;
}

export function writeApprovedActions(context: BuildContext, actions: LiveRows['approvedAction'], pings: LiveRows['adminPing']): void {
    for(const row of actions) {
        const action = row.value;
        insert(context, 'approved_actions', row, {
            id:                     action.id,
            state:                  action.state,
            type:                   action.type,
            params:                 JSON.stringify(action.params),
            approval_channel_id:    action.approvalCard.channelId,
            approval_message_id:    action.approvalCard.messageId,
            claim_id:               action.claimId ?? null,
            failure_kind:           action.failureKind ?? null,
            last_error:             action.lastError ?? null,
            first_claimed_at:       action.firstClaimedAt ?? null,
            ambiguous_sends:        action.ambiguousSends ?? null,
            resolved_by:            action.resolvedBy ?? null,
            outcome_report_pending: optionalFlag(action.outcomeReportPending),
            outcome_notified:       optionalFlag(action.outcomeNotified),
            escalated:              optionalFlag(action.escalated),
            created_at:             action.createdAt,
            updated_at:             action.updatedAt,
            expires_at:             row.expiresAt ?? null,
        });
    }
    for(const row of pings) {
        const { actionId, message } = row.value;
        insert(context, 'approved_action_admin_pings', row, {
            action_id:  actionId,
            channel_id: message?.channelId ?? null,
            message_id: message?.messageId ?? null,
            expires_at: row.expiresAt ?? null,
        });
    }
}

import { truncate } from 'lodash-es';
import type { ApprovedOutboundAction, ApprovedOutboundActionType } from './types';
import { InvariantViolationError } from '@/errors';

/** How the approval card shows an outcome: sent (green), failed but retrying (amber), failed for good (red). */
export type ApprovedActionOutcomeTone = 'sent' | 'retrying' | 'failed';

/** What to tell the admin (on the approval card) and Izzy (as a notification) about one outcome. */
export interface ApprovedActionOutcomeReport {
    /** Notification source, the same one the platform's approval notices already use. */
    source: 'email-approval' | 'bsky-approval'
    /** Notification dedupe key: the row id, state and `updatedAt` revision, so each attempt is reported once. */
    key:    string
    /** Whether this outcome alone opens a turn for Izzy; `PendingNotices` changes it once a refusal of the action has woken them. */
    wake:   boolean
    /** Notification text for Izzy. */
    text:   string
    card: {
        tone:    ApprovedActionOutcomeTone
        title:   string
        /** The error, for a failure. */
        detail?: string
    }
    /**
     * Present only for an escalated `unverified` row (#125): its card offers the admin "Mark
     * sent" and "Resend", and `alert` is the text of the one admin ping.
     */
    escalation?: { alert: string }
}

const MAX_ERROR_LENGTH   = 500;
const MAX_SNIPPET_LENGTH = 100;

interface TypeCopy {
    source:          ApprovedActionOutcomeReport['source']
    /** Generic subject, e.g. `Outbound email`. */
    subject:         string
    /** Verb for the failure text, e.g. `send` in "failed to send". */
    verb:            string
    /** Past tense for the success text, e.g. `sent` in "was sent". */
    past:            string
    /** Service name in "no clear answer from …". */
    service:         string
    /** Where a send whose outcome is unknown is looked for, in "checking … before any resend". */
    destination:     string
    sentTitle:       string
    failTitlePrefix: string
    /** Only email approvals wake Izzy on success, matching the pre-existing per-platform budget. */
    wakeOnSuccess:   boolean
}

const COPY: Record<ApprovedOutboundActionType, TypeCopy> = {
    email_send: {
        source:          'email-approval',
        subject:         'Outbound email',
        verb:            'send',
        past:            'sent',
        service:         'email',
        destination:     'Sent Mail',
        sentTitle:       'Sent ✓',
        failTitlePrefix: 'Send failed',
        wakeOnSuccess:   true,
    },
    bsky_reply: {
        source:          'bsky-approval',
        subject:         'Bluesky reply',
        verb:            'post',
        past:            'posted',
        service:         'Bluesky',
        destination:     'the account’s Bluesky posts',
        sentTitle:       'Posted ✓',
        failTitlePrefix: 'Post failed',
        wakeOnSuccess:   false,
    },
    bsky_dm: {
        source:          'bsky-approval',
        subject:         'Bluesky DM',
        verb:            'send',
        past:            'sent',
        service:         'Bluesky',
        destination:     'the DM conversation',
        sentTitle:       'DM sent ✓',
        failTitlePrefix: 'DM failed',
        wakeOnSuccess:   false,
    },
};

/** `Outbound email (uid 42)` or `Bluesky DM "first 100 chars"`, or the bare subject when the params lack them. */
function label(action: ApprovedOutboundAction, copy: TypeCopy): string {
    if(action.type === 'email_send') {
        const { uid } = action.params;
        return typeof uid === 'number' ? `${copy.subject} (uid ${uid})` : copy.subject;
    }
    const { text } = action.params;
    return typeof text === 'string' ? `${copy.subject} "${truncate(text, { length: MAX_SNIPPET_LENGTH })}"` : copy.subject;
}

/**
 * Describe the outcome of an executed, failed or unverified approved action, for the approval
 * card and for Izzy. An `unverified` row is an interim report (amber, not waking Izzy): the
 * send's outcome is unknown and its destination is being checked, and the check's result is
 * reported in turn. An escalated `unverified` row (#125) also offers the admin its controls and
 * carries the admin alert; an `executed` row the admin marked sent says so, and that the
 * destination never confirmed it. An expired row was not sent, or, if a send of it ever ended
 * unknown, may have been. Throws for an `approved` or `sending` row, which has no
 * outcome yet.
 */
export function describeApprovedActionOutcome(action: ApprovedOutboundAction): ApprovedActionOutcomeReport {
    if(action.state === 'approved' || action.state === 'sending') {
        throw new InvariantViolationError('describeApprovedActionOutcome', 'an action that is approved or still sending has no outcome yet');
    }
    const copy = COPY[action.type];
    const subject = label(action, copy);
    const key = `${action.id}:${action.state}:${action.updatedAt}`;

    if(action.state === 'executed') {
        if(action.resolvedBy === 'admin') {
            return {
                source: copy.source,
                key,
                wake:   copy.wakeOnSuccess,
                text:   `${subject} was marked ${copy.past} by the admin; ${copy.destination} never confirmed it.`,
                card:   { tone: 'sent', title: `Marked ${copy.past} by admin — not confirmed in ${copy.destination}` },
            };
        }
        return {
            source: copy.source,
            key,
            wake:   copy.wakeOnSuccess,
            text:   `${subject} was ${copy.past}.`,
            card:   { tone: 'sent', title: copy.sentTitle },
        };
    }

    // An empty message counts as none: Discord accepts no empty embed description.
    const lastError = action.lastError ?? '';
    const error = lastError === '' ? 'unknown error' : truncate(lastError, { length: MAX_ERROR_LENGTH });
    if(action.state === 'unverified') {
        const text = `${subject}: no clear answer from ${copy.service} (${error}), so it may or may not have been ${copy.past}. Checking ${copy.destination} before deciding whether to resend; you will be told the result.`;
        if(action.escalated === true) {
            return {
                source:     copy.source,
                key,
                wake:       false,
                text,
                card:       { tone: 'retrying', title: `Outcome still unknown after 24 h — still checking ${copy.destination}; Mark sent or Resend below`, detail: error },
                escalation: { alert: `${subject}: outcome still unknown after 24 h. Still checking ${copy.destination}; press Mark sent if you know it arrived, or Resend to send it again.` },
            };
        }
        return {
            source: copy.source,
            key,
            wake:   false,
            text,
            card:   { tone: 'retrying', title: `Outcome unknown — checking ${copy.destination} before any resend`, detail: error },
        };
    }
    if(action.failureKind === 'transient') {
        return {
            source: copy.source,
            key,
            wake:   true,
            text:   `${subject} failed to ${copy.verb}: ${error}. It will be tried again automatically, until 3 days after its approval.`,
            card:   { tone: 'retrying', title: `${copy.failTitlePrefix} — will try again, until 3 days after the approval`, detail: error },
        };
    }
    if(action.failureKind === 'expired') {
        // A send that once ended unknown may have arrived, whatever became of the later ones.
        if(action.ambiguousSends !== undefined) {
            return {
                source: copy.source,
                key,
                wake:   true,
                text:   `${subject} may or may not have been ${copy.past}: a send was started and never confirmed (${error}). It was approved more than 3 days ago, so it will not be checked or tried again. Look in ${copy.destination} before you ask for it again.`,
                card:   { tone: 'failed', title: `Outcome unknown — given up 3 days after the approval; look in ${copy.destination}`, detail: error },
            };
        }
        const reason = lastError === '' ? 'it could not be tried in time' : error;
        return {
            source: copy.source,
            key,
            wake:   true,
            text:   `${subject} was not ${copy.past}: ${reason}. It was approved more than 3 days ago, so it will not be tried again.`,
            card:   { tone: 'failed', title: `Not ${copy.past} — given up 3 days after the approval`, detail: reason },
        };
    }
    return {
        source: copy.source,
        key,
        wake:   true,
        text:   `${subject} failed to ${copy.verb} and will not be retried: ${error}`,
        card:   { tone: 'failed', title: `${copy.failTitlePrefix} — will not be retried`, detail: error },
    };
}

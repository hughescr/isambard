/**
 * Notices telling Izzy that the outbox discarded one of their queued Discord messages undelivered
 * (#141), including a queued reply whose target was deleted and a message that expired in the queue,
 * or one of the approval cards they wait for (#284).
 */
import type { NotifyParams } from '@/agent';
import { boundNoticeText, describeDroppedReply, messageChunksFor } from '@/integrations/discord/outbox-replay';
import type { OutboxDiscardReporter, OutboxItem, OutboxItemType, ReportedDiscardReason } from '@/services';

const DISCARD_REASON_TEXT: Record<Exclude<ReportedDiscardReason, 'reply_target_deleted'>, string> = {
    permanent_error:    'it ran out of delivery attempts',
    classified_abandon: 'Discord rejected it with an error judged permanent',
    stale_epoch:        'it was queued under a Discord connection that no longer applies',
    expired:            'it expired 24 hours after it was queued or last tried',
};

/** Izzy's output other than a reply or a tool send: reported by name, and never worth waking for. */
const QUIET_OUTPUT_KIND: Partial<Record<OutboxItemType, string>> = {
    perch_output:    ' (perch output)',
    catch_up_output: ' (catch-up output)',
};

/** What an approval card asks the admin to approve. */
const APPROVAL_KIND: Partial<Record<OutboxItemType, string>> = {
    email_approval:   'an email',
    bsky_approval:    'a Bluesky reply or message',
    contact_approval: 'a contact change',
};

/**
 * The notification Izzy receives when a queued message is discarded or expires. An item whose last
 * outcome is `unknown` may already have been posted, so the notice says so rather than claiming
 * it was not delivered, and counts the confirmed parts as "at least"; that covers a post whose row
 * was never deleted, and one that the drainer's final look did not find. Nor does any other expired
 * item prove non-delivery (a post may have dropped out of the history that was searched, or have
 * landed on a try that discord.js retried inside its request and did not report), so that notice
 * only says there is no record of a post. After a partial delivery only the parts not yet posted are quoted. A
 * deleted reply target retains its own waking notice. For other reasons perch and catch-up output
 * is reported without waking Izzy, and so is a message sent during a notification turn, to avoid
 * a notification loop. A dropped approval card is also reported without waking Izzy: the notice names
 * what waited for approval, not the card's content, and never claims that the card is not there.
 */
export function describeDiscardedMessage(item: OutboxItem, reason: ReportedDiscardReason): NotifyParams {
    if(reason === 'reply_target_deleted') {
        return describeDroppedReply(item, item.payload.replyToMessageId);
    }
    const lastError = item.progress.lastError === undefined ? '' : ` (last error: ${item.progress.lastError})`;
    const cause = `${DISCARD_REASON_TEXT[reason]}${lastError}`;
    const approval = APPROVAL_KIND[item.type];
    if(approval !== undefined) {
        const draft = item.completion === undefined ? '' : ` (draft UID ${item.completion.draftUid})`;
        return {
            source: 'discord-outbox',
            key:    item.id,
            wake:   false,
            text:   `The queued request to approve ${approval}${draft} was dropped: ${cause}. The admin may never have seen its card in channel ${item.destination}, but the card can be there all the same. Look in the channel before you ask again.`,
        };
    }
    const posted = item.progress.deliveredParts;
    let partial = '';
    let unrecorded = 'it';
    let remainder = item.payload.text ?? '';
    // deliveredParts is validated as a nonnegative integer; absent and zero both mean none posted.
    if(posted) {
        const chunks = messageChunksFor(item);
        const confirmed = `first ${posted} of ${chunks.length} parts were`;
        partial = ` ${item.progress.outcome === 'unknown' ? `At least the ${confirmed}` : `The ${confirmed} already`} posted; only the rest is shown.`;
        unrecorded = 'the rest';
        remainder = chunks.slice(posted).join('\n\n');
    }
    const quoted = boundNoticeText(remainder);
    const subject = `A queued Discord message${QUIET_OUTPUT_KIND[item.type] ?? ''} to channel ${item.destination}`;
    let text = `${subject} was dropped and NOT delivered: ${cause}.${partial} Undelivered text:\n\n${quoted}`;
    if(item.progress.outcome === 'unknown') {
        text = `${subject} was dropped, but it may already have been posted: the outbox has no record of its delivery, and ${cause}. Check the channel before sending it again.${partial} Unconfirmed text:\n\n${quoted}`;
    } else if(reason === 'expired') {
        text = `${subject} was dropped: ${cause}.${partial} There is no record that ${unrecorded} was posted, but it may have been. Check the channel before sending it again. Unconfirmed text:\n\n${quoted}`;
    }
    return { source: 'discord-outbox', key: item.id, wake: item.type === 'agent_response' && item.origin !== 'notification', text };
}

/**
 * A deleted reply target is reported regardless of the queued message's type. Other discards
 * are reported for every type but email notifications, which Izzy neither wrote nor waits for.
 * The notice and deletion commit together.
 */
export function createOutboxDiscardReporter(discard: (item: OutboxItem, notice: NotifyParams, reason: ReportedDiscardReason) => 'discarded' | false): OutboxDiscardReporter {
    return (item, reason) => {
        if(reason !== 'reply_target_deleted' && item.type === 'email_notification') {
            return true;
        }
        return discard(item, describeDiscardedMessage(item, reason), reason);
    };
}

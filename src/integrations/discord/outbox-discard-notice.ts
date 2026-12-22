/**
 * Notices telling Izzy that the outbox discarded one of their queued Discord messages undelivered
 * (#141), including a queued reply whose target was deleted.
 */
import type { NotifyParams } from '@/agent';
import { boundNoticeText, describeDroppedReply, messageChunksFor } from '@/integrations/discord/outbox-replay';
import type { DrainerDiscardReason, OutboxDiscardReporter, OutboxItem } from '@/services';

const DISCARD_REASON_TEXT: Record<Exclude<DrainerDiscardReason, 'reply_target_deleted'>, string> = {
    permanent_error:    'it ran out of delivery attempts',
    classified_abandon: 'Discord rejected it with an error judged permanent',
    stale_epoch:        'it was queued under a Discord connection that no longer applies',
};

/**
 * The notification Izzy receives when the drainer discards a queued message. An item whose last
 * outcome is `unknown` may already have been posted, so the notice says so rather than claiming
 * it was not delivered. After a partial delivery only the parts not yet posted are quoted. A
 * deleted reply target retains its own waking notice. For other reasons a message sent during
 * a notification turn is reported without waking Izzy, to avoid a notification loop.
 */
export function describeDiscardedMessage(item: OutboxItem, reason: DrainerDiscardReason): NotifyParams {
    if(reason === 'reply_target_deleted') {
        // Replay requests this disposition only after checking the reply target on this payload.
        return describeDroppedReply(item, item.payload.replyToMessageId!);
    }
    const lastError = item.progress.lastError === undefined ? '' : ` (last error: ${item.progress.lastError})`;
    const cause = `${DISCARD_REASON_TEXT[reason]}${lastError}`;
    const posted = item.progress.deliveredParts;
    let partial = '';
    let remainder = item.payload.text ?? '';
    // deliveredParts is validated as a nonnegative integer; absent and zero both mean none posted.
    if(posted) {
        const chunks = messageChunksFor(item);
        partial = ` The first ${posted} of ${chunks.length} parts were already posted; only the rest is shown.`;
        remainder = chunks.slice(posted).join('\n\n');
    }
    const quoted = boundNoticeText(remainder);
    const text = item.progress.outcome === 'unknown'
        ? `A queued Discord message to channel ${item.destination} was dropped, but it may already have been posted: Discord never confirmed its delivery, and ${cause}. Check the channel before sending it again.${partial} Unconfirmed text:\n\n${quoted}`
        : `A queued Discord message to channel ${item.destination} was dropped and NOT delivered: ${cause}.${partial} Undelivered text:\n\n${quoted}`;
    return { source: 'discord-outbox', key: item.id, wake: item.origin !== 'notification', text };
}

/**
 * A deleted reply target is reported regardless of the queued message's type. Other discards
 * report only Izzy's own words. The notice and deletion commit together.
 */
export function createOutboxDiscardReporter(discard: (item: OutboxItem, notice: NotifyParams, reason: DrainerDiscardReason) => 'discarded' | false): OutboxDiscardReporter {
    return (item, reason) => {
        if(reason !== 'reply_target_deleted' && item.type !== 'agent_response') {
            return true;
        }
        return discard(item, describeDiscardedMessage(item, reason), reason);
    };
}

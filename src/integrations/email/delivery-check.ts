import { emailSendParamsSchema } from './outbound-approvals';
import type { WildDuckClient } from './wildduck-client';
import { EmailFolder } from '@/config';
import type { DeliveryCheck, DeliveryCheckInput } from '@/services';

function undetermined(reason: string): DeliveryCheck {
    return { verdict: 'undetermined', reason };
}

/**
 * Check an approved `email_send` action's destination, from the draft's Message-ID and Date recorded
 * at approval.
 *
 * WildDuck's submit rewrites the draft's Date to the send time before it queues anything, then
 * moves the draft into Sent Mail with its Message-ID unchanged. So only the same, untouched draft in
 * Drafts proves that nothing was sent. A draft that is gone, without a Sent copy, is undetermined
 * and never absent, since a resend of it could only fail the same way.
 *
 * The delivery window is not used: a Message-ID identifies one email, so a Sent copy found at any
 * time means that it went out and must not be sent again. Unparseable params throw.
 */
export async function checkEmailSendDelivery(
    client: Pick<WildDuckClient, 'getMessage' | 'findMessageByMessageId'>,
    input: DeliveryCheckInput
): Promise<DeliveryCheck> {
    const { uid, messageId, draftDate } = emailSendParamsSchema.parse(input.params);
    if(await client.findMessageByMessageId(EmailFolder.Sent, messageId, input.signal)) {
        return { verdict: 'delivered' };
    }
    const draft = await client.getMessage(EmailFolder.Drafts, uid, input.signal);
    if(draft === null) {
        return undetermined('the draft is gone from Drafts and no copy was found in Sent Mail');
    }
    if(draft.messageId !== messageId || draft.draft !== true) {
        return undetermined('the message at the draft’s uid is no longer the approved draft');
    }
    if(draft.date !== draftDate) {
        return undetermined('the draft’s Date has changed since approval, so a submit reached WildDuck');
    }
    return { verdict: 'not-delivered' };
}

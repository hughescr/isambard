import { InvariantViolationError } from '@/errors';
import {
    bskyDmContentKey,
    bskyDmParamsSchema,
    bskyReplyContentKey,
    bskyReplyParamsSchema,
    checkBskyDmDelivery,
    checkBskyReplyDelivery,
    type BlueskyClient,
    type BskyReplyInput
} from '@/integrations/bsky';
import { checkEmailSendDelivery, submitApprovedDraft, type WildDuckClient } from '@/integrations/email';
import type { createApprovedOutboundActionExecutor } from '@/services';

/** What approved actions are sent through; a part is undefined when its service was never set up. */
export interface ApprovedActionClients {
    bskyClient: BlueskyClient | undefined
    emailSetup: { wildDuckClient: WildDuckClient } | undefined
}

/** What the approved-outbound-action executor needs for each action type. */
export type ApprovedActionHandlers = Pick<Parameters<typeof createApprovedOutboundActionExecutor>[0], 'executors' | 'verifiers'>;

/**
 * Builds how each type of approved outbound action is sent, and how its destination is checked
 * when the outcome of a send is unknown. A handler whose client is missing rejects with an
 * InvariantViolationError when it is called.
 */
export function createApprovedActionHandlers({ bskyClient, emailSetup }: ApprovedActionClients): ApprovedActionHandlers {
    return {
        executors: {
            bsky_reply: async (params, signal) => {
                if(!bskyClient) {
                    throw new InvariantViolationError('approvedActionExecutor.bsky_reply', 'Bluesky client not available');
                }
                // The flat stored shape is parsed (and AT-URI/CID branded) here; the domain
                // BskyReplyInput is built from its fields.
                const parsed = bskyReplyParamsSchema.parse(params);
                const reply: BskyReplyInput = {
                    parent: { uri: parsed.parentUri, cid: parsed.parentCid },
                    root:   (parsed.rootUri !== undefined && parsed.rootCid !== undefined) ? { uri: parsed.rootUri, cid: parsed.rootCid } : undefined,
                };
                await bskyClient.replyToPost(parsed.text, reply, signal);
            },
            bsky_dm: async (params, signal) => {
                if(!bskyClient) {
                    throw new InvariantViolationError('approvedActionExecutor.bsky_dm', 'Bluesky client not available');
                }
                const parsed = bskyDmParamsSchema.parse(params);
                await bskyClient.sendDirectMessage(parsed.convoId, parsed.text, signal);
            },
            email_send: async (params, signal, attempt) => {
                if(!emailSetup) {
                    throw new InvariantViolationError('approvedActionExecutor.email_send', 'Email not available');
                }
                // Re-reads the draft and submits it only if it still matches what was approved.
                await submitApprovedDraft(emailSetup.wildDuckClient, params, attempt, signal);
            },
        },
        // #108: when a send's outcome is unknown, look for it at its destination before any resend.
        verifiers: {
            bsky_reply: {
                contentKey: bskyReplyContentKey,
                check:      async (input) => {
                    if(!bskyClient) {
                        throw new InvariantViolationError('approvedActionExecutor.verifiers.bsky_reply', 'Bluesky client not available');
                    }
                    return checkBskyReplyDelivery(bskyClient, input);
                },
            },
            bsky_dm: {
                contentKey: bskyDmContentKey,
                check:      async (input) => {
                    if(!bskyClient) {
                        throw new InvariantViolationError('approvedActionExecutor.verifiers.bsky_dm', 'Bluesky client not available');
                    }
                    return checkBskyDmDelivery(bskyClient, input);
                },
            },
            email_send: {
                contentKey: () => undefined,
                check:      async (input) => {
                    if(!emailSetup) {
                        throw new InvariantViolationError('approvedActionExecutor.verifiers.email_send', 'Email not available');
                    }
                    return checkEmailSendDelivery(emailSetup.wildDuckClient, input);
                },
            },
        },
    };
}

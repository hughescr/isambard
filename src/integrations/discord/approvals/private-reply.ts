import { logger } from '@hughescr/logger';
import { type EmbedBuilder, MessageFlags } from 'discord.js';
import { fitText } from './fit-text';

/** Discord's limit on a message's content. */
const CONTENT_MAX = 2000;

/** What the admin reads when a click failed; the card it was made on keeps its content and controls. */
export const CLICK_FAILED = 'An error occurred processing your request. Please try again.';

/** What the admin reads when a click worked and only its card could not be redrawn; it asks for no second click. */
export const CARD_NOT_UPDATED = 'Your click was processed, but the card could not be updated.';

/** The part of an acknowledged click, menu choice or form that a private reply needs. */
interface FollowUpTarget {
    followUp: (reply: { content?: string, embeds?: EmbedBuilder[], flags: MessageFlags.Ephemeral }) => Promise<unknown>
}

/**
 * Answer an acknowledged card interaction with an ephemeral follow-up that only the admin sees,
 * leaving the card alone. Text from outside belongs in an embed, where it can mention nobody. A
 * failure is only logged.
 */
export async function replyPrivately(interaction: FollowUpTarget, reply: string | EmbedBuilder): Promise<void> {
    try {
        await interaction.followUp({
            ...(typeof reply === 'string' ? { content: fitText(reply, CONTENT_MAX) } : { embeds: [reply] }),
            flags: MessageFlags.Ephemeral,
        });
    } catch (err: unknown) {
        logger.warn({ err, msg: 'Failed to send a private reply to an approval click' });
    }
}

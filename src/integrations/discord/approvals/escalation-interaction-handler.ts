import { logger } from '@hughescr/logger';
import { EmbedBuilder, MessageFlags, type ButtonInteraction } from 'discord.js';
import { approvalCardEditGate, type ApprovalCardEditGate } from './card-edit-gate';
import { APPROVAL_PENDING } from './interaction-handler';
import { outcomeEmbed } from './outcome-delivery';
import { APPROVED_ACTION_MARK_SENT_PREFIX } from '@/config';
import { describeApprovedActionOutcome, isPastSendWindow, isUnverified, type ApprovedOutboundAction, type ApprovedOutboundActionBackend } from '@/services';
import { parseCustomId } from '@/utils';

export interface ApprovedActionEscalationHandlerDeps {
    /** Keep the methods bound to their backend. */
    backend:      Pick<ApprovedOutboundActionBackend, 'get' | 'resolveUnverified'>
    /** Report a "Mark sent" straight away (card and Izzy). */
    wakeReporter: () => void
    /** Send a "Resend" straight away, through the executor's own claim → send → settle. */
    wakeExecutor: () => void
    /** Orders this click's card update before any outcome edit; the process-wide gate when omitted. */
    cardEdits?:   ApprovalCardEditGate
}

/**
 * Handles the admin's "Mark sent" and "Resend" buttons on an approved action whose outcome has
 * been unknown for 24 hours (#125). The bot's click routing lets only the admin's clicks through.
 *
 * - A button acts only while the row is still `unverified` at the `updatedAt` revision that the button
 *   was drawn for. So a double click, a card of an earlier unknown episode, or a click after a check
 *   decided changes nothing, and the admin is told so privately.
 * - Nothing is sent from here. "Resend" gives the row back to the executor, the only sender; once the
 *   action is past its send window it is refused, and the executor closes the row.
 * - "Mark sent" logs no sent activity, and Izzy is told that the admin marked it: nothing confirmed a
 *   send.
 * - The click holds the card on the {@link ApprovalCardEditGate} while it reads, decides and redraws.
 *   An escalation edit that waits then finds the row changed, and the outcome always lands after.
 */
export class ApprovedActionEscalationHandler {
    private readonly cardEdits: ApprovalCardEditGate;

    constructor(private readonly deps: ApprovedActionEscalationHandlerDeps) {
        this.cardEdits = deps.cardEdits ?? approvalCardEditGate;
    }

    async handleButton(interaction: ButtonInteraction): Promise<void> {
        const parsed = parseCustomId(interaction.customId);
        if(parsed?.value === undefined) {
            await this.replyPrivately(interaction, 'This button is not recognised.');
            return;
        }
        const { id: actionId, value: revision } = parsed;
        const markSent = parsed.prefix === APPROVED_ACTION_MARK_SENT_PREFIX;

        const release = await this.cardEdits.acquire(interaction.message.id);
        try {
            let resolved: ApprovedOutboundAction | undefined;
            let refusal = 'This action has already moved on — nothing was changed.';
            try {
                const current = await this.currentEpisode(actionId, revision);
                if(current !== undefined) {
                    if(markSent) {
                        resolved = await this.deps.backend.resolveUnverified(current, 'executed', 'admin');
                    } else if(isPastSendWindow(current, Date.now())) {
                        refusal = 'This was approved more than 3 days ago, so it is not sent again — nothing was changed.';
                    } else {
                        resolved = await this.deps.backend.resolveUnverified(current, 'approved');
                    }
                }
            } catch (err: unknown) {
                logger.error({ err, actionId, msg: 'Approved action escalation button could not be recorded' });
                await this.replyPrivately(interaction, 'Could not record that — nothing was changed. Please try again.');
                return;
            }
            if(resolved === undefined) {
                await this.replyPrivately(interaction, refusal);
                return;
            }

            if(markSent) {
                this.deps.wakeReporter();
            } else {
                this.deps.wakeExecutor();
            }
            const embed = markSent
                ? outcomeEmbed(describeApprovedActionOutcome(resolved).card)
                : new EmbedBuilder().setTitle('Resend authorised by admin — sending again…').setColor(APPROVAL_PENDING);
            // Buttons on any message but the card are on the admin ping, whose words ask for this very
            // decision; Discord keeps content that an edit leaves out. A card's own content stays.
            const words = interaction.message.id === resolved.approvalCard.messageId ? {} : { content: '' };
            try {
                await interaction.update({ ...words, embeds: [embed], components: [] });
            } catch (err: unknown) {
                logger.warn({ err, actionId, msg: 'Failed to show the admin decision on the card — the next outcome will replace it' });
            }
        } finally {
            release();
        }
    }

    /** The row, if it is still in the unknown episode that the button was drawn for. */
    private async currentEpisode(actionId: string, revision: string) {
        const current = await this.deps.backend.get(actionId);
        return current !== undefined && isUnverified(current) && current.updatedAt === revision ? current : undefined;
    }

    private async replyPrivately(interaction: ButtonInteraction, content: string): Promise<void> {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
}

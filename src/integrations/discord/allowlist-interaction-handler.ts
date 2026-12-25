import { LabelBuilder, ModalBuilder, TextInputBuilder } from '@discordjs/builders';
import { logger } from '@hughescr/logger';
import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    TextInputStyle,
    type ButtonInteraction,
    type ModalSubmitInteraction
} from 'discord.js';
import { fieldText } from './approvals/fit-text';
import { CARD_NOT_UPDATED, CLICK_FAILED, replyPrivately } from './approvals/private-reply';
import { BRIGHT_GREEN, BLUE } from './colors';
import { formatIdentifiers } from './contact-commands';
import type { AllowlistSagaExecutor, SagaInteractionResult } from '@/services';
import { contactFingerprint, type ContactBackend, type Contact, type ContactIdentifier, type PersonId } from '@/storage';
import { encodeCustomId, parseCustomId } from '@/utils';

/** What the admin reads when a decision was refused; the card then asks about the person whom these mean. */
const REFUSED = {
    moved_on:      'Nothing was changed: the person now under review is not the one that your card showed, or their contact has changed since. Check the person on the card before you choose.',
    address_taken: 'Nobody was added to the allowlist: this address is already linked to the person on the card. To give it to somebody else, unlink it from them first.',
} as const;

/** The address that a review links, as its cards show it. One that a contact can hold (500 characters) is never cut. */
function addressText({ platform, value }: ContactIdentifier): string {
    return fieldText(`${platform}: ${value}`);
}

/**
 * The slice of {@link AllowlistInteractionHandler} that approval adapters use to start the
 * allowlist saga from an approve+allowlist interaction (its follow-up can carry a button).
 */
export type AllowlistApprovalStarter = Pick<AllowlistInteractionHandler, 'startFromApproval'>;

export interface AllowlistInteractionHandlerDeps {
    executor:       AllowlistSagaExecutor
    contactBackend: ContactBackend
}

/**
 * Handles Discord modal and button interactions for the allowlist saga flow.
 *
 * CustomId patterns handled:
 * - Modal:  allowlist-name:{sagaId}         — admin submitted a display name
 * - Button: allowlist-yes:{sagaId}:{fingerprint}  — admin confirmed the contact that the card shows
 * - Button: allowlist-next:{sagaId}:{fingerprint} — admin wants to see the match after that one
 * - Button: allowlist-create:{sagaId}       — admin wants to create a new contact
 * - Button: allowlist-startmodal:{sagaId}   — admin clicked "set up allowlist" to open the modal
 */
export class AllowlistInteractionHandler {
    private readonly deps: AllowlistInteractionHandlerDeps;

    constructor(deps: AllowlistInteractionHandlerDeps) {
        this.deps = deps;
    }

    /**
     * Handle a modal submission (display name input).
     * CustomId: allowlist-name:{sagaId}
     */
    async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
        const sagaId = parseCustomId(interaction.customId)?.id;
        // Stryker disable next-line llm: parseCustomId returns an id only when it is non-empty, so sagaId is a non-empty string or undefined and !sagaId coincides with sagaId === undefined.
        if(!sagaId) {
            return;
        }

        await interaction.deferUpdate();

        const displayName = interaction.fields.getTextInputValue('display-name').trim();
        if(displayName === '') {
            // A blank name would match every contact as a prefix. Tell the admin privately and
            // leave the flow's own message (with its "Set up allowlist entry" button) as it is,
            // so they can retry; the saga is untouched.
            await replyPrivately(interaction, 'A display name is required. Click "Set up allowlist entry" again and enter one.');
            return;
        }
        await this.runStep(interaction, sagaId, 'name submission', () => this.deps.executor.submitName(sagaId, displayName));
    }

    /**
     * Handle a button click (yes/next/create/startmodal).
     * CustomIds: allowlist-yes:{sagaId}:{fingerprint}, allowlist-next:{sagaId}:{fingerprint},
     *            allowlist-create:{sagaId}, allowlist-startmodal:{sagaId}
     */
    async handleButton(interaction: ButtonInteraction): Promise<void> {
        const parsed = parseCustomId(interaction.customId);
        if(!parsed) {
            return;
        }
        // `shown` is absent, and refused, on a card from before the button named the contact it shows.
        const { prefix, id: sagaId, value: shown } = parsed;

        // allowlist-startmodal must show a modal — cannot deferUpdate first
        if(prefix === 'allowlist-startmodal') {
            await this.handleStartModal(interaction, sagaId);
            return;
        }

        await interaction.deferUpdate();

        switch(prefix) {
            case 'allowlist-yes': {
                await this.runStep(interaction, sagaId, 'button', () => this.deps.executor.confirmMatch(sagaId, shown));
                break;
            }
            case 'allowlist-next': {
                await this.runStep(interaction, sagaId, 'button', () => this.deps.executor.skipMatch(sagaId, shown));
                break;
            }
            case 'allowlist-create': {
                await this.runStep(interaction, sagaId, 'button', () => this.deps.executor.createNew(sagaId));
                break;
            }
        }
    }

    /**
     * Run one saga step, then draw its result on the card. A failed step leaves the card and its
     * buttons alone, for another try; after a step that worked, a failed drawing never asks for one.
     */
    private async runStep(interaction: ModalSubmitInteraction | ButtonInteraction, sagaId: string, what: string, step: () => Promise<SagaInteractionResult>): Promise<void> {
        let result: SagaInteractionResult;
        try {
            result = await step();
        } catch (err) {
            logger.error({ err, sagaId, msg: `Allowlist saga: failed to process ${what}` });
            await replyPrivately(interaction, CLICK_FAILED);
            return;
        }
        let notice: string | undefined = result.action === 'review_match' && result.refused ? REFUSED[result.refused] : undefined;
        try {
            await this.renderResult(interaction, result);
        } catch (err) {
            logger.warn({ err, sagaId, msg: 'Allowlist saga: failed to show a result on its card' });
            notice ??= CARD_NOT_UPDATED;
        }
        if(notice !== undefined) {
            await replyPrivately(interaction, notice);
        }
    }

    /**
     * Kick off the allowlist saga from an approve+allowlist button or select menu interaction.
     * Must be called AFTER deferUpdate() has already been issued by the caller.
     * Shows a followUp if a name is needed, or records success inline.
     */
    async startFromApproval(
        interaction: { followUp: (options: { content: string, components?: ActionRowBuilder<ButtonBuilder>[], flags: MessageFlags.Ephemeral }) => Promise<unknown> },
        platform: 'email' | 'bsky',
        identifierValue: string,
        displayNameHint?: string
    ): Promise<{ allowlistSuffix: string }> {
        try {
            const result = await this.deps.executor.start(platform, identifierValue, displayNameHint);

            // Stryker disable next-line llm: result.action is a string-literal union, so loose and strict comparison to this literal are equivalent.
            if(result.action === 'completed') {
                // Contact already exists — add a note in a followUp
                await interaction.followUp({ content: `✓ **${result.displayName}** added to allowlist.`, flags: MessageFlags.Ephemeral });
                return { allowlistSuffix: ` + ${result.displayName} allowlisted` };
            }

            if(result.action === 'need_name') {
                // Show a follow-up message with a "Set up allowlist entry" button
                const sagaId = result.sagaId;
                const row    = new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId(encodeCustomId({ prefix: 'allowlist-startmodal', id: sagaId }))
                        .setLabel('Set up allowlist entry')
                        .setStyle(ButtonStyle.Primary)
                );
                await interaction.followUp({ content: `Add to allowlist: ${addressText({ platform, value: identifierValue })}`, components: [row], flags: MessageFlags.Ephemeral });
            }
        } catch (err) {
            logger.error({ err, platform, identifierValue, msg: 'Allowlist saga: failed to start from approval' });
        }
        return { allowlistSuffix: '' };
    }

    /**
     * Handle the allowlist-startmodal button: show the name-entry modal.
     * This is the FIRST response to the interaction — must NOT have deferUpdate() before it.
     */
    private async handleStartModal(interaction: ButtonInteraction, sagaId: string): Promise<void> {
        const modal = new ModalBuilder()
            .setCustomId(encodeCustomId({ prefix: 'allowlist-name', id: sagaId }))
            .setTitle('Add to Allowlist');

        const nameInput = new TextInputBuilder()
            .setCustomId('display-name')
            .setStyle(TextInputStyle.Short);
        nameInput.setRequired(true);
        nameInput.setPlaceholder('Enter display name for new contact');

        const nameLabel = new LabelBuilder();
        nameLabel.setLabel('Display name');
        nameLabel.setTextInputComponent(nameInput);
        modal.addLabelComponents(nameLabel);

        await interaction.showModal(modal);
    }

    /**
     * Render a saga step result as a Discord embed/buttons.
     */
    private async renderResult(
        interaction: ModalSubmitInteraction | ButtonInteraction,
        result: SagaInteractionResult
    ): Promise<void> {
        switch(result.action) {
            case 'completed': {
                await this.renderCompleted(interaction, result.displayName);
                break;
            }
            case 'review_match': {
                const contact = await this.deps.contactBackend.getContact(result.matchPersonId);
                const embed   = this.buildContactReviewEmbed(contact, result.matchPersonId, result.address);
                const row     = this.buildReviewButtons(result.sagaId, contactFingerprint(result.matchPersonId, contact));
                await interaction.editReply({ embeds: [embed], components: [row] });
                break;
            }
            case 'unavailable': {
                if(result.reason === 'already_completed') {
                    // A repeated click on a finished flow shows the same completion again.
                    await this.renderCompleted(interaction, result.displayName);
                    break;
                }
                const embed = new EmbedBuilder()
                    .setTitle('This request is no longer active')
                    .setDescription('It has expired or was already processed.')
                    .setColor(BLUE);
                await interaction.editReply({ embeds: [embed], components: [] });
                break;
            }
        }
    }

    private async renderCompleted(interaction: ModalSubmitInteraction | ButtonInteraction, displayName: string): Promise<void> {
        const embed = new EmbedBuilder()
            .setTitle('Added to Allowlist ✓')
            .setDescription(`**${displayName}** has been added to the allowlist.`)
            .setColor(BRIGHT_GREEN);
        await interaction.editReply({ embeds: [embed], components: [] });
    }

    private buildContactReviewEmbed(contact: Contact | undefined, personId: PersonId, address: ContactIdentifier): EmbedBuilder {
        const embed = new EmbedBuilder()
            .setTitle('Is this the same person?')
            .setColor(BLUE)
            .addFields({ name: 'Address to link', value: addressText(address), inline: false });

        if(contact) {
            embed.addFields({ name: 'Name', value: fieldText(contact.displayName), inline: true });
            embed.addFields({ name: 'Person ID', value: contact.personId, inline: true });
            // Stryker disable next-line EqualityOperator,llm: length > 0 and length >= 1 are equivalent for a non-negative integer array length
            if(contact.identifiers.length > 0) {
                embed.addFields({ name: 'Identifiers', value: formatIdentifiers(contact.identifiers), inline: false });
            }
            if(contact.notes) {
                embed.addFields({ name: 'Notes', value: fieldText(contact.notes), inline: false });
            }
        } else {
            embed.setDescription(`Contact ${personId} not found`);
        }

        return embed;
    }

    /** The buttons under a contact; those that decide about it carry its fingerprint, `value`. */
    private buildReviewButtons(sagaId: string, value: string): ActionRowBuilder<ButtonBuilder> {
        return new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(encodeCustomId({ prefix: 'allowlist-yes', id: sagaId, value }))
                .setLabel('Yes, this person')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(encodeCustomId({ prefix: 'allowlist-next', id: sagaId, value }))
                .setLabel('No, show next')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(encodeCustomId({ prefix: 'allowlist-create', id: sagaId }))
                .setLabel('Create new person')
                .setStyle(ButtonStyle.Primary)
        );
    }
}

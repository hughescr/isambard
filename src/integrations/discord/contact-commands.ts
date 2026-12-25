import { logger } from '@hughescr/logger';
import { ActionRowBuilder, ApplicationIntegrationType, ButtonBuilder, ButtonStyle, EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { z } from 'zod';
import { escapeForCard, fieldLines, fieldText } from './approvals/fit-text';
import { CARD_NOT_UPDATED, CLICK_FAILED, replyPrivately } from './approvals/private-reply';
import { GREEN, RED, AMBER } from './colors';
import { splitMessageLines } from './messages';
import { CONTACT_PREFIXES } from '@/config';
import { ContactNotFoundError } from '@/errors';
import { contactFingerprint, contactIdentifierSchema, createPersonId, type Contact, type ContactBackend, type ContactChangeRequest, type ContactIdentifier, generatePersonId, type PersonId } from '@/storage';
import { encodeCustomId, parseCustomId } from '@/utils';

/**
 * Contact identifiers as the value of a card's field, one on each line. An identifier is shown
 * whole or not at all; the last line says how many are not shown.
 */
export function formatIdentifiers(identifiers: ContactIdentifier[]): string {
    return fieldLines(identifiers.map(id => escapeForCard(`${id.platform}: ${id.value}`)), count => `(shortened: ${count} more not shown)`);
}

/**
 * Format a Contact into a Discord embed.
 */
function buildContactEmbed(contact: Contact): EmbedBuilder {
    // Stryker disable next-line llm: independent EmbedBuilder setters serialize identically regardless of call order
    const embed = new EmbedBuilder().setTitle(contact.displayName).setColor(GREEN);
    embed.addFields({ name: 'Person ID', value: contact.personId, inline: true });

    // Stryker disable next-line llm: identifiers is a typed non-null array, so the null guard is unreachable and integral length makes > 0 equal >= 1
    if(contact.identifiers.length > 0) {
        embed.addFields({ name: 'Identifiers', value: formatIdentifiers(contact.identifiers), inline: false });
    }

    if(contact.notes) {
        embed.addFields({ name: 'Notes', value: fieldText(contact.notes), inline: false });
    }

    embed.addFields({ name: 'Updated', value: contact.updatedAt, inline: true });

    return embed;
}

type ContactCreateRequest = Extract<ContactChangeRequest, { action: 'create' }>;

/**
 * A change with the creation time of the contact that it was requested for. That names the contact,
 * also after an edit of it: the card shows the change alone, which stays right through an unrelated
 * edit, while a person id can pass to another contact.
 */
type PendingUpdate = Extract<ContactChangeRequest, { action: 'update' }> & { createdAt: string };

/**
 * Build a Discord embed for a pending contact change request.
 * @param request The contact change request details
 * @param uuid Optional UUID for the approval buttons. Generated via crypto.randomUUID() if not provided.
 */
export function buildContactApprovalEmbed(request: ContactChangeRequest, uuid: string = crypto.randomUUID()): {
    embed:     EmbedBuilder
    actionRow: ActionRowBuilder<ButtonBuilder>
} {
    const title = request.action === 'create' ? 'Contact Create Request' : 'Contact Update Request';
    const embed = new EmbedBuilder()
        .setTitle(title)
        .setColor(AMBER);

    if(request.action === 'create') {
        embed.addFields({ name: 'Display Name', value: fieldText(request.displayName), inline: true });
        if(request.personId) {
            embed.addFields({ name: 'Person ID', value: request.personId, inline: true });
        }
        if(request.addIdentifiers.length > 0) {
            embed.addFields({ name: 'Add Identifiers', value: formatIdentifiers(request.addIdentifiers), inline: false });
        }
    } else {
        embed.addFields({ name: 'Person ID', value: request.personId, inline: true });
        if(request.addIdentifiers && request.addIdentifiers.length > 0) {
            embed.addFields({ name: 'Add Identifiers', value: formatIdentifiers(request.addIdentifiers), inline: false });
        }
        if(request.removeIdentifiers && request.removeIdentifiers.length > 0) {
            embed.addFields({ name: 'Remove Identifiers', value: formatIdentifiers(request.removeIdentifiers), inline: false });
        }
    }

    if(request.notes) {
        embed.addFields(
            { name: 'Notes', value: fieldText(request.notes), inline: false }
        );
    } else if(request.action === 'update' && request.notes !== undefined) {
        embed.addFields({ name: 'Clear notes', value: 'The notes of this contact are deleted.', inline: false });
    }

    const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'contact-approve', id: uuid }))
            .setLabel('Approve')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'contact-reject', id: uuid }))
            .setLabel('Reject')
            .setStyle(ButtonStyle.Danger)
    );

    return { embed, actionRow };
}

/**
 * Build the /contact slash command with add, link, unlink, list, and show subcommands.
 */
export function buildContactCommand(): SlashCommandBuilder {
    return new SlashCommandBuilder()
        .setName('contact')
        .setDescription('Manage the contacts address book')
        .setContexts([
            InteractionContextType.Guild,
            InteractionContextType.BotDM,
            InteractionContextType.PrivateChannel,
        ])
        .setIntegrationTypes([ApplicationIntegrationType.GuildInstall])
        .addSubcommand(sub =>
            sub
                .setName('add')
                .setDescription('Create a new contact')
                .addStringOption(opt =>
                    opt
                        .setName('name')
                        .setDescription('Display name for the contact')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt
                        .setName('discord')
                        .setDescription('Discord username')
                        .setRequired(false)
                )
                .addStringOption(opt =>
                    opt
                        .setName('email')
                        .setDescription('Email address')
                        .setRequired(false)
                )
                .addStringOption(opt =>
                    opt
                        .setName('bsky')
                        .setDescription('Bluesky handle')
                        .setRequired(false)
                )
                .addStringOption(opt =>
                    opt
                        .setName('nickname')
                        .setDescription('Nickname or alias')
                        .setRequired(false)
                )
                .addStringOption(opt =>
                    opt
                        .setName('notes')
                        .setDescription('Notes about this person')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('link')
                .setDescription('Add an identifier to an existing contact')
                .addStringOption(opt =>
                    opt
                        .setName('person')
                        .setDescription('Contact personId (e.g., alice-wonderland)')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt
                        .setName('platform')
                        .setDescription('Platform type')
                        .setRequired(true)
                        .addChoices(
                            { name: 'name',     value: 'name' },
                            { name: 'nickname', value: 'nickname' },
                            { name: 'discord',  value: 'discord' },
                            { name: 'email',    value: 'email' },
                            { name: 'bsky',     value: 'bsky' }
                        )
                )
                .addStringOption(opt =>
                    opt
                        .setName('id')
                        .setDescription('The identifier value')
                        .setRequired(true)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('unlink')
                .setDescription('Remove an identifier from an existing contact')
                .addStringOption(opt =>
                    opt
                        .setName('person')
                        .setDescription('Contact personId (e.g., alice-wonderland)')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt
                        .setName('platform')
                        .setDescription('Platform type')
                        .setRequired(true)
                        .addChoices(
                            { name: 'name',     value: 'name' },
                            { name: 'nickname', value: 'nickname' },
                            { name: 'discord',  value: 'discord' },
                            { name: 'email',    value: 'email' },
                            { name: 'bsky',     value: 'bsky' }
                        )
                )
                .addStringOption(opt =>
                    opt
                        .setName('id')
                        .setDescription('The identifier value')
                        .setRequired(true)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('list')
                .setDescription('List all contacts')
        )
        .addSubcommand(sub =>
            sub
                .setName('show')
                .setDescription('Show details for a contact')
                .addStringOption(opt =>
                    opt
                        .setName('person')
                        .setDescription('Contact personId or fuzzy name')
                        .setRequired(true)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('edit')
                .setDescription('Edit a contact\'s name or notes')
                .addStringOption(opt =>
                    opt
                        .setName('person')
                        .setDescription('Contact personId or fuzzy name')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt
                        .setName('name')
                        .setDescription('New display name')
                        .setRequired(false)
                        .setMinLength(1)
                )
                .addStringOption(opt =>
                    opt
                        .setName('notes')
                        .setDescription('New notes (leave empty to clear)')
                        .setRequired(false)
                        .setMinLength(0)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('delete')
                .setDescription('Delete a contact')
                .addStringOption(opt =>
                    opt
                        .setName('person')
                        .setDescription('Contact personId or fuzzy name')
                        .setRequired(true)
                )
        ) as SlashCommandBuilder;
}

/**
 * Build a Discord embed + action row for confirming a contact deletion.
 */
export function buildDeleteConfirmationEmbed(contact: Contact, uuid: string): {
    embed:     EmbedBuilder
    actionRow: ActionRowBuilder<ButtonBuilder>
} {
    const embed = buildContactEmbed(contact);
    embed.setDescription('Are you sure you want to delete this contact?');

    const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'contact-delete-confirm', id: uuid }))
            .setLabel('Confirm')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: 'contact-delete-cancel', id: uuid }))
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary)
    );

    return { embed, actionRow };
}

/** What the admin reads after a click on a card whose request is not pending any more. */
const REQUEST_NOT_FOUND = 'This request has already been processed or expired.';

/** What the admin reads when a card was made for a contact that is not there any more as it was. */
const CONTACT_MOVED_ON = 'Nothing was changed: the contact that this card was made for has changed or no longer exists. If you still want this, a new request is needed.';

/**
 * Handles /contact slash command interactions.
 * Only the admin (adminDiscordUserId) is authorized to use these commands.
 */
export class ContactCommandHandler {
    private readonly backend:            ContactBackend;
    private readonly adminDiscordUserId: string;
    private readonly approvalHandler?:   ContactApprovalHandler;

    constructor(backend: ContactBackend, adminDiscordUserId: string, approvalHandler?: ContactApprovalHandler) {
        this.backend            = backend;
        this.adminDiscordUserId = adminDiscordUserId;
        this.approvalHandler    = approvalHandler;
    }

    async handle(interaction: ChatInputCommandInteraction): Promise<void> {
        // Permission check — only the admin may manage contacts
        if(interaction.user.id !== this.adminDiscordUserId) {
            await interaction.reply({
                content: 'Only the admin can manage contacts.',
                flags:   MessageFlags.Ephemeral,
            });
            return;
        }

        // Stryker disable next-line llm: discord.js getSubcommand() throws rather than returning undefined, so a fallback is unreachable
        const subcommand = interaction.options.getSubcommand();

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        switch(subcommand) {
            case 'add': {
                await this.handleAdd(interaction);
                break;
            }
            case 'link':
            case 'unlink': {
                await this.handleIdentifier(interaction, subcommand);
                break;
            }
            case 'list': {
                await this.handleList(interaction);
                break;
            }
            case 'edit': {
                await this.handleEdit(interaction);
                break;
            }
            case 'delete': {
                await this.handleDelete(interaction);
                break;
            }
            default: {
                await this.handleShow(interaction);
            }
        }
    }

    private async handleAdd(interaction: ChatInputCommandInteraction): Promise<void> {
        const displayName = interaction.options.getString('name', true);
        const discord     = interaction.options.getString('discord') ?? undefined;
        const email       = interaction.options.getString('email') ?? undefined;
        const bsky        = interaction.options.getString('bsky') ?? undefined;
        const nickname    = interaction.options.getString('nickname') ?? undefined;
        const notes       = interaction.options.getString('notes') ?? undefined;

        const identifiers: ContactIdentifier[] = [
            { platform: 'name', value: displayName },
        ];
        if(discord) {
            identifiers.push({ platform: 'discord', value: discord });
        }
        if(email) {
            identifiers.push({ platform: 'email', value: email });
        }
        if(bsky) {
            identifiers.push({ platform: 'bsky', value: bsky });
        }
        if(nickname) {
            identifiers.push({ platform: 'nickname', value: nickname });
        }

        try {
            // Stryker disable next-line llm: required getString('name', true) returns a string, so an empty-string fallback cannot change this argument.
            const baseId = generatePersonId(displayName);
            if(!baseId) {
                await interaction.editReply({ content: `Cannot generate a valid ID from display name: ${displayName}` });
                return;
            }
            const now      = new Date().toISOString();
            // Picks the first free id (baseId, baseId-2, ...) and stores the contact in one transaction.
            const personId = this.backend.createWithFreeId(baseId, {
                displayName,
                identifiers,
                notes,
                createdAt: now,
                updatedAt: now,
            });
            await interaction.editReply({ content: `Contact **${displayName}** created with ID \`${personId}\`.` });
        } catch (err: unknown) {
            logger.error({ err, displayName, msg: 'Failed to create contact' });
            await interaction.editReply({ content: `Failed to create contact: ${err instanceof Error ? err.message : String(err)}` });
        }
    }

    /** Add (`link`) or remove (`unlink`) one identifier. The reply is sent once the change has worked or failed, so a lost reply never reads as a failed change. */
    private async handleIdentifier(interaction: ChatInputCommandInteraction, change: 'link' | 'unlink'): Promise<void> {
        const personRaw   = interaction.options.getString('person', true);
        const platformRaw = interaction.options.getString('platform', true);
        const idValue     = interaction.options.getString('id', true);

        let content: string;
        try {
            const personId = createPersonId(personRaw);
            const { platform, value } = contactIdentifierSchema.parse({ platform: platformRaw, value: idValue });
            if(change === 'link') {
                await this.backend.addIdentifier(personId, { platform, value });
                content = `Added ${platform}: ${value} to contact \`${personRaw}\`.`;
            } else {
                await this.backend.removeIdentifier(personId, platform, value);
                content = `Removed ${platform}: ${value} from contact \`${personRaw}\`.`;
            }
        } catch (err: unknown) {
            logger.error({ err, personRaw, msg: `Failed to ${change} identifier` });
            const errMsg = err instanceof Error ? err.message : String(err);
            // Stryker disable next-line llm: ContactNotFoundError is already in the Isambard error hierarchy, so a preceding `instanceof Error` conjunct is redundant.
            content = err instanceof ContactNotFoundError ? `Contact \`${personRaw}\` not found.` : `Failed to ${change} identifier: ${errMsg}`;
        }
        await interaction.editReply({ content });
    }

    private async handleList(interaction: ChatInputCommandInteraction): Promise<void> {
        let contacts: Contact[];
        try {
            contacts = await this.backend.listContacts();
        } catch (err: unknown) {
            logger.error({ err, msg: 'Failed to list contacts' });
            await interaction.editReply({ content: 'Failed to list contacts.' });
            return;
        }

        const lines = contacts.map((c) => {
            const platforms = c.identifiers.map(id => id.platform).join(', ');
            return `**${c.displayName}** (\`${c.personId}\`) — ${platforms}`;
        });
        const [first, ...rest] = splitMessageLines(lines);
        await interaction.editReply({ content: first ?? 'No contacts in the address book.' });
        for(const content of rest) {
            // eslint-disable-next-line no-await-in-loop -- messages must appear in contact order
            await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
        }
    }

    private async resolveContact(interaction: ChatInputCommandInteraction, personRaw: string): Promise<Contact | undefined> {
        // Parse with the canonical ID validator before attempting an exact lookup.
        // Invalid IDs are names or fuzzy queries, so they fall through below.
        let contact: Contact | undefined;
        try {
            const parsedId = createPersonId(personRaw);
            contact = await this.backend.getContact(parsedId);
        } catch (error: unknown) {
            // If it was a real backend error (not just invalid format), re-throw
            if(!(error instanceof z.ZodError)) {
                throw error;
            }
            // Not a valid PersonId format — fall through to fuzzy lookup
        }

        if(!contact) {
            const results = await this.backend.fuzzyLookup(personRaw);
            // Stryker disable next-line llm: Contact objects are truthy and at(0) equals index zero, so both rewrites yield the same first result
            contact = results[0];
        }

        if(!contact) {
            await interaction.editReply({ content: `No contact found matching \`${personRaw}\`.` });
            return undefined;
        }

        return contact;
    }

    private async handleShow(interaction: ChatInputCommandInteraction): Promise<void> {
        const personRaw = interaction.options.getString('person', true);

        try {
            const contact = await this.resolveContact(interaction, personRaw);
            if(!contact) {
                return;
            }

            // Stryker disable next-line llm: `contact` is already narrowed non-null by the guard above, so a `|| {}` fallback is unreachable
            const embed = buildContactEmbed(contact);
            await interaction.editReply({ embeds: [embed] });
        } catch (err: unknown) {
            logger.error({ err, personRaw, msg: 'Failed to show contact' });
            await interaction.editReply({ content: `Failed to show contact: ${err instanceof Error ? err.message : String(err)}` });
        }
    }

    private async handleEdit(interaction: ChatInputCommandInteraction): Promise<void> {
        const personRaw = interaction.options.getString('person', true);
        const name      = interaction.options.getString('name');
        const notes     = interaction.options.getString('notes');

        if(name === null && notes === null) {
            await interaction.editReply({ content: 'No changes specified.' });
            return;
        }

        try {
            const contact = await this.resolveContact(interaction, personRaw);
            if(!contact) {
                return;
            }

            // Stryker disable next-line llm: mapping through a null name only recreates equal identifier objects; identity is not observable
            const updatedIdentifiers = name === null
                ? contact.identifiers
                : contact.identifiers.map(id => (id.platform === 'name' ? { platform: 'name' as const, value: name } : id));

            const updatedNotes = notes === null
                ? contact.notes
                : (notes || undefined);

            const updated = {
                ...contact,
                displayName: name ?? contact.displayName,
                identifiers: updatedIdentifiers,
                notes:       updatedNotes,
                updatedAt:   new Date().toISOString(),
            };
            await this.backend.putContact(updated);
            const displayName = updated.displayName;
            await interaction.editReply({ content: `Contact **${displayName}** updated.` });
        } catch (err: unknown) {
            logger.error({ err, personRaw, msg: 'Failed to edit contact' });
            await interaction.editReply({ content: `Failed to edit contact: ${err instanceof Error ? err.message : String(err)}` });
        }
    }

    private async handleDelete(interaction: ChatInputCommandInteraction): Promise<void> {
        const personRaw = interaction.options.getString('person', true);

        try {
            const contact = await this.resolveContact(interaction, personRaw);
            if(!contact) {
                return;
            }

            if(!this.approvalHandler) {
                await interaction.editReply({ content: 'Contact deletion is not available.' });
                return;
            }

            const uuid                = crypto.randomUUID();
            const { embed, actionRow } = buildDeleteConfirmationEmbed(contact, uuid);
            this.approvalHandler.storePendingDeletion(uuid, contact);
            await interaction.editReply({ embeds: [embed], components: [actionRow] });
        } catch (err: unknown) {
            logger.error({ err, personRaw, msg: 'Failed to delete contact' });
            await interaction.editReply({ content: `Failed to delete contact: ${err instanceof Error ? err.message : String(err)}` });
        }
    }
}

/**
 * Handles Discord button interactions for contact approval workflows.
 *
 * Supports button customIds:
 * - contact-approve:{uuid}
 * - contact-reject:{uuid}
 * - contact-delete-confirm:{uuid}
 * - contact-delete-cancel:{uuid}
 *
 * Pending requests are stored in-memory keyed by UUID.
 * Call `storePendingRequest()` before sending the approval embed to admin.
 */
export class ContactApprovalHandler {
    private readonly backend:          ContactBackend;
    private readonly pendingRequests:  Map<string, ContactCreateRequest | PendingUpdate>;
    /** The person to delete, and the {@link contactFingerprint} of the contact that the card shows. */
    private readonly pendingDeletions: Map<string, { personId: PersonId, shown: string }>;

    constructor(backend: ContactBackend) {
        this.backend          = backend;
        this.pendingRequests  = new Map();
        this.pendingDeletions = new Map();
    }

    /**
     * Store a pending request before sending the approval embed.
     *
     * @throws {ContactNotFoundError} if the contact to change does not exist
     */
    storePendingRequest(uuid: string, request: ContactChangeRequest): void {
        if(request.action === 'create') {
            this.pendingRequests.set(uuid, request);
            return;
        }
        const contact = this.backend.readContact(request.personId);
        if(!contact) {
            throw new ContactNotFoundError(request.personId);
        }
        this.pendingRequests.set(uuid, { ...request, createdAt: contact.createdAt });
    }

    /** Forget a pending request whose approval embed could not be sent. */
    discardPendingRequest(uuid: string): void {
        this.pendingRequests.delete(uuid);
    }

    /**
     * Store a pending deletion before sending the confirmation embed, which shows all of `contact`:
     * it is deleted only as long as it stays exactly that.
     */
    storePendingDeletion(uuid: string, contact: Contact): void {
        this.pendingDeletions.set(uuid, { personId: contact.personId, shown: contactFingerprint(contact.personId, contact) });
    }

    /**
     * Handle a contact-approve, contact-reject, contact-delete-confirm, or contact-delete-cancel
     * button interaction: make the decision, then draw its result on the card. A decision that
     * failed leaves the card and its buttons alone, for another try. One that cannot be made any
     * more is answered privately; its card keeps what it says and loses only its buttons.
     */
    async handleButton(interaction: ButtonInteraction): Promise<void> {
        const parsed = parseCustomId(interaction.customId);
        if(!parsed) {
            return;
        }
        const { prefix, id: uuid } = parsed;

        if(!(CONTACT_PREFIXES as readonly string[]).includes(prefix)) {
            return;
        }

        await interaction.deferUpdate();

        let card: EmbedBuilder | undefined;
        let notice: string | undefined;
        try {
            card = await this.decide(prefix, uuid);
            notice = card ? undefined : REQUEST_NOT_FOUND;
        } catch (err) {
            if(!(err instanceof ContactNotFoundError)) {
                logger.error({ err, uuid, prefix, msg: 'Contact approval button handler failed' });
                await replyPrivately(interaction, CLICK_FAILED);
                return;
            }
            logger.warn({ err, uuid, prefix, msg: 'Contact approval refused: the contact of the card is gone or has changed' });
            notice = CONTACT_MOVED_ON;
        }
        try {
            await interaction.editReply(card ? { embeds: [card], components: [] } : { components: [] });
        } catch (err) {
            logger.warn({ err, uuid, prefix, msg: 'Failed to show a contact decision on its card' });
            notice ??= CARD_NOT_UPDATED;
        }
        if(notice !== undefined) {
            await replyPrivately(interaction, notice);
        }
    }

    /** Make the decision of the clicked button; resolves to the card that shows its result, or to nothing without a pending request. */
    private async decide(prefix: string, uuid: string): Promise<EmbedBuilder | undefined> {
        switch(prefix) {
            case 'contact-approve': {
                return this.approve(uuid);
            }
            case 'contact-reject': {
                return this.reject(uuid);
            }
            case 'contact-delete-confirm': {
                return this.confirmDeletion(uuid);
            }
            default: {
                return this.cancelDeletion(uuid);
            }
        }
    }

    private async approve(uuid: string): Promise<EmbedBuilder | undefined> {
        const request = this.pendingRequests.get(uuid);
        if(!request) {
            logger.warn({ uuid, msg: 'Contact approval: no pending request found for uuid' });
            return undefined;
        }

        if(request.action === 'create') {
            this.applyContactCreate(request);
        } else {
            await this.backend.updateContact(request.personId, request, request.createdAt);
            logger.info({ personId: request.personId, msg: 'Contact updated via admin approval' });
        }

        this.pendingRequests.delete(uuid);

        return new EmbedBuilder()
            .setTitle('Approved \u2713')
            .setColor(GREEN);
    }

    private applyContactCreate(request: ContactCreateRequest): void {
        const now = new Date().toISOString();
        // Deduplicate personId: if the base ID is already taken, append -2, -3, etc. The id is
        // picked and the contact stored in one transaction.
        const baseId   = request.personId ?? generatePersonId(request.displayName);
        const personId = this.backend.createWithFreeId(baseId, {
            displayName: request.displayName,
            identifiers: request.addIdentifiers,
            notes:       request.notes,
            createdAt:   now,
            updatedAt:   now,
        });
        logger.info({ personId, displayName: request.displayName, msg: 'Contact created via admin approval' });
    }

    private reject(uuid: string): EmbedBuilder | undefined {
        const request = this.pendingRequests.get(uuid);
        if(!request) {
            logger.warn({ uuid, msg: 'Contact rejection: no pending request found for uuid' });
            return undefined;
        }

        this.pendingRequests.delete(uuid);

        logger.info({
            action:   request.action,
            personId: request.personId,
            msg:      'Contact change request rejected by admin',
        });

        return new EmbedBuilder()
            .setTitle('Rejected')
            .setColor(RED);
    }

    private async confirmDeletion(uuid: string): Promise<EmbedBuilder | undefined> {
        const deletion = this.pendingDeletions.get(uuid);
        if(!deletion) {
            logger.warn({ uuid, msg: 'Contact delete confirm: no pending deletion found for uuid' });
            return undefined;
        }

        // The allowlist membership goes with the contact.
        await this.backend.deleteContact(deletion.personId, deletion.shown);
        this.pendingDeletions.delete(uuid);

        return new EmbedBuilder()
            .setTitle('Deleted \u2713')
            .setColor(GREEN);
    }

    private cancelDeletion(uuid: string): EmbedBuilder | undefined {
        if(!this.pendingDeletions.delete(uuid)) {
            logger.warn({ uuid, msg: 'Contact delete cancel: no pending deletion found for uuid' });
            return undefined;
        }

        return new EmbedBuilder()
            .setTitle('Cancelled')
            .setColor(AMBER);
    }
}

import { randomUUID } from 'node:crypto';
import { logger } from '@hughescr/logger';
import {
    ActionRowBuilder,
    ApplicationIntegrationType,
    ComponentType,
    InteractionContextType,
    MessageFlags,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    type ChatInputCommandInteraction
} from 'discord.js';
import { AmbiguousCalendarMatchError, InvariantViolationError } from '@/errors';
import {
    createCalendarServerId,
    isAcceptableServerUrl,
    resolveCalendar,
    resolveServer,
    type CalDAVClient,
    type CalendarInfo,
    type CalendarRegistryBackend,
    type CalendarRegistryRecord,
    type CalendarServerEntry
} from '@/integrations/caldav';

/**
 * Build the /calendar slash command with subcommands and the 'shared' subcommand group.
 */
export function buildCalendarCommand(): SlashCommandBuilder {
    return new SlashCommandBuilder()
        .setName('calendar')
        .setDescription('Manage CalDAV calendar associations')
        .setContexts([
            InteractionContextType.Guild,
            InteractionContextType.BotDM,
            InteractionContextType.PrivateChannel,
        ])
        .setIntegrationTypes([ApplicationIntegrationType.GuildInstall])
        .addSubcommand(sub => sub
            .setName('add-server')
            .setDescription('Add a CalDAV server and select calendars')
            .addStringOption(opt => opt.setName('server_url').setDescription('CalDAV server URL').setRequired(true))
            .addStringOption(opt => opt.setName('username').setDescription('CalDAV username').setRequired(true))
            .addStringOption(opt => opt.setName('password').setDescription('CalDAV password').setRequired(true))
            .addStringOption(opt => opt.setName('description').setDescription('Label for this server (e.g., "Apple iCloud")').setRequired(true))
            .addUserOption(opt => opt.setName('user').setDescription('User to add calendars for (admin only)').setRequired(false))
        )
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('List configured calendars')
            .addUserOption(opt => opt.setName('user').setDescription('User to list calendars for').setRequired(false))
        )
        .addSubcommand(sub => sub
            .setName('remove-server')
            .setDescription('Remove a CalDAV server and all its calendars')
            .addStringOption(opt => opt.setName('server_id').setDescription('Server name or ID').setRequired(true))
            .addUserOption(opt => opt.setName('user').setDescription('User to remove from (admin only)').setRequired(false))
        )
        .addSubcommand(sub => sub
            .setName('remove-calendar')
            .setDescription('Remove a single calendar from a server')
            .addStringOption(opt => opt.setName('server_id').setDescription('Server name or ID').setRequired(true))
            .addStringOption(opt => opt.setName('calendar_path').setDescription('Calendar name or path').setRequired(true))
            .addUserOption(opt => opt.setName('user').setDescription('User to remove from (admin only)').setRequired(false))
        )
        .addSubcommandGroup(group => group
            .setName('shared')
            .setDescription('Manage shared/public calendars (admin only for add/remove)')
            .addSubcommand(sub => sub
                .setName('add-server')
                .setDescription('Add a shared CalDAV server (admin only)')
                .addStringOption(opt => opt.setName('server_url').setDescription('CalDAV server URL').setRequired(true))
                .addStringOption(opt => opt.setName('username').setDescription('CalDAV username').setRequired(true))
                .addStringOption(opt => opt.setName('password').setDescription('CalDAV password').setRequired(true))
                .addStringOption(opt => opt.setName('description').setDescription('Label for this server').setRequired(true))
            )
            .addSubcommand(sub => sub
                .setName('list')
                .setDescription('List shared calendars')
            )
            .addSubcommand(sub => sub
                .setName('remove-server')
                .setDescription('Remove a shared server (admin only)')
                .addStringOption(opt => opt.setName('server_id').setDescription('Server name or ID').setRequired(true))
            )
            .addSubcommand(sub => sub
                .setName('remove-calendar')
                .setDescription('Remove a shared calendar (admin only)')
                .addStringOption(opt => opt.setName('server_id').setDescription('Server name or ID').setRequired(true))
                .addStringOption(opt => opt.setName('calendar_path').setDescription('Calendar name or path').setRequired(true))
            )
        ) as SlashCommandBuilder;
}

/** Answers every /calendar command with the reason why calendars are off. */
export class UnavailableCalendarCommandHandler {
    constructor(private readonly reason: string) {}

    async handle(interaction: ChatInputCommandInteraction): Promise<void> {
        await interaction.reply({ content: `Calendars are off: ${this.reason}.`, flags: MessageFlags.Ephemeral });
    }
}

/** Whose calendars a command works on: one user's, or the shared ones. */
interface CalendarScope {
    /** Goes before "server" and "calendar" in every message, and before the subcommand's name. */
    readonly label:     '' | 'shared '
    /** Names the user in the log line of a failed list. */
    readonly logFields: { userId?: string }
    getRecord:          () => Promise<CalendarRegistryRecord | null>
    addServer:          (server: CalendarServerEntry) => Promise<void>
    removeServer:       (serverId: string) => Promise<boolean>
    removeCalendar:     (serverId: string, calendarPath: string) => Promise<boolean>
}

/** `text` with a capital first letter. */
function startSentence(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Handles /calendar slash command interactions.
 * Any user may manage their own calendars.
 * Only the admin may manage other users' calendars or write to shared calendars.
 */
export class CalendarCommandHandler {
    constructor(
        private readonly caldavClient:       CalDAVClient,
        private readonly registry:           CalendarRegistryBackend,
        private readonly adminDiscordUserId: string
    ) {}

    async handle(interaction: ChatInputCommandInteraction): Promise<void> {
        const shared     = interaction.options.getSubcommandGroup() === 'shared';
        const subcommand = interaction.options.getSubcommand();
        const isAdmin    = interaction.user.id === this.adminDiscordUserId;

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if(shared) {
            // Everyone may see the shared calendars; only the admin may change them.
            if(subcommand !== 'list' && !isAdmin) {
                await interaction.editReply({ content: 'Only the admin can manage shared calendars.' });
                return;
            }
            await this.handleSubcommand(interaction, subcommand, this.sharedScope());
            return;
        }

        const userId = interaction.options.getUser('user')?.id ?? interaction.user.id;
        if(userId !== interaction.user.id && !isAdmin) {
            await interaction.editReply({ content: 'Only the admin can manage other users\' calendars.' });
            return;
        }
        await this.handleSubcommand(interaction, subcommand, this.personalScope(userId));
    }

    private personalScope(userId: string): CalendarScope {
        return {
            label:          '',
            logFields:      { userId },
            getRecord:      () => this.registry.getUserRecord(userId),
            addServer:      server => this.registry.addServer(userId, server),
            removeServer:   serverId => this.registry.removeServer(userId, serverId),
            removeCalendar: (serverId, calendarPath) => this.registry.removeCalendar(userId, serverId, calendarPath),
        };
    }

    private sharedScope(): CalendarScope {
        return {
            label:          'shared ',
            logFields:      {},
            getRecord:      () => this.registry.getSharedRecord(),
            addServer:      server => this.registry.addSharedServer(server),
            removeServer:   serverId => this.registry.removeSharedServer(serverId),
            removeCalendar: (serverId, calendarPath) => this.registry.removeSharedCalendar(serverId, calendarPath),
        };
    }

    private async handleSubcommand(interaction: ChatInputCommandInteraction, subcommand: string, scope: CalendarScope): Promise<void> {
        switch(subcommand) {
            case 'add-server': {
                await this.handleAddServer(interaction, scope);
                break;
            }
            case 'list': {
                await this.handleList(interaction, scope);
                break;
            }
            case 'remove-server': {
                await this.handleRemoveServer(interaction, scope);
                break;
            }
            case 'remove-calendar': {
                await this.handleRemoveCalendar(interaction, scope);
                break;
            }
            default: {
                await interaction.editReply({ content: `Unknown ${scope.label}subcommand: ${subcommand}` });
            }
        }
    }

    private requiredString(interaction: ChatInputCommandInteraction, option: string): string | null {
        return interaction.options.getString(option);
    }

    private requiredNonEmptyString(interaction: ChatInputCommandInteraction, option: string): string | null {
        const value = this.requiredString(interaction, option);
        // Stryker disable next-line llm: !value is identical here because the length check already covers the only other falsy string, the empty string
        return value === null || value.length === 0 ? null : value;
    }

    private async selectCalendars(
        interaction: ChatInputCommandInteraction,
        calendars:   CalendarInfo[],
        retryCommand: string
    ): Promise<CalendarInfo[] | null> {
        // Stryker disable next-line llm: length 0 is unreachable here because both callers return early on an empty calendar list
        if(calendars.length === 1) {
            return calendars;
        }

        const capped   = calendars.slice(0, 25);
        const customId = `calendar-select-${interaction.id}`;
        const select   = new StringSelectMenuBuilder()
            .setCustomId(customId)
            .setMinValues(1)
            .setMaxValues(capped.length)
            .addOptions(capped.map((c, i) => ({
                // Stryker disable next-line llm: for string x, x || "" is x; slice and substring coincide for fixed non-negative bounds 0 and 100
                label: c.displayName.slice(0, 100),
                // Stryker disable next-line llm: i is an array index and therefore a number; String(i) and i.toString() are identical
                value: String(i),
            })));
        select.setPlaceholder('Select calendars to add');

        const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
        let prompt = `Found ${calendars.length} calendar(s). Select which to add:`;
        if(calendars.length > 25) {
            prompt += `\n⚠️ Only showing the first 25 of ${calendars.length} calendars (Discord limit).`;
        }

        const message = await interaction.editReply({
            content:    prompt,
            components: [row],
        });

        try {
            // No user filter needed — the reply is ephemeral (only the invoker can see/click it)
            const response = await message.awaitMessageComponent({
                componentType: ComponentType.StringSelect,
                time:          300_000,
            });

            // Stryker disable next-line llm: deferUpdate() resolves to void and the value is discarded; .then(() => null) preserves fulfilment and rejection
            await response.deferUpdate();
            const selectedIndices = response.values;
            // Safe: Discord only returns values we provided (String(0)..String(capped.length-1))
            return selectedIndices.map((idx) => {
                const cal = capped[Number(idx)];
                // Stryker disable next-line llm: capped is CalendarInfo[], so an indexed element is undefined or a truthy object, never null or falsy
                if(cal === undefined) {
                    throw new InvariantViolationError('selectCalendars', `Discord returned calendar index ${idx} outside provided range [0..${String(capped.length - 1)}]`);
                }
                return cal;
            });
        } catch (error: unknown) {
            const isTimeout = error instanceof Error && error.message.includes('reason: time');
            if(isTimeout) {
                await interaction.editReply({
                    content:    `Calendar selection timed out. Run \`${retryCommand}\` again to retry.`,
                    components: [],
                });
            } else {
                logger.error({ error }, 'Calendar selection failed unexpectedly');
                await interaction.editReply({
                    content:    `Calendar selection failed. Run \`${retryCommand}\` again to retry.`,
                    components: [],
                });
            }
            return null;
        }
    }

    private async handleAddServer(interaction: ChatInputCommandInteraction, scope: CalendarScope): Promise<void> {
        const serverUrl   = this.requiredNonEmptyString(interaction, 'server_url');
        const username    = this.requiredString(interaction, 'username');
        const password    = this.requiredString(interaction, 'password');
        const description = this.requiredNonEmptyString(interaction, 'description');

        if(serverUrl === null || username === null || password === null || description === null) {
            await interaction.editReply({ content: `Missing required ${scope.label}calendar server details.` });
            return;
        }
        // Checked before anything can store, log or show the URL. The reply must not repeat it.
        if(!isAcceptableServerUrl(serverUrl)) {
            await interaction.editReply({ content: 'The server URL must be an http or https address without a user name or password in it. Use the username and password options for those.' });
            return;
        }

        try {
            const calendars = await this.caldavClient.discoverCalendars(serverUrl, username, password);

            // Stryker disable next-line llm: array length is a non-negative integer, so === 0, < 1, and a falsiness check coincide
            if(calendars.length === 0) {
                await interaction.editReply({ content: 'No calendars found on this server.' });
                return;
            }

            const selected = await this.selectCalendars(interaction, calendars, `/calendar ${scope.label}add-server`);
            // Stryker disable next-line llm: [] is truthy, so !selected is exactly selected === null for CalendarInfo[] | null
            if(!selected) {
                return;
            }

            await scope.addServer({
                serverId:  createCalendarServerId(randomUUID()),
                description,
                serverUrl,
                username,
                password,
                calendars: selected.map(c => ({
                    calendarPath: c.path,
                    label:        c.displayName,
                })),
            });

            const calList = selected.map(c => `  - ${c.displayName}`).join('\n');
            await interaction.editReply({
                content:    `Added ${scope.label}server "${description}" with ${selected.length} calendar(s):\n${calList}`,
                components: [],
            });
        } catch (error: unknown) {
            logger.error({ error, serverUrl }, `Failed to add ${scope.label}calendar server`);
            const message = error instanceof Error ? error.message : String(error);
            await interaction.editReply({ content: `Failed to add ${scope.label}server: ${message}`, components: [] });
        }
    }

    private async handleList(interaction: ChatInputCommandInteraction, scope: CalendarScope): Promise<void> {
        try {
            const servers = await this.configuredServers(interaction, scope);
            if(servers === null) {
                return;
            }

            const lines = servers.map((s) => {
                const calLines = s.calendars.map(c => `  - ${c.label} (${c.calendarPath})`).join('\n');
                // Stryker disable next-line llm: an escaped and a literal newline inside a template literal produce the same string.
                return `**${s.description}** (${s.serverId}):\n${calLines}`;
            });

            await interaction.editReply({ content: lines.join('\n\n') });
        } catch (error: unknown) {
            logger.error({ error, ...scope.logFields }, `Failed to list ${scope.label}calendars`);
            await interaction.editReply({ content: `Failed to list ${scope.label}calendars.` });
        }
    }

    private async handleRemoveServer(interaction: ChatInputCommandInteraction, scope: CalendarScope): Promise<void> {
        const serverInput = this.requiredNonEmptyString(interaction, 'server_id');
        // Stryker disable next-line llm: requiredNonEmptyString maps '' to null, so the extra === '' clause can never fire
        if(serverInput === null) {
            await interaction.editReply({ content: `Missing required ${scope.label}server ID.` });
            return;
        }

        try {
            const server = await this.findServer(interaction, scope, serverInput);
            if(server === null) {
                return;
            }
            const removed = await scope.removeServer(server.serverId);
            // Stryker disable next-line llm: removeServer returns boolean, so !removed and removed === false coincide
            if(!removed) {
                await interaction.editReply({ content: startSentence(`${scope.label}server was already removed.`) });
                return;
            }
            await interaction.editReply({
                content: `Removed ${scope.label}server "${server.description}" (${server.serverId}).`,
            });
        } catch (error: unknown) {
            await this.replyRemovalFailed(interaction, error, { serverInput }, `Failed to remove ${scope.label}server`);
        }
    }

    private async handleRemoveCalendar(interaction: ChatInputCommandInteraction, scope: CalendarScope): Promise<void> {
        const serverInput   = this.requiredNonEmptyString(interaction, 'server_id');
        const calendarInput = this.requiredNonEmptyString(interaction, 'calendar_path');
        // Stryker disable next-line llm: both operands are null or a non-empty string (requiredNonEmptyString maps '' to null), so !x is exactly x === null
        if(serverInput === null || calendarInput === null) {
            await interaction.editReply({ content: `Missing required ${scope.label}calendar details.` });
            return;
        }

        try {
            const server = await this.findServer(interaction, scope, serverInput);
            if(server === null) {
                return;
            }
            const calendar = resolveCalendar(server, calendarInput);
            if(!calendar) {
                await interaction.editReply({ content: startSentence(`${scope.label}calendar not found.`) });
                return;
            }
            const removed = await scope.removeCalendar(server.serverId, calendar.calendarPath);
            if(!removed) {
                await interaction.editReply({ content: startSentence(`${scope.label}calendar was already removed.`) });
                return;
            }
            await interaction.editReply({
                content: `Removed ${scope.label}calendar "${calendar.label}" (${calendar.calendarPath}) from server "${server.description}".`,
            });
        } catch (error: unknown) {
            await this.replyRemovalFailed(interaction, error, { serverInput, calendarInput }, `Failed to remove ${scope.label}calendar`);
        }
    }

    /** The servers of `scope`, or `null` after it told the user that there are none. */
    private async configuredServers(interaction: ChatInputCommandInteraction, scope: CalendarScope): Promise<CalendarServerEntry[] | null> {
        const record = await scope.getRecord();
        // Stryker disable next-line llm: an array length is a non-negative integer, so <= 0, === -0 and !length are identical to === 0, and getRecord returns an object or null
        if(!record || record.servers.length === 0) {
            await interaction.editReply({ content: `No ${scope.label}calendars configured.` });
            return null;
        }
        return record.servers;
    }

    /** The server that the user named by id or description, or `null` after it told the user that there is none. */
    private async findServer(interaction: ChatInputCommandInteraction, scope: CalendarScope, serverInput: string): Promise<CalendarServerEntry | null> {
        const servers = await this.configuredServers(interaction, scope);
        if(servers === null) {
            return null;
        }
        const server = resolveServer(servers, serverInput);
        if(server === null) {
            await interaction.editReply({ content: startSentence(`${scope.label}server "${serverInput}" not found.`) });
        }
        return server;
    }

    private async replyRemovalFailed(interaction: ChatInputCommandInteraction, error: unknown, input: Record<string, string>, failure: string): Promise<void> {
        if(error instanceof AmbiguousCalendarMatchError) {
            await interaction.editReply({ content: error.message });
            return;
        }
        logger.error({ error, ...input }, failure);
        await interaction.editReply({ content: `${failure}.` });
    }
}

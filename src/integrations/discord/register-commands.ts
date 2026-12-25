import { logger } from '@hughescr/logger';
import { type Client, type SlashCommandBuilder } from 'discord.js';

/**
 * Registers the slash commands with Discord. This replaces ALL global commands: one that is not in
 * `builders` is removed. It also fills `client.application.commands.cache`, from which command
 * mentions (`</contact show:ID>`) take their IDs. A failure is logged and never thrown.
 *
 * @param client - Must be ready: before that, `application` is null
 */
export async function registerAllCommands(
    client:   Client,
    builders: (() => SlashCommandBuilder)[]
): Promise<void> {
    if(builders.length === 0) {
        logger.warn('No slash command builders provided — skipping registration');
        return;
    }

    try {
        logger.info('Registering slash commands...');
        // Stryker disable next-line llm: every type-valid element is a truthy builder function, so filtering cannot change this production command list.
        const commands = builders.map(build => build().toJSON());
        await client.application!.commands.set(commands);
        logger.info({ count: commands.length, msg: 'Slash commands registered' });
    } catch (err) {
        logger.error({
            error: err,
            msg:   'Failed to register slash commands — bot continues without updated commands',
        });
        // Continue — command registration failure is non-fatal
    }
}

import { Client, GatewayIntentBits, Partials } from 'discord.js';
import type { DiscordConfig } from '@/config';

/**
 * Creates the Discord client. It is NOT logged in; the caller does that.
 *
 * `MessageContent` and `GuildPresences` are privileged intents, which must also be switched on for
 * the bot in Discord's developer portal. Without the `Channel` partial, `discord.js` drops the events
 * of direct messages, because it does not cache those channels by itself.
 */
export function createDiscordClient(_config: DiscordConfig): Client {
    return new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
            GatewayIntentBits.DirectMessages,
            GatewayIntentBits.GuildMessageReactions,
            GatewayIntentBits.DirectMessageReactions,
            GatewayIntentBits.GuildPresences,
        ],
        partials: [Partials.Channel],
    });
}

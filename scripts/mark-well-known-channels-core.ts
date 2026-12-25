/**
 * The testable core of scripts/mark-well-known-channels.ts: argument parsing, the database
 * round trip and the exit code, with every machine binding injected. The entry file only wires
 * the real ones.
 *
 * The script runs while Izzy runs, as a second connection to the same database file, so it holds
 * its write transaction (one statement pair in one `BEGIN IMMEDIATE`) for as short a time as
 * possible, and never creates a database: a missing file is a refusal, not an empty store.
 *
 * @module scripts/mark-well-known-channels-core
 */
import type { Database } from 'bun:sqlite';
import { ChannelRegistryBackend } from '../src/integrations/discord/channel-registry/backend';
import { type WellKnownChannel, WELL_KNOWN_CHANNELS } from '../src/integrations/discord/channel-registry/types';
import { channelIdSchema, guildIdSchema, type ChannelId, type GuildId } from '../src/integrations/discord/types';
import { DatabaseOpenRefusedError, readerString, readerText } from '@/errors';

/** The machine bindings the script needs. */
export interface MarkWellKnownDeps {
    readonly loadStorageDbPath:    () => string
    /** Chooses the SQLite library; must run before the first database is opened. */
    readonly selectSqliteLibrary:  () => void
    /** Opens the existing database read-write; throws {@link DatabaseOpenRefusedError} for a missing or unsound file. */
    readonly openExistingDatabase: (file: string) => Database
    readonly log:                  (line: string) => void
}

const USAGE = `Usage: bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>\n\nTypes: ${WELL_KNOWN_CHANNELS.join(', ')}`;

const EXIT_MARKED = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

interface MarkRequest {
    readonly channelId: ChannelId
    readonly guildId:   GuildId
    readonly type:      WellKnownChannel
}

function isWellKnownType(value: string): value is WellKnownChannel {
    return (WELL_KNOWN_CHANNELS as readonly string[]).includes(value);
}

/** A Discord channel or guild id as Discord issues them: a snowflake of 17 to 20 decimal digits. */
const DISCORD_ID_PATTERN = /^\d{17,20}$/u;

/** The parsed request, or the message that tells the operator what is wrong with the arguments. */
function parseRequest(argv: readonly string[]): MarkRequest | string {
    if(argv.length < 3) {
        return USAGE;
    }
    const [channel, guild, type, ...extra] = argv as readonly [string, string, string, ...string[]];
    if(extra.length > 0) {
        return `Unexpected extra arguments: ${extra.map(argument => JSON.stringify(argument)).join(' ')}\n${USAGE}`;
    }
    if(!isWellKnownType(type)) {
        return `Invalid type: ${type}. Must be one of: ${WELL_KNOWN_CHANNELS.join(', ')}`;
    }
    const invalid = ([['channel', channel], ['guild', guild]] as const)
        .filter(([, id]) => !DISCORD_ID_PATTERN.test(id))
        .map(([which, id]) => `${which} ID ${JSON.stringify(id)} must be 17 to 20 decimal digits`);
    if(invalid.length > 0) {
        return `Invalid channel or guild ID: ${invalid.join('; ')}`;
    }
    return { channelId: channelIdSchema.parse(channel), guildId: guildIdSchema.parse(guild), type };
}

/**
 * Marks a channel as the holder of a well-known role in the existing database. Exit 0 once the
 * role is stored; 2 for bad arguments; 1 when the database cannot be opened (the refusal message
 * is printed) or the write fails. The database is closed on every path that opened it.
 */
export async function run(argv: readonly string[], deps: MarkWellKnownDeps): Promise<number> {
    const request = parseRequest(argv);
    if(typeof request === 'string') {
        deps.log(request);
        return EXIT_USAGE;
    }

    let db: Database | undefined;
    try {
        const dbPath = deps.loadStorageDbPath();
        deps.log(`Opening the SQLite database ${dbPath}`);
        // The library must be chosen before the first Database is constructed.
        deps.selectSqliteLibrary();
        db = deps.openExistingDatabase(dbPath);
        await new ChannelRegistryBackend(db).assignWellKnownChannel(request.channelId, request.guildId, request.type);
    } catch (error) {
        deps.log(error instanceof DatabaseOpenRefusedError ? readerText(error) : `Unexpected error: ${readerString(error)}`);
        return EXIT_FAILED;
    } finally {
        db?.close();
    }
    deps.log(`Marked channel ${request.channelId} (guild ${request.guildId}) as the ${request.type} channel`);
    return EXIT_MARKED;
}

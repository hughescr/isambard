import { DiscordSnowflake } from '@sapphire/snowflake';
import { discordSnowflakeSchema } from '@/config';
import { InvalidSnowflakeError, InvariantViolationError } from '@/errors';

/**
 * Discord epoch: January 1, 2015 00:00:00 UTC in milliseconds.
 * This is the base timestamp used for Discord snowflake ID generation.
 */
export const DISCORD_EPOCH = DiscordSnowflake.epoch;

/**
 * The creation time that a Discord snowflake ID holds, to the millisecond.
 *
 * @throws {InvalidSnowflakeError} If the snowflake is not a valid non-negative integer string
 */
export function snowflakeToTimestamp(snowflake: string): Date {
    const validation = discordSnowflakeSchema.safeParse(snowflake);
    if(!validation.success) {
        throw new InvalidSnowflakeError(snowflake);
    }

    // DiscordSnowflake.timestampFrom returns Unix timestamp in milliseconds as a number
    const unixTimestamp = DiscordSnowflake.timestampFrom(snowflake);

    return new Date(unixTimestamp);
}

/**
 * The LOWEST Discord snowflake ID of a millisecond. So every message of that millisecond has an ID
 * that is equal or higher, and a search with this ID as its end leaves them out.
 *
 * @throws {InvariantViolationError} If the date is before the Discord epoch (January 1, 2015)
 */
export function timestampToSnowflake(date: Date): string {
    const unixTimestamp = BigInt(date.getTime());

    // Calculate offset from Discord epoch
    const timestampOffset = unixTimestamp - DISCORD_EPOCH;

    if(timestampOffset < 0n) {
        throw new InvariantViolationError('timestampToSnowflake', 'Date is before Discord epoch (January 1, 2015)');
    }

    // Generate snowflake with all lower bits set to 0 for backward compatibility
    const snowflake = DiscordSnowflake.generate({
        timestamp: date,
        increment: 0n,
        workerId:  0n,
        processId: 0n,
    });

    return snowflake.toString();
}

export { InvalidSnowflakeError } from '@/errors';

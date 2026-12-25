/**
 * Sends that go straight to Discord and are never queued: messages with files or a new thread,
 * and questions. When the result is ambiguous (the request may have been applied, but its
 * response was lost), these look on Discord for what was sent. Nothing is ever sent again on the
 * strength of that look.
 */
import { logger } from '@hughescr/logger';
import { RESTJSONErrorCodes } from 'discord-api-types/v10';
import type { GuildTextBasedChannel, Message } from 'discord.js';
import { fetchOwnMessages, findByDeliveryCode, isIndeterminateDiscordError } from '@/integrations/discord/outbox-replay';
import { withDiscordRetry } from '@/integrations/discord/retry';
import { createDeadline } from '@/utils';

/** Pauses between looks, because what was just sent may take a moment to become readable. */
const LOOK_PAUSES_MS = [1000, 3000];

/** The longest a caller waits for all looks together, so that a hanging read cannot hang the tool call. */
const LOOK_LIMIT_MS = 10_000;

/** Rejects a send that was asked for, or that finished, after {@link VerifiedSender.stop}. */
export class DirectSendsStoppedError extends Error {
    constructor() {
        super('Discord sends have stopped because Isambard is shutting down');
        this.name = 'DirectSendsStoppedError';
    }
}

/** See {@link createVerifiedSender}. */
export interface VerifiedSender {
    /**
     * Sends one message whose content carries the delivery code of `deliveryToken`. After an
     * ambiguous result it resolves with the bot's own message in `channel` that carries the code,
     * if there is one. The token is unique to the send, so no older message can match; only the
     * newest page is read. One case is accepted as missed: discord.js retries inside a single
     * request, so a message whose response was lost there, and whose inner retry was refused
     * because permissions changed in those seconds, looks like a definite refusal.
     */
    sendMessage(channel: GuildTextBasedChannel, deliveryToken: string, send: () => Promise<Message>): Promise<Message>
    /**
     * Starts a thread from `message`, which the caller has just sent. After an ambiguous result, or
     * a refusal because the message already has a thread, it resolves with the message's thread, if
     * it can be read: Discord gives a thread started from a message that message's id.
     */
    startThread(message: Message, name: string): Promise<{ id: string }>
    /**
     * For shutdown: ends a running look at once, as if nothing had been found, and rejects every
     * send and thread start from now on, so that no caller goes on to a next chunk or waits for an
     * answer. One already under way is not awaited, and rejects when it finishes.
     */
    stop(): void
}

/** Whether a refusal says that the message already has a thread. */
function isThreadAlreadyCreated(error: unknown): boolean {
    return (error as { code?: unknown } | null | undefined)?.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage;
}

/** Resolves after `ms`, or as soon as `signal` has aborted; no timer is left behind. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
    if(signal.aborted) {
        return;
    }
    await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, ms);
        signal.addEventListener('abort', finish);

        function finish(): void {
            clearTimeout(timer);
            resolve();
        }
    });
}

/** One look. A failed read proves nothing, so it counts as not found. */
async function lookOnce<T>(find: () => Promise<T | undefined>): Promise<T | undefined> {
    try {
        return await find();
    } catch (err: unknown) {
        logger.warn({ err, msg: 'Could not look for an unconfirmed Discord send' });
        return undefined;
    }
}

/** Looks at once and then after each pause, until something is found or `signal` aborts. */
async function lookRepeatedly<T>(find: () => Promise<T | undefined>, signal: AbortSignal): Promise<T | undefined> {
    let found = await lookOnce(find);
    for(const pauseMs of LOOK_PAUSES_MS) {
        if(found !== undefined) {
            break;
        }
        // eslint-disable-next-line no-await-in-loop -- the looks are spaced out in time on purpose
        await pause(pauseMs, signal);
        if(signal.aborted) {
            break;
        }
        // eslint-disable-next-line no-await-in-loop -- as above
        found = await lookOnce(find);
    }
    return found;
}

/** Looks for at most {@link LOOK_LIMIT_MS} and no longer than until `stopped` aborts, even while a read hangs. */
async function lookWithinLimit<T>(find: () => Promise<T | undefined>, stopped: AbortSignal): Promise<T | undefined> {
    const deadline = createDeadline(LOOK_LIMIT_MS);
    const signal = AbortSignal.any([deadline.signal, stopped]);
    const aborted = new Promise<undefined>((resolve) => {
        signal.addEventListener('abort', () => {
            resolve(undefined);
        });
    });
    try {
        return await Promise.race([lookRepeatedly(find, signal), aborted]);
    } finally {
        deadline.clear();
    }
}

/**
 * Creates the sender for everything that goes straight to Discord. It retries transient failures.
 * When any attempt may have been applied (a later attempt can be refused because an earlier one
 * worked), it resolves with what it finds on Discord; otherwise, or when nothing is found in time,
 * it rejects with the request's own error.
 */
export function createVerifiedSender(): VerifiedSender {
    const stopped = new AbortController();

    function rejectIfStopped(): void {
        if(stopped.signal.aborted) {
            throw new DirectSendsStoppedError();
        }
    }

    async function requestVerified<T>(request: () => Promise<T>, mayBeApplied: (error: unknown) => boolean, find: () => Promise<T | undefined>): Promise<T> {
        const attempts = { ambiguous: false };
        try {
            return await withDiscordRetry(async () => {
                rejectIfStopped();
                let result: T;
                try {
                    result = await request();
                } catch (error: unknown) {
                    attempts.ambiguous ||= mayBeApplied(error);
                    throw error;
                }
                rejectIfStopped();
                return result;
            });
        } catch (err: unknown) {
            if(!attempts.ambiguous || stopped.signal.aborted) {
                throw err;
            }
            const found = await lookWithinLimit(find, stopped.signal);
            logger.warn({ err, found: found !== undefined, msg: 'A direct Discord send had an ambiguous result; looked for it on Discord' });
            if(found === undefined) {
                throw err;
            }
            return found;
        }
    }

    return {
        sendMessage: (channel, deliveryToken, send) => requestVerified(
            send,
            isIndeterminateDiscordError,
            async () => findByDeliveryCode(await fetchOwnMessages(channel), deliveryToken)
        ),
        startThread: (message, name) => requestVerified<{ id: string }>(
            () => message.startThread({ name }),
            error => isThreadAlreadyCreated(error) || isIndeterminateDiscordError(error),
            async () => await message.client.channels.fetch(message.id) ?? undefined
        ),
        stop: () => {
            stopped.abort();
        },
    };
}

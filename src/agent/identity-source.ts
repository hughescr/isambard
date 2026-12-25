import { logger } from '@hughescr/logger';
import { IdentityUnreadableError } from '@/errors';

/** What a session is told about itself while no identity memory exists. */
const EMPTY_IDENTITY_PLACEHOLDER = 'Isambard - AI Assistant';

/** Reads Izzy's identity from the database on demand, and counts the writes that may have changed it. */
export interface IdentitySource {
    /**
     * The identity text now, or a placeholder when it is empty. A failed read is tried once more.
     * Rejects with {@link IdentityUnreadableError} when that fails too; a failure never becomes text.
     */
    get:      () => Promise<string>
    /** Registers a listener for the life of the process, called synchronously by every {@link changed}. It must not throw. */
    onChange: (listener: () => void) => void
    /**
     * How often the identity has changed. A caller that compares it before and after {@link get}
     * can tell whether a write has already superseded the text that it read.
     */
    revision: () => number
    /** Tells the source that an identity memory was written: the revision advances, then the listeners run. */
    changed:  () => void
}

/**
 * Creates the {@link IdentitySource} that both sessions and the idle status share.
 * @param read Reads and formats the identity memories; `''` when there are none.
 * @returns The source.
 */
export function createIdentitySource(read: () => Promise<string>): IdentitySource {
    const listeners: (() => void)[] = [];
    let revision = 0;

    async function readWithRetry(): Promise<string> {
        try {
            return await read();
        } catch (error) {
            logger.warn({ error, msg: 'Reading the identity failed; trying once more' });
        }
        try {
            return await read();
        } catch (error) {
            throw new IdentityUnreadableError(error);
        }
    }

    return {
        async get(): Promise<string> {
            const identity = await readWithRetry();
            return identity === '' ? EMPTY_IDENTITY_PLACEHOLDER : identity;
        },
        onChange(listener: () => void): void {
            listeners.push(listener);
        },
        revision: () => revision,
        changed(): void {
            revision++;
            for(const listener of listeners) {
                listener();
            }
        },
    };
}

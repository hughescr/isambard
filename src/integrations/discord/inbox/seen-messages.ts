/**
 * The ids of the messages that Izzy got by another way than the unread mail. An id is kept by age
 * and not by count: a search can come long after the message, with any number of messages of other
 * channels in between, but no search goes back further than `maxAgeMs`.
 */
export class SeenMessages {
    /** When each id was added, in epoch milliseconds, and on which connection; the oldest first. */
    private readonly added = new Map<string, { at: number, connection: number }>();

    constructor(private readonly maxAgeMs: number) {}

    /** Adds an id with the number of the connection to Discord, and drops those that no search can find any more. */
    add(messageId: string, connection: number): void {
        const now = Date.now();
        this.added.set(messageId, { at: now, connection });
        for(const [id, { at }] of this.added) {
            if(now - at <= this.maxAgeMs) {
                break;
            }
            this.added.delete(id);
        }
    }

    has(messageId: string): boolean {
        return this.added.has(messageId);
    }

    /** The connection that an id was added with; undefined for an unknown id. */
    connectionOf(messageId: string): number | undefined {
        return this.added.get(messageId)?.connection;
    }

    delete(messageId: string): void {
        this.added.delete(messageId);
    }

    /** How many ids are kept. */
    get size(): number {
        return this.added.size;
    }
}

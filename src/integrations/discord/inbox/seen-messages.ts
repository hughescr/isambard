/**
 * The ids of the messages that Izzy got by another way than the unread mail. An id is kept by age
 * and not by count: a search can come long after the message, with any number of messages of other
 * channels in between, but no search goes back further than `maxAgeMs`.
 */
export class SeenMessages {
    /** When each id was added, in epoch milliseconds; the oldest first. */
    private readonly addedAt = new Map<string, number>();

    constructor(private readonly maxAgeMs: number) {}

    /** Adds an id, and drops those that no search can find any more. */
    add(messageId: string): void {
        const now = Date.now();
        this.addedAt.set(messageId, now);
        for(const [id, addedAt] of this.addedAt) {
            if(now - addedAt <= this.maxAgeMs) {
                break;
            }
            this.addedAt.delete(id);
        }
    }

    has(messageId: string): boolean {
        return this.addedAt.has(messageId);
    }

    delete(messageId: string): void {
        this.addedAt.delete(messageId);
    }

    /** How many ids are kept. */
    get size(): number {
        return this.addedAt.size;
    }
}

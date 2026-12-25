/**
 * In-memory double for the {@link SessionJournal} port (src/agent/session/ports.ts), synchronous
 * like the real one: `entries()`/`byKind()` read back what `append()` recorded, and
 * `scriptReadSince()`/`scriptReadSinceFailure()` script `readSince()`'s outcome.
 *
 * @module tests/helpers/fake-journal
 */
import type { SessionJournal } from '@/agent/session/ports';
import type { JournalEntry } from '@/agent/session/types';

/** Scriptable double of the session's write-ahead journal port. */
export class FakeJournal implements SessionJournal {
    private readonly recorded:        JournalEntry[] = [];
    private scriptedReadSince:        JournalEntry[] = [];
    private scriptedReadSinceFailure: Error | undefined;

    /** Record `entry`. Like the real port's `append`, never throws. */
    append(entry: JournalEntry): void {
        this.recorded.push(entry);
    }

    /** Every entry appended so far, in append order. */
    entries(): JournalEntry[] {
        return [...this.recorded];
    }

    /** Entries appended so far whose discriminant `type` equals `kind`. */
    byKind<K extends JournalEntry['type']>(kind: K): Extract<JournalEntry, { type: K }>[] {
        return this.recorded.filter((recordedEntry): recordedEntry is Extract<JournalEntry, { type: K }> => recordedEntry.type === kind);
    }

    /** Script what the next `readSince()` calls return. */
    scriptReadSince(entries: JournalEntry[]): void {
        this.scriptedReadSince = entries;
    }

    /** Make every subsequent {@link readSince} call throw `error`, until cleared with `undefined`. */
    scriptReadSinceFailure(error: Error | undefined): void {
        this.scriptedReadSinceFailure = error;
    }

    /** Returns whatever {@link scriptReadSince} last set (`[]` if never scripted), or throws whatever {@link scriptReadSinceFailure} last set. */
    readSince(_sinceMs: number): JournalEntry[] {
        if(this.scriptedReadSinceFailure !== undefined) {
            throw this.scriptedReadSinceFailure;
        }
        return this.scriptedReadSince;
    }
}

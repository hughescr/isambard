/**
 * The `[RESUME NOTE]` that tells the model what an interrupted turn had already done. The session
 * conductor puts it into the envelope that continues background work, and the Discord processor
 * into the one that carries an interrupted message again.
 */
import type { StreamProgress } from './stream-tracker';

/**
 * Context needed to build a continuation prompt after an interruption.
 */
export interface ContinuationContext {
    /** Partial work captured from interrupted stream */
    partialWork: StreamProgress
}

/**
 * Builds the note from the partial work alone: new events and messages reach the session in other ways.
 * @param progress Partial work captured from the interrupted stream; never empty (see `TurnResult.partialWork`)
 * @returns The continuation note
 */
export function buildContinuationNote(progress: StreamProgress): string {
    const sections: string[] = ['[RESUME NOTE]'];

    if(progress.thinking) {
        sections.push(`[Your thinking at the point of interruption:]\n${progress.thinking}`);
    }

    if(progress.text) {
        sections.push(`[You were composing this response:]\n${progress.text}`);
    }

    if(progress.pendingToolUse) {
        const toolName = progress.pendingToolUse.name;
        sections.push(`[You were about to use tool "${toolName}" - reconsider if this is still appropriate given the new message]`);
    }

    return sections.join('\n\n');
}

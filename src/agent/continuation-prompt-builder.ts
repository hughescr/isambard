/**
 * Continuation Prompt Builder Module
 *
 * {@link ContinuationContext} is `src/integrations/discord/message-coordinator.ts`'s own
 * interrupted-stream continuation-context shape (`setup/conductor-processor.ts` renders it as a
 * `[RESUME NOTE]` block via {@link buildContinuationNote}).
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
 * Builds the short continuation note carried by a `continuation`-kind envelope (P6) when the
 * long-lived session's human-wait escalation interrupts a running turn: just the partial-work
 * blocks, with no events section and no new-messages section (those already arrive via their own
 * envelopes on the same session).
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

/**
 * SDK hooks that report the start and end of a compaction to a {@link CompactionSink}. The only sink
 * is in `src/app/sessions.ts`: it passes each event to the conductor of its session, the only writer
 * of compaction events in the ledger.
 */
import type { HookCallbackMatcher, HookEvent, PostCompactHookInput, PreCompactHookInput } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';

/**
 * Compaction lifecycle sink. `createCompactionHooks` reports to this and nothing else — it has
 * no knowledge of the ledger, presence, or any other downstream consumer.
 */
export interface CompactionSink {
    /** Called by the PreCompact hook, before the SDK compacts context. */
    onCompactionStart(trigger?: 'manual' | 'auto'): void
    /** Called by the PostCompact hook, with the SDK's compaction summary. */
    onCompactionEnd(summary: string): void
}

/**
 * Creates the PreCompact and PostCompact hooks that report to `sink`. An error that the sink throws is
 * dropped: a compaction must continue.
 */
export function createCompactionHooks(sink: CompactionSink): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    return {
        PreCompact: [
            {
                hooks: [
                    async (input): Promise<{ 'continue': boolean }> => {
                        const preInput = input as PreCompactHookInput;
                        logger.info({
                            session_id:      preInput.session_id,
                            hook_event_name: preInput.hook_event_name,
                            trigger:         preInput.trigger,
                            msg:             'Context compaction starting',
                        });

                        // Report to the sink so it can do whatever it does (e.g. fold the trigger
                        // into the session ledger).
                        try {
                            sink.onCompactionStart(preInput.trigger);
                        } catch{
                            // Silent: sink side effects are best-effort observability/presence
                            // hooks. Failure here means a downstream consumer may briefly show
                            // stale state, but compaction must continue — stalling compaction to
                            // surface a sink error would be worse than the silent degradation.
                        }
                        return { 'continue': true };
                    },
                ],
            },
        ],
        PostCompact: [
            {
                hooks: [
                    async (input): Promise<{ 'continue': boolean }> => {
                        const postInput = input as PostCompactHookInput;
                        // Note: token counts (pre_tokens, post_tokens) are NOT available in
                        // PostCompactHookInput — the SDK exposes them only on the stream event
                        // SDKCompactBoundaryMessage (compact_metadata.pre_tokens), which is
                        // already logged by logSystemEvent() in stream-event-logger.ts. No token
                        // logging here.
                        logger.info({
                            session_id:      postInput.session_id,
                            hook_event_name: postInput.hook_event_name,
                            trigger:         postInput.trigger,
                            summaryLength:   postInput.compact_summary.length,
                            msg:             'Context compaction completed',
                        });

                        // Report to the sink (e.g. record the compaction summary in the session
                        // ledger).
                        try {
                            sink.onCompactionEnd(postInput.compact_summary);
                        } catch{
                            // Silent: sink side effects are best-effort observability/presence
                            // hooks. Failure here means a downstream consumer may remain stuck
                            // showing stale state, but the agent session must continue — a stale
                            // cosmetic phase is preferable to blocking post-compaction processing.
                        }
                        return { 'continue': true };
                    },
                ],
            },
        ],
    };
}

/**
 * Message Coordinator Module
 *
 * Orchestrates multi-message handling by:
 * - Tracking active processing per channel
 * - Batching rapid successive messages via debounce window
 * - Interrupting active processing only after debounce timer expires
 * - Capturing partial work from interrupted streams
 * - Continuing with full context including all batched messages
 *
 * When messages arrive during active processing:
 * 1. Add message to pending queue
 * 2. Start/reset debounce timer (don't interrupt yet)
 * 3. After debounce expires -> interrupt the active query
 * 4. Wait for interrupted query to complete, and put its messages back at the front of the queue
 * 5. Process the queued messages with continuation context, in batches, oldest first
 *
 * This ensures the agent isn't idle during the debounce window and
 * batches all rapid messages before interrupting. No waiting message is ever dropped.
 */

import { logger } from '@hughescr/logger';
import type { Message } from 'discord.js';
import type { DiscordMessageContext, ChannelId } from './types';
import type { StreamTracker, StreamProgress, ContinuationContext } from '@/agent';

/** The most messages that one turn gets. The others wait for the next turn. */
const MAX_BATCH_MESSAGES = 50;

/** Result from processing messages */
export interface ProcessResult {
    response:       string | null
    sessionId?:     string
    wasInterrupted: boolean
    streamTracker:  StreamTracker
    /**
     * The submitted envelope's own id (see `setup/conductor-processor.ts`), passed through to
     * `onResponse` verbatim so the caller can deliver idempotently keyed on the actual submitted
     * envelope rather than on some other id (e.g. a triggering Discord message id, which does not
     * identify a merged multi-message batch).
     */
    envelopeId?:    string
}

/** Processor function type - called to process batched messages */
export type MessageProcessor = (
    contexts: DiscordMessageContext[],
    continuationContext: ContinuationContext | null,
    abortSignal: AbortSignal
) => Promise<ProcessResult>;

/** Configuration for the coordinator */
export interface MessageCoordinatorConfig {
    processor:   MessageProcessor
    debounceMs?: number  // Default: 2000ms
    /**
     * Optional callback invoked when processing completes (not on interruption). `batch` is the
     * Discord `Message` of every context in the completed batch (those of an interrupted run too),
     * in arrival order, and `discordMessage` the first of them.
     */
    onResponse?: (result: ProcessResult, discordMessage: Message, batch: Message[]) => Promise<void>
}

/** Discord channel interface for typing indicator */
export interface TypingChannel {
    sendTyping(): Promise<void>
}

/** Internal queued message type */
interface QueuedMessage {
    context:        DiscordMessageContext
    discordMessage: Message
    /** Whether an interrupted run already had this message. */
    isRequeued?:    boolean
}

/** Internal state per channel */
interface ChannelState {
    // Active processing
    activeQuery?: {
        abortController:   AbortController
        messages:          QueuedMessage[]
        processingPromise: Promise<void>
        resultCompleted:   boolean
    }
    // Messages that no run has yet; while there are any, a run or the debounce timer is active
    pendingMessages: QueuedMessage[]
    // Debounce timer: its expiry interrupts the active run, or starts the next one
    debounceTimer?:  ReturnType<typeof setTimeout>
    // Partial work from interrupted query
    partialWork?:    StreamProgress
    // Typing indicator support
    typingChannel?:  TypingChannel
    typingInterval?: ReturnType<typeof setInterval>
}

/**
 * Message coordinator orchestrating multi-message handling.
 *
 * @example
 * ```typescript
 * const coordinator = new MessageCoordinator({
 *   debounceMs: 500,
 *   processor: async (contexts, continuationContext, abortSignal) => ({
 *     response: 'Response text',
 *     sessionId: 'session-123',
 *     wasInterrupted: false,
 *     streamTracker: new StreamTracker()
 *   })
 * });
 *
 * coordinator.handleMessage(context, message, channel);
 * coordinator.stop();
 * ```
 */
export class MessageCoordinator {
    private readonly processor:   MessageProcessor;
    private readonly debounceMs:  number;
    private readonly onResponse?: MessageCoordinatorConfig['onResponse'];
    private readonly channelStates = new Map<ChannelId, ChannelState>();

    constructor(config: MessageCoordinatorConfig) {
        this.processor = config.processor;
        this.debounceMs = config.debounceMs ?? 2000;
        this.onResponse = config.onResponse;
    }

    /**
     * Get or create channel state.
     */
    private getOrCreateState(channelId: ChannelId): ChannelState {
        let state = this.channelStates.get(channelId);
        if(!state) {
            state = {
                pendingMessages: [],
            };
            this.channelStates.set(channelId, state);
        }
        return state;
    }

    /** Sends the typing indicator. Never rejects or throws: it must not cost a message its run. */
    private async sendTyping(state: ChannelState, failure: string): Promise<void> {
        try {
            await state.typingChannel?.sendTyping();
        } catch (err) {
            logger.warn({ err, msg: `MessageCoordinator: ${failure}` });
        }
    }

    /**
     * Start typing indicator and set up refresh interval.
     */
    private startTypingIndicator(state: ChannelState): void {
        // Stryker disable next-line llm: `!x || x === null` is logically equivalent to `!x` for every value of x (x === null already implies !x).
        if(!state.typingChannel) {
            return;
        }

        // Early return if typing is already active - avoids unnecessary work
        if(state.typingInterval) {
            return;
        }

        // Debug logging to trace calls
        logger.debug({
            hasExisting: !!state.typingInterval,
            channelId:   'present',
            msg:         'startTypingIndicator called',
        });

        // Send initial typing indicator
        void this.sendTyping(state, 'initial typing indicator failed');

        // Set up refresh interval (Discord typing lasts ~10 seconds, refresh every 8s)
        state.typingInterval = setInterval(() => {
            void this.sendTyping(state, 'typing indicator refresh failed');
        }, 8000);
    }

    /**
     * Stop typing indicator and clear refresh interval.
     */
    private stopTypingIndicator(state: ChannelState): void {
        if(state.typingInterval) {
            clearInterval(state.typingInterval);
            state.typingInterval = undefined;
        }
    }

    /**
     * Handles interrupted vs completed result, captures partial work, and invokes onResponse.
     * Returns the onResponse Promise when there is work to await, or void otherwise.
     * This avoids extra microtask hops in the interrupted/no-callback paths.
     */
    private handleProcessingResult(
        result: ProcessResult,
        state: ChannelState,
        batch: Message[]
    ): Promise<void> | void {
        // If interrupted, capture partial work for continuation context (human-readable summary only)
        if(result.wasInterrupted) {
            if(result.streamTracker.hasMeaningfulProgress()) {
                state.partialWork = result.streamTracker.getProgress();
            }
            // No meaningful progress → next batch starts fresh; return void (no extra tick)
            return;
        }
        // Completed - invoke callback
        // Return the onResponse Promise directly so callers can await it without an extra tick,
        // or void if there is no callback (no extra tick needed)
        return this.onResponse?.(result, batch[0]!, batch);
    }

    /**
     * Starts a run over the oldest waiting messages. Its end starts the next one: see
     * {@link processPending}. The coordinator does not retry a failed processor or delivery callback:
     * the inbox checkpoint and conductor/outbox own replay, and a blind callback retry can send twice.
     */
    private processWithContinuation(channelId: ChannelId): void {
        const state = this.getOrCreateState(channelId);

        if(state.pendingMessages.length === 0) {
            return;
        }

        const messages = state.pendingMessages.splice(0, MAX_BATCH_MESSAGES);
        const contexts = messages.map(({ context }) => context);
        const batch = messages.map(({ discordMessage }) => discordMessage);

        // Build the continuation context up front — nothing below needs to resolve anything async.
        const continuationContext: ContinuationContext | null = state.partialWork
            ? {
                partialWork: state.partialWork,
                newMessages: messages.filter(({ isRequeued }) => !isRequeued).map(({ context }) => ({ messageId: context.messageId, content: context.content })),
            }
            : null;
        state.partialWork = undefined;

        this.startTypingIndicator(state);

        // Install ownership before invoking user code. A synchronous processor throw can run
        // catch/finally before the IIFE returns; its finally must clear this same active run.
        const abortController = new AbortController();
        const activeQuery: NonNullable<ChannelState['activeQuery']> = {
            abortController,
            messages,
            processingPromise: Promise.resolve(),
            resultCompleted:   false,
        };
        state.activeQuery = activeQuery;

        activeQuery.processingPromise = (async () => {
            let phase: 'processor' | 'onResponse' = 'processor';
            try {
                const result = await this.processor(contexts, continuationContext, abortController.signal);
                activeQuery.resultCompleted = !result.wasInterrupted;
                phase = 'onResponse';

                // Conditionally await: handleProcessingResult returns a Promise only when onResponse
                // is invoked (completed path). For interrupted/no-callback paths it returns void,
                // avoiding an extra microtask hop that would delay state.activeQuery cleanup.
                const postProcess = this.handleProcessingResult(result, state, batch);
                if(postProcess) {
                    await postProcess;
                }
            } catch (err) {
                logger.error({ err, channelId, messageIds: contexts.map(context => context.messageId), phase, msg: 'MessageCoordinator: processing failed' });
            } finally {
                this.stopTypingIndicator(state);
                if(abortController.signal.aborted && !activeQuery.resultCompleted) {
                    // Izzy did not answer these: the next run gets them again, before the newer ones.
                    state.pendingMessages.unshift(...messages.map(message => ({ ...message, isRequeued: true })));
                }
                state.activeQuery = undefined;
                this.processPending(channelId, state);
            }
        })();
    }

    /** Starts the next run once both the active run and the latest debounce have ended. */
    private processPending(channelId: ChannelId, state: ChannelState): void {
        if(this.channelStates.get(channelId) !== state || state.activeQuery || state.debounceTimer) {
            return;
        }
        this.processWithContinuation(channelId);
    }

    /**
     * Handle an incoming message: process it at once, or, while others are processed or debounced,
     * queue it behind them.
     */
    handleMessage(context: DiscordMessageContext, discordMessage: Message, channel?: TypingChannel): void {
        const { channelId } = context;
        const state = this.getOrCreateState(channelId);

        // Store the channel reference for typing indicator
        if(channel) {
            state.typingChannel = channel;
        }

        state.pendingMessages.push({ context, discordMessage });

        if(!state.activeQuery && !state.debounceTimer) {
            // Left by a run that something else than a newer message interrupted.
            state.partialWork = undefined;
            this.processPending(channelId, state);
            return;
        }

        // Start or reset the debounce timer - when it expires, THEN interrupt
        clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(() => {
            state.debounceTimer = undefined;
            if(!state.activeQuery?.resultCompleted) {
                state.activeQuery?.abortController.abort();
            }
            this.processPending(channelId, state);
        }, this.debounceMs);
    }

    /**
     * Cleanup a single channel's state.
     */
    private cleanupChannelState(channelId: ChannelId): void {
        const state = this.channelStates.get(channelId);
        if(!state) {
            return;
        }

        // Clear debounce timer
        clearTimeout(state.debounceTimer);
        state.debounceTimer = undefined;

        // Stop typing indicator
        this.stopTypingIndicator(state);

        // Abort any active query
        if(state.activeQuery) {
            state.activeQuery.abortController.abort();
            state.activeQuery = undefined;
        }

        // Remove from map
        this.channelStates.delete(channelId);
    }

    /**
     * Remove a single channel's state (cleanup on channel deletion).
     */
    removeChannel(channelId: ChannelId): void {
        this.cleanupChannelState(channelId);
    }

    /**
     * Remove multiple channels' state (cleanup on guild deletion).
     */
    removeGuildChannels(channelIds: ChannelId[]): void {
        for(const channelId of channelIds) {
            this.cleanupChannelState(channelId);
        }
    }

    /**
     * Stop the coordinator and cleanup.
     */
    stop(): void {
        // Clear all channel states
        for(const channelId of this.channelStates.keys()) {
            this.cleanupChannelState(channelId);
        }
    }
}

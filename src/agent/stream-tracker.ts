/**
 * Stream Tracker Module
 *
 * Tracks partial work during agent streaming so that when processing is interrupted
 * by a new message, we can capture what work was in progress: the latest thinking/text
 * content and the last pending tool_use block.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AssistantContentBlock, ToolUseBlock } from './stream-extractors';
import type { AgentStreamEvent, AssistantEvent } from './types';

/**
 * Represents the accumulated progress from a stream of agent events.
 */
export interface StreamProgress {
    /** The thinking content of the most recent assistant message */
    thinking:       string
    /** The text content of the most recent assistant message */
    text:           string
    /** The last tool_use block of the most recent assistant message, if it has one */
    pendingToolUse: ToolUseBlock | null
}

/**
 * StreamTracker for tracking agent stream progress.
 */
export class StreamTracker {
    private thinking = '';
    private text = '';
    private pendingToolUse: ToolUseBlock | null = null;
    private lastWork:       StreamProgress | undefined;
    /** The content blocks so far of the latest message that is not a subagent's. */
    private ownMessage:     { id?: string, content: (AssistantContentBlock | NonNullable<NonNullable<AssistantEvent['message']>['content']>[number])[] } = { content: [] };

    /**
     * Update the tracker with a new stream event.
     * @param message The stream event to process
     */
    update(message: SDKMessage | AgentStreamEvent): void {
        // Without content there is no new progress; the last one can still be a subagent's.
        if(message.type !== 'assistant' || message.message?.content === undefined) {
            return;
        }
        const { id, content: added } = message.message;
        // A message replaces the one before it, but the SDK sends each content block of it in a frame of its own.
        const content = id !== undefined && id === this.ownMessage.id ? [...this.ownMessage.content, ...added] : added;

        // Stryker disable MethodExpression: Removing the thinking type filter makes map yield undefined for non-thinking blocks, and filter(Boolean) removes those values before joining.
        const thinkingBlocks = content
            .filter(block => block.type === 'thinking');
        // Stryker restore MethodExpression
        this.thinking = thinkingBlocks
            .map(block => block.thinking)
            .filter(Boolean)
            .join('\n')
            .trim();

        // Stryker disable MethodExpression: Removing the text type filter makes map yield undefined for non-text blocks, and filter(Boolean) removes those values before joining.
        const textBlocks = content
            .filter(block => block.type === 'text');
        // Stryker restore MethodExpression
        this.text = textBlocks
            .map(block => block.text)
            .filter(Boolean)
            .join('\n')
            .trim();

        // Stryker disable next-line llm: every ToolUseBlock is a non-null object, so ?? and || agree
        this.pendingToolUse = content.findLast(block => block.type === 'tool_use') ?? null;

        // A subagent's work is not Izzy's own.
        if(typeof message.parent_tool_use_id !== 'string') {
            this.ownMessage = { id, content };
            this.keepWork();
        }
    }

    /** Keeps the current progress for {@link getLastWork}, unless it is empty. */
    private keepWork(): void {
        if(this.thinking !== '' || this.text !== '' || this.pendingToolUse !== null) {
            this.lastWork = this.getProgress();
        }
    }

    /**
     * Get the latest progress that was not empty. Unlike {@link getProgress}, it outlives an
     * assistant event without thinking, text or tool use, and leaves out what a subagent wrote.
     * @returns The progress, or `undefined` when the stream has produced nothing
     */
    getLastWork(): StreamProgress | undefined {
        return this.lastWork;
    }

    /**
     * Get the current accumulated progress.
     * @returns A copy of the current progress (immutable)
     */
    getProgress(): StreamProgress {
        // Return a copy to prevent external mutation
        return {
            thinking:       this.thinking,
            text:           this.text,
            pendingToolUse: this.pendingToolUse,
        };
    }
}

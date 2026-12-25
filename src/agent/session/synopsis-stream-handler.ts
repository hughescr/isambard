/**
 * The turn synopsis stream handler: one per open ledger turn (opened by `turn-synopsis.ts`). It owns
 * everything about the synopses of its turn: when a model call may start, the call under way, and
 * what reaches the session's `LedgerStore`, as a `turn_synopsis` event.
 *
 * It follows the turn's stream events — thinking, tool usage, responding — only to decide WHEN a
 * fresh synopsis is worth generating and with WHAT context. It never writes a phase: the ledger
 * reducer is the sole source of `turn.phase` (from the raw SDK frames).
 *
 * @module agent/session/synopsis-stream-handler
 */

import { redactSensitiveArgs } from '../stream-extractors';
import type { AgentStreamEvent } from '../types';
import type { LedgerStore } from './ledger';
import { getToolDescription, type SynopsisContext, type SynopsisGenerator } from './synopsis-generator';
import type { Clock } from './types';

/**
 * The least time between the STARTS of two model calls of one session, also across its turns. A
 * call that may not start is dropped, not delayed.
 */
export const SYNOPSIS_INTERVAL_MS = 12_000;

/** What outlasts a turn: the handlers of one session's turns share one of these, and update it. */
export interface SynopsisHistory {
    /** When the last model call started, in milliseconds; `-Infinity` before the first. */
    lastStartAt:     number
    /** The last synopsis that reached the ledger; the next one has to differ from it. */
    previousStatus?: string
}

/**
 * Turn synopsis stream handler: fed every stream event of one turn, completed when it closes.
 */
export interface SynopsisStreamHandler {
    /** Handler function to be called for each stream event */
    onStreamEvent: (event: AgentStreamEvent) => void
    /** Call when the turn closes: stops the model call under way, so no synopsis is dispatched after this. */
    complete:      () => void
}

/** Dependencies for {@link createSynopsisStreamHandler}. */
export interface CreateSynopsisStreamHandlerDeps {
    /** The id of the ledger turn this handler's synopses belong to — carried on every dispatched `turn_synopsis` event, so that the reducer can drop one that is not for the open turn. */
    turnId:                   string
    /** Where a synopsis is dispatched — normally the conductor's own `LedgerStore`. */
    sink:                     Pick<LedgerStore, 'dispatch'>
    history:                  SynopsisHistory
    generator:                SynopsisGenerator
    /** Times the calls and stamps each dispatched event's `at`: the session core never reads the wall clock directly. */
    clock:                    Pick<Clock, 'now'>
    /** The message that the turn answers, or `''` when there is none. */
    userMessage:              string
    onThinkingContentUpdate?: (content: string) => void
}

/**
 * Creates the handler of one turn. A turn with a message gets its first model call here, before any
 * frame arrives, because a turn can take long to send its first one.
 * @param deps See {@link CreateSynopsisStreamHandlerDeps}.
 * @returns A {@link SynopsisStreamHandler}.
 */
export function createSynopsisStreamHandler(deps: CreateSynopsisStreamHandlerDeps): SynopsisStreamHandler {
    const { turnId, sink, history, generator, clock, userMessage, onThinkingContentUpdate } = deps;

    let currentPhase: 'thinking' | 'using_tool' | 'responding' | null = null;
    /** True while the current thinking phase has not yet had its one synopsis generation (see handleThinkingTransition); set on every phase change, so it is unset until the first frame. */
    let thinkingTransitionPending: boolean | undefined;
    let lastToolName: string | undefined;
    /** Cancels the turn's last model call. */
    let lastCall: AbortController | undefined;

    const pendingToolInputs = new Map<string, unknown>();
    let accumulatedText = '';
    let accumulatedThinkingContent = '';
    const recentToolCalls: string[] = [];
    let latestSubagentSummary: string | undefined;
    const lastSummaryByTask = new Map<string, string>();
    const MAX_THINKING_CONTENT_LENGTH = 1500;
    const MAX_RECENT_TOOLS = 3;

    /**
     * Generates a synopsis, unless the session's last call started too recently, and dispatches it.
     * A call that is still under way is replaced. Without a synopsis to dispatch, the turn keeps the
     * one that it has.
     */
    function generateAndDispatch(context: Omit<SynopsisContext, 'userMessage' | 'subagentSummary' | 'previousStatus'>): void {
        const startAt = clock.now();
        if(startAt - history.lastStartAt < SYNOPSIS_INTERVAL_MS) {
            return;
        }
        history.lastStartAt = startAt;
        lastCall?.abort();
        const call = new AbortController();
        lastCall = call;
        void (async () => {
            const text = await generator.generateSynopsis({
                ...context, userMessage, subagentSummary: latestSubagentSummary, previousStatus: history.previousStatus,
            }, call);
            // Stryker disable next-line llm: generateSynopsis is typed Promise<string | null>, so == null and === null accept the same values.
            if(text !== null && !call.signal.aborted) {
                publish(text);
            }
        })();
    }

    function publish(text: string): void {
        history.previousStatus = text;
        sink.dispatch({ type: 'turn_synopsis', turnId, text, at: new Date(clock.now()) });
    }

    const handleToolPhaseTransition = (toolName: string): boolean => {
        if(currentPhase === 'using_tool' && toolName === lastToolName) {
            return false;
        }

        currentPhase = 'using_tool';
        lastToolName = toolName;

        const capturedAccumulatedText = accumulatedText;
        const capturedRecentToolCalls = [...recentToolCalls];

        recentToolCalls.unshift(toolName);
        if(recentToolCalls.length > MAX_RECENT_TOOLS) {
            recentToolCalls.pop();
        }

        generateAndDispatch({
            phase:           'using_tool',
            toolName,
            // Stryker disable next-line llm: lastToolName was just assigned toolName, so both Map keys are identical here.
            toolInput:       pendingToolInputs.get(toolName),
            // Stryker disable next-line llm: lastToolName was just assigned toolName, so both description arguments are identical here.
            toolDescription: getToolDescription(toolName),
            accumulatedText: capturedAccumulatedText || undefined,
            recentToolCalls: capturedRecentToolCalls,
        });

        return true;
    };

    /**
     * Handles the transition into the `thinking` phase: generates a fresh synopsis when there is
     * context worth generating from (accumulated thinking content with a non-whitespace character,
     * or prior tool history). The
     * context check comes first, so no call is spent on a transition with nothing to say.
     * @returns True once the transition is settled (a generation was attempted, whether or not
     * the interval allowed it); false when there was no context yet, so the caller keeps the
     * transition pending for a later frame of the same phase.
     */
    function handleThinkingTransition(): boolean {
        if(accumulatedThinkingContent.trim() === '' && recentToolCalls.length === 0) {
            return false;
        }
        generateAndDispatch({
            phase:           'thinking',
            thinkingContent: accumulatedThinkingContent || undefined,
            recentToolCalls: [...recentToolCalls],
        });
        return true;
    }

    const collectAssistantText = (event: Extract<AgentStreamEvent, { type: 'assistant' }>): string => {
        const content = event.message?.content;
        let completeText = '';
        // Stryker disable next-line llm: content is an array or undefined, and arrays are truthy, so ?? and || are equivalent.
        for(const block of content ?? []) {
            if(block.type === 'thinking' && block.thinking) {
                accumulatedThinkingContent = (accumulatedThinkingContent + block.thinking).slice(-MAX_THINKING_CONTENT_LENGTH);
                onThinkingContentUpdate?.(accumulatedThinkingContent);
            }
            if(block.type === 'text' && block.text) {
                completeText += block.text;
            }
        }
        return completeText;
    };

    const handleAssistantTools = (event: Extract<AgentStreamEvent, { type: 'assistant' }>): boolean => {
        let hadToolUseUpdate = false;
        for(const toolUse of event.message?.content?.filter(block => block.type === 'tool_use') ?? []) {
            pendingToolInputs.set(toolUse.name, redactSensitiveArgs(toolUse.input));
            if(handleToolPhaseTransition(toolUse.name)) {
                hadToolUseUpdate = true;
            }
        }
        return hadToolUseUpdate;
    };

    const handleAssistantEvent = (event: Extract<AgentStreamEvent, { type: 'assistant' }>): void => {
        // Complete frames concatenate every text block in order; partial frames use delta.
        const completeText = collectAssistantText(event);
        const hadToolUseUpdate = handleAssistantTools(event);

        // Partial frames carry the text as a delta, complete ones as a text block; either
        // way it is response text, so it both accumulates and marks the responding phase.
        // `||`, not `??`: a delta of '' is not text, and must not mask a real text block
        // on the same frame.
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty-string delta must fall through to the frame's text blocks, which ?? would not do
        const responseText = event.delta?.text || completeText;
        accumulatedText = (accumulatedText + responseText).slice(-200);

        if(hadToolUseUpdate) {
            return;
        }

        const newPhase = responseText ? 'responding' : 'thinking';

        if(newPhase !== currentPhase) {
            currentPhase = newPhase;
            // A thinking phase owes one synopsis; it stays owed across blank frames (no usable
            // context yet) and is settled by the first frame that can generate it.
            thinkingTransitionPending = newPhase === 'thinking';

            if(newPhase === 'responding') {
                generateAndDispatch({
                    phase: 'responding',
                    accumulatedText,
                });
            }
        }

        if(thinkingTransitionPending) {
            thinkingTransitionPending = !handleThinkingTransition();
        }
    };

    const handleSystemEvent = (event: Extract<AgentStreamEvent, { type: 'system' }>): void => {
        if(event.subtype === 'task_progress' && event.summary) {
            // Stryker disable next-line llm: task_id is a string or undefined, for which ?? '' and || '' return the same string.
            const taskKey = event.task_id ?? '';
            if(lastSummaryByTask.get(taskKey) === event.summary) {
                return;
            }
            lastSummaryByTask.set(taskKey, event.summary);
            latestSubagentSummary = event.summary;

            generateAndDispatch({
                phase:           currentPhase === 'responding' ? 'responding' : 'thinking',
                thinkingContent: accumulatedThinkingContent || undefined,
                recentToolCalls: [...recentToolCalls],
            });
        }
    };

    const onStreamEvent = (event: AgentStreamEvent): void => {
        switch(event.type) {
            case 'assistant': {
                handleAssistantEvent(event);
                break;
            }
            case 'tool_progress': {
                handleToolPhaseTransition(event.tool_name ?? 'unknown');
                break;
            }
            case 'result': {
                latestSubagentSummary = undefined;
                lastSummaryByTask.clear();
                break;
            }
            case 'user':
            case 'tool_result': {
                break;
            }
            case 'system': {
                handleSystemEvent(event);
                break;
            }
        }
    };

    if(userMessage !== '') {
        generateAndDispatch({ phase: 'thinking' });
    }

    return {
        onStreamEvent,
        complete(): void {
            lastCall?.abort();
        },
    };
}

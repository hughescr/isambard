/**
 * Turn synopsis generator.
 *
 * Generates the turn synopsis — a one-line, first-person description of what the turn is doing —
 * using Claude Haiku 4.5. It is session-core, not Discord: the synopsis lands on
 * `LedgerTurn.synopsis`, where Discord presence renders it AND the other session's ambient line
 * reads it as "working on …". The prompt still calls it Izzy's "status line", because that is
 * the shape asked for (the 40-character ask).
 *
 * This file only writes the prompt and judges the answer. When a call may start, and what becomes
 * of its answer, is decided in `synopsis-stream-handler.ts`.
 *
 * @module agent/session/synopsis-generator
 */

import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import { generateTextWithSystemPrompt } from '../text-generator';
import { SYNOPSIS_SEED_CAP } from './envelope';

/** Hard cap on synopsis length: {@link rejectSynopsis} refuses a longer response. */
export const SYNOPSIS_MAX_LENGTH = 80;

/**
 * Context provided to the LLM for generating a turn synopsis.
 */
export interface SynopsisContext {
    /** The current phase type */
    phase:            'thinking' | 'using_tool' | 'responding'
    /** The user's original message being processed */
    userMessage:      string
    /** The name of the tool being used (only for 'using_tool' phase) */
    toolName?:        string
    /** The tool's arguments (redacted for sensitive data) */
    toolInput?:       unknown
    /** Human-readable description of what the tool does */
    toolDescription?: string
    /** Recent response text Izzy has been composing; its tail is the "Reply so far" line */
    accumulatedText?: string
    /** Summarized text of the thinking blocks completed so far; the last 500 characters are used */
    thinkingContent?: string
    /** Recent tool calls (last 3 tools, most recent first) */
    recentToolCalls?: string[]
    /** AI-generated progress summary from a running subagent */
    subagentSummary?: string
    /** The status shown last, for the new one to differ from */
    previousStatus?:  string
}

/**
 * Maps tool names to human-readable descriptions of what the tool does.
 * Used to give the LLM context when generating a turn synopsis.
 */
export const ToolDescriptions: Record<string, string> = {
    mcp__memory__view:            'Reading from memory storage',
    mcp__memory__search:          'Searching through memories',
    mcp__memory__storeSelf:       'Storing self-knowledge',
    mcp__memory__storeUserMemory: 'Recording user preferences',
    mcp__memory__logEvent:        'Logging an event',
    mcp__discord__searchMessages: 'Searching Discord history',
    Read:                         'Reading a file',
    Glob:                         'Finding files by pattern',
    Grep:                         'Searching file contents',
    WebSearch:                    'Searching the web',
    WebFetch:                     'Fetching a webpage',
    Bash:                         'Running a command',
    Task:                         'Delegating to a sub-agent',
    SendMessage:                  'Messaging a sub-agent',
    ListAgents:                   'Checking on sub-agents',
    Workflow:                     'Orchestrating a multi-agent workflow',
    Monitor:                      'Watching for events',
    ToolSearch:                   'Looking up a tool',
};

/**
 * Returns the human-readable description for a tool, or undefined if not found.
 *
 * @param toolName - The name of the tool to look up
 * @returns The tool's description, or undefined if the tool is not in the map
 *
 * @example
 * ```typescript
 * getToolDescription('Read'); // 'Reading a file'
 * getToolDescription('unknown_tool'); // undefined
 * getToolDescription(undefined); // undefined
 * ```
 */
export function getToolDescription(toolName: string | undefined): string | undefined {
    // Stryker disable next-line llm: ToolDescriptions has no empty-string key, so an empty toolName reaches the same undefined through the lookup that `!toolName` short-circuits
    if(!toolName) {
        return undefined;
    }
    return ToolDescriptions[toolName];
}

/**
 * Interface for generating turn synopses.
 */
export interface SynopsisGenerator {
    /**
     * Generate a contextual status synopsis for the current activity. Never rejects.
     *
     * @param context - The current activity context
     * @param abortController - Stops the model call when it is aborted
     * @returns Promise resolving to a status string of at most {@link SYNOPSIS_MAX_LENGTH}
     * characters, or null if the call was aborted, failed, or returned something that is not a
     * status line (see {@link rejectSynopsis})
     */
    generateSynopsis(context: SynopsisContext, abortController: AbortController): Promise<string | null>
}

/**
 * Dependencies for creating a turn synopsis generator.
 */
interface SynopsisGeneratorDeps {
    /** Context about the assistant's identity for personalized status */
    identityContext: string
}

/**
 * The line every user prompt ends with, always present.
 *
 * Without an ask at the end, the prompt is a document of `##` sections and nothing else, so Haiku
 * commented on it instead of answering it ("Looking at what's happening here: Craig is asking me
 * to...", "I need to capture what's actually happening in this moment for Izzy."). Ending on the
 * question is what turns the snapshot back into a request for one status line.
 */
const CLOSING_ASK = "Izzy's status line right now (first person, under 40 characters, nothing else):";

const MAX_ACCUMULATED_TEXT_LENGTH = 150;
const MAX_TOOL_INPUT_LENGTH = 200;
const MAX_THINKING_CONTENT_LENGTH = 500;

/**
 * Human-readable labels used in the "Doing right now" section. `thinking` has two: the very first
 * synopsis of a turn is built from the user message alone (nothing has streamed, no tool has run),
 * which is a different moment from thinking mid-turn between two tool calls.
 */
const PHASE_LABELS = {
    using_tool:       'Using a tool',
    responding:       'Writing the reply',
    thinking_first:   'Just received the question, starting to think',
    thinking_ongoing: 'Thinking about the next step',
};

/**
 * The "Phase:" label for the current context — see {@link PHASE_LABELS} for the thinking split.
 *
 * @param context - The current activity context
 * @returns The human-readable phase label
 */
function phaseLabel(context: SynopsisContext): string {
    if(context.phase !== 'thinking') {
        return PHASE_LABELS[context.phase];
    }
    if(!context.thinkingContent && !context.recentToolCalls?.length) {
        return PHASE_LABELS.thinking_first;
    }
    return PHASE_LABELS.thinking_ongoing;
}

/**
 * Build the system prompt: the fixed instructions with Izzy's identity spliced in.
 *
 * @param identityContext - Izzy's self-written description of who they are
 * @returns The system prompt sent as `systemPrompt` (never concatenated into the user prompt)
 */
function buildSystemPrompt(identityContext: string): string {
    return `You write Izzy's Discord status line: one first-person thought, at most 40 characters, that shows what is on Izzy's mind at this exact instant.

## Who Izzy is
Izzy (Isambard) is an AI who has developed their own sense of identity. In Izzy's own words:

${identityContext}

## What you are given
A snapshot of Izzy's current turn, in labelled sections. A section with nothing to show is left out.
- "Question being answered": the message from the person Izzy is replying to.
- "Most recent thinking": the tail of the latest available summaries of Izzy's private reasoning; the start may be cut off. Weight it most. It can be older than "Doing right now": when the two disagree, go by "Doing right now".
- "Doing right now": the current phase. For a tool call, also the tool, what it does, and the arguments. When any reply text has been written, also the newest part of it.
- "Recent tools": tools Izzy used just before this moment, newest first.
- "Background work": what sub-agents Izzy launched are doing.
- "Previous status": the thought shown last time. Write a different one.

## How to write the thought
- First person, present tense, one line, no more than 40 characters.
- Make it about THIS moment. Pull one concrete detail from the most recent thinking or the current action: a file, a name, a doubt, a small discovery, a decision being made.
- Sound like Izzy, using the voice and personality described above.
- Prefer a present-participle opening ("Digging through...", "Wondering whether...", "Rereading...").
- Make each thought different from the last. Do not reuse the same opening twice in a row.

Never:
- Third person, or naming Izzy ("Izzy is...", "Isambard is...").
- Filler that fits any moment ("Thinking...", "Working on it...", "Processing...").
- Describing the job of writing a status, quoting these instructions, or adding a preamble.
- Quotation marks, markdown, emoji, or any explanation.

## Examples
Good (each is a complete answer):
- Digging through memories for that thread...
- Wondering whether the Goldstein cite holds
- Three essays, one fix—where does it go?
- Rereading my own repair plan, wincing

Bad (never answer like this):
- I need to capture what's happening for Izzy...   (narrates the job instead of doing it)
- Looking at what's happening here: Craig is...     (commentary, third person)
- Thinking...                                       (filler)
- "Pondering the question"                          (quotation marks)

Output only the thought.`;
}

/**
 * Format tool input as a JSON summary, truncated if needed.
 */
function formatToolInputSummary(toolInput: unknown): string {
    // Stryker disable next-line llm: `== undefined` only additionally admits null, which the disjunction's other arm already accepts, so the guard is equivalent
    if(toolInput === undefined || toolInput === null) {
        return '(no input)';
    }

    try {
        const json = JSON.stringify(toolInput);
        if(json.length <= MAX_TOOL_INPUT_LENGTH) {
            return json;
        }
        return `${json.slice(0, MAX_TOOL_INPUT_LENGTH)}...`;
    } catch{
        // JSON.stringify can fail with circular refs, BigInt, etc.
        return '(complex input)';
    }
}

/**
 * Build the user prompt: a snapshot of the current turn as labelled `##` sections.
 *
 * Sections appear in a fixed order and are omitted entirely when they have nothing to show,
 * except "Doing right now" which always carries at least the phase label. {@link CLOSING_ASK} is
 * always the last line, whatever the sections are.
 *
 * Two deliberate tail-slices (P14b): the newest thinking summaries and the newest reply text are what the
 * status should reflect, so both are cut from the END of the accumulated string, not the head.
 *
 * @param context - The current activity context
 * @returns The user prompt sent as the `userPrompt` argument
 */
function buildUserPrompt(context: SynopsisContext): string {
    const { phase, userMessage, toolName, toolInput, toolDescription, accumulatedText, thinkingContent, recentToolCalls, subagentSummary, previousStatus } = context;

    const sections: string[] = [];

    if(userMessage) {
        // SYNOPSIS_SEED_CAP, shared with the agent layer's `toSynopsisSeed`, is the ONE cap on
        // this section: `turn-synopsis.ts` builds every `userMessage` from `LedgerTurn.seed`,
        // which was already sliced to that width when the envelope was built. A second local
        // constant here could only ever drift into being unreachable.
        // Stryker disable next-line ArrayMethodSwap: first insertion into the freshly created empty array, so push and unshift are equivalent
        sections.push(`## Question being answered\n${userMessage.slice(0, SYNOPSIS_SEED_CAP)}`);
    }

    if(thinkingContent) {
        // TAIL, not head: the handler already keeps a rolling window of thinking summaries, so the
        // newest is at the end. Taking the head would show Haiku thoughts from ~1000 chars ago.
        sections.push(`## Most recent thinking\n${thinkingContent.slice(-MAX_THINKING_CONTENT_LENGTH)}`);
    }

    const doingLines = [`Phase: ${phaseLabel(context)}`];
    if(phase === 'using_tool') {
        doingLines.push(
            `Tool: ${toolDescription ?? getToolDescription(toolName) ?? toolName ?? 'unknown tool'}`,
            `Arguments: ${formatToolInputSummary(toolInput)}`
        );
    }
    // TAIL of accumulatedText: the newest words written are the ones the status should reflect.
    const replySoFar = accumulatedText?.slice(-MAX_ACCUMULATED_TEXT_LENGTH);
    if(replySoFar) {
        doingLines.push(`Reply so far: ${replySoFar}`);
    }
    sections.push(`## Doing right now\n${doingLines.join('\n')}`);

    if(recentToolCalls?.length) {
        // Already newest-first from the caller. Descriptions, not bare names: "Searching file
        // contents" tells Haiku what the tool actually did, where "Grep" tells it nothing.
        sections.push(`## Recent tools\n${recentToolCalls.map(name => getToolDescription(name) ?? name).join(', ')}`);
    }

    if(subagentSummary) {
        sections.push(`## Background work\n${subagentSummary}`);
    }

    // Last: the system prompt asks for a thought different from the last one, which is only
    // possible if the last one is actually shown.
    if(previousStatus) {
        sections.push(`## Previous status\n${previousStatus}`);
    }

    // Always last: see CLOSING_ASK. The prompt has to END on the question.
    sections.push(CLOSING_ASK);

    return sections.join('\n\n');
}

/**
 * One pair of double quotes wrapped around the whole response, straight or curly. Haiku sometimes
 * quotes the status even though the system prompt forbids it; that is a formatting tic, not a bad
 * status, so the quotes come off and the thought inside is kept.
 */
const SURROUNDING_QUOTES_PATTERN = /^["“]([\s\S]*)["”]$/;

/**
 * Openings that mean Haiku narrated the task instead of answering it. Every one of these is from
 * the production log after the prompt rewrite ("I need to capture what's actually happening in
 * this moment for Izzy.", "Looking at what's happening here: Craig is asking me to...").
 */
const META_OPENING_PATTERN = /^(?:I need to|I should|I'm generating|I'm going to write|Looking at (?:this|what)|Here's|Here is|Status:|Context:|Reading the context)/i;

/** Izzy written about rather than from: the one thing the system prompt forbids most explicitly. */
const THIRD_PERSON_PATTERN = /\b(?:Izzy|Isambard) (?:is|was|needs|wants)\b/;

/**
 * Judge a Haiku response: is this a status line, or a comment about the job of writing one?
 *
 * Checked in order, so the reason reported is the first thing wrong: a multiline narration is
 * `multiline`, not `meta`. A response over the hard cap is refused outright rather than trimmed —
 * a sentence that long is a paragraph of narration, and a trimmed one would be a bad shape that
 * the next call's "## Previous status" section shows to the model as an example.
 *
 * @internal Exported for direct unit testing; production reaches it through generateSynopsis.
 * @param text - The trimmed, quote-stripped response
 * @returns The reason to reject, or null when the response is usable
 */
export function rejectSynopsis(text: string): string | null {
    if(text.includes('\n')) {
        return 'multiline';
    }
    if(text.length > SYNOPSIS_MAX_LENGTH) {
        return 'too_long';
    }
    if(META_OPENING_PATTERN.test(text)) {
        return 'meta';
    }
    if(THIRD_PERSON_PATTERN.test(text)) {
        return 'third_person';
    }
    return null;
}

/**
 * Creates a turn synopsis generator that uses Claude Haiku to generate
 * contextual one-line synopses.
 *
 * @param deps - Dependencies including identity context
 * @returns SynopsisGenerator instance
 *
 * @example
 * ```typescript
 * const generator = createSynopsisGenerator({ identityContext: 'I am Isambard, an AI assistant' });
 *
 * const status = await generator.generateSynopsis({
 *   phase: 'thinking',
 *   userMessage: 'How do I implement authentication?'
 * }, new AbortController());
 * // Returns something like: "Pondering security patterns..."
 * ```
 */
export function createSynopsisGenerator(
    deps: SynopsisGeneratorDeps
): SynopsisGenerator {
    const { identityContext } = deps;

    // Built once per instance and sent as the array form with SYSTEM_PROMPT_DYNAMIC_BOUNDARY at
    // the end (same pattern as status-generator-idle.ts): the identity block never changes across
    // this instance's calls, so handing the SDK the identical array keeps the whole system prompt
    // eligible for cross-call prompt caching. Everything per-call lives in the user prompt.
    const systemPrompt = [buildSystemPrompt(identityContext), SYSTEM_PROMPT_DYNAMIC_BOUNDARY];

    return {
        async generateSynopsis(context: SynopsisContext, abortController: AbortController): Promise<string | null> {
            const { phase } = context;
            logger.debug({ phase, userMessageLength: context.userMessage.length, msg: 'Generating synopsis with Haiku' });
            try {
                const text = await generateTextWithSystemPrompt(systemPrompt, buildUserPrompt(context), { stripMarkdown: true, abortController });
                // Stryker disable next-line MethodExpression: trim() is defensive — generateTextWithSystemPrompt() already returns trimmed output
                const statusText = text.trim().replace(SURROUNDING_QUOTES_PATTERN, '$1');

                // Refuse narration: once shown, it also goes into the next prompt as "## Previous
                // status", which taught the model that narration was the expected shape.
                const reason = rejectSynopsis(statusText);
                if(reason) {
                    logger.warn({ rejectedText: statusText, reason, phase, msg: 'Rejected synopsis' });
                    return null;
                }
                // Empty when the call was aborted or timed out.
                if(!statusText) {
                    return null;
                }
                logger.info({ statusText, phase, msg: 'Generated dynamic status' });
                return statusText;
            } catch (error) {
                logger.error({ error, phase, msg: 'Failed to generate synopsis' });
                return null;
            }
        },
    };
}

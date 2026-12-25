import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import removeMarkdown from 'remove-markdown';
import { resultFrameToError } from './session/result-frame-error';
import type { TextBlock } from './stream-extractors';
import { buildSdkEnvironment, type EnvSource } from '@/config';
import { createDeadline, type Deadline } from '@/utils';

/**
 * Process-lifetime singleton promise for the temp directory.
 * Intentionally cached: we only need one temp dir per process.
 * In tests, the first call to getTmpDir() populates this and subsequent calls
 * return the same path (so mockFsPromises.mkdtemp is only called once per test suite).
 */
let tmpDirPromise: Promise<string> | null = null;

/**
 * The empty directory that the subprocess runs in, which keeps it out of the repo and out of the
 * directory the bot was started from. It does not keep settings and CLAUDE.md away:
 * `settingSources: []` in executePrompt does. After a failure the next call tries again.
 */
function getTmpDir(): Promise<string> {
    tmpDirPromise ??= mkdtemp(path.join(tmpdir(), 'isambard-textgen-')).catch((err: unknown) => {
        tmpDirPromise = null;
        throw err;
    });
    return tmpDirPromise;
}

/**
 * Resets the cached temp directory promise.
 * Only for use in tests — allows testing the retry-on-failure behavior.
 * @internal
 */
export function resetTmpDirForTesting(): void {
    tmpDirPromise = null;
}

// Default timeout for text generation calls
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Options for text generation functions.
 */
interface TextGeneratorOptions {
    /**
     * If true, strips markdown formatting from the result.
     * Useful for Discord status text that shouldn't contain markdown.
     * @default false
     */
    stripMarkdown?:   boolean
    /**
     * Model to use for text generation.
     * @default 'haiku'
     */
    model?:           string
    /**
     * Fallback model to use when primary model is unavailable (rate limit, overload, 5xx).
     * When provided, the SDK automatically falls back to this model on errors.
     */
    fallbackModel?:   string
    /**
     * AbortController for cancellation. When aborted, the query stops and returns empty string.
     */
    abortController?: AbortController
    /**
     * Hard timeout in milliseconds. Defaults to 15000 (15s). Set to 0 to disable.
     */
    timeoutMs?:       number
    /**
     * Optional system prompt to pass to the query as a separate option.
     * When provided, passed directly to the SDK's systemPrompt option.
     * Accepts a string or a string array (with optional SYSTEM_PROMPT_DYNAMIC_BOUNDARY
     * sentinel element) for cross-session prompt caching.
     */
    systemPrompt?:    string | string[]
    /**
     * Short call-site label (e.g. `'idle-status'`) included in the warning logged whenever a
     * generation produces no text. Purely diagnostic — never sent to the model.
     */
    label?:           string
    /** Environment after startup has configured SDK routing; defaults to the host environment. */
    envSource?:       EnvSource
}
/**
 * Extracts accumulated text from a query assistant event.
 */
function extractTextFromEvent(event: SDKMessage): string {
    if(event.type !== 'assistant') {
        return '';
    }
    const textBlocks = event.message.content.filter((block): block is TextBlock => block.type === 'text');
    return textBlocks.map(block => block.text).join('');
}

/**
 * Builds an internal AbortController wired to the caller's signal and a timeout.
 * We never mutate the caller's controller — all abort sources are forwarded to our own.
 */
function buildAbortController(options?: TextGeneratorOptions): { controller: AbortController, cleanup: () => void } {
    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const sources: AbortSignal[] = [];
    const forwardAbort = (): void => controller.abort();

    // Wire caller's abort signal to our internal controller (never mutate caller's)
    if(options?.abortController) {
        if(options.abortController.signal.aborted) {
            controller.abort(); // Already aborted — short-circuit
        } else {
            // The caller's signal is one-shot; cleanup also removes the listener on completion.
            options.abortController.signal.addEventListener('abort', forwardAbort);
            // Stryker disable next-line ArrayMethodSwap: sources is used only to remove the same listener from every signal; cleanup order is unobservable.
            sources.push(options.abortController.signal);
        }
    }

    // Wire a cancellable deadline to our internal controller; cleanup stands it down so no timer outlives the call
    let deadline: Deadline | undefined;
    if(timeoutMs > 0) {
        deadline = createDeadline(timeoutMs);
        deadline.signal.addEventListener('abort', forwardAbort);
        // Stryker disable next-line ArrayMethodSwap: sources is used only to remove the same listener from every signal; cleanup order is unobservable.
        sources.push(deadline.signal);
    }

    return {
        controller,
        cleanup: () => {
            for(const source of sources) {
                source.removeEventListener('abort', forwardAbort);
            }
            deadline?.clear();
        },
    };
}

/**
 * Whether the caller or our own deadline ended this call; {@link buildAbortController} has no other
 * abort source.
 */
function abortReason(callerSignal: AbortSignal | undefined): string {
    return callerSignal?.aborted ? 'aborted' : 'timeout';
}

/**
 * Logs that a generation produced nothing. Callers take `''` as "no text this time", so without this
 * line nothing would show that the call failed.
 *
 * @param reason - `'timeout'`, `'aborted'`, or the SDK result subtype that was not `'success'`
 */
function warnEmptyResult(reason: string | undefined, startedAt: number, options?: TextGeneratorOptions): void {
    // A caller cancellation is routine — the dynamic status generator aborts an in-flight call on
    // every phase change (cancel-and-replace) — so it is recorded at debug, not warn.
    const log = reason === 'aborted' ? logger.debug.bind(logger) : logger.warn.bind(logger);
    log({
        reason,
        elapsedMs: Date.now() - startedAt,
        label:     options?.label,
        msg:       'Text generation produced no text',
    });
}

/**
 * Shared implementation: calls the V1 SDK query(), and extracts text.
 *
 * @param prompt - The fully-assembled prompt string to send to the LLM
 * @param options - Optional configuration
 * @returns Generated text, trimmed of whitespace, or empty string on abort or a non-success result
 * @throws The SDK's error when the query throws or its result is flagged `is_error` (e.g. not logged in)
 */
// eslint-disable-next-line complexity -- fallbackModel passthrough adds one optional-chaining branch; the function handles multiple necessary abort/error/success paths that cannot be simplified further
async function executePrompt(
    prompt: string,
    options?: TextGeneratorOptions
): Promise<string> {
    const { controller, cleanup } = buildAbortController(options);
    const callerSignal = options?.abortController?.signal;
    const startedAt = Date.now();

    try {
        let resultText = '';
        let successResult: string | undefined;
        const tmpDir = await getTmpDir();

        const events = query({
            prompt,
            options: {
                model:           options?.model ?? 'haiku',
                fallbackModel:   options?.fallbackModel,
                executable:      'bun',
                env:             buildSdkEnvironment('text', options?.envSource),
                cwd:             tmpDir,
                persistSession:  false,
                // The SDK loads every settings source when this is omitted; [] skips the user, project and local settings files (and the CLAUDE.md files they gate), so their plugins, hooks, MCP servers and instructions stay out of these one-turn calls. Managed (admin) policy settings still apply. `tools: []` alone does not keep out MCP tools from user settings.
                settingSources:  [],
                tools:           [],
                thinking:        { type: 'disabled' },
                effort:          'low',
                maxTurns:        1,
                abortController: controller,
                ...(options?.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
            },
        });
        for await (const event of events) {
            resultText += extractTextFromEvent(event);
            if(event.type === 'result') {
                if(event.subtype !== 'success') {
                    warnEmptyResult(event.subtype, startedAt, options);
                    return ''; // Non-success result — discard any partial text
                }
                if(event.is_error) {
                    throw resultFrameToError(event); // The text is an error message (e.g. "Not logged in"), not generated text
                }
                // Capture canonical result text as fallback in case no assistant events were streamed
                successResult = event.result;
                break; // Success — return accumulated text below
            }
        }

        // Guard: if aborted during iteration, discard result
        if(controller.signal.aborted) {
            warnEmptyResult(abortReason(callerSignal), startedAt, options);
            return '';
        }

        // Use successResult as fallback if no assistant events were streamed
        let text = (resultText.length > 0 ? resultText : (successResult ?? '')).trim();
        if(options?.stripMarkdown) {
            text = removeMarkdown(text).trim();
        }
        return text;
    } catch (error) {
        // If aborted (by timeout or caller), return empty string
        if(controller.signal.aborted) {
            warnEmptyResult(abortReason(callerSignal), startedAt, options);
            return '';
        }
        throw error;
    } finally {
        cleanup();
    }
}

/**
 * One model call with a small model and without tools, for short texts. It goes through the Agent SDK,
 * so that it uses the Claude subscription.
 *
 * @returns Generated text, trimmed of whitespace, or empty string on abort or a non-success result
 * @throws The SDK's error when the query throws or its result is flagged `is_error`
 */
export async function generateText(
    prompt: string,
    options?: TextGeneratorOptions
): Promise<string> {
    return executePrompt(prompt, options);
}

/**
 * {@link generateText} with a separate system prompt.
 *
 * @param systemPrompt - An array, with an optional SYSTEM_PROMPT_DYNAMIC_BOUNDARY element, lets the
 *   SDK cache the prompt across sessions
 * @returns Generated text, trimmed of whitespace, or empty string on abort or a non-success result
 * @throws The SDK's error when the query throws or its result is flagged `is_error`
 */
export async function generateTextWithSystemPrompt(
    systemPrompt: string | string[],
    userPrompt: string,
    options?: TextGeneratorOptions
): Promise<string> {
    return executePrompt(userPrompt, { ...options, systemPrompt });
}

/**
 * Turn synopsis stream handler test suite (session core, #39).
 *
 * Tests the handler that starts the model calls of one turn and publishes `turn_synopsis` events.
 * Imports nothing from Discord.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import type { SynopsisContext, SynopsisGenerator } from '@/agent/session/synopsis-generator';
import { createSynopsisStreamHandler, SYNOPSIS_INTERVAL_MS, type CreateSynopsisStreamHandlerDeps, type SynopsisHistory, type SynopsisStreamHandler } from '@/agent/session/synopsis-stream-handler';
import type { AgentStreamEvent } from '@/agent/types';

// Helper to wait for async promises to settle.
// Three rounds drain the full async chain of a synopsis dispatch:
// outer synopsis IIFE → await generateSynopsis continuation → ledger sink dispatch.
const flushPromises = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
};

/** When a turn opens, and when the last call of an earlier turn started. */
const CLOCK_START = 1_757_000_000_000;
/** When the first event that {@link openHandler} passes on arrives. */
const AT = new Date(CLOCK_START + SYNOPSIS_INTERVAL_MS);

const respond = { type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent;
const useTool = { type: 'tool_progress', tool_name: 'Read' } as unknown as AgentStreamEvent;

describe('createSynopsisStreamHandler', () => {
    let mockGenerator: SynopsisGenerator;
    let sink: { dispatch: ReturnType<typeof mock> };
    let clock: FakeClock;
    let history: SynopsisHistory;
    let baseDeps: CreateSynopsisStreamHandlerDeps;

    /** A handler whose every event comes late enough after the one before it that a call may start. */
    function openHandler(deps: CreateSynopsisStreamHandlerDeps): SynopsisStreamHandler {
        const handler = createSynopsisStreamHandler(deps);
        return {
            onStreamEvent: (event) => {
                clock.advance(SYNOPSIS_INTERVAL_MS);
                handler.onStreamEvent(event);
            },
            complete: handler.complete,
        };
    }

    beforeEach(() => {
        mockGenerator = {
            generateSynopsis: mock(async () => 'Generated synopsis'),
        };
        sink = { dispatch: mock(() => undefined) };
        clock = new FakeClock(CLOCK_START);
        // Too recent for a call when the turn opens, so that only the stream events start one.
        history = { lastStartAt: CLOCK_START };
        baseDeps = {
            turnId:      'turn-1',
            sink,
            history,
            // Read at each call, because some tests replace the mock.
            generator:   { generateSynopsis: (context, abortController) => mockGenerator.generateSynopsis(context, abortController) },
            clock,
            userMessage: 'Test message',
        };
    });

    it('dispatches exactly turn_synopsis { turnId, text, at: clock.now() } after a resolved synopsis (using_tool)', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(sink.dispatch.mock.calls).toEqual([[{ type: 'turn_synopsis', turnId: 'turn-1', text: 'Generated synopsis', at: AT }]]);
        expect(Object.keys(sink.dispatch.mock.calls[0]?.[0] as object)).toEqual(['type', 'turnId', 'text', 'at']);
    });

    it('does not re-generate a using_tool synopsis when the same tool name repeats consecutively', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        const toolEvent = {
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent;

        onStreamEvent(toolEvent);
        await flushPromises();
        onStreamEvent(toolEvent);
        await flushPromises();

        const toolGenerations = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls
            .filter(call => (call[0] as { phase: string }).phase === 'using_tool');
        expect(toolGenerations).toHaveLength(1);
    });

    it('returns a repeated tool frame to thinking without generating a second tool synopsis', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        const toolEvent = {
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent;

        onStreamEvent(toolEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent(toolEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'thinking', recentToolCalls: ['Read'],
        }), expect.any(AbortController));
    });

    it('generates the same tool again after an intervening responding phase', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        const toolEvent = {
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent;
        onStreamEvent(toolEvent);
        await flushPromises();
        onStreamEvent({ type: 'assistant', delta: { text: 'intermediate answer' } } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent(toolEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ phase: 'using_tool', toolName: 'Read' }), expect.any(AbortController));
    });

    it('passes a redacted tool input to the generated tool synopsis', () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: { file_path: '/tmp/a.txt' } }] },
        } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'using_tool', toolInput: { file_path: '/tmp/a.txt' },
        }), expect.any(AbortController));
    });

    it('redacts a sensitive key in the tool input stored for the tool synopsis', () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { apiKey: 'sk-live-abcdef', command: 'ls' } }] },
        } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'using_tool', toolInput: { apiKey: '[REDACTED]', command: 'ls' },
        }), expect.any(AbortController));
    });

    it('dispatches a turn_synopsis for a responding transition', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(sink.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_synopsis', text: 'Generated synopsis' }));
    });

    it('does not accumulate an empty assistant frame as response text', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant' } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({ type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            accumulatedText: 'Hello', phase: 'responding',
        }), expect.any(AbortController));
    });

    it('never dispatches anything but a turn_synopsis event', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type:    'assistant',
            message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        onStreamEvent({ type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent);
        onStreamEvent({ type: 'result' } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(sink.dispatch.mock.calls.length).toBeGreaterThan(0);
        for(const call of sink.dispatch.mock.calls) {
            expect((call[0] as { type: string }).type).toBe('turn_synopsis');
        }
    });

    it('a first thinking transition with no context to generate from starts no call', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        // No delta.text and no prior thinking content/tool history: newPhase 'thinking', nothing to regenerate from.
        onStreamEvent({ type: 'assistant' } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(history.lastStartAt).toBe(CLOCK_START);
        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
        expect(sink.dispatch).not.toHaveBeenCalled();
    });

    it('dispatches a turn_synopsis for a task_progress event with a summary, generated for the current (responding) phase', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        onStreamEvent({ type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent);
        await flushPromises();
        sink.dispatch.mockClear();

        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: 'task-1', summary: 'still working',
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'responding', subagentSummary: 'still working' }), expect.any(AbortController));
        expect(sink.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_synopsis', text: 'Generated synopsis' }));
    });

    it('does not regenerate for a repeated task_progress summary on the same task', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: 'task-1', summary: 'same summary',
        } as unknown as AgentStreamEvent);
        await flushPromises();
        sink.dispatch.mockClear();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: 'task-1', summary: 'same summary',
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
        expect(sink.dispatch).not.toHaveBeenCalled();
    });

    it('does not dispatch anything for a result event', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'result' } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(sink.dispatch).not.toHaveBeenCalled();
    });

    it('caps recentToolCalls at MAX_RECENT_TOOLS (3), dropping the oldest', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        // Each transition captures `recentToolCalls` BEFORE unshifting the current tool, so the
        // ring-buffer cap (the `.pop()` after a 4th tool pushes it past MAX_RECENT_TOOLS) is only
        // observable on the NEXT (5th) transition's capture, once the internal array has already
        // been trimmed back down.
        for(const toolName of ['Tool1', 'Tool2', 'Tool3', 'Tool4', 'Tool5']) {
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: `id-${toolName}`, name: toolName, input: {} }] },
            } as unknown as AgentStreamEvent);
        }
        await flushPromises();

        const lastCallArgs = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls.at(-1)?.[0] as { recentToolCalls?: string[] };
        expect(lastCallArgs.recentToolCalls).toEqual(['Tool4', 'Tool3', 'Tool2']);
    });

    it('regenerates a fresh thinking synopsis once tool history exists', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        await flushPromises();
        sink.dispatch.mockClear();

        // No delta text, no accumulated thinking content — but tool history now exists, so this
        // must take the regeneration branch.
        onStreamEvent({ type: 'assistant', message: { content: [] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'thinking', recentToolCalls: ['Read'], thinkingContent: undefined,
        }), expect.any(AbortController));
        expect(sink.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_synopsis', text: 'Generated synopsis' }));
    });

    it('a thinking transition with accumulated thinking content but no tool history still generates', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'weighing options' }] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({
            phase: 'thinking', userMessage: 'Test message', thinkingContent: 'weighing options', recentToolCalls: [], subagentSummary: undefined,
        }, expect.any(AbortController));
        expect(sink.dispatch).toHaveBeenCalledTimes(1);
    });

    it.each(['  ', '\n\t ', ' \r\n '])('whitespace-only thinking content %j is no context: a thinking transition with no tool history starts no call', async (thinking) => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking }] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(history.lastStartAt).toBe(CLOCK_START);
        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
        expect(sink.dispatch).not.toHaveBeenCalled();
    });

    it('thinking content with a non-whitespace character amid whitespace still generates', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: ' \n x \t' }] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({
            phase: 'thinking', userMessage: 'Test message', thinkingContent: ' \n x \t', recentToolCalls: [], subagentSummary: undefined,
        }, expect.any(AbortController));
        expect(sink.dispatch).toHaveBeenCalledTimes(1);
    });

    describe('a blank thinking frame leaves the thinking transition pending', () => {
        const thinkingFrame = (thinking: string): AgentStreamEvent =>
            ({ type: 'assistant', message: { content: [{ type: 'thinking', thinking }] } }) as unknown as AgentStreamEvent;
        const textFrame = (text: string): AgentStreamEvent =>
            ({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) as unknown as AgentStreamEvent;
        const toolFrame = (name: string): AgentStreamEvent =>
            ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `id-${name}`, name, input: {} }] } }) as unknown as AgentStreamEvent;
        const generationsOf = (phase: string): unknown[][] =>
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls.filter(call => (call[0] as { phase: string }).phase === phase);

        it('blank then real text in the same phase generates exactly once, carrying the thinking text', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame('  '));
            await flushPromises();
            expect(history.lastStartAt).toBe(CLOCK_START);
            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();

            onStreamEvent(thinkingFrame('weighing options'));
            await flushPromises();

            // The blank frame's whitespace is part of the accumulated thinking text, passed through verbatim.
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({
                phase: 'thinking', userMessage: 'Test message', thinkingContent: '  weighing options', recentToolCalls: [], subagentSummary: undefined,
            }, expect.any(AbortController));
            expect(sink.dispatch).toHaveBeenCalledTimes(1);
        });

        it('blank, blank, then real text generates exactly once with the real text', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame(' '));
            onStreamEvent(thinkingFrame('\n'));
            await flushPromises();
            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
            expect(history.lastStartAt).toBe(CLOCK_START);

            onStreamEvent(thinkingFrame('x'));
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ phase: 'thinking', thinkingContent: ' \nx' }), expect.any(AbortController));
        });

        it('real text first, then more frames in the same phase, still generates once', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame('first thought'));
            onStreamEvent(thinkingFrame('second thought'));
            onStreamEvent(thinkingFrame('   '));
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ thinkingContent: 'first thought' }), expect.any(AbortController));
        });

        it('a refusal because of the interval settles the transition: later frames in the phase do not ask again', () => {
            const { onStreamEvent } = createSynopsisStreamHandler(baseDeps);

            onStreamEvent(thinkingFrame('first thought'));
            clock.advance(SYNOPSIS_INTERVAL_MS);
            onStreamEvent(thinkingFrame('second thought'));

            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
        });

        it('a settled thinking phase followed by a response does not generate a second thinking synopsis', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame('real thought'));
            onStreamEvent(textFrame('Here is the answer'));
            await flushPromises();

            expect(generationsOf('thinking')).toHaveLength(1);
            expect(generationsOf('responding')).toHaveLength(1);
        });

        it('blank thinking followed by a response generates only the responding synopsis, never a stale thinking one', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame('  '));
            onStreamEvent(textFrame('Here is the answer'));
            await flushPromises();
            // A new thinking phase after the reply starts blank, with no thinking text of its own.
            onStreamEvent(thinkingFrame('\t'));
            await flushPromises();

            expect(generationsOf('thinking')).toHaveLength(0);
            expect(generationsOf('responding')).toHaveLength(1);
        });

        it('blank thinking followed by a tool call generates only the tool synopsis; back in thinking, the tool history is usable context so the first frame generates once', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(thinkingFrame(' '));
            onStreamEvent(toolFrame('Read'));
            await flushPromises();

            expect(generationsOf('thinking')).toHaveLength(0);
            expect(generationsOf('using_tool')).toHaveLength(1);

            // Back to thinking after the tool: tool history makes even a blank first frame usable, and
            // the later real-text frame in the same phase does not generate again.
            onStreamEvent(thinkingFrame('\t'));
            onStreamEvent(thinkingFrame('after the tool'));
            await flushPromises();

            expect(generationsOf('thinking')).toHaveLength(1);
            expect(generationsOf('thinking')[0]?.[0]).toEqual({
                phase: 'thinking', userMessage: 'Test message', thinkingContent: ' \t', recentToolCalls: ['Read'], previousStatus: 'Generated synopsis',
            });
        });
    });

    it('whitespace-only thinking content does not suppress regeneration once tool history exists', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '  ' }] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ phase: 'thinking', recentToolCalls: ['Read'] }), expect.any(AbortController));
    });

    it('lists the recent tool calls most recent first when a thinking transition regenerates', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        for(const toolName of ['Read', 'Bash']) {
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: `id-${toolName}`, name: toolName, input: {} }] },
            } as unknown as AgentStreamEvent);
        }
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({ type: 'assistant', message: { content: [] } } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ phase: 'thinking', recentToolCalls: ['Bash', 'Read'] }), expect.any(AbortController));
    });

    it('caps accumulated thinking content at 1500 chars, keeping the most recent tail', () => {
        const capturedUpdates: string[] = [];
        const { onStreamEvent } = openHandler({
            ...baseDeps,
            onThinkingContentUpdate: (content) => {
                capturedUpdates.push(content);
            },
        });

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'a'.repeat(100) }] },
        } as unknown as AgentStreamEvent);
        // 100 + 1600 = 1700 accumulated chars; the last 1500 fall entirely within the 'z' block
        // (which starts at offset 100), so a correct `.slice(-1500)` drops every 'a'.
        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'z'.repeat(1600) }] },
        } as unknown as AgentStreamEvent);

        const last = capturedUpdates.at(-1)!;
        expect(last).toHaveLength(1500);
        expect(last).toBe('z'.repeat(1500));
    });

    it('passes accumulated thinking content to mid-turn thinking synopsis generation', () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'checking the evidence' }] },
        } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
            phase: 'thinking', thinkingContent: 'checking the evidence',
        }), expect.any(AbortController));
    });

    it('ignores a thinking-shaped property on non-thinking content blocks', () => {
        const onThinkingContentUpdate = mock(() => undefined);
        const { onStreamEvent } = openHandler({ ...baseDeps, onThinkingContentUpdate });

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'text', thinking: 'not model thinking', text: 'reply' }] },
        } as unknown as AgentStreamEvent);

        expect(onThinkingContentUpdate).not.toHaveBeenCalled();
    });

    it('dispatches a turn_synopsis for a tool_progress event, falling back to "unknown" when tool_name is absent', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'tool_progress' } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'unknown' }), expect.any(AbortController));
        expect(sink.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_synopsis', text: 'Generated synopsis' }));
    });

    it('a result frame clears the per-task summary dedupe map, so the same summary regenerates on the next turn', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        const progress = {
            type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'still working',
        } as unknown as AgentStreamEvent;

        onStreamEvent(progress);
        await flushPromises();
        expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);

        // Without the result case's `lastSummaryByTask.clear()`, the identical summary below
        // dedupes against the first one and never regenerates.
        onStreamEvent({ type: 'result' } as unknown as AgentStreamEvent);
        onStreamEvent(progress);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(2);
    });

    it('a result frame drops the latest sub-agent summary so a later tool synopsis does not carry it', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'sub-agent said this',
        } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({ type: 'result' } as unknown as AgentStreamEvent);
        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ subagentSummary: undefined }), expect.any(AbortController));
    });

    it('accumulates response text across frames, so a later synopsis carries it', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'assistant', delta: { text: 'part one ' } } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({
            type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ accumulatedText: 'part one ' }), expect.any(AbortController));
    });

    it('does not generate another responding synopsis for a second frame in the same phase', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        onStreamEvent({ type: 'assistant', delta: { text: 'part one ' } } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({ type: 'assistant', delta: { text: 'part two' } } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
    });

    it('ignores summaries on system events that are not task progress', () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({ type: 'system', subtype: 'init', summary: 'not progress' } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
    });

    it('generates task progress in thinking phase with accumulated thinking and tool history', async () => {
        const { onStreamEvent } = openHandler(baseDeps);
        onStreamEvent({
            type:    'assistant', message: { content: [
                { type: 'thinking', thinking: 'working it out' },
                { type: 'tool_use', id: 'tool1', name: 'Read', input: {} },
            ] },
        } as unknown as AgentStreamEvent);
        await flushPromises();
        onStreamEvent({ type: 'assistant', message: { content: [] } } as unknown as AgentStreamEvent);
        await flushPromises();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: 'task-1', summary: 'still working',
        } as unknown as AgentStreamEvent);

        expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({
            phase:           'thinking',
            userMessage:     'Test message',
            subagentSummary: 'still working',
            thinkingContent: 'working it out',
            recentToolCalls: ['Read'],
            previousStatus:  'Generated synopsis',
        }, expect.any(AbortController));
    });

    it('dedupes a task_progress with no task_id against one with an explicit empty-string task_id (pins the "" fallback)', async () => {
        const { onStreamEvent } = openHandler(baseDeps);

        onStreamEvent({
            type: 'system', subtype: 'task_progress', summary: 'no task id here',
        } as unknown as AgentStreamEvent);
        await flushPromises();
        sink.dispatch.mockClear();
        (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

        // Same summary, this time with an EXPLICIT task_id of '' — only dedupes against the
        // first event if the missing-task_id fallback is truly the empty string, not some other
        // sentinel value.
        onStreamEvent({
            type: 'system', subtype: 'task_progress', task_id: '', summary: 'no task id here',
        } as unknown as AgentStreamEvent);
        await flushPromises();

        expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
        expect(sink.dispatch).not.toHaveBeenCalled();
    });

    describe('the model calls of a turn', () => {
        /** Lets every call wait until its answer is given, and records the controller of each. */
        function holdAnswers(): { answer: (text: string | null) => void, signal: AbortSignal }[] {
            const calls: { answer: (text: string | null) => void, signal: AbortSignal }[] = [];
            mockGenerator.generateSynopsis = mock((_context: SynopsisContext, abortController: AbortController) => new Promise<string | null>((resolve) => {
                calls.push({ answer: resolve, signal: abortController.signal });
            }));
            return calls;
        }

        it('a turn with a message starts a call at once, and dispatches the synopsis without any stream event', async () => {
            history.lastStartAt = Number.NEGATIVE_INFINITY;

            createSynopsisStreamHandler(baseDeps);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({ phase: 'thinking', userMessage: 'Test message' }, expect.any(AbortController));
            expect(sink.dispatch.mock.calls).toEqual([[{ type: 'turn_synopsis', turnId: 'turn-1', text: 'Generated synopsis', at: new Date(CLOCK_START) }]]);
            expect(history).toEqual({ lastStartAt: CLOCK_START, previousStatus: 'Generated synopsis' });
        });

        it('a turn without a message waits for a stream event', async () => {
            history.lastStartAt = Number.NEGATIVE_INFINITY;

            const { onStreamEvent } = createSynopsisStreamHandler({ ...baseDeps, userMessage: '' });
            await flushPromises();
            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();

            onStreamEvent(respond);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith({ phase: 'responding', userMessage: '', accumulatedText: 'Hello' }, expect.any(AbortController));
        });

        it('starts no call within 12 s of the last start, which may be that of an earlier turn, and a refusal does not move that time', () => {
            clock.advance(11_999);
            const { onStreamEvent } = createSynopsisStreamHandler(baseDeps);
            onStreamEvent(respond);
            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
            expect(history.lastStartAt).toBe(CLOCK_START);

            clock.advance(1);
            onStreamEvent(useTool);
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledTimes(1);
            expect(history.lastStartAt).toBe(CLOCK_START + 12_000);
        });

        it('stops a call that is still under way when it starts the next, and drops its late answer', async () => {
            const calls = holdAnswers();
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(respond);
            expect(calls[0].signal.aborted).toBe(false);
            onStreamEvent(useTool);
            expect(calls.map(call => call.signal.aborted)).toEqual([true, false]);

            calls[1].answer('second');
            calls[0].answer('first');
            await flushPromises();
            expect(sink.dispatch.mock.calls).toEqual([[expect.objectContaining({ text: 'second' })]]);
            expect(history.previousStatus).toBe('second');
        });

        it('complete() stops the call under way, and its late answer is neither dispatched nor remembered', async () => {
            const calls = holdAnswers();
            const { onStreamEvent, complete } = openHandler(baseDeps);
            onStreamEvent(respond);

            complete();
            expect(calls[0].signal.aborted).toBe(true);
            calls[0].answer('Too late');
            await flushPromises();

            expect(sink.dispatch).not.toHaveBeenCalled();
            expect(history.previousStatus).toBeUndefined();
        });

        it('complete() has nothing to stop in a turn without a call', () => {
            const { complete } = openHandler(baseDeps);

            expect(complete).not.toThrow();
        });

        it('shows the last dispatched synopsis to the next call, past a call that gave none', async () => {
            const calls = holdAnswers();
            history.previousStatus = 'from the turn before';
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent(respond);
            calls[0].answer('first');
            await flushPromises();
            onStreamEvent(useTool);
            calls[1].answer(null);
            await flushPromises();
            onStreamEvent(respond);

            expect((mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls.map(([context]) => (context as SynopsisContext).previousStatus))
                    .toEqual(['from the turn before', 'first', 'first']);
            expect(sink.dispatch).toHaveBeenCalledTimes(1);
        });
    });

    describe('complete assistant text frames are responding, not thinking', () => {
        // Defect 2: `delta` only exists on PARTIAL stream events, so a complete assistant message
        // carrying a text block registered as a thinking transition (mirrors phaseFromAssistant in
        // src/agent/session/activity-phase.ts, which already gets this right for the ledger).
        it('classifies a complete message with a non-empty text block as responding, accumulating that text', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: 'Here is the answer' }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase:           'responding',
                accumulatedText: 'Here is the answer',
            }), expect.any(AbortController));
            expect(sink.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_synopsis', text: 'Generated synopsis' }));
        });

        it('does not carry a redundant responseFragment on the responding context', async () => {
            // The handler appends the text to accumulatedText BEFORE building the context, so a
            // separate fragment field would only duplicate its tail.
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: 'Here is the answer' }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            const args = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls.at(-1)?.[0] as Record<string, unknown>;
            expect(args).not.toHaveProperty('responseFragment');
        });

        it('prefers a real text block over an empty delta (an empty delta must not mask it)', async () => {
            // `??` would have taken the empty-string delta and classified the frame as thinking.
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type:    'assistant',
                delta:   { text: '' },
                message: { content: [{ type: 'text', text: 'Real answer' }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase:           'responding',
                accumulatedText: 'Real answer',
            }), expect.any(AbortController));
        });

        it('concatenates every non-empty text block of a frame, in order', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type:    'assistant',
                message: {
                    content: [
                        { type: 'text', text: 'First half. ' },
                        { type: 'text', text: 'Second half.' },
                    ],
                },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase:           'responding',
                accumulatedText: 'First half. Second half.',
            }), expect.any(AbortController));
        });

        it('accumulates complete-frame text into accumulatedText, keeping the 200-char tail', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: 'a'.repeat(150) }] },
            } as unknown as AgentStreamEvent);
            // Already responding, so this frame dispatches nothing — it only accumulates.
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: 'b'.repeat(100) }] },
            } as unknown as AgentStreamEvent);
            // A tool transition captures the accumulated text as it stands.
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            const args = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls.at(-1)?.[0] as { accumulatedText?: string };
            expect(args.accumulatedText).toBe('a'.repeat(100) + 'b'.repeat(100));
        });

        it('takes the reply text from the block whose own type is text, not from any block carrying a text field', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type:    'assistant',
                message: {
                    content: [
                        // A non-text block that happens to carry a `text` property must be ignored:
                        // the block TYPE decides, not the mere presence of the field.
                        { type: 'thinking', thinking: 'pondering', text: 'not the reply' },
                        { type: 'text', text: 'Real answer' },
                    ],
                },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'responding', accumulatedText: 'Real answer',
            }), expect.any(AbortController));
        });

        it('does not append anything to accumulatedText for a frame with no response text', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            // A content-less (thinking) frame carries no response text at all.
            onStreamEvent({ type: 'assistant' } as unknown as AgentStreamEvent);
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'responding', accumulatedText: 'Hello',
            }), expect.any(AbortController));
        });

        it('still treats a text block with empty text as thinking (a context-less thinking transition generates nothing; responding would)', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'text', text: '' }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(mockGenerator.generateSynopsis).not.toHaveBeenCalled();
            // …and it WAS a thinking transition: a following responding frame is a phase change.
            onStreamEvent({ type: 'assistant', delta: { text: 'Hi' } } as unknown as AgentStreamEvent);
            await flushPromises();
            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({ phase: 'responding' }), expect.any(AbortController));
        });
    });

    describe('dropped guards and unobservable-fallback coverage', () => {
        it('passes accumulatedText: undefined (not empty string) to a using_tool synopsis when no prior response text has accumulated', () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'using_tool', accumulatedText: undefined,
            }), expect.any(AbortController));
        });

        it('carries the latest sub-agent summary into a using_tool synopsis without an intervening result', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'sub-agent said this',
            } as unknown as AgentStreamEvent);
            await flushPromises();
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'using_tool', subagentSummary: 'sub-agent said this',
            }), expect.any(AbortController));
        });

        it('carries the latest sub-agent summary into a responding synopsis without an intervening result', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'sub-agent said this',
            } as unknown as AgentStreamEvent);
            await flushPromises();
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

            onStreamEvent({ type: 'assistant', delta: { text: 'Hello' } } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'responding', subagentSummary: 'sub-agent said this',
            }), expect.any(AbortController));
        });

        it('captures an isolated snapshot of recentToolCalls for mid-turn thinking regeneration, unaffected by a later tool call', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

            onStreamEvent({ type: 'assistant', message: { content: [] } } as unknown as AgentStreamEvent);
            const thinkingCallArgs = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls[0][0] as { recentToolCalls?: string[] };

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool2', name: 'Bash', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(thinkingCallArgs.recentToolCalls).toEqual(['Read']);
        });

        it('carries the latest sub-agent summary into a mid-turn thinking regeneration synopsis', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'sub-agent said this',
            } as unknown as AgentStreamEvent);
            await flushPromises();
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

            onStreamEvent({ type: 'assistant', message: { content: [] } } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'thinking', subagentSummary: 'sub-agent said this',
            }), expect.any(AbortController));
        });

        it('concatenates accumulated thinking content across multiple thinking blocks instead of overwriting it', () => {
            const capturedUpdates: string[] = [];
            const { onStreamEvent } = openHandler({
                ...baseDeps,
                onThinkingContentUpdate: (content) => {
                    capturedUpdates.push(content);
                },
            });

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'first part ' }] },
            } as unknown as AgentStreamEvent);
            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'second part' }] },
            } as unknown as AgentStreamEvent);

            expect(capturedUpdates.at(-1)).toBe('first part second part');
        });

        it('accumulates a text block by its own .text field even when a stray .thinking property is also present', () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type:    'assistant',
                message: { content: [{ type: 'text', text: 'the real reply', thinking: 'stray field' }] },
            } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                phase: 'responding', accumulatedText: 'the real reply',
            }), expect.any(AbortController));
        });

        it('passes thinkingContent: undefined (not empty string) to a task_progress synopsis with no accumulated thinking yet', () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'still working',
            } as unknown as AgentStreamEvent);

            expect(mockGenerator.generateSynopsis).toHaveBeenCalledWith(expect.objectContaining({
                thinkingContent: undefined,
            }), expect.any(AbortController));
        });

        it('captures an isolated snapshot of recentToolCalls in a task_progress synopsis, unaffected by a later tool call', async () => {
            const { onStreamEvent } = openHandler(baseDeps);

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool1', name: 'Read', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();
            (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mockClear();

            onStreamEvent({
                type: 'system', subtype: 'task_progress', task_id: 't1', summary: 'still working',
            } as unknown as AgentStreamEvent);
            const taskProgressArgs = (mockGenerator.generateSynopsis as ReturnType<typeof mock>).mock.calls[0][0] as { recentToolCalls?: string[] };

            onStreamEvent({
                type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool2', name: 'Bash', input: {} }] },
            } as unknown as AgentStreamEvent);
            await flushPromises();

            expect(taskProgressArgs.recentToolCalls).toEqual(['Read']);
        });
    });
});

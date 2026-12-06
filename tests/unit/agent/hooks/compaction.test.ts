import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { HookCallback, PostCompactHookInput, PreCompactHookInput } from '@anthropic-ai/claude-agent-sdk';
import { createCompactionHooks, type CompactionSink } from '../../../../src/agent/hooks/compaction';
import { mockLogger } from '../../../setup';

const makeSignal = (): AbortSignal => new AbortController().signal;

const BASE_HOOK_FIELDS = {
    session_id:      'sess-compact-1',
    transcript_path: '/tmp/transcript',
    cwd:             '/tmp',
};

function makeMockSink(): {
    onCompactionStart: ReturnType<typeof mock>
    onCompactionEnd:   ReturnType<typeof mock>
} & CompactionSink {
    return {
        onCompactionStart: mock((_trigger?: 'manual' | 'auto') => undefined),
        onCompactionEnd:   mock((_summary: string) => undefined),
    };
}

function getHook(hooks: ReturnType<typeof createCompactionHooks>, event: 'PreCompact' | 'PostCompact'): HookCallback {
    const matchers = hooks[event];
    if(!matchers?.[0]?.hooks[0]) {
        throw new Error(`No hook found for ${event}`);
    }
    return matchers[0].hooks[0];
}

describe('createCompactionHooks', () => {
    let sink: ReturnType<typeof makeMockSink>;

    beforeEach(() => {
        mockLogger.info.mockClear();
        sink = makeMockSink();
    });

    describe('return shape', () => {
        test('returns PreCompact and PostCompact keys', () => {
            const hooks = createCompactionHooks(sink);
            expect(hooks).toHaveProperty('PreCompact');
            expect(hooks).toHaveProperty('PostCompact');
        });

        test('each event has one matcher with one hook', () => {
            const hooks = createCompactionHooks(sink);
            expect(hooks.PreCompact).toHaveLength(1);
            expect(hooks.PostCompact).toHaveLength(1);
            expect(hooks.PreCompact?.[0]?.hooks).toHaveLength(1);
            expect(hooks.PostCompact?.[0]?.hooks).toHaveLength(1);
        });
    });

    describe('PreCompact hook', () => {
        test('returns { continue: true }', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PreCompact');
            const input: PreCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name:     'PreCompact',
                trigger:             'auto',
                custom_instructions: null,
            };
            const result = await fn(input, undefined, { signal: makeSignal() });
            expect(result).toEqual({ 'continue': true });
        });

        test('calls onCompactionStart with the trigger', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PreCompact');
            const input: PreCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name:     'PreCompact',
                trigger:             'auto',
                custom_instructions: null,
            };
            await fn(input, undefined, { signal: makeSignal() });
            expect(sink.onCompactionStart).toHaveBeenCalledTimes(1);
            expect(sink.onCompactionStart).toHaveBeenCalledWith('auto');
            expect(mockLogger.info).toHaveBeenCalledWith({
                session_id:      'sess-compact-1',
                hook_event_name: 'PreCompact',
                trigger:         'auto',
                msg:             'Context compaction starting',
            });
        });

        test('passes manual trigger through', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PreCompact');
            const input: PreCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name:     'PreCompact',
                trigger:             'manual',
                custom_instructions: null,
            };
            await fn(input, undefined, { signal: makeSignal() });
            expect(sink.onCompactionStart).toHaveBeenCalledWith('manual');
        });

        test('does not throw if onCompactionStart throws', async () => {
            sink.onCompactionStart.mockImplementation(() => {
                throw new Error('sink error');
            });
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PreCompact');
            const input: PreCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name:     'PreCompact',
                trigger:             'auto',
                custom_instructions: null,
            };
            const result = await fn(input, undefined, { signal: makeSignal() });
            expect(result).toEqual({ 'continue': true });
        });
    });

    describe('PostCompact hook', () => {
        test('returns { continue: true }', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PostCompact');
            const input: PostCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name: 'PostCompact',
                trigger:         'auto',
                compact_summary: 'Summary of context...',
            };
            const result = await fn(input, undefined, { signal: makeSignal() });
            expect(result).toEqual({ 'continue': true });
        });

        test('calls onCompactionEnd with the compact summary', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PostCompact');
            const input: PostCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name: 'PostCompact',
                trigger:         'auto',
                compact_summary: 'Summary',
            };
            await fn(input, undefined, { signal: makeSignal() });
            expect(sink.onCompactionEnd).toHaveBeenCalledTimes(1);
            expect(sink.onCompactionEnd).toHaveBeenCalledWith('Summary');
            expect(mockLogger.info).toHaveBeenCalledWith({
                session_id:      'sess-compact-1',
                hook_event_name: 'PostCompact',
                trigger:         'auto',
                summaryLength:   7,
                msg:             'Context compaction completed',
            });
        });

        test('logs the untrimmed length of a summary with surrounding whitespace', async () => {
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PostCompact');
            const input: PostCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name: 'PostCompact',
                trigger:         'manual',
                compact_summary: '  Summary \n',
            };
            await fn(input, undefined, { signal: makeSignal() });
            expect(sink.onCompactionEnd).toHaveBeenCalledWith('  Summary \n');
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Context compaction completed', summaryLength: 11 }));
        });

        test('does not throw if onCompactionEnd throws', async () => {
            sink.onCompactionEnd.mockImplementation(() => {
                throw new Error('sink error');
            });
            const hooks = createCompactionHooks(sink);
            const fn = getHook(hooks, 'PostCompact');
            const input: PostCompactHookInput = {
                ...BASE_HOOK_FIELDS,
                hook_event_name: 'PostCompact',
                trigger:         'auto',
                compact_summary: 'Summary',
            };
            const result = await fn(input, undefined, { signal: makeSignal() });
            expect(result).toEqual({ 'continue': true });
        });
    });
});

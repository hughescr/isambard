import { describe, test, expect } from 'bun:test';
import type { StopFailureHookInput } from '@anthropic-ai/claude-agent-sdk';
import { createSessionLifecycleHooks } from '../../../../src/agent/hooks/lifecycle';
import { mockLogger } from '../../../setup';

describe('createSessionLifecycleHooks', () => {
    test('only subscribes to failed stops', () => {
        expect(Object.keys(createSessionLifecycleHooks())).toEqual(['StopFailure']);
    });

    test('StopFailure logs the failure and allows the session to continue', async () => {
        mockLogger.error.mockClear();
        const fn = createSessionLifecycleHooks().StopFailure?.[0]?.hooks[0];
        if(!fn) {
            throw new Error('Missing StopFailure hook');
        }
        const input: StopFailureHookInput = {
            session_id:      'sess-lifecycle-1',
            transcript_path: '/tmp/transcript',
            cwd:             '/tmp',
            hook_event_name: 'StopFailure',
            error:           'server_error',
        };

        const result = await fn(input, undefined, { signal: new AbortController().signal });

        expect(result).toEqual({ 'continue': true });
        expect(mockLogger.error).toHaveBeenCalledWith({
            session_id:      'sess-lifecycle-1',
            hook_event_name: 'StopFailure',
            failure:         'server_error',
            error_details:   undefined,
            msg:             'Agent session stopped with failure',
        });
    });
});

import type { HookCallbackMatcher, HookEvent, StopFailureHookInput } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';

/** Log failed SDK stops without logging a normal stop after every turn. */
export function createSessionLifecycleHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    return {
        StopFailure: [
            {
                hooks: [
                    async (input): Promise<{ 'continue': boolean }> => {
                        const failInput = input as StopFailureHookInput;
                        logger.error({
                            session_id:      failInput.session_id,
                            hook_event_name: failInput.hook_event_name,
                            failure:         failInput.error,
                            error_details:   failInput.error_details,
                            msg:             'Agent session stopped with failure',
                        });
                        return { 'continue': true };
                    },
                ],
            },
        ],
    };
}

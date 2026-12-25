/**
 * Hooks module barrel export.
 *
 * Provides hook factory functions and the mergeHookMaps utility for combining
 * multiple hook maps into a single object suitable for passing to the Agent SDK.
 */
import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';

/**
 * Merges hook maps into one. Maps that register on the same event all keep their callbacks, in the
 * order given.
 */
export function mergeHookMaps(...maps: (Partial<Record<HookEvent, HookCallbackMatcher[]>> | null | undefined)[]): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const result: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {};

    for(const map of maps) {
        if(map === null || map === undefined) {
            continue;
        }
        for(const [event, matchers] of Object.entries(map) as [HookEvent, HookCallbackMatcher[]][]) {
            const existing = result[event];
            result[event] = existing ? [...existing, ...matchers] : [...matchers];
        }
    }

    return result;
}

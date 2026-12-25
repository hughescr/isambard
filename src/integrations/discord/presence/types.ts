/** What the parts of the Discord status share: the phase, the labels of tools, and the configuration. */

import type { ActivityPhase } from '@/agent';

// ============================================================================
// Presence Phase - State Machine
// ============================================================================

/** The phase of the turn that the status shows, or `idle` when no session has a turn. */
export type PresencePhase
    = | ActivityPhase
      | { type: 'idle', since: Date };

// ============================================================================
// Tool Mapping - Tool name → Status text
// ============================================================================

/**
 * Maps tool names to human-readable status text.
 * Extensible - add new tools here as they're integrated.
 */
export const ToolStatusMap: Record<string, string> = {
    mcp__memory__view:            'Remembering...',
    mcp__memory__storeSelf:       'Recording self-knowledge...',
    mcp__memory__storeUserMemory: 'Recording user memory...',
    mcp__memory__logEvent:        'Logging event...',
    mcp__memory__search:          'Searching memories...',
    // Future tools can be added here
};

// ============================================================================
// Configuration
// ============================================================================

export { PresenceConfigSchema, type PresenceConfig } from '@/config';

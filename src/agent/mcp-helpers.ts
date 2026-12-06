import { logger } from '@hughescr/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type ServiceHealthRegistry, type ServiceName, type ServiceHealthEntry, type ServiceErrorCategory, type ReconnectionLoop  } from '@/services';
import { formatShortRelativeTime } from '@/utils';

/**
 * Creates an error result for an MCP tool call.
 * Extracts the error message from Error instances or converts unknown values to strings.
 *
 * @param error - The caught error value
 * @returns CallToolResult with isError: true and "Error: <message>" text
 */
export function mcpErrorResult(error: unknown): CallToolResult {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true };
}

/**
 * Creates a JSON success result for an MCP tool call.
 *
 * @param data - The data to serialize as pretty-printed JSON
 * @returns CallToolResult with JSON-formatted text content
 */
export function mcpJsonResult(data: unknown): CallToolResult {
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

/**
 * Creates a plain text success result for an MCP tool call.
 *
 * @param text - The text content to return
 * @returns CallToolResult with text content
 */
export function mcpTextResult(text: string): CallToolResult {
    return { content: [{ type: 'text' as const, text }] };
}

/**
 * Creates a structured error result for when a service is unavailable.
 *
 * Derives an error category from the health state, includes last error and
 * offline duration, and optionally triggers an immediate reconnection attempt.
 *
 * @param service          - The service name (e.g. 'bsky', 'email')
 * @param entry            - The current health entry for the service
 * @param reconnectionLoop - Optional reconnection loop to trigger immediately
 * @returns CallToolResult with isError: true and a human-readable description
 */
export function mcpServiceUnavailableResult(
    service: ServiceName,
    entry: ServiceHealthEntry,
    reconnectionLoop?: ReconnectionLoop
): CallToolResult {
    // Determine category from state
    const category: ServiceErrorCategory = entry.state === 'disabled' ? 'permanent_not_configured' : 'offline_retryable_later';

    const parts: string[] = [`The ${service} service is currently ${entry.state}.`];

    if(entry.lastError) {
        parts.push(`Last error: ${entry.lastError.message}.`);
    }

    if(entry.lastOfflineAt) {
        parts.push(`Offline since ${formatShortRelativeTime(entry.lastOfflineAt)}.`);
    }

    if(category === 'offline_retryable_later') {
        if(entry.nextRetryAt && entry.nextRetryAt.getTime() > Date.now()) {
            const waitMs = entry.nextRetryAt.getTime() - Date.now();
            const waitSec = Math.ceil(waitMs / 1000);
            parts.push(`Next reconnection attempt in ~${waitSec}s.`);
        } else {
            parts.push('A reconnection attempt is in progress.');
        }
        parts.push('You can retry this tool call — retrying will trigger an immediate reconnection attempt.');
    } else {
        parts.push('This service is not configured and cannot be used.');
    }

    // Trigger immediate reconnection if available
    if(reconnectionLoop) {
        // Stryker disable next-line llm: void only discards the promise value, which an expression statement discards anyway; runtime behaviour is identical.
        void reconnectionLoop.triggerNow();
    }

    return { content: [{ type: 'text' as const, text: parts.join(' ') }], isError: true };
}

/**
 * Checks whether a service is available and returns a structured error result if not.
 *
 * Returns `undefined` when the service is available so callers can proceed.
 * Returns a {@link CallToolResult} with `isError: true` when the service is
 * unavailable, optionally triggering an immediate reconnection.
 *
 * @param registry         - The service health registry
 * @param service          - The service name to check
 * @param reconnectionLoop - Optional reconnection loop to trigger if offline
 * @returns `undefined` if available, otherwise an error {@link CallToolResult}
 */
export function checkServiceHealth(
    registry: ServiceHealthRegistry,
    service: ServiceName,
    reconnectionLoop?: ReconnectionLoop
): CallToolResult | undefined {
    if(registry.isAvailable(service)) {
        return undefined;  // Service available, proceed
    }
    const entry = registry.getEntry(service);
    return mcpServiceUnavailableResult(service, entry, reconnectionLoop);
}

/**
 * Checks whether a primary service and its approval service are both available
 * for write operations that require admin approval via Discord.
 *
 * Returns `undefined` when both services are available. Returns a structured
 * error result if either service is unavailable, with a tailored message when
 * only the approval service is down.
 *
 * @param registry         - The service health registry
 * @param primaryService   - The service performing the write (e.g. 'bsky')
 * @param approvalService  - The service needed for admin approval (e.g. 'discord')
 * @param reconnectionLoop - Optional reconnection loop to trigger if primary is offline
 * @returns `undefined` if both available, otherwise an error {@link CallToolResult}
 */
export function checkWriteServiceHealth(
    registry: ServiceHealthRegistry,
    primaryService: ServiceName,
    approvalService: ServiceName,
    reconnectionLoop?: ReconnectionLoop
): CallToolResult | undefined {
    // Check primary service first
    const primaryCheck = checkServiceHealth(registry, primaryService, reconnectionLoop);
    if(primaryCheck) {
        return primaryCheck;
    }

    // Check approval service
    if(!registry.isAvailable(approvalService)) {
        // Stryker disable next-line llm: getEntry returns a non-nullable Readonly<ServiceHealthEntry>, so a fallback is unreachable.
        const entry = registry.getEntry(approvalService);
        const text = `The ${primaryService} service is online, but ${approvalService} (needed for admin approval) is currently ${entry.state}. Write operations requiring approval are unavailable.`;
        return { content: [{ type: 'text' as const, text }], isError: true };
    }

    return undefined;
}

/**
 * Wraps a tool handler with a read-only health check guard.
 * Returns early with a health error if the service is unhealthy.
 *
 * @param healthRegistry   - Optional service health registry; if undefined, guard is skipped
 * @param serviceName      - The service name to check (e.g. 'discord', 'email')
 * @param reconnectionLoop - Optional reconnection loop to trigger if offline
 * @param handler          - The tool handler to wrap
 * @returns A new handler that performs the health check before calling the original
 */
export function withHealthGuard<T>(
    healthRegistry: ServiceHealthRegistry | undefined,
    serviceName: ServiceName,
    reconnectionLoop: ReconnectionLoop | undefined,
    handler: (args: T) => Promise<CallToolResult>
): (args: T) => Promise<CallToolResult> {
    return async (args: T) => {
        if(healthRegistry) {
            const check = checkServiceHealth(healthRegistry, serviceName, reconnectionLoop);
            if(check) {
                return check;
            }
        }
        return handler(args);
    };
}

/**
 * Wraps a tool handler with a write health check guard.
 * Returns early with a health error if the primary service or approval service is unhealthy.
 *
 * @param healthRegistry   - Optional service health registry; if undefined, guard is skipped
 * @param primaryService   - The service performing the write (e.g. 'bsky', 'email')
 * @param approvalService  - The service needed for admin approval (e.g. 'discord')
 * @param reconnectionLoop - Optional reconnection loop to trigger if primary is offline
 * @param handler          - The tool handler to wrap
 * @returns A new handler that performs the health check before calling the original
 */
export function withWriteHealthGuard<T>(
    healthRegistry: ServiceHealthRegistry | undefined,
    primaryService: ServiceName,
    approvalService: ServiceName,
    reconnectionLoop: ReconnectionLoop | undefined,
    handler: (args: T) => Promise<CallToolResult>
): (args: T) => Promise<CallToolResult> {
    return async (args: T) => {
        if(healthRegistry) {
            const check = checkWriteServiceHealth(healthRegistry, primaryService, approvalService, reconnectionLoop);
            if(check) {
                return check;
            }
        }
        return handler(args);
    };
}

/**
 * Wraps a tool handler with standard error handling: catches any thrown error,
 * logs it with the tool name, and returns an error result via mcpErrorResult.
 *
 * @param toolName - The MCP tool name, included in the log entry for triage
 * @param handler  - The tool handler to wrap
 * @returns A new handler that catches errors, logs them, and returns an error result
 */
export function withToolErrorHandling<T>(
    toolName: string,
    handler: (args: T) => Promise<CallToolResult>
): (args: T) => Promise<CallToolResult> {
    return async (args: T) => {
        try {
            return await handler(args);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn({ tool: toolName, error: message }, 'MCP tool error');
            // Stryker disable next-line LlmArgument: mcpErrorResult renders an Error as its message and anything else as String(value), so passing the already-derived `message` string yields the same "Error: <message>" text for every thrown value whose message or string form is stable across the two reads; only a thrown object whose toString (or an Error whose message getter) changes between calls tells them apart, and no producer in this codebase throws one.
            return mcpErrorResult(error);
        }
    };
}

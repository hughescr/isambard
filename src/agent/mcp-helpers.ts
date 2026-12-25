import { tool, type AnyZodRawShape, type InferShape, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type ServiceHealthRegistry, type ServiceName, type ServiceHealthEntry, type ServiceErrorCategory, type ReconnectionLoop  } from '@/services';
import { formatShortRelativeTime } from '@/utils';

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** An error result with exactly `text`: a tool that refuses, or that did not find what it was asked for. */
export function mcpRefusal(text: string): CallToolResult {
    return { content: [{ type: 'text' as const, text }], isError: true };
}

/**
 * Creates an error result for an MCP tool call.
 * Extracts the error message from Error instances or converts unknown values to strings.
 *
 * @param error - The caught error value
 * @returns CallToolResult with isError: true and "Error: <message>" text
 */
export function mcpErrorResult(error: unknown): CallToolResult {
    return mcpRefusal(`Error: ${messageOf(error)}`);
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
 * offline duration, and speaks of reconnection only when the service has a loop for it, which it
 * triggers.
 *
 * @param service          - The service name (e.g. 'bsky', 'email')
 * @param entry            - The current health entry for the service
 * @param reconnectionLoop - The reconnection loop of the service to trigger immediately, if it has one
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

    if(category === 'permanent_not_configured') {
        parts.push('This service is not configured and cannot be used.');
    } else if(reconnectionLoop === undefined) {
        parts.push('A later try may work.');
    } else {
        if(entry.nextRetryAt && entry.nextRetryAt.getTime() > Date.now()) {
            const waitMs = entry.nextRetryAt.getTime() - Date.now();
            const waitSec = Math.ceil(waitMs / 1000);
            parts.push(`Next reconnection attempt in ~${waitSec}s.`);
        } else {
            parts.push('A reconnection attempt is in progress.');
        }
        parts.push('You can retry this tool call — retrying will trigger an immediate reconnection attempt.');
    }

    // Trigger immediate reconnection if available
    if(reconnectionLoop) {
        // Stryker disable next-line llm: void only discards the promise value, which an expression statement discards anyway; runtime behaviour is identical.
        void reconnectionLoop.triggerNow();
    }

    return mcpRefusal(parts.join(' '));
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
        return mcpRefusal(text);
    }

    return undefined;
}

/** The service that a tool needs: while it is down, the tool refuses and its handler does not run. */
interface ToolNeeds {
    service:           ServiceName
    /** Where the health of the service is read. Undefined where nothing watches it, and then nothing is checked. */
    healthRegistry:    ServiceHealthRegistry | undefined
    /** Asked for an immediate attempt when the service is down. */
    reconnectionLoop?: ReconnectionLoop
    /** The service that shows the approval cards, for tools that can end in one. They refuse while it is down, too. */
    approvalService?:  ServiceName
}

/** What the tools of a server have in common. */
interface ToolMakerOptions {
    /** Omit for tools that have to answer in an outage, or that need no watched service. */
    needs?:     ToolNeeds
    /** Answers a call whose handler failed. The default logs the failure and answers `Error: <message>`. */
    onFailure?: (toolName: string, error: unknown) => CallToolResult
}

function checkNeeds({ service, healthRegistry, reconnectionLoop, approvalService }: ToolNeeds): CallToolResult | undefined {
    if(healthRegistry === undefined) {
        return undefined;
    }
    return approvalService === undefined
        ? checkServiceHealth(healthRegistry, service, reconnectionLoop)
        : checkWriteServiceHealth(healthRegistry, service, approvalService, reconnectionLoop);
}

function logFailure(toolName: string, error: unknown): CallToolResult {
    logger.warn({ tool: toolName, error: messageOf(error) }, 'MCP tool error');
    return mcpErrorResult(error);
}

/**
 * Makes a replacement for the SDK's `tool()`, which takes the same arguments. Each tool that it
 * declares checks the service it needs before its handler runs, and answers a failed handler.
 */
export function createToolMaker({ needs, onFailure = logFailure }: ToolMakerOptions = {}) {
    return <Schema extends AnyZodRawShape>(
        name: string,
        description: string,
        inputSchema: Schema,
        handler: (args: InferShape<Schema>) => Promise<CallToolResult>,
        extras?: Parameters<typeof tool>[4]
    ): SdkMcpToolDefinition<Schema> => tool(name, description, inputSchema, async (args) => {
        const refusal = needs && checkNeeds(needs);
        if(refusal) {
            return refusal;
        }
        try {
            return await handler(args);
        } catch (error) {
            return onFailure(name, error);
        }
    }, extras);
}

/** Declares tools that need no watched service and answer a failure with `<text>: <message>`, without a log line. */
export function toolFailingWith(text: string) {
    return createToolMaker({ onFailure: (_toolName, error) => mcpRefusal(`${text}: ${messageOf(error)}`) });
}

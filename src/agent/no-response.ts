/**
 * How Izzy says "do not send this response". One test for the two sides that need it: the Discord
 * response router, which then sends nothing, and crash recovery (./session/recovery.ts), which then
 * reports no undelivered reply.
 *
 * @module agent/no-response
 */

/**
 * The sentinel string that indicates "do not send this response".
 * If the agent's response contains this, suppress sending to Discord.
 */
export const NO_RESPONSE_SENTINEL = '@@NO_RESPONSE@@';

/**
 * Checks if a response contains the no-response sentinel.
 * @param response The agent's response text
 * @returns true if the sentinel is present
 */
export function hasSentinel(response: string): boolean {
    return response.includes(NO_RESPONSE_SENTINEL);
}

/**
 * Strips the sentinel from a response.
 * Also trims any resulting whitespace.
 * @param response The agent's response text
 * @returns The response with sentinel removed and trimmed
 */
export function stripSentinel(response: string): string {
    return response.replace(NO_RESPONSE_SENTINEL, '').trim();
}

/**
 * Processes a response, checking for sentinel and extracting content.
 * @param response The agent's response text
 * @returns Object with shouldSend flag and cleaned content
 */
export function processResponse(response: string): {
    shouldSend: boolean
    content:    string
} {
    const containsSentinel = hasSentinel(response);
    // Stryker disable next-line LlmMethod: stripSentinel already ends in .trim(), so a second .trim() on its result changes nothing.
    const content = containsSentinel ? stripSentinel(response) : response;

    return {
        shouldSend: !containsSentinel,
        content,
    };
}

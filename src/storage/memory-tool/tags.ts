import { CONTENT_PREVIEW_MAX_LENGTH } from './types';

/**
 * Generates a content preview for DynamoDB storage.
 * Truncates content to 100 characters for efficient tag index storage.
 * @param content - The full content string
 * @returns Content truncated to 100 characters
 */
export function generateContentPreview(content: string): string {
    // Stryker disable next-line llm: substring(0, 100) and slice(0, 100) are identical for in-range non-negative bounds
    return content.slice(0, CONTENT_PREVIEW_MAX_LENGTH);
}

/**
 * Normalizes tags by lowercasing and deduplicating.
 * Applied on all write paths before index/registry operations.
 * @param tags - Set of tag strings
 * @returns Normalized, deduplicated, lowercase tags as Set
 */
export function normalizeTags(tags: Set<string> | undefined): Set<string> {
    // Stryker disable next-line llm: !tags vs tags === undefined / tags == null differ only for null, '', 0 and false, none of which the declared Set<string> | undefined type or memoryToolItemSchema (types.ts) admits
    if(!tags) {
        // Stryker disable next-line llm: the guard above proves tags is undefined here, and new Set(undefined) is the same empty Set as new Set()
        return new Set();
    }
    return new Set([...tags].map(tag => tag.toLowerCase()));
}

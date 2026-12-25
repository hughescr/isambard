/**
 * Text utility functions.
 */

/**
 * Truncates text at a word boundary, or inside the word when there is no space. A truncated result ends
 * with an ellipsis (…), which counts towards `maxLength`.
 */
export function truncateToWordBoundary(text: string, maxLength: number): string {
    if(text.length <= maxLength) {
        return text;
    }

    // Find the last space before maxLength
    const lastSpaceIndex = text.lastIndexOf(' ', maxLength - 1);

    if(lastSpaceIndex > 0) {
        // Truncate at word boundary and add ellipsis
        return `${text.slice(0, lastSpaceIndex)}\u2026`;
    }

    // No space found - hard truncate at maxLength-1 + ellipsis
    return `${text.slice(0, maxLength - 1)}\u2026`;
}

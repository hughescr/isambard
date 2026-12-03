/**
 * Generate a kebab-case personId from a display name.
 * E.g., "Alice Wonderland" → "alice-wonderland"
 */
export function generatePersonId(displayName: string): string {
    return displayName.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
}

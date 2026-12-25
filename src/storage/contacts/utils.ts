import type { Contact, PersonId } from './types';

/**
 * Generate a kebab-case personId from a display name.
 * E.g., "Alice Wonderland" → "alice-wonderland"
 */
export function generatePersonId(displayName: string): string {
    return displayName.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
}

/**
 * A short code for a contact exactly as the store returned it, or for the absence of one under
 * `personId`. A button carries it to name what its card showed: a person id alone can pass to
 * another contact once the first is deleted, and can be too long for a button.
 */
export function contactFingerprint(personId: PersonId, contact: Contact | undefined): string {
    return new Bun.CryptoHasher('sha256').update(JSON.stringify([personId, contact])).digest('hex').slice(0, 16);
}

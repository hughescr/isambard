import { describe, test, expect } from 'bun:test';
import { type Contact, createPersonId } from '../../../../src/storage/contacts/types';
import { contactFingerprint, generatePersonId } from '../../../../src/storage/contacts/utils';

describe('generatePersonId()', () => {
    test('lowercases and replaces spaces with hyphens', () => {
        expect(generatePersonId('Alice Wonderland')).toBe('alice-wonderland');
    });

    test('handles multiple spaces', () => {
        expect(generatePersonId('John   Doe')).toBe('john-doe');
    });

    test('strips leading and trailing hyphens', () => {
        expect(generatePersonId(' Craig ')).toBe('craig');
    });

    test('replaces special characters with hyphens', () => {
        expect(generatePersonId('O\'Brien')).toBe('o-brien');
    });

    test('collapses consecutive non-alphanumeric runs into single hyphen', () => {
        expect(generatePersonId('Alice & Bob')).toBe('alice-bob');
    });

    test('handles already-lowercase single word', () => {
        expect(generatePersonId('alice')).toBe('alice');
    });
});

describe('contactFingerprint()', () => {
    const ALICE_ID = createPersonId('alice');
    const ALICE: Contact = {
        personId:    ALICE_ID,
        displayName: 'Alice',
        identifiers: [{ platform: 'email', value: 'alice@example.com' }],
        createdAt:   '2026-01-01T00:00:00.000Z',
        updatedAt:   '2026-01-01T00:00:00.000Z',
    };

    test('is the same short code for the same contact, and fits in a button beside a saga id', () => {
        expect(contactFingerprint(ALICE_ID, ALICE)).toMatch(/^[0-9a-f]{16}$/);
        expect(contactFingerprint(ALICE_ID, { ...ALICE })).toBe(contactFingerprint(ALICE_ID, ALICE));
    });

    test('differs for every changed field, for an absent contact, and for another absent contact', () => {
        const codes = [
            contactFingerprint(ALICE_ID, ALICE),
            contactFingerprint(ALICE_ID, { ...ALICE, displayName: 'Alice B' }),
            contactFingerprint(ALICE_ID, { ...ALICE, identifiers: [{ platform: 'email', value: 'other@example.com' }] }),
            contactFingerprint(ALICE_ID, { ...ALICE, notes: 'a note' }),
            contactFingerprint(ALICE_ID, { ...ALICE, createdAt: '2026-01-02T00:00:00.000Z' }),
            contactFingerprint(ALICE_ID, { ...ALICE, updatedAt: '2026-01-02T00:00:00.000Z' }),
            contactFingerprint(ALICE_ID, undefined),
            contactFingerprint(createPersonId('bob'), undefined),
        ];
        expect(new Set(codes).size).toBe(codes.length);
    });
});

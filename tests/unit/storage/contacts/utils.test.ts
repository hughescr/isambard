import { describe, test, expect } from 'bun:test';
import { generatePersonId } from '../../../../src/storage/contacts/utils';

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

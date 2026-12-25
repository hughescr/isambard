import { describe, test, expect } from 'bun:test';
import { formatBytes, withAttachmentNotes } from '@/integrations/discord/attachments/formatting';

describe('formatBytes', () => {
    test('returns "0B" for zero bytes', () => {
        expect(formatBytes(0)).toBe('0B');
    });

    test('returns bytes without suffix for values < 1024', () => {
        expect(formatBytes(1)).toBe('1B');
        expect(formatBytes(512)).toBe('512B');
        expect(formatBytes(1023)).toBe('1023B');
    });

    test('returns KB for values >= 1024 and < 1MB', () => {
        expect(formatBytes(1024)).toBe('1KB');
        expect(formatBytes(1025)).toBe('1KB'); // 1.0009KB rounds down to 1
        expect(formatBytes(1536)).toBe('2KB'); // 1.5KB rounds to 2
        expect(formatBytes(10_240)).toBe('10KB');
    });

    test('returns MB for values >= 1MB and < 1GB', () => {
        expect(formatBytes(1_048_576)).toBe('1MB'); // 1024^2
        expect(formatBytes(1_572_864)).toBe('2MB'); // 1.5MB rounds to 2
        expect(formatBytes(10_485_760)).toBe('10MB');
    });

    test('returns GB for values >= 1GB', () => {
        expect(formatBytes(1_073_741_824)).toBe('1GB'); // 1024^3
        expect(formatBytes(2_147_483_648)).toBe('2GB');
    });

    // Kill arithmetic operator mutants
    test('uses correct base (1024 not other values)', () => {
        // 2048 bytes = 2KB (if base is 1024)
        // Would be different if base changed
        expect(formatBytes(2048)).toBe('2KB');
        expect(formatBytes(1_048_576)).toBe('1MB'); // Exactly 1024^2
    });

    // Kill string literal mutants
    test('uses correct size suffixes', () => {
        const result0 = formatBytes(0);
        const result1 = formatBytes(500);
        const result2 = formatBytes(2048);
        const result3 = formatBytes(2_097_152);
        const result4 = formatBytes(2_147_483_648);

        expect(result0).toContain('B');
        expect(result1).toContain('B');
        expect(result1).not.toContain('K');
        expect(result2).toContain('KB');
        expect(result3).toContain('MB');
        expect(result4).toContain('GB');
    });

    // Kill conditional/equality mutants
    test('boundary at exactly zero', () => {
        expect(formatBytes(0)).toBe('0B');
        expect(formatBytes(1)).not.toBe('0B');
    });
});

describe('withAttachmentNotes', () => {
    test.each([
        ['no note', [], ' Hello \n'],
        ['one note', ['[File: a.pdf]'], ' Hello \n\n\n[File: a.pdf]'],
        ['two notes', ['[File: a.pdf]', '[File: b.txt]'], ' Hello \n\n\n[File: a.pdf]\n[File: b.txt]'],
    ])('returns the text as it is, followed by %s', (_what, notes, expected) => {
        expect(withAttachmentNotes(' Hello \n', notes)).toBe(expected);
    });
});

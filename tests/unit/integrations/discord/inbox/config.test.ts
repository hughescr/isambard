import { describe, test, expect } from 'bun:test';
import { inboxConfigSchema, DEFAULT_INBOX_CONFIG } from '@/integrations/discord/inbox/config';

describe('inboxConfigSchema', () => {
    test.each([
        ['accepts valid config with all fields',      { maxCatchUpMessages: 50,   maxCatchUpAgeDays: 3 },   true],
        ['rejects negative maxCatchUpMessages',       { maxCatchUpMessages: -1,   maxCatchUpAgeDays: 3 },   false],
        ['rejects zero maxCatchUpMessages',           { maxCatchUpMessages: 0,    maxCatchUpAgeDays: 3 },   false],
        ['rejects negative maxCatchUpAgeDays',        { maxCatchUpMessages: 50,   maxCatchUpAgeDays: -1 },  false],
        ['rejects zero maxCatchUpAgeDays',            { maxCatchUpMessages: 50,   maxCatchUpAgeDays: 0 },   false],
        ['rejects non-integer maxCatchUpMessages',    { maxCatchUpMessages: 50.5, maxCatchUpAgeDays: 3 },   false],
        ['rejects non-integer maxCatchUpAgeDays',     { maxCatchUpMessages: 50,   maxCatchUpAgeDays: 3.5 }, false],
    ])('%s', (_name, config, expectedSuccess) => {
        const result = inboxConfigSchema.safeParse(config);
        expect(result.success).toBe(expectedSuccess);
    });

    test('still accepts a config file with the removed setting minGapDurationMs, and drops it', () => {
        expect(inboxConfigSchema.parse({ minGapDurationMs: 300_000, maxCatchUpMessages: 50, maxCatchUpAgeDays: 3 })).toEqual({ maxCatchUpMessages: 50, maxCatchUpAgeDays: 3 });
    });

    test('should apply default for maxCatchUpMessages when missing', () => {
        const result = inboxConfigSchema.safeParse({ maxCatchUpAgeDays: 3 });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxCatchUpMessages).toBe(100);
        }
    });

    test('should apply default for maxCatchUpAgeDays when missing', () => {
        const result = inboxConfigSchema.safeParse({ maxCatchUpMessages: 50 });
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxCatchUpAgeDays).toBe(7);
        }
    });

    test('should apply all defaults when config is empty', () => {
        const result = inboxConfigSchema.safeParse({});
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.maxCatchUpMessages).toBe(100);
            expect(result.data.maxCatchUpAgeDays).toBe(7);
        }
    });
});

describe('DEFAULT_INBOX_CONFIG', () => {
    test('should have correct default values', () => {
        expect(DEFAULT_INBOX_CONFIG.maxCatchUpMessages).toBe(100);
        expect(DEFAULT_INBOX_CONFIG.maxCatchUpAgeDays).toBe(7);
    });

    test('should validate against schema', () => {
        const result = inboxConfigSchema.safeParse(DEFAULT_INBOX_CONFIG);
        expect(result.success).toBe(true);
    });
});

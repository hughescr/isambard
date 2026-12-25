import { describe, test, expect } from 'bun:test';
import { EmailPreviewError } from '@/errors/email';

describe('EmailPreviewError', () => {
    test('has no cause unless one is given', () => {
        expect('cause' in new EmailPreviewError('preview failed')).toBe(false);
    });

    test('keeps the cause it is given, falsy values included', () => {
        const cause = new Error('spawn failed');
        expect(new EmailPreviewError('preview failed', cause).cause).toBe(cause);
        expect(new EmailPreviewError('preview failed', 0).cause).toBe(0);
    });

    test('keeps a null cause too: only an undefined one is left off', () => {
        const error = new EmailPreviewError('preview failed', null);
        expect('cause' in error).toBe(true);
        expect(error.cause).toBeNull();
    });
});

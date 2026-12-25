import { describe, test, expect } from 'bun:test';
import { readerText } from '@/errors/reader-text';
import { MediaProcessingError } from '@/errors/utils';

describe('MediaProcessingError', () => {
    test('keeps what the program printed out of its message and fields, and gives it to the reader', () => {
        const error = new MediaProcessingError('failed', 'ffprobe', 'stderr output');
        expect(error.detail).toBe('stderr output');
        expect(error.message).toBe('failed');
        expect(error.context).toEqual({ operation: 'ffprobe' });
        expect(JSON.stringify(error)).not.toContain('stderr output');
        expect(readerText(error)).toBe('failed: stderr output');
    });

    test('without a detail the reader gets the message', () => {
        const error = new MediaProcessingError('failed', 'ffprobe');
        expect(error.detail).toBeUndefined();
        expect(readerText(error)).toBe('failed');
    });

    test('should set cause when provided', () => {
        const originalError = new Error('underlying failure');
        const error = new MediaProcessingError('failed', 'heic-convert', 'detail', originalError);
        expect(error.cause).toBe(originalError);
    });

    test('should not set cause when not provided', () => {
        const error = new MediaProcessingError('failed', 'ffprobe', 'detail');
        expect(error.cause).toBeUndefined();
        expect(Object.hasOwn(error, 'cause')).toBe(false);
    });
});

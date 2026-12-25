import { describe, test, expect } from 'bun:test';
import { IsambardError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';
import { readerText } from '@/errors/reader-text';
import { PathSecurityError, MediaProcessingError } from '@/errors/utils';

describe('PathSecurityError', () => {
    test('should have correct inheritance chain', () => {
        const error = new PathSecurityError('test', '/path', 'outside_cwd');
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new PathSecurityError('test', '/path', 'outside_cwd');
        expect(error.name).toBe('PathSecurityError');
    });

    test('should have correct code', () => {
        const error = new PathSecurityError('test', '/path', 'outside_cwd');
        expect(error.code).toBe(ErrorCode.PATH_SECURITY_ERROR);
    });

    test('should store path and reason in context', () => {
        const error = new PathSecurityError('test message', '/some/path', 'is_symlink');
        expect(error.context.path).toBe('/some/path');
        expect(error.context.reason).toBe('is_symlink');
    });

    test.each([
        'outside_cwd' as const,
        'is_symlink' as const,
        'not_found' as const,
        'not_file' as const,
    ])('should handle reason: %s', (reason) => {
        const error = new PathSecurityError('test', '/path', reason);
        expect(error.context.reason).toBe(reason);
    });
});

describe('MediaProcessingError', () => {
    test('should have correct inheritance chain', () => {
        const error = new MediaProcessingError('failed', 'ffprobe');
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new MediaProcessingError('failed', 'ffprobe');
        expect(error.name).toBe('MediaProcessingError');
    });

    test('should have correct code', () => {
        const error = new MediaProcessingError('failed', 'ffprobe');
        expect(error.code).toBe(ErrorCode.MEDIA_PROCESSING_ERROR);
    });

    test('should store operation in context', () => {
        const error = new MediaProcessingError('failed', 'ffmpeg-spectrogram');
        expect(error.context.operation).toBe('ffmpeg-spectrogram');
    });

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

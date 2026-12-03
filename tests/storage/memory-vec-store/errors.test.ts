/** Tests for the vector-index storage error. */
import { describe, expect, it } from 'bun:test';
import { VectorIndexError } from '@/errors';
import { ErrorCode } from '@/errors/codes';
import { StorageError } from '@/errors/storage';

describe('VectorIndexError', () => {
    it('is an instance of StorageError', () => {
        const err = new VectorIndexError('test error');
        expect(err).toBeInstanceOf(StorageError);
    });

    it('is an instance of Error', () => {
        const err = new VectorIndexError('test error');
        expect(err).toBeInstanceOf(Error);
    });

    it('has name VectorIndexError', () => {
        const err = new VectorIndexError('test error');
        expect(err.name).toBe('VectorIndexError');
    });

    it('has the provided message', () => {
        const err = new VectorIndexError('something went wrong');
        expect(err.message).toBe('something went wrong');
    });

    it('uses VECTOR_INDEX_ERROR as default code', () => {
        const err = new VectorIndexError('test');
        expect(err.code).toBe(ErrorCode.VECTOR_INDEX_ERROR);
    });

    it('accepts an explicit error code', () => {
        const err = new VectorIndexError('test', ErrorCode.STORAGE_ERROR);
        expect(err.code).toBe(ErrorCode.STORAGE_ERROR);
    });
});

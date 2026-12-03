import { describe, test, expect } from 'bun:test';
import * as errorsBarrel from '@/errors';
import { IsambardError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';
import { StorageError } from '@/errors/storage';
import * as vectorIndexErrors from '@/errors/vector-index';
import { VectorIndexError } from '@/errors/vector-index';
import * as storage from '@/storage';
import * as memoryVecStore from '@/storage/memory-vec-store';

describe('vector-index error module surface', () => {
    test('exports exactly one vector-index error class', () => {
        expect(Object.keys(vectorIndexErrors)).toEqual(['VectorIndexError']);
    });

    test.each([errorsBarrel, storage, memoryVecStore])('the barrels export VectorIndexError and no retired vector error', (barrel) => {
        expect(barrel.VectorIndexError).toBe(VectorIndexError);
        expect(Object.keys(barrel).filter(key => key.startsWith('Vector') && key.endsWith('Error'))).toEqual(['VectorIndexError']);
    });
});

describe('VectorIndexError', () => {
    test('is a StorageError carrying the vector-index code by default and its context', () => {
        const error = new VectorIndexError('boom', undefined, { why: 'x' });
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error.name).toBe('VectorIndexError');
        expect(error.code).toBe(ErrorCode.VECTOR_INDEX_ERROR);
        expect(error.message).toBe('boom');
        expect(error.context).toEqual({ why: 'x' });
    });

    test('keeps an explicit code', () => {
        expect(new VectorIndexError('boom', ErrorCode.STORAGE_ERROR).code).toBe(ErrorCode.STORAGE_ERROR);
    });
});

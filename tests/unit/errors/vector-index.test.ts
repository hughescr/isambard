import { expect, test } from 'bun:test';
import * as errorsBarrel from '@/errors';
import { VectorIndexError } from '@/errors/vector-index';
import * as storage from '@/storage';
import * as memoryVecStore from '@/storage/memory-vec-store';

test.each([errorsBarrel, storage, memoryVecStore])('the barrels export VectorIndexError and no retired vector error', (barrel) => {
    expect(barrel.VectorIndexError).toBe(VectorIndexError);
    expect(Object.keys(barrel).filter(key => key.startsWith('Vector') && key.endsWith('Error'))).toEqual(['VectorIndexError']);
});

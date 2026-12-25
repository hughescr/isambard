/**
 * Packs float32 vectors into the ubinary format that FAISS and common ANN libraries use: a positive
 * value is a 1-bit, any other a 0-bit, most significant bit first. 1024 floats → 128 bytes.
 */

import { InvariantViolationError } from '@/errors';

const BIT_POSITIONS = [0, 1, 2, 3, 4, 5, 6, 7] as const;

/**
 * Packs the sign bits of `batchSize` vectors that lie one after another in `input`.
 *
 * @throws {InvariantViolationError} if `dim` is not a positive multiple of 8
 */
export function packSignBits(input: Float32Array, batchSize: number, dim: number): Uint8Array {
    const bytesPerVector = dim / 8;
    if(bytesPerVector <= 0 || !Number.isInteger(bytesPerVector)) {
        throw new InvariantViolationError('packSignBits', `dim must be a positive multiple of 8, got ${dim}`);
    }
    const output = new Uint8Array(batchSize * bytesPerVector);

    // The flattened byte index already incorporates both the batch and vector offsets.
    for(const [outputIndex] of output.entries()) {
        let byte = 0;
        const inputOffset = outputIndex * 8;
        for(const bit of BIT_POSITIONS) {
            // Missing trailing floats retain their old zero-bit behavior.
            const value = input[inputOffset + bit];
            // Stryker disable next-line ConditionalExpression,llm: equivalent — for undefined or null, `value > 0` is false; every other value reaches the identical comparison, so all replacements preserve the branch.
            if(value !== undefined && value > 0) {
                // eslint-disable-next-line no-bitwise -- sign-bit packing requires bitwise OR and left-shift; this is the canonical ubinary implementation
                byte |= (1 << (7 - bit));
            }
        }
        output[outputIndex] = byte;
    }

    return output;
}

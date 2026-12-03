/**
 * Types for the vector index in the main database (#155, design §6).
 */
import type { EmbedResult } from '../memory-vec/types.js';
import { VectorIndexError } from '@/errors';

/** Fixed width of the packed 1024-bit model embedding. */
export const PACKED_EMBEDDING_BYTES: EmbedResult['vectorBytes'] = 128;
export type PackedBinaryEmbedding1024 = Uint8Array & { readonly __packedBinaryEmbedding1024: unique symbol };

/**
 * Encode one text and return its first packed vector.
 * @throws {VectorIndexError} If the embedder returned fewer than {@link PACKED_EMBEDDING_BYTES} bytes.
 */
export async function encodeOne(embedder: Pick<EmbedderLike, 'encode'>, text: string): Promise<PackedBinaryEmbedding1024> {
    const result = await embedder.encode([text]);
    if(result.data.length < PACKED_EMBEDDING_BYTES) {
        throw new VectorIndexError(`Embedding must be at least ${PACKED_EMBEDDING_BYTES} bytes; got ${result.data.length}`);
    }
    return result.data.slice(0, PACKED_EMBEDDING_BYTES) as PackedBinaryEmbedding1024;
}

/**
 * Structural embedder interface for semantic search.
 * Matches the `Embedder` class from memory-vec, plus any compatible duck-typed alternative.
 * Using a structural interface decouples the MCP server and the embedding worker from the concrete class.
 */
export interface EmbedderLike {
    /**
     * Encodes an array of texts into packed binary embeddings.
     * Returns at least `data: Uint8Array` with 128 bytes per vector.
     */
    encode: (texts: readonly string[]) => Promise<{ data: Uint8Array }>
    /** Releases resources (GPU memory, model context). Idempotent. */
    close:  () => Promise<void>
}

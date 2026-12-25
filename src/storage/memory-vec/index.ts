/**
 * memory-vec — 1024-bit packed binary embeddings of text, from pplx-embed-v1 models.
 *
 * Quick start:
 *   const embedder = await loadEmbedder();
 *   const result = await embedder.encode(['hello world']);
 *   await embedder.close();
 */

// Core API
export { Embedder, loadEmbedder } from './embedder.js';

// Types
export type { EmbedderOptions, EmbedResult, ModelQuant, ModelSlug } from './types.js';

// Error classes — callers can catch specifically
export {
    EmbedderClosedError,
    IncompatibleLlamaCppError,
    MemoryVecError,
    ModelFileNotFoundError
} from '@/errors';

// Path utilities — so callers know where the GGUF should be placed, and which model a vector came from
export { ggufFilename, ggufPath } from './paths.js';

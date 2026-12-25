/**
 * Embedder — wraps node-llama-cpp to produce 1024-bit packed binary embeddings.
 *
 * Usage:
 *   const embedder = await loadEmbedder({ slug: '0.6b', quant: 'Q8_0' });
 *   const result = await embedder.encode(['hello world', 'another text']);
 *   await embedder.close();
 *
 * NOTE: llama.cpp builds before b8950 have a Qwen3 non-causal embedding bug.
 * node-llama-cpp's prebuilt binaries are past it (3.21.1 ships llama.cpp v0.4.0 = b10816);
 * load() rejects any older release getLlama() reports, and any release from a repo
 * other than ggml-org/llama.cpp (see version-check.ts).
 */
import { access } from 'node:fs/promises';
import { getLlama, LlamaLogLevel, type LlamaEmbeddingContext, type Llama, type LlamaModel  } from 'node-llama-cpp';
import { ggufPath } from './paths.js';
import type { EmbedderOptions, EmbedResult, ModelQuant, ModelSlug } from './types.js';
import { packSignBits } from './ubinary.js';
import { assertLlamaCppCompatible } from './version-check.js';
import { EmbedderClosedError, MemoryVecError, ModelFileNotFoundError } from '@/errors';

/** Dimensionality of pplx-embed-v1 vectors (1024 floats) */
const EMBED_DIM = 1024;

const CONTEXT_SIZE = 32_768;
const GPU_LAYERS = 'max';

/** Default quantization per slug */
const DEFAULT_QUANT: Record<ModelSlug, ModelQuant> = {
    '0.6b': 'Q8_0',
    '4b':   'Q4_K_M',
};

async function disposeOwnedResources(llama: Llama, model: LlamaModel | undefined, ctx: LlamaEmbeddingContext | undefined): Promise<Error[]> {
    const failures: Error[] = [];
    const record = (error: unknown): void => {
        failures.push(error instanceof Error ? error : new MemoryVecError('Failed to close an embedder resource', undefined, { cause: error }));
    };
    // Reverse acquisition order; a failed disposal must not skip later owners.
    try {
        await ctx?.dispose();
    } catch (error) { record(error); }
    try {
        await model?.dispose();
    } catch (error) { record(error); }
    try {
        await llama.dispose();
    } catch (error) { record(error); }
    return failures;
}

/**
 * Embedder wraps node-llama-cpp to produce 1024-bit packed binary embeddings.
 *
 * Create with `Embedder.load()` or the `loadEmbedder` alias.
 * Always call `close()` when done to release GPU/memory resources.
 */
export class Embedder {
    readonly slug:      ModelSlug;
    readonly quant:     ModelQuant;
    readonly modelPath: string;

    #llama:        Llama;
    #model:        LlamaModel;
    #ctx:          LlamaEmbeddingContext;
    #closed = false;
    #closePromise: Promise<void> | undefined;

    private constructor(
        slug: ModelSlug,
        quant: ModelQuant,
        modelPath: string,
        llama: Llama,
        model: LlamaModel,
        ctx: LlamaEmbeddingContext
    ) {
        this.slug = slug;
        this.quant = quant;
        this.modelPath = modelPath;
        this.#llama = llama;
        this.#model = model;
        this.#ctx = ctx;
    }

    /**
     * Creates and initializes an Embedder with the given options.
     *
     * @throws {IncompatibleLlamaCppError} If the llama.cpp release getLlama() loaded is not an
     *   upstream ggml-org/llama.cpp release at or after b8950 / v0.1.0.
     * @throws {ModelFileNotFoundError} If the GGUF file is not found on disk.
     */
    static async load(opts?: EmbedderOptions): Promise<Embedder> {
        const slug: ModelSlug = opts?.slug ?? '0.6b';
        // Stryker disable next-line llm: slug is exactly opts?.slug ?? '0.6b', making opts?.slug ?? slug identical to slug.
        const quant: ModelQuant = opts?.quant ?? DEFAULT_QUANT[slug];

        // 2. Resolve model path and check existence
        const modelPath = ggufPath(slug, quant);
        try {
            await access(modelPath);
        } catch{
            throw new ModelFileNotFoundError(modelPath, slug, quant);
        }

        // 3. Initialize node-llama-cpp with warn log level (suppress debug output)
        const llamaOpts = { logLevel: LlamaLogLevel.warn };
        const llama = await getLlama(llamaOpts);
        let model: LlamaModel | undefined;
        let ctx: LlamaEmbeddingContext | undefined;
        try {
            // 4. Check the repo and release getLlama actually loaded (prebuilt or local source build)
            assertLlamaCppCompatible(llama.llamaCppRelease.repo, llama.llamaCppRelease.release);

            model = await llama.loadModel({ modelPath, gpuLayers: GPU_LAYERS });
            ctx = await model.createEmbeddingContext({ contextSize: CONTEXT_SIZE });

            return new Embedder(slug, quant, modelPath, llama, model, ctx);
        } catch (error) {
            await disposeOwnedResources(llama, model, ctx);
            throw error;
        }
    }

    /**
     * Encodes an array of texts into packed binary embeddings.
     *
     * @param texts - Non-empty array of strings to embed.
     * @returns Packed binary data, with 128 bytes per input text.
     * @throws {EmbedderClosedError} If called after close().
     */
    async encode(texts: readonly string[]): Promise<EmbedResult> {
        if(this.#closed) {
            throw new EmbedderClosedError();
        }

        const batchSize = texts.length;
        // Pre-allocate flat buffer: batchSize vectors × EMBED_DIM floats each
        const totalFloats = batchSize * EMBED_DIM;
        const allFloats = new Float32Array(totalFloats);

        // NLC embeds sequentially — one call per text. The embedding context is single-threaded
        // and cannot handle concurrent requests; await in loop is intentional here.
        for(const [i] of texts.entries()) {
            // Sparse arrays retain their output slot but must not reach the model as undefined.
            const text = texts[i];
            if(text === undefined) {
                continue;
            }
            // eslint-disable-next-line no-await-in-loop -- see above
            const embedding = await this.#ctx.getEmbeddingFor(text);
            const vec = embedding.vector;
            // Base offset for this batch's floats in allFloats
            const floatOffset = i * EMBED_DIM;
            const outputSlot = allFloats.subarray(floatOffset, floatOffset + EMBED_DIM);
            // Stryker disable next-line llm: outputSlot vs vec.entries() only differ in length; out-of-bounds TypedArray writes are spec no-ops and unwritten slots default to 0 (== FLOAT_FALLBACK), so results are identical either way
            for(const [j] of outputSlot.entries()) {
                // Fallback to 0 for any undefined element (pplx returns exactly 1024 floats; fallback is defensive only)
                // Stryker disable next-line NumberLiteralValue: the buffer is private and only feeds packSignBits, which encodes 0 and any negative fallback as the same clear sign bit
                const FLOAT_FALLBACK = 0;
                outputSlot[j] = vec[j] ?? FLOAT_FALLBACK;
            }
        }

        return { data: packSignBits(allFloats, batchSize, EMBED_DIM) };
    }

    /**
     * Releases all GPU/memory resources.
     * Concurrent and later callers share the same completion or failure.
     */
    close(): Promise<void> {
        if(this.#closePromise) {
            return this.#closePromise;
        }
        this.#closed = true;
        // Store the outcome before disposal starts, including for synchronous
        // re-entry from an owner's dispose implementation.
        this.#closePromise = Promise.resolve().then(() => this.#disposeAll());
        return this.#closePromise;
    }

    async #disposeAll(): Promise<void> {
        const failures = await disposeOwnedResources(this.#llama, this.#model, this.#ctx);
        // Stryker disable next-line llm: array length is integral, so > 1 and >= 2 select the same failures
        if(failures.length > 1) {
            throw new MemoryVecError('Failed to close embedder resources', { failures });
        }
        // Stryker disable next-line llm: the > 1 branch above has thrown, so length is 0 or 1 and >= 1 equals === 1
        if(failures.length === 1) {
            // Stryker disable next-line llm: guarded by length === 1, so index 0 and index length - 1 are the same sole error
            throw failures[0]!;
        }
    }
}

/**
 * Convenience alias for Embedder.load.
 */
// eslint-disable-next-line @typescript-eslint/unbound-method -- intentional alias; callers use it as a standalone function; `this` is unused in a static method
export const loadEmbedder = Embedder.load;

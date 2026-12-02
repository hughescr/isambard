/**
 * The hash of a memory's embedded text (#155, design §5.1 `memories.content_hash` and §6
 * `memory_embeddings.content_hash`): sha256 hex of `path + '\n' + content`. Synchronous, so it can
 * run inside a transaction; the same output as memory-vec-store's async `sha256Hex` of that text.
 */
export function contentHash(path: string, content: string): string {
    return new Bun.CryptoHasher('sha256').update(`${path}\n${content}`).digest('hex');
}

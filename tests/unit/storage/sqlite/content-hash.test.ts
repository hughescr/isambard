import { describe, expect, test } from 'bun:test';
import { contentHash } from '@/storage/sqlite/content-hash';

// Known vectors, computed independently with `printf '<path>\n<content>' | shasum -a 256`; the same
// text `sha256Hex` in memory-vec-store hashes for a memory (`${path}\n${content}`).
describe('contentHash', () => {
    test('is the sha256 hex of path, a newline, then content', () => {
        expect(contentHash('/a', 'b')).toBe('6f30f36c0f00f5f3af12e79786af84836e502b52145a79942a9613eebceeb90a');
    });

    test('hashes the UTF-8 bytes of non-ASCII text', () => {
        expect(contentHash('/états/ü/ß.md', 'héllo wörld')).toBe('9e52da0e4f9223d69bbe115c7202ad27d45253ffe73974bdfeb09472be537f9e');
    });

    test('empty path and content hash the newline alone', () => {
        expect(contentHash('', '')).toBe('01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b');
    });
});

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mockLogger } from '../../setup';
import type { ContextBuilder } from '@/agent/context-builder';
import { loadIdentityContext } from '@/app/identity-loader';

describe('loadIdentityContext', () => {
    function clearLogger(): void {
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();
    }

    beforeEach(clearLogger);
    // The logger is shared by every test file; don't leave this file's warnings for the next file's tests to count.
    afterEach(clearLogger);

    test('should return undefined when no oauthToken provided', async () => {
        const result = await loadIdentityContext(undefined);
        expect(result).toBeUndefined();
    });

    test('should return default string when oauthToken provided but no contextBuilder', async () => {
        const result = await loadIdentityContext('test-token');
        expect(result).toBe('Isambard - AI Assistant');
    });

    test('should return identity from contextBuilder.loadCoreIdentity() when both available', async () => {
        const mockContextBuilder = {
            loadCoreIdentity: async () => 'Custom Identity',
        } as unknown as ContextBuilder;

        const result = await loadIdentityContext('test-token', mockContextBuilder);
        expect(result).toBe('Custom Identity');
    });

    test('should return default string when loadCoreIdentity returns empty string', async () => {
        const mockContextBuilder = {
            loadCoreIdentity: async () => '',
        } as unknown as ContextBuilder;

        const result = await loadIdentityContext('test-token', mockContextBuilder);
        expect(result).toBe('Isambard - AI Assistant');
    });

    test('should return default string when loadCoreIdentity throws error', async () => {
        const mockContextBuilder = {
            loadCoreIdentity: async () => {
                throw new Error('Load failed');
            },
        } as unknown as ContextBuilder;

        const result = await loadIdentityContext('test-token', mockContextBuilder);
        expect(result).toBe('Isambard - AI Assistant');
    });

    test('should log warning when loadCoreIdentity throws error', async () => {
        const mockContextBuilder = {
            loadCoreIdentity: async () => {
                throw new Error('Load failed');
            },
        } as unknown as ContextBuilder;

        await loadIdentityContext('test-token', mockContextBuilder);
        expect(mockLogger.warn).toHaveBeenCalledWith({ error: new Error('Load failed'), msg: 'Failed to load identity context' });
    });

    test('should handle non-Error thrown values', async () => {
        const mockContextBuilder = {
            loadCoreIdentity: async () => {
                throw 'string error';
            },
        } as unknown as ContextBuilder;

        const result = await loadIdentityContext('test-token', mockContextBuilder);
        expect(result).toBe('Isambard - AI Assistant');
        expect(mockLogger.warn).toHaveBeenCalledWith({ error: 'string error', msg: 'Failed to load identity context' });
    });
});

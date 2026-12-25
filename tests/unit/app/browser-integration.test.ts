import { beforeEach, describe, expect, jest, test } from 'bun:test';
import { mockLogger } from '../../setup';
import type { BrowserAdapter, createWebViewAdapter } from '@/agent';
import { validateUrl } from '@/agent/browser';
import { createBrowserIntegration } from '@/app/browser-integration';

const ADAPTER = { name: 'adapter' } as unknown as BrowserAdapter;
const WARNING = 'Bun.WebView is only supported on macOS — browser tools will be unavailable';

describe('createBrowserIntegration', () => {
    beforeEach(() => {
        mockLogger.warn.mockClear();
    });

    test('on macOS, builds the adapter with fixed navigation and action timeouts', () => {
        const createAdapter = jest.fn((_config: Parameters<typeof createWebViewAdapter>[0]) => ADAPTER);
        const result = createBrowserIntegration('darwin', createAdapter);

        expect(result).toEqual({ browserAdapter: ADAPTER, browserPolicy: {} });
        expect(createAdapter.mock.calls).toEqual([[{ navigationTimeoutMs: 30_000, actionTimeoutMs: 10_000 }]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('off macOS, does not build an adapter but still guards private addresses', () => {
        const createAdapter = jest.fn(() => ADAPTER);
        const { browserAdapter, browserPolicy } = createBrowserIntegration('linux', createAdapter);

        expect(browserAdapter).toBeUndefined();
        expect(validateUrl('http://127.0.0.1/', browserPolicy).ok).toBe(false);
        expect(validateUrl('https://example.com/', browserPolicy).ok).toBe(true);
        expect(createAdapter).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls).toEqual([[WARNING]]);
    });
});

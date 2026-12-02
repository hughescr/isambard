import { describe, test, expect, beforeEach, jest } from 'bun:test';
import { mockLogger } from '../../setup';
import type { BrowserAdapter, createWebViewAdapter } from '@/agent';
import { createBrowserIntegration } from '@/app/browser-integration';
import type { Config } from '@/config';

const ADAPTER = { name: 'adapter' } as unknown as BrowserAdapter;
const WARNING = 'Browser config present but Bun.WebView is only supported on macOS — browser tools will be unavailable';

const BROWSER: NonNullable<Config['browser']> = {
    backend:             'chrome',
    viewportWidth:       1111,
    viewportHeight:      777,
    navigationTimeoutMs: 12_345,
    actionTimeoutMs:     6789,
    maxScreenshotBytes:  2_000_000,
    maxTextBytes:        100_000,
    dataStorePath:       '/data/store',
    chromePath:          '/bin/chrome',
    allowlist:           ['example.com', '*.zotero.org'],
};

describe('createBrowserIntegration', () => {
    beforeEach(() => {
        mockLogger.warn.mockClear();
    });

    test('on darwin with browser config, builds the adapter from the config and the host policy from the allowlist', () => {
        const createAdapter = jest.fn((_config: Parameters<typeof createWebViewAdapter>[0]) => ADAPTER);

        const result = createBrowserIntegration(BROWSER, 'darwin', createAdapter);

        expect(result).toEqual({ browserAdapter: ADAPTER, browserPolicy: { allowlist: ['example.com', '*.zotero.org'] } });
        expect(createAdapter.mock.calls).toEqual([[{
            backend:             'chrome',
            viewportWidth:       1111,
            viewportHeight:      777,
            navigationTimeoutMs: 12_345,
            actionTimeoutMs:     6789,
            dataStorePath:       '/data/store',
            chromePath:          '/bin/chrome',
        }]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('off darwin with browser config, builds no adapter, still builds the host policy, and warns', () => {
        const createAdapter = jest.fn(() => ADAPTER);

        const result = createBrowserIntegration(BROWSER, 'linux', createAdapter);

        expect(result.browserAdapter).toBeUndefined();
        expect(result.browserPolicy).toEqual({ allowlist: ['example.com', '*.zotero.org'] });
        expect(createAdapter).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls).toEqual([[WARNING]]);
    });

    test('with browser config but no allowlist, builds a policy without one on any platform', () => {
        const { allowlist: _allowlist, ...withoutAllowlist } = BROWSER;

        const result = createBrowserIntegration(withoutAllowlist, 'linux', jest.fn(() => ADAPTER));

        expect(result.browserPolicy).toEqual({ allowlist: undefined });
    });

    test.each(['darwin', 'linux'] as const)('without browser config on %s, builds neither and does not warn', (platform) => {
        const createAdapter = jest.fn(() => ADAPTER);

        const result = createBrowserIntegration(undefined, platform, createAdapter);

        expect(result).toEqual({ browserAdapter: undefined, browserPolicy: undefined });
        expect(createAdapter).not.toHaveBeenCalled();
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });
});

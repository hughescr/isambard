import { logger } from '@hughescr/logger';
import type { BrowserAdapter, BrowserHostPolicy, createWebViewAdapter } from '@/agent';
import type { Config } from '@/config';

/** What the browser tools and the URL fetchers that share its host policy are built from. */
export interface BrowserIntegration {
    /** The Bun.WebView adapter; macOS only, and only when browser config is present. */
    browserAdapter: BrowserAdapter | undefined
    /** The host allowlist policy; built whenever browser config is present, on every platform. */
    browserPolicy:  BrowserHostPolicy | undefined
}

/**
 * Builds the browser adapter and the host policy from `config.browser`.
 *
 * The adapter needs Bun.WebView, which exists only on darwin. The policy is just the configured
 * allowlist, which is not browser-engine-specific, so it is built on every platform: the Zotero URL
 * fetcher and anything else taking it still gets the host allowlist where there is no adapter.
 *
 * @param browser       - The `browser` config section, if any.
 * @param platform      - The host platform (`process.platform` in production).
 * @param createAdapter - Builds the adapter (`createWebViewAdapter` in production).
 */
export function createBrowserIntegration(browser: Config['browser'], platform: NodeJS.Platform, createAdapter: typeof createWebViewAdapter): BrowserIntegration {
    if(!browser) {
        return { browserAdapter: undefined, browserPolicy: undefined };
    }
    const browserPolicy: BrowserHostPolicy = { allowlist: browser.allowlist };
    if(platform !== 'darwin') {
        logger.warn('Browser config present but Bun.WebView is only supported on macOS — browser tools will be unavailable');
        return { browserAdapter: undefined, browserPolicy };
    }
    const browserAdapter = createAdapter({
        backend:             browser.backend,
        viewportWidth:       browser.viewportWidth,
        viewportHeight:      browser.viewportHeight,
        navigationTimeoutMs: browser.navigationTimeoutMs,
        actionTimeoutMs:     browser.actionTimeoutMs,
        // maxScreenshotBytes and maxTextBytes are NOT adapter config — enforced at MCP layer
        dataStorePath:       browser.dataStorePath,
        chromePath:          browser.chromePath,
    });
    return { browserAdapter, browserPolicy };
}

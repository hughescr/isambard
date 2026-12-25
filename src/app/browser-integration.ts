import { logger } from '@hughescr/logger';
import type { BrowserAdapter, BrowserHostPolicy, createWebViewAdapter } from '@/agent';

const NAVIGATION_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;

/** The macOS browser adapter and the URL policy used on every platform. */
export interface BrowserIntegration {
    browserAdapter: BrowserAdapter | undefined
    browserPolicy:  BrowserHostPolicy
}

/** Build the browser adapter on macOS and keep the default URL guard for fetchers on every platform. */
export function createBrowserIntegration(platform: NodeJS.Platform, createAdapter: typeof createWebViewAdapter): BrowserIntegration {
    const browserPolicy: BrowserHostPolicy = {};
    if(platform !== 'darwin') {
        logger.warn('Bun.WebView is only supported on macOS — browser tools will be unavailable');
        return { browserAdapter: undefined, browserPolicy };
    }
    const browserAdapter = createAdapter({ navigationTimeoutMs: NAVIGATION_TIMEOUT_MS, actionTimeoutMs: ACTION_TIMEOUT_MS });
    return { browserAdapter, browserPolicy };
}

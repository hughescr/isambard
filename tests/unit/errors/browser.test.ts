import { expect, test } from 'bun:test';
import { BrowserNavigateTimeoutError } from '@/errors/browser';
import { readerText } from '@/errors/reader-text';

test('a navigation timeout gives the whole URL to the reader only', () => {
    const error = new BrowserNavigateTimeoutError('https://example.org/a', 3);
    expect(error.message).toBe('navigate() timed out after 3 attempts; view closed, next call will lazy-reinit');
    expect(readerText(error)).toBe('navigate(https://example.org/a) timed out after 3 attempts; view closed, next call will lazy-reinit');
});

test('a navigation timeout for a text that is no URL has no host', () => {
    expect(new BrowserNavigateTimeoutError('not a url', 3).context).toEqual({ host: undefined, attempts: 3 });
});

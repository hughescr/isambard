import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createWikipediaMCPServer } from '../../../src/agent/wikipedia-mcp-server';
import { mockLogger, textContent } from '../../setup';

interface RegisteredTool {
    handler:     (...args: unknown[]) => Promise<CallToolResult>
    description: string
    inputSchema: { shape: Record<string, unknown> }
    annotations: Record<string, boolean>
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool>, server: { _serverInfo: { version: string } } }

const mockPageSource = {
    id:            12_345,
    key:           'Test_Article',
    title:         'Test Article',
    content_model: 'wikitext',
    license:       { url: 'https://creativecommons.org/licenses/by-sa/4.0/', title: 'CC BY-SA 4.0' },
    source:        '== Test ==\nThis is wikitext source content.',
    latest:        { id: 98_765, timestamp: '2024-01-15T10:30:00Z' },
};

const mockArticle = {
    title:        'Test Article',
    extract:      'This is a test article extract.',
    description:  'A test article',
    thumbnail:    { source: 'https://example.com/thumb.jpg' },
    content_urls: {
        desktop: { page: 'https://en.wikipedia.org/wiki/Test_Article' },
    },
};

describe('createWikipediaMCPServer', () => {
    const originalFetch = globalThis.fetch;
    let mockFetch: ReturnType<typeof mock>;

    beforeEach(() => {
        mockFetch = mock(() => Response.json(mockArticle));
        globalThis.fetch = mockFetch as unknown as typeof fetch;
    });

    afterAll(() => {
        globalThis.fetch = originalFetch;
    });

    describe('server metadata', () => {
        test('should create MCP server with correct properties', () => {
            const server = createWikipediaMCPServer();

            expect(server).toBeDefined();
            expect(server.name).toBe('wikipedia');
            expect(server.instance).toBeDefined();
            expect(server.type).toBe('sdk');
            expect((server.instance as unknown as RegisteredToolInstance).server._serverInfo.version).toBe('1.0.0');
        });
    });

    describe('tool registration', () => {
        test('should register getRandomArticle tool with correct description', () => {
            const server = createWikipediaMCPServer();
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.getRandomArticle;

            expect(registeredTool).toBeDefined();
            expect(registeredTool.description).toBe('Fetch a random Wikipedia article summary. Returns structured JSON with title, extract, description, thumbnail URL, and full article URL.');
        });

        test('should have correct annotations on getRandomArticle', () => {
            const server = createWikipediaMCPServer();
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.getRandomArticle;

            expect(registeredTool.annotations).toBeDefined();
            expect(registeredTool.annotations.readOnlyHint).toBe(true);
            expect(registeredTool.annotations.idempotentHint).toBe(false);
        });

        test('should register getArticle tool with correct description', () => {
            const server = createWikipediaMCPServer();
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.getArticle;

            expect(registeredTool).toBeDefined();
            expect(registeredTool.description).toBe('Fetch a Wikipedia article\'s full source content by title. Returns JSON with title, source (wikitext), and metadata.');
            expect(registeredTool.inputSchema.shape.title).toBeDefined();
        });

        test('should have correct annotations on getArticle', () => {
            const server = createWikipediaMCPServer();
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.getArticle;

            expect(registeredTool.annotations).toBeDefined();
            expect(registeredTool.annotations.readOnlyHint).toBe(true);
            expect(registeredTool.annotations.idempotentHint).toBe(true);
        });
    });

    describe('getRandomArticle tool', () => {
        const getHandler = (): ((...args: unknown[]) => Promise<CallToolResult>) => {
            const server = createWikipediaMCPServer();
            return (server.instance as unknown as RegisteredToolInstance)._registeredTools.getRandomArticle.handler;
        };

        test('should return article data on successful fetch', async () => {
            mockFetch = mock(() => Response.json(mockArticle));
            globalThis.fetch = mockFetch as unknown as typeof fetch;
            const handler = getHandler();
            const result = await handler({});

            expect(result.content).toBeDefined();
            expect(result.content).toHaveLength(1);
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed).toEqual(mockArticle);
        });

        test('should return error result on HTTP 403 error', async () => {
            mockFetch = mock(() => Promise.resolve(new Response('Forbidden', { status: 403, statusText: 'Forbidden' })));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            const result = await handler({});

            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(textContent(result.content[0])).toContain('Wikipedia API returned 403: Forbidden');
        });

        test('should return error result on network failure', async () => {
            mockFetch = mock(() => Promise.reject(new Error('Network failure')));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            const result = await handler({});

            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(textContent(result.content[0])).toContain('Network failure');
            expect(mockLogger.warn).toHaveBeenCalledWith({ tool: 'getRandomArticle', error: 'Network failure' }, 'MCP tool error');
        });

        test('should send correct User-Agent headers', async () => {
            mockFetch = mock(() => Response.json(mockArticle));
            globalThis.fetch = mockFetch as unknown as typeof fetch;
            const handler = getHandler();
            await handler({});

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [, fetchOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = fetchOptions.headers as Record<string, string>;
            expect(headers['User-Agent']).toBe('Isambard/1.0 (https://github.com/hughescr/isambard)');
            expect(headers['Api-User-Agent']).toBe('Isambard/1.0 (https://github.com/hughescr/isambard)');
        });

        test('should use redirect: follow option', async () => {
            mockFetch = mock(() => Response.json(mockArticle));
            globalThis.fetch = mockFetch as unknown as typeof fetch;
            const handler = getHandler();
            await handler({});

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [, fetchOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(fetchOptions.redirect).toBe('follow');
        });

        test('should fetch from the correct Wikipedia API URL', async () => {
            mockFetch = mock(() => Response.json(mockArticle));
            globalThis.fetch = mockFetch as unknown as typeof fetch;
            const handler = getHandler();
            await handler({});

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url] = mockFetch.mock.calls[0] as [string];
            expect(url).toBe('https://en.wikipedia.org/api/rest_v1/page/random/summary');
        });
    });

    describe('getArticle tool', () => {
        const getHandler = (): ((...args: unknown[]) => Promise<CallToolResult>) => {
            const server = createWikipediaMCPServer();
            return (server.instance as unknown as RegisteredToolInstance)._registeredTools.getArticle.handler;
        };

        test('should return article source data on successful fetch', async () => {
            mockFetch = mock(() => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            const result = await handler({ title: 'Test Article' });

            expect(result.content).toBeDefined();
            expect(result.content).toHaveLength(1);
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed).toEqual(mockPageSource);
        });

        test.each([
            ['AC/DC', 'AC%2FDC'],
            ['What?', 'What%3F'],
            ['C#', 'C%23'],
            ['Tom & Jerry', 'Tom%20%26%20Jerry'],
        ])('should percent-encode every reserved character of the title %j in the request path', async (title, encoded) => {
            mockFetch = mock((_url: string | URL | Request) => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            await getHandler()({ title });

            expect(mockFetch.mock.calls[0][0]).toBe(`https://en.wikipedia.org/w/rest.php/v1/page/${encoded}`);
        });

        test('should return error result on HTTP 404 error', async () => {
            mockFetch = mock(() => Promise.resolve(new Response('Not Found', { status: 404, statusText: 'Not Found' })));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            const result = await handler({ title: 'Nonexistent_Article' });

            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(textContent(result.content[0])).toContain('Wikipedia API returned 404: Not Found');
        });

        test('should return error result on network failure', async () => {
            mockFetch = mock(() => Promise.reject(new Error('Network failure')));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            const result = await handler({ title: 'Test Article' });

            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(textContent(result.content[0])).toContain('Network failure');
            expect(mockLogger.warn).toHaveBeenCalledWith({ tool: 'getArticle', error: 'Network failure' }, 'MCP tool error');
        });

        test('should send correct User-Agent headers', async () => {
            mockFetch = mock(() => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            await handler({ title: 'Test Article' });

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [, fetchOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = fetchOptions.headers as Record<string, string>;
            expect(headers['User-Agent']).toBe('Isambard/1.0 (https://github.com/hughescr/isambard)');
            expect(headers['Api-User-Agent']).toBe('Isambard/1.0 (https://github.com/hughescr/isambard)');
        });

        test('should use redirect: follow option', async () => {
            mockFetch = mock(() => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            await handler({ title: 'Test Article' });

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [, fetchOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(fetchOptions.redirect).toBe('follow');
        });

        test('should construct correct URL from title parameter', async () => {
            mockFetch = mock(() => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            await handler({ title: 'Quantum_mechanics' });

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url] = mockFetch.mock.calls[0] as [string];
            expect(url).toBe('https://en.wikipedia.org/w/rest.php/v1/page/Quantum_mechanics');
        });

        test('should URL-encode the title with spaces and special characters', async () => {
            mockFetch = mock(() => Response.json(mockPageSource));
            globalThis.fetch = mockFetch as unknown as typeof fetch;

            const handler = getHandler();
            await handler({ title: 'Albert Einstein' });

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url] = mockFetch.mock.calls[0] as [string];
            expect(url).toBe('https://en.wikipedia.org/w/rest.php/v1/page/Albert%20Einstein');
        });
    });
});

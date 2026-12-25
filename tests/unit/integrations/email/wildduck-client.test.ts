import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { stalledResponse } from '../../../helpers/stalled-response';
import { mockLogger } from '../../../setup';
import { FIND_BY_MESSAGE_ID_MAX_PAGES, WildDuckClient, WildDuckError, WildDuckAuthError, isWildDuckAttachmentId, type WildDuckSearchParams } from '@/integrations/email/wildduck-client';

// ---------------------------------------------------------------------------
// Mock global fetch
// ---------------------------------------------------------------------------
const mockFetch = mock(async (_url: string, _options?: RequestInit): Promise<Response> => {
    throw new Error('Fetch not mocked for this test');
});

const originalFetch = globalThis.fetch;

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------
/** Attachment ids WildDuck never issues (its route pattern is `^ATT\d+$`), each with why. */
const INVALID_ATTACHMENT_IDS: [string, unknown][] = [
    ['in another format', 'att-1'],
    ['with anything before ATT', 'xATT1'],
    ['with anything after its digits', 'ATT1x'],
    ['without digits', 'ATT'],
    ['with a non-digit among its digits', 'ATT1a2'],
    ['that is a path', 'ATT1/../../users'],
    ['that is not a string', ['ATT1']],
];

const CLIENT_OPTIONS = {
    url:      'https://wildduck-api.example.com',
    user:     'test@example.com',
    password: 'secret',
};

const AUTH_RESPONSE = {
    success: true,
    id:      'user-abc123',
    token:   'test-auth-token',
};

const MAILBOX_RESPONSE = {
    success: true,
    results: [
        { id: 'mbx-inbox',      path: 'INBOX',      specialUse: String.raw`\Inbox` },
        { id: 'mbx-clean',      path: 'CleanInbox' },
        { id: 'mbx-archive',    path: 'Archive',     specialUse: String.raw`\Archive` },
        { id: 'mbx-sent',       path: 'Sent Mail',   specialUse: String.raw`\Sent` },
        { id: 'mbx-junk',       path: 'Junk',        specialUse: String.raw`\Junk` },
        { id: 'mbx-trash',      path: 'Trash',       specialUse: String.raw`\Trash` },
        { id: 'mbx-drafts',     path: 'Drafts',      specialUse: String.raw`\Drafts` },
        { id: 'mbx-quarantine', path: 'Quarantine' },
        { id: 'mbx-review',     path: 'Review' },
    ],
};

// Mailbox response where server paths differ from logical folder names (e.g. Gmail-style)
const NONSTANDARD_MAILBOX_RESPONSE = {
    success: true,
    results: [
        { id: 'mbx-inbox',      path: 'INBOX',                  specialUse: String.raw`\Inbox` },
        { id: 'mbx-clean',      path: 'CleanInbox' },
        { id: 'mbx-archive',    path: '[Gmail]/All Mail',        specialUse: String.raw`\Archive` },
        { id: 'mbx-sent',       path: '[Gmail]/Sent Mail',       specialUse: String.raw`\Sent` },
        { id: 'mbx-junk',       path: '[Gmail]/Spam',            specialUse: String.raw`\Junk` },
        { id: 'mbx-trash',      path: '[Gmail]/Trash',           specialUse: String.raw`\Trash` },
        { id: 'mbx-drafts',     path: '[Gmail]/Drafts',          specialUse: String.raw`\Drafts` },
        { id: 'mbx-quarantine', path: 'Quarantine' },
        { id: 'mbx-review',     path: 'Review' },
    ],
};

// ---------------------------------------------------------------------------
// Helper to mock a successful JSON response
// ---------------------------------------------------------------------------
function statusText(status: number): string {
    if(status === 200) {
        return 'OK';
    }
    if(status === 400) {
        return 'Bad Request';
    }
    if(status === 401) {
        return 'Unauthorized';
    }
    return 'Error';
}

function makeJsonResponse(body: unknown, status = 200): Response {
    return {
        ok:         status >= 200 && status < 300,
        status,
        statusText: statusText(status),
        headers:    new Headers(),
        json:       async () => body,
        text:       async () => JSON.stringify(body),
    } as unknown as Response;
}

function makeErrorResponseWithBody(body: string, status = 400, headers: Record<string, string> = {}): Response {
    return {
        ok:         false,
        status,
        statusText: statusText(status),
        headers:    new Headers(headers),
        json:       async () => { throw new Error('Not JSON'); },
        text:       async () => body,
    } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('WildDuckClient', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockFetch.mockClear();
        mockLogger.warn.mockClear();
        globalThis.fetch = mockFetch as unknown as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    // -----------------------------------------------------------------------
    // init()
    // -----------------------------------------------------------------------
    describe('init()', () => {
        test('does not finish creating missing folders until the refreshed mailbox map is loaded', async () => {
            jest.useRealTimers();
            const missingReview = { ...MAILBOX_RESPONSE, results: MAILBOX_RESPONSE.results.filter(entry => entry.path !== 'Review') };
            const reloadStarted = Promise.withResolvers<void>();
            const reloadResponse = Promise.withResolvers<Response>();
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse(missingReview))
                .mockResolvedValueOnce(makeJsonResponse({ success: true }))
                .mockImplementationOnce(() => {
                    reloadStarted.resolve();
                    return reloadResponse.promise;
                });
            const client = new WildDuckClient(CLIENT_OPTIONS);
            let completed = false;
            const completion = client.init().finally(() => {
                completed = true;
            });
            try {
                await reloadStarted.promise;
                await drainMicrotasks();
                expect(completed).toBe(false);
            } finally {
                reloadResponse.resolve(makeJsonResponse(MAILBOX_RESPONSE));
                await completion;
            }
            expect(client.getMailboxId('Review')).toBe('mbx-review');
        });

        test('calls POST /authenticate with correct credentials', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();

            expect(mockFetch).toHaveBeenCalledTimes(2);
            const [authUrl, authOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(authUrl).toBe('https://wildduck-api.example.com/authenticate');
            expect(authOptions.method).toBe('POST');
            const body = JSON.parse(authOptions.body as string) as { username: string, password: string, token: boolean };
            expect(body.username).toBe('test@example.com');
            expect(body.password).toBe('secret');
            expect(body.token).toBe(true);
        });

        test('calls GET /users/me/mailboxes after authentication', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();

            const [mailboxUrl, mailboxOptions] = mockFetch.mock.calls[1] as [string, RequestInit];
            expect(mailboxUrl).toBe('https://wildduck-api.example.com/users/me/mailboxes');
            expect(mailboxOptions.method).toBe('GET');
        });

        test('stores auth token in X-Access-Token header for subsequent requests', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();

            const [_mailboxUrl, mailboxOptions] = mockFetch.mock.calls[1] as [string, RequestInit];
            const headers = mailboxOptions.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBe('test-auth-token');
        });

        test('reinitializing replaces both mailbox lookup directions instead of retaining removed mailboxes', async () => {
            const firstMailboxes = {
                ...MAILBOX_RESPONSE,
                results: [...MAILBOX_RESPONSE.results, { id: 'mbx-legacy', path: 'Legacy' }],
            };
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse(firstMailboxes))
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            expect(client.getMailboxId('Legacy')).toBe('mbx-legacy');

            await client.init();
            expect(client.getMailboxId('Legacy')).toBeUndefined();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{
                    id:      1,
                    mailbox: 'mbx-legacy',
                    from:    { address: 'alice@example.com' },
                    to:      [],
                    subject: 'Legacy result',
                    date:    '2025-01-01T10:00:00.000Z',
                }, {
                    id:      2,
                    mailbox: 'mbx-clean',
                    from:    {},
                    to:      [],
                    subject: 'No sender address',
                    date:    '2025-01-01T10:00:00.000Z',
                }],
            }));
            const results = await client.search({});
            expect(results[0]?.message).toBe('mbx-legacy:1');
        });

        test('throws WildDuckAuthError when the token returned is empty', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, id: 'user-abc123', token: '' }));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).rejects.toThrow(WildDuckAuthError);
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        test('treats a mailbox with an empty id as unknown rather than resolving it to an empty id', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...MAILBOX_RESPONSE, results: [...MAILBOX_RESPONSE.results, { id: '', path: 'Hollow' }] }));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            await expect(client.getMailboxCounts('Hollow')).rejects.toThrow('WildDuck: unknown mailbox path: Hollow');
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('throws WildDuckAuthError when no token is returned', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, id: 'user-abc123' }));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).rejects.toThrow('Authentication failed: no token returned');
        });

        test('throws WildDuckError on non-200 auth response', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError on 401 auth response', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Unauthorized' }, 401));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).rejects.toThrow(WildDuckAuthError);
        });

        test('sends Content-Type: application/json header in POST /authenticate', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();

            const [_authUrl, authOptions] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = authOptions.headers as Record<string, string>;
            expect(headers['Content-Type']).toBe('application/json');
        });

        test('does not send X-Access-Token in POST /authenticate when re-authenticating', async () => {
            // First init to get a token
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            // Trigger a 401 on search to force re-auth
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            // Re-auth response
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            // Retry search
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            // The re-auth call (call index 1 after clear) should NOT include old X-Access-Token
            const [_reAuthUrl, reAuthOptions] = mockFetch.mock.calls[1] as [string, RequestInit];
            const headers = reAuthOptions.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // search()
    // -----------------------------------------------------------------------
    describe('search()', () => {
        async function makeSearchInitializedClient(): Promise<WildDuckClient> {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();
            return client;
        }

        test('calls GET /users/me/search, matching a correspondent in From or in To/Cc', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { correspondent: 'alice@example.com' } });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toBe('https://wildduck-api.example.com/users/me/search?or.from=alice%40example.com&or.to=alice%40example.com');
        });

        test('never sends a correspondent as WildDuck\'s q query language, which ignores every other filter', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { correspondent: 'in:Quarantine' }, mailbox: 'CleanInbox' });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(new URL(searchUrl).searchParams.has('q')).toBe(false);
            expect(new URL(searchUrl).searchParams.get('mailbox')).toBe('mbx-clean');
        });

        test('includes content in query params as "query"', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { content: 'meeting' } });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('query=meeting');
        });

        test('includes before date as "dateend"', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { before: '2025-01-15T00:00:00.000Z' } });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('dateend=2025-01-15');
        });

        test('includes since date as "datestart"', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { since: '2025-01-01T00:00:00.000Z' } });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('datestart=2025-01-01');
        });

        test('maps mailbox name to WildDuck ID in query params', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ mailbox: 'CleanInbox' });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('mailbox=mbx-clean');
        });

        test('refuses an unknown mailbox name before any request, rather than searching every mailbox', async () => {
            const client = await makeSearchInitializedClient();

            // 'AllMail' is not in our mailbox map
            const failure = client.search({ mailbox: 'AllMail' });

            await expect(failure).rejects.toThrow(WildDuckError);
            await expect(failure).rejects.toMatchObject({ context: { kind: 'invalid_request' } });
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('includes searchable=true when searchable option is set', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ searchable: true });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('searchable=true');
        });

        test('does not include searchable param when searchable is undefined', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).not.toContain('searchable=');
        });

        test('maps search result mailbox ID to folder name in "FolderName:UID" format', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      42,
                        mailbox: 'mbx-clean',
                        from:    { name: 'Alice', address: 'alice@example.com' },
                        to:      [{ address: 'me@example.com' }],
                        subject: 'Hello',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results).toHaveLength(1);
            expect(results[0]?.message).toBe('CleanInbox:42');
        });

        test('maps named sender address to a structured address', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      1,
                        mailbox: 'mbx-clean',
                        from:    { name: 'Alice Smith', address: 'alice@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results[0]?.from).toEqual({ name: 'Alice Smith', address: 'alice@example.com' });
        });

        test('maps unnamed sender address to a structured address', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      1,
                        mailbox: 'mbx-clean',
                        from:    { address: 'noname@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results[0]?.from).toEqual({ address: 'noname@example.com' });
        });

        test('maps empty raw address objects to null for senders and recipients', async () => {
            const client = await makeSearchInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{
                    id:      1,
                    mailbox: 'mbx-clean',
                    from:    {},
                    to:      [{}, { name: 'Recipient' }],
                    subject: 'Test',
                    date:    '2025-01-01T10:00:00.000Z',
                }],
            }));

            const [result] = await client.search({});
            expect(result.from).toBeNull();
            expect(result.to).toEqual([null, { name: 'Recipient', address: null }]);
        });

        test('maps a name-only sender to a null-address record', async () => {
            const client = await makeSearchInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{
                    id:      1,
                    mailbox: 'mbx-clean',
                    from:    { name: 'Sender' },
                    to:      [],
                    subject: 'Test',
                    date:    '2025-01-01T10:00:00.000Z',
                }],
            }));

            const [result] = await client.search({});
            expect(result.from).toEqual({ name: 'Sender', address: null });
        });

        test('maps recipient addresses to structured values', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      1,
                        mailbox: 'mbx-archive',
                        from:    { address: 'sender@example.com' },
                        to:      [
                            { name: 'Bob', address: 'bob@example.com' },
                            { address: 'carol@example.com' },
                        ],
                        subject: 'Multi-recipient',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results[0]?.to).toEqual([{ name: 'Bob', address: 'bob@example.com' }, { address: 'carol@example.com' }]);
        });

        test('uses raw mailbox value when mailbox ID is not in map', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      5,
                        mailbox: 'mbx-unknown',
                        from:    { address: 'sender@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results[0]?.message).toBe('mbx-unknown:5');
        });

        test('returns empty array when no results', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            const results = await client.search({});

            expect(results).toHaveLength(0);
        });

        test('does not include mailbox param when mailbox is undefined', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).not.toContain('mailbox=');
        });

        test('passes Content-Type header through in GET /search request', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            // GET requests should have method set
            expect(options.method).toBe('GET');
        });

        test('sends search request with correct method GET', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ mailbox: 'CleanInbox' });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.method).toBe('GET');
        });

        test('sends X-Access-Token header with search request', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = options.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBe('test-auth-token');
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeSearchInitializedClient();

            // First search attempt returns 401
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            // Re-authentication succeeds
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            // Retry search succeeds
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      10,
                        mailbox: 'mbx-clean',
                        from:    { address: 'alice@example.com' },
                        to:      [],
                        subject: 'Found it',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            // Should have made 3 calls: search (401), re-auth, retry search
            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(results).toHaveLength(1);
            expect(results[0]?.message).toBe('CleanInbox:10');
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            // Third call (retry search) should use the new token
            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            const headers = options.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-200, non-401 error response', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.search({})).rejects.toThrow(WildDuckError);
        });

        test('throws if re-auth after 401 also fails', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            // Re-auth also fails (no token returned)
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.search({})).rejects.toThrow(WildDuckAuthError);
        });

        test('sends no header.* search param, which WildDuck\'s search would ignore', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { header: { name: 'X-Custom', value: 'test-value' } } as unknown as WildDuckSearchParams['query'] });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).not.toContain('header.');
        });

        test('handles multiple results with mixed mailboxes', async () => {
            const client = await makeSearchInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      1,
                        mailbox: 'mbx-clean',
                        from:    { address: 'alice@example.com' },
                        to:      [],
                        subject: 'First',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                    {
                        id:      2,
                        mailbox: 'mbx-archive',
                        from:    { address: 'bob@example.com' },
                        to:      [],
                        subject: 'Second',
                        date:    '2025-01-02T10:00:00.000Z',
                    },
                ],
            }));

            const results = await client.search({});

            expect(results).toHaveLength(2);
            expect(results[0]?.message).toBe('CleanInbox:1');
            expect(results[1]?.message).toBe('Archive:2');
        });
    });

    // -----------------------------------------------------------------------
    // searchPage()
    // -----------------------------------------------------------------------
    describe('searchPage()', () => {
        const THREAD_ID = '0123456789abcdefABCDEF01';
        const row = (id: number, mailbox: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
            id, mailbox, from: { address: 'alice@example.com' }, to: [{ address: 'me@example.com' }], subject: `Subject ${id}`, date: '2025-01-01T10:00:00.000Z', ...extra,
        });
        const lastUrl = (): URL => new URL((mockFetch.mock.calls.at(-1) as [string, RequestInit])[0]);

        test('asks WildDuck for one page of the given size, after the given cursor, with the same filters', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.searchPage({ query: { content: 'invoice' }, mailbox: 'Archive', limit: 20, next: 'cursor-1' });

            expect(lastUrl().toString()).toBe('https://wildduck-api.example.com/users/me/search?query=invoice&mailbox=mbx-archive&limit=20&next=cursor-1');
            expect((mockFetch.mock.calls.at(-1) as [string, RequestInit])[1].method).toBe('GET');
        });

        test('sends no cursor, thread or order unless asked', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.searchPage({ mailbox: 'CleanInbox', limit: 5 });

            expect(lastUrl().search).toBe('?mailbox=mbx-clean&limit=5');
        });

        test('returns each row with its uid, mailbox id and intro, and WildDuck\'s next cursor', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, nextCursor: 'cursor-2', results: [row(7, 'mbx-clean', { intro: 'Hello there' })] }));

            const page = await client.searchPage({ mailbox: 'CleanInbox', limit: 1 });

            expect(page).toEqual({
                results: [{
                    message:   'CleanInbox:7', uid:       7, mailboxId: 'mbx-clean', intro:     'Hello there',
                    from:      { address: 'alice@example.com' }, to:        [{ address: 'me@example.com' }], subject:   'Subject 7', date:      '2025-01-01T10:00:00.000Z',
                }],
                nextCursor: 'cursor-2',
            });
        });

        test.each([
            ['a decimal string', '42', 42],
            ['zero', '0', 0],
            ['digits with leading zeros', '007', 7],
            ['an empty string', '', Number.NaN],
            ['a non-numeric string', 'abc', Number.NaN],
            ['a hexadecimal string', '0x10', Number.NaN],
            ['a fractional number, which is kept as it is rather than cut to an integer uid', 7.5, 7.5],
        ])('reads a row id that is %s as its numeric uid, or NaN when it is not a decimal number', async (_label, id, uid) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [row(1, 'mbx-clean', { id })] }));

            const page = await client.searchPage({ mailbox: 'CleanInbox', limit: 1 });

            expect(page.results[0]?.uid).toBe(uid);
            expect(page.results[0]?.message).toBe(`CleanInbox:${uid}`);
        });

        test('reads a row without an intro as an empty one', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [row(7, 'mbx-clean')] }));

            const page = await client.searchPage({ mailbox: 'CleanInbox', limit: 1 });

            expect(page.results[0]?.intro).toBe('');
        });

        test.each([
            ['false, as on WildDuck\'s last page', false],
            ['empty', ''],
            ['absent', undefined],
        ])('has no next cursor when WildDuck\'s is %s', async (_label, nextCursor) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, nextCursor, results: [] }));

            const page = await client.searchPage({ mailbox: 'CleanInbox', limit: 1 });

            expect(page).toEqual({ results: [] });
            expect(Object.hasOwn(page, 'nextCursor')).toBe(false);
        });

        test('refuses a page with a row from another mailbox than the one searched', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [row(1, 'mbx-clean'), row(2, 'mbx-quarantine')] }));

            const failure = client.searchPage({ mailbox: 'CleanInbox', limit: 2 });

            await expect(failure).rejects.toThrow(WildDuckError);
            await expect(failure).rejects.toMatchObject({ message: 'WildDuck search returned a message from outside the mailbox searched', context: { kind: 'bad_response' } });
        });

        test('returns rows from every mailbox when no mailbox was given', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [row(1, 'mbx-clean'), row(2, 'mbx-quarantine')] }));

            const page = await client.searchPage({ limit: 2 });

            expect(page.results.map(result => result.mailboxId)).toEqual(['mbx-clean', 'mbx-quarantine']);
        });

        test('searches one thread, oldest first', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.searchPage({ thread: THREAD_ID, order: 'asc', limit: 50 });

            expect(lastUrl().search).toBe(`?limit=50&thread=${THREAD_ID}&order=asc`);
        });

        test.each([
            ['too short', '0123456789abcdef'],
            ['followed by anything', `${THREAD_ID}0`],
            ['not hexadecimal', '0123456789abcdefghijklmn'],
            ['preceded by anything', `x${THREAD_ID}`],
        ])('refuses a thread id that is %s before any request', async (_label, thread) => {
            const client = await makeInitializedClient();

            const failure = client.searchPage({ thread, limit: 50 });

            await expect(failure).rejects.toMatchObject({ message: 'WildDuck: not a valid thread id', context: { kind: 'invalid_request' } });
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('refuses an unknown mailbox before any request', async () => {
            const client = await makeInitializedClient();

            const failure = client.searchPage({ mailbox: 'AllMail', limit: 5 });

            await expect(failure).rejects.toMatchObject({ context: { kind: 'invalid_request' } });
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('retries once after re-authenticating on a 401', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [row(3, 'mbx-clean')] }));

            const page = await client.searchPage({ mailbox: 'CleanInbox', limit: 1 });

            expect(page.results.map(result => result.uid)).toEqual([3]);
        });
    });

    // -----------------------------------------------------------------------
    // shutdown()
    // -----------------------------------------------------------------------
    describe('shutdown()', () => {
        test('calls DELETE /authenticate with X-Access-Token header', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.shutdown();

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/authenticate');
            expect(options.method).toBe('DELETE');
            const headers = options.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBe('test-auth-token');
        });

        test('clears the token after shutdown', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            await client.shutdown();
            mockFetch.mockClear();

            // After shutdown, searching should not include the old token
            // (it will fail because token is null and no X-Access-Token sent)
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));
            await client.search({});

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = options.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBeUndefined();
        });

        test('does not call DELETE if shutdown before init', async () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.shutdown();

            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('sends Content-Type: application/json header in DELETE /authenticate', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            await client.shutdown();

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const headers = options.headers as Record<string, string>;
            expect(headers['Content-Type']).toBe('application/json');
        });

        test('ignores errors during DELETE /authenticate', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            mockFetch.mockRejectedValueOnce(new Error('Network error during logout'));

            // Should not throw
            await expect(client.shutdown()).resolves.toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // Shared helper for initialized client (used by new method tests)
    // -----------------------------------------------------------------------
    async function makeInitializedClient({ clearCalls = true }: { clearCalls?: boolean } = {}): Promise<InstanceType<typeof WildDuckClient>> {
        mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
        mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
        const client = new WildDuckClient(CLIENT_OPTIONS);
        await client.init();
        if(clearCalls) {
            mockFetch.mockClear();
        }
        return client;
    }

    // -----------------------------------------------------------------------
    // makeRequest() — fetch options
    // -----------------------------------------------------------------------
    describe('makeRequest() fetch options', () => {
        test('allows an asynchronous response to arrive before request timeout', async () => {
            // Deferred (not synchronously-resolved) response, simulated via a manually-settled
            // promise rather than a real/fake timer — client.search() attaches the abort listener
            // synchronously during its initial (pre-await) execution, so resolving the gate right
            // after the call still exercises the same "response beats the abort" race.
            const client = await makeInitializedClient();
            const gate = Promise.withResolvers<Response>();
            mockFetch.mockImplementationOnce((_url, options) => {
                const signal = options?.signal;
                const onAbort = (): void => gate.reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
                signal?.addEventListener('abort', onAbort, { once: true });
                return gate.promise.finally(() => signal?.removeEventListener('abort', onAbort));
            });
            const completion = client.search({});
            gate.resolve(makeJsonResponse({ success: true, results: [] }));
            await expect(completion).resolves.toEqual([]);
        });

        test('passes an AbortSignal to fetch for timeout enforcement', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.signal).toBeInstanceOf(AbortSignal);
        });

        test('aborts an in-flight request at exactly 30 seconds, not a millisecond earlier', async () => {
            const client = await makeInitializedClient();
            const gate = Promise.withResolvers<Response>();
            const state = { aborted: false };
            mockFetch.mockImplementationOnce((_url, options) => {
                const signal = options?.signal;
                signal?.addEventListener('abort', () => {
                    state.aborted = true;
                    gate.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
                }, { once: true });
                return gate.promise;
            });

            const completion = client.search({});

            jest.advanceTimersByTime(29_999);
            expect(state.aborted).toBe(false);
            jest.advanceTimersByTime(1);
            expect(state.aborted).toBe(true);
            await expect(completion).rejects.toThrow();
        });

        test('leaves no deadline timer armed after a successful request', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            expect(jest.getTimerCount()).toBe(0);
        });

        test('leaves no deadline timer armed after an HTTP error response', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: false }, 500));

            await expect(client.search({})).rejects.toThrow();

            expect(jest.getTimerCount()).toBe(0);
        });

        test('cancels an unread stalled 401 body before the deadline stands down', async () => {
            const client = await makeInitializedClient();
            const stalled = stalledResponse(401);
            mockFetch.mockResolvedValueOnce(stalled.response);
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({});

            expect(stalled.cancelled()).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('leaves no deadline timer armed after the fetch rejects', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockRejectedValueOnce(new Error('network down'));

            await expect(client.search({})).rejects.toThrow('network down');

            expect(jest.getTimerCount()).toBe(0);
        });

        test('keeps the deadline armed while the response body is still being parsed, then stands it down', async () => {
            const client = await makeInitializedClient();
            const body = Promise.withResolvers<unknown>();
            mockFetch.mockResolvedValueOnce({ ...makeJsonResponse({}), json: async () => body.promise });

            const completion = client.search({});
            for(let tick = 0; tick < 5; tick++) {
                // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask draining so the request reaches the body read
                await Promise.resolve();
            }
            expect(jest.getTimerCount()).toBe(1);

            body.resolve({ success: true, results: [] });
            await completion;

            expect(jest.getTimerCount()).toBe(0);
        });
    });

    // -----------------------------------------------------------------------
    // Deadlines on every request, and an abortable re-authentication wait (#202)
    // -----------------------------------------------------------------------
    describe('request deadlines (#202)', () => {
        /** The next fetch hangs until its signal aborts, then rejects with the abort reason; `signal()` is the signal it was given. */
        function hangNextFetch(): { aborted: () => boolean, signal: () => AbortSignal | undefined } {
            const state: { signal?: AbortSignal } = {};
            mockFetch.mockImplementationOnce(async (_url, options) => {
                const signal = options?.signal ?? undefined;
                state.signal = signal;
                const gate = Promise.withResolvers<Response>();
                signal?.addEventListener('abort', () => {
                    gate.reject(signal.reason);
                }, { once: true });
                return gate.promise;
            });
            return { aborted: () => state.signal?.aborted === true, signal: () => state.signal };
        }

        const unboundedBefore: [string, (client: WildDuckClient, signal?: AbortSignal) => Promise<unknown>][] = [
            ['getMessage', async (client, signal) => client.getMessage('Drafts', 42, signal)],
            ['getFullMessage', async (client, signal) => client.getFullMessage('Drafts', 42, signal)],
            ['getAttachment', async (client, signal) => client.getAttachment('Drafts', 42, 'ATT1', signal)],
        ];

        test.each(unboundedBefore)('%s aborts its request at exactly 30 seconds, not a millisecond earlier', async (_name, call) => {
            const client = await makeInitializedClient();
            const fetchCall = hangNextFetch();

            const completion = call(client);
            await drainMicrotasks();
            jest.advanceTimersByTime(29_999);
            expect(fetchCall.aborted()).toBe(false);
            jest.advanceTimersByTime(1);

            expect(fetchCall.aborted()).toBe(true);
            await expect(completion).rejects.toMatchObject({ name: 'TimeoutError' });
            expect(jest.getTimerCount()).toBe(0);
        });

        test.each(unboundedBefore)('%s keeps the 30 s deadline when the caller passes a signal, and the caller\'s signal also aborts it', async (_name, call) => {
            const client = await makeInitializedClient();
            const caller = new AbortController();
            const timedOut = hangNextFetch();
            const timing = call(client, caller.signal);
            await drainMicrotasks();
            jest.advanceTimersByTime(30_000);
            await expect(timing).rejects.toMatchObject({ name: 'TimeoutError' });

            const cancelled = hangNextFetch();
            const cancelling = call(client, caller.signal);
            await drainMicrotasks();
            expect(cancelled.aborted()).toBe(false);
            caller.abort(new Error('caller gave up'));

            expect(timedOut.aborted()).toBe(true);
            expect(cancelled.aborted()).toBe(true);
            await expect(cancelling).rejects.toThrow('caller gave up');
            expect(jest.getTimerCount()).toBe(0);
        });

        test('getAttachment keeps the deadline armed while its body is read, then stands it down', async () => {
            const client = await makeInitializedClient();
            const body = Promise.withResolvers<ArrayBuffer>();
            mockFetch.mockResolvedValueOnce({ ...makeJsonResponse({}), arrayBuffer: async () => body.promise });

            const completion = client.getAttachment('Drafts', 42, 'ATT1');
            await drainMicrotasks();
            expect(jest.getTimerCount()).toBe(1);
            body.resolve(new TextEncoder().encode('bytes').buffer);

            const bytes = await completion;
            expect(bytes.toString()).toBe('bytes');
            expect(jest.getTimerCount()).toBe(0);
        });

        test('getMessage keeps the deadline armed while its body is parsed, then stands it down', async () => {
            const client = await makeInitializedClient();
            const body = Promise.withResolvers<unknown>();
            mockFetch.mockResolvedValueOnce({ ...makeJsonResponse({}), json: async () => body.promise });

            const completion = client.getMessage('Drafts', 42);
            await drainMicrotasks();
            expect(jest.getTimerCount()).toBe(1);
            body.resolve({ id: 42 });

            expect(await completion).toEqual({ id: 42 });
            expect(jest.getTimerCount()).toBe(0);
        });

        test('getMessage passes through the time WildDuck received the message', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ id: 42, idate: '2026-03-04T05:06:07.000Z', date: '2001-01-01T00:00:00.000Z' }));

            const message = await client.getMessage('Drafts', 42);

            expect(message?.idate).toBe('2026-03-04T05:06:07.000Z');
            expect(message?.date).toBe('2001-01-01T00:00:00.000Z');
        });

        test('getMessage cancels an unread stalled 404 body before its deadline stands down', async () => {
            const client = await makeInitializedClient();
            const stalled = stalledResponse(404);
            mockFetch.mockResolvedValueOnce(stalled.response);

            expect(await client.getMessage('Drafts', 42)).toBeNull();

            expect(stalled.cancelled()).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('getMessage cancels an unread stalled 401 body before its deadline stands down', async () => {
            const client = await makeInitializedClient();
            const stalled = stalledResponse(401);
            mockFetch.mockResolvedValueOnce(stalled.response);
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ id: 42 }));

            expect(await client.getMessage('Drafts', 42)).toEqual({ id: 42 });

            expect(stalled.cancelled()).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        });

        const signalThreaded: [string, (client: WildDuckClient, signal: AbortSignal) => Promise<unknown>][] = [
            ['deleteMessage', async (client, signal) => client.deleteMessage('Drafts', 42, signal)],
            ['uploadReplacingDraft', async (client, signal) => client.uploadReplacingDraft({ from: { address: 'a@example.com' }, subject: 's', text: 't' }, 42, signal)],
            ['getFullMessage', async (client, signal) => client.getFullMessage('Drafts', 42, signal)],
        ];

        test.each(signalThreaded)('%s aborts its request when the caller\'s signal aborts', async (_name, call) => {
            const client = await makeInitializedClient();
            const caller = new AbortController();
            const fetchCall = hangNextFetch();

            const completion = call(client, caller.signal);
            await drainMicrotasks();
            caller.abort(new Error('budget spent'));

            expect(fetchCall.aborted()).toBe(true);
            await expect(completion).rejects.toThrow('budget spent');
        });
    });

    describe('waiting for a shared re-authentication (#202)', () => {
        afterEach(() => {
            mockFetch.mockImplementation(async () => {
                throw new Error('Fetch not mocked for this test');
            });
        });

        /** Every /authenticate waits on `auth`; a request with the old token gets a 401; one with the refreshed token gets `{ id: 42 }`. */
        function expiredTokenServer(auth: Promise<Response>): { authCalls: () => number } {
            let authCalls = 0;
            mockFetch.mockImplementation(async (url, options) => {
                if(url.endsWith('/authenticate')) {
                    authCalls++;
                    return auth;
                }
                const token = (options!.headers as Record<string, string>)['X-Access-Token'];
                return token === 'test-auth-token' ? makeJsonResponse({ error: 'expired' }, 401) : makeJsonResponse({ id: 42 });
            });
            return { authCalls: () => authCalls };
        }

        test('a caller\'s signal ends its own wait without cancelling the re-authentication other callers share', async () => {
            const client = await makeInitializedClient();
            const auth = Promise.withResolvers<Response>();
            const server = expiredTokenServer(auth.promise);
            const caller = new AbortController();

            const abandoned = client.getMessage('Drafts', 1, caller.signal);
            const patient = client.getMessage('Drafts', 2);
            await drainMicrotasks();
            expect(server.authCalls()).toBe(1);
            caller.abort(new DOMException('The operation timed out.', 'TimeoutError'));

            await expect(abandoned).rejects.toMatchObject({ name: 'TimeoutError' });
            auth.resolve(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            expect(await patient).toEqual({ id: 42 });
            expect(server.authCalls()).toBe(1);
            expect(client.getAuthToken()).toBe('refreshed-token');
        });

        test('a re-authentication answered 404 is an auth failure, told apart from a message answered 404', async () => {
            const client = await makeInitializedClient();
            const thrownBy = async (pending: Promise<unknown>): Promise<unknown> => pending.catch((err: unknown) => err);

            expiredTokenServer(Promise.resolve(makeJsonResponse({ error: 'no such route' }, 404)));
            const loginFailure = await thrownBy(client.moveMessage('Drafts', 42, 'Sent Mail'));
            mockFetch.mockImplementation(async () => makeJsonResponse({ error: 'no such message' }, 404));
            const messageFailure = await thrownBy(client.moveMessage('Drafts', 42, 'Sent Mail'));

            expect(loginFailure).toBeInstanceOf(WildDuckError);
            expect((loginFailure as WildDuckError).context).toEqual({ status: 404, kind: 'auth' });
            expect(messageFailure).toBeInstanceOf(WildDuckError);
            expect((messageFailure as WildDuckError).context).toEqual({ status: 404, kind: 'http' });
        });

        test('a caller whose signal stays live waits for the re-authentication and retries once', async () => {
            const client = await makeInitializedClient();
            const auth = Promise.withResolvers<Response>();
            const server = expiredTokenServer(auth.promise);
            const caller = new AbortController();

            const request = client.getMessage('Drafts', 1, caller.signal);
            await drainMicrotasks();
            auth.resolve(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));

            expect(await request).toEqual({ id: 42 });
            expect(server.authCalls()).toBe(1);
            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('stops listening to the caller\'s signal once the re-authentication has settled', async () => {
            const client = await makeInitializedClient();
            expiredTokenServer(Promise.resolve(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' })));
            const caller = new AbortController();
            const added = jest.spyOn(caller.signal, 'addEventListener');
            const removed = jest.spyOn(caller.signal, 'removeEventListener');

            await client.getMessage('Drafts', 1, caller.signal);

            const waits = added.mock.calls.filter(([, listener]) => removed.mock.calls.some(([type, removedListener]) => type === 'abort' && removedListener === listener));
            expect(added.mock.calls.filter(([type]) => type === 'abort').length).toBeGreaterThan(0);
            expect(waits.length).toBe(added.mock.calls.filter(([type]) => type === 'abort').length);
        });

        test('a caller whose signal is already aborted when its 401 arrives starts no re-authentication', async () => {
            const client = await makeInitializedClient();
            const caller = new AbortController();
            const server = expiredTokenServer(Promise.resolve(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' })));
            mockFetch.mockImplementationOnce(async () => {
                caller.abort(new Error('gave up'));
                return makeJsonResponse({ error: 'expired' }, 401);
            });

            await expect(client.getMessage('Drafts', 1, caller.signal)).rejects.toThrow('gave up');

            expect(server.authCalls()).toBe(0);
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        test('a re-authentication that fails after a caller stopped waiting is no unhandled rejection, and reaches the callers still waiting', async () => {
            const client = await makeInitializedClient();
            const auth = Promise.withResolvers<Response>();
            expiredTokenServer(auth.promise);
            const caller = new AbortController();

            const abandoned = client.getMessage('Drafts', 1, caller.signal);
            const patient = client.getMessage('Drafts', 2);
            await drainMicrotasks();
            caller.abort(new Error('gave up'));
            await expect(abandoned).rejects.toThrow('gave up');
            auth.resolve(makeJsonResponse({ success: true }));

            await expect(patient).rejects.toThrow('Authentication failed: no token returned');
        });
    });

    // -----------------------------------------------------------------------
    // getUserAddresses()
    // -----------------------------------------------------------------------
    describe('getUserAddresses()', () => {
        const ADDRESSES_RESPONSE = {
            success: true,
            results: [
                { id: 'addr-1', address: 'isambard@rungie.com', name: 'Isambard', main: true,  tags: ['formal'] },
                { id: 'addr-2', address: 'izzy@rungie.com',     name: 'Izzy',     main: false, tags: ['informal'] },
            ],
        };

        test('calls GET /users/me/addresses with auth token', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(ADDRESSES_RESPONSE));

            await client.getUserAddresses();

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/addresses');
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('uses GET method', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(ADDRESSES_RESPONSE));

            await client.getUserAddresses();

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.method).toBe('GET');
        });

        test('returns mapped address array', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(ADDRESSES_RESPONSE));

            const addresses = await client.getUserAddresses();

            expect(addresses).toHaveLength(2);
            expect(addresses[0]).toEqual({ id: 'addr-1', address: 'isambard@rungie.com', name: 'Isambard', main: true,  tags: ['formal'] });
            expect(addresses[1]).toEqual({ id: 'addr-2', address: 'izzy@rungie.com',     name: 'Izzy',     main: false, tags: ['informal'] });
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(ADDRESSES_RESPONSE));

            const addresses = await client.getUserAddresses();

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(addresses).toHaveLength(2);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(ADDRESSES_RESPONSE));

            await client.getUserAddresses();

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            const headers = options.headers as Record<string, string>;
            expect(headers['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.getUserAddresses()).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            // Re-auth returns no token
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.getUserAddresses()).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // uploadMessage()
    // -----------------------------------------------------------------------
    describe('uploadMessage()', () => {
        const UPLOAD_RESPONSE = { success: true, message: { id: 42, mailbox: 'mbx-drafts', size: 512 }, previousDeleted: false };

        const BASE_PAYLOAD = {
            from:    { name: 'Isambard', address: 'isambard@rungie.com' },
            to:      [{ address: 'recipient@example.com' }],
            subject: 'Hello',
            text:    'Body text',
        };

        test('calls POST /users/me/mailboxes/{mailboxId}/messages with correct URL', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages');
        });

        test('sends POST method with Content-Type application/json', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.method).toBe('POST');
            expect((options.headers as Record<string, string>)['Content-Type']).toBe('application/json');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('sends payload as JSON body', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as typeof BASE_PAYLOAD;
            expect(body.from).toEqual({ name: 'Isambard', address: 'isambard@rungie.com' });
            expect(body.subject).toBe('Hello');
            expect(body.text).toBe('Body text');
        });

        test('resolves replacePrevious mailbox path to mailbox ID in JSON body', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', {
                ...BASE_PAYLOAD,
                replacePrevious: { mailbox: 'Drafts', id: 42 },
            });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as typeof BASE_PAYLOAD & { replacePrevious: { mailbox: string, id: number } };
            expect(body.replacePrevious).toEqual({ mailbox: 'mbx-drafts', id: 42 });
            expect(body.from).toEqual(BASE_PAYLOAD.from);
            expect(body.subject).toBe(BASE_PAYLOAD.subject);
            expect(body.text).toBe(BASE_PAYLOAD.text);
        });

        test('resolves the replacePrevious mailbox on its own, not as the mailbox being uploaded to', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', {
                ...BASE_PAYLOAD,
                replacePrevious: { mailbox: 'CleanInbox', id: 7 },
            });

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages');
            const body = JSON.parse(options.body as string) as { replacePrevious: { mailbox: string, id: number } };
            expect(body.replacePrevious).toEqual({ mailbox: 'mbx-clean', id: 7 });
        });

        test('omits replacePrevious from JSON body when not set', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body.replacePrevious).toBeUndefined();
        });

        test('returns the id from the response', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            const uid = await client.uploadMessage('Drafts', BASE_PAYLOAD);

            expect(uid).toBe(42);
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.uploadMessage('NonExistentFolder', BASE_PAYLOAD)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            const uid = await client.uploadMessage('Drafts', BASE_PAYLOAD);

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(uid).toBe(42);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(UPLOAD_RESPONSE));

            await client.uploadMessage('Drafts', BASE_PAYLOAD);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.uploadMessage('Drafts', BASE_PAYLOAD)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.uploadMessage('Drafts', BASE_PAYLOAD)).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // uploadReplacingDraft() (#158)
    // -----------------------------------------------------------------------
    describe('uploadReplacingDraft()', () => {
        const DRAFT_PAYLOAD = {
            from:     { name: 'Isambard', address: 'isambard@rungie.com' },
            to:       [{ address: 'recipient@example.com' }],
            subject:  'Hello',
            text:     'Body text',
            draft:    true,
            metaData: { approvalCard: { channelId: 'c', messageId: 'm', edits: 1 } },
        };

        test('POSTs the payload to Drafts with replacePrevious naming the old uid in Drafts, and returns the new id and previousDeleted', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, message: { id: 55, mailbox: 'mbx-drafts', size: 1 }, previousDeleted: true }));

            const result = await client.uploadReplacingDraft(DRAFT_PAYLOAD, 42);

            expect(result).toEqual({ id: 55, previousDeleted: true });
            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages');
            expect(options.method).toBe('POST');
            expect(JSON.parse(options.body as string)).toEqual({ ...DRAFT_PAYLOAD, replacePrevious: { mailbox: 'mbx-drafts', id: 42 } });
        });

        test.each([
            ['false', { previousDeleted: false }],
            ['missing', {}],
            ['not a boolean', { previousDeleted: 'yes' }],
        ])('reports previousDeleted false when WildDuck reports it %s', async (_label, extra) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, message: { id: 56, mailbox: 'mbx-drafts', size: 1 }, ...extra }));

            expect(await client.uploadReplacingDraft(DRAFT_PAYLOAD, 42)).toEqual({ id: 56, previousDeleted: false });
        });

        test('retries once on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, message: { id: 57, mailbox: 'mbx-drafts', size: 1 }, previousDeleted: true }));

            expect(await client.uploadReplacingDraft(DRAFT_PAYLOAD, 42)).toEqual({ id: 57, previousDeleted: true });
            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('posts reply threading headers as WildDuck\'s headers list', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, message: { id: 58, mailbox: 'mbx-drafts', size: 1 }, previousDeleted: true }));
            const headers = [{ key: 'In-Reply-To' as const, value: '<p@example.com>' }, { key: 'References' as const, value: '<r@example.com> <p@example.com>' }];

            await client.uploadReplacingDraft({ ...DRAFT_PAYLOAD, headers }, 42);

            const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(JSON.parse(options.body as string)).toEqual({ ...DRAFT_PAYLOAD, headers, replacePrevious: { mailbox: 'mbx-drafts', id: 42 } });
        });
    });

    describe('getThreadingHeaders()', () => {
        const SEARCH_URL = 'https://wildduck-api.example.com/users/me/search?mailbox=mbx-drafts&id=42&includeHeaders=true&limit=1';

        test('searches the mailbox for that one uid with its headers, and returns its In-Reply-To and References', async () => {
            const client = await makeInitializedClient();
            const controller = new AbortController();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ id: 42, mailbox: 'mbx-drafts', headers: { 'in-reply-to': '<p@example.com>', subject: 'x' }, references: ['<p@example.com>'] }] }));

            expect(await client.getThreadingHeaders('Drafts', 42, controller.signal)).toEqual({ inReplyTo: '<p@example.com>', references: ['<p@example.com>'] });

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe(SEARCH_URL);
            expect(options.method).toBe('GET');
            expect(options.signal?.aborted).toBe(false);
            controller.abort();
            expect(options.signal?.aborted).toBe(true);
        });

        test('takes a uid WildDuck lists as a string', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ id: '42', mailbox: 'mbx-drafts', headers: { 'in-reply-to': '<p@example.com>' }, references: [] }] }));

            expect(await client.getThreadingHeaders('Drafts', 42)).toEqual({ inReplyTo: '<p@example.com>', references: [] });
        });

        test('passes a message without headers or References through as unknown values', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ id: 42, mailbox: 'mbx-drafts' }] }));

            expect(await client.getThreadingHeaders('Drafts', 42)).toEqual({ inReplyTo: undefined, references: undefined });
        });

        test.each([
            ['no row', []],
            ['only another uid', [{ id: 43, mailbox: 'mbx-drafts', headers: { 'in-reply-to': '<x@example.com>' } }]],
            ['only a row from another mailbox', [{ id: 42, mailbox: 'mbx-sent', headers: { 'in-reply-to': '<x@example.com>' } }]],
        ])('is null when the search finds %s', async (_label, results) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results }));

            expect(await client.getThreadingHeaders('Drafts', 42)).toBeNull();
        });

        test('re-authenticates once on a 401 and retries', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ id: 42, mailbox: 'mbx-drafts', headers: { 'in-reply-to': '<p@example.com>' }, references: [] }] }));

            expect(await client.getThreadingHeaders('Drafts', 42)).toEqual({ inReplyTo: '<p@example.com>', references: [] });
            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('throws WildDuckError for an unknown mailbox, before any request', async () => {
            const client = await makeInitializedClient();

            await expect(client.getThreadingHeaders('NoSuchFolder', 42)).rejects.toThrow(WildDuckError);
            expect(mockFetch).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // submitMessage()
    // -----------------------------------------------------------------------
    describe('submitMessage()', () => {
        test('calls POST /users/me/mailboxes/{mailboxId}/messages/{uid}/submit', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.submitMessage('Drafts', 99);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages/99/submit');
            expect(options.method).toBe('POST');
        });

        test('propagates a caller abort through the composed request signal', async () => {
            const client = await makeInitializedClient();
            const controller = new AbortController();
            const response = Promise.withResolvers<Response>();
            let observedSignal: AbortSignal | null | undefined;
            mockFetch.mockImplementationOnce(async (_url, options): Promise<Response> => {
                observedSignal = options?.signal;
                return response.promise;
            });

            const submitting = client.submitMessage('Drafts', 99, controller.signal);
            await Promise.resolve();
            controller.abort();

            expect(observedSignal?.aborted).toBe(true);
            response.resolve(makeJsonResponse({ success: true }));
            await submitting;
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.submitMessage('Drafts', 99);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('resolves without value on success', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.submitMessage('Drafts', 99)).resolves.toBeUndefined();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.submitMessage('NonExistentFolder', 99)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.submitMessage('Drafts', 99);

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.submitMessage('Drafts', 99);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.submitMessage('Drafts', 99)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.submitMessage('Drafts', 99)).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // updateMessageMetadata()
    // -----------------------------------------------------------------------
    describe('updateMessageMetadata()', () => {
        const METADATA = { sentMessageId: '<abc@rungie.com>', threadId: 'thread-xyz' };

        test('calls PUT /users/me/mailboxes/{mailboxId}/messages/{uid}', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-sent/messages/7');
            expect(options.method).toBe('PUT');
        });

        test('sends metadata in body as { metaData }', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as { metaData: typeof METADATA };
            expect(body.metaData).toEqual(METADATA);
        });

        test('sends Content-Type application/json header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['Content-Type']).toBe('application/json');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('resolves without value on success', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.updateMessageMetadata('Sent Mail', 7, METADATA)).resolves.toBeUndefined();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.updateMessageMetadata('NonExistentFolder', 7, METADATA)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageMetadata('Sent Mail', 7, METADATA);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.updateMessageMetadata('Sent Mail', 7, METADATA)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.updateMessageMetadata('Sent Mail', 7, METADATA)).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // getMessage()
    // -----------------------------------------------------------------------
    describe('HTTP status on API errors (#108)', () => {
        test.each([404, 500])('a submit answered %i throws a WildDuckError carrying the status, message unchanged', async (status) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('nope', status));

            let thrown: unknown;
            try {
                await client.submitMessage('Drafts', 99);
            } catch (err) {
                thrown = err;
            }

            expect(thrown).toBeInstanceOf(WildDuckError);
            expect((thrown as WildDuckError).message).toBe(`WildDuck API error: ${status} Error: nope`);
            expect((thrown as WildDuckError).context).toEqual({ status, kind: 'http' });
        });

        test('a submit answered 429 with a Retry-After throws a WildDuckError that says when to ask again', async () => {
            const client = await makeInitializedClient();
            jest.setSystemTime(new Date(1_000_000_000));
            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('slow down', 429, { 'Retry-After': '3600' }));

            const thrown = await client.submitMessage('Drafts', 99).catch((error: unknown) => error);

            expect((thrown as WildDuckError).context).toEqual({ status: 429, kind: 'http', retryAtMs: 1_003_600_000 });
        });

        test.each([
            ['getMessage', async (client: WildDuckClient) => client.getMessage('Drafts', 42)],
            ['getFullMessage', async (client: WildDuckClient) => client.getFullMessage('Drafts', 42)],
            ['getAttachment', async (client: WildDuckClient) => client.getAttachment('Drafts', 42, 'ATT1')],
        ] as const)('%s answered 503 throws a WildDuckError carrying the status and kind', async (_name, call) => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('nope', 503));

            const thrown = await call(client).catch((error: unknown) => error);

            expect(thrown).toBeInstanceOf(WildDuckError);
            expect((thrown as WildDuckError).context).toEqual({ status: 503, kind: 'http' });
        });

        test.each([
            ['search', async (client: WildDuckClient) => client.search({})],
            ['getMessage', async (client: WildDuckClient) => client.getMessage('Drafts', 42)],
            ['getAttachment', async (client: WildDuckClient) => client.getAttachment('Drafts', 42, 'ATT1')],
            ['openAttachmentStream', async (client: WildDuckClient) => client.openAttachmentStream('Drafts', 42, 'ATT1')],
        ] as const)('%s refused with a 401 again after re-authenticating throws a WildDuckAuthError of kind auth', async (_name, call) => {
            const client = await makeInitializedClient();
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401))
                .mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'retry-token' }))
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired again' }, 401));

            const thrown = await call(client).catch((error: unknown) => error);

            expect(thrown).toBeInstanceOf(WildDuckAuthError);
            expect((thrown as WildDuckAuthError).context).toEqual({ kind: 'auth' });
        });

        test('a login answered without a token throws a WildDuckAuthError of kind auth', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            const thrown = await new WildDuckClient(CLIENT_OPTIONS).init().catch((error: unknown) => error);

            expect(thrown).toBeInstanceOf(WildDuckAuthError);
            expect((thrown as WildDuckAuthError).context).toEqual({ kind: 'auth' });
        });

        test('an unknown mailbox or an attachment id WildDuck could not have issued is refused before any request, as kind invalid_request', async () => {
            const client = await makeInitializedClient();

            const unknownMailbox = await client.getMessage('Nowhere', 42).catch((error: unknown) => error);
            const badId = await client.getAttachment('Drafts', 42, 'att-1').catch((error: unknown) => error);

            expect((unknownMailbox as WildDuckError).context).toEqual({ kind: 'invalid_request' });
            expect((badId as WildDuckError).context).toEqual({ kind: 'invalid_request' });
            expect(mockFetch).not.toHaveBeenCalled();
        });
    });

    describe('getMessage() cancellation', () => {
        test('passes fetch a signal that the caller\'s signal aborts', async () => {
            const client = await makeInitializedClient();
            const controller = new AbortController();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ id: 42 }));

            await client.getMessage('Drafts', 42, controller.signal);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.signal?.aborted).toBe(false);
            controller.abort();
            expect(options.signal?.aborted).toBe(true);
        });

        test('returns the Message-ID, Date and draft flag the API reports', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ id: 42, messageId: '<a@b>', date: '2026-09-24T10:00:00.000Z', draft: true }));

            expect(await client.getMessage('Drafts', 42)).toEqual({ id: 42, messageId: '<a@b>', date: '2026-09-24T10:00:00.000Z', draft: true });
        });
    });

    describe('findMessageByMessageId()', () => {
        const LIST_URL = 'https://wildduck-api.example.com/users/me/mailboxes/mbx-sent/messages?order=desc&limit=250';

        test('reads the newest page of the mailbox, read and unread alike, and finds an exact Message-ID', async () => {
            const client = await makeInitializedClient();
            const controller = new AbortController();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<other@b>' }, { messageId: '<a@b>' }], nextCursor: false }));

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>', controller.signal)).toBe(true);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe(LIST_URL);
            expect(options.method).toBe('GET');
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
            expect(options.signal?.aborted).toBe(false);
            controller.abort();
            expect(options.signal?.aborted).toBe(true);
        });

        test('follows the next-page cursor and finds a match on page 2', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<other@b>' }], nextCursor: 'cursor 2' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<a@b>' }], nextCursor: 'cursor 3' }));

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(true);

            expect(mockFetch.mock.calls.map(call => call[0])).toEqual([LIST_URL, `${LIST_URL}&next=cursor+2`]);
        });

        test('is false once the last page has no match', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<A@B>' }, {}], nextCursor: 'c2' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [], nextCursor: false }));

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(false);
            expect(mockFetch).toHaveBeenCalledTimes(2);
        });

        test('is false when the listing has no cursor at all', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [] }));

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(false);
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        test('reads at most 4 pages', async () => {
            const client = await makeInitializedClient();
            // A fifth request would hit the unmocked fetch and reject.
            for(let page = 0; page < 4; page++) {
                mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<x@b>' }], nextCursor: `c${page + 2}` }));
            }

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(false);
            expect(mockFetch).toHaveBeenCalledTimes(4);
            expect(FIND_BY_MESSAGE_ID_MAX_PAGES).toBe(4);
        });

        test('finds a match on the fourth page', async () => {
            const client = await makeInitializedClient();
            for(let page = 0; page < 4; page++) {
                mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: page === 3 ? '<a@b>' : '<x@b>' }], nextCursor: `c${page + 2}` }));
            }

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(true);
        });

        test('re-authenticates once on a 401 and retries', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ results: [{ messageId: '<a@b>' }], nextCursor: false }));

            expect(await client.findMessageByMessageId('Sent Mail', '<a@b>')).toBe(true);
            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('throws WildDuckError for an unknown mailbox, before any request', async () => {
            const client = await makeInitializedClient();

            await expect(client.findMessageByMessageId('NoSuchFolder', '<a@b>')).rejects.toThrow(WildDuckError);
            expect(mockFetch).not.toHaveBeenCalled();
        });
    });

    describe('getMessage()', () => {
        const MESSAGE_RESPONSE = {
            success:  true,
            id:       42,
            subject:  'Test subject',
            from:     { address: 'sender@example.com', name: 'Sender' },
            metaData: { threadId: 'thread-abc' },
        };

        test('calls GET /users/me/mailboxes/{mailboxId}/messages/{uid}', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MESSAGE_RESPONSE));

            await client.getMessage('Sent Mail', 42);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-sent/messages/42');
            expect(options.method).toBe('GET');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MESSAGE_RESPONSE));

            await client.getMessage('Sent Mail', 42);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('returns the message on success', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MESSAGE_RESPONSE));

            const msg = await client.getMessage('Sent Mail', 42);

            expect(msg).not.toBeNull();
            expect(msg?.id).toBe(42);
            expect(msg?.subject).toBe('Test subject');
            expect(msg?.from).toEqual({ address: 'sender@example.com', name: 'Sender' });
            expect(msg?.metaData).toEqual({ threadId: 'thread-abc' });
        });

        test('returns null on 404', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Message not found' }, 404));

            const msg = await client.getMessage('Sent Mail', 42);

            expect(msg).toBeNull();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.getMessage('NonExistentFolder', 42)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MESSAGE_RESPONSE));

            const msg = await client.getMessage('Sent Mail', 42);

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(msg?.id).toBe(42);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MESSAGE_RESPONSE));

            await client.getMessage('Sent Mail', 42);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('coalesces concurrent expired-token requests into one authentication', async () => {
            const client = await makeInitializedClient();
            jest.useRealTimers();
            const authResponse = Promise.withResolvers<Response>();
            const allExpiredRequests = Promise.withResolvers<void>();
            let expiredRequests = 0;
            let authCalls = 0;
            mockFetch.mockImplementation(async (url, options) => {
                if(url.endsWith('/authenticate')) {
                    authCalls++;
                    return authResponse.promise;
                }
                const token = (options!.headers as Record<string, string>)['X-Access-Token'];
                if(token === 'test-auth-token') {
                    expiredRequests++;
                    if(expiredRequests === 8) {
                        allExpiredRequests.resolve();
                    }
                    return makeJsonResponse({ error: 'expired' }, 401);
                }
                expect(token).toBe('refreshed-token');
                return makeJsonResponse(MESSAGE_RESPONSE);
            });

            const requests = Array.from({ length: 8 }, (_, index) => client.getMessage('Sent Mail', index + 1));
            await allExpiredRequests.promise;
            await drainMicrotasks();
            expect(authCalls).toBe(1);
            authResponse.resolve(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            const messages = await Promise.all(requests);
            expect(messages).toHaveLength(8);
            expect(messages.every(message => message?.id === 42)).toBe(true);
            expect(authCalls).toBe(1);
            expect(mockFetch).toHaveBeenCalledTimes(17);
        });

        test('uses an already refreshed token when an older 401 arrives late', async () => {
            const client = await makeInitializedClient();
            const lateRequestStarted = Promise.withResolvers<void>();
            const late401 = Promise.withResolvers<Response>();
            let authCalls = 0;
            mockFetch.mockImplementation(async (url, options) => {
                if(url.endsWith('/authenticate')) {
                    authCalls++;
                    return makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' });
                }
                const token = (options!.headers as Record<string, string>)['X-Access-Token'];
                if(token === 'test-auth-token' && url.endsWith('/2')) {
                    lateRequestStarted.resolve();
                    return late401.promise;
                }
                if(token === 'test-auth-token') {
                    return makeJsonResponse({ error: 'expired' }, 401);
                }
                expect(token).toBe('refreshed-token');
                return makeJsonResponse(MESSAGE_RESPONSE);
            });

            const early = client.getMessage('Sent Mail', 1);
            const late = client.getMessage('Sent Mail', 2);
            await lateRequestStarted.promise;
            await early;
            late401.resolve(makeJsonResponse({ error: 'expired' }, 401));
            await late;
            expect(authCalls).toBe(1);
        });

        test('shares refresh failure, then clears the slot for the next retry', async () => {
            const client = await makeInitializedClient();
            jest.useRealTimers();
            const firstAuthResponse = Promise.withResolvers<Response>();
            const allExpiredRequests = Promise.withResolvers<void>();
            let expiredRequests = 0;
            let authCalls = 0;
            mockFetch.mockImplementation(async (url, options) => {
                if(url.endsWith('/authenticate')) {
                    authCalls++;
                    return authCalls === 1
                        ? firstAuthResponse.promise
                        : makeJsonResponse({ ...AUTH_RESPONSE, token: 'retry-token' });
                }
                const token = (options!.headers as Record<string, string>)['X-Access-Token'];
                if(token === 'test-auth-token') {
                    expiredRequests++;
                    if(expiredRequests === 8) {
                        allExpiredRequests.resolve();
                    }
                    return makeJsonResponse({ error: 'expired' }, 401);
                }
                expect(token).toBe('retry-token');
                return makeJsonResponse(MESSAGE_RESPONSE);
            });

            const requests = Array.from({ length: 8 }, (_, index) => client.getMessage('Sent Mail', index + 1));
            await allExpiredRequests.promise;
            await drainMicrotasks();
            expect(authCalls).toBe(1);
            firstAuthResponse.resolve(makeJsonResponse({ success: true }));
            const results = await Promise.allSettled(requests);
            expect(results.every(result => result.status === 'rejected' && result.reason instanceof WildDuckAuthError)).toBe(true);
            expect(authCalls).toBe(1);

            const next = await client.getMessage('Sent Mail', 99);
            expect(next?.id).toBe(42);
            expect(authCalls).toBe(2);
        });

        test('throws WildDuckError on non-2xx non-401 non-404 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.getMessage('Sent Mail', 42)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.getMessage('Sent Mail', 42)).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // getMailboxId()
    // -----------------------------------------------------------------------
    describe('getMailboxId()', () => {
        test('should return mailbox ID for known path', async () => {
            const client = await makeInitializedClient({ clearCalls: false });
            expect(client.getMailboxId('CleanInbox')).toBe('mbx-clean');
        });

        test('should return mailbox ID for Drafts path', async () => {
            const client = await makeInitializedClient({ clearCalls: false });
            expect(client.getMailboxId('Drafts')).toBe('mbx-drafts');
        });

        test('should return undefined for unknown path', async () => {
            const client = await makeInitializedClient({ clearCalls: false });
            expect(client.getMailboxId('NonExistent')).toBeUndefined();
        });

        test('should return undefined before init()', () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            expect(client.getMailboxId('CleanInbox')).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // specialUse-based mailbox resolution
    // -----------------------------------------------------------------------
    describe('specialUse-based mailbox resolution', () => {
        async function makeClientWithNonstandardPaths(): Promise<WildDuckClient> {
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse(NONSTANDARD_MAILBOX_RESPONSE));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();
            return client;
        }

        test('resolves logical folder name via specialUse when server path differs', async () => {
            // 'Sent Mail' logical name resolves via \\Sent flag, even though actual path is '[Gmail]/Sent Mail'
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('Sent Mail')).toBe('mbx-sent');
        });

        test(String.raw`resolves Drafts via \Drafts specialUse flag`, async () => {
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('Drafts')).toBe('mbx-drafts');
        });

        test(String.raw`resolves Junk via \Junk specialUse flag`, async () => {
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('Junk')).toBe('mbx-junk');
        });

        test(String.raw`resolves Trash via \Trash specialUse flag`, async () => {
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('Trash')).toBe('mbx-trash');
        });

        test(String.raw`resolves Archive via \Archive specialUse flag`, async () => {
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('Archive')).toBe('mbx-archive');
        });

        test(String.raw`resolves INBOX via \Inbox specialUse flag`, async () => {
            const client = await makeClientWithNonstandardPaths();
            expect(client.getMailboxId('INBOX')).toBe('mbx-inbox');
        });

        test(String.raw`maps the logical INBOX name from a nonstandard \Inbox path`, async () => {
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse({
                    ...NONSTANDARD_MAILBOX_RESPONSE,
                    results: NONSTANDARD_MAILBOX_RESPONSE.results.map(mailbox => (mailbox.id === 'mbx-inbox'
                        ? { ...mailbox, path: '[Provider]/Primary' }
                        : mailbox)),
                }));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            expect(client.getMailboxId('INBOX')).toBe('mbx-inbox');
        });

        test('can call getMessage with logical folder name when path differs', async () => {
            const client = await makeClientWithNonstandardPaths();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success:  true,
                id:       99,
                subject:  'Test',
                from:     { address: 'sender@example.com', name: 'Sender' },
                metaData: {},
            }));

            const msg = await client.getMessage('Sent Mail', 99);

            const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
            // Should use the WildDuck mailbox ID (mbx-sent), not the server path
            expect(url).toContain('mbx-sent');
            expect(msg?.id).toBe(99);
        });

        test('path mapping still works for non-special folders (no specialUse)', async () => {
            const client = await makeClientWithNonstandardPaths();
            // CleanInbox has no specialUse, still resolves by path
            expect(client.getMailboxId('CleanInbox')).toBe('mbx-clean');
        });

        test('specialUse mapping does not conflict with path mapping when both are valid', async () => {
            // Standard paths — both path and specialUse resolve to the same mailbox
            const client = await makeInitializedClient();
            expect(client.getMailboxId('Sent Mail')).toBe('mbx-sent');
            expect(client.getMailboxId('Drafts')).toBe('mbx-drafts');
        });

        test('mailboxes without specialUse are still accessible by path', async () => {
            const client = await makeClientWithNonstandardPaths();
            // Quarantine has no specialUse, so path '[Gmail]/...'-style would break it,
            // but Quarantine path IS 'Quarantine' so it maps directly
            expect(client.getMailboxId('Quarantine')).toBe('mbx-quarantine');
        });

        test('unknown specialUse value does not create spurious map entries', async () => {
            // Mailbox with a specialUse value not in SPECIAL_USE_FLAGS should not pollute the map
            // Include all required folders plus a custom one with unknown specialUse
            mockFetch
                .mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE))
                .mockResolvedValueOnce(makeJsonResponse({
                    success: true,
                    results: [
                        ...MAILBOX_RESPONSE.results,
                        { id: 'mbx-custom', path: 'CustomFolder', specialUse: String.raw`\Custom` },
                    ],
                }));
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();
            mockFetch.mockClear();

            // The path-based lookup works
            expect(client.getMailboxId('CustomFolder')).toBe('mbx-custom');
            // But no spurious 'undefined' key is added (\\Custom is not in SPECIAL_USE_FLAGS)
            expect(client.getMailboxId('undefined')).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // deleteMessage()
    // -----------------------------------------------------------------------
    describe('deleteMessage()', () => {
        test('calls DELETE /users/me/mailboxes/{mailboxId}/messages/{uid}', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.deleteMessage('Drafts', 42);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages/42');
            expect(options.method).toBe('DELETE');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.deleteMessage('Drafts', 42);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('resolves without value on success', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.deleteMessage('Drafts', 42)).resolves.toBeUndefined();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.deleteMessage('NonExistentFolder', 42)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.deleteMessage('Drafts', 42);

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.deleteMessage('Drafts', 42);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.deleteMessage('Drafts', 42)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.deleteMessage('Drafts', 42)).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // updateMessageFlags()
    // -----------------------------------------------------------------------
    describe('updateMessageFlags()', () => {
        test('calls PUT /users/me/mailboxes/{mailboxId}/messages/{uid} with addFlags only', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] });

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages/42');
            expect(options.method).toBe('PUT');
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body.addFlags).toEqual(['TestFlag']);
            expect(body.removeFlags).toBeUndefined();
        });

        test('calls PUT with removeFlags only', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { removeFlags: ['TestFlag'] });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body.removeFlags).toEqual(['TestFlag']);
            expect(body.addFlags).toBeUndefined();
        });

        test('calls PUT with both addFlags and removeFlags', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['A'], removeFlags: ['B'] });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body.addFlags).toEqual(['A']);
            expect(body.removeFlags).toEqual(['B']);
        });

        test('sends only the flag fields even when the options object carries extra properties', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            // A non-literal argument bypasses TS excess-property checks, as a caller forwarding a wider
            // object would. WildDuck's PUT message endpoint also accepts seen/expires/moveTo, so the
            // client must whitelist the flag fields rather than forward the options verbatim.
            const wideOptions = { addFlags: ['A'], seen: true, expires: '2026-01-01T00:00:00Z' };
            await client.updateMessageFlags('Drafts', 42, wideOptions);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body).toEqual({ addFlags: ['A'] });
        });

        test('sends Content-Type application/json header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['Content-Type']).toBe('application/json');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] });

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('resolves without value on success', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] })).resolves.toBeUndefined();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.updateMessageFlags('NonExistentFolder', 42, { addFlags: ['TestFlag'] })).rejects.toThrow('WildDuck: unknown mailbox path: NonExistentFolder');
        });

        test.each([
            ['no flag lists', {}],
            ['an empty addFlags list', { addFlags: [] }],
            ['an empty removeFlags list', { removeFlags: [] }],
            ['two empty lists', { addFlags: [], removeFlags: [] }],
        ])('does not issue a request when neither flag operation has values (%s)', async (_label, flags) => {
            const client = await makeInitializedClient();

            await client.updateMessageFlags('Drafts', 42, flags);

            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] });

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] });

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] })).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.updateMessageFlags('Drafts', 42, { addFlags: ['TestFlag'] })).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // getMailboxCounts()
    // -----------------------------------------------------------------------
    describe('getMailboxCounts()', () => {
        const MAILBOX_INFO_RESPONSE = { success: true, total: 15, unseen: 3 };

        test('calls GET /users/me/mailboxes/{mailboxId} with correct URL', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_INFO_RESPONSE));

            await client.getMailboxCounts('CleanInbox');

            expect(mockFetch).toHaveBeenCalledTimes(1);
            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-clean');
            expect(options.method).toBe('GET');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_INFO_RESPONSE));

            await client.getMailboxCounts('CleanInbox');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('returns total and unseen from response', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_INFO_RESPONSE));

            const result = await client.getMailboxCounts('CleanInbox');

            expect(result).toEqual({ total: 15, unseen: 3 });
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.getMailboxCounts('NonExistentFolder')).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_INFO_RESPONSE));

            await client.getMailboxCounts('CleanInbox');

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_INFO_RESPONSE));

            await client.getMailboxCounts('CleanInbox');

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.getMailboxCounts('CleanInbox')).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.getMailboxCounts('CleanInbox')).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // keyword in SearchCriteria
    // -----------------------------------------------------------------------
    describe('search() with keyword criteria', () => {
        test('includes keyword in URL query params', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            await client.search({ query: { keyword: 'TestFlag' } });

            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('keyword=TestFlag');
        });
    });

    // -----------------------------------------------------------------------
    // searchByKeyword()
    // -----------------------------------------------------------------------
    describe('searchByKeyword()', () => {
        test('calls search() with keyword query restricted to the specified mailbox', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      42,
                        mailbox: 'mbx-clean',
                        from:    { address: 'alice@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                    {
                        id:      99,
                        mailbox: 'mbx-clean',
                        from:    { address: 'bob@example.com' },
                        to:      [],
                        subject: 'Another',
                        date:    '2025-01-02T10:00:00.000Z',
                    },
                ],
            }));

            const uids = await client.searchByKeyword('CleanInbox', 'TestFlag');

            // Verify search was called with keyword and mailbox restriction
            const [searchUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(searchUrl).toContain('keyword=TestFlag');
            expect(searchUrl).toContain('mailbox=mbx-clean');
            expect(searchUrl).not.toContain('searchable=');
            // Verify UIDs are correctly parsed (separator between mailbox and UID)
            expect(uids).toEqual([42, 99]);
        });

        test('returns empty array when no results', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, results: [] }));

            const uids = await client.searchByKeyword('CleanInbox', 'SomeFlag');

            expect(uids).toEqual([]);
        });

        test('filters out results with no colon in message field (returns 0, filtered)', async () => {
            const client = await makeInitializedClient();

            // Construct a response where mapSearchResult produces a message without a colon
            // This happens when the mailbox name itself contains no colon and the format is wrong
            // We simulate by mocking search() — but easier to test via an injected malformed result
            // The message field format is 'FolderName:UID' — if mailboxMap returns undefined
            // for the mailboxId, folderName = mailboxId itself (which may lack a colon)
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      'abc',  // non-numeric string ID produces NaN → 0 after parseInt
                        mailbox: 'mbx-clean',
                        from:    { address: 'sender@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const uids = await client.searchByKeyword('CleanInbox', 'TestFlag');

            // parseInt('abc', 10) = NaN, which is not > 0, so filtered out
            expect(uids).toEqual([]);
        });

        test('parses UID correctly when mailbox name contains colon-like chars via lastIndexOf', async () => {
            const client = await makeInitializedClient();

            // The message format is 'FolderName:UID' — lastIndexOf(':') handles colons in folder names
            // Simulate a result where the folder name resolves to something with a colon
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [
                    {
                        id:      7,
                        mailbox: 'mbx-unknown',  // Not in mailboxMap, so folderName = 'mbx-unknown'
                        from:    { address: 'test@example.com' },
                        to:      [],
                        subject: 'Test',
                        date:    '2025-01-01T10:00:00.000Z',
                    },
                ],
            }));

            const uids = await client.searchByKeyword('CleanInbox', 'TestFlag');

            // 'mbx-unknown:7' → lastIndexOf(':') finds the colon → UID = 7
            expect(uids).toEqual([7]);
        });

        test('rejects a malformed result without its folder-to-UID separator', async () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            client.search = mock(async () => [{
                message: '42',
                from:    { address: 'sender@example.com' },
                to:      [],
                subject: 'Malformed upstream result',
                date:    '2025-01-01T10:00:00.000Z',
            }]);

            await expect(client.searchByKeyword('CleanInbox', 'TestFlag')).resolves.toEqual([]);
        });

        test('excludes the non-positive UID zero from keyword results', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{
                    id:      0,
                    mailbox: 'mbx-clean',
                    from:    { address: 'sender@example.com' },
                    to:      [],
                    subject: 'Zero UID',
                    date:    '2025-01-01T10:00:00.000Z',
                }],
            }));

            await expect(client.searchByKeyword('CleanInbox', 'TestFlag')).resolves.toEqual([]);
        });

        test('includes UID one as the first valid positive message identifier', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{ id: 1, mailbox: 'mbx-clean', from: {}, to: [], subject: 'First', date: '2025-01-01T10:00:00.000Z' }],
            }));

            await expect(client.searchByKeyword('CleanInbox', 'TestFlag')).resolves.toEqual([1]);
        });

        test('includes a decimal string server ID as its numeric UID', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{ id: '42', mailbox: 'mbx-clean', from: {}, to: [], subject: 'String ID', date: '2025-01-01T10:00:00.000Z' }],
            }));

            await expect(client.searchByKeyword('CleanInbox', 'TestFlag')).resolves.toEqual([42]);
        });

        test('splits on the last colon so a folder path containing a colon still yields its UID', async () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            client.search = mock(async () => [{
                message: 'Work:Projects:42',
                from:    { address: 'sender@example.com' },
                to:      [],
                subject: 'Colon in folder name',
                date:    '2025-01-01T10:00:00.000Z',
            }]);

            await expect(client.searchByKeyword('Work:Projects', 'TestFlag')).resolves.toEqual([42]);
        });

        test('rejects a fractional UID suffix', async () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            client.search = mock(async () => [{
                message: 'CleanInbox:7.5',
                from:    { address: 'sender@example.com' },
                to:      [],
                subject: 'Fractional suffix',
                date:    '2025-01-01T10:00:00.000Z',
            }]);

            const uids = await client.searchByKeyword('CleanInbox', 'TestFlag');

            expect(uids).toEqual([]);
        });

        test('does not reinterpret a hexadecimal-looking server ID as a decimal UID', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                results: [{ id: '0x10', mailbox: 'mbx-clean', from: {}, to: [], subject: 'Malformed', date: '2025-01-01T10:00:00.000Z' }],
            }));

            await expect(client.searchByKeyword('CleanInbox', 'TestFlag')).resolves.toEqual([]);
        });
    });

    // -----------------------------------------------------------------------
    // getFullMessage() — empty body
    // -----------------------------------------------------------------------
    describe('getFullMessage() — empty body', () => {
        test('returns empty string bodyText when both text and html are absent', async () => {
            const client = await makeInitializedClient();

            const noBody = {
                success: true,
                id:      42,
                from:    { address: 'alice@example.com' },
                to:      [{ address: 'me@example.com' }],
                cc:      [],
                subject: 'No body',
                date:    '2025-01-15T10:00:00.000Z',
                // text and html intentionally omitted
                headers: {},
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noBody));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('');
        });
    });

    describe('getFullMessage() — addresses', () => {
        test('keeps the case of the From, To and Cc addresses, and the names only when there is one', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                id:      42,
                date:    '2025-01-15T10:00:00.000Z',
                from:    { name: 'Alice', address: 'Alice@Example.COM' },
                to:      [{ address: 'Bob@Example.com' }, { name: '', address: 'Carol@Example.com' }],
                cc:      [{ name: 'Dave', address: 'DAVE@example.com' }],
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.from).toStrictEqual({ address: 'Alice@Example.COM', name: 'Alice' });
            expect(result?.to).toStrictEqual([{ address: 'Bob@Example.com' }, { address: 'Carol@Example.com' }]);
            expect(result?.cc).toStrictEqual([{ address: 'DAVE@example.com', name: 'Dave' }]);
        });
    });

    describe('getFullMessage() — HTML body', () => {
        /** A message GET answering with these body parts. */
        const bodyResponse = (parts: { text?: string, html?: string[] }): Response => makeJsonResponse({ success: true, id: 42, date: '2025-01-15T10:00:00.000Z', ...parts });

        test('builds the body from the HTML part when there is one, so its links reach Izzy even when the text part omits them', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(bodyResponse({
                text: 'New papers\nPaper A\nPaper B',
                html: ['<p>New papers</p><ul><li><a href="https://philpapers.org/rec/A">Paper A</a></li><li><a href="https://philpapers.org/rec/B">Paper B</a></li></ul>'],
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('New papers\n\n * Paper A [https://philpapers.org/rec/A]\n * Paper B [https://philpapers.org/rec/B]');
        });

        test('joins every HTML part WildDuck returns, one per line, without throwing', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(bodyResponse({ html: ['<p>First part</p>', '<p>Second part</p>'] }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('First part\n\nSecond part');
        });

        test('uses the text part when the HTML yields nothing', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(bodyResponse({ text: 'Plain words', html: ['<div style="display:none">hidden</div><img src="https://t.example/p.gif">'] }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('Plain words');
        });

        test('says where the body was cut, after the cut', async () => {
            const client = new WildDuckClient({ ...CLIENT_OPTIONS, maxBodySizeBytes: 5 });
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            await client.init();
            mockFetch.mockResolvedValueOnce(bodyResponse({ html: ['<p>abcdefgh</p>'] }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('abcde\n[body truncated: showing the first 5 of 8 bytes]');
        });

        test('keeps a long unbroken HTML text line intact instead of applying display wrapping', async () => {
            const client = await makeInitializedClient();
            const body = 'a long plain-text sentence that contains ordinary spaces and exceeds the default display wrapping width by a useful margin';
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                success: true,
                id:      42,
                date:    '2025-01-15T10:00:00.000Z',
                html:    [`<p>${body}</p>`],
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe(body);
            expect(result?.bodyText).not.toContain('\n');
        });
    });

    // -----------------------------------------------------------------------
    // Error body included in WildDuckError message
    // -----------------------------------------------------------------------
    describe('error body included in WildDuckError', () => {
        test('makeRequest includes response body in WildDuckError message when body is non-empty', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('{"error":"validation failed"}', 400));

            await expect(client.search({})).rejects.toThrow('WildDuck API error: 400 Bad Request: {"error":"validation failed"}');
        });

        test('makeRequest does not append colon when body is empty string', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('', 400));

            let caughtError: unknown;
            try {
                await client.search({});
            } catch (err) {
                caughtError = err;
            }
            expect(caughtError).toBeInstanceOf(WildDuckError);
            expect((caughtError as WildDuckError).message).not.toContain(':Bad Request:');
            expect((caughtError as WildDuckError).message).toMatch(/400 Bad Request$/);
            expect((caughtError as WildDuckError).message).toBe('WildDuck API error: 400 Bad Request');
        });

        test('makeRequestNullable includes response body in WildDuckError message when body is non-empty', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('{"error":"mailbox not found"}', 400));

            await expect(client.getMessage('Drafts', 42)).rejects.toThrow('mailbox not found');
        });

        test('makeRequestNullable does not append colon when body is empty string', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('', 400));

            let caughtError: unknown;
            try {
                await client.getMessage('Drafts', 42);
            } catch (err) {
                caughtError = err;
            }
            expect(caughtError).toBeInstanceOf(WildDuckError);
            expect((caughtError as WildDuckError).message).not.toContain(':Bad Request:');
            expect((caughtError as WildDuckError).message).toMatch(/400 Bad Request$/);
            expect((caughtError as WildDuckError).message).toBe('WildDuck API error: 400 Bad Request');
        });

        test('makeRequestBuffer preserves the authentication and response details in errors', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('attachment unavailable', 400));
            await expect(client.getAttachment('CleanInbox', 42, 'ATT1')).rejects.toThrow('WildDuck API error: 400 Bad Request: attachment unavailable');

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            await expect(client.getAttachment('CleanInbox', 42, 'ATT1')).rejects.toThrow('Authentication failed: no token returned');
        });

        test('makeRequestBuffer omits an error-body suffix when the attachment response body is empty', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('', 400));

            let caughtError: unknown;
            try {
                await client.getAttachment('CleanInbox', 42, 'ATT1');
            } catch (err) {
                caughtError = err;
            }
            expect(caughtError).toBeInstanceOf(WildDuckError);
            expect((caughtError as WildDuckError).message).toBe('WildDuck API error: 400 Bad Request');
        });

        test('preserves the final 401 diagnostic after a retry for every request shape', async () => {
            const client = await makeInitializedClient();

            mockFetch
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401))
                .mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'retry-search' }))
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired again' }, 401));
            await expect(client.search({})).rejects.toThrow('WildDuck authentication failed (401)');

            mockFetch
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401))
                .mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'retry-message' }))
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired again' }, 401));
            await expect(client.getMessage('CleanInbox', 42)).rejects.toThrow('WildDuck authentication failed (401)');

            mockFetch
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401))
                .mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'retry-attachment' }))
                .mockResolvedValueOnce(makeJsonResponse({ error: 'expired again' }, 401));
            await expect(client.getAttachment('CleanInbox', 42, 'ATT1')).rejects.toThrow('WildDuck authentication failed (401)');
        });
    });

    // -----------------------------------------------------------------------
    // Error class tests
    // -----------------------------------------------------------------------
    describe('WildDuckError', () => {
        test('is an instance of Error', () => {
            const err = new WildDuckError('test');
            expect(err).toBeInstanceOf(Error);
        });

        test('has correct name', () => {
            const err = new WildDuckError('test');
            expect(err.name).toBe('WildDuckError');
        });

        test('preserves message', () => {
            const err = new WildDuckError('Something went wrong');
            expect(err.message).toBe('Something went wrong');
        });
    });

    describe('WildDuckAuthError', () => {
        test('is an instance of WildDuckError', () => {
            const err = new WildDuckAuthError('auth failed');
            expect(err).toBeInstanceOf(WildDuckError);
        });

        test('has correct name', () => {
            const err = new WildDuckAuthError('auth failed');
            expect(err.name).toBe('WildDuckAuthError');
        });
    });

    // -----------------------------------------------------------------------
    // init() folder validation
    // -----------------------------------------------------------------------
    describe('init() folder validation', () => {
        test('succeeds when all required folders are present', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).resolves.toBeUndefined();
        });

        test('creates missing required folder via POST /users/me/mailboxes', async () => {
            const missingReview = {
                success: true,
                results: MAILBOX_RESPONSE.results.filter(m => m.path !== 'Review'),
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(missingReview));
            // POST to create Review folder
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            // Second loadMailboxes after creation
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).resolves.toBeUndefined();

            // Verify the POST call was made to create the mailbox
            const calls = mockFetch.mock.calls as [string, RequestInit][];
            const postCall = calls.find(([url, opts]) => url === 'https://wildduck-api.example.com/users/me/mailboxes' && opts.method === 'POST');
            expect(postCall).toBeDefined();
            expect((postCall![1].headers as Record<string, string>)['Content-Type']).toBe('application/json');
            const body = JSON.parse(postCall![1].body as string) as { path: string };
            expect(body.path).toBe('Review');
        });

        test('creates multiple missing folders when several are absent', async () => {
            const missingMany = {
                success: true,
                results: MAILBOX_RESPONSE.results.filter(m => m.path !== 'Review' && m.path !== 'Quarantine'),
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(missingMany));
            // POST to create first missing folder
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            // POST to create second missing folder
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            // Second loadMailboxes after creation
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).resolves.toBeUndefined();

            const calls = mockFetch.mock.calls as [string, RequestInit][];
            const postCalls = calls.filter(([url, opts]) => url === 'https://wildduck-api.example.com/users/me/mailboxes' && opts.method === 'POST');
            expect(postCalls).toHaveLength(2);
        });

        for(const status of [403, 429]) {
            test(`stops queued folder creation and waits for the admitted sibling after ${status}`, async () => {
                jest.useRealTimers();
                const secondStarted = Promise.withResolvers<void>();
                const secondGate = Promise.withResolvers<Response>();
                const firstFailed = Promise.withResolvers<void>();
                const missingMany = {
                    success: true,
                    results: MAILBOX_RESPONSE.results.filter(m => !['Review', 'Quarantine', 'Drafts'].includes(m.path)),
                };
                let postCount = 0;
                let mailboxReads = 0;
                mockFetch.mockImplementation(async (url, options) => {
                    if(url.endsWith('/authenticate')) {
                        return makeJsonResponse(AUTH_RESPONSE);
                    }
                    if(options?.method === 'GET') {
                        mailboxReads++;
                        return makeJsonResponse(missingMany);
                    }
                    postCount++;
                    if(postCount === 1) {
                        await secondStarted.promise;
                        firstFailed.resolve();
                        return makeErrorResponseWithBody('folder creation denied', status);
                    }
                    if(postCount === 2) {
                        secondStarted.resolve();
                        return secondGate.promise;
                    }
                    throw new Error('queued folder must not start');
                });
                const client = new WildDuckClient(CLIENT_OPTIONS);
                const pending = client.init();
                let settled = false;
                void pending.finally(() => {
                    settled = true;
                }).catch(() => undefined);

                await firstFailed.promise;
                await drainMicrotasks();
                expect(settled).toBe(false);
                expect(postCount).toBe(2);
                secondGate.resolve(makeJsonResponse({ success: true }));
                await expect(pending).rejects.toThrow(String(status));
                expect(postCount).toBe(2);
                expect(mailboxReads).toBe(1);
            });
        }

        for(const firstReason of [null, undefined]) {
            test(`preserves a ${String(firstReason)} fetch rejection after the admitted sibling settles`, async () => {
                jest.useRealTimers();
                const firstGate = Promise.withResolvers<Response>();
                const secondGate = Promise.withResolvers<Response>();
                const secondStarted = Promise.withResolvers<void>();
                const missingMany = {
                    success: true,
                    results: MAILBOX_RESPONSE.results.filter(m => !['Review', 'Quarantine', 'Drafts'].includes(m.path)),
                };
                let postCount = 0;
                mockFetch.mockImplementation(async (url, options) => {
                    if(url.endsWith('/authenticate')) {
                        return makeJsonResponse(AUTH_RESPONSE);
                    }
                    if(options?.method === 'GET') {
                        return makeJsonResponse(missingMany);
                    }
                    postCount++;
                    if(postCount === 1) {
                        return firstGate.promise;
                    }
                    if(postCount === 2) {
                        secondStarted.resolve();
                        return secondGate.promise;
                    }
                    throw new Error('queued folder must not start');
                });
                const client = new WildDuckClient(CLIENT_OPTIONS);
                const pending = client.init();
                let settled = false;
                void pending.finally(() => {
                    settled = true;
                }).catch(() => undefined);

                await secondStarted.promise;
                firstGate.reject(firstReason);
                await drainMicrotasks();
                expect(settled).toBe(false);
                expect(postCount).toBe(2);
                secondGate.reject(new Error('later sibling failure'));
                let caught = false;
                try {
                    await pending;
                } catch (error) {
                    caught = true;
                    expect(error).toBe(firstReason);
                }
                expect(caught).toBe(true);
                expect(postCount).toBe(2);
            });
        }

        test('does not call POST when all required folders are present', async () => {
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await client.init();

            // Only 2 calls: authenticate + loadMailboxes (no POST for creation)
            expect(mockFetch).toHaveBeenCalledTimes(2);
        });

        test('retries createMailbox on 401 by re-authenticating', async () => {
            const missingReview = {
                success: true,
                results: MAILBOX_RESPONSE.results.filter(m => m.path !== 'Review'),
            };
            // authenticate, loadMailboxes, POST (401), re-authenticate, POST (success), loadMailboxes
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(missingReview));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).resolves.toBeUndefined();

            expect(mockFetch).toHaveBeenCalledTimes(6);
        });

        test('propagates non-auth error from createMailbox without retry', async () => {
            const missingReview = {
                success: true,
                results: MAILBOX_RESPONSE.results.filter(m => m.path !== 'Review'),
            };
            // authenticate, loadMailboxes, POST (500 server error)
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(missingReview));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Internal server error' }, 500));

            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.init()).rejects.toThrow(WildDuckError);

            // Only 3 calls: authenticate + loadMailboxes + failed POST (no re-authenticate)
            expect(mockFetch).toHaveBeenCalledTimes(3);
        });
    });

    // -----------------------------------------------------------------------
    // getAuthToken()
    // -----------------------------------------------------------------------
    describe('getAuthToken()', () => {
        test('returns null before init()', () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            expect(client.getAuthToken()).toBeNull();
        });

        test('returns the token after init()', async () => {
            const client = await makeInitializedClient();
            expect(client.getAuthToken()).toBe('test-auth-token');
        });

        test('returns null after shutdown()', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            await client.shutdown();

            expect(client.getAuthToken()).toBeNull();
        });
    });

    // -----------------------------------------------------------------------
    // getApiUrl()
    // -----------------------------------------------------------------------
    describe('getApiUrl()', () => {
        test('returns the base URL provided in options', () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            expect(client.getApiUrl()).toBe('https://wildduck-api.example.com');
        });

        test('returns the base URL after init()', async () => {
            const client = await makeInitializedClient();
            expect(client.getApiUrl()).toBe('https://wildduck-api.example.com');
        });
    });

    // -----------------------------------------------------------------------
    // moveMessage()
    // -----------------------------------------------------------------------
    describe('moveMessage()', () => {
        test('calls PUT /users/me/mailboxes/{sourceId}/messages/{uid} with moveTo', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await client.moveMessage('CleanInbox', 42, 'Archive');

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-clean/messages/42');
            expect(options.method).toBe('PUT');
            const body = JSON.parse(options.body as string) as Record<string, unknown>;
            expect(body.moveTo).toBe('mbx-archive');
        });

        test('sends Content-Type application/json header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await client.moveMessage('CleanInbox', 42, 'Archive');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['Content-Type']).toBe('application/json');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await client.moveMessage('CleanInbox', 42, 'Archive');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('resolves with the destination uid WildDuck assigned in the new mailbox', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await expect(client.moveMessage('CleanInbox', 42, 'Archive')).resolves.toBe(99);
        });

        test('matches the source uid explicitly rather than assuming a single-pair response', async () => {
            const client = await makeInitializedClient();

            // Out-of-order/multi-pair response — must not just take id[0].
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[7, 1000], [42, 99]] }));

            await expect(client.moveMessage('CleanInbox', 42, 'Archive')).resolves.toBe(99);
        });

        test('throws WildDuckError when the response has no id field', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive' }));

            let thrown: unknown;
            try {
                await client.moveMessage('CleanInbox', 42, 'Archive');
                throw new Error('expected moveMessage to throw');
            } catch (err) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(WildDuckError);
            expect((thrown as WildDuckError).message).toBe('WildDuck move response missing destination uid for source uid 42');
            expect((thrown as WildDuckError).context).toEqual({ kind: 'bad_response', sourceMailbox: 'CleanInbox', uid: 42, destMailbox: 'Archive' });
        });

        test('throws WildDuckError when no pair matches the source uid', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[7, 1000]] }));

            let thrown: unknown;
            try {
                await client.moveMessage('CleanInbox', 42, 'Archive');
                throw new Error('expected moveMessage to throw');
            } catch (err) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(WildDuckError);
            expect((thrown as WildDuckError).message).toBe('WildDuck move response missing destination uid for source uid 42');
            expect((thrown as WildDuckError).context).toEqual({ kind: 'bad_response', sourceMailbox: 'CleanInbox', uid: 42, destMailbox: 'Archive' });
        });

        test('throws WildDuckError when the destination uid is not a number', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, null]] }));

            let thrown: unknown;
            try {
                await client.moveMessage('CleanInbox', 42, 'Archive');
                throw new Error('expected moveMessage to throw');
            } catch (err) {
                thrown = err;
            }
            expect(thrown).toBeInstanceOf(WildDuckError);
            expect((thrown as WildDuckError).message).toBe('WildDuck move response missing destination uid for source uid 42');
            expect((thrown as WildDuckError).context).toEqual({ kind: 'bad_response', sourceMailbox: 'CleanInbox', uid: 42, destMailbox: 'Archive' });
        });

        test('throws WildDuckError when source mailbox not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.moveMessage('NonExistent', 42, 'Archive')).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckError when dest mailbox not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.moveMessage('CleanInbox', 42, 'NonExistent')).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await client.moveMessage('CleanInbox', 42, 'Archive');

            expect(mockFetch).toHaveBeenCalledTimes(3);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await client.moveMessage('CleanInbox', 42, 'Archive');

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.moveMessage('CleanInbox', 42, 'Archive')).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true, mailbox: 'mbx-archive', id: [[42, 99]] }));

            await expect(client.moveMessage('CleanInbox', 42, 'Archive')).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // listMessages()
    // -----------------------------------------------------------------------
    describe('listMessages()', () => {
        const LIST_RESPONSE = {
            success: true,
            results: [
                {
                    id:          10,
                    from:        { address: 'alice@example.com', name: 'Alice' },
                    subject:     'Hello',
                    date:        '2025-01-01T10:00:00.000Z',
                    intro:       'Hello there...',
                    attachments: [],
                },
                {
                    id:          11,
                    from:        { address: 'bob@example.com' },
                    subject:     'World',
                    date:        '2025-01-02T10:00:00.000Z',
                    intro:       'World news...',
                    attachments: [{ filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 120 }],
                },
            ],
        };

        test('calls GET /users/me/mailboxes/{mailboxId}/messages with default params', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            await client.listMessages('CleanInbox');

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toContain('https://wildduck-api.example.com/users/me/mailboxes/mbx-clean/messages');
            expect(options.method).toBe('GET');
        });

        test.each([
            ['unseen=true'],
            ['limit=20'],
            ['order=asc'],
        ] as const)('includes %s in default query params', async (param) => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            await client.listMessages('CleanInbox');

            const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toContain(param);
        });

        test('respects custom options: unseen=false, limit=50, order=desc', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            await client.listMessages('CleanInbox', { unseen: false, limit: 50, order: 'desc' });

            const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toContain('unseen=false');
            expect(url).toContain('limit=50');
            expect(url).toContain('order=desc');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            await client.listMessages('CleanInbox');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('returns mapped WildDuckMessageSummary array', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            const results = await client.listMessages('CleanInbox');

            expect(results).toHaveLength(2);
            expect(results[0]).toEqual({
                id:          10,
                from:        { address: 'alice@example.com', name: 'Alice' },
                subject:     'Hello',
                date:        '2025-01-01T10:00:00.000Z',
                intro:       'Hello there...',
                attachments: [],
            });
            expect(results[1]).toEqual({
                id:          11,
                from:        { address: 'bob@example.com' },
                subject:     'World',
                date:        '2025-01-02T10:00:00.000Z',
                intro:       'World news...',
                attachments: [{ filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 120 }],
            });
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.listMessages('NonExistentFolder')).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            const results = await client.listMessages('CleanInbox');

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(results).toHaveLength(2);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(LIST_RESPONSE));

            await client.listMessages('CleanInbox');

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.listMessages('CleanInbox')).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.listMessages('CleanInbox')).rejects.toThrow(WildDuckAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // getFullMessage()
    // -----------------------------------------------------------------------
    describe('getFullMessage()', () => {
        const FULL_MESSAGE_RESPONSE = {
            success:     true,
            id:          42,
            messageId:   '<abc123@example.com>',
            from:        { address: 'alice@example.com', name: 'Alice' },
            to:          [{ address: 'me@example.com', name: 'Me' }],
            cc:          [{ address: 'cc@example.com' }],
            subject:     'Test Subject',
            date:        '2025-01-15T10:00:00.000Z',
            text:        'Plain text body here.',
            attachments: [],
            replyTo:     { address: 'reply@example.com' },
            headers:     {
                'message-id':             '<abc123@example.com>',
                'in-reply-to':            '<prev@example.com>',
                'authentication-results': 'dkim=pass',
                'x-rspamd-report':        'report-data',
                'x-rspamd-score':         '1.5',
            },
            verificationResults: {
                spf:  'example.com',
                dkim: 'example.com',
                tls:  { name: 'TLS_AES_256', standardName: 'TLS_AES_256', version: 'TLSv1.3' },
                arc:  false,
                bimi: false,
            },
        };

        test('calls GET /users/me/mailboxes/{mailboxId}/messages/{uid}', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            await client.getFullMessage('CleanInbox', 42);

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-clean/messages/42');
            expect(options.method).toBe('GET');
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            await client.getFullMessage('CleanInbox', 42);

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('maps response to EmailMetadata', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result).not.toBeNull();
            expect(result?.uid).toBe(42);
            expect(result?.messageId).toBe('<abc123@example.com>');
            expect(result?.from).toEqual({ address: 'alice@example.com', name: 'Alice' });
            expect(result?.to).toEqual([{ address: 'me@example.com', name: 'Me' }]);
            expect(result?.cc).toEqual([{ address: 'cc@example.com' }]);
            expect(result?.subject).toBe('Test Subject');
            expect(result?.date).toEqual(new Date('2025-01-15T10:00:00.000Z'));
            expect(result?.bodyText).toBe('Plain text body here.');
            expect(result?.hasAttachments).toBe(false);
            expect(result?.attachments).toEqual([]);
            expect(result?.verificationResults).toEqual({ spf: 'example.com', dkim: 'example.com' });
        });

        test('maps verificationResults when not present → undefined', async () => {
            const client = await makeInitializedClient();

            const noVerification = { ...FULL_MESSAGE_RESPONSE, verificationResults: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noVerification));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.verificationResults).toBeUndefined();
        });

        test('maps verificationResults with false values', async () => {
            const client = await makeInitializedClient();

            const falseVerification = {
                ...FULL_MESSAGE_RESPONSE,
                verificationResults: { spf: false as const, dkim: false as const, tls: {}, arc: false, bimi: false },
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(falseVerification));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.verificationResults).toEqual({ spf: false, dkim: false });
        });

        test('maps headers to EmailHeaders', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.headers.messageId).toBe('<abc123@example.com>');
            expect(result?.headers.inReplyTo).toBe('<prev@example.com>');
            expect(result?.headers.replyTo).toBe('reply@example.com');
            expect(result?.headers.authenticationResults).toBe('dkim=pass');
            expect(result?.headers.xRspamdReport).toBe('report-data');
            expect(result?.headers.xRspamdScore).toBe('1.5');
        });

        test('omits a blank reply-to address rather than emitting a blank Reply-To header', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                ...FULL_MESSAGE_RESPONSE,
                replyTo: { address: '' },
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.headers.replyTo).toBeUndefined();
        });

        test('omits a blank x-rspamd-score header rather than emitting a blank score', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                ...FULL_MESSAGE_RESPONSE,
                headers: { ...FULL_MESSAGE_RESPONSE.headers, 'x-rspamd-score': '' },
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.headers.xRspamdScore).toBeUndefined();
        });

        test('preserves every line of the X-Rspamd report header', async () => {
            const client = await makeInitializedClient();
            const report = 'R_SPF_ALLOW(-0.20)\nDKIM_SIGNED(0.00)\nDMARC_POLICY_ALLOW(-0.50)';
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                ...FULL_MESSAGE_RESPONSE,
                headers: { ...FULL_MESSAGE_RESPONSE.headers, 'x-rspamd-report': report },
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.headers.xRspamdReport).toBe(report);
        });

        test('sets hasAttachments=true when attachments present', async () => {
            const client = await makeInitializedClient();

            const withAttachments = {
                ...FULL_MESSAGE_RESPONSE,
                attachments: [{ id: 'ATT1', filename: 'file.pdf', contentType: 'application/pdf', sizeKb: 100 }],
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(withAttachments));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.hasAttachments).toBe(true);
        });

        test('converts HTML to text when no text body', async () => {
            const client = await makeInitializedClient();

            const htmlOnly = {
                ...FULL_MESSAGE_RESPONSE,
                text: undefined,
                html: ['<h1>Hello</h1><p>World</p>'],
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(htmlOnly));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('Hello\n\nWorld');
        });

        test('truncates body at maxBodySizeBytes and says so', async () => {
            const client = new WildDuckClient({ ...CLIENT_OPTIONS, maxBodySizeBytes: 10 });
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            await client.init();
            mockFetch.mockClear();

            const longBody = { ...FULL_MESSAGE_RESPONSE, text: 'A'.repeat(100) };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(longBody));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe(`${'A'.repeat(10)}\n[body truncated: showing the first 10 of 100 bytes]`);
        });

        test('keeps the whole body text beside the cut one, so only readers of fullBodyText see more', async () => {
            const client = new WildDuckClient({ ...CLIENT_OPTIONS, maxBodySizeBytes: 10 });
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            await client.init();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...FULL_MESSAGE_RESPONSE, text: 'A'.repeat(100) }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.fullBodyText).toBe('A'.repeat(100));
            expect(result?.bodyText).toBe(`${'A'.repeat(10)}\n[body truncated: showing the first 10 of 100 bytes]`);
        });

        test('has no fullBodyText key when the body was not cut', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...FULL_MESSAGE_RESPONSE, text: 'short' }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('short');
            expect(result).not.toHaveProperty('fullBodyText');
        });

        test('uses the documented 50,000-byte default body limit', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...FULL_MESSAGE_RESPONSE, text: 'A'.repeat(50_001) }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe(`${'A'.repeat(50_000)}\n[body truncated: showing the first 50000 of 50001 bytes]`);
        });

        test('truncates at valid UTF-8 boundary when cutting inside a multi-byte character', async () => {
            // 'あ' is 3 bytes (0xE3 0x81 0x82) — maxBodySizeBytes=5 would cut into second char
            // Content: 'あいう' = 9 bytes; limit=5 → would cut at byte 5 (middle of 'い')
            // The UTF-8 loop should back up to byte 3, yielding just 'あ'
            const client = new WildDuckClient({ ...CLIENT_OPTIONS, maxBodySizeBytes: 5 });
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            await client.init();
            mockFetch.mockClear();

            const multibyteBody = { ...FULL_MESSAGE_RESPONSE, text: 'あいう' };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(multibyteBody));

            const result = await client.getFullMessage('CleanInbox', 42);

            // Result must be valid UTF-8 (no partial multi-byte sequences)
            expect(result?.bodyText).toBe('あ\n[body truncated: showing the first 3 of 9 bytes]');
        });

        test('backs up exactly one byte when the cut lands on the continuation byte of a 2-byte character', async () => {
            // 'aé' is 3 bytes (0x61 0xC3 0xA9); limit=2 cuts on the continuation byte 0xA9.
            // Backing up one byte lands on the lead byte 0xC3 and stops, yielding 'a'.
            const client = new WildDuckClient({ ...CLIENT_OPTIONS, maxBodySizeBytes: 2 });
            mockFetch.mockResolvedValueOnce(makeJsonResponse(AUTH_RESPONSE));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(MAILBOX_RESPONSE));
            await client.init();
            mockFetch.mockClear();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...FULL_MESSAGE_RESPONSE, text: 'aé' }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.bodyText).toBe('a\n[body truncated: showing the first 1 of 3 bytes]');
        });

        test('keeps spf and dkim verification results on their own keys', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                ...FULL_MESSAGE_RESPONSE,
                verificationResults: { spf: 'spf.example.com', dkim: 'dkim.example.com', tls: {}, arc: false, bimi: false },
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.verificationResults).toEqual({ spf: 'spf.example.com', dkim: 'dkim.example.com' });
        });

        test('normalises to/cc recipients, dropping an empty display name', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({
                ...FULL_MESSAGE_RESPONSE,
                to: [{ address: 'me@example.com', name: '' }],
                cc: [{ address: 'cc@example.com', name: '' }],
            }));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.to).toStrictEqual([{ address: 'me@example.com' }]);
            expect(result?.cc).toStrictEqual([{ address: 'cc@example.com' }]);
        });

        test('uses messageId from headers when messageId field missing', async () => {
            const client = await makeInitializedClient();

            const noTopLevelMsgId = {
                ...FULL_MESSAGE_RESPONSE,
                messageId: undefined,
                headers:   { 'message-id': '<from-header@example.com>' },
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noTopLevelMsgId));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.messageId).toBe('<from-header@example.com>');
        });

        test('returns empty string messageId when both fields missing', async () => {
            const client = await makeInitializedClient();

            const noMsgId = { ...FULL_MESSAGE_RESPONSE, messageId: undefined, headers: {} };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noMsgId));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.messageId).toBe('');
        });

        test('returns empty string subject when subject missing', async () => {
            const client = await makeInitializedClient();

            const noSubject = { ...FULL_MESSAGE_RESPONSE, subject: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noSubject));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.subject).toBe('');
        });

        test('returns null on 404', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Not found' }, 404));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result).toBeNull();
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.getFullMessage('NonExistentFolder', 42)).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(result?.uid).toBe(42);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse(FULL_MESSAGE_RESPONSE));

            await client.getFullMessage('CleanInbox', 42);

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 non-404 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Server error' }, 500));

            await expect(client.getFullMessage('CleanInbox', 42)).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.getFullMessage('CleanInbox', 42)).rejects.toThrow(WildDuckAuthError);
        });

        test('uses empty address when from field is absent', async () => {
            const client = await makeInitializedClient();

            const noFrom = { ...FULL_MESSAGE_RESPONSE, from: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noFrom));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.from).toEqual({ address: '' });
        });

        test('preserves angle brackets in plain text body (not processed as HTML)', async () => {
            const client = await makeInitializedClient();

            // Plain text email with a literal < character (like a code snippet or email address)
            // If treated as HTML, html-to-text would strip or transform it; as plain text it is preserved
            const plainWithAngles = {
                ...FULL_MESSAGE_RESPONSE,
                text: 'Reply to <user@example.com> or <admin@example.com>',
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(plainWithAngles));

            const result = await client.getFullMessage('CleanInbox', 42);

            // Plain text must be returned as-is, with angle brackets preserved
            expect(result?.bodyText).toContain('<user@example.com>');
            expect(result?.bodyText).toContain('<admin@example.com>');
        });

        test('returns empty to array when to field is absent', async () => {
            const client = await makeInitializedClient();

            const noTo = { ...FULL_MESSAGE_RESPONSE, to: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noTo));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.to).toEqual([]);
        });

        test('returns empty cc array when cc field is absent', async () => {
            const client = await makeInitializedClient();

            const noCc = { ...FULL_MESSAGE_RESPONSE, cc: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noCc));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.cc).toEqual([]);
        });

        test('returns empty attachmentMeta when attachments field is absent', async () => {
            const client = await makeInitializedClient();

            const noAttachments = { ...FULL_MESSAGE_RESPONSE, attachments: undefined };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noAttachments));

            const result = await client.getFullMessage('CleanInbox', 42);

            expect(result?.attachmentMeta).toEqual([]);
            expect(result?.hasAttachments).toBe(false);
        });

        test('converts HTML to plain text stripping tags when html body present', async () => {
            const client = await makeInitializedClient();

            const htmlOnly = {
                ...FULL_MESSAGE_RESPONSE,
                text: undefined,
                html: ['<h1>Hello</h1><p>World</p>'],
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(htmlOnly));

            const result = await client.getFullMessage('CleanInbox', 42);

            // html-to-text strips HTML tags; raw HTML would contain '<h1>'
            expect(result?.bodyText).not.toContain('<h1>');
            expect(result?.bodyText).not.toContain('<p>');
        });

        test('omits name from address when name is absent', async () => {
            const client = await makeInitializedClient();

            const noName = {
                ...FULL_MESSAGE_RESPONSE,
                from: { address: 'noname@example.com' },
            };
            mockFetch.mockResolvedValueOnce(makeJsonResponse(noName));

            const result = await client.getFullMessage('CleanInbox', 42);

            // Should not have name property at all
            expect(result?.from).toEqual({ address: 'noname@example.com' });
            expect((result!.from as unknown as Record<string, unknown>).name).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // getAttachment()
    // -----------------------------------------------------------------------
    describe('getAttachment()', () => {
        function makeBufferResponse(data: Buffer, status = 200): Response {
            return {
                ok:          status >= 200 && status < 300,
                status,
                statusText:  statusText(status),
                arrayBuffer: async () => data.buffer,
                text:        async () => data.toString('utf8'),
            } as unknown as Response;
        }

        test('calls GET /users/me/mailboxes/{mailboxId}/messages/{uid}/attachments/{attachmentId}', async () => {
            const client = await makeInitializedClient();

            const data = Buffer.from('attachment data here');
            mockFetch.mockResolvedValueOnce(makeBufferResponse(data));

            await client.getAttachment('CleanInbox', 42, 'ATT1');

            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-clean/messages/42/attachments/ATT1');
            expect(options.method).toBe('GET');
        });

        test('passes the request a signal the caller\'s signal aborts, and a deadline signal when none is given', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeBufferResponse(Buffer.from('a')));
            mockFetch.mockResolvedValueOnce(makeBufferResponse(Buffer.from('b')));
            const controller = new AbortController();

            await client.getAttachment('Drafts', 42, 'ATT00001', controller.signal);
            await client.getAttachment('Drafts', 42, 'ATT00002');

            const [[, withSignal], [, withoutSignal]] = mockFetch.mock.calls as [string, RequestInit][];
            controller.abort();
            expect(withSignal.signal?.aborted).toBe(true);
            expect(withoutSignal.signal).toBeInstanceOf(AbortSignal);
            expect(withoutSignal.signal?.aborted).toBe(false);
        });

        test('sends auth token header', async () => {
            const client = await makeInitializedClient();

            const data = Buffer.from('attachment data here');
            mockFetch.mockResolvedValueOnce(makeBufferResponse(data));

            await client.getAttachment('CleanInbox', 42, 'ATT1');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('test-auth-token');
        });

        test('returns Buffer of attachment data', async () => {
            const client = await makeInitializedClient();

            const data = Buffer.from('binary attachment content');
            mockFetch.mockResolvedValueOnce(makeBufferResponse(data));

            const result = await client.getAttachment('CleanInbox', 42, 'ATT1');

            expect(result).toBeInstanceOf(Buffer);
            expect(result.toString('utf8')).toBe('binary attachment content');
        });

        test('throws WildDuckError when mailboxPath not in map', async () => {
            const client = await makeInitializedClient();

            await expect(client.getAttachment('NonExistentFolder', 42, 'ATT1')).rejects.toThrow(WildDuckError);
        });

        test('retries on 401 by re-authenticating', async () => {
            const client = await makeInitializedClient();

            const data = Buffer.from('data');
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'new-token' }));
            mockFetch.mockResolvedValueOnce(makeBufferResponse(data));

            const result = await client.getAttachment('CleanInbox', 42, 'ATT1');

            expect(mockFetch).toHaveBeenCalledTimes(3);
            expect(result).toBeInstanceOf(Buffer);
        });

        test('uses new token on retry after 401', async () => {
            const client = await makeInitializedClient();

            const data = Buffer.from('data');
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeBufferResponse(data));

            await client.getAttachment('CleanInbox', 42, 'ATT1');

            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect((options.headers as Record<string, string>)['X-Access-Token']).toBe('refreshed-token');
        });

        test('throws WildDuckError on non-2xx non-401 error', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce({
                ok:         false,
                status:     500,
                statusText: 'Error',
                headers:    new Headers(),
                text:       () => 'Internal Error',
            } as unknown as Response);

            await expect(client.getAttachment('CleanInbox', 42, 'ATT1')).rejects.toThrow(WildDuckError);
        });

        test('throws WildDuckAuthError when re-auth fails after 401', async () => {
            const client = await makeInitializedClient();

            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'Token expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));

            await expect(client.getAttachment('CleanInbox', 42, 'ATT1')).rejects.toThrow(WildDuckAuthError);
        });

        test('fetches an id of ATT and several digits', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeBufferResponse(Buffer.from('x')));

            await client.getAttachment('Drafts', 42, 'ATT00012');

            expect((mockFetch.mock.calls[0] as [string])[0]).toEndWith('/attachments/ATT00012');
        });

        test.each(INVALID_ATTACHMENT_IDS)('refuses an attachment id %s before any request', async (_label, id) => {
            const client = await makeInitializedClient();

            const err = await client.getAttachment('Drafts', 42, id as string).catch((error: unknown) => error);

            expect(err).toBeInstanceOf(WildDuckError);
            expect((err as WildDuckError).message).toBe('WildDuck: not a valid attachment id');
            expect(mockFetch).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // openAttachmentStream() (#158 draft preview)
    // -----------------------------------------------------------------------
    describe('openAttachmentStream()', () => {
        function streamResponse(headers: Record<string, string> = {}, status = 200): { response: Response, body: ReadableStream<Uint8Array>, cancel: ReturnType<typeof mock> } {
            const cancel = mock(async () => {});
            const body = { cancel } as unknown as ReadableStream<Uint8Array>;
            const response = {
                ok:         status >= 200 && status < 300,
                status,
                statusText: statusText(status),
                headers:    new Headers(headers),
                body,
                text:       async () => '',
            } as unknown as Response;
            return { response, body, cancel };
        }

        test('GETs the attachment with the access token and returns its body unread, with its length', async () => {
            const client = await makeInitializedClient();
            const { response, body } = streamResponse({ 'content-length': '1234' });
            mockFetch.mockResolvedValueOnce(response);

            const result = await client.openAttachmentStream('Drafts', 42, 'ATT00001');

            expect(result).toStrictEqual({ status: 200, body, contentLength: 1234 });
            expect(result?.body).toBe(body);
            const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(url).toBe('https://wildduck-api.example.com/users/me/mailboxes/mbx-drafts/messages/42/attachments/ATT00001');
            expect(options.method).toBe('GET');
            expect(options.headers).toEqual({ 'X-Access-Token': 'test-auth-token' });
        });

        test.each([
            ['absent', {}],
            ['not a plain integer', { 'content-length': '12abc' }],
            ['prefixed', { 'content-length': 'x12' }],
            ['empty', { 'content-length': '' }],
            ['for an encoded body', { 'content-length': '10', 'content-encoding': 'gzip' }],
        ])('omits the length when it is %s', async (_label, headers) => {
            const client = await makeInitializedClient();
            const { response, body } = streamResponse(headers);
            mockFetch.mockResolvedValueOnce(response);

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00001')).toStrictEqual({ status: 200, body });
        });

        test('reports a zero length', async () => {
            const client = await makeInitializedClient();
            const { response, body } = streamResponse({ 'content-length': '0' });
            mockFetch.mockResolvedValueOnce(response);

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00001')).toStrictEqual({ status: 200, body, contentLength: 0 });
        });

        test.each([201, 204, 206, 299])('returns a %i response unread with its status, for the caller to judge', async (status) => {
            const client = await makeInitializedClient();
            const { response, body, cancel } = streamResponse({ 'content-length': '3' }, status);
            mockFetch.mockResolvedValueOnce(response);

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00001')).toStrictEqual({ status, body, contentLength: 3 });
            expect(cancel).not.toHaveBeenCalled();
        });

        test('returns a body-less response as a null body with its status', async () => {
            const client = await makeInitializedClient();
            const { response } = streamResponse({}, 204);
            mockFetch.mockResolvedValueOnce({ ...response, headers: response.headers, body: null });

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00001')).toStrictEqual({ status: 204, body: null });
        });

        test('returns null for a 404 and releases the response body', async () => {
            const client = await makeInitializedClient();
            const { response, cancel } = streamResponse({}, 404);
            mockFetch.mockResolvedValueOnce(response);

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00009')).toBeNull();
            expect(cancel).toHaveBeenCalledTimes(1);
        });

        test('does not return from a 404 until the response body has been released', async () => {
            const client = await makeInitializedClient();
            const { response, cancel } = streamResponse({}, 404);
            const released = Promise.withResolvers<undefined>();
            cancel.mockImplementation(async () => released.promise);
            mockFetch.mockResolvedValueOnce(response);

            const pending = client.openAttachmentStream('Drafts', 42, 'ATT00009');
            await drainMicrotasks();
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(Bun.peek.status(pending)).toBe('pending');
            released.resolve(undefined);
            expect(await pending).toBeNull();
        });

        test('throws an explained WildDuckAuthError when the retry after re-authenticating is refused too', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401));

            const err = await client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error);

            expect(err).toBeInstanceOf(WildDuckAuthError);
            expect((err as WildDuckAuthError).message).toBe('WildDuck authentication failed (401)');
        });

        test('cancels an unread stalled 401 body on both attempts', async () => {
            const client = await makeInitializedClient();
            const first = stalledResponse(401);
            const second = stalledResponse(401);
            mockFetch.mockResolvedValueOnce(first.response);
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(second.response);

            await expect(client.openAttachmentStream('Drafts', 42, 'ATT00001')).rejects.toBeInstanceOf(WildDuckAuthError);

            expect(first.cancelled()).toBe(true);
            expect(second.cancelled()).toBe(true);
        });

        test('returns null for a 404 with no body, logging nothing', async () => {
            const client = await makeInitializedClient();
            mockLogger.debug.mockClear();
            mockFetch.mockResolvedValueOnce({ ...makeJsonResponse({}, 404), body: null });

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00009')).toBeNull();
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        test('throws a WildDuckError carrying only the status for other failures, cancelling the body unread', async () => {
            const client = await makeInitializedClient();
            const { response, cancel } = streamResponse({}, 500);
            const text = mock(async () => 'secret body');
            mockFetch.mockResolvedValueOnce({ ...response, headers: response.headers, text });

            const err = await client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error);

            expect(err).toBeInstanceOf(WildDuckError);
            expect((err as WildDuckError).message).toBe('WildDuck API error: 500 Error');
            expect((err as WildDuckError).context).toEqual({ status: 500, kind: 'http' });
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(text).not.toHaveBeenCalled();
        });

        test('never reads an error body into the message, even one with no stream', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeErrorResponseWithBody('secret body', 502));

            await expect(client.openAttachmentStream('Drafts', 42, 'ATT00001')).rejects.toThrow(/^WildDuck API error: 502 Error$/u);
        });

        test('does not throw for an error status until the response body has been released', async () => {
            const client = await makeInitializedClient();
            const { response, cancel } = streamResponse({}, 500);
            const released = Promise.withResolvers<undefined>();
            cancel.mockImplementation(async () => released.promise);
            mockFetch.mockResolvedValueOnce(response);

            const pending = client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error);
            await drainMicrotasks();
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(Bun.peek.status(pending)).toBe('pending');
            released.resolve(undefined);
            expect(await pending).toBeInstanceOf(WildDuckError);
        });

        test.each([
            [404, (result: unknown) => {
                expect(result).toBeNull();
            }],
            [500, (result: unknown) => {
                expect(result).toBeInstanceOf(WildDuckError);
                expect((result as WildDuckError).message).toBe('WildDuck API error: 500 Error');
            }],
        ])('logs a failing cancel of a %i body without changing the outcome', async (status, check) => {
            const client = await makeInitializedClient();
            mockLogger.debug.mockClear();
            const { response, cancel } = streamResponse({}, status);
            cancel.mockImplementation(async () => {
                throw new TypeError('cancel failed');
            });
            mockFetch.mockResolvedValueOnce(response);

            check(await client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error));
            expect(mockLogger.debug.mock.calls).toEqual([[{ status, msg: 'WildDuck: could not cancel an unread attachment response body' }]]);
        });

        test('logs a failing cancel of a 401 body on each attempt and still throws the WildDuckAuthError', async () => {
            const client = await makeInitializedClient();
            mockLogger.debug.mockClear();
            const failing = (): Response => {
                const { response, cancel } = streamResponse({}, 401);
                cancel.mockImplementation(async () => {
                    throw new TypeError('cancel failed');
                });
                return response;
            };
            mockFetch.mockResolvedValueOnce(failing());
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(failing());

            await expect(client.openAttachmentStream('Drafts', 42, 'ATT00001')).rejects.toBeInstanceOf(WildDuckAuthError);
            expect(mockLogger.debug.mock.calls).toEqual([
                [{ status: 401, msg: 'WildDuck: could not cancel an unread attachment response body' }],
                [{ status: 401, msg: 'WildDuck: could not cancel an unread attachment response body' }],
            ]);
        });

        test('does not throw for a 401 until the response body has been released', async () => {
            const client = await makeInitializedClient();
            const { response, cancel } = streamResponse({}, 401);
            const released = Promise.withResolvers<undefined>();
            cancel.mockImplementationOnce(async () => released.promise);
            mockFetch.mockResolvedValueOnce(response);
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({}, 401));

            const pending = client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error);
            await drainMicrotasks();
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(mockFetch).toHaveBeenCalledTimes(1);
            released.resolve(undefined);
            expect(await pending).toBeInstanceOf(WildDuckAuthError);
        });

        test('re-authenticates once on a 401 and retries with the new token', async () => {
            const client = await makeInitializedClient();
            const { response, body } = streamResponse();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'expired' }, 401));
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ ...AUTH_RESPONSE, token: 'refreshed-token' }));
            mockFetch.mockResolvedValueOnce(response);

            expect(await client.openAttachmentStream('Drafts', 42, 'ATT00001')).toStrictEqual({ status: 200, body });
            const [_url, options] = mockFetch.mock.calls[2] as [string, RequestInit];
            expect(options.headers).toEqual({ 'X-Access-Token': 'refreshed-token' });
        });

        test('rejects before init without calling WildDuck', async () => {
            const client = new WildDuckClient(CLIENT_OPTIONS);
            await expect(client.openAttachmentStream('Drafts', 42, 'ATT00001')).rejects.toThrow(WildDuckError);
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('sends no token header once the token has been dropped', async () => {
            const client = await makeInitializedClient();
            mockFetch.mockResolvedValueOnce(makeJsonResponse({ success: true }));
            await client.shutdown();
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce(streamResponse().response);

            await client.openAttachmentStream('Drafts', 42, 'ATT00001');

            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            expect(options.headers).toEqual({});
        });

        test('aborts the request when the headers take longer than 30 s', async () => {
            const client = await makeInitializedClient();
            let seen: AbortSignal | undefined;
            mockFetch.mockImplementationOnce(async (_url: string, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
                seen = options?.signal ?? undefined;
                seen?.addEventListener('abort', () => reject(seen?.reason as Error));
            }));

            const pending = client.openAttachmentStream('Drafts', 42, 'ATT00001').catch((error: unknown) => error);
            await drainMicrotasks();
            jest.advanceTimersByTime(29_999);
            expect(seen?.aborted).toBe(false);
            jest.advanceTimersByTime(1);

            const err = await pending;
            expect(err).toBeInstanceOf(WildDuckError);
            expect((err as WildDuckError).message).toBe('WildDuck attachment request timed out before its headers arrived');
            expect((err as WildDuckError).context).toEqual({ kind: 'timeout' });
        });

        test('stops the header deadline once the headers arrive, so only the caller can abort the body', async () => {
            const client = await makeInitializedClient();
            const caller = new AbortController();
            mockFetch.mockResolvedValueOnce(streamResponse().response);

            await client.openAttachmentStream('Drafts', 42, 'ATT00001', caller.signal);
            const [_url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
            jest.advanceTimersByTime(60_000);
            expect(options.signal?.aborted).toBe(false);

            caller.abort();
            expect(options.signal?.aborted).toBe(true);
        });

        test('stops the header deadline when the request fails', async () => {
            const client = await makeInitializedClient();
            let seen: AbortSignal | undefined;
            mockFetch.mockImplementationOnce(async (_url: string, options?: RequestInit) => {
                seen = options?.signal ?? undefined;
                throw new Error('connection refused');
            });

            await expect(client.openAttachmentStream('Drafts', 42, 'ATT00001')).rejects.toThrow('connection refused');
            jest.advanceTimersByTime(60_000);
            expect(seen?.aborted).toBe(false);
        });

        test.each(INVALID_ATTACHMENT_IDS)('refuses an attachment id %s before any request', async (_label, id) => {
            const client = await makeInitializedClient();

            const err = await client.openAttachmentStream('Drafts', 42, id as string).catch((error: unknown) => error);

            expect(err).toBeInstanceOf(WildDuckError);
            expect((err as WildDuckError).message).toBe('WildDuck: not a valid attachment id');
            expect(mockFetch).not.toHaveBeenCalled();
        });
    });

    describe('isWildDuckAttachmentId()', () => {
        test('accepts ATT followed by one or more digits', () => {
            expect(['ATT0', 'ATT00001', 'ATT123456789'].map(id => isWildDuckAttachmentId(id))).toEqual([true, true, true]);
        });

        test.each(INVALID_ATTACHMENT_IDS)('rejects an id %s', (_label, id) => {
            expect(isWildDuckAttachmentId(id)).toBe(false);
        });
    });
});

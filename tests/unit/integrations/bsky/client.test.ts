import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { AppBskyFeedDefs } from '@atproto/api';
import { mockLogger } from '../../../setup';
import { BskyError, BskyAuthError, BskyRateLimitError, BskyValidationError } from '@/errors';
import { BlueskyClient, type BlueskyClientApi } from '@/integrations/bsky/client';
import { createAtUri, createCid, type BskyStrongRef } from '@/integrations/bsky/types';
import type { ServiceHealthRegistry } from '@/services';
import { classifyFailure } from '@/services/approved-outbound-action/executor';

// ---------------------------------------------------------------------------
// Mock return types (loose enough for test data flexibility)
// ---------------------------------------------------------------------------

interface MockFeedItem { post: Record<string, unknown>, reply?: Record<string, unknown> }
interface MockNotification { uri: string, author: Record<string, unknown>, reason: string, indexedAt: string, [k: string]: unknown }
interface MockFeedResponse { data: { feed: MockFeedItem[], cursor?: string } }
interface MockPostsResponse { data: { posts: Record<string, unknown>[] } }
interface MockNotifResponse { data: { notifications: MockNotification[], cursor?: string } }
interface MockProfileResponse { data: Record<string, unknown> }
interface MockSearchResponse { data: { posts: Record<string, unknown>[], cursor?: string } }
interface MockLikeResponse { uri: string, cid: string }
interface MockPostResponse { uri: string, cid: string }

// ---------------------------------------------------------------------------
// Per-client @atproto/api test double
// ---------------------------------------------------------------------------

const mockAgentPost           = mock(async (): Promise<MockPostResponse> => ({ uri: 'at://new/post/uri', cid: 'new-post-cid' }));
const mockCreateRecord        = mock(async (_params?: unknown, _options?: unknown): Promise<{ data: MockPostResponse }> => ({ data: { uri: 'at://new/post/uri', cid: 'new-post-cid' } }));
const mockListRecords         = mock(async (_params?: unknown, _options?: unknown): Promise<{ data: { records: { uri: string, cid: string, value: Record<string, unknown> }[], cursor?: string } }> => ({ data: { records: [] } }));
const mockLogin               = mock(async (): Promise<Record<string, unknown>> => ({}));
const mockGetTimeline         = mock(async (): Promise<MockFeedResponse> => ({ data: { feed: [] } }));
const mockGetFeed             = mock(async (): Promise<MockFeedResponse> => ({ data: { feed: [] } }));
const mockGetAuthorFeed       = mock(async (): Promise<MockFeedResponse> => ({ data: { feed: [] } }));
const mockGetPosts            = mock(async (): Promise<MockPostsResponse> => ({ data: { posts: [] } }));
const mockListNotifications   = mock(async (): Promise<MockNotifResponse> => ({ data: { notifications: [] } }));
const mockGetProfile          = mock(async (): Promise<MockProfileResponse> => ({ data: {} }));
const mockSearchPosts         = mock(async (): Promise<MockSearchResponse> => ({ data: { posts: [] } }));
const mockLike                = mock(async (): Promise<MockLikeResponse> => ({ uri: 'at://like/uri', cid: 'like-cid' }));
const mockFollow              = mock(async (): Promise<{ uri: string, cid: string }> => ({ uri: 'at://follow/uri', cid: 'follow-cid' }));
const mockDeleteFollow        = mock(async (): Promise<void> => undefined);
const mockUpdateSeen          = mock(async (): Promise<void> => undefined);

const mockListConvos         = mock(async (): Promise<{ data: { convos: unknown[], cursor?: string } }> => ({ data: { convos: [] } }));
const mockGetConvoForMembers = mock(async (): Promise<{ data: { convo: unknown } }> => ({ data: { convo: {} } }));
const mockGetMessages        = mock(async (): Promise<{ data: { messages: unknown[], cursor?: string } }> => ({ data: { messages: [] } }));
const mockSendMessage        = mock(async (): Promise<{ data: unknown }> => ({ data: {} }));
const mockUpdateRead         = mock(async (): Promise<{ data: unknown }> => ({ data: {} }));
let latestAgentOptions: { service: string } | undefined;

const mockWithProxy = mock(() => ({
    chat: {
        bsky: {
            convo: {
                listConvos:         mockListConvos,
                getConvoForMembers: mockGetConvoForMembers,
                getMessages:        mockGetMessages,
                sendMessage:        mockSendMessage,
                updateRead:         mockUpdateRead,
            },
        },
    },
}));

// RichText mock state — tests can override these per-test via mockRichTextState
const mockDetectFacets = mock(async (): Promise<void> => undefined);

function hasLexiconType(value: unknown, type: string): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && '$type' in value && value.$type === type;
}

const mockRichTextState = {
    graphemeLength: 10,
    text:           'Hello Bluesky!',
    facets:         undefined as Record<string, unknown>[] | undefined,
};

// Captures the `text` the production code actually passed to `new RichText({ text })`,
// independent of mockRichTextState.text (which the mock's getters return regardless of
// the constructor argument) — lets tests pin that the real input reaches the constructor.
let lastRichTextConstructorText: string | undefined;

const MOCK_API_DOUBLE = {
    AtpAgent: class MockAtpAgent {
        constructor(options: { service: string }) {
            latestAgentOptions = options;
        }

        assertDid = 'did:plc:testaccount';

        app = {
            bsky: {
                feed: {
                    getFeed:     mockGetFeed,
                    searchPosts: mockSearchPosts,
                },
            },
        };

        com = {
            atproto: {
                repo: {
                    createRecord: mockCreateRecord,
                    listRecords:  mockListRecords,
                },
            },
        };

        login             = mockLogin;
        getTimeline       = mockGetTimeline;
        getAuthorFeed     = mockGetAuthorFeed;
        getPosts          = mockGetPosts;
        listNotifications = mockListNotifications;
        getProfile        = mockGetProfile;
        like                    = mockLike;
        follow                  = mockFollow;
        deleteFollow            = mockDeleteFollow;
        updateSeenNotifications = mockUpdateSeen;
        post                    = mockAgentPost;
        withProxy               = mockWithProxy;
    },
    RichText: class MockRichText {
        constructor(opts: { text: string }) {
            lastRichTextConstructorText = opts.text;
        }

        detectFacets = mockDetectFacets;
        get graphemeLength() { return mockRichTextState.graphemeLength; }
        get text()           { return mockRichTextState.text; }

        get facets(): Record<string, unknown>[] | undefined { return mockRichTextState.facets; }
    },
    ChatBskyConvoDefs: {
        isMessageView: (v: unknown) => {
            const record = v as Record<string, unknown>;
            return record.$type === 'chat.bsky.convo.defs#messageView' || (typeof record.text === 'string' && typeof record.sender === 'object' && record.sender !== null);
        },
        isDeletedMessageView: (v: unknown) => hasLexiconType(v, 'chat.bsky.convo.defs#deletedMessageView'),
    },
    AppBskyEmbedRecord: {
        isView:       (v: unknown) => hasLexiconType(v, 'app.bsky.embed.record#view'),
        isViewRecord: (v: unknown) => hasLexiconType(v, 'app.bsky.embed.record#viewRecord'),
    },
    AppBskyEmbedImages: {
        isView: (v: unknown) => hasLexiconType(v, 'app.bsky.embed.images#view'),
    },
    AppBskyEmbedVideo: {
        isView: (v: unknown) => hasLexiconType(v, 'app.bsky.embed.video#view'),
    },
    AppBskyEmbedExternal: {
        isView: (v: unknown) => hasLexiconType(v, 'app.bsky.embed.external#view'),
    },
    AppBskyEmbedRecordWithMedia: {
        isView: (v: unknown) => hasLexiconType(v, 'app.bsky.embed.recordWithMedia#view'),
    },
} satisfies Record<keyof BlueskyClientApi, unknown>;
// The test double intentionally implements only the methods exercised by this client.
const MOCK_API = MOCK_API_DOUBLE as unknown as BlueskyClientApi;

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

// Disable sleep in tests so retry-on-rate-limit does not add real wall-clock delay.
// Retry is still exercised; only the sleep between attempts is skipped.
const NOOP_RETRY_DEPS = {
    sleep:  () => Promise.resolve(),
    now:    () => 0,
    logger: { warn: () => undefined, error: () => undefined, debug: () => undefined },
} as const;

const CLIENT_OPTIONS = {
    handle:      'test.bsky.social',
    appPassword: 'app-password-secret',
    retryDeps:   NOOP_RETRY_DEPS,
    api:         MOCK_API,
};

const AUTHOR_BASIC = {
    did:         'did:plc:author123',
    handle:      'author.bsky.social',
    displayName: 'Test Author',
    avatar:      'https://cdn.bsky.app/avatar.jpg',
};

const AUTHOR_BASIC_NO_OPTIONAL = {
    did:    'did:plc:author123',
    handle: 'author.bsky.social',
};

const POST_RECORD = {
    $type:     'app.bsky.feed.post',
    text:      'Hello Bluesky!',
    createdAt: '2026-03-07T12:00:00.000Z',
};

const POST_VIEW = {
    uri:         'at://did:plc:author123/app.bsky.feed.post/abc123',
    cid:         'bafypost123',
    author:      AUTHOR_BASIC,
    record:      POST_RECORD,
    replyCount:  3,
    likeCount:   42,
    repostCount: 7,
    indexedAt:   '2026-03-07T12:00:01.000Z',
};

const POST_VIEW_NO_COUNTS = {
    uri:       'at://did:plc:author123/app.bsky.feed.post/abc456',
    cid:       'bafypost456',
    author:    AUTHOR_BASIC,
    record:    POST_RECORD,
    indexedAt: '2026-03-07T12:00:01.000Z',
};

const ROOT_POST_VIEW = {
    uri:         'at://did:plc:author123/app.bsky.feed.post/root000',
    cid:         'bafyroot000',
    author:      AUTHOR_BASIC,
    record:      POST_RECORD,
    replyCount:  5,
    likeCount:   10,
    repostCount: 2,
    indexedAt:   '2026-03-07T11:59:00.000Z',
};

const REPLY_REF = {
    root:   { uri: ROOT_POST_VIEW.uri,  cid: ROOT_POST_VIEW.cid },
    parent: { uri: POST_VIEW.uri,       cid: POST_VIEW.cid },
};

const POST_RECORD_WITH_REPLY = {
    ...POST_RECORD,
    reply: REPLY_REF,
};

const POST_VIEW_WITH_REPLY_REF = {
    ...POST_VIEW,
    uri:    'at://did:plc:author123/app.bsky.feed.post/reply123',
    cid:    'bafyreply123',
    record: POST_RECORD_WITH_REPLY,
};

const FEED_VIEW_POST = {
    post: POST_VIEW,
};

const FEED_VIEW_POST_WITH_REPLY = {
    post:  POST_VIEW,
    reply: {
        parent: POST_VIEW,
        root:   POST_VIEW,
    },
};

const NOTIFICATION = {
    uri:       'at://did:plc:author123/app.bsky.feed.like/xyz',
    cid:       'bafynotif123',
    author:    { ...AUTHOR_BASIC, description: 'Some bio' },
    reason:    'like',
    isRead:    false,
    indexedAt: '2026-03-07T12:05:00.000Z',
    record:    {},
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a duck-typed XRPCError-like object.
 * The implementation uses duck typing (checks .status and .error properties)
 * rather than instanceof, so we just need an Error with those fields.
 */
function makeXRPCError(status: number, error = 'Error', message = 'Something failed'): Error {
    const err = new Error(message) as Error & { status: number, error: string };
    err.status = status;
    err.error  = error;
    return err;
}

async function capturedError(operation: () => Promise<unknown>): Promise<Error> {
    try {
        await operation();
    } catch (error) {
        return error as Error;
    }
    throw new Error('Expected operation to reject');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('BlueskyClient', () => {
    beforeEach(() => {
        mockAgentPost.mockReset();
        mockCreateRecord.mockReset();
        mockListRecords.mockReset();
        mockLogin.mockReset();
        mockGetTimeline.mockReset();
        mockGetFeed.mockReset();
        mockGetAuthorFeed.mockReset();
        mockGetPosts.mockReset();
        mockListNotifications.mockReset();
        mockGetProfile.mockReset();
        mockSearchPosts.mockReset();
        mockLike.mockReset();
        mockFollow.mockReset();
        mockDeleteFollow.mockReset();
        mockUpdateSeen.mockReset();
        mockDetectFacets.mockReset();
        mockListConvos.mockReset();
        mockGetConvoForMembers.mockReset();
        mockGetMessages.mockReset();
        mockSendMessage.mockReset();
        mockUpdateRead.mockReset();
        mockWithProxy.mockReset();
        mockWithProxy.mockImplementation(() => ({
            chat: {
                bsky: {
                    convo: {
                        listConvos:         mockListConvos,
                        getConvoForMembers: mockGetConvoForMembers,
                        getMessages:        mockGetMessages,
                        sendMessage:        mockSendMessage,
                        updateRead:         mockUpdateRead,
                    },
                },
            },
        }));
        // Default login resolves successfully; individual tests may override with mockResolvedValueOnce
        mockLogin.mockResolvedValue({});
        mockRichTextState.graphemeLength = 10;
        mockRichTextState.text           = 'Hello Bluesky!';
        mockRichTextState.facets         = undefined;
        latestAgentOptions                = undefined;
        lastRichTextConstructorText       = undefined;
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();
    });

    // -----------------------------------------------------------------------
    // Constructor
    // -----------------------------------------------------------------------

    describe('constructor', () => {
        test('creates client with default service URL', () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            expect(client.ownHandle).toBe('test.bsky.social');
            expect(latestAgentOptions).toEqual({ service: 'https://bsky.social' });
        });

        test('creates client with custom service URL', () => {
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, serviceUrl: 'https://custom.bsky.app' });
            expect(client.ownHandle).toBe('test.bsky.social');
            expect(latestAgentOptions).toEqual({ service: 'https://custom.bsky.app' });
        });

        test('ownHandle returns the configured handle', () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            expect(client.ownHandle).toBe('test.bsky.social');
        });
    });

    // -----------------------------------------------------------------------
    // login()
    // -----------------------------------------------------------------------

    describe('login()', () => {
        test('calls agent.login with handle and appPassword', async () => {
            mockLogin.mockResolvedValueOnce({});
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            expect(mockLogin).toHaveBeenCalledWith({
                identifier: 'test.bsky.social',
                password:   'app-password-secret',
            });
        });

        test('resolves successfully on valid credentials', async () => {
            mockLogin.mockResolvedValueOnce({ data: { did: 'did:plc:user123' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).resolves.toBeUndefined();
        });

        test('throws BskyAuthError on authentication failure (401)', async () => {
            mockLogin.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired', 'Invalid credentials'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on rate limit (429)', async () => {
            mockLogin.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded', 'Too many requests'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        describe('rate limit header parsing (rateLimitTiming)', () => {
            beforeEach(() => {
                jest.useFakeTimers();
            });

            afterEach(() => {
                jest.useRealTimers();
            });

            test('sets retryAfterMs when valid ratelimit-reset header is present', async () => {
                // Set current time to a known value: Unix epoch 1_000_000 sec
                jest.setSystemTime(new Date(1_000_000_000));
                // Reset time is 30 seconds in the future: epoch 1_000_030 sec
                const resetEpoch = Math.floor(Date.now() / 1000) + 30;
                const errWithHeaders = Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': String(resetEpoch) },
                });
                mockLogin.mockRejectedValueOnce(errWithHeaders);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await expect(client.login()).rejects.toMatchObject({
                    context: expect.objectContaining({ retryAfterMs: 30_000 }),
                });
            });

            test('sets retryAfterMs to 0 when reset time is in the past', async () => {
                jest.setSystemTime(new Date(1_000_000_000));
                // Reset time is 10 seconds in the PAST
                const resetEpoch = Math.floor(Date.now() / 1000) - 10;
                const errWithHeaders = Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': String(resetEpoch) },
                });
                mockLogin.mockRejectedValueOnce(errWithHeaders);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                // Negative delay is clamped to 0
                await expect(client.login()).rejects.toMatchObject({
                    context: expect.objectContaining({ retryAfterMs: 0 }),
                });
            });

            test('caps retryAfterMs to 300_000ms when reset is far in the future', async () => {
                jest.setSystemTime(new Date(1_000_000_000));
                // Reset time is 10 minutes (600s) in the future — above 300s cap
                const resetEpoch = Math.floor(Date.now() / 1000) + 600;
                const errWithHeaders = Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': String(resetEpoch) },
                });
                mockLogin.mockRejectedValueOnce(errWithHeaders);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                // Capped to 300s = 300_000ms; the reset time itself is reported as the server gave it.
                await expect(client.login()).rejects.toMatchObject({
                    context: { retryAfterMs: 300_000, retryAtMs: 1_000_600_000 },
                });
            });

            test('omits retryAfterMs when ratelimit-reset header value is not a finite number', async () => {
                const errWithHeaders = Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': 'not-a-number' },
                });
                mockLogin.mockRejectedValueOnce(errWithHeaders);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const failure = await client.login().catch((error: unknown) => error);
                expect(failure).toBeInstanceOf(BskyRateLimitError);
                expect(Object.hasOwn((failure as BskyRateLimitError).context ?? {}, 'retryAfterMs')).toBe(false);
                expect(Object.hasOwn((failure as BskyRateLimitError).context ?? {}, 'retryAtMs')).toBe(false);
            });

            test.each([
                ['no ratelimit-reset', { 'retry-after': '1200' }],
                ['a ratelimit-reset that is no number', { 'ratelimit-reset': 'soon', 'retry-after': ['1200', '5'] }],
                ['a ratelimit-reset that is no time', { 'ratelimit-reset': '9'.repeat(400), 'retry-after': '1200' }],
            ])('uses Retry-After when there is %s', async (_label, headers) => {
                jest.setSystemTime(new Date(1_000_000_000));
                mockLogin.mockRejectedValueOnce(Object.assign(new Error('Rate limited'), { status: 429, error: 'RateLimitExceeded', headers }));
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await expect(client.login()).rejects.toMatchObject({
                    context: { retryAfterMs: 300_000, retryAtMs: 1_001_200_000 },
                });
            });

            test.each([
                ['ratelimit-reset', { 'ratelimit-reset': '1000060', 'retry-after': '30' }],
                ['Retry-After', { 'ratelimit-reset': '1000030', 'retry-after': '60' }],
            ])('uses the later of the two headers when that is %s', async (_label, headers) => {
                jest.setSystemTime(new Date(1_000_000_000));
                mockLogin.mockRejectedValueOnce(Object.assign(new Error('Rate limited'), { status: 429, error: 'RateLimitExceeded', headers }));
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await expect(client.login()).rejects.toMatchObject({
                    context: { retryAfterMs: 60_000, retryAtMs: 1_000_060_000 },
                });
            });

            test('parses ratelimit-reset with radix 10, not auto-detected hex, for a hex-looking value', async () => {
                // "0x1E" under radix 10 stops at the invalid digit 'x' and parses to 0.
                // Under radix 0 (auto-detect) it would be read as hex and parse to 30.
                jest.setSystemTime(new Date(0));
                const errWithHeaders = Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': '0x1E' },
                });
                mockLogin.mockRejectedValueOnce(errWithHeaders);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await expect(client.login()).rejects.toMatchObject({
                    context: expect.objectContaining({ retryAfterMs: 0 }),
                });
            });
        });

        test('throws BskyError on generic XRPC failure', async () => {
            mockLogin.mockRejectedValueOnce(makeXRPCError(500, 'InternalError', 'Server error'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on plain Error', async () => {
            mockLogin.mockRejectedValueOnce(new Error('Network timeout'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on unknown non-Error value', async () => {
            mockLogin.mockRejectedValueOnce('string error');
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.login()).rejects.toBeInstanceOf(BskyError);
        });

        test('does not trust a numeric status unless the XRPC error code is a string', async () => {
            mockLogin.mockRejectedValueOnce(Object.assign(new Error('Malformed XRPC envelope'), {
                status: 401,
                error:  123,
            }));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const failure = await client.login().catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(BskyError);
            expect(failure).not.toBeInstanceOf(BskyAuthError);
        });

        test('configures chat proxy after successful login', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            expect(mockWithProxy).toHaveBeenCalledWith('bsky_chat', 'did:web:api.bsky.chat');
        });

        test('throws BskyError when chat method called before login', async () => {
            const uninitializedClient = new BlueskyClient({ ...CLIENT_OPTIONS, appPassword: 'test-password' });
            await expect(uninitializedClient.listConversations()).rejects.toThrow('Chat not available');
        });

        test('getConversationForMembers re-throws BskyError unchanged when called before login', async () => {
            const uninitializedClient = new BlueskyClient({ ...CLIENT_OPTIONS, appPassword: 'test-password' });
            await expect(uninitializedClient.getConversationForMembers(['did:plc:test'])).rejects.toThrow('Chat not available');
        });

        test('getMessages re-throws BskyError unchanged when called before login', async () => {
            const uninitializedClient = new BlueskyClient({ ...CLIENT_OPTIONS, appPassword: 'test-password' });
            await expect(uninitializedClient.getMessages('convo-id')).rejects.toThrow('Chat not available');
        });

        test('sendDirectMessage re-throws BskyError unchanged when called before login', async () => {
            const uninitializedClient = new BlueskyClient({ ...CLIENT_OPTIONS, appPassword: 'test-password' });
            await expect(uninitializedClient.sendDirectMessage('convo-id', 'hello')).rejects.toThrow('Chat not available');
        });

        test('markConversationRead re-throws BskyError unchanged when called before login', async () => {
            const uninitializedClient = new BlueskyClient({ ...CLIENT_OPTIONS, appPassword: 'test-password' });
            await expect(uninitializedClient.markConversationRead('convo-id')).rejects.toThrow('Chat not available');
        });
    });

    // -----------------------------------------------------------------------
    // getFeed()
    // -----------------------------------------------------------------------

    describe('getFeed()', () => {
        test('uses getTimeline when feedName is undefined', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST], cursor: 'next-cursor' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(mockGetTimeline).toHaveBeenCalledWith({ limit: undefined, cursor: undefined });
            expect(result.items).toHaveLength(1);
            expect(result.cursor).toBe('next-cursor');
        });

        test('uses getTimeline when feedName is "following"', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getFeed('following', 25, 'cursor-abc');
            expect(mockGetTimeline).toHaveBeenCalledWith({ limit: 25, cursor: 'cursor-abc' });
        });

        test('uses for-you feed URI when feedName is "for-you"', async () => {
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed('for-you');
            expect(mockGetFeed).toHaveBeenCalledWith(expect.objectContaining({
                feed: 'at://did:plc:3guzzweuqraryl3rdkimjamk/app.bsky.feed.generator/for-you',
            }));
            expect(result.items).toHaveLength(1);
        });

        test('uses discover feed URI when feedName is "discover"', async () => {
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getFeed('discover');
            expect(mockGetFeed).toHaveBeenCalledWith(expect.objectContaining({
                feed: 'at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot',
            }));
        });

        test('"for-you" and "discover" resolve to different feed URIs', async () => {
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getFeed('for-you');
            await client.getFeed('discover');
            const forYouCall   = (mockGetFeed.mock.calls[0] as unknown as [{ feed: string }])[0].feed;
            const discoverCall = (mockGetFeed.mock.calls[1] as unknown as [{ feed: string }])[0].feed;
            expect(forYouCall).not.toBe(discoverCall);
        });

        test('passes raw at:// URI through as-is', async () => {
            const customFeedUri = 'at://did:plc:custom/app.bsky.feed.generator/my-feed';
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getFeed(customFeedUri);
            expect(mockGetFeed).toHaveBeenCalledWith({ feed: customFeedUri, limit: undefined, cursor: undefined });
        });

        test('passes limit and cursor to getFeed', async () => {
            mockGetFeed.mockResolvedValueOnce({ data: { feed: [], cursor: 'page-2' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed('discover', 10, 'page-1');
            expect(mockGetFeed).toHaveBeenCalledWith({ feed: expect.any(String), limit: 10, cursor: 'page-1' });
            expect(result.cursor).toBe('page-2');
        });

        test('normalizes feed items correctly', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0]).toMatchObject({
                post: {
                    uri:         POST_VIEW.uri,
                    cid:         POST_VIEW.cid,
                    text:        'Hello Bluesky!',
                    createdAt:   '2026-03-07T12:00:00.000Z',
                    replyCount:  3,
                    likeCount:   42,
                    repostCount: 7,
                    indexedAt:   '2026-03-07T12:00:01.000Z',
                    author:      {
                        did:         AUTHOR_BASIC.did,
                        handle:      AUTHOR_BASIC.handle,
                        displayName: AUTHOR_BASIC.displayName,
                        avatar:      AUTHOR_BASIC.avatar,
                    },
                },
            });
        });

        test('includes viewer state when present', async () => {
            const postWithViewer = {
                ...POST_VIEW,
                viewer: { like: 'at://like/uri', repost: 'at://repost/uri' },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: postWithViewer }], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.viewer).toEqual({
                like:   'at://like/uri',
                repost: 'at://repost/uri',
            });
        });

        test('omits viewer when not present on post', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.viewer).toBeUndefined();
        });

        test('normalizes viewer with all boolean fields', async () => {
            const postWithFullViewer = {
                ...POST_VIEW,
                viewer: {
                    like:              'at://like/uri',
                    repost:            'at://repost/uri',
                    bookmarked:        true,
                    threadMuted:       false,
                    replyDisabled:     true,
                    embeddingDisabled: false,
                    pinned:            true,
                },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: postWithFullViewer }], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.viewer).toEqual({
                like:              'at://like/uri',
                repost:            'at://repost/uri',
                bookmarked:        true,
                threadMuted:       false,
                replyDisabled:     true,
                embeddingDisabled: false,
                pinned:            true,
            });
        });

        test('normalizes viewer with false boolean fields explicitly', async () => {
            const postWithBooleans = {
                ...POST_VIEW,
                viewer: {
                    bookmarked:  false,
                    threadMuted: false,
                },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: postWithBooleans }], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.viewer).toEqual({
                bookmarked:  false,
                threadMuted: false,
            });
        });

        test('normalizes feed item with reply context', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST_WITH_REPLY], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].reply).toBeDefined();
            expect(result.items[0].reply?.parent).toMatchObject({ uri: POST_VIEW.uri });
            expect(result.items[0].reply?.root).toMatchObject({ uri: POST_VIEW.uri });
        });

        test('normalizes reply root from item.reply.root, not item.reply.parent, when they differ', async () => {
            const feedItemWithDistinctRootAndParent = {
                post:  POST_VIEW,
                reply: {
                    parent: POST_VIEW,
                    root:   ROOT_POST_VIEW,
                },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [feedItemWithDistinctRootAndParent], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].reply?.parent).toMatchObject({ uri: POST_VIEW.uri });
            expect(result.items[0].reply?.root).toMatchObject({ uri: ROOT_POST_VIEW.uri });
        });

        test('includes replyRef in feed item post when post record has a reply field', async () => {
            const feedItemWithReplyRefPost = { post: POST_VIEW_WITH_REPLY_REF };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [feedItemWithReplyRefPost], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.replyRef).toEqual({
                root:   { uri: createAtUri(ROOT_POST_VIEW.uri), cid: createCid(ROOT_POST_VIEW.cid) },
                parent: { uri: createAtUri(POST_VIEW.uri),      cid: createCid(POST_VIEW.cid) },
            });
        });

        test('omits reply when reply.parent is a NotFoundPost', async () => {
            const feedItemWithNotFound = {
                post:  POST_VIEW,
                reply: {
                    parent: { $type: 'app.bsky.feed.defs#notFoundPost', uri: 'at://notfound', notFound: true },
                    root:   POST_VIEW,
                },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [feedItemWithNotFound], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].reply).toBeUndefined();
        });

        test('defaults counts to 0 when undefined', async () => {
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: POST_VIEW_NO_COUNTS }], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items[0].post.replyCount).toBe(0);
            expect(result.items[0].post.likeCount).toBe(0);
            expect(result.items[0].post.repostCount).toBe(0);
        });

        test('omits optional author fields when not present', async () => {
            const postWithMinimalAuthor = {
                ...POST_VIEW,
                author: AUTHOR_BASIC_NO_OPTIONAL,
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: postWithMinimalAuthor }], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            const author = result.items[0].post.author;
            expect(author).toEqual(AUTHOR_BASIC_NO_OPTIONAL);
        });

        test('throws BskyAuthError on 401', async () => {
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockGetTimeline.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyError);
        });

        test('includes status in context for generic XRPC errors', async () => {
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(500, 'InternalError', 'Server error'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyError | undefined;
            try {
                await client.getFeed();
            } catch (e) {
                thrownError = e as BskyError;
            }
            expect(thrownError?.context).toMatchObject({ status: 500 });
        });
    });

    // -----------------------------------------------------------------------
    // getAuthorFeed()
    // -----------------------------------------------------------------------

    describe('getAuthorFeed()', () => {
        test('calls getAuthorFeed with actor', async () => {
            mockGetAuthorFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getAuthorFeed('author.bsky.social');
            expect(mockGetAuthorFeed).toHaveBeenCalledWith({
                actor:  'author.bsky.social',
                limit:  undefined,
                cursor: undefined,
            });
        });

        test('passes limit and cursor', async () => {
            mockGetAuthorFeed.mockResolvedValueOnce({ data: { feed: [], cursor: 'next' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getAuthorFeed('did:plc:author123', 20, 'prev-cursor');
            expect(mockGetAuthorFeed).toHaveBeenCalledWith({ actor: 'did:plc:author123', limit: 20, cursor: 'prev-cursor' });
            expect(result.cursor).toBe('next');
        });

        test('normalizes posts in feed', async () => {
            mockGetAuthorFeed.mockResolvedValueOnce({ data: { feed: [FEED_VIEW_POST], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getAuthorFeed('did:plc:author123');
            expect(result.items).toHaveLength(1);
            expect(result.items[0].post.text).toBe('Hello Bluesky!');
        });

        test('throws BskyAuthError on 401', async () => {
            mockGetAuthorFeed.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getAuthorFeed('actor')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockGetAuthorFeed.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getAuthorFeed('actor')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic XRPC failure', async () => {
            mockGetAuthorFeed.mockRejectedValueOnce(makeXRPCError(503, 'Unavailable'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getAuthorFeed('actor')).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on plain Error', async () => {
            mockGetAuthorFeed.mockRejectedValueOnce(new Error('Connection error'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getAuthorFeed('actor')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // getPost()
    // -----------------------------------------------------------------------

    describe('getPost()', () => {
        test('fetches and normalizes a single post', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(mockGetPosts).toHaveBeenCalledWith({ uris: [POST_VIEW.uri] });
            expect(post.uri).toBe(POST_VIEW.uri);
            expect(post.text).toBe('Hello Bluesky!');
        });

        test('returns the first post when the API answers with more than one', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW, POST_VIEW_NO_COUNTS] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.uri).toBe(POST_VIEW.uri);
            expect(post.cid).toBe('bafypost123');
        });

        test('throws BskyError when post not found (empty array)', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getPost('at://missing/post')).rejects.toBeInstanceOf(BskyError);
        });

        test('reports an invariant violation when a non-empty API result has no first post', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [undefined] } } as never);
            const client = new BlueskyClient(CLIENT_OPTIONS);

            await expect(client.getPost('at://malformed/post')).rejects.toMatchObject({
                context: { originalMessage: expect.stringContaining('Invariant violated in getPost') },
            });
        });

        test('maps a lexicon-valid post whose opaque record cannot supply iterable facets without retrying', async () => {
            const lexiconValidPost = {
                ...POST_VIEW,
                cid:    'bafkreicl6ujc6ncfktctxxroxognfn7d2fqavvrryoc2lv6m4i6hpbkfti',
                record: { facets: {} },
            };
            expect(AppBskyFeedDefs.validatePostView(lexiconValidPost)).toMatchObject({ success: true });

            mockGetPosts.mockResolvedValue({ data: { posts: [lexiconValidPost] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);

            await expect(client.getPost(lexiconValidPost.uri)).rejects.toMatchObject({
                message: 'Failed to fetch post',
            });
            expect(mockGetPosts).toHaveBeenCalledTimes(1);
        });

        test('not-found error context includes uri', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyError | undefined;
            try {
                await client.getPost('at://missing/post');
            } catch (e) {
                thrownError = e as BskyError;
            }
            expect(thrownError?.context).toMatchObject({ uri: 'at://missing/post' });
        });

        test('throws BskyAuthError on 401 from API', async () => {
            mockGetPosts.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getPost('at://uri')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockGetPosts.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getPost('at://uri')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic API error', async () => {
            mockGetPosts.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getPost('at://uri')).rejects.toBeInstanceOf(BskyError);
        });

        test('returns replyRef when post record has a reply field', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW_WITH_REPLY_REF] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW_WITH_REPLY_REF.uri);
            expect(post.replyRef).toEqual({
                root:   { uri: createAtUri(ROOT_POST_VIEW.uri), cid: createCid(ROOT_POST_VIEW.cid) },
                parent: { uri: createAtUri(POST_VIEW.uri),      cid: createCid(POST_VIEW.cid) },
            });
        });

        test('returns no replyRef for a top-level post (no reply field in record)', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.replyRef).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // getNotifications()
    // -----------------------------------------------------------------------

    describe('getNotifications()', () => {
        test('fetches and normalizes notifications', async () => {
            mockListNotifications.mockResolvedValueOnce({
                data: { notifications: [NOTIFICATION], cursor: 'notif-cursor' },
            });
            const client  = new BlueskyClient(CLIENT_OPTIONS);
            const result  = await client.getNotifications();
            expect(mockListNotifications).toHaveBeenCalledWith({ limit: undefined, cursor: undefined });
            expect(result.notifications).toHaveLength(1);
            expect(result.cursor).toBe('notif-cursor');
        });

        test('passes limit and cursor', async () => {
            mockListNotifications.mockResolvedValueOnce({ data: { notifications: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.getNotifications(30, 'cursor-x');
            expect(mockListNotifications).toHaveBeenCalledWith({ limit: 30, cursor: 'cursor-x' });
        });

        test('normalizes notification fields correctly', async () => {
            mockListNotifications.mockResolvedValueOnce({
                data: { notifications: [NOTIFICATION], cursor: undefined },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getNotifications();
            expect(result.notifications[0]).toMatchObject({
                reason:    'like',
                uri:       NOTIFICATION.uri,
                indexedAt: NOTIFICATION.indexedAt,
                author:    {
                    did:    AUTHOR_BASIC.did,
                    handle: AUTHOR_BASIC.handle,
                },
            });
        });

        test('normalizes ProfileView author with description', async () => {
            const notifWithDesc = {
                ...NOTIFICATION,
                author: { ...AUTHOR_BASIC, description: 'My bio' },
            };
            mockListNotifications.mockResolvedValueOnce({
                data: { notifications: [notifWithDesc], cursor: undefined },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getNotifications();
            expect(result.notifications[0].author.description).toBe('My bio');
        });

        test('filters out unknown notification reasons', async () => {
            const unknownNotif = { ...NOTIFICATION, reason: 'starterpack-joined' };
            mockListNotifications.mockResolvedValueOnce({
                data: { notifications: [unknownNotif, NOTIFICATION], cursor: undefined },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getNotifications();
            expect(result.notifications).toHaveLength(1);
            expect(result.notifications[0].reason).toBe('like');
        });

        test('handles all known reasons', async () => {
            const reasons: ('like' | 'repost' | 'follow' | 'mention' | 'reply' | 'quote')[] = ['like', 'repost', 'follow', 'mention', 'reply', 'quote'];
            const notifications = reasons.map(reason => ({ ...NOTIFICATION, reason }));
            mockListNotifications.mockResolvedValueOnce({
                data: { notifications, cursor: undefined },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getNotifications();
            expect(result.notifications).toHaveLength(6);
        });

        test('throws BskyAuthError on 401', async () => {
            mockListNotifications.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getNotifications()).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockListNotifications.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getNotifications()).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockListNotifications.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getNotifications()).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // getProfile()
    // -----------------------------------------------------------------------

    describe('getProfile()', () => {
        const DETAILED_PROFILE = {
            did:            'did:plc:author123',
            handle:         'author.bsky.social',
            displayName:    'Test Author',
            avatar:         'https://cdn.bsky.app/avatar.jpg',
            description:    'Software developer',
            followersCount: 1234,
            followsCount:   567,
            postsCount:     89,
        };

        test('fetches and normalizes a profile', async () => {
            mockGetProfile.mockResolvedValueOnce({ data: DETAILED_PROFILE });
            const client  = new BlueskyClient(CLIENT_OPTIONS);
            const profile = await client.getProfile('author.bsky.social');
            expect(mockGetProfile).toHaveBeenCalledWith({ actor: 'author.bsky.social' });
            expect(profile).toMatchObject({
                did:            'did:plc:author123',
                handle:         'author.bsky.social',
                displayName:    'Test Author',
                description:    'Software developer',
                followersCount: 1234,
                followsCount:   567,
                postsCount:     89,
            });
        });

        test('omits optional fields when not present', async () => {
            mockGetProfile.mockResolvedValueOnce({
                data: { did: 'did:plc:minimal', handle: 'minimal.bsky.social' },
            });
            const client  = new BlueskyClient(CLIENT_OPTIONS);
            const profile = await client.getProfile('minimal.bsky.social');
            expect(profile.displayName).toBeUndefined();
            expect(profile.avatar).toBeUndefined();
            expect(profile.description).toBeUndefined();
            expect(profile.followersCount).toBeUndefined();
            expect(profile.followsCount).toBeUndefined();
            expect(profile.postsCount).toBeUndefined();
            expect(profile).toEqual({ did: 'did:plc:minimal', handle: 'minimal.bsky.social' });
        });

        test('preserves zero counts', async () => {
            mockGetProfile.mockResolvedValueOnce({
                data: {
                    did:            'did:plc:zero',
                    handle:         'zero.bsky.social',
                    followersCount: 0,
                    followsCount:   0,
                    postsCount:     0,
                },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const profile = await client.getProfile('zero.bsky.social');
            expect(profile.followersCount).toBe(0);
            expect(profile.followsCount).toBe(0);
            expect(profile.postsCount).toBe(0);
        });

        test('throws BskyAuthError on 401', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getProfile('actor')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockGetProfile.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getProfile('actor')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getProfile('actor')).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on plain Error', async () => {
            mockGetProfile.mockRejectedValueOnce(new Error('DNS lookup failed'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.getProfile('actor')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // searchPosts()
    // -----------------------------------------------------------------------

    describe('searchPosts()', () => {
        test('calls searchPosts with query', async () => {
            mockSearchPosts.mockResolvedValueOnce({ data: { posts: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.searchPosts('bun runtime');
            expect(mockSearchPosts).toHaveBeenCalledWith({ q: 'bun runtime', limit: undefined, cursor: undefined });
        });

        test('passes limit and cursor', async () => {
            mockSearchPosts.mockResolvedValueOnce({ data: { posts: [], cursor: 'search-next' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.searchPosts('typescript', 15, 'search-prev');
            expect(mockSearchPosts).toHaveBeenCalledWith({ q: 'typescript', limit: 15, cursor: 'search-prev' });
            expect(result.cursor).toBe('search-next');
        });

        test('normalizes posts in results', async () => {
            mockSearchPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.searchPosts('hello');
            expect(result.posts).toHaveLength(1);
            expect(result.posts[0]).toMatchObject({
                uri:  POST_VIEW.uri,
                text: 'Hello Bluesky!',
            });
        });

        test('throws BskyAuthError on 401', async () => {
            mockSearchPosts.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.searchPosts('q')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 after exhausting retries', async () => {
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockSearchPosts.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.searchPosts('q')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockSearchPosts.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.searchPosts('q')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // likePost()
    // -----------------------------------------------------------------------

    describe('likePost()', () => {
        test('calls agent.like with uri and cid', async () => {
            mockLike.mockResolvedValueOnce({ uri: 'at://like/uri', cid: 'like-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.likePost({ uri: createAtUri('at://post/uri'), cid: createCid('post-cid') });
            expect(mockLike).toHaveBeenCalledWith('at://post/uri', 'post-cid');
        });

        test('resolves to void on success', async () => {
            mockLike.mockResolvedValueOnce({ uri: 'at://like/uri', cid: 'like-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid123') })).resolves.toBeUndefined();
        });

        test('throws BskyAuthError on 401', async () => {
            mockLike.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429', async () => {
            mockLike.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockLike.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on plain Error', async () => {
            mockLike.mockRejectedValueOnce(new Error('Socket closed'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on unknown non-Error', async () => {
            mockLike.mockRejectedValueOnce({ code: 'UNKNOWN' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // follow()
    // -----------------------------------------------------------------------

    describe('follow()', () => {
        const PROFILE_DID = 'did:plc:target456';

        test('follows when not currently following (viewer has no following field)', async () => {
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social', viewer: {} } });
            mockFollow.mockResolvedValueOnce({ uri: 'at://follow/uri', cid: 'follow-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.follow('target.bsky.social');
            expect(mockFollow).toHaveBeenCalledWith(PROFILE_DID);
            expect(mockDeleteFollow).not.toHaveBeenCalled();
            expect(result).toEqual({ alreadyFollowing: false });
        });

        test('returns alreadyFollowing: true when already following (viewer.following present)', async () => {
            const followUri = 'at://follow/record/uri';
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social', viewer: { following: followUri } } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.follow('target.bsky.social');
            expect(mockFollow).not.toHaveBeenCalled();
            expect(mockDeleteFollow).not.toHaveBeenCalled();
            expect(result).toEqual({ alreadyFollowing: true });
        });

        test('follows when viewer is undefined', async () => {
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social' } });
            mockFollow.mockResolvedValueOnce({ uri: 'at://follow/uri', cid: 'follow-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.follow('did:plc:target456');
            expect(mockFollow).toHaveBeenCalledWith(PROFILE_DID);
            expect(result).toEqual({ alreadyFollowing: false });
        });

        test('throws BskyAuthError on 401', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.follow('target.bsky.social')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.follow('target.bsky.social')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.follow('target.bsky.social')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // unfollow()
    // -----------------------------------------------------------------------

    describe('unfollow()', () => {
        const PROFILE_DID = 'did:plc:target456';

        test('unfollows when currently following (viewer.following present)', async () => {
            const followUri = 'at://follow/record/uri';
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social', viewer: { following: followUri } } });
            mockDeleteFollow.mockResolvedValueOnce(undefined);
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.unfollow('target.bsky.social');
            expect(mockDeleteFollow).toHaveBeenCalledWith(followUri);
            expect(mockFollow).not.toHaveBeenCalled();
            expect(result).toEqual({ wasFollowing: true });
        });

        test('returns wasFollowing: false when not following (no viewer.following)', async () => {
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social', viewer: {} } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.unfollow('target.bsky.social');
            expect(mockDeleteFollow).not.toHaveBeenCalled();
            expect(result).toEqual({ wasFollowing: false });
        });

        test('returns wasFollowing: false when viewer is undefined', async () => {
            mockGetProfile.mockResolvedValueOnce({ data: { did: PROFILE_DID, handle: 'target.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.unfollow('target.bsky.social');
            expect(mockDeleteFollow).not.toHaveBeenCalled();
            expect(result).toEqual({ wasFollowing: false });
        });

        test('throws BskyAuthError on 401', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.unfollow('target.bsky.social')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.unfollow('target.bsky.social')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.unfollow('target.bsky.social')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // validatePostText()
    // -----------------------------------------------------------------------

    describe('validatePostText()', () => {
        test('resolves when text is within 300 graphemes', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 150;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.validatePostText('Short text');
            expect(mockDetectFacets).toHaveBeenCalledTimes(1);
        });

        test('throws BskyValidationError when text exceeds 300 graphemes', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 301;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyValidationError | undefined;
            try {
                await client.validatePostText('x'.repeat(301));
            } catch (e) {
                thrownError = e as BskyValidationError;
            }
            expect(thrownError).toBeInstanceOf(BskyValidationError);
            expect(thrownError?.context).toMatchObject({ graphemeLength: 301 });
        });

        test('resolves when text is exactly 300 graphemes (boundary)', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 300;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: unknown;
            try {
                await client.validatePostText('x'.repeat(300));
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeUndefined();
        });

        test('calls detectFacets on the RichText instance', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 10;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.validatePostText('Hello!');
            expect(mockDetectFacets).toHaveBeenCalledTimes(1);
        });
    });

    // -----------------------------------------------------------------------
    // validateDMText()
    // -----------------------------------------------------------------------

    describe('validateDMText()', () => {
        test('resolves when text is within 1000 graphemes', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 500;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.validateDMText('Medium text');
            expect(mockDetectFacets).toHaveBeenCalledTimes(1);
        });

        test('throws BskyValidationError when text exceeds 1000 graphemes', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 1001;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyValidationError | undefined;
            try {
                await client.validateDMText('x'.repeat(1001));
            } catch (e) {
                thrownError = e as BskyValidationError;
            }
            expect(thrownError).toBeInstanceOf(BskyValidationError);
            expect(thrownError?.context).toMatchObject({ graphemeLength: 1001 });
        });

        test('resolves when text is exactly 1000 graphemes (boundary)', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 1000;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: unknown;
            try {
                await client.validateDMText('x'.repeat(1000));
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------------
    // sendPost()
    // -----------------------------------------------------------------------

    describe('sendPost()', () => {
        test('calls agent.post with rt.text and rt.facets', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.text   = 'Hello @user.bsky.social!';
            mockRichTextState.facets = [{ $type: 'app.bsky.richtext.facet' }];
            mockAgentPost.mockResolvedValueOnce({ uri: 'at://new/post/uri', cid: 'new-post-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.sendPost('Hello @user.bsky.social!');
            expect(mockAgentPost).toHaveBeenCalledWith({
                text:   'Hello @user.bsky.social!',
                facets: [{ $type: 'app.bsky.richtext.facet' }],
            });
        });

        test('constructs RichText with the actual input text, not a hardcoded value', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockResolvedValueOnce({ uri: 'at://uri', cid: 'cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.sendPost('a distinctive post body');
            expect(lastRichTextConstructorText).toBe('a distinctive post body');
        });

        test('returns uri and cid from agent.post response', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockResolvedValueOnce({ uri: 'at://result/uri', cid: 'result-cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.sendPost('Hello Bluesky!');
            expect(result).toEqual({ uri: createAtUri('at://result/uri'), cid: createCid('result-cid') });
        });

        test('calls detectFacets on the RichText instance', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockResolvedValueOnce({ uri: 'at://uri', cid: 'cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.sendPost('Hello!');
            expect(mockDetectFacets).toHaveBeenCalledTimes(1);
        });

        test('throws BskyValidationError when grapheme length exceeds 300', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 301;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyValidationError | undefined;
            try {
                await client.sendPost('x'.repeat(301));
            } catch (e) {
                thrownError = e as BskyValidationError;
            }
            expect(thrownError).toBeInstanceOf(BskyValidationError);
            expect(thrownError?.context).toMatchObject({ graphemeLength: 301 });
        });

        test('succeeds when grapheme length is exactly 300', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 300;
            mockAgentPost.mockResolvedValueOnce({ uri: 'at://uri', cid: 'cid' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.sendPost('x'.repeat(300))).resolves.toMatchObject({ uri: 'at://uri', cid: 'cid' });
        });

        test('throws BskyAuthError on 401 from agent.post', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.sendPost('Hello!')).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429 from agent.post', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.sendPost('Hello!')).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic Error from agent.post', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockRejectedValueOnce(new Error('Socket closed'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.sendPost('Hello!')).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on non-Error value from agent.post', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockAgentPost.mockRejectedValueOnce({ code: 'UNKNOWN' });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.sendPost('Hello!')).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // replyToPost()
    // -----------------------------------------------------------------------

    describe('replyToPost()', () => {
        const PARENT_URI = 'at://did:plc:author123/app.bsky.feed.post/parent001';
        const PARENT_CID = 'bafy-parent-cid';
        const ROOT_URI   = 'at://did:plc:author123/app.bsky.feed.post/root001';
        const ROOT_CID   = 'bafy-root-cid';
        const PARENT_REF: BskyStrongRef = { uri: createAtUri(PARENT_URI), cid: createCid(PARENT_CID) };
        const ROOT_REF:   BskyStrongRef = { uri: createAtUri(ROOT_URI),   cid: createCid(ROOT_CID) };

        test('creates the reply record with text, facets, reply ref, and supplied cancellation signal', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.text   = 'Reply text';
            mockRichTextState.facets = undefined;
            mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://reply/uri', cid: 'reply-cid' } });
            const signal = new AbortController().signal;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.replyToPost('Reply text', { parent: PARENT_REF, root: ROOT_REF }, signal);
            expect(mockCreateRecord).toHaveBeenCalledWith({
                repo:       'did:plc:testaccount',
                collection: 'app.bsky.feed.post',
                record:     {
                    $type:     'app.bsky.feed.post',
                    text:      'Reply text',
                    facets:    undefined,
                    createdAt: expect.any(String),
                    reply:     {
                        root:   { uri: ROOT_URI,   cid: ROOT_CID },
                        parent: { uri: PARENT_URI, cid: PARENT_CID },
                    },
                },
            }, { signal });
        });

        test('defaults root to parent when reply.root omitted', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.text = 'Top-level reply';
            mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://reply/uri', cid: 'reply-cid' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.replyToPost('Top-level reply', { parent: PARENT_REF });
            expect(mockCreateRecord.mock.calls[0]?.[0]).toMatchObject({
                record: {
                    reply: {
                        root:   { uri: PARENT_URI, cid: PARENT_CID },
                        parent: { uri: PARENT_URI, cid: PARENT_CID },
                    },
                },
            });
        });

        test('returns uri and cid from createRecord response', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://reply/result', cid: 'reply-result-cid' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.replyToPost('Text', { parent: PARENT_REF });
            expect(result).toEqual({ uri: createAtUri('at://reply/result'), cid: createCid('reply-result-cid') });
        });

        test('throws BskyValidationError when grapheme length exceeds 300', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 301;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyValidationError | undefined;
            try {
                await client.replyToPost('x'.repeat(301), { parent: PARENT_REF });
            } catch (e) {
                thrownError = e as BskyValidationError;
            }
            expect(thrownError).toBeInstanceOf(BskyValidationError);
            expect(thrownError?.context).toMatchObject({ graphemeLength: 301 });
        });

        test('succeeds when grapheme length is exactly 300', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockRichTextState.graphemeLength = 300;
            mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://uri', cid: 'cid' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.replyToPost('x'.repeat(300), { parent: PARENT_REF })).resolves.toMatchObject({ uri: 'at://uri', cid: 'cid' });
        });

        test('throws BskyAuthError on 401', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockCreateRecord.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.replyToPost('Text', { parent: PARENT_REF })).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockCreateRecord.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.replyToPost('Text', { parent: PARENT_REF })).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic Error', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockCreateRecord.mockRejectedValueOnce(new Error('Network error'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.replyToPost('Text', { parent: PARENT_REF })).rejects.toBeInstanceOf(BskyError);
        });

        test('throws BskyError on non-Error value', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockCreateRecord.mockRejectedValueOnce('raw error');
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.replyToPost('Text', { parent: PARENT_REF })).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // updateNotificationsSeen()
    // -----------------------------------------------------------------------

    describe('updateNotificationsSeen()', () => {
        test('calls API with provided seenAt timestamp', async () => {
            mockUpdateSeen.mockResolvedValueOnce(undefined);
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.updateNotificationsSeen('2026-03-07T12:00:00.000Z');
            expect(mockUpdateSeen).toHaveBeenCalledWith('2026-03-07T12:00:00.000Z');
        });

        test('uses current time when seenAt not provided', async () => {
            mockUpdateSeen.mockResolvedValueOnce(undefined);
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.updateNotificationsSeen();
            expect(mockUpdateSeen).toHaveBeenCalledWith(expect.any(String));
        });

        test('throws BskyAuthError on 401', async () => {
            mockUpdateSeen.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.updateNotificationsSeen()).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('throws BskyRateLimitError on 429', async () => {
            mockUpdateSeen.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.updateNotificationsSeen()).rejects.toBeInstanceOf(BskyRateLimitError);
        });

        test('throws BskyError on generic failure', async () => {
            mockUpdateSeen.mockRejectedValueOnce(makeXRPCError(500, 'InternalError'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.updateNotificationsSeen()).rejects.toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // Error mapping edge cases
    // -----------------------------------------------------------------------

    describe('error mapping', () => {
        test('auth error includes originalMessage in context', async () => {
            mockLogin.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired', 'Invalid credentials'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyAuthError | undefined;
            try {
                await client.login();
            } catch (e) {
                thrownError = e as BskyAuthError;
            }
            expect(thrownError?.context).toMatchObject({ originalMessage: 'Invalid credentials' });
        });

        test('rate limit error includes error code in context', async () => {
            mockLogin.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded', 'Too many requests'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyRateLimitError | undefined;
            try {
                await client.login();
            } catch (e) {
                thrownError = e as BskyRateLimitError;
            }
            expect(thrownError?.context).toMatchObject({ error: 'RateLimitExceeded' });
        });

        test('plain Error logs via logger.error with error context', async () => {
            const plainError = new Error('Network timeout');
            mockLogin.mockRejectedValueOnce(plainError);
            const client = new BlueskyClient(CLIENT_OPTIONS);
            try {
                await client.login();
            } catch{
                // expected
            }
            expect(mockLogger.error).toHaveBeenCalledWith({ err: plainError }, expect.any(String));
        });

        test('non-Error unknown value logs via logger.error with value context', async () => {
            const unknownErr = 'raw string error';
            mockLike.mockRejectedValueOnce(unknownErr);
            const client = new BlueskyClient(CLIENT_OPTIONS);
            try {
                await client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') });
            } catch{
                // expected
            }
            expect(mockLogger.error).toHaveBeenCalledWith({ err: unknownErr }, expect.any(String));
        });

        test('plain Error context includes originalMessage', async () => {
            mockLogin.mockRejectedValueOnce(new Error('DNS timeout'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            let thrownError: BskyError | undefined;
            try {
                await client.login();
            } catch (e) {
                thrownError = e as BskyError;
            }
            expect(thrownError?.context).toMatchObject({ originalMessage: 'DNS timeout' });
        });
    });

    // -----------------------------------------------------------------------
    // Conversation test data
    // -----------------------------------------------------------------------

    const CONVO_MEMBER = {
        did:         'did:plc:member1',
        handle:      'alice.bsky.social',
        displayName: 'Alice',
        avatar:      'https://cdn.bsky.app/avatar1.jpg',
    };

    const MESSAGE_VIEW = {
        $type:  'chat.bsky.convo.defs#messageView',
        id:     'msg-001',
        rev:    'rev-001',
        text:   'Hello there!',
        sender: { did: 'did:plc:member1' },
        sentAt: '2025-01-15T10:00:00.000Z',
    };

    const DELETED_MESSAGE_VIEW = {
        $type:  'chat.bsky.convo.defs#deletedMessageView',
        id:     'msg-deleted',
        rev:    'rev-deleted',
        sender: { did: 'did:plc:member1' },
        sentAt: '2025-01-15T09:00:00.000Z',
    };

    const CONVO_VIEW = {
        id:          'convo-001',
        rev:         'convo-rev-001',
        members:     [CONVO_MEMBER],
        lastMessage: MESSAGE_VIEW,
        muted:       false,
        unreadCount: 2,
        status:      'accepted',
    };

    // -----------------------------------------------------------------------
    // listConversations()
    // -----------------------------------------------------------------------

    describe('listConversations()', () => {
        test('returns normalized conversations with cursor', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [CONVO_VIEW], cursor: 'next-cursor' },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations(10, 'prev-cursor');
            expect(mockListConvos).toHaveBeenCalledWith({ limit: 10, cursor: 'prev-cursor', readState: undefined, status: undefined });
            expect(result.cursor).toBe('next-cursor');
            expect(result.conversations).toHaveLength(1);
            expect(result.conversations[0]).toMatchObject({
                id:          'convo-001',
                rev:         'convo-rev-001',
                muted:       false,
                unreadCount: 2,
                status:      'accepted',
            });
        });

        test('maps member profiles to BskyConversationMember', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [CONVO_VIEW] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            const member = result.conversations[0]?.members[0];
            expect(member).toMatchObject({
                did:         'did:plc:member1',
                handle:      'alice.bsky.social',
                displayName: 'Alice',
                avatar:      'https://cdn.bsky.app/avatar1.jpg',
            });
        });

        test('preserves false chatDisabled on a member and omits absent conversation status', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [{ ...CONVO_VIEW, members: [{ did: 'did:plc:member1', handle: 'alice.bsky.social', chatDisabled: false }], status: undefined }] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations[0]?.members[0]).toEqual({ did: 'did:plc:member1', handle: 'alice.bsky.social', chatDisabled: false });
            expect(Object.hasOwn(result.conversations[0], 'status')).toBe(false);
        });

        test('preserves true chatDisabled on a member', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [{ ...CONVO_VIEW, members: [{ did: 'did:plc:member1', handle: 'alice.bsky.social', chatDisabled: true }] }] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations[0]?.members[0]).toEqual({ did: 'did:plc:member1', handle: 'alice.bsky.social', chatDisabled: true });
        });

        test('normalizes lastMessage when it is a MessageView', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [CONVO_VIEW] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations[0]?.lastMessage).toMatchObject({
                id:        'msg-001',
                rev:       'rev-001',
                text:      'Hello there!',
                senderDid: 'did:plc:member1',
                sentAt:    '2025-01-15T10:00:00.000Z',
            });
        });

        test('omits lastMessage when it is a DeletedMessageView', async () => {
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [{ ...CONVO_VIEW, lastMessage: DELETED_MESSAGE_VIEW }] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations[0]?.lastMessage).toBeUndefined();
            expect(Object.hasOwn(result.conversations[0], 'lastMessage')).toBe(false);
        });

        test('handles empty conversations list', async () => {
            mockListConvos.mockResolvedValueOnce({ data: { convos: [] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations).toEqual([]);
            expect(result.cursor).toBeUndefined();
        });

        test('maps 401 to BskyAuthError', async () => {
            mockListConvos.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Unauthorized'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.listConversations();
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyAuthError);
        });

        test('maps generic errors to BskyError', async () => {
            mockListConvos.mockRejectedValueOnce(makeXRPCError(500, 'InternalError', 'Server error'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.listConversations();
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyError);
        });
    });

    // -----------------------------------------------------------------------
    // getConversationForMembers()
    // -----------------------------------------------------------------------

    describe('getConversationForMembers()', () => {
        test('passes member DIDs to API', async () => {
            mockGetConvoForMembers.mockResolvedValueOnce({ data: { convo: CONVO_VIEW } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            await client.getConversationForMembers(['did:plc:member1', 'did:plc:member2']);
            expect(mockGetConvoForMembers).toHaveBeenCalledWith({ members: ['did:plc:member1', 'did:plc:member2'] });
        });

        test('returns normalized conversation', async () => {
            mockGetConvoForMembers.mockResolvedValueOnce({ data: { convo: CONVO_VIEW } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getConversationForMembers(['did:plc:member1']);
            expect(result).toMatchObject({ id: 'convo-001', unreadCount: 2 });
        });

        test('maps errors to BskyError', async () => {
            mockGetConvoForMembers.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Unauthorized'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.getConversationForMembers(['did:plc:member1']);
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // getMessages()
    // -----------------------------------------------------------------------

    describe('getMessages()', () => {
        test('returns normalized messages with cursor', async () => {
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_VIEW], cursor: 'msg-cursor' },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001', 20, 'prev-cursor');
            expect(mockGetMessages).toHaveBeenCalledWith({ convoId: 'convo-001', limit: 20, cursor: 'prev-cursor' });
            expect(result.cursor).toBe('msg-cursor');
            expect(result.messages).toHaveLength(1);
            expect(result.messages[0]).toMatchObject({
                id:        'msg-001',
                text:      'Hello there!',
                senderDid: 'did:plc:member1',
            });
        });

        test('filters out DeletedMessageView entries', async () => {
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_VIEW, DELETED_MESSAGE_VIEW] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages).toHaveLength(1);
            expect(result.messages[0]?.id).toBe('msg-001');
        });

        test('handles empty messages list', async () => {
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages).toEqual([]);
            expect(result.cursor).toBeUndefined();
        });

        test('maps errors to BskyError', async () => {
            mockGetMessages.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Unauthorized'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.getMessages('convo-001');
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyAuthError);
        });

        test('normalizes embedded record URI and basic fields when message has a forwarded post', async () => {
            const MESSAGE_WITH_EMBED = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:       'app.bsky.embed.record#viewRecord',
                        uri:         'at://did:plc:author123/app.bsky.feed.post/forwarded1',
                        cid:         'bafyforwarded1',
                        author:      CONVO_MEMBER,
                        value:       { text: 'Original post text', createdAt: '2025-01-10T08:00:00.000Z' },
                        indexedAt:   '2025-01-10T08:00:01.000Z',
                        replyCount:  3,
                        likeCount:   10,
                        repostCount: 2,
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_EMBED] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages).toHaveLength(1);
            const embed = result.messages[0]?.embed;
            expect(embed).toBeDefined();
            expect(embed?.uri).toBe('at://did:plc:author123/app.bsky.feed.post/forwarded1');
            expect(embed?.cid).toBe('bafyforwarded1');
            expect(embed?.text).toBe('Original post text');
            expect(embed?.createdAt).toBe('2025-01-10T08:00:00.000Z');
            expect(embed?.indexedAt).toBe('2025-01-10T08:00:01.000Z');
        });

        test('normalizes embedded record counts and author when message has a forwarded post', async () => {
            const MESSAGE_WITH_EMBED = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:       'app.bsky.embed.record#viewRecord',
                        uri:         'at://did:plc:author123/app.bsky.feed.post/forwarded1',
                        cid:         'bafyforwarded1',
                        author:      CONVO_MEMBER,
                        value:       { text: 'Original post text', createdAt: '2025-01-10T08:00:00.000Z' },
                        indexedAt:   '2025-01-10T08:00:01.000Z',
                        replyCount:  3,
                        likeCount:   10,
                        repostCount: 2,
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_EMBED] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            const embed = result.messages[0]?.embed;
            expect(embed?.replyCount).toBe(3);
            expect(embed?.likeCount).toBe(10);
            expect(embed?.repostCount).toBe(2);
            expect(embed?.author.handle).toBe('alice.bsky.social');
        });

        test('omits embed when message has no embed field', async () => {
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_VIEW] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.embed).toBeUndefined();
        });

        test('omits embed when embed record is not a ViewRecord (e.g. ViewNotFound)', async () => {
            const MESSAGE_WITH_NOT_FOUND_EMBED = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:    'app.bsky.embed.record#viewNotFound',
                        uri:      'at://did:plc:author123/app.bsky.feed.post/gone',
                        notFound: true,
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_NOT_FOUND_EMBED] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.embed).toBeUndefined();
        });

        test('normalizes embedded record in lastMessage of listConversations', async () => {
            const MESSAGE_WITH_EMBED = {
                $type:  'chat.bsky.convo.defs#messageView',
                id:     'msg-embed',
                rev:    'rev-embed',
                text:   'Check this out',
                sender: { did: 'did:plc:member1' },
                sentAt: '2025-01-15T11:00:00.000Z',
                embed:  {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/shared1',
                        cid:       'bafyshared1',
                        author:    CONVO_MEMBER,
                        value:     { text: 'Shared post text', createdAt: '2025-01-14T09:00:00.000Z' },
                        indexedAt: '2025-01-14T09:00:01.000Z',
                    },
                },
            };
            mockListConvos.mockResolvedValueOnce({
                data: { convos: [{ ...CONVO_VIEW, lastMessage: MESSAGE_WITH_EMBED }] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result    = await client.listConversations();
            const lastEmbed = result.conversations[0]?.lastMessage?.embed;
            expect(lastEmbed).toBeDefined();
            expect(lastEmbed?.uri).toBe('at://did:plc:author123/app.bsky.feed.post/shared1');
            expect(lastEmbed?.text).toBe('Shared post text');
        });

        test('omits optional count fields from embedded record when absent', async () => {
            const MESSAGE_WITH_EMBED_NO_COUNTS = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/nocounts',
                        cid:       'bafynocounts',
                        author:    CONVO_MEMBER,
                        value:     { text: 'No counts post', createdAt: '2025-01-10T08:00:00.000Z' },
                        indexedAt: '2025-01-10T08:00:01.000Z',
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_EMBED_NO_COUNTS] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            const embed  = result.messages[0]?.embed;
            expect(embed).toBeDefined();
            expect(embed?.replyCount).toBeUndefined();
            expect(embed?.likeCount).toBeUndefined();
            expect(embed?.repostCount).toBeUndefined();
            expect(Object.hasOwn(embed!, 'replyCount')).toBe(false);
            expect(Object.hasOwn(embed!, 'likeCount')).toBe(false);
            expect(Object.hasOwn(embed!, 'repostCount')).toBe(false);
            expect(Object.hasOwn(embed!, 'embeds')).toBe(false);
        });

        test('falls back to empty string for embedded record text when value.text is not a string', async () => {
            const MESSAGE_WITH_NON_STRING_VALUE = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/notext',
                        cid:       'bafynotext',
                        author:    CONVO_MEMBER,
                        value:     { text: 42, createdAt: '2025-01-10T08:00:00.000Z' },
                        indexedAt: '2025-01-10T08:00:01.000Z',
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_NON_STRING_VALUE] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.embed?.text).toBe('');
        });

        test('falls back to empty string for embedded record createdAt when value.createdAt is not a string', async () => {
            const MESSAGE_WITH_NO_CREATED_AT = {
                ...MESSAGE_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/nocreatedat',
                        cid:       'bafynocreatedat',
                        author:    CONVO_MEMBER,
                        value:     { text: 'Some text', createdAt: null },
                        indexedAt: '2025-01-10T08:00:01.000Z',
                    },
                },
            };
            mockGetMessages.mockResolvedValueOnce({
                data: { messages: [MESSAGE_WITH_NO_CREATED_AT] },
            });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.embed?.createdAt).toBe('');
        });

        test('deduplicates DID lookups across multiple messages in a single getMessages call', async () => {
            const MENTION_FACET = {
                index:    { byteStart: 0, byteEnd: 20 },
                features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:crossmsg123' }],
            };
            const MESSAGE_A = {
                ...MESSAGE_VIEW,
                id:     'msg-a',
                facets: [MENTION_FACET],
            };
            const MESSAGE_B = {
                ...MESSAGE_VIEW,
                id:     'msg-b',
                facets: [MENTION_FACET],
            };
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE_A, MESSAGE_B] } });
            mockGetProfile.mockResolvedValue({ data: { did: 'did:plc:crossmsg123', handle: 'crossmsg.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            // getProfile should only be called once even though both messages mention the same DID
            expect(mockGetProfile).toHaveBeenCalledTimes(1);
            expect(result.messages[0]?.facets?.[0]?.features?.[0]).toEqual({ type: 'mention', handle: 'crossmsg.bsky.social' });
            expect(result.messages[1]?.facets?.[0]?.features?.[0]).toEqual({ type: 'mention', handle: 'crossmsg.bsky.social' });
        });
    });

    // -----------------------------------------------------------------------
    // sendDirectMessage()
    // -----------------------------------------------------------------------

    describe('sendDirectMessage()', () => {
        test('sends message with text and facets using the supplied cancellation signal', async () => {
            mockRichTextState.text   = 'Hello Alice!';
            mockRichTextState.facets = [{ index: { byteStart: 0, byteEnd: 5 }, features: [] }];
            mockSendMessage.mockResolvedValueOnce({ data: MESSAGE_VIEW });
            const signal = new AbortController().signal;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.sendDirectMessage('convo-001', 'Hello Alice!', signal);
            expect(mockSendMessage).toHaveBeenCalledWith({
                convoId: 'convo-001',
                message: {
                    text:   'Hello Alice!',
                    facets: [{ index: { byteStart: 0, byteEnd: 5 }, features: [] }],
                },
            }, { signal });
            expect(result).toMatchObject({ id: 'msg-001', text: 'Hello there!', senderDid: 'did:plc:member1' });
        });

        test('throws BskyValidationError when text exceeds 1000 graphemes', async () => {
            mockRichTextState.graphemeLength = 1001;
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.sendDirectMessage('convo-001', 'x'.repeat(1001));
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyValidationError);
            expect((thrownError as BskyValidationError).context).toMatchObject({ graphemeLength: 1001 });
        });

        test('sends message when text is exactly 1000 graphemes (boundary)', async () => {
            mockRichTextState.graphemeLength = 1000;
            mockRichTextState.text   = 'x'.repeat(1000);
            mockSendMessage.mockResolvedValueOnce({ data: MESSAGE_VIEW });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.sendDirectMessage('convo-001', 'x'.repeat(1000));
            expect(result).toBeDefined();
            expect(mockSendMessage).toHaveBeenCalledTimes(1);
        });

        test('maps other errors to BskyError but re-throws BskyValidationError', async () => {
            mockRichTextState.graphemeLength = 10;
            mockSendMessage.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Unauthorized'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.sendDirectMessage('convo-001', 'Hello!');
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // markConversationRead()
    // -----------------------------------------------------------------------

    describe('markConversationRead()', () => {
        test('calls updateRead with convoId', async () => {
            mockUpdateRead.mockResolvedValueOnce({ data: {} });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            await client.markConversationRead('convo-001');
            expect(mockUpdateRead).toHaveBeenCalledWith({ convoId: 'convo-001' });
        });

        test('maps errors to BskyError', async () => {
            mockUpdateRead.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Unauthorized'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            let thrownError: unknown;
            try {
                await client.markConversationRead('convo-001');
            } catch (e) {
                thrownError = e;
            }
            expect(thrownError).toBeInstanceOf(BskyAuthError);
        });
    });

    // -----------------------------------------------------------------------
    // Post embed normalization (normalizePostEmbed via getPost / getFeed)
    // -----------------------------------------------------------------------

    describe('post embed normalization', () => {
        test('normalizes image embed in a post', async () => {
            const POST_WITH_IMAGE_EMBED = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.images#view',
                    images: [
                        {
                            thumb:    'https://cdn.bsky.app/thumb.jpg',
                            fullsize: 'https://cdn.bsky.app/full.jpg',
                            alt:      'A test image',
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_IMAGE_EMBED] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toEqual({
                type:   'images',
                images: [{
                    thumb:    'https://cdn.bsky.app/thumb.jpg',
                    fullsize: 'https://cdn.bsky.app/full.jpg',
                    alt:      'A test image',
                }],
            });
        });

        test('normalizes image embed with aspect ratio', async () => {
            const POST_WITH_IMAGE_AR = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.images#view',
                    images: [
                        {
                            thumb:       'https://cdn.bsky.app/thumb.jpg',
                            fullsize:    'https://cdn.bsky.app/full.jpg',
                            alt:         'Wide image',
                            aspectRatio: { width: 16, height: 9 },
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_IMAGE_AR] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({
                type:   'images',
                images: [{ aspectRatio: { width: 16, height: 9 } }],
            });
        });

        test('normalizes video embed in a post', async () => {
            const POST_WITH_VIDEO_EMBED = {
                ...POST_VIEW,
                embed: {
                    $type:     'app.bsky.embed.video#view',
                    cid:       'bafyvideo123',
                    playlist:  'https://video.bsky.app/playlist.m3u8',
                    thumbnail: 'https://video.bsky.app/thumb.jpg',
                    alt:       'A test video',
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_VIDEO_EMBED] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toEqual({
                type:  'video',
                video: {
                    cid:       'bafyvideo123',
                    playlist:  'https://video.bsky.app/playlist.m3u8',
                    thumbnail: 'https://video.bsky.app/thumb.jpg',
                    alt:       'A test video',
                },
            });
        });

        test('normalizes video embed without optional fields', async () => {
            const POST_WITH_MINIMAL_VIDEO = {
                ...POST_VIEW,
                embed: {
                    $type:    'app.bsky.embed.video#view',
                    cid:      'bafyvideo456',
                    playlist: 'https://video.bsky.app/playlist2.m3u8',
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_MINIMAL_VIDEO] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({ type: 'video', video: { cid: 'bafyvideo456' } });
            expect((post.embed as { type: 'video', video: { thumbnail?: string } }).video.thumbnail).toBeUndefined();
        });

        test('normalizes video embed with aspect ratio', async () => {
            const POST_WITH_VIDEO_AR = {
                ...POST_VIEW,
                embed: {
                    $type:       'app.bsky.embed.video#view',
                    cid:         'bafyvideo789',
                    playlist:    'https://video.bsky.app/playlist3.m3u8',
                    aspectRatio: { width: 4, height: 3 },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_VIDEO_AR] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({
                type:  'video',
                video: { aspectRatio: { width: 4, height: 3 } },
            });
        });

        test('normalizes external link embed in a post', async () => {
            const POST_WITH_EXTERNAL_EMBED = {
                ...POST_VIEW,
                embed: {
                    $type:    'app.bsky.embed.external#view',
                    external: {
                        uri:         'https://example.com/article',
                        title:       'Example Article',
                        description: 'An interesting article',
                        thumb:       'https://example.com/thumb.jpg',
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_EXTERNAL_EMBED] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toEqual({
                type:     'external',
                external: {
                    uri:         'https://example.com/article',
                    title:       'Example Article',
                    description: 'An interesting article',
                    thumbnail:   'https://example.com/thumb.jpg',
                },
            });
        });

        test('normalizes external embed without thumbnail', async () => {
            const POST_WITH_EXTERNAL_NO_THUMB = {
                ...POST_VIEW,
                embed: {
                    $type:    'app.bsky.embed.external#view',
                    external: {
                        uri:         'https://example.com/article2',
                        title:       'No Thumbnail Article',
                        description: 'No image here',
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_EXTERNAL_NO_THUMB] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({ type: 'external' });
            expect((post.embed as { type: 'external', external: { thumbnail?: string } }).external.thumbnail).toBeUndefined();
        });

        test('normalizes record embed (quote post)', async () => {
            const POST_WITH_RECORD_EMBED = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/quoted1',
                        cid:       'bafyquoted1',
                        author:    AUTHOR_BASIC,
                        value:     { text: 'Quoted post text', createdAt: '2026-03-01T10:00:00.000Z' },
                        indexedAt: '2026-03-01T10:00:01.000Z',
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_RECORD_EMBED] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({
                type:   'record',
                record: {
                    uri:       'at://did:plc:author123/app.bsky.feed.post/quoted1',
                    cid:       'bafyquoted1',
                    text:      'Quoted post text',
                    createdAt: '2026-03-01T10:00:00.000Z',
                    indexedAt: '2026-03-01T10:00:01.000Z',
                    author:    { handle: AUTHOR_BASIC.handle },
                },
            });
        });

        test('normalizes recordWithMedia embed', async () => {
            const POST_WITH_RECORD_WITH_MEDIA = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.recordWithMedia#view',
                    record: {
                        record: {
                            $type:     'app.bsky.embed.record#viewRecord',
                            uri:       'at://did:plc:author123/app.bsky.feed.post/quoted2',
                            cid:       'bafyquoted2',
                            author:    AUTHOR_BASIC,
                            value:     { text: 'Post with attached media', createdAt: '2026-03-02T10:00:00.000Z' },
                            indexedAt: '2026-03-02T10:00:01.000Z',
                        },
                    },
                    media: {
                        $type:  'app.bsky.embed.images#view',
                        images: [{
                            thumb:    'https://cdn.bsky.app/media-thumb.jpg',
                            fullsize: 'https://cdn.bsky.app/media-full.jpg',
                            alt:      'Attached image',
                        }],
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_RECORD_WITH_MEDIA] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({
                type:   'recordWithMedia',
                record: { uri: 'at://did:plc:author123/app.bsky.feed.post/quoted2', text: 'Post with attached media' },
                media:  { type: 'images' },
            });
        });

        test('returns undefined embed for recordWithMedia when record is not a ViewRecord', async () => {
            const POST_WITH_INVALID_RWM = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.recordWithMedia#view',
                    record: {
                        record: {
                            $type:    'app.bsky.embed.record#viewNotFound',
                            uri:      'at://did:plc:author123/app.bsky.feed.post/gone',
                            notFound: true,
                        },
                    },
                    media: {
                        $type:  'app.bsky.embed.images#view',
                        images: [],
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_INVALID_RWM] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toBeUndefined();
        });

        test('returns undefined embed for recordWithMedia when media is unrecognized type', async () => {
            const POST_WITH_UNKNOWN_MEDIA = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.recordWithMedia#view',
                    record: {
                        record: {
                            $type:     'app.bsky.embed.record#viewRecord',
                            uri:       'at://did:plc:author123/app.bsky.feed.post/quoted3',
                            cid:       'bafyquoted3',
                            author:    AUTHOR_BASIC,
                            value:     { text: 'Post text', createdAt: '2026-03-03T10:00:00.000Z' },
                            indexedAt: '2026-03-03T10:00:01.000Z',
                        },
                    },
                    media: {
                        $type: 'app.bsky.embed.unknown#view',
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_UNKNOWN_MEDIA] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toBeUndefined();
        });

        test('returns undefined embed for unknown embed type', async () => {
            const POST_WITH_UNKNOWN_EMBED = {
                ...POST_VIEW,
                embed: {
                    $type: 'app.bsky.embed.future#view',
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_UNKNOWN_EMBED] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toBeUndefined();
        });

        test('returns undefined embed when post has no embed field', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toBeUndefined();
        });

        test('normalizes nested embeds on a quoted post', async () => {
            const POST_WITH_NESTED_EMBEDS = {
                ...POST_VIEW,
                embed: {
                    $type:  'app.bsky.embed.record#view',
                    record: {
                        $type:     'app.bsky.embed.record#viewRecord',
                        uri:       'at://did:plc:author123/app.bsky.feed.post/quoted-with-image',
                        cid:       'bafyquotedimg1',
                        author:    AUTHOR_BASIC,
                        value:     { text: 'Post with an image', createdAt: '2026-03-04T10:00:00.000Z' },
                        indexedAt: '2026-03-04T10:00:01.000Z',
                        embeds:    [
                            {
                                $type:  'app.bsky.embed.images#view',
                                images: [{
                                    thumb:    'https://cdn.bsky.app/nested-thumb.jpg',
                                    fullsize: 'https://cdn.bsky.app/nested-full.jpg',
                                    alt:      'Nested image',
                                }],
                            },
                        ],
                    },
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_NESTED_EMBEDS] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.embed).toMatchObject({ type: 'record' });
            const recordEmbed = post.embed as { type: 'record', record: { embeds?: { type: string }[] } };
            expect(recordEmbed.record.embeds).toHaveLength(1);
            expect(recordEmbed.record.embeds?.[0]).toMatchObject({ type: 'images' });
        });
    });

    // -----------------------------------------------------------------------
    // Facet normalization (normalizeFacets via getPost / getMessages)
    // -----------------------------------------------------------------------

    describe('facet normalization', () => {
        test('normalizes mention facet with DID resolved to handle', async () => {
            const POST_WITH_MENTION = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 6, byteEnd: 28 },
                            features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:mentioned123' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_MENTION] } });
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:mentioned123', handle: 'mentioned.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.facets).toHaveLength(1);
            expect(post.facets?.[0]).toEqual({
                index:    { byteStart: 6, byteEnd: 28 },
                features: [{ type: 'mention', handle: 'mentioned.bsky.social' }],
            });
        });

        test('falls back to DID if getProfile throws during mention resolution', async () => {
            const POST_WITH_MENTION = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 0, byteEnd: 20 },
                            features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:unknown999' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_MENTION] } });
            mockGetProfile.mockRejectedValueOnce(new Error('Profile not found'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.facets?.[0]?.features[0]).toEqual({ type: 'mention', handle: 'did:plc:unknown999' });
            expect(mockLogger.debug).toHaveBeenCalledWith(
                { error: expect.any(Error) },
                'Failed to resolve mention DID to handle, using DID as fallback'
            );
        });

        test('deduplicates DID lookups within a single post (caching)', async () => {
            const POST_WITH_DUPLICATE_MENTIONS = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 0, byteEnd: 20 },
                            features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:cached123' }],
                        },
                        {
                            index:    { byteStart: 30, byteEnd: 50 },
                            features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:cached123' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_DUPLICATE_MENTIONS] } });
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:cached123', handle: 'cached.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            // getProfile should only be called once even with two facets for the same DID
            expect(mockGetProfile).toHaveBeenCalledTimes(1);
            expect(post.facets).toHaveLength(2);
            expect(post.facets?.[0]?.features[0]).toEqual({ type: 'mention', handle: 'cached.bsky.social' });
            expect(post.facets?.[1]?.features[0]).toEqual({ type: 'mention', handle: 'cached.bsky.social' });
        });

        test('deduplicates DID lookups across multiple posts in a single getFeed call', async () => {
            const MENTION_FACET = {
                index:    { byteStart: 0, byteEnd: 20 },
                features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:crosspost123' }],
            };
            const POST_A = {
                ...POST_VIEW,
                uri:    'at://did:plc:author123/app.bsky.feed.post/post-a',
                cid:    'bafypost-a',
                record: { ...POST_RECORD, facets: [MENTION_FACET] },
            };
            const POST_B = {
                ...POST_VIEW,
                uri:    'at://did:plc:author123/app.bsky.feed.post/post-b',
                cid:    'bafypost-b',
                record: { ...POST_RECORD, facets: [MENTION_FACET] },
            };
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: POST_A }, { post: POST_B }], cursor: undefined } });
            mockGetProfile.mockResolvedValue({ data: { did: 'did:plc:crosspost123', handle: 'crosspost.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            // getProfile should only be called once even though both posts mention the same DID
            expect(mockGetProfile).toHaveBeenCalledTimes(1);
            expect(result.items[0]?.post.facets?.[0]?.features?.[0]).toEqual({ type: 'mention', handle: 'crosspost.bsky.social' });
            expect(result.items[1]?.post.facets?.[0]?.features?.[0]).toEqual({ type: 'mention', handle: 'crosspost.bsky.social' });
        });

        test('normalizes link facet', async () => {
            const POST_WITH_LINK = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 10, byteEnd: 32 },
                            features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com/article' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_LINK] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.facets?.[0]).toEqual({
                index:    { byteStart: 10, byteEnd: 32 },
                features: [{ type: 'link', uri: 'https://example.com/article' }],
            });
        });

        test('normalizes tag facet', async () => {
            const POST_WITH_TAG = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 20, byteEnd: 35 },
                            features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'typescript' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_TAG] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.facets?.[0]).toEqual({
                index:    { byteStart: 20, byteEnd: 35 },
                features: [{ type: 'tag', tag: 'typescript' }],
            });
        });

        test('skips unknown feature types', async () => {
            const POST_WITH_UNKNOWN_FACET = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 0, byteEnd: 10 },
                            features: [{ $type: 'app.bsky.richtext.facet#future', data: 'something' }],
                        },
                    ],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_UNKNOWN_FACET] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            // Facet with all-unknown features should be omitted
            expect(post.facets).toBeUndefined();
            expect(Object.hasOwn(post, 'facets')).toBe(false);
        });

        test('rejects malformed and mismatched facet feature discriminants', async () => {
            const postView = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [{
                        index:    { byteStart: 0, byteEnd: 10 },
                        features: [
                            { $type: 'app.bsky.richtext.facet#future', did: 'did:plc:unrelated' },
                            { $type: 'app.bsky.richtext.facet#mention', did: 42 },
                            { $type: 'app.bsky.richtext.facet#future', uri: 'https://example.com' },
                            { $type: 'app.bsky.richtext.facet#link', uri: 42 },
                            { $type: 'app.bsky.richtext.facet#future', tag: 'unrelated' },
                            { $type: 'app.bsky.richtext.facet#tag', tag: 42 },
                        ],
                    }],
                },
            };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [postView] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post = await client.getPost(POST_VIEW.uri);
            expect(post.facets).toBeUndefined();
            expect(mockGetProfile).not.toHaveBeenCalled();
        });

        test('returns undefined facets when post has no facets', async () => {
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            expect(post.facets).toBeUndefined();
        });

        test('omits facets when record.facets is empty array', async () => {
            const postView = { ...POST_VIEW, record: { ...POST_RECORD, facets: [] } };
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [postView] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getPost(POST_VIEW.uri);
            expect(result.facets).toBeUndefined();
            expect(Object.hasOwn(result, 'facets')).toBe(false);
        });

        test('normalizes facets in a DM message', async () => {
            const MESSAGE_WITH_FACETS = {
                ...MESSAGE_VIEW,
                facets: [
                    {
                        index:    { byteStart: 0, byteEnd: 22 },
                        features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }],
                    },
                ],
            };
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE_WITH_FACETS] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.facets).toHaveLength(1);
            expect(result.messages[0]?.facets?.[0]).toEqual({
                index:    { byteStart: 0, byteEnd: 22 },
                features: [{ type: 'link', uri: 'https://example.com' }],
            });
        });

        test('returns undefined facets when DM has no facets', async () => {
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.facets).toBeUndefined();
        });

        test('normalizes mention facet in a DM message', async () => {
            const MESSAGE_WITH_MENTION_FACET = {
                ...MESSAGE_VIEW,
                facets: [
                    {
                        index:    { byteStart: 5, byteEnd: 28 },
                        features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:dm-mentioned' }],
                    },
                ],
            };
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE_WITH_MENTION_FACET] } });
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:dm-mentioned', handle: 'dm-mentioned.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-001');
            expect(result.messages[0]?.facets?.[0]?.features?.[0]).toEqual({
                type:   'mention',
                handle: 'dm-mentioned.bsky.social',
            });
        });
    });

    // -----------------------------------------------------------------------
    // Health registry integration
    // -----------------------------------------------------------------------

    describe('health registry', () => {
        test('sends CONNECTION_LOST to health registry on runtime 401 error', async () => {
            const mockSendEvent    = mock(() => undefined);
            const healthRegistry   = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Token expired'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyAuthError);
            expect(mockSendEvent).toHaveBeenCalledWith('bsky', expect.objectContaining({ type: 'CONNECTION_LOST', error: expect.any(String) }));
        });

        test('treats an ExpiredToken refusal (a 400) like a 401: the session is lost', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(400, 'ExpiredToken', 'Token has expired'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyAuthError);
            expect(mockSendEvent.mock.calls as unknown[][]).toEqual([['bsky', { type: 'CONNECTION_LOST', error: 'Token has expired' }]]);
        });

        test('a 500 labelled ExpiredToken is no lost session, and leaves the outcome of a send unknown', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockSendMessage.mockRejectedValueOnce(makeXRPCError(500, 'ExpiredToken', 'Server error'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await client.login();
            const failure = await capturedError(async () => client.sendDirectMessage('convo-001', 'Hi'));
            expect(failure).toMatchObject({ context: { error: 'ExpiredToken', status: 500 } });
            expect(classifyFailure(failure)).toBe('ambiguous');
            expect(mockSendEvent).not.toHaveBeenCalled();
        });

        test('a 429 labelled ExpiredToken is no lost session, and keeps the time that the server named', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockSendMessage.mockRejectedValueOnce(Object.assign(makeXRPCError(429, 'ExpiredToken', 'Slow down'), { headers: { 'ratelimit-reset': '1000060' } }));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await client.login();
            const failure = await capturedError(async () => client.sendDirectMessage('convo-001', 'Hi'));
            expect(failure).toBeInstanceOf(BskyRateLimitError);
            expect(failure).toMatchObject({ context: { retryAtMs: 1_000_060_000 } });
            expect(mockSendEvent).not.toHaveBeenCalled();
        });

        test('any other 400 is not a lost session', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(400, 'InvalidRequest', 'Bad cursor'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            const failure = await client.getFeed().catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(BskyError);
            expect(failure).not.toBeInstanceOf(BskyAuthError);
            expect(mockSendEvent).not.toHaveBeenCalled();
        });

        test('does not send CONNECTION_LOST on rate limit error (429) after exhausting retries', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            // Read methods retry on 429 (up to BSKY_READ_MAX_ATTEMPTS=3); mock persistent failure
            mockGetTimeline.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded', 'Too many requests'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyRateLimitError);
            expect(mockSendEvent).not.toHaveBeenCalled();
        });

        test('does not send CONNECTION_LOST on generic XRPC error', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(500, 'InternalError', 'Server error'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyError);
            expect(mockSendEvent).not.toHaveBeenCalled();
        });

        test('does not send CONNECTION_LOST when no health registry provided', async () => {
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Token expired'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            // Should not throw from missing registry
            await expect(client.getFeed()).rejects.toBeInstanceOf(BskyAuthError);
        });

        test('does not send CONNECTION_LOST on login 401 (handled by reconnection loop)', async () => {
            const mockSendEvent  = mock(() => undefined);
            const healthRegistry = { sendEvent: mockSendEvent } as unknown as ServiceHealthRegistry;
            mockLogin.mockRejectedValueOnce(makeXRPCError(401, 'AuthRequired', 'Invalid credentials'));
            const client = new BlueskyClient({ ...CLIENT_OPTIONS, healthRegistry });
            await expect(client.login()).rejects.toBeInstanceOf(BskyAuthError);
            expect(mockSendEvent).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Exact request payloads and normalization details
    // -----------------------------------------------------------------------

    describe('exact request payloads and normalization details', () => {
        const MENTION_FACET = (did: string) => ({
            index:    { byteStart: 0, byteEnd: 20 },
            features: [{ $type: 'app.bsky.richtext.facet#mention', did }],
        });
        const postMentioning = (id: string, did: string) => ({
            ...POST_VIEW,
            uri:    `at://did:plc:author123/app.bsky.feed.post/${id}`,
            cid:    `bafy-${id}`,
            record: { ...POST_RECORD, facets: [MENTION_FACET(did)] },
        });

        describe('shared mention DID cache', () => {
            test('getAuthorFeed resolves a DID mentioned by several posts once', async () => {
                mockGetAuthorFeed.mockResolvedValueOnce({ data: { feed: [{ post: postMentioning('a', 'did:plc:shared1') }, { post: postMentioning('b', 'did:plc:shared1') }] } });
                mockGetProfile.mockResolvedValue({ data: { did: 'did:plc:shared1', handle: 'shared1.bsky.social' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const result = await client.getAuthorFeed('author.bsky.social');

                expect(mockGetProfile).toHaveBeenCalledTimes(1);
                expect(result.items.map(item => item.post.facets?.[0]?.features[0])).toEqual([
                    { type: 'mention', handle: 'shared1.bsky.social' },
                    { type: 'mention', handle: 'shared1.bsky.social' },
                ]);
            });

            test('searchPosts resolves a DID mentioned by several posts once', async () => {
                mockSearchPosts.mockResolvedValueOnce({ data: { posts: [postMentioning('a', 'did:plc:shared2'), postMentioning('b', 'did:plc:shared2')] } });
                mockGetProfile.mockResolvedValue({ data: { did: 'did:plc:shared2', handle: 'shared2.bsky.social' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const result = await client.searchPosts('hello');

                expect(mockGetProfile).toHaveBeenCalledTimes(1);
                expect(result.posts.map(post => post.facets?.[0]?.features[0])).toEqual([
                    { type: 'mention', handle: 'shared2.bsky.social' },
                    { type: 'mention', handle: 'shared2.bsky.social' },
                ]);
            });

            test('looks a mentioned DID up in the cache under its exact spelling', async () => {
                mockGetTimeline.mockResolvedValueOnce({ data: { feed: [{ post: postMentioning('a', 'did:plc:MixedCase') }, { post: postMentioning('b', 'did:plc:MixedCase') }] } });
                mockGetProfile.mockResolvedValue({ data: { did: 'did:plc:MixedCase', handle: 'mixed.bsky.social' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.getFeed();

                expect(mockGetProfile).toHaveBeenCalledTimes(1);
                expect(mockGetProfile).toHaveBeenCalledWith({ actor: 'did:plc:MixedCase' });
            });
        });

        describe('with a frozen clock', () => {
            beforeEach(() => {
                jest.useFakeTimers();
                jest.setSystemTime(new Date('2026-04-05T06:07:08.009Z'));
            });

            afterEach(() => {
                jest.useRealTimers();
            });

            test('updateNotificationsSeen defaults to the current time', async () => {
                mockUpdateSeen.mockResolvedValueOnce(undefined);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.updateNotificationsSeen();

                expect(mockUpdateSeen).toHaveBeenCalledWith('2026-04-05T06:07:08.009Z');
            });

            test('updateNotificationsSeen passes an empty timestamp through instead of defaulting it', async () => {
                mockUpdateSeen.mockResolvedValueOnce(undefined);
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.updateNotificationsSeen('');

                expect(mockUpdateSeen).toHaveBeenCalledWith('');
            });

            test('replyToPost stamps the record with the normalized text, its facets and the current time', async () => {
                mockRichTextState.text   = 'NORMALIZED reply';
                mockRichTextState.facets = [{ index: { byteStart: 0, byteEnd: 4 }, features: [] }];
                mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://reply/uri', cid: 'reply-cid' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.replyToPost('raw reply', { parent: { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/p'), cid: createCid('bafyp') } });

                expect(lastRichTextConstructorText).toBe('raw reply');
                expect(mockCreateRecord.mock.calls[0]?.[0]).toMatchObject({
                    record: {
                        text:      'NORMALIZED reply',
                        facets:    [{ index: { byteStart: 0, byteEnd: 4 }, features: [] }],
                        createdAt: '2026-04-05T06:07:08.009Z',
                    },
                });
            });
        });

        describe('rich text construction', () => {
            test.each(['plain post', '  padded post \n', ''])('validatePostText hands %j to RichText unchanged', async (text) => {
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.validatePostText(text);

                expect(lastRichTextConstructorText).toBe(text);
            });

            test.each(['plain dm', '  padded dm \n'])('validateDMText hands %j to RichText unchanged', async (text) => {
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.validateDMText(text);

                expect(lastRichTextConstructorText).toBe(text);
            });

            test('sendPost posts the normalized text with its facets, not the raw input', async () => {
                mockRichTextState.text   = 'NORMALIZED post';
                mockRichTextState.facets = [{ index: { byteStart: 1, byteEnd: 3 }, features: [] }];
                mockAgentPost.mockResolvedValueOnce({ uri: 'at://new/post/uri', cid: 'new-post-cid' });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.sendPost('raw post');

                expect(lastRichTextConstructorText).toBe('raw post');
                expect(mockAgentPost).toHaveBeenCalledWith({ text: 'NORMALIZED post', facets: [{ index: { byteStart: 1, byteEnd: 3 }, features: [] }] });
            });

            test('sendDirectMessage builds the rich text from the message, not the conversation id, and sends its normalized text and facets', async () => {
                mockRichTextState.text   = 'NORMALIZED dm';
                mockRichTextState.facets = [{ index: { byteStart: 2, byteEnd: 4 }, features: [] }];
                mockSendMessage.mockResolvedValueOnce({ data: MESSAGE_VIEW });
                const client = new BlueskyClient(CLIENT_OPTIONS);
                await client.login();

                await client.sendDirectMessage('convo-xyz', 'raw dm  ');

                expect(lastRichTextConstructorText).toBe('raw dm  ');
                expect(mockSendMessage).toHaveBeenCalledWith({
                    convoId: 'convo-xyz',
                    message: { text: 'NORMALIZED dm', facets: [{ index: { byteStart: 2, byteEnd: 4 }, features: [] }] },
                }, { signal: undefined });
            });

            test('replyToPost hands the raw text to RichText unchanged', async () => {
                mockCreateRecord.mockResolvedValueOnce({ data: { uri: 'at://reply/uri', cid: 'reply-cid' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.replyToPost('  padded reply \n', { parent: { uri: createAtUri('at://did:plc:a/app.bsky.feed.post/p'), cid: createCid('bafyp') } });

                expect(lastRichTextConstructorText).toBe('  padded reply \n');
            });
        });

        describe('follow and unfollow', () => {
            test('follow looks the actor up exactly as given', async () => {
                mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target456', handle: 'target.bsky.social' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.follow('Target.Bsky.Social');

                expect(mockGetProfile).toHaveBeenCalledWith({ actor: 'Target.Bsky.Social' });
            });

            test('unfollow looks the actor up exactly as given', async () => {
                mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target456', handle: 'target.bsky.social' } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                await client.unfollow('Target.Bsky.Social');

                expect(mockGetProfile).toHaveBeenCalledWith({ actor: 'Target.Bsky.Social' });
            });

            test('unfollow treats an empty follow record URI as not following', async () => {
                mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target456', handle: 'target.bsky.social', viewer: { following: '' } } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const result = await client.unfollow('target.bsky.social');

                expect(result).toEqual({ wasFollowing: false });
                expect(mockDeleteFollow).not.toHaveBeenCalled();
            });

            test('follow treats an empty follow record URI as not following', async () => {
                mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target456', handle: 'target.bsky.social', viewer: { following: '' } } });
                mockFollow.mockResolvedValueOnce({ uri: 'at://follow/uri', cid: 'follow-cid' });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const result = await client.follow('target.bsky.social');

                expect(result).toEqual({ alreadyFollowing: false });
                expect(mockFollow).toHaveBeenCalledWith('did:plc:target456');
            });
        });

        describe('error mapping of thrown values', () => {
            test('a thrown plain object that merely looks like an XRPC error is not mapped as one', async () => {
                mockLogin.mockRejectedValueOnce({ status: 401, error: 'AuthenticationRequired', message: 'plain object' });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const error = await capturedError(async () => client.login());

                expect(error).toBeInstanceOf(BskyError);
                expect(error).not.toBeInstanceOf(BskyAuthError);
                expect(error.message).toBe('Login failed');
                expect((error as BskyError).context).toBeUndefined();
            });
        });

        describe('normalization of optional fields', () => {
            test('a post author with an empty displayName or avatar carries neither', async () => {
                mockGetPosts.mockResolvedValueOnce({ data: { posts: [{ ...POST_VIEW, author: { did: 'did:plc:author123', handle: 'author.bsky.social', displayName: '', avatar: '' } }] } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const post = await client.getPost(POST_VIEW.uri);

                expect(post.author).toStrictEqual({ did: 'did:plc:author123', handle: 'author.bsky.social' });
            });

            test('a notification author without a description carries none', async () => {
                mockListNotifications.mockResolvedValueOnce({ data: { notifications: [{ ...NOTIFICATION, author: { ...AUTHOR_BASIC } }] } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const result = await client.getNotifications();

                expect(result.notifications[0]?.author).toStrictEqual({ did: 'did:plc:author123', handle: 'author.bsky.social', displayName: 'Test Author', avatar: 'https://cdn.bsky.app/avatar.jpg' });
            });

            test('a conversation member with an empty displayName or avatar carries neither', async () => {
                mockListConvos.mockResolvedValueOnce({ data: { convos: [{ ...CONVO_VIEW, members: [{ did: 'did:plc:member1', handle: 'alice.bsky.social', displayName: '', avatar: '' }] }] } });
                const client = new BlueskyClient(CLIENT_OPTIONS);
                await client.login();

                const result = await client.listConversations();

                expect(result.conversations[0]?.members[0]).toStrictEqual({ did: 'did:plc:member1', handle: 'alice.bsky.social' });
            });

            test('a record embed whose record is not a full view record yields no embed', async () => {
                const POST_WITH_NOT_FOUND = {
                    ...POST_VIEW,
                    embed: {
                        $type:  'app.bsky.embed.record#view',
                        record: { $type: 'app.bsky.embed.record#viewNotFound', uri: 'at://did:plc:gone/app.bsky.feed.post/1', notFound: true },
                    },
                };
                mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_NOT_FOUND] } });
                const client = new BlueskyClient(CLIENT_OPTIONS);

                const post = await client.getPost(POST_VIEW.uri);

                expect(Object.hasOwn(post, 'embed')).toBe(false);
            });
        });
    });
});

// ---------------------------------------------------------------------------
// Rate-limit retry behavior (non-concurrent to isolate retry call counts)
// ---------------------------------------------------------------------------

describe('BlueskyClient — rate-limit retry behavior', () => {
    beforeEach(() => {
        mockGetTimeline.mockReset();
        mockGetFeed.mockReset();
        mockGetAuthorFeed.mockReset();
        mockGetPosts.mockReset();
        mockListNotifications.mockReset();
        mockGetProfile.mockReset();
        mockSearchPosts.mockReset();
        mockLike.mockReset();
        mockFollow.mockReset();
        mockDeleteFollow.mockReset();
        mockUpdateSeen.mockReset();
        mockListConvos.mockReset();
        mockGetMessages.mockReset();
        mockSendMessage.mockReset();
        mockUpdateRead.mockReset();
        mockWithProxy.mockReset();
        mockGetConvoForMembers.mockReset();
        mockDetectFacets.mockReset();
        mockWithProxy.mockImplementation(() => ({
            chat: {
                bsky: {
                    convo: {
                        listConvos:         mockListConvos,
                        getConvoForMembers: mockGetConvoForMembers,
                        getMessages:        mockGetMessages,
                        sendMessage:        mockSendMessage,
                        updateRead:         mockUpdateRead,
                    },
                },
            },
        }));
        mockLogin.mockResolvedValue({});
        mockRichTextState.graphemeLength = 10;
        mockRichTextState.text           = 'Hello Bluesky!';
        mockRichTextState.facets         = undefined;
        mockLogger.error.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('Read methods succeed on retry after a single 429', () => {
        test('getFeed retries once on 429 and succeeds', async () => {
            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getFeed();
            expect(result.items).toEqual([]);
            expect(mockGetTimeline).toHaveBeenCalledTimes(2);
        });

        test('getAuthorFeed retries once on 429 and succeeds', async () => {
            mockGetAuthorFeed.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetAuthorFeed.mockResolvedValueOnce({ data: { feed: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getAuthorFeed('actor.bsky.social');
            expect(result.items).toEqual([]);
            expect(mockGetAuthorFeed).toHaveBeenCalledTimes(2);
        });

        test('getNotifications retries once on 429 and succeeds', async () => {
            mockListNotifications.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockListNotifications.mockResolvedValueOnce({ data: { notifications: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getNotifications();
            expect(result.notifications).toEqual([]);
            expect(mockListNotifications).toHaveBeenCalledTimes(2);
        });

        test('getProfile retries once on 429 and succeeds', async () => {
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:abc', handle: 'user.bsky.social' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getProfile('user.bsky.social');
            expect(result.handle).toBe('user.bsky.social');
            expect(mockGetProfile).toHaveBeenCalledTimes(2);
        });

        test('getPost retries once on 429 and succeeds', async () => {
            mockGetPosts.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_VIEW] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.getPost('at://did:plc:author123/app.bsky.feed.post/abc123');
            expect(result.uri).toBe(POST_VIEW.uri);
            expect(mockGetPosts).toHaveBeenCalledTimes(2);
        });

        test('searchPosts retries once on 429 and succeeds', async () => {
            mockSearchPosts.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockSearchPosts.mockResolvedValueOnce({ data: { posts: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const result = await client.searchPosts('hello');
            expect(result.posts).toEqual([]);
            expect(mockSearchPosts).toHaveBeenCalledTimes(2);
        });

        test('listConversations retries once on 429 and succeeds', async () => {
            mockListConvos.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockListConvos.mockResolvedValueOnce({ data: { convos: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.listConversations();
            expect(result.conversations).toEqual([]);
            expect(mockListConvos).toHaveBeenCalledTimes(2);
        });

        test('getMessages retries once on 429 and succeeds', async () => {
            mockGetMessages.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [], cursor: undefined } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            const result = await client.getMessages('convo-123');
            expect(result.messages).toEqual([]);
            expect(mockGetMessages).toHaveBeenCalledTimes(2);
        });

        test('resolveMentionDid retries on 429 during DID resolution and eventually succeeds', async () => {
            // Post with a mention facet — triggers resolveMentionDid → getProfile
            const POST_WITH_MENTION = {
                ...POST_VIEW,
                record: {
                    ...POST_RECORD,
                    facets: [
                        {
                            index:    { byteStart: 0, byteEnd: 20 },
                            features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:retry429' }],
                        },
                    ],
                },
            };
            // First getProfile call returns 429, second succeeds
            mockGetProfile.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:retry429', handle: 'resolved.bsky.social' } });
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [POST_WITH_MENTION] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const post   = await client.getPost(POST_VIEW.uri);
            // getProfile must have been called twice (retry after 429)
            expect(mockGetProfile).toHaveBeenCalledTimes(2);
            // The resolved handle is used, not the raw DID
            expect(post.facets?.[0]?.features[0]).toEqual({ type: 'mention', handle: 'resolved.bsky.social' });
        });
    });

    describe('Write methods do NOT retry on 429 (exactly one call)', () => {
        test('likePost does not retry on 429 (called exactly once)', async () => {
            mockLike.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await expect(client.likePost({ uri: createAtUri('at://uri'), cid: createCid('cid') })).rejects.toBeInstanceOf(BskyRateLimitError);
            expect(mockLike).toHaveBeenCalledTimes(1);
        });

        test('sendDirectMessage does not retry on 429 (called exactly once)', async () => {
            mockDetectFacets.mockResolvedValueOnce(undefined);
            mockSendMessage.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            await expect(client.sendDirectMessage('convo-123', 'hello')).rejects.toBeInstanceOf(BskyRateLimitError);
            expect(mockSendMessage).toHaveBeenCalledTimes(1);
        });

        test('markConversationRead does not retry on 429 (called exactly once)', async () => {
            mockUpdateRead.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            await expect(client.markConversationRead('convo-123')).rejects.toBeInstanceOf(BskyRateLimitError);
            expect(mockUpdateRead).toHaveBeenCalledTimes(1);
        });
    });

    describe('mutation contract boundaries', () => {
        test('uses the production default service and preserves the complete retry policy', async () => {
            const delays: number[] = [];
            const client = new BlueskyClient({
                ...CLIENT_OPTIONS,
                retryDeps: {
                    ...NOOP_RETRY_DEPS,
                    sleep: async (delayMs: number) => {
                        delays.push(delayMs);
                    },
                },
            });
            expect(latestAgentOptions).toEqual({ service: 'https://bsky.social' });

            mockGetTimeline.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetTimeline.mockResolvedValueOnce({ data: { feed: [] } });
            await expect(client.getFeed()).resolves.toEqual({ items: [], cursor: undefined });
            expect(delays).toHaveLength(1);
            expect(delays[0]).toBeGreaterThanOrEqual(4500);
            expect(delays[0]).toBeLessThan(5500);
        });

        test('uses three rate-limit attempts with deterministic exponential jitter', async () => {
            const delays: number[] = [];
            const random = jest.spyOn(Math, 'random').mockReturnValue(0.75);
            try {
                const client = new BlueskyClient({
                    ...CLIENT_OPTIONS,
                    retryDeps: {
                        ...NOOP_RETRY_DEPS,
                        sleep: async (delayMs: number) => {
                            delays.push(delayMs);
                        },
                    },
                });
                mockGetTimeline.mockRejectedValue(makeXRPCError(429, 'RateLimitExceeded'));

                await expect(client.getFeed()).rejects.toBeInstanceOf(BskyRateLimitError);
                expect(mockGetTimeline).toHaveBeenCalledTimes(3);
                expect(delays).toEqual([5250, 10_500]);
            } finally {
                random.mockRestore();
            }
        });

        test('uses the first rate-limit reset value when the response supplies repeated headers', async () => {
            jest.useFakeTimers();
            try {
                jest.setSystemTime(new Date(1_000_000_500));
                const client = new BlueskyClient(CLIENT_OPTIONS);
                mockLogin.mockRejectedValueOnce(Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': ['1000030', '1000999'] },
                }));

                await expect(client.login()).rejects.toMatchObject({
                    context: expect.objectContaining({ retryAfterMs: 30_000 }),
                });
            } finally {
                jest.useRealTimers();
            }
        });

        test('measures a rate-limit reset from the start of its Unix second', async () => {
            jest.useFakeTimers();
            try {
                jest.setSystemTime(new Date(1_000_000_500));
                const client = new BlueskyClient(CLIENT_OPTIONS);
                mockLogin.mockRejectedValueOnce(Object.assign(new Error('Rate limited'), {
                    status:  429,
                    error:   'RateLimitExceeded',
                    headers: { 'ratelimit-reset': '1000030' },
                }));

                await expect(client.login()).rejects.toMatchObject({
                    context: expect.objectContaining({ retryAfterMs: 30_000 }),
                });
            } finally {
                jest.useRealTimers();
            }
        });

        test('waits for and propagates facet-detection failures from each text validator', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            const assertDetectionFailurePropagates = async (validate: () => Promise<void>) => {
                let rejectDetection: ((reason: Error) => void) | undefined;
                let settled = false;
                const detection = new Promise<void>((_resolve, reject) => {
                    rejectDetection = (reason) => {
                        if(!settled) {
                            settled = true;
                            reject(reason);
                        }
                    };
                });
                mockDetectFacets.mockImplementationOnce(() => detection);
                const validation = validate();
                const detectionFailure = new Error('facet detection failed');
                try {
                    rejectDetection?.(detectionFailure);
                    await expect(validation).rejects.toBe(detectionFailure);
                } finally {
                    rejectDetection?.(new Error('test cleanup'));
                }
            };

            await assertDetectionFailurePropagates(() => client.validatePostText('post facets'));
            await assertDetectionFailurePropagates(() => client.validateDMText('DM facets'));
        });

        test('waits for follow mutations and maps their rejection', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target', handle: 'target.bsky.social', viewer: {} } });
            mockFollow.mockImplementationOnce(async () => {
                await Promise.resolve();
                throw new Error('follow write failed');
            });

            await expect(client.follow('target.bsky.social')).rejects.toMatchObject({ message: 'Failed to follow user' });
        });

        test('waits for unfollow mutations and maps their rejection', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            mockGetProfile.mockResolvedValueOnce({ data: { did: 'did:plc:target', handle: 'target.bsky.social', viewer: { following: 'at://follow/record' } } });
            mockDeleteFollow.mockImplementationOnce(async () => {
                await Promise.resolve();
                throw new Error('unfollow write failed');
            });

            await expect(client.unfollow('target.bsky.social')).rejects.toMatchObject({ message: 'Failed to unfollow user' });
        });

        test('maps failures that occur while normalizing chat API responses', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();
            mockGetConvoForMembers.mockResolvedValueOnce({ data: { convo: {} } });
            await expect(client.getConversationForMembers(['did:plc:member'])).rejects.toMatchObject({ message: 'Failed to get conversation for members' });

            mockSendMessage.mockResolvedValueOnce({ data: {} });
            await expect(client.sendDirectMessage('convo', 'hello')).rejects.toMatchObject({ message: 'Failed to send direct message' });
        });

        test('preserves normalized output boundaries, facet order, and XRPC detail', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS) as unknown as {
                normalizePost:   (post: Record<string, unknown>) => Promise<Record<string, unknown>>
                normalizeFacets: (facets: Record<string, unknown>[], cache: Map<string, Promise<string>>) => Promise<Record<string, unknown>[]>
            };
            const post = await client.normalizePost({
                ...POST_VIEW,
                author: { ...AUTHOR_BASIC, unexpected: 'must not escape the domain boundary' },
            });
            expect(post.author).toEqual(AUTHOR_BASIC);

            const timestampWithoutMilliseconds = await client.normalizePost({
                ...POST_VIEW,
                record: { ...POST_RECORD, createdAt: '2026-03-07T12:00:00Z' },
            });
            expect(timestampWithoutMilliseconds.createdAt).toBe('2026-03-07T12:00:00Z');

            const postWithoutEmbed = await client.normalizePost(POST_VIEW);
            expect(postWithoutEmbed).not.toHaveProperty('embed');

            const facets = await client.normalizeFacets([
                { index: { byteStart: 0, byteEnd: 1 }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'first' }] },
                { index: { byteStart: 2, byteEnd: 3 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com/second' }] },
            ], new Map());
            expect(facets.map(facet => facet.index)).toEqual([
                { byteStart: 0, byteEnd: 1 },
                { byteStart: 2, byteEnd: 3 },
            ]);

            mockLogin.mockRejectedValueOnce(makeXRPCError(401, 'AuthenticationRequired', 'server detail'));
            await expect((client as unknown as BlueskyClient).login()).rejects.toMatchObject({
                context: { originalMessage: 'server detail', error: 'AuthenticationRequired' },
            });
        });

        test('keeps malformed XRPC envelopes as generic errors without throwing while probing null', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            mockLogin.mockRejectedValueOnce(null);
            const nullError = await capturedError(() => client.login());
            expect(nullError).toMatchObject({ message: 'Login failed', context: undefined });

            mockLogin.mockRejectedValueOnce(Object.assign(new Error('Malformed'), { status: '401', error: 'AuthenticationRequired' }));
            const malformedError = await capturedError(() => client.login());
            expect(malformedError).toBeInstanceOf(BskyError);
            expect(malformedError).not.toBeInstanceOf(BskyAuthError);
            expect(malformedError).toMatchObject({ context: { originalMessage: 'Malformed' } });
            expect((malformedError as BskyError).context).not.toHaveProperty('status');
        });

        test('retains each operation-specific error message', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            mockLogin.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.login())).toHaveProperty('message', 'Login failed');

            mockGetTimeline.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getFeed())).toHaveProperty('message', 'Failed to fetch feed');
            mockGetAuthorFeed.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getAuthorFeed('actor'))).toHaveProperty('message', 'Failed to fetch author feed');
            mockGetPosts.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getPost('at://post'))).toHaveProperty('message', 'Failed to fetch post');
            mockListNotifications.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getNotifications())).toHaveProperty('message', 'Failed to fetch notifications');
            mockUpdateSeen.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.updateNotificationsSeen())).toHaveProperty('message', 'Failed to update notifications seen');
            mockGetProfile.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getProfile('actor'))).toHaveProperty('message', 'Failed to fetch profile');
            mockSearchPosts.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.searchPosts('query'))).toHaveProperty('message', 'Failed to search posts');
            mockLike.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.likePost({ uri: createAtUri('at://post'), cid: createCid('cid') }))).toHaveProperty('message', 'Failed to like post');
            mockAgentPost.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.sendPost('text'))).toHaveProperty('message', 'Failed to send post');
            mockCreateRecord.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.replyToPost('text', { parent: { uri: createAtUri('at://post'), cid: createCid('cid') } }))).toHaveProperty('message', 'Failed to reply to post');
            mockGetProfile.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.follow('actor'))).toHaveProperty('message', 'Failed to follow user');
            mockGetProfile.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.unfollow('actor'))).toHaveProperty('message', 'Failed to unfollow user');

            await client.login();
            mockListConvos.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.listConversations())).toHaveProperty('message', 'Failed to list conversations');
            mockGetConvoForMembers.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getConversationForMembers(['did:plc:member']))).toHaveProperty('message', 'Failed to get conversation for members');
            mockGetMessages.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.getMessages('convo'))).toHaveProperty('message', 'Failed to get messages');
            mockDetectFacets.mockResolvedValue(undefined);
            mockSendMessage.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.sendDirectMessage('convo', 'text'))).toHaveProperty('message', 'Failed to send direct message');
            mockUpdateRead.mockRejectedValueOnce(new Error('down'));
            expect(await capturedError(() => client.markConversationRead('convo'))).toHaveProperty('message', 'Failed to mark conversation as read');
        });

        test('keeps optional normalization fields only when they have meaningful values', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS) as unknown as {
                normalizeAuthor:             (profile: Record<string, unknown>) => unknown
                normalizeDetailedProfile:    (profile: Record<string, unknown>) => unknown
                normalizeViewer:             (viewer: Record<string, unknown>) => unknown
                normalizeProfileView:        (profile: Record<string, unknown>) => unknown
                normalizeConversationMember: (profile: Record<string, unknown>) => unknown
                normalizeEmbeddedRecord:     (record: Record<string, unknown>) => unknown
                normalizePostEmbed:          (embed: unknown) => unknown
            };
            expect(client.normalizeAuthor(AUTHOR_BASIC)).toEqual(AUTHOR_BASIC);
            expect(client.normalizeDetailedProfile({ ...AUTHOR_BASIC, followersCount: 0, followsCount: 0, postsCount: 0 })).toEqual({ ...AUTHOR_BASIC, followersCount: 0, followsCount: 0, postsCount: 0 });
            const detailedWithoutCounts = client.normalizeDetailedProfile(AUTHOR_BASIC) as Record<string, unknown>;
            expect(detailedWithoutCounts).toEqual(AUTHOR_BASIC);
            for(const key of ['followersCount', 'followsCount', 'postsCount']) {
                expect(Object.hasOwn(detailedWithoutCounts, key)).toBe(false);
            }
            expect(client.normalizeViewer({ bookmarked: false, threadMuted: false, replyDisabled: false, embeddingDisabled: false })).toEqual({ bookmarked: false, threadMuted: false, replyDisabled: false, embeddingDisabled: false });
            const viewerWithoutFlags = client.normalizeViewer({}) as Record<string, unknown>;
            expect(viewerWithoutFlags).toEqual({});
            for(const key of ['bookmarked', 'threadMuted', 'replyDisabled', 'embeddingDisabled']) {
                expect(Object.hasOwn(viewerWithoutFlags, key)).toBe(false);
            }
            // null is distinct from undefined for the `=== undefined` presence checks below:
            // a strict check keeps a literal null value, a loose (== null/undefined) check would drop it.
            const detailedWithNullCounts = client.normalizeDetailedProfile({ ...AUTHOR_BASIC, followersCount: null, followsCount: null, postsCount: null }) as Record<string, unknown>;
            for(const key of ['followersCount', 'followsCount', 'postsCount']) {
                expect(Object.hasOwn(detailedWithNullCounts, key)).toBe(true);
                expect(detailedWithNullCounts[key]).toBeNull();
            }
            const viewerWithNullFlags = client.normalizeViewer({ threadMuted: null, replyDisabled: null, embeddingDisabled: null }) as Record<string, unknown>;
            for(const key of ['threadMuted', 'replyDisabled', 'embeddingDisabled']) {
                expect(Object.hasOwn(viewerWithNullFlags, key)).toBe(true);
                expect(viewerWithNullFlags[key]).toBeNull();
            }
            expect(client.normalizeProfileView({ ...AUTHOR_BASIC, description: 'Bio' })).toEqual({ ...AUTHOR_BASIC, description: 'Bio' });
            const conversationMember = { did: 'did:plc:member1', handle: 'alice.bsky.social', displayName: 'Alice', avatar: 'https://cdn.bsky.app/avatar1.jpg', chatDisabled: false };
            expect(client.normalizeConversationMember(conversationMember)).toEqual(conversationMember);
            const memberWithoutChatFlag = client.normalizeConversationMember({ did: conversationMember.did, handle: conversationMember.handle }) as Record<string, unknown>;
            expect(Object.hasOwn(memberWithoutChatFlag, 'chatDisabled')).toBe(false);
            expect(client.normalizePostEmbed(null)).toBeUndefined();

            const emptyEmbeds = client.normalizeEmbeddedRecord({ ...POST_VIEW, value: {}, embeds: [{ $type: 'unknown' }] });
            expect(emptyEmbeds).not.toHaveProperty('embeds');
        });

        test('omits empty normalized facets and rejects incomplete post-view shapes', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS) as unknown as {
                normalizePost:    (post: Record<string, unknown>) => Promise<Record<string, unknown>>
                normalizeMessage: (message: Record<string, unknown>) => Promise<Record<string, unknown>>
                isPostView:       (view: Record<string, unknown>) => boolean
            };
            const emptyFacet = [{ index: { byteStart: 0, byteEnd: 1 }, features: [{ $type: 'unknown' }] }];
            const post = await client.normalizePost({ ...POST_VIEW, record: { ...POST_RECORD, facets: emptyFacet } });
            expect(post).not.toHaveProperty('facets');
            const message = await client.normalizeMessage({ id: 'message', rev: 'revision', text: 'Hello', sender: { did: 'did:plc:member' }, sentAt: '2026-03-07T12:00:00.000Z', facets: emptyFacet });
            expect(message).not.toHaveProperty('facets');
            expect(message).not.toHaveProperty('embed');

            for(const view of [
                { cid: 'cid', author: {} },
                { uri: 'at://post', author: {} },
                { uri: 'at://post', cid: 'cid' },
                { uri: 1, cid: 'cid', author: {} },
                { uri: 'at://post', cid: 1, author: {} },
                { uri: 'at://post', cid: 'cid', author: null },
            ]) {
                expect(client.isPostView(view)).toBe(false);
            }
        });

        test('keeps validation and absence diagnostics specific', async () => {
            const client = new BlueskyClient(CLIENT_OPTIONS);
            mockGetPosts.mockResolvedValueOnce({ data: { posts: [] } });
            expect(await capturedError(() => client.getPost('at://missing'))).toHaveProperty('message', 'Post not found');

            mockGetPosts.mockResolvedValueOnce({ data: { posts: [undefined] } } as never);
            expect(await capturedError(() => client.getPost('at://invalid'))).toMatchObject({
                message: 'Failed to fetch post',
                context: { originalMessage: 'Invariant violated in getPost: posts[0] undefined after posts.length === 0 guard' },
            });

            mockRichTextState.graphemeLength = 301;
            expect(await capturedError(() => client.validatePostText('too long'))).toHaveProperty('message', 'Post exceeds 300 graphemes (301)');
            mockRichTextState.graphemeLength = 1001;
            expect(await capturedError(() => client.validateDMText('too long'))).toHaveProperty('message', 'DM exceeds 1000 graphemes (1001)');
        });
    });
});

// ---------------------------------------------------------------------------
// Delivery-check reads (#108), non-concurrent so each test owns the shared mocks
// ---------------------------------------------------------------------------

describe('BlueskyClient — delivery-check reads', () => {
    const signal = new AbortController().signal;

    beforeEach(() => {
        mockListRecords.mockReset();
        mockGetMessages.mockReset();
        mockWithProxy.mockReset();
        mockWithProxy.mockImplementation(() => ({
            chat: {
                bsky: {
                    convo: {
                        listConvos:         mockListConvos,
                        getConvoForMembers: mockGetConvoForMembers,
                        getMessages:        mockGetMessages,
                        sendMessage:        mockSendMessage,
                        updateRead:         mockUpdateRead,
                    },
                },
            },
        }));
        mockLogin.mockResolvedValue({});
        mockLogger.error.mockClear();
    });

    describe('ownDid', () => {
        test('is the logged-in account\'s DID', () => {
            expect(new BlueskyClient(CLIENT_OPTIONS).ownDid).toBe('did:plc:testaccount');
        });
    });

    describe('listOwnPostRecords()', () => {
        test('reads one page of the account\'s own post records from its repository, passing the signal', async () => {
            mockListRecords.mockResolvedValueOnce({ data: { records: [], cursor: 'next-page' } });

            const result = await new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords({ limit: 100, cursor: 'this-page', signal });

            expect(mockListRecords.mock.calls).toEqual([[{ repo: 'did:plc:testaccount', collection: 'app.bsky.feed.post', limit: 100, cursor: 'this-page' }, { signal }]]);
            expect(result).toEqual({ records: [], cursor: 'next-page' });
        });

        test('reads the first page with no options', async () => {
            mockListRecords.mockResolvedValueOnce({ data: { records: [] } });

            expect(await new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords()).toEqual({ records: [], cursor: undefined });
            expect(mockListRecords.mock.calls).toEqual([[{ repo: 'did:plc:testaccount', collection: 'app.bsky.feed.post', limit: undefined, cursor: undefined }, { signal: undefined }]]);
        });

        test('maps a reply record to its uri, record key, text, createdAt and parent uri', async () => {
            mockListRecords.mockResolvedValueOnce({ data: { records: [{
                uri:   'at://did:plc:testaccount/app.bsky.feed.post/3lbcdefghijk2',
                cid:   'cid-1',
                value: { text: 'Thanks!', createdAt: '2026-09-24T10:00:00.000Z', reply: { root: { uri: 'at://root' }, parent: { uri: 'at://parent', cid: 'p' } } },
            }] } });

            const { records } = await new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords();

            expect(records).toEqual([{
                uri:            'at://did:plc:testaccount/app.bsky.feed.post/3lbcdefghijk2',
                rkey:           '3lbcdefghijk2',
                text:           'Thanks!',
                createdAt:      '2026-09-24T10:00:00.000Z',
                replyParentUri: 'at://parent',
            }]);
        });

        test('leaves out fields that are missing or not strings, for a post that is not a reply', async () => {
            mockListRecords.mockResolvedValueOnce({ data: { records: [
                { uri: 'at://did/app.bsky.feed.post/a', cid: 'c', value: { text: 7, createdAt: null } },
                { uri: 'at://did/app.bsky.feed.post/b', cid: 'c', value: { reply: null } },
                { uri: 'at://did/app.bsky.feed.post/c', cid: 'c', value: { reply: 'odd' } },
                { uri: 'at://did/app.bsky.feed.post/d', cid: 'c', value: { reply: { parent: null } } },
                { uri: 'at://did/app.bsky.feed.post/e', cid: 'c', value: { reply: { parent: { uri: 5 } } } },
            ] } });

            const { records } = await new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords();

            expect(records).toEqual(['a', 'b', 'c', 'd', 'e'].map(rkey => ({
                uri:            `at://did/app.bsky.feed.post/${rkey}`,
                rkey,
                text:           undefined,
                createdAt:      undefined,
                replyParentUri: undefined,
            })));
        });

        test('maps a failure through the client\'s error mapping', async () => {
            mockListRecords.mockRejectedValueOnce(makeXRPCError(500, 'InternalServerError', 'boom'));

            const error = await capturedError(async () => new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords());

            expect(error).toBeInstanceOf(BskyError);
            expect(error.message).toBe('Failed to list own post records');
            expect((error as BskyError).context).toEqual({ originalMessage: 'boom', error: 'InternalServerError', status: 500 });
        });

        test('retries once on a rate limit and succeeds', async () => {
            mockListRecords.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockListRecords.mockResolvedValueOnce({ data: { records: [] } });

            expect(await new BlueskyClient(CLIENT_OPTIONS).listOwnPostRecords()).toEqual({ records: [], cursor: undefined });
            expect(mockListRecords).toHaveBeenCalledTimes(2);
        });
    });

    describe('getMessageLog()', () => {
        const MESSAGE = { $type: 'chat.bsky.convo.defs#messageView', id: 'm1', rev: 'r1', text: 'Thanks!', sender: { did: 'did:plc:testaccount' }, sentAt: '2026-09-24T10:00:00.000Z' };

        test('preserves three conversation log entries in newest-first order', async () => {
            const middle = { ...MESSAGE, id: 'm2', sentAt: '2026-09-24T09:30:00.000Z' };
            const deleted = { $type: 'chat.bsky.convo.defs#deletedMessageView', id: 'm0', rev: 'r0', sender: { did: 'did:plc:testaccount' }, sentAt: '2026-09-24T09:00:00.000Z' };
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE, middle, deleted] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();

            const result = await client.getMessageLog('convo-1');
            expect(result.messages.map(entry => entry.id)).toEqual(['m1', 'm2', 'm0']);
        });
        const DELETED = { $type: 'chat.bsky.convo.defs#deletedMessageView', id: 'm0', rev: 'r0', sender: { did: 'did:plc:testaccount' }, sentAt: '2026-09-24T09:00:00.000Z' };
        const SYSTEM = { $type: 'chat.bsky.convo.defs#systemMessageView', id: 's1', rev: 'rs', sentAt: '2026-09-24T08:00:00.000Z' };

        test('reads one page of the conversation log, newest first, passing the signal', async () => {
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE, DELETED, SYSTEM], cursor: 'older' } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();

            const result = await client.getMessageLog('convo-1', { limit: 100, cursor: 'newer', signal });

            expect(mockGetMessages.mock.calls as unknown[][]).toEqual([[{ convoId: 'convo-1', limit: 100, cursor: 'newer' }, { signal }]]);
            expect(result).toEqual({
                messages: [
                    { id: 'm1', senderDid: 'did:plc:testaccount', sentAt: '2026-09-24T10:00:00.000Z', text: 'Thanks!', deleted: false },
                    { id: 'm0', senderDid: 'did:plc:testaccount', sentAt: '2026-09-24T09:00:00.000Z', deleted: true },
                ],
                cursor: 'older',
            });
        });

        test('reads the first page with no options', async () => {
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();

            expect(await client.getMessageLog('convo-1')).toEqual({ messages: [], cursor: undefined });
            expect(mockGetMessages.mock.calls as unknown[][]).toEqual([[{ convoId: 'convo-1', limit: undefined, cursor: undefined }, { signal: undefined }]]);
        });

        test('retries once on a rate limit and succeeds', async () => {
            mockGetMessages.mockRejectedValueOnce(makeXRPCError(429, 'RateLimitExceeded'));
            mockGetMessages.mockResolvedValueOnce({ data: { messages: [MESSAGE] } });
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();

            const { messages } = await client.getMessageLog('convo-1');
            expect(messages).toHaveLength(1);
            expect(mockGetMessages).toHaveBeenCalledTimes(2);
        });

        test('rethrows the not-logged-in error unchanged', async () => {
            const error = await capturedError(async () => new BlueskyClient(CLIENT_OPTIONS).getMessageLog('convo-1'));

            expect(error.message).toBe('Chat not available — call login() first');
        });

        test('maps a failure through the client\'s error mapping', async () => {
            mockGetMessages.mockRejectedValueOnce(makeXRPCError(502, 'UpstreamFailure', 'bad gateway'));
            const client = new BlueskyClient(CLIENT_OPTIONS);
            await client.login();

            const error = await capturedError(async () => client.getMessageLog('convo-1'));

            expect(error).toBeInstanceOf(BskyError);
            expect(error.message).toBe('Failed to get message log');
            expect((error as BskyError).context).toEqual({ originalMessage: 'bad gateway', error: 'UpstreamFailure', status: 502 });
        });
    });
});

import { afterEach, beforeEach, describe, test, expect, jest } from 'bun:test';
import { createFakeOperationalStateStore, type FakeOperationalStateStore } from '../../../../helpers/fake-operational-state-store';
import { BskyCheckpointManager, type ConversationWithMessage } from '@/integrations/bsky/checkpoint/checkpoint-manager';
import {
    MAX_PROCESSED_URIS,
    bskyDmCheckpointSchema,
    bskyFeedCheckpointSchema,
    bskyNotificationCheckpointSchema
} from '@/integrations/bsky/checkpoint/types';
import type { BskyFeedItem, BskyNotification, BskyConversation } from '@/integrations/bsky/types';
import type { OperationalStateKey } from '@/storage/operational-state';

const NOW = '2026-03-09T08:30:00.000Z';
const STORED_AT = '2026-03-07T12:00:01.000Z';

const FEED_KEY: OperationalStateKey = { owner: 'bsky', name: 'feeds/following/checkpoint' };
const NOTIF_KEY: OperationalStateKey = { owner: 'bsky', name: 'notifications/checkpoint' };
const DM_KEY: OperationalStateKey = { owner: 'bsky', name: 'dm/checkpoint' };

/** A feed row as it was written before #315: with the `lastIndexedAt` that nothing reads. */
const FEED_CHECKPOINT = {
    service:       'bsky',
    type:          'feed',
    feedName:      'following',
    lastIndexedAt: '2026-03-07T12:00:00.000Z',
    processedUris: ['at://did:plc:abc/app.bsky.feed.post/123'],
    updatedAt:     STORED_AT,
};

const NOTIF_CHECKPOINT = {
    service:       'bsky',
    type:          'notification',
    lastSeenAt:    '2026-03-07T12:00:00.000Z',
    processedUris: ['at://did:plc:abc/app.bsky.feed.like/456'],
    updatedAt:     STORED_AT,
};

/** A DM row as it was written before #315: with the `lastSeenSentAt` that nothing reads. */
const DM_CHECKPOINT = {
    service:             'bsky',
    type:                'dm',
    lastSeenSentAt:      '2026-03-07T12:00:00.000Z',
    processedMessageIds: ['msg-existing'],
    updatedAt:           STORED_AT,
};

function makeFeedItem(uri: string): BskyFeedItem {
    return {
        post: {
            uri,
            cid:         'bafycid',
            author:      { did: 'did:plc:author', handle: 'author.bsky.social' },
            text:        'Hello',
            createdAt:   NOW,
            replyCount:  0,
            likeCount:   0,
            repostCount: 0,
            indexedAt:   NOW,
        },
    };
}

function makeNotification(uri: string, indexedAt = NOW): BskyNotification {
    return { reason: 'like', uri, author: { did: 'did:plc:author', handle: 'author.bsky.social' }, indexedAt };
}

function makeConvo(messageId: string, unreadCount = 1): ConversationWithMessage {
    return {
        id:          `convo-of-${messageId}`,
        rev:         'rev-1',
        members:     [],
        muted:       false,
        unreadCount,
        lastMessage: { id: messageId, rev: 'msg-rev-1', text: 'hi', senderDid: 'did:plc:sender', sentAt: NOW },
    };
}

/** `count` distinct ids: `id-0`, `id-1`, … */
function manyIds(count: number): string[] {
    return Array.from({ length: count }, (_, i) => `id-${i}`);
}

describe('BskyCheckpointManager', () => {
    let store: FakeOperationalStateStore;
    let manager: BskyCheckpointManager;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        store = createFakeOperationalStateStore();
        manager = new BskyCheckpointManager({ store });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    function failNextWrite(): void {
        store.put.mockImplementationOnce(() => {
            throw new Error('disk full');
        });
    }

    describe('processFeedItems()', () => {
        test('without a checkpoint every item is new, and the row holds exactly these fields', async () => {
            const items = [makeFeedItem('at://uri/1'), makeFeedItem('at://uri/2')];

            expect(await manager.processFeedItems('following', items)).toEqual({ newItems: items, totalFetched: 2 });

            expect(store.read.mock.calls).toEqual([[FEED_KEY, bskyFeedCheckpointSchema]]);
            expect(store.put.mock.calls).toEqual([[FEED_KEY, {
                service: 'bsky', type: 'feed', feedName: 'following', processedUris: ['at://uri/1', 'at://uri/2'], updatedAt: NOW,
            }]]);
        });

        test('reads a row from before #315, returns only the new items and adds their uris after the stored ones', async () => {
            store.seed(FEED_KEY, FEED_CHECKPOINT);
            const known = makeFeedItem('at://did:plc:abc/app.bsky.feed.post/123');
            const fresh = makeFeedItem('at://uri/new');

            expect(await manager.processFeedItems('following', [fresh, known])).toEqual({ newItems: [fresh], totalFetched: 2 });

            expect(store.stored(FEED_KEY)).toEqual({
                service: 'bsky', type: 'feed', feedName: 'following', processedUris: ['at://did:plc:abc/app.bsky.feed.post/123', 'at://uri/new'], updatedAt: NOW,
            });
        });

        test('uses the sanitized feed name in the key and stores the name as given', async () => {
            const feedName = 'at://did:plc:abc/app.bsky.feed.generator/my-feed';
            const key: OperationalStateKey = { owner: 'bsky', name: 'feeds/at-did:plc:abc-app.bsky.feed.generator-my-feed/checkpoint' };

            await manager.processFeedItems(feedName, []);

            expect(store.read).toHaveBeenCalledWith(key, bskyFeedCheckpointSchema);
            expect(store.stored(key)).toEqual({ service: 'bsky', type: 'feed', feedName, processedUris: [], updatedAt: NOW });
        });

        test.each([
            ['not JSON', 'not json'],
            ['not a feed checkpoint', JSON.stringify({ ...FEED_CHECKPOINT, service: 'wrong' })],
        ])('a stored row that is %s counts as absent', async (_name, content) => {
            store.seedRaw(FEED_KEY, content);
            const item = makeFeedItem('at://did:plc:abc/app.bsky.feed.post/123');

            const result = await manager.processFeedItems('following', [item]);

            expect(result.newItems).toEqual([item]);
        });

        test('keeps the newest MAX_PROCESSED_URIS uris and drops the oldest', async () => {
            const ids = manyIds(MAX_PROCESSED_URIS);
            store.seed(FEED_KEY, { ...FEED_CHECKPOINT, processedUris: ids });
            await manager.processFeedItems('following', []);
            expect(store.stored(FEED_KEY)).toMatchObject({ processedUris: ids });

            await manager.processFeedItems('following', [makeFeedItem('at://uri/new')]);
            expect(store.stored(FEED_KEY)).toMatchObject({ processedUris: [...ids.slice(1), 'at://uri/new'] });
        });

        test('stores a uri once when it was stored already or is fetched twice', async () => {
            store.seed(FEED_KEY, FEED_CHECKPOINT);

            await manager.processFeedItems('following', [
                makeFeedItem('at://uri/twice'), makeFeedItem('at://did:plc:abc/app.bsky.feed.post/123'), makeFeedItem('at://uri/twice'),
            ]);

            expect(store.stored(FEED_KEY)).toMatchObject({ processedUris: ['at://did:plc:abc/app.bsky.feed.post/123', 'at://uri/twice'] });
        });

        test('two calls at the same time report an item once, and store the items of both', async () => {
            const [first, both, second] = ['at://uri/1', 'at://uri/both', 'at://uri/2'].map(uri => makeFeedItem(uri));

            const results = await Promise.all([
                manager.processFeedItems('following', [first, both]),
                manager.processFeedItems('following', [both, second]),
            ]);

            expect(results.map(({ newItems }) => newItems)).toEqual([[first, both], [second]]);
            expect(store.stored(FEED_KEY)).toMatchObject({ processedUris: ['at://uri/1', 'at://uri/both', 'at://uri/2'] });
        });

        test('rejects when the store write fails', async () => {
            failNextWrite();
            await expect(manager.processFeedItems('following', [])).rejects.toThrow('disk full');
        });
    });

    describe('processNotifications()', () => {
        test('without a checkpoint every notification is new, and the row holds exactly these fields', async () => {
            // The newest is in the middle, so only a sort finds it.
            const notifications = [
                makeNotification('at://n/1', '2026-01-01T00:00:01.000Z'),
                makeNotification('at://n/2', '2026-01-01T00:00:03.000Z'),
                makeNotification('at://n/3', '2026-01-01T00:00:02.000Z'),
            ];

            expect(await manager.processNotifications(notifications)).toEqual({
                newNotifications: notifications, totalFetched: 3, lastSeenAt: '2026-01-01T00:00:03.000Z', hadExistingCheckpoint: false,
            });

            expect(store.read.mock.calls).toEqual([[NOTIF_KEY, bskyNotificationCheckpointSchema]]);
            expect(store.put.mock.calls).toEqual([[NOTIF_KEY, {
                service: 'bsky', type: 'notification', lastSeenAt: '2026-01-01T00:00:03.000Z', processedUris: ['at://n/1', 'at://n/2', 'at://n/3'], updatedAt: NOW,
            }]]);
        });

        test('returns only the new notifications and adds their uris after the stored ones', async () => {
            store.seed(NOTIF_KEY, NOTIF_CHECKPOINT);
            const known = makeNotification('at://did:plc:abc/app.bsky.feed.like/456');
            const fresh = makeNotification('at://notif/new');

            expect(await manager.processNotifications([fresh, known])).toEqual({
                newNotifications: [fresh], totalFetched: 2, lastSeenAt: NOW, hadExistingCheckpoint: true,
            });

            expect(store.stored(NOTIF_KEY)).toEqual({ ...NOTIF_CHECKPOINT, lastSeenAt: NOW, processedUris: [known.uri, fresh.uri], updatedAt: NOW });
        });

        test('keeps the stored lastSeenAt when nothing was fetched', async () => {
            store.seed(NOTIF_KEY, NOTIF_CHECKPOINT);

            expect(await manager.processNotifications([])).toEqual({
                newNotifications: [], totalFetched: 0, lastSeenAt: NOTIF_CHECKPOINT.lastSeenAt, hadExistingCheckpoint: true,
            });

            expect(store.stored(NOTIF_KEY)).toEqual({ ...NOTIF_CHECKPOINT, updatedAt: NOW });
        });

        test('has no lastSeenAt when nothing was fetched and no checkpoint exists', async () => {
            expect(await manager.processNotifications([])).toEqual({
                newNotifications: [], totalFetched: 0, lastSeenAt: undefined, hadExistingCheckpoint: false,
            });
        });

        test.each([
            ['not JSON', '{invalid'],
            ['not a notification checkpoint', JSON.stringify({ ...NOTIF_CHECKPOINT, type: 'wrong' })],
        ])('a stored row that is %s counts as absent', async (_name, content) => {
            store.seedRaw(NOTIF_KEY, content);

            const result = await manager.processNotifications([]);

            expect(result.hadExistingCheckpoint).toBeFalse();
        });

        test('two calls at the same time report a notification once, and store the notifications of both', async () => {
            const [first, both, second] = ['at://n/1', 'at://n/both', 'at://n/2'].map(uri => makeNotification(uri));

            const results = await Promise.all([manager.processNotifications([first, both]), manager.processNotifications([both, second])]);

            expect(results.map(({ newNotifications }) => newNotifications)).toEqual([[first, both], [second]]);
            expect(store.stored(NOTIF_KEY)).toMatchObject({ processedUris: ['at://n/1', 'at://n/both', 'at://n/2'] });
        });

        test('rejects when the store write fails', async () => {
            failNextWrite();
            await expect(manager.processNotifications([])).rejects.toThrow('disk full');
        });
    });

    describe('findNewDirectMessages()', () => {
        test('returns the unread conversations with a message, and writes nothing', async () => {
            const unread = makeConvo('msg-1');
            const { lastMessage: _, ...withoutMessage } = makeConvo('msg-none');
            const convos: BskyConversation[] = [unread, withoutMessage, makeConvo('msg-read', 0), makeConvo('msg-negative', -1)];

            expect(await manager.findNewDirectMessages(convos)).toEqual([unread]);

            expect(store.read.mock.calls).toEqual([[DM_KEY, bskyDmCheckpointSchema]]);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('leaves out a message that is stored as seen, also by a row from before #315', async () => {
            store.seed(DM_KEY, DM_CHECKPOINT);

            expect(await manager.findNewDirectMessages([makeConvo('msg-existing')])).toEqual([]);
        });

        test('a new message in a conversation that was seen before is new (the message id counts, not the conversation id)', async () => {
            const convo = makeConvo('msg-new');
            store.seed(DM_KEY, { ...DM_CHECKPOINT, processedMessageIds: ['msg-old', convo.id] });

            expect(await manager.findNewDirectMessages([convo])).toEqual([convo]);
        });

        test.each([
            ['not JSON', '{invalid'],
            ['not a DM checkpoint', JSON.stringify({ ...DM_CHECKPOINT, type: 'wrong' })],
        ])('a stored row that is %s counts as absent', async (_name, content) => {
            store.seedRaw(DM_KEY, content);
            const convo = makeConvo('msg-existing');

            expect(await manager.findNewDirectMessages([convo])).toEqual([convo]);
        });
    });

    describe('markDirectMessagesSeen()', () => {
        test('without a checkpoint stores exactly these fields, and the messages are no longer new', async () => {
            const convos = [makeConvo('msg-1'), makeConvo('msg-2')];

            await manager.markDirectMessagesSeen(convos);

            expect(store.read.mock.calls).toEqual([[DM_KEY, bskyDmCheckpointSchema]]);
            expect(store.put.mock.calls).toEqual([[DM_KEY, {
                service: 'bsky', type: 'dm', processedMessageIds: ['msg-1', 'msg-2'], updatedAt: NOW,
            }]]);
            expect(await manager.findNewDirectMessages(convos)).toEqual([]);
        });

        test('adds the messages after those stored before', async () => {
            store.seed(DM_KEY, DM_CHECKPOINT);

            await manager.markDirectMessagesSeen([makeConvo('msg-new')]);

            expect(store.stored(DM_KEY)).toEqual({ service: 'bsky', type: 'dm', processedMessageIds: ['msg-existing', 'msg-new'], updatedAt: NOW });
        });

        test('two calls at the same time store the messages of both', async () => {
            await Promise.all([manager.markDirectMessagesSeen([makeConvo('msg-1')]), manager.markDirectMessagesSeen([makeConvo('msg-2')])]);

            expect(store.stored(DM_KEY)).toMatchObject({ processedMessageIds: ['msg-1', 'msg-2'] });
        });

        test('rejects when the store write fails', async () => {
            failNextWrite();
            await expect(manager.markDirectMessagesSeen([makeConvo('msg-1')])).rejects.toThrow('disk full');
        });
    });
});

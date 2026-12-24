/**
 * A message Discord accepted whose outbox row could not be deleted, or whose process died first
 * (#253): the real backend, drainer and replay against a fake channel whose history holds what
 * was sent to it.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import type { Message, MessageCreateOptions, TextChannel } from 'discord.js';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockWithDiscordRetry, originalWithDiscordRetry } from '../../../setup';
import { createChannelId } from '@/agent/types';
import type { EmailApprovalCardPresenter } from '@/integrations/discord/approvals/email-approval-cards';
import { describeDiscardedMessage } from '@/integrations/discord/outbox-discard-notice';
import { createOutboxReplayDeliverFn, deliveryTokenFor, maxPartTextLengthFor, type OutboxReplayDeps } from '@/integrations/discord/outbox-replay';
import type { ServiceHealthRegistry } from '@/services/health-registry';
import { createOutboxDrainer, OutboxBackend, OUTBOX_DEFERRED_RETRY_DELAY_MS, type OutboxDrainer, type OutboxItem } from '@/services/outbox';
import { createEpochSeconds } from '@/storage';
import { decodeDeliveryCode } from '@/utils';

const CREATED = '2026-12-01T12:00:00.000Z';
const LATER = '2026-12-01T12:00:05.000Z';
const NOTHING = { delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 };
const BOT_ID = 'bot-user-1';
const NOTICE_SUBJECT = 'A queued Discord message to channel ch-1 was dropped';

function makeItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
    return {
        id:          'aaaaaaaa-1111-4222-8333-444444444444',
        createdAt:   CREATED,
        type:        'agent_response',
        service:     'discord',
        destination: createChannelId('ch-1'),
        payload:     { text: 'Hello' },
        priority:    'high',
        dedupeKey:   'dedupe',
        epoch:       1,
        ...overrides,
        // Delivery mutates item.progress, so no two items may share it.
        progress:    { attemptCount: 0, deliveryToken: 'token', ...overrides.progress },
    };
}

/** Text that splits into exactly three parts. */
function threeParts(): string {
    return 'a'.repeat(2 * maxPartTextLengthFor(makeItem()) + 1);
}

type SendStep = 'post' | 'post then time out' | 'post then die' | 'die' | Error;

/** A channel that keeps what it accepted. `steps` scripts its first sends; later ones just post. */
function fakeChannel(steps: SendStep[] = []) {
    const posted: { id: string, content: string, author: { id: string }, components: unknown[] }[] = [];
    let death = Promise.withResolvers<undefined>();
    const send = mock(async (payload: MessageCreateOptions): Promise<Message> => {
        const step = steps.shift() ?? 'post';
        if(step instanceof Error) {
            throw step;
        }
        const id = `m${posted.length}`;
        if(step !== 'die') {
            posted.push({ id, content: payload.content ?? '', author: { id: BOT_ID }, components: [] });
        }
        if(step === 'post then time out') {
            throw timeout();
        }
        if(step !== 'post') {
            // The process dies here: this request is never answered.
            death.resolve(undefined);
            death = Promise.withResolvers<undefined>();
            return Promise.withResolvers<Message>().promise;
        }
        return { id } as Message;
    });
    const fetchHistory = mock(async (options: object) => {
        if('message' in options) {
            // A look for one message is the check of a reply's target, which is always deleted here.
            throw Object.assign(new Error('Unknown Message'), { status: 404, code: 10_008 });
        }
        return new Map(posted.slice(-100).map(message => [message.id, message]));
    });
    /** Pushes everything posted so far out of the newest 100 messages. */
    const bury = (): void => {
        posted.push(...Array.from({ length: 100 }, (_, index) => ({ id: `other${index}`, content: 'chatter', author: { id: 'someone-else' }, components: [] })));
    };
    const channel = { id: 'ch-1', client: { user: { id: BOT_ID } }, send, messages: { fetch: fetchHistory } } as unknown as TextChannel;
    return { channel, send, fetchHistory, bury, nextDeath: async () => death.promise, codes: () => posted.map(({ content }) => decodeDeliveryCode(content)) };
}

function rejection(): Error {
    return Object.assign(new Error('Missing Access'), { status: 403, code: 50_001 });
}

function unknownChannel(): Error {
    return Object.assign(new Error('Unknown Channel'), { status: 404, code: 10_003 });
}

function timeout(): Error {
    return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

/** Lets one coming send, after `clearSends` ordinary ones, retry as in production but without the pause. */
function retrySend(clearSends = 0): void {
    for(let send = 0; send < clearSends; send++) {
        mockWithDiscordRetry.mockImplementationOnce(async operation => operation());
    }
    mockWithDiscordRetry.mockImplementationOnce(async operation => originalWithDiscordRetry(operation, { deps: { sleep: async () => undefined } }));
}

describe('an outbox row whose send may have gone unacknowledged', () => {
    let db: Database;
    let backend: OutboxBackend;
    let drainers: OutboxDrainer[];
    let notices: string[];
    const logger = { debug: mock(), info: mock(), warn: mock(), error: mock() };

    /** A drainer as a fresh process would build it, on the same database. */
    function startProcess(channel: TextChannel, deps: Partial<OutboxReplayDeps> & { epoch?: number, maxAttempts?: number, abandon?: boolean, untold?: boolean } = {}): OutboxDrainer {
        const report = (item: OutboxItem, reason: Parameters<typeof describeDiscardedMessage>[1]): boolean => {
            if(deps.untold === true) {
                return false;
            }
            notices.push(describeDiscardedMessage(item, reason).text);
            return true;
        };
        backend = new OutboxBackend(db, logger);
        backend.reportExpiredTo(report);
        const drainer = createOutboxDrainer({
            outboxBackend:     backend,
            registry:          { isAvailable: () => true, getEntry: () => ({ epoch: deps.epoch ?? 1 }) } as unknown as ServiceHealthRegistry,
            deliverFn:         createOutboxReplayDeliverFn({ fetchChannel: deps.fetchChannel ?? (async () => channel), emailApprovalCards: deps.emailApprovalCards }),
            failureClassifier: { classify: async () => ({ disposition: deps.abandon === true ? 'abandon' : 'retry', confidence: 1 }) },
            maxAttempts:       deps.maxAttempts,
            reportDiscard:     report,
            logger,
        });
        drainers.push(drainer);
        return drainer;
    }

    function rows(): OutboxItem[] {
        return db.query<{ item: string }, []>('SELECT item FROM outbox ORDER BY seq').all().map(({ item }) => JSON.parse(item) as OutboxItem);
    }

    /** Makes every such write fail until `repair()`: to any row, or only to the one with `dedupeKey`. */
    function fail(operation: 'DELETE' | 'UPDATE', dedupeKey?: string): void {
        const when = dedupeKey === undefined ? '' : `WHEN OLD.dedupe_key = '${dedupeKey}'`;
        db.run(`CREATE TEMP TRIGGER fail_write BEFORE ${operation} ON outbox ${when} BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
    }

    function repair(): void {
        db.run('DROP TRIGGER fail_write');
    }

    /** Runs the clock to the drainer's one deferred retry, not a moment sooner, and waits for the drain it starts. */
    async function deferredDrain(): Promise<void> {
        const ended = Promise.withResolvers<undefined>();
        const endBatch = backend.endBatch.bind(backend);
        backend.endBatch = (items) => {
            endBatch(items);
            ended.resolve(undefined);
        };
        jest.advanceTimersByTime(OUTBOX_DEFERRED_RETRY_DELAY_MS - 1);
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(1);
        await ended.promise;
        // The drain arms any recovery only once its batch has ended, a few turns later.
        for(let turn = 0; turn < 10; turn++) {
            // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the drain's promise chain.
            await Promise.resolve();
        }
    }

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(CREATED));
        db = createTestDatabase();
        backend = new OutboxBackend(db, logger);
        drainers = [];
        notices = [];
    });

    afterEach(() => {
        // Not awaited: a drainer whose process "died" never settles. Stopping clears its timer.
        for(const drainer of drainers) {
            void drainer.stop();
        }
        db.close();
        jest.useRealTimers();
        for(const method of Object.values(logger)) {
            method.mockClear();
        }
    });

    describe('after a post whose delete failed', () => {
        test('the next drain finds the message in history and does not post it again', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            await backend.enqueue(makeItem());
            const drainer = startProcess(channel);
            fail('DELETE');
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, unacknowledged: 1 });
            expect(fetchHistory).not.toHaveBeenCalled();
            expect(rows()).toEqual([makeItem({ progress: { attemptCount: 0, outcome: 'unknown', lastAttemptAt: LATER } })]);
            repair();

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([]);
        });

        test('with no other wake, the row is found in history and deleted 30 seconds later, without a second post', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            await backend.enqueue(makeItem());
            fail('DELETE');
            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, unacknowledged: 1 });
            repair();

            await deferredDrain();

            expect(rows()).toEqual([]);
            expect(send).toHaveBeenCalledTimes(1);
            expect(fetchHistory).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('a delete that keeps failing is retried every 30 seconds without another post', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            await backend.enqueue(makeItem());
            fail('DELETE');
            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, unacknowledged: 1 });

            await deferredDrain();
            await deferredDrain();

            expect(fetchHistory).toHaveBeenCalledTimes(2);
            expect(rows().map(({ progress }) => [progress.attemptCount, progress.outcome])).toEqual([[0, 'unknown']]);
            expect(logger.error.mock.calls.map(([, message]) => message as string)).toEqual(Array.from({ length: 3 }, () => 'Outbox item delivered but unacknowledged'));
            repair();
            await deferredDrain();
            expect(rows()).toEqual([]);
            expect(send).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('a ready row beyond the full batch is sent by the same retry', async () => {
            const { channel, codes } = fakeChannel();
            const items = Array.from({ length: 11 }, (_, index) => makeItem({
                id:        `aaaaaaaa-1111-4222-8333-4444444444${10 + index}`,
                dedupeKey: `row-${index}`,
                progress:  { attemptCount: 0, deliveryToken: `token${index}` },
            }));
            await Promise.all(items.map(async item => backend.enqueue(item)));
            fail('DELETE', 'row-0');
            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, delivered: 9, unacknowledged: 1 });
            repair();
            expect(rows().map(({ dedupeKey }) => dedupeKey)).toEqual(['row-0', 'row-10']);

            await deferredDrain();

            expect(codes()).toEqual(items.map(item => deliveryTokenFor(item, 0)));
            expect(rows()).toEqual([]);
        });

        test('a rich payload is found by its own code', async () => {
            const { channel, codes } = fakeChannel();
            const item = makeItem({ payload: { text: 'Hello', embeds: [{ title: 'Rich' }] } });
            await backend.enqueue(item);
            const drainer = startProcess(channel);
            fail('DELETE');
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, unacknowledged: 1 });
            repair();

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(codes()).toEqual([deliveryTokenFor(item, 0), deliveryTokenFor(item, 1)]);
        });

        test('it is described as possibly posted when it expires', async () => {
            await backend.enqueue(makeItem());
            const drainer = startProcess(fakeChannel().channel);
            fail('DELETE');
            await drainer.drain('discord');
            repair();

            expect(backend.deleteExpired(createEpochSeconds((Date.parse(CREATED) / 1000) + 86_400))).toBe(1);

            expect(notices).toEqual([`${NOTICE_SUBJECT}, but it may already have been posted: the outbox has no record of its delivery, and it expired 24 hours after it was queued or last tried. Check the channel before sending it again. Unconfirmed text:\n\nHello`]);
        });

        test('it is described as possibly posted when it is discarded', async () => {
            await backend.enqueue(makeItem());
            const { channel } = fakeChannel();
            fail('DELETE');
            await startProcess(channel).drain('discord');
            repair();

            expect(await startProcess(channel, { epoch: 0 }).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(notices).toEqual([`${NOTICE_SUBJECT}, but it may already have been posted: the outbox has no record of its delivery, and it was queued under a Discord connection that no longer applies. Check the channel before sending it again. Unconfirmed text:\n\nHello`]);
        });
    });

    describe('after a crash', () => {
        test('between the post and the delete, a new process finds the message and does not post it again', async () => {
            const { channel, send, nextDeath } = fakeChannel(['post then die']);
            await backend.enqueue(makeItem());
            const died = nextDeath();
            void startProcess(channel).drain('discord');
            await died;

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
        });

        test.each<[string, SendStep]>([
            ['after posting', 'post then die'],
            ['before posting', 'die'],
        ])('on the second of three parts, %s it, a new process posts only the missing parts', async (_name, step) => {
            const { channel, codes, nextDeath } = fakeChannel(['post', step]);
            const item = makeItem({ payload: { text: threeParts() } });
            await backend.enqueue(item);
            const died = nextDeath();
            void startProcess(channel).drain('discord');
            await died;

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(codes()).toEqual([deliveryTokenFor(item, 0), deliveryTokenFor(item, 1), deliveryTokenFor(item, 2)]);
        });

        test('while resuming, the parts found in history are recorded and the row is uncertain again', async () => {
            const { channel, codes, nextDeath } = fakeChannel(['post', 'die', 'post then die']);
            const item = makeItem({ payload: { text: threeParts() } });
            await backend.enqueue(item);
            const died = nextDeath();
            void startProcess(channel).drain('discord');
            await died;
            const diedAgain = nextDeath();
            void startProcess(channel).drain('discord');
            await diedAgain;

            expect(rows()).toEqual([{ ...item, progress: { ...item.progress, outcome: 'unknown', deliveredParts: 1, lastAttemptAt: CREATED } }]);
            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(codes()).toEqual([deliveryTokenFor(item, 0), deliveryTokenFor(item, 1), deliveryTokenFor(item, 2)]);
        });

        test('before an approval card was linked, a new process links the posted card, though its draft moved on', async () => {
            const { channel, send, nextDeath } = fakeChannel(['post then die']);
            const completion = { kind: 'email_approval_card', draftUid: 7, edits: 0 } as const;
            const cards = {
                inspectQueuedCard:   mock(async () => ({ obsolete: false })),
                reconcileQueuedCard: mock(async () => undefined),
                retirePreviousCard:  mock(async () => undefined),
            };
            const emailApprovalCards = cards as unknown as EmailApprovalCardPresenter;
            await backend.enqueue(makeItem({ type: 'email_approval', payload: { embeds: [{ title: 'Approve?' }] }, completion }));
            const died = nextDeath();
            void startProcess(channel, { emailApprovalCards }).drain('discord');
            await died;
            expect(cards.reconcileQueuedCard).not.toHaveBeenCalled();
            cards.inspectQueuedCard.mockImplementation(async () => ({ obsolete: true }));

            expect(await startProcess(channel, { emailApprovalCards }).drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(send).toHaveBeenCalledTimes(1);
            expect(cards.reconcileQueuedCard.mock.calls as unknown[]).toEqual([[completion, { channelId: 'ch-1', messageId: 'm0' }]]);
            expect(cards.retirePreviousCard).not.toHaveBeenCalled();
        });
    });

    describe('when the record before the send cannot be written', () => {
        test.each<[string, OutboxItem['progress']]>([
            ['a row never sent', { attemptCount: 0 }],
            ['a row whose last send is uncertain', { attemptCount: 1, outcome: 'unknown', lastError: 'timed out' }],
        ])('%s is not sent, keeps its progress, and is tried again after a delay', async (_name, progress) => {
            const { channel, send } = fakeChannel();
            const item = makeItem({ progress });
            await backend.enqueue(item);
            const drainer = startProcess(channel);
            fail('UPDATE');

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, failed: 1 });

            expect(send).not.toHaveBeenCalled();
            expect(rows()).toEqual([item]);
            expect(logger.error.mock.calls).toEqual([[
                { service: 'discord', itemId: item.id, error: expect.objectContaining({ message: 'database is locked' }) },
                'Outbox item not sent: could not record that it was about to be',
            ]]);
            repair();
            await deferredDrain();
            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
        });
    });

    describe('when Discord definitively rejects the send', () => {
        test('the row is a known non-delivery with one attempt counted, and is resent without reading history', async () => {
            const { channel, send, fetchHistory } = fakeChannel([rejection()]);
            const item = makeItem();
            await backend.enqueue(item);
            const drainer = startProcess(channel);

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, failed: 1 });

            expect(rows()).toEqual([{ ...item, progress: { attemptCount: 1, deliveryToken: 'token', outcome: 'retryable', lastError: 'Missing Access', lastAttemptAt: CREATED, nextAttemptAt: '2026-12-01T12:00:01.000Z' } }]);
            jest.setSystemTime(new Date(LATER));
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(send).toHaveBeenCalledTimes(2);
            expect(fetchHistory).not.toHaveBeenCalled();
        });

        test.each([
            ['on the last attempt', { maxAttempts: 1 }, 'it ran out of delivery attempts'],
            ['with an error judged permanent', { abandon: true }, 'Discord rejected it with an error judged permanent'],
        ])('%s, it is discarded and reported as not delivered', async (_name, deps, cause) => {
            await backend.enqueue(makeItem());

            expect(await startProcess(fakeChannel([rejection()]).channel, deps).drain('discord')).toEqual({ ...NOTHING, failed: 1, discarded: 1 });

            expect(rows()).toEqual([]);
            expect(notices).toEqual([`${NOTICE_SUBJECT} and NOT delivered: ${cause} (last error: Missing Access). Undelivered text:\n\nHello`]);
        });
    });

    describe('when a try times out and its retry is definitively rejected (#254)', () => {
        const UNCERTAIN = { attemptCount: 1, deliveryToken: 'token', outcome: 'unknown', lastError: 'Missing Access', lastAttemptAt: CREATED, nextAttemptAt: '2026-12-01T12:00:01.000Z' } as const;

        test.each<[string, OutboxItem['payload']]>([
            ['text', { text: 'Hello' }],
            ['an embed', { embeds: [{ title: 'Rich' }] }],
        ])('posted %s is found in history by the next replay, not posted again or reported lost', async (_name, payload) => {
            const { channel, send, codes } = fakeChannel(['post then time out', rejection()]);
            const item = makeItem({ payload });
            await backend.enqueue(item);
            const drainer = startProcess(channel, { abandon: true });
            retrySend();

            expect(await drainer.drain('discord')).toEqual(NOTHING);

            expect(rows()).toEqual([{ ...item, progress: UNCERTAIN }]);
            jest.setSystemTime(new Date(LATER));
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(send).toHaveBeenCalledTimes(2);
            expect(codes()).toEqual([deliveryTokenFor(item, 0)]);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([]);
        });

        test('a message missing from history is sent again, and a clear rejection then settles the outcome', async () => {
            const { channel, send, fetchHistory, codes } = fakeChannel([timeout(), rejection(), rejection()]);
            const item = makeItem();
            await backend.enqueue(item);
            const drainer = startProcess(channel);
            retrySend();
            await drainer.drain('discord');
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, failed: 1 });

            expect(rows()).toEqual([{ ...item, progress: { attemptCount: 2, deliveryToken: 'token', outcome: 'retryable', lastError: 'Missing Access', lastAttemptAt: LATER, nextAttemptAt: '2026-12-01T12:00:07.000Z', deliveredParts: 0 } }]);
            jest.setSystemTime(new Date('2026-12-01T12:00:07.000Z'));
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(send).toHaveBeenCalledTimes(4);
            expect(fetchHistory).toHaveBeenCalledTimes(1);
            expect(codes()).toEqual([deliveryTokenFor(item, 0)]);
        });

        test('on a later part, the parts before it stay confirmed and only the missing ones are posted', async () => {
            const { channel, codes } = fakeChannel(['post', 'post then time out', rejection()]);
            const item = makeItem({ payload: { text: threeParts() } });
            await backend.enqueue(item);
            const drainer = startProcess(channel);
            retrySend(1);

            expect(await drainer.drain('discord')).toEqual(NOTHING);

            expect(rows()).toEqual([{ ...item, progress: { ...UNCERTAIN, deliveredParts: 1 } }]);
            jest.setSystemTime(new Date(LATER));
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(codes()).toEqual([deliveryTokenFor(item, 0), deliveryTokenFor(item, 1), deliveryTokenFor(item, 2)]);
        });

        test('a posted reply whose target was then deleted counts as delivered', async () => {
            const { channel, send, fetchHistory } = fakeChannel(['post then time out', rejection()]);
            await backend.enqueue(makeItem({ payload: { text: 'Hello', replyToMessageId: '42' } }));
            const drainer = startProcess(channel);
            retrySend();

            expect(await drainer.drain('discord')).toEqual(NOTHING);

            expect(fetchHistory).not.toHaveBeenCalled();
            jest.setSystemTime(new Date(LATER));
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });
            expect(fetchHistory.mock.calls).toEqual([[{ limit: 100 }]]);
            expect(send).toHaveBeenCalledTimes(2);
            expect(notices).toEqual([]);
        });

        test('a reply missing from history whose target was deleted is dropped with its own notice', async () => {
            const { channel, send, fetchHistory } = fakeChannel([timeout(), rejection(), rejection()]);
            await backend.enqueue(makeItem({ payload: { text: 'Hello', replyToMessageId: '42' } }));
            const drainer = startProcess(channel);
            retrySend();
            await drainer.drain('discord');
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[{ limit: 100 }], [{ message: '42', force: true }]]);
            expect(send).toHaveBeenCalledTimes(3);
            expect(rows()).toEqual([]);
            expect(notices).toEqual(['A queued Discord reply was dropped and NOT posted: the message it replied to (42) in channel ch-1 was deleted before the reply could be delivered. Undelivered text:\n\nHello']);
        });
    });

    describe('when the last allowed attempt ends unclear (#257)', () => {
        const LOOK = { limit: 100 };
        const TARGET_CHECK = { message: '42', force: true };
        const unconfirmed = (lastError: string, text = ' Unconfirmed text:\n\nHello'): string => `${NOTICE_SUBJECT}, but it may already have been posted: the outbox has no record of its delivery, and it ran out of delivery attempts (last error: ${lastError}). Check the channel before sending it again.${text}`;
        const NOT_FOUND = 'a last look did not find it among the newest 100 messages of its channel, but an earlier post would not show there';
        const NOT_FOUND_NOTICE = unconfirmed(NOT_FOUND);
        const TARGET_GONE_NOTICE = unconfirmed(`${NOT_FOUND}; the message it replied to no longer exists`);
        const UNREADABLE_NOTICE = unconfirmed('timed out');
        const REPLY = { text: 'Hello', replyToMessageId: '42' };

        function spent(overrides: Partial<OutboxItem> = {}): OutboxItem {
            return makeItem({ ...overrides, progress: { attemptCount: 10, outcome: 'unknown', lastError: 'timed out' } });
        }

        test('a posted message is found by one look when the retry falls due, and no loss is reported', async () => {
            const { channel, send, fetchHistory } = fakeChannel(['post then time out', rejection()]);
            await backend.enqueue(makeItem());
            const drainer = startProcess(channel, { maxAttempts: 1 });
            retrySend();
            expect(await drainer.drain('discord')).toEqual(NOTHING);
            expect(fetchHistory).not.toHaveBeenCalled();
            expect(rows().map(({ progress }) => [progress.attemptCount, progress.outcome])).toEqual([[1, 'unknown']]);
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK]]);
            expect(send).toHaveBeenCalledTimes(2);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([]);
        });

        test('a posted approval card is linked to its action', async () => {
            const { channel, send } = fakeChannel(['post then time out']);
            const completion = { kind: 'email_approval_card', draftUid: 7, edits: 0 } as const;
            const cards = {
                inspectQueuedCard:   mock(async () => ({ obsolete: false })),
                reconcileQueuedCard: mock(async () => undefined),
                retirePreviousCard:  mock(async () => undefined),
            };
            await backend.enqueue(makeItem({ type: 'email_approval', payload: { embeds: [{ title: 'Approve?' }] }, completion }));
            const drainer = startProcess(channel, { maxAttempts: 1, emailApprovalCards: cards as unknown as EmailApprovalCardPresenter });
            await drainer.drain('discord');
            expect(cards.reconcileQueuedCard).not.toHaveBeenCalled();
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(cards.reconcileQueuedCard.mock.calls as unknown[]).toEqual([[completion, { channelId: 'ch-1', messageId: 'm0' }]]);
            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
        });

        test.each<[string, OutboxItem['payload'], object[], string]>([
            ['message', { text: 'Hello' }, [LOOK], NOT_FOUND_NOTICE],
            ['reply whose target was deleted afterwards', REPLY, [LOOK, TARGET_CHECK], TARGET_GONE_NOTICE],
        ])('a posted %s that 100 newer messages have hidden is not said to be undelivered', async (_name, payload, reads, notice) => {
            const { channel, send, fetchHistory, bury } = fakeChannel(['post then time out']);
            await backend.enqueue(makeItem({ payload }));
            const drainer = startProcess(channel, { maxAttempts: 1 });
            await drainer.drain('discord');
            bury();
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual(reads.map(read => [read]));
            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([notice]);
        });

        test('a loss that cannot be reported yet stays unconfirmed, and a new process reports it without another look', async () => {
            const { channel, fetchHistory } = fakeChannel();
            const item = spent({ payload: REPLY });
            await backend.enqueue(item);
            expect(await startProcess(channel, { untold: true }).drain('discord')).toEqual(NOTHING);
            expect(notices).toEqual([]);
            expect(rows()).toEqual([{
                ...item,
                progress: {
                    attemptCount:   10,
                    deliveryToken:  'token',
                    outcome:        'unknown',
                    deliveredParts: 0,
                    lastError:      `${NOT_FOUND}; the message it replied to no longer exists`,
                    pendingDiscard: 'permanent_error',
                    nextAttemptAt:  '2026-12-01T12:00:30.000Z',
                },
            }]);
            jest.setSystemTime(new Date('2026-12-01T12:00:30.000Z'));

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK], [TARGET_CHECK]]);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([TARGET_GONE_NOTICE]);
        });

        test('a message that is not there is reported as not found, and not sent', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            await backend.enqueue(spent());

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK]]);
            expect(send).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
            expect(notices).toEqual([NOT_FOUND_NOTICE]);
        });

        test('a partly posted message is reported with only the parts that were not found, and a posted reply part needs no target check', async () => {
            const { channel, send, fetchHistory } = fakeChannel(['post', 'post then time out']);
            const text = `${threeParts().slice(0, -1)}z`;
            await backend.enqueue(makeItem({ payload: { ...REPLY, text } }));
            const drainer = startProcess(channel, { maxAttempts: 1 });
            await drainer.drain('discord');
            jest.setSystemTime(new Date(LATER));

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK]]);
            expect(send).toHaveBeenCalledTimes(2);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([unconfirmed(
                'a last look did not find the rest of it among the newest 100 messages of its channel, but an earlier post would not show there',
                ' At least the first 2 of 3 parts were posted; only the rest is shown. Unconfirmed text:\n\nz'
            )]);
        });

        test.each<[string, () => Promise<Map<string, never>>]>([
            ['still exists', async () => new Map<string, never>()],
            ['cannot be checked', async () => {
                throw timeout();
            }],
        ])('a reply that is not there and whose target %s is reported as not found', async (_name, checkTarget) => {
            const { channel, fetchHistory } = fakeChannel();
            fetchHistory.mockImplementationOnce(async () => new Map()).mockImplementationOnce(checkTarget);
            await backend.enqueue(spent({ payload: REPLY }));

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK], [TARGET_CHECK]]);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([NOT_FOUND_NOTICE]);
        });

        test('an unreadable history is not read again, and the message is reported as possibly posted', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            fetchHistory.mockImplementationOnce(async () => {
                throw rejection();
            });
            await backend.enqueue(spent({ payload: REPLY }));

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchHistory.mock.calls).toEqual([[LOOK]]);
            expect(send).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
            expect(notices).toEqual([UNREADABLE_NOTICE]);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('an unreachable channel is not tried again, and the message is reported as possibly posted', async () => {
            const fetchChannel = mock(async () => null);
            await backend.enqueue(spent());

            expect(await startProcess(fakeChannel().channel, { fetchChannel }).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(fetchChannel).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([UNREADABLE_NOTICE]);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('a crash during the look leaves the row as it was, and a new process looks again', async () => {
            const { channel, send, fetchHistory } = fakeChannel(['post then time out']);
            await backend.enqueue(makeItem());
            await startProcess(channel, { maxAttempts: 1 }).drain('discord');
            const before = rows();
            jest.setSystemTime(new Date(LATER));
            const looking = Promise.withResolvers<undefined>();
            fetchHistory.mockImplementationOnce(async () => {
                looking.resolve(undefined);
                return Promise.withResolvers<Map<string, never>>().promise;
            });
            void startProcess(channel, { maxAttempts: 1 }).drain('discord');
            await looking.promise;
            expect(rows()).toEqual(before);

            expect(await startProcess(channel, { maxAttempts: 1 }).drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([]);
        });

        test('a found message whose row cannot be deleted is looked for again by the next drain, and never reported lost', async () => {
            const { channel, send, fetchHistory } = fakeChannel(['post then time out']);
            await backend.enqueue(makeItem());
            const drainer = startProcess(channel, { maxAttempts: 1 });
            await drainer.drain('discord');
            jest.setSystemTime(new Date(LATER));
            fail('DELETE');
            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, unacknowledged: 1 });
            repair();

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, delivered: 1 });

            expect(fetchHistory).toHaveBeenCalledTimes(2);
            expect(send).toHaveBeenCalledTimes(1);
            expect(notices).toEqual([]);
        });
    });

    test('a reply whose send could not be recorded has no target check', async () => {
        const { channel, send, fetchHistory } = fakeChannel();
        const item = makeItem({ payload: { text: 'Hello', replyToMessageId: '42' } });
        await backend.enqueue(item);
        fail('UPDATE');

        expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, failed: 1 });

        expect(fetchHistory).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(rows()).toEqual([item]);
    });

    describe('when the channel cannot be fetched', () => {
        test.each([
            ['a row never sent is not marked as possibly sent', undefined, 'retryable'],
            ['an uncertain row stays uncertain', 'unknown', 'unknown'],
        ] as const)('%s', async (_name, outcome, kept) => {
            const { channel, send } = fakeChannel();
            await backend.enqueue(makeItem({ progress: { attemptCount: 0, outcome } }));
            const drainer = startProcess(channel, {
                fetchChannel: async () => {
                    throw rejection();
                },
            });

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, failed: 1 });

            expect(send).not.toHaveBeenCalled();
            expect(rows().map(({ progress }) => [progress.attemptCount, progress.outcome])).toEqual([[1, kept]]);
        });

        test.each([
            ['a row never sent', undefined, `${NOTICE_SUBJECT} and NOT delivered: Discord rejected it with an error judged permanent (last error: its channel no longer exists). Undelivered text:\n\nHello`],
            ['an uncertain row', 'unknown', `${NOTICE_SUBJECT}, but it may already have been posted: the outbox has no record of its delivery, and Discord rejected it with an error judged permanent (last error: its channel no longer exists). Check the channel before sending it again. Unconfirmed text:\n\nHello`],
        ] as const)('%s whose channel was deleted is discarded and reported at the first try', async (_name, outcome, notice) => {
            const { channel, send } = fakeChannel();
            await backend.enqueue(makeItem({ progress: { attemptCount: 0, outcome } }));
            const drainer = startProcess(channel, {
                fetchChannel: async () => {
                    throw unknownChannel();
                },
            });

            expect(await drainer.drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(send).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
            expect(notices).toEqual([notice]);
        });
    });

    // discord.js answers from its cache, so a deletion can show first when the channel is used.
    describe('when the cached channel was deleted', () => {
        const GONE = 'Discord rejected it with an error judged permanent (last error: its channel no longer exists)';

        test('a rejected send discards the row and reports it as not delivered', async () => {
            const { channel, send } = fakeChannel([unknownChannel()]);
            await backend.enqueue(makeItem());

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(send).toHaveBeenCalledTimes(1);
            expect(rows()).toEqual([]);
            expect(notices).toEqual([`${NOTICE_SUBJECT} and NOT delivered: ${GONE}. Undelivered text:\n\nHello`]);
        });

        test('a rejected later part discards the row and reports only the rest', async () => {
            const { channel, send } = fakeChannel(['post', unknownChannel()]);
            const text = threeParts();
            await backend.enqueue(makeItem({ payload: { text } }));

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(send).toHaveBeenCalledTimes(2);
            expect(rows()).toEqual([]);
            expect(notices).toHaveLength(1);
            expect(notices[0]).toStartWith(`${NOTICE_SUBJECT} and NOT delivered: ${GONE}. The first 1 of 3 parts were already posted; only the rest is shown.`);
        });

        test('a rejected history read discards an uncertain row, which stays reported as uncertain', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            fetchHistory.mockRejectedValueOnce(unknownChannel());
            await backend.enqueue(makeItem({ progress: { attemptCount: 0, outcome: 'unknown' } }));

            expect(await startProcess(channel).drain('discord')).toEqual({ ...NOTHING, discarded: 1 });

            expect(send).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
            expect(notices).toEqual([`${NOTICE_SUBJECT}, but it may already have been posted: the outbox has no record of its delivery, and ${GONE}. Check the channel before sending it again. Unconfirmed text:\n\nHello`]);
        });

        test('a history read refused for another reason keeps the uncertain row', async () => {
            const { channel, send, fetchHistory } = fakeChannel();
            fetchHistory.mockRejectedValueOnce(rejection());
            await backend.enqueue(makeItem({ progress: { attemptCount: 0, outcome: 'unknown' } }));

            expect(await startProcess(channel).drain('discord')).toEqual(NOTHING);

            expect(send).not.toHaveBeenCalled();
            expect(rows().map(({ progress }) => [progress.attemptCount, progress.outcome, progress.lastError])).toEqual([[1, 'unknown', 'Discord delivery verification remains indeterminate']]);
            expect(notices).toEqual([]);
        });
    });
});

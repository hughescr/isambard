import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { createFakeOperationalStateStore, type FakeOperationalStateStore } from '../../../../helpers/fake-operational-state-store';
import { mockLogger } from '../../../../setup';
import { InvariantViolationError } from '@/errors';
import { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { discordChannelCheckpointSchema, type DiscordChannelCheckpoint } from '@/integrations/discord/inbox/types';
import { createChannelId, createGuildId } from '@/integrations/discord/types';
import type { OperationalStateKey } from '@/storage/operational-state';

describe('CheckpointManager', () => {
    let store: FakeOperationalStateStore;
    let manager: CheckpointManager;

    const channelId = createChannelId('123456789');
    const guildId = createGuildId('987654321');
    const now = '2025-01-24T10:00:00.000Z';
    const key: OperationalStateKey = { owner: 'discord', name: 'channels/123456789/checkpoint' };

    function checkpoint(overrides: Partial<DiscordChannelCheckpoint> = {}): DiscordChannelCheckpoint {
        return { service: 'discord', channelId, guildId, lastSeenAt: now, updatedAt: now, ...overrides };
    }

    function failNextWrite(failure: Error): void {
        store.put.mockImplementationOnce(() => {
            throw failure;
        });
    }

    beforeEach(() => {
        store = createFakeOperationalStateStore();
        manager = new CheckpointManager({ store });
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('load', () => {
        test('returns the stored checkpoint read from the channel key with the checkpoint schema, without warning', async () => {
            const saved = checkpoint({ lastSeenMessageId: '111222333' });
            store.seed(key, saved);

            await expect(manager.load(channelId)).resolves.toEqual(saved);
            expect(store.read).toHaveBeenCalledTimes(1);
            expect(store.read).toHaveBeenCalledWith(key, discordChannelCheckpointSchema);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('returns undefined without warning when no checkpoint exists', async () => {
            await expect(manager.load(channelId)).resolves.toBeUndefined();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('returns undefined and warns with the JSON message and error when the row is not JSON', async () => {
            store.seedRaw(key, 'invalid json');

            await expect(manager.load(channelId)).resolves.toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({
                channelId,
                err: expect.any(SyntaxError),
                msg: 'Checkpoint data is corrupt: failed to parse JSON',
            });
        });

        test('returns undefined and warns with the schema message and error when the row fails validation', async () => {
            store.seed(key, { service: 'discord', channelId, guildId, lastSeenAt: 12_345, updatedAt: now });

            await expect(manager.load(channelId)).resolves.toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({
                channelId,
                err: expect.objectContaining({ issues: expect.any(Array) }),
                msg: 'Checkpoint data is corrupt: schema validation failed',
            });
        });

        test('returns a checkpoint without the optional lastSeenMessageId unchanged', async () => {
            store.seed(key, checkpoint());
            const result = await manager.load(channelId);
            expect(result).toEqual(checkpoint());
            expect(result?.lastSeenMessageId).toBeUndefined();
        });
    });

    // A throw at the call itself would pass a caller that only has a `.catch`.
    describe('when the store throws, the call returns a promise that rejects:', () => {
        const failure = new Error('database is locked');

        test.each<[string, () => Promise<unknown>]>([
            ['load', () => manager.load(channelId)],
            ['initializeIfMissing', () => manager.initializeIfMissing(channelId, guildId)],
            ['updateLastSeen', () => manager.updateLastSeen(channelId, guildId, now, '300')],
            ['recordRead', () => manager.recordRead(channelId, guildId, '300', now)],
            ['updateHandled', () => manager.updateHandled(channelId, '300', now)],
            ['recordReplayed', () => manager.recordReplayed(channelId, '300', now)],
            ['recordUnreadReported', () => manager.recordUnreadReported(channelId)],
        ])('%s', async (_name, call) => {
            store.read.mockImplementationOnce(() => {
                throw failure;
            });

            await expect(call()).rejects.toBe(failure);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('listAll', async () => {
            store.listByOwner.mockImplementationOnce(() => {
                throw failure;
            });

            await expect(manager.listAll()).rejects.toBe(failure);
        });
    });

    describe('initializeIfMissing', () => {
        test('puts a fresh checkpoint stamped with the current time when none exists', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(now));

            const result = await manager.initializeIfMissing(channelId, guildId);

            expect(result).toEqual(checkpoint());
            expect(store.put).toHaveBeenCalledTimes(1);
            expect(store.put).toHaveBeenCalledWith(key, checkpoint());
        });

        test('starts a fresh checkpoint at the time since when messages can be missing', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(now));

            const result = await manager.initializeIfMissing(channelId, guildId, '2025-01-24T09:00:00.000Z');

            expect(result).toEqual(checkpoint({ lastSeenAt: '2025-01-24T09:00:00.000Z' }));
            expect(store.stored(key)).toEqual(result);
        });

        test('returns an existing checkpoint without putting', async () => {
            const existing = checkpoint({ lastSeenMessageId: '111222333' });
            store.seed(key, existing);

            await expect(manager.initializeIfMissing(channelId, guildId)).resolves.toEqual(existing);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('initializes a checkpoint with DM as guildId', async () => {
            const result = await manager.initializeIfMissing(channelId, 'DM');
            expect(result.guildId).toBe('DM');
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test('does not overwrite a receipt that is recorded while it runs', async () => {
            const initial = { messageId: '111222332', at: '2025-01-24T09:59:59.999Z' };

            await Promise.all([
                manager.initializeIfMissing(channelId, guildId),
                manager.updateLastSeen(channelId, guildId, now, '111222333', { justBefore: initial, unreadPending: true, oldestAt: '2025-01-17T10:00:00.000Z' }),
            ]);

            expect(store.stored(key)).toMatchObject({ lastSeenAt: now, lastSeenMessageId: '111222333', handled: initial });
        });
    });

    describe('recordRead', () => {
        const earlier = '2025-01-24T09:00:00.000Z';
        const later = '2025-01-24T11:00:00.000Z';

        test.each([
            ['at the last-seen message', { lastSeenMessageId: '200', handled: { messageId: '200', at: now } }],
            ['past the last-seen message', { lastSeenMessageId: '200', handled: { messageId: '201', at: now } }],
            ['at the last-seen time of a row without a message ID', { handled: { messageId: '200', at: now } }],
        ])('moves both positions in one put when handled is %s', async (_name, existing) => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2025-01-24T12:00:00.000Z'));
            store.seed(key, checkpoint(existing));

            const result = await manager.recordRead(channelId, guildId, '300', later);

            const expected: DiscordChannelCheckpoint = {
                service: 'discord', channelId, guildId, lastSeenAt: later, lastSeenMessageId: '300', updatedAt: '2025-01-24T12:00:00.000Z', handled: { messageId: '300', at: later },
            };
            expect(result).toEqual(expected);
            expect(store.put).toHaveBeenCalledTimes(1);
            expect(store.put).toHaveBeenCalledWith(key, expected);
        });

        test.each([
            ['is older than the last-seen message', { lastSeenMessageId: '200', handled: { messageId: '199', at: now } }],
            ['is older than the last-seen time of a row without a message ID', { handled: { messageId: '100', at: earlier } }],
            ['is missing', { lastSeenMessageId: '200' }],
        ])('moves only lastSeen, in one put, when handled %s', async (_name, existing: Partial<DiscordChannelCheckpoint>) => {
            store.seed(key, checkpoint(existing));

            const result = await manager.recordRead(channelId, guildId, '300', later);

            expect(result).toMatchObject({ lastSeenAt: later, lastSeenMessageId: '300' });
            expect(result.handled).toEqual(existing.handled);
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test.each(['200', '199'])('never moves handled back: reading message %s keeps it at 200', async (messageId) => {
            const handled = { messageId: '200', at: now };
            store.seed(key, checkpoint({ handled }));

            const result = await manager.recordRead(channelId, guildId, messageId, later);

            expect(result.handled).toEqual(handled);
        });

        test('returns the existing checkpoint without a put for a message older than the last-seen one', async () => {
            const existing = checkpoint({ lastSeenMessageId: '200', handled: { messageId: '200', at: now } });
            store.seed(key, existing);

            expect(await manager.recordRead(channelId, 'DM', '199', earlier)).toEqual(existing);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('creates a missing checkpoint without a handled watermark', async () => {
            const result = await manager.recordRead(channelId, guildId, '300', later);

            expect(result).toMatchObject({ service: 'discord', channelId, guildId, lastSeenAt: later, lastSeenMessageId: '300' });
            expect(result.handled).toBeUndefined();
            expect(store.stored(key)).toMatchObject({ lastSeenMessageId: '300' });
        });

        test('decides on the row that an earlier write of the same moment left', async () => {
            store.seed(key, checkpoint({ lastSeenMessageId: '200', handled: { messageId: '200', at: now } }));

            const [, result] = await Promise.all([
                manager.updateLastSeen(channelId, guildId, later, '250'),
                manager.recordRead(channelId, guildId, '300', later),
            ]);

            expect(result.lastSeenMessageId).toBe('300');
            expect(result.handled?.messageId).toBe('200');
        });
    });

    describe('updateLastSeen', () => {
        test('puts a checkpoint with every field when none exists', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2025-01-24T12:00:00.000Z'));

            const result = await manager.updateLastSeen(channelId, guildId, now, '111222333');

            const expected: DiscordChannelCheckpoint = {
                service: 'discord', channelId, guildId, lastSeenAt: now, lastSeenMessageId: '111222333', updatedAt: '2025-01-24T12:00:00.000Z', handled: undefined,
            };
            expect(result).toEqual(expected);
            expect(store.put).toHaveBeenCalledTimes(1);
            expect(store.put).toHaveBeenCalledWith(key, expected);
        });

        test('puts a checkpoint without the optional messageId', async () => {
            const result = await manager.updateLastSeen(channelId, guildId, now);
            expect(result.lastSeenMessageId).toBeUndefined();
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test('handles the DM guild ID', async () => {
            const result = await manager.updateLastSeen(channelId, 'DM', now, '111222333');
            expect(result.guildId).toBe('DM');
        });

        test('preserves the handled watermark of the existing checkpoint', async () => {
            const handled = { messageId: '111222333', at: now };
            store.seed(key, checkpoint({ handled }));

            const result = await manager.updateLastSeen(channelId, guildId, '2025-01-24T11:00:00.000Z', '999888777');

            expect(result.handled).toEqual(handled);
            expect(result.lastSeenAt).toBe('2025-01-24T11:00:00.000Z');
            expect(result.lastSeenMessageId).toBe('999888777');
            expect(store.stored(key)).toEqual(result);
        });

        test('stores the initial handled watermark only when the channel has none', async () => {
            const initial = { messageId: '111222332', at: '2025-01-24T09:59:59.999Z' };
            const receipt = { unreadPending: false, oldestAt: '2025-01-17T10:00:00.000Z' };
            store.seed(key, checkpoint());
            const first = await manager.updateLastSeen(channelId, guildId, now, '111222333', { justBefore: initial, ...receipt });
            expect(first.handled).toEqual(initial);
            expect(first.unrecovered).toBeUndefined();
            expect(store.stored(key)).toEqual(first);

            const later = await manager.updateLastSeen(channelId, guildId, now, '111222335', { justBefore: { messageId: '111222334', at: now }, ...receipt });
            expect(later.handled).toEqual(initial);
        });

        describe('of a live message', () => {
            const before = '2025-01-24T09:00:00.000Z';
            const oldestAt = '2025-01-17T10:00:00.000Z';
            const justBefore = { messageId: '299', at: '2025-01-24T09:59:59.999Z' };
            const receipt = { justBefore, unreadPending: true, oldestAt };
            const unread = { kind: 'unread' as const, after: { messageId: '200', at: before }, through: { messageId: '299', at: now } };
            const unanswered = { kind: 'unanswered' as const, after: { messageId: '100', at: before }, through: { messageId: '200', at: before } };
            const answeredTo = (messageId: string): Partial<DiscordChannelCheckpoint> => ({ lastSeenAt: before, lastSeenMessageId: '200', handled: { messageId, at: before } });

            test.each([
                ['unanswered messages and unread mail', answeredTo('100'), true, [unanswered, unread]],
                ['unanswered messages only', answeredTo('100'), false, [unanswered]],
                ['unread mail only', answeredTo('200'), true, [unread]],
                ['unread mail after a position without a message ID', { lastSeenAt: before, handled: { messageId: '200', at: before } }, true, [{ ...unread, after: { at: before } }]],
                ['unread mail since the time of the message itself', { lastSeenAt: now, lastSeenMessageId: '200' }, true, [{ ...unread, after: { messageId: '200', at: now } }]],
            ])('the first one keeps %s of the former processes, and starts the watermark just before itself', async (_name, existing: Partial<DiscordChannelCheckpoint>, unreadPending, unrecovered) => {
                store.seed(key, checkpoint(existing));

                const result = await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, unreadPending });

                expect(result).toEqual({
                    service: 'discord', channelId, guildId, lastSeenAt: now, lastSeenMessageId: '300', updatedAt: expect.any(String), handled: justBefore, unrecovered,
                });
                expect(store.put).toHaveBeenCalledTimes(1);
                expect(store.stored(key)).toEqual(result);
            });

            test.each([
                ['everything was answered and reported', answeredTo('200'), false],
                ['the position is younger than the message', { lastSeenAt: '2025-01-24T10:00:00.001Z', handled: { messageId: '200', at: '2025-01-24T10:00:00.001Z' } }, true],
            ])('the first one keeps the watermark and the stored stretches when %s', async (_name, existing, unreadPending) => {
                store.seed(key, checkpoint({ ...existing, unrecovered: [unanswered] }));

                const result = await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, unreadPending });

                expect(result.handled).toEqual(existing.handled);
                expect(result.unrecovered).toEqual([unanswered]);
            });

            test.each(['299', '300'])('the first one does not move the watermark back from %s when it is delivered again', async (messageId) => {
                const handled = { messageId, at: '2025-01-24T08:00:00.000Z' };
                store.seed(key, checkpoint({ lastSeenMessageId: '300', handled }));

                expect(await manager.updateLastSeen(channelId, guildId, now, '300', receipt)).toMatchObject({ handled });
            });

            test('a new channel has nothing to keep', async () => {
                const result = await manager.updateLastSeen(channelId, guildId, now, '300', receipt);

                expect(result.handled).toEqual(justBefore);
                expect(result.unrecovered).toBeUndefined();
            });

            test('the first one adds to the stored stretches that are not too old', async () => {
                const tooOld = { kind: 'unread' as const, after: { at: '2025-01-01T10:00:00.000Z' }, through: { at: '2025-01-17T09:59:59.999Z' } };
                const oldest = { ...tooOld, through: { at: oldestAt } };
                store.seed(key, checkpoint({ ...answeredTo('200'), unrecovered: [tooOld, oldest] }));

                const result = await manager.updateLastSeen(channelId, guildId, now, '300', receipt);

                expect(result.unrecovered).toEqual([oldest, unread]);
            });

            test('a later one of the same process changes neither the watermark nor the stretches', async () => {
                store.seed(key, checkpoint(answeredTo('100')));
                await manager.updateLastSeen(channelId, guildId, now, '300', receipt);

                const result = await manager.updateLastSeen(channelId, guildId, now, '301', { ...receipt, unreadPending: false, justBefore: { messageId: '300', at: now } });

                expect(result.handled).toEqual(justBefore);
                expect(result.unrecovered).toEqual([unanswered, unread]);
            });

            describe('that is the first one after a lost connection', () => {
                const later = '2025-01-24T11:00:00.000Z';
                const next = { ...receipt, justBefore: { messageId: '399', at: '2025-01-24T10:59:59.999Z' } };
                const missed = { kind: 'unread' as const, after: { messageId: '300', at: now }, through: { messageId: '399', at: later } };

                test('keeps the unread mail before it, and the watermark while an earlier message of this process is unanswered', async () => {
                    store.seed(key, checkpoint(answeredTo('200')));
                    await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, unreadPending: false });
                    const { handled } = (await manager.load(channelId))!;

                    const result = await manager.updateLastSeen(channelId, guildId, later, '400', next);

                    expect(handled).toEqual({ messageId: '200', at: before });
                    expect(result.handled).toEqual({ messageId: '200', at: before });
                    expect(result.unrecovered).toEqual([missed]);
                });

                test('moves the watermark to just before itself when everything is answered', async () => {
                    store.seed(key, checkpoint(answeredTo('200')));
                    await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, unreadPending: false });
                    await manager.updateHandled(channelId, '300', now);

                    const result = await manager.updateLastSeen(channelId, guildId, later, '400', next);

                    expect(result.handled).toEqual(next.justBefore);
                    expect(result.unrecovered).toEqual([missed]);
                });
            });

            test.each([
                ['earlier than the message', before, [{ kind: 'unread' as const, after: { at: before }, through: { messageId: '299', at: now } }]],
                ['at the time of the message', now, [{ kind: 'unread' as const, after: { at: now }, through: { messageId: '299', at: now } }]],
                ['later than the message', '2025-01-24T10:00:00.001Z', undefined],
            ])('a new channel keeps the unread mail since a loss of the connection that was %s', async (_name, missingSince, unrecovered) => {
                const result = await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, missingSince });

                expect(result.handled).toEqual(justBefore);
                expect(result.unrecovered).toEqual(unrecovered);
            });

            test('a known channel keeps the unread mail since its last-seen message, not since the loss of the connection', async () => {
                store.seed(key, checkpoint(answeredTo('200')));

                expect(await manager.updateLastSeen(channelId, guildId, now, '300', { ...receipt, missingSince: now })).toMatchObject({ unrecovered: [unread] });
            });

            test('one whose write failed does not count as the first', async () => {
                store.seed(key, checkpoint(answeredTo('100')));
                const failure = new Error('disk full');
                failNextWrite(failure);
                await expect(manager.updateLastSeen(channelId, guildId, now, '300', receipt)).rejects.toBe(failure);

                const result = await manager.updateLastSeen(channelId, guildId, now, '301', { ...receipt, justBefore: { messageId: '300', at: now } });

                expect(result.unrecovered).toEqual([unanswered, { ...unread, through: { messageId: '300', at: now } }]);
            });

            test('another channel has its own first one', async () => {
                const otherId = createChannelId('5');
                store.seed({ owner: 'discord', name: 'channels/5/checkpoint' }, checkpoint({ ...answeredTo('200'), channelId: otherId }));
                await manager.updateLastSeen(channelId, guildId, now, '300', receipt);

                const result = await manager.updateLastSeen(otherId, guildId, now, '300', receipt);

                expect(result.unrecovered).toEqual([unread]);
            });
        });

        test.each([
            ['updateLastSeen without a receipt', () => manager.updateLastSeen(channelId, guildId, now, '300')],
            ['recordRead', () => manager.recordRead(channelId, guildId, '300', now)],
        ])('%s keeps the unrecovered stretches', async (_name, move) => {
            const unrecovered: DiscordChannelCheckpoint['unrecovered'] = [{ kind: 'unread', after: { at: now }, through: { messageId: '199', at: now } }];
            store.seed(key, checkpoint({ lastSeenMessageId: '200', unrecovered }));

            expect(await move()).toMatchObject({ lastSeenMessageId: '300', unrecovered });
        });

        test('returns the existing checkpoint without a put for an older message', async () => {
            const existing = checkpoint({ lastSeenMessageId: '1000' });
            store.seed(key, existing);

            expect(await manager.updateLastSeen(channelId, 'DM', '2025-01-24T09:00:00.000Z', '999')).toEqual(existing);
            expect(store.put).not.toHaveBeenCalled();
        });

        test.each([
            ['the same message', '1000', '1000'],
            ['no stored message ID', undefined, '999'],
            ['no new message ID', '1000', undefined],
        ])('puts an update with %s', async (_name, storedId, newId) => {
            store.seed(key, checkpoint({ lastSeenMessageId: storedId }));

            const result = await manager.updateLastSeen(channelId, guildId, '2025-01-24T11:00:00.000Z', newId);

            expect(result.lastSeenAt).toBe('2025-01-24T11:00:00.000Z');
            expect(result.lastSeenMessageId).toBe(newId);
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test('drops the handled watermark and warns when the existing checkpoint is corrupt', async () => {
            store.seedRaw(key, '{corrupt');

            const result = await manager.updateLastSeen(channelId, guildId, now, '111222333');

            expect(result.handled).toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(store.put).toHaveBeenCalledTimes(1);
        });
    });

    describe('updateHandled', () => {
        test('sets the handled watermark preserving lastSeen fields and guildId, and puts the result', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2025-01-24T12:00:00.000Z'));
            const existing = checkpoint({ lastSeenMessageId: '555666777' });
            store.seed(key, existing);

            const result = await manager.updateHandled(channelId, '555666777', '2025-01-24T10:01:00.000Z');

            expect(result).toEqual({ ...existing, handled: { messageId: '555666777', at: '2025-01-24T10:01:00.000Z' }, updatedAt: '2025-01-24T12:00:00.000Z' });
            expect(store.put).toHaveBeenCalledTimes(1);
            expect(store.put).toHaveBeenCalledWith(key, result);
        });

        test('advances an existing handled watermark when the new snowflake is greater', async () => {
            store.seed(key, checkpoint({ handled: { messageId: '111111111', at: '2025-01-24T09:00:00.000Z' } }));

            const result = await manager.updateHandled(channelId, '222222222', '2025-01-24T10:05:00.000Z');

            expect(result.handled).toEqual({ messageId: '222222222', at: '2025-01-24T10:05:00.000Z' });
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test('does not put when the existing watermark is numerically greater (snowflake compare)', async () => {
            const existing = checkpoint({ handled: { messageId: '999999999999999999', at: now } });
            store.seed(key, existing);

            // Older messageId (numerically smaller, even though shorter string) must not regress the watermark
            const result = await manager.updateHandled(channelId, '111111111', '2025-01-24T10:02:00.000Z');

            expect(result).toEqual(existing);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('does not put when the existing watermark messageId exactly equals the new one', async () => {
            const existing = checkpoint({ handled: { messageId: '555666777', at: '2025-01-24T09:00:00.000Z' } });
            store.seed(key, existing);

            // A retry of the same batch must not overwrite the watermark's `at` either (>= must include equal).
            const result = await manager.updateHandled(channelId, '555666777', '2025-01-24T10:05:00.000Z');

            expect(result.handled).toEqual(existing.handled);
            expect(store.put).not.toHaveBeenCalled();
        });

        test('throws the no-checkpoint InvariantViolationError when no checkpoint exists', async () => {
            const attempt = manager.updateHandled(channelId, '111222333', now);
            await expect(attempt).rejects.toBeInstanceOf(InvariantViolationError);
            await expect(attempt).rejects.toThrow(
                'Invariant violated in updateHandled: no checkpoint exists for channel 123456789; receipt must initialise it first'
            );
            expect(store.put).not.toHaveBeenCalled();
        });

        test('throws the corrupt InvariantViolationError when the existing checkpoint is not JSON', async () => {
            store.seedRaw(key, 'not json');
            const attempt = manager.updateHandled(channelId, '111222333', now);
            await expect(attempt).rejects.toBeInstanceOf(InvariantViolationError);
            await expect(attempt).rejects.toThrow('Invariant violated in updateHandled: checkpoint for channel 123456789 is corrupt');
            expect(store.put).not.toHaveBeenCalled();
        });

        test('throws the corrupt InvariantViolationError when the existing checkpoint fails schema validation', async () => {
            store.seed(key, { service: 'discord' });
            await expect(manager.updateHandled(channelId, '111222333', now)).rejects.toThrow(
                'Invariant violated in updateHandled: checkpoint for channel 123456789 is corrupt'
            );
        });

        test('does not lose either field when updateLastSeen and updateHandled interleave for the same channel', async () => {
            store.seed(key, checkpoint());

            const [lastSeenResult, handledResult] = await Promise.all([
                manager.updateLastSeen(channelId, guildId, '2025-01-24T11:00:00.000Z', '222222222'),
                manager.updateHandled(channelId, '111222333', '2025-01-24T10:05:00.000Z'),
            ]);

            expect(lastSeenResult.lastSeenAt).toBe('2025-01-24T11:00:00.000Z');
            expect(handledResult.handled).toEqual({ messageId: '111222333', at: '2025-01-24T10:05:00.000Z' });
            // The final write carries both the updated lastSeen and the handled watermark.
            expect(handledResult.lastSeenAt).toBe('2025-01-24T11:00:00.000Z');
            expect(store.stored(key)).toEqual(handledResult);
        });
    });

    // A method that waits between its read and its put loses what another one stores meanwhile.
    describe('a call has taken effect when it returns, before its promise settles:', () => {
        const later = '2025-01-24T11:00:00.000Z';
        const unread = { kind: 'unread' as const, after: { at: now }, through: { messageId: '199', at: now } };
        const received = { lastSeenMessageId: '200', handled: { messageId: '200', at: now }, unrecovered: [unread] };

        test.each<[string, Partial<DiscordChannelCheckpoint> | undefined, () => Promise<unknown>, Partial<DiscordChannelCheckpoint>]>([
            ['initializeIfMissing', undefined, () => manager.initializeIfMissing(channelId, guildId, later), { lastSeenAt: later }],
            ['updateLastSeen', received, () => manager.updateLastSeen(channelId, guildId, later, '300'), { ...received, lastSeenAt: later, lastSeenMessageId: '300' }],
            ['recordRead', received, () => manager.recordRead(channelId, guildId, '300', later), { ...received, lastSeenAt: later, lastSeenMessageId: '300', handled: { messageId: '300', at: later } }],
            ['updateHandled', received, () => manager.updateHandled(channelId, '300', later), { ...received, handled: { messageId: '300', at: later } }],
            ['recordUnreadReported', received, () => manager.recordUnreadReported(channelId), { ...received, unrecovered: undefined }],
        ])('%s', async (_name, existing, write, expected) => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date(now));
            if(existing) {
                store.seed(key, checkpoint(existing));
            }

            const writing = write();
            const stored = store.stored(key);
            await writing;

            expect(stored).toEqual(checkpoint(expected));
        });

        test('recordReplayed, for the watermark, so that a receipt of the same moment keeps it', async () => {
            const unanswered = { kind: 'unanswered' as const, after: { messageId: '100', at: now }, through: { messageId: '200', at: now } };
            store.seed(key, checkpoint({ lastSeenMessageId: '200', handled: { messageId: '100', at: now }, unrecovered: [unanswered] }));

            const [, receipt] = await Promise.all([manager.recordReplayed(channelId, '200', now), manager.updateLastSeen(channelId, guildId, later, '300')]);

            expect(receipt.handled).toEqual({ messageId: '200', at: now });
            const stored = store.stored(key);
            expect(stored).toMatchObject({ lastSeenMessageId: '300', handled: { messageId: '200', at: now } });
            expect(stored).not.toHaveProperty('unrecovered');
        });
    });

    describe('unrecovered stretches', () => {
        const unread = { kind: 'unread' as const, after: { at: now }, through: { messageId: '399', at: now } };
        const unanswered = { kind: 'unanswered' as const, after: { messageId: '100', at: now }, through: { messageId: '200', at: now } };
        const later = '2025-01-24T11:00:00.000Z';

        beforeEach(() => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2025-01-24T12:00:00.000Z'));
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        test.each([
            ['all of its messages', '200', [unread]],
            ['more than its messages', '201', [unread]],
            ['some of its messages', '150', [{ ...unanswered, after: { messageId: '150', at: later } }, unread]],
            ['only messages before it', '99', [unanswered, unread]],
        ])('recordReplayed takes %s out of an unanswered one, and out of no unread one', async (_name, messageId, unrecovered) => {
            const handled = { messageId: '400', at: later };
            store.seed(key, checkpoint({ handled, unrecovered: [unanswered, unread] }));

            await manager.recordReplayed(channelId, messageId, later);

            expect(store.stored(key)).toEqual(checkpoint({ handled, unrecovered, updatedAt: '2025-01-24T12:00:00.000Z' }));
        });

        test('recordReplayed moves the handled watermark, also in a channel without stretches', async () => {
            store.seed(key, checkpoint({ handled: { messageId: '100', at: now } }));

            await manager.recordReplayed(channelId, '200', later);

            expect(store.stored(key)).toMatchObject({ handled: { messageId: '200', at: later } });
            expect(store.put).toHaveBeenCalledTimes(1);
        });

        test('recordReplayed rejects when the watermark cannot be stored, and keeps the stretches', async () => {
            const failure = new Error('disk full');
            const stored = checkpoint({ handled: { messageId: '100', at: now }, unrecovered: [unanswered] });
            store.seed(key, stored);
            failNextWrite(failure);

            await expect(manager.recordReplayed(channelId, '200', later)).rejects.toBe(failure);
            expect(store.stored(key)).toEqual(stored);
        });

        test('recordUnreadReported takes out the unread ones', async () => {
            store.seed(key, checkpoint({ unrecovered: [unanswered, unread] }));

            await manager.recordUnreadReported(channelId);

            expect(store.stored(key)).toEqual(checkpoint({ unrecovered: [unanswered], updatedAt: '2025-01-24T12:00:00.000Z' }));
        });

        test('an empty list is not stored', async () => {
            store.seed(key, checkpoint({ unrecovered: [unread] }));

            await manager.recordUnreadReported(channelId);

            expect(store.put.mock.calls).toEqual([[key, { ...checkpoint(), unrecovered: undefined, updatedAt: '2025-01-24T12:00:00.000Z' }]]);
        });

        test('recordUnreadReported rejects when the store does, and does nothing without a checkpoint', async () => {
            await manager.recordUnreadReported(channelId);
            expect(store.put).not.toHaveBeenCalled();

            const failure = new Error('disk full');
            store.seed(key, checkpoint({ unrecovered: [unread] }));
            failNextWrite(failure);
            await expect(manager.recordUnreadReported(channelId)).rejects.toBe(failure);
        });

        test('recordUnreadReported keeps what an earlier write of the same moment stored', async () => {
            store.seed(key, checkpoint({ lastSeenMessageId: '200', unrecovered: [unread] }));

            await Promise.all([manager.updateLastSeen(channelId, guildId, later, '300'), manager.recordUnreadReported(channelId)]);

            expect(store.stored(key)).toMatchObject({ lastSeenMessageId: '300' });
            expect(store.stored(key)).not.toHaveProperty('unrecovered');
        });
    });

    describe('listAll', () => {
        test('lists the values of the owner discord with the checkpoint schema', async () => {
            await expect(manager.listAll()).resolves.toEqual([]);
            expect(store.listByOwner).toHaveBeenCalledTimes(1);
            expect(store.listByOwner).toHaveBeenCalledWith('discord', discordChannelCheckpointSchema);
        });

        test('returns every checkpoint the store lists', async () => {
            const first = checkpoint({ channelId: createChannelId('111') });
            const second = checkpoint({ channelId: createChannelId('222'), lastSeenMessageId: '999' });
            store.seed({ owner: 'discord', name: 'channels/111/checkpoint' }, first);
            store.seed({ owner: 'discord', name: 'channels/222/checkpoint' }, second);

            await expect(manager.listAll()).resolves.toEqual([first, second]);
        });
    });
});

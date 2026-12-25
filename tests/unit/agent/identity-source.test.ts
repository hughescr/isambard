import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mockLogger } from '../../setup';
import { createIdentitySource } from '@/agent/identity-source';
import { IdentityUnreadableError } from '@/errors';

describe('createIdentitySource', () => {
    // The logger is shared by every test file.
    beforeEach(() => mockLogger.warn.mockClear());
    afterEach(() => mockLogger.warn.mockClear());

    describe('get()', () => {
        test('reads the identity again on every call', async () => {
            const read = mock(async () => 'first').mockResolvedValueOnce('first').mockResolvedValueOnce('second');
            const source = createIdentitySource(read);

            expect(await source.get()).toBe('first');
            expect(await source.get()).toBe('second');
            expect(read).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('gives the placeholder for an identity with no memories, after one read', async () => {
            const read = mock(async () => '');

            expect(await createIdentitySource(read).get()).toBe('Isambard - AI Assistant');
            expect(read).toHaveBeenCalledTimes(1);
        });

        test('logs a failed read, tries once more and gives the real identity', async () => {
            const failure = new Error('disk I/O error');
            const read = mock(async () => 'I am Izzy').mockRejectedValueOnce(failure);

            expect(await createIdentitySource(read).get()).toBe('I am Izzy');
            expect(read).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn.mock.calls).toEqual([[{ error: failure, msg: 'Reading the identity failed; trying once more' }]]);
        });

        test('gives the placeholder when the second read finds an empty identity', async () => {
            const read = mock(async () => '').mockRejectedValueOnce(new Error('disk I/O error'));

            expect(await createIdentitySource(read).get()).toBe('Isambard - AI Assistant');
        });

        test('rejects with the second failure after two failed reads, and keeps nothing of them', async () => {
            const second = new Error('database is locked');
            const read = mock(async () => 'I am Izzy').mockRejectedValueOnce(new Error('disk I/O error')).mockRejectedValueOnce(second);
            const source = createIdentitySource(read);

            const error = await source.get().catch((error_: unknown) => error_);

            expect(error).toBeInstanceOf(IdentityUnreadableError);
            expect((error as Error).cause).toBe(second);
            expect(read).toHaveBeenCalledTimes(2);
            expect(await source.get()).toBe('I am Izzy');
        });
    });

    describe('changed()', () => {
        test('advances the revision by one, before it calls every listener once', () => {
            const source = createIdentitySource(async () => 'I am Izzy');
            const calls: [string, number][] = [];
            source.onChange(() => calls.push(['first', source.revision()]));
            source.onChange(() => calls.push(['second', source.revision()]));
            expect(source.revision()).toBe(0);

            source.changed();

            expect(source.revision()).toBe(1);
            expect(calls).toEqual([['first', 1], ['second', 1]]);
        });

        test('a read alone neither advances the revision nor calls a listener', async () => {
            const source = createIdentitySource(async () => 'I am Izzy');
            const listener = mock(() => undefined);
            source.onChange(listener);

            await source.get();

            expect(source.revision()).toBe(0);
            expect(listener).not.toHaveBeenCalled();
        });

        test('a change during a read shows in the revision', async () => {
            const { promise, resolve } = Promise.withResolvers<string>();
            const source = createIdentitySource(() => promise);
            const before = source.revision();

            const reading = source.get();
            source.changed();
            resolve('old identity');

            expect(await reading).toBe('old identity');
            expect(source.revision()).not.toBe(before);
        });
    });
});

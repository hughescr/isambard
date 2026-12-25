import { expect, test } from 'bun:test';
import { MessageFetchError } from '@/errors/discord';
import { readerText } from '@/errors/reader-text';

test('a failed read of messages gives the reason to the reader only', () => {
    const error = new MessageFetchError('123', 'timeout');
    expect(error.message).toBe('Failed to fetch messages from channel 123');
    expect(error.context).toEqual({ channelId: '123' });
    expect(readerText(error)).toBe('Failed to fetch messages from channel 123: timeout');
});

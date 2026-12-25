import { beforeEach, describe, expect, it } from 'bun:test';
import type { Client, Message } from 'discord.js';
import { mockLogger } from '../../../setup';
import { createErrorHandler, createReadyHandler, extractAttachmentMetadata } from '@/integrations/discord/handlers';

/** Handlers of a message are in handlers-message.test.ts, and the content types in content-type.test.ts. */
describe('Discord event handlers', () => {
    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
    });

    it.each([
        ['the name of the bot', { tag: 'Izzy#1234' }, 'Discord bot ready: Logged in as Izzy#1234'],
        ['that the bot has no user yet', null, 'Discord bot ready: Logged in (user not available)'],
    ])('the ready handler logs %s', (_what, user, line) => {
        createReadyHandler()({ user } as Client);

        expect(mockLogger.info.mock.calls).toEqual([[line]]);
    });

    it('the error handler logs the error as it is', () => {
        const error = new Error('Connection failed');
        createErrorHandler()(error);

        expect(mockLogger.error.mock.calls).toEqual([[{ error, msg: 'Discord client error' }]]);
    });
});

describe('extractAttachmentMetadata', () => {
    const photo = { name: 'rose.heic', contentType: null, url: 'https://cdn/rose', size: 1024, width: null, height: null };
    const extract = (...attachments: Record<string, unknown>[]) =>
        extractAttachmentMetadata({ attachments: new Map(attachments.map((attachment, index) => [`${index}`, { ...photo, ...attachment }])) } as unknown as Message);

    it('takes over the attachments in their order', () => {
        expect(extract({}, { name: 'bed.pdf', contentType: 'application/pdf', url: 'https://cdn/bed', size: 0 })).toEqual([
            { url: 'https://cdn/rose', filename: 'rose.heic', contentType: 'image/heic', size: 1024, width: undefined, height: undefined },
            { url: 'https://cdn/bed', filename: 'bed.pdf', contentType: 'application/pdf', size: 0, width: undefined, height: undefined },
        ]);
    });

    it.each([
        ['prefers the image type from Discord to that of the file name', 'image/webp', 'image/webp'],
        ['takes the image type of the file name when Discord gives a general one', 'application/octet-stream', 'image/heic'],
    ])('%s', (_what, contentType, expected) => {
        expect(extract({ contentType })[0].contentType).toBe(expected);
    });

    it.each([
        ['both dimensions', 640, 480, 640, 480],
        ['dimensions of zero', 0, 0, 0, 0],
        ['only the width', 640, null, 640, undefined],
        ['only the height', null, 480, undefined, 480],
    ])('keeps %s', (_which, width, height, expectedWidth, expectedHeight) => {
        const [metadata] = extract({ width, height });

        expect([metadata.width, metadata.height]).toEqual([expectedWidth, expectedHeight]);
    });

    it('does not iterate an empty collection', () => {
        const attachments = {
            size:   0,
            values: () => {
                throw new Error('must not be iterated');
            },
        };

        expect(extractAttachmentMetadata({ attachments } as unknown as Message)).toEqual([]);
    });
});

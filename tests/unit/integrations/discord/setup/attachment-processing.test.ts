/**
 * Tests for attachment-processing.ts — `processAttachments` fetches image attachments and saves
 * non-image attachments for a batch of Discord message contexts.
 */
import { describe, test, expect, afterEach, spyOn } from 'bun:test';
import { mockLogger } from '../../../../setup';
import * as attachmentsModule from '@/integrations/discord/attachments';
import { processAttachments } from '@/integrations/discord/setup/attachment-processing';
import { createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';

describe('processAttachments', () => {
    const spies: ReturnType<typeof spyOn>[] = [];

    afterEach(() => {
        for(const spy of spies) {
            spy.mockRestore();
        }
        spies.length = 0;
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
    });

    function context(messageId: string, attachments: DiscordMessageContext['attachments']): DiscordMessageContext {
        return {
            guildId:   createGuildId('111222333444555666'),
            channelId: createChannelId('channel-1'),
            userId:    createUserId('user-1'),
            username:  'Craig',
            messageId,
            content:   'attachments',
            timestamp: new Date(0).toISOString(),
            botUserId: createUserId('bot-1'),
            attachments,
        };
    }

    test('returns empty media for an empty context batch without invoking either persistence boundary', async () => {
        const fetchImages = spyOn(attachmentsModule, 'fetchImages');
        const save = spyOn(attachmentsModule, 'saveNonImageAttachment');

        await expect(processAttachments([])).resolves.toEqual({ images: [], contentAdditions: [] });

        expect(fetchImages).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
    });

    test('returns empty media when every context has no attachments and does not invoke either persistence boundary', async () => {
        mockLogger.info.mockClear();
        const fetchImages = spyOn(attachmentsModule, 'fetchImages');
        const save = spyOn(attachmentsModule, 'saveNonImageAttachment');

        await expect(processAttachments([context('message-1', []), context('message-2', undefined)])).resolves.toEqual({ images: [], contentAdditions: [] });

        expect(fetchImages).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    test('separates images from files, reports failed image retrieval, and saves every non-image recursively in input order', async () => {
        const image = { filename: 'photo.png', contentType: 'image/png', url: 'https://example.test/photo.png', size: 12 };
        const video = { filename: 'clip.mp4', contentType: 'video/mp4', url: 'https://example.test/clip.mp4', size: 2048 };
        const document = { filename: 'notes.txt', contentType: 'text/plain', url: 'https://example.test/notes.txt', size: 32 };
        const fetched = { filename: 'photo.png', mediaType: 'image/png' as const, base64Data: 'aGVsbG8=', originalSize: 12, width: 2, height: 3 };
        const failure = { filename: 'broken.jpg', contentType: 'image/jpeg', size: 99, error: 'timeout' };
        spies.push(
            spyOn(attachmentsModule, 'fetchImages').mockResolvedValue({ images: [fetched], failures: [failure] }),
            spyOn(attachmentsModule, 'saveNonImageAttachment').mockImplementation(async (attachment) => {
                return attachment.filename === 'clip.mp4'
                    ? { localPath: '/tmp/clip.mp4', originalFilename: 'clip.mp4', contentType: 'video/mp4', size: 2048 }
                    : { localPath: '/tmp/notes.txt', originalFilename: 'notes.txt', contentType: 'text/plain', size: 32 };
            })
        );

        const result = await processAttachments([context('first-message', [image, video]), context('second-message', [document])]);

        expect(attachmentsModule.fetchImages).toHaveBeenCalledWith([image]);
        expect(attachmentsModule.saveNonImageAttachment).toHaveBeenNthCalledWith(1, video, process.cwd(), 'first-message');
        expect(attachmentsModule.saveNonImageAttachment).toHaveBeenNthCalledWith(2, document, process.cwd(), 'first-message');
        expect(result).toEqual({
            images:           [fetched],
            contentAdditions: [
                '[Image fetch failed: broken.jpg - timeout]',
                '[Video file saved: /tmp/clip.mp4 (video/mp4, 2KB). Use analyzeLocalVideo to analyze this video for scene frames, metadata, and transcription.]',
                '[Attached file: /tmp/notes.txt (text/plain, 32B)]',
            ],
        });
        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ totalAttachments: 1, fetchedImages: 1, failedImages: 1, msg: 'Fetched 1 images from 1 image attachments (1 failed)' }));
        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ filename: 'clip.mp4', msg: 'Saved non-image attachment: clip.mp4' }));
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ filename: 'broken.jpg', msg: 'Failed to fetch image: broken.jpg' }));
    });

    test('continues to later files after a failed non-image save and records the failure with its source metadata', async () => {
        const missing = { filename: 'missing.pdf', contentType: 'application/pdf', url: 'https://example.test/missing.pdf', size: 500 };
        const saved = { filename: 'saved.csv', contentType: 'text/csv', url: 'https://example.test/saved.csv', size: 50 };
        spies.push(spyOn(attachmentsModule, 'saveNonImageAttachment').mockImplementation(async (attachment) => {
            return attachment.filename === 'missing.pdf'
                ? null
                : { localPath: '/tmp/saved.csv', originalFilename: 'saved.csv', contentType: 'text/csv', size: 50 };
        }));

        await expect(processAttachments([context('message-1', [missing, saved])])).resolves.toEqual({
            images: [], contentAdditions: ['[Attached file: /tmp/saved.csv (text/csv, 50B)]'],
        });

        expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ filename: 'missing.pdf', contentType: 'application/pdf', msg: 'Failed to save non-image attachment: missing.pdf' }));
        expect(attachmentsModule.saveNonImageAttachment).toHaveBeenCalledTimes(2);
    });

    test('does not produce an image-fetch summary for a non-image-only context', async () => {
        const document = { filename: 'notes.txt', contentType: 'text/plain', url: 'https://example.test/notes.txt', size: 32 };
        spies.push(spyOn(attachmentsModule, 'saveNonImageAttachment').mockResolvedValue(null));
        mockLogger.info.mockClear();

        await processAttachments([context('message-1', [document])]);

        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    test('treats a contentType that merely contains "video/" without starting with it as a non-video attachment', async () => {
        const weird = { filename: 'weird.bin', contentType: 'application/x-video/octet-stream', url: 'https://example.test/weird.bin', size: 10 };
        spies.push(spyOn(attachmentsModule, 'saveNonImageAttachment').mockResolvedValue({
            localPath: '/tmp/weird.bin', originalFilename: 'weird.bin', contentType: 'application/x-video/octet-stream', size: 10,
        }));

        const result = await processAttachments([context('message-1', [weird])]);

        expect(result.contentAdditions).toEqual(['[Attached file: /tmp/weird.bin (application/x-video/octet-stream, 10B)]']);
    });

    test('appends multiple image-fetch failures in encounter order (push, not unshift)', async () => {
        const image1 = { filename: 'a.png', contentType: 'image/png', url: 'https://example.test/a.png', size: 1 };
        const image2 = { filename: 'b.png', contentType: 'image/png', url: 'https://example.test/b.png', size: 1 };
        const failureA = { filename: 'a.png', contentType: 'image/png', size: 1, error: 'timeout' };
        const failureB = { filename: 'b.png', contentType: 'image/png', size: 1, error: 'refused' };
        spies.push(spyOn(attachmentsModule, 'fetchImages').mockResolvedValue({ images: [], failures: [failureA, failureB] }));

        const result = await processAttachments([context('message-1', [image1, image2])]);

        expect(result.contentAdditions).toEqual([
            '[Image fetch failed: a.png - timeout]',
            '[Image fetch failed: b.png - refused]',
        ]);
    });

    test('preserves fetched image order (no implicit reversal)', async () => {
        const imgA = { filename: 'a.png', mediaType: 'image/png' as const, base64Data: 'YQ==', originalSize: 1, width: 1, height: 1 };
        const imgB = { filename: 'b.png', mediaType: 'image/png' as const, base64Data: 'Yg==', originalSize: 1, width: 1, height: 1 };
        const attA = { filename: 'a.png', contentType: 'image/png', url: 'https://example.test/a.png', size: 1 };
        const attB = { filename: 'b.png', contentType: 'image/png', url: 'https://example.test/b.png', size: 1 };
        spies.push(spyOn(attachmentsModule, 'fetchImages').mockResolvedValue({ images: [imgA, imgB], failures: [] }));

        const result = await processAttachments([context('message-1', [attA, attB])]);

        expect(result.images).toEqual([imgA, imgB]);
    });

    test('propagates a later non-image save rejection through the recursive await chain', async () => {
        const first = { filename: 'first.txt', contentType: 'text/plain', url: 'https://example.test/first.txt', size: 10 };
        const second = { filename: 'second.txt', contentType: 'text/plain', url: 'https://example.test/second.txt', size: 10 };
        const saveError = new Error('second save exploded');
        spies.push(spyOn(attachmentsModule, 'saveNonImageAttachment').mockImplementation(async (attachment) => {
            if(attachment.filename === 'second.txt') {
                throw saveError;
            }
            return { localPath: '/tmp/first.txt', originalFilename: 'first.txt', contentType: 'text/plain', size: 10 };
        }));

        await expect(processAttachments([context('message-1', [first, second])])).rejects.toThrow(saveError);
    });
});

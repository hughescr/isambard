import { describe, test, expect } from 'bun:test';
import { AttachmentMetadataSchema, StoredAttachmentSchema } from '@/integrations/discord/attachments/types';

describe('Discord Attachment Types', () => {
    describe('AttachmentMetadataSchema', () => {
        test('validates correct attachment metadata', () => {
            const validData = {
                url:         'https://cdn.discord.com/attachments/123/456/image.png',
                filename:    'image.png',
                contentType: 'image/png',
                size:        1024,
                width:       800,
                height:      600,
            };

            const result = AttachmentMetadataSchema.safeParse(validData);
            expect(result.success).toBe(true);
            if(result.success) {
                expect(result.data).toEqual(validData);
            }
        });

        test('validates metadata without optional width/height', () => {
            const validData = {
                url:         'https://cdn.discord.com/attachments/123/456/file.pdf',
                filename:    'file.pdf',
                contentType: 'application/pdf',
                size:        2048,
            };

            const result = AttachmentMetadataSchema.safeParse(validData);
            expect(result.success).toBe(true);
        });

        test('rejects invalid URL', () => {
            const invalidData = {
                url:         'not-a-url',
                filename:    'image.png',
                contentType: 'image/png',
                size:        1024,
            };

            const result = AttachmentMetadataSchema.safeParse(invalidData);
            expect(result.success).toBe(false);
        });

        test('rejects negative size', () => {
            const invalidData = {
                url:         'https://cdn.discord.com/attachments/123/456/image.png',
                filename:    'image.png',
                contentType: 'image/png',
                size:        -1,
            };

            const result = AttachmentMetadataSchema.safeParse(invalidData);
            expect(result.success).toBe(false);
        });

        test('rejects missing required fields', () => {
            const invalidData = {
                url: 'https://cdn.discord.com/attachments/123/456/image.png',
            };

            const result = AttachmentMetadataSchema.safeParse(invalidData);
            expect(result.success).toBe(false);
        });
    });

    describe('StoredAttachmentSchema', () => {
        test('validates correct stored attachment', () => {
            const validData = {
                localPath:        '/tmp/attachments/file-123.pdf',
                originalFilename: 'document.pdf',
                contentType:      'application/pdf',
                size:             4096,
            };

            const result = StoredAttachmentSchema.safeParse(validData);
            expect(result.success).toBe(true);
            if(result.success) {
                expect(result.data).toEqual(validData);
            }
        });

        test('rejects negative size', () => {
            const invalidData = {
                localPath:        '/tmp/file.pdf',
                originalFilename: 'file.pdf',
                contentType:      'application/pdf',
                size:             -100,
            };

            const result = StoredAttachmentSchema.safeParse(invalidData);
            expect(result.success).toBe(false);
        });

        test('rejects missing required fields', () => {
            const invalidData = {
                localPath: '/tmp/file.pdf',
            };

            const result = StoredAttachmentSchema.safeParse(invalidData);
            expect(result.success).toBe(false);
        });
    });
});

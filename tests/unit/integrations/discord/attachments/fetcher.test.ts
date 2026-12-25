import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import { stalledResponse } from '../../../../helpers/stalled-response';
import { mockFsPromises, resetMockFs } from '../../../../setup';
import { saveNonImageAttachment } from '@/integrations/discord/attachments/fetcher';
import type { AttachmentMetadata } from '@/integrations/discord/attachments/types';
import { MediaFetchTimeoutMs } from '@/utils';

// Mock global fetch
const mockFetch = mock(async (_url: string, _options?: RequestInit): Promise<Response> => {
    throw new Error('Fetch not mocked for this test');
});

// Store original fetch
const originalFetch = globalThis.fetch;

describe('Attachment Fetcher', () => {
    beforeEach(() => {
        mockFsPromises.mkdir.mockClear();
        mockFsPromises.writeFile.mockClear();
        mockFetch.mockClear();
        // Replace global fetch with our mock for testing
        globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
    });

    afterEach(() => {
        resetMockFs();
        // Restore original fetch
        globalThis.fetch = originalFetch;
        jest.useRealTimers();
    });

    describe('saveNonImageAttachment', () => {
        test('downloads file to scratch directory', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            const fileData = Buffer.from('pdf-content');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => fileData.buffer,
            } as Response);

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

            expect(result).not.toBeNull();
            expect(result?.localPath).toBe('/tmp/scratch/attachments/discord-msg123/document.pdf');
            expect(result?.originalFilename).toBe('document.pdf');
            expect(result?.contentType).toBe('application/pdf');
            expect(result?.size).toBe(4096);

            expect(mockFsPromises.mkdir).toHaveBeenCalledWith('/tmp/scratch/attachments/discord-msg123', { recursive: true });
            expect(mockFsPromises.writeFile).toHaveBeenCalledWith('/tmp/scratch/attachments/discord-msg123/document.pdf', fileData);
            expect(mockFetch.mock.calls[0]?.[0]).toBe(metadata.url);
            const fetchOptions = mockFetch.mock.calls[0]?.[1];
            expect(fetchOptions?.signal).toBeInstanceOf(AbortSignal);
            expect(fetchOptions?.signal?.aborted).toBe(false);
        });

        test('uses the configured media timeout exactly', async () => {
            jest.useFakeTimers();
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };
            // A stalled request that only ever settles if the signal handed to fetch aborts
            mockFetch.mockImplementationOnce(async (_url: string, options?: RequestInit): Promise<Response> => new Promise<Response>((_resolve, reject) => {
                options?.signal?.addEventListener('abort', () => {
                    reject(new Error('The operation was aborted'));
                });
            }));

            const pending = saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');
            // let the mkdir resolve so fetch has been called and its signal is observable
            flushMicrotasks();

            const fetchOptions = mockFetch.mock.calls[0]?.[1];
            expect(fetchOptions?.signal?.aborted).toBe(false);
            jest.advanceTimersByTime(MediaFetchTimeoutMs - 1);
            expect(fetchOptions?.signal?.aborted).toBe(false);
            jest.advanceTimersByTime(1);
            expect(fetchOptions?.signal?.aborted).toBe(true);
            expect(await pending).toBeNull();
        });

        describe('deadline cleanup', () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            test('leaves no deadline timer armed after a successful save', async () => {
                jest.useFakeTimers();
                mockFetch.mockResolvedValueOnce({ ok: true, arrayBuffer: async () => Buffer.from('x').buffer } as Response);

                await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

                expect(jest.getTimerCount()).toBe(0);
            });

            test('leaves no deadline timer armed after a non-ok response', async () => {
                jest.useFakeTimers();
                mockFetch.mockResolvedValueOnce({ ok: false } as Response);

                await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

                expect(jest.getTimerCount()).toBe(0);
            });

            test('cancels an unread stalled error body before the deadline stands down', async () => {
                jest.useFakeTimers();
                const stalled = stalledResponse(500);
                mockFetch.mockResolvedValueOnce(stalled.response);

                expect(await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123')).toBeNull();

                expect(stalled.cancelled()).toBe(true);
                expect(jest.getTimerCount()).toBe(0);
            });

            test('leaves no deadline timer armed after the fetch rejects', async () => {
                jest.useFakeTimers();
                mockFetch.mockRejectedValueOnce(new Error('Network error'));

                await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

                expect(jest.getTimerCount()).toBe(0);
            });

            test('leaves no deadline timer armed when the directory cannot be created', async () => {
                jest.useFakeTimers();
                mockFsPromises.mkdir.mockRejectedValueOnce(new Error('Directory creation failed'));

                await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

                expect(jest.getTimerCount()).toBe(0);
            });
        });

        test('creates nested directory structure', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/archive.zip',
                filename:    'archive.zip',
                contentType: 'application/zip',
                size:        8192,
            };

            const fileData = Buffer.from('zip-content');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => fileData.buffer,
            } as Response);

            await saveNonImageAttachment(metadata, '/some/deep/path', 'msg456');

            expect(mockFsPromises.mkdir).toHaveBeenCalledWith('/some/deep/path/attachments/discord-msg456', { recursive: true });
        });

        test('returns null without fetching when creating the attachment directory fails', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            mockFsPromises.mkdir.mockRejectedValueOnce(new Error('Directory creation failed'));

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

            expect(result).toBeNull();
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('handles fetch errors gracefully (returns null)', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            mockFetch.mockRejectedValueOnce(new Error('Network error'));

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

            expect(result).toBeNull();
        });

        test('handles non-ok response (returns null)', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            const arrayBufferMock = mock(async () => {
                throw new Error('arrayBuffer should not be called when response.ok is false');
            });

            mockFetch.mockResolvedValueOnce({
                ok:          false,
                arrayBuffer: arrayBufferMock,
            } as unknown as Response);

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

            expect(result).toBeNull();
            expect(arrayBufferMock).not.toHaveBeenCalled();
        });

        test('sanitizes filename before saving to prevent path traversal', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/evil.pdf',
                filename:    '../../../etc/passwd',
                contentType: 'application/pdf',
                size:        512,
            };

            const fileData = Buffer.from('pdf-content');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => fileData.buffer,
            } as Response);

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg789');

            expect(result).not.toBeNull();
            // The sanitized filename must not contain path separators or dotdot
            expect(result?.localPath).not.toContain('..');
            expect(result?.localPath).not.toMatch(/\/etc\/passwd/);
            expect(mockFsPromises.writeFile).toHaveBeenCalledWith('/tmp/scratch/attachments/discord-msg789/______etc_passwd', fileData);
            // originalFilename preserves the original for reference
            expect(result?.originalFilename).toBe('../../../etc/passwd');
        });

        test('handles filesystem errors gracefully (returns null)', async () => {
            const metadata: AttachmentMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        4096,
            };

            const fileData = Buffer.from('pdf-content');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => fileData.buffer,
            } as Response);

            mockFsPromises.writeFile.mockRejectedValueOnce(new Error('Write failed'));

            const result = await saveNonImageAttachment(metadata, '/tmp/scratch', 'msg123');

            expect(result).toBeNull();
        });
    });
});

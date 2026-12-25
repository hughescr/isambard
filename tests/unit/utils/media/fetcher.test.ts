import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { stalledResponse } from '../../../helpers/stalled-response';
import { mockHeicConvert, mockLogger, setHeicConvertImpl, resetHeicConvertImpl } from '../../../setup';
import { withReaderText } from '@/errors';
import { fetchImage, fetchImages, FETCH_TIMEOUT_MS } from '@/utils/media/fetcher';
import { type MediaFetchMetadata, MAX_IMAGE_SIZE_BYTES } from '@/utils/media/types';

// Mock global fetch
const mockFetch = mock(async (_url: string, _options?: RequestInit): Promise<Response> => {
    throw new Error('Fetch not mocked for this test');
});

// Store original fetch
const originalFetch = globalThis.fetch;

describe('Media Fetcher', () => {
    beforeEach(() => {
        setHeicConvertImpl(async () => Buffer.from('converted-png-data'));
        mockFetch.mockClear();
        mockLogger.error.mockClear();
        // Replace global fetch with our mock for testing
        globalThis.fetch = mockFetch as unknown as typeof globalThis.fetch;
    });

    afterEach(() => {
        resetHeicConvertImpl();
        jest.useRealTimers();
        // Restore original fetch
        globalThis.fetch = originalFetch;
    });

    describe('fetchImage', () => {
        test('fetches and returns native image (jpeg) as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
                width:       800,
                height:      600,
            };

            const imageData = Buffer.from('fake-jpeg-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => imageData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.jpg');
                expect(result.image.mediaType).toBe('image/jpeg');
                expect(result.image.base64Data).toBe(imageData.toString('base64'));
                expect(result.image.originalSize).toBe(1024);
                expect(result.image.width).toBe(800);
                expect(result.image.height).toBe(600);
            }
            expect(mockFetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
            expect(FETCH_TIMEOUT_MS).toBe(30_000);
        });

        test('fetches and returns native image (png) as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.png',
                filename:    'image.png',
                contentType: 'image/png',
                size:        2048,
            };

            const imageData = Buffer.from('fake-png-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => imageData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.png');
                expect(result.image.mediaType).toBe('image/png');
                expect(result.image.base64Data).toBe(imageData.toString('base64'));
                expect(result.image.originalSize).toBe(2048);
            }
        });

        test('fetches and returns native image (gif) as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.gif',
                filename:    'image.gif',
                contentType: 'image/gif',
                size:        512,
            };

            const imageData = Buffer.from('fake-gif-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => imageData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.gif');
                expect(result.image.mediaType).toBe('image/gif');
                expect(result.image.base64Data).toBe(imageData.toString('base64'));
            }
        });

        test('fetches and returns native image (webp) as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.webp',
                filename:    'image.webp',
                contentType: 'image/webp',
                size:        1536,
            };

            const imageData = Buffer.from('fake-webp-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => imageData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.webp');
                expect(result.image.mediaType).toBe('image/webp');
                expect(result.image.base64Data).toBe(imageData.toString('base64'));
            }
        });

        test('fetches HEIC, converts to PNG, returns as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.heic',
                filename:    'image.heic',
                contentType: 'image/heic',
                size:        2048,
                width:       1024,
                height:      768,
            };

            const heicData = Buffer.from('fake-heic-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => heicData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.heic');
                expect(result.image.mediaType).toBe('image/png');
                expect(result.image.base64Data).toBe(Buffer.from('converted-png-data').toString('base64'));
                expect(result.image.originalSize).toBe(2048);
                expect(result.image.width).toBe(1024);
                expect(result.image.height).toBe(768);
            }
        });

        test('fetches HEIF, converts to PNG, returns as base64', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.heif',
                filename:    'image.heif',
                contentType: 'image/heif',
                size:        3072,
            };

            const heifData = Buffer.from('fake-heif-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => heifData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('image.heif');
                expect(result.image.mediaType).toBe('image/png');
                expect(result.image.base64Data).toBe(Buffer.from('converted-png-data').toString('base64'));
            }
        });

        test('allows images exactly at MAX_IMAGE_SIZE_BYTES', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/exact-size.jpg',
                filename:    'exact-size.jpg',
                contentType: 'image/jpeg',
                size:        MAX_IMAGE_SIZE_BYTES, // Exactly at limit, not over
            };

            const imageData = Buffer.from('fake-jpeg-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => imageData.buffer,
            } as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(true);
            if(result?.success) {
                expect(result.image.filename).toBe('exact-size.jpg');
                expect(result.image.mediaType).toBe('image/jpeg');
                expect(result.image.base64Data).toBe(imageData.toString('base64'));
            }
        });

        test('skips images exceeding MAX_IMAGE_SIZE_BYTES', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/huge.jpg',
                filename:    'huge.jpg',
                contentType: 'image/jpeg',
                size:        MAX_IMAGE_SIZE_BYTES + 1,
            };

            const result = await fetchImage(metadata);

            expect(result).toBeNull();
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('skips non-image attachments', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/document.pdf',
                filename:    'document.pdf',
                contentType: 'application/pdf',
                size:        1024,
            };

            const result = await fetchImage(metadata);

            expect(result).toBeNull();
            expect(mockFetch).not.toHaveBeenCalled();
        });

        test('returns failure info on fetch error', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };

            mockFetch.mockRejectedValueOnce(withReaderText(new Error('own words'), 'Network error'));

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(false);
            if(result && !result.success) {
                expect(result.failure.filename).toBe('image.jpg');
                expect(result.failure.contentType).toBe('image/jpeg');
                expect(result.failure.size).toBe(1024);
                expect(result.failure.error).toBe('Network error');
            }
            expect(mockLogger.error).toHaveBeenCalledWith({
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
                error:       withReaderText(new Error('own words'), 'Network error'),
                msg:         'Failed to fetch/convert image: image.jpg',
            });
        });

        test('stringifies a non-Error rejection into the failure message', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };

            mockFetch.mockRejectedValueOnce('connection reset');

            const result = await fetchImage(metadata);

            expect(result).toEqual({
                success: false,
                failure: { filename: 'image.jpg', contentType: 'image/jpeg', size: 1024, error: 'connection reset' },
            });
            expect(mockLogger.error).toHaveBeenCalledWith({
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
                error:       'connection reset',
                msg:         'Failed to fetch/convert image: image.jpg',
            });
        });

        test('treats every non-ok response as a failure, including a status below 400', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };
            const arrayBufferMock = mock(async () => new ArrayBuffer(0));
            mockFetch.mockResolvedValueOnce({
                ok:          false,
                status:      304,
                statusText:  'Not Modified',
                arrayBuffer: arrayBufferMock,
            } as unknown as Response);

            const result = await fetchImage(metadata);

            expect(result).toEqual({
                success: false,
                failure: { filename: 'image.jpg', contentType: 'image/jpeg', size: 1024, error: 'HTTP 304 Not Modified' },
            });
            expect(arrayBufferMock).not.toHaveBeenCalled();
        });

        test('returns failure info on non-ok response', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };

            const arrayBufferMock = mock(async () => {
                throw new Error('arrayBuffer should not be called when response.ok is false');
            });

            mockFetch.mockResolvedValueOnce({
                ok:          false,
                status:      404,
                statusText:  'Not Found',
                arrayBuffer: arrayBufferMock,
            } as unknown as Response);

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(false);
            if(result && !result.success) {
                expect(result.failure.filename).toBe('image.jpg');
                expect(result.failure.contentType).toBe('image/jpeg');
                expect(result.failure.size).toBe(1024);
                expect(result.failure.error).toContain('HTTP');
            }
            expect(arrayBufferMock).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith({
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
                status:      404,
                msg:         'Failed to fetch image: image.jpg',
            });
        });

        test('cancels an unread stalled error body before the deadline stands down', async () => {
            jest.useFakeTimers();
            const stalled = stalledResponse(500);
            mockFetch.mockResolvedValueOnce(stalled.response);

            const result = await fetchImage({ url: 'https://example.com/image.jpg', filename: 'image.jpg', contentType: 'image/jpeg', size: 1024 });

            expect(result?.success).toBe(false);
            expect(stalled.cancelled()).toBe(true);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('returns failure info when HEIC conversion fails', async () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.heic',
                filename:    'image.heic',
                contentType: 'image/heic',
                size:        2048,
            };

            const heicData = Buffer.from('corrupt-heic-data');
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => heicData.buffer,
            } as Response);

            // Make heic-convert throw
            mockHeicConvert.mockRejectedValueOnce(new Error('Invalid HEIC data'));

            const result = await fetchImage(metadata);

            expect(result).not.toBeNull();
            expect(result?.success).toBe(false);
            if(result && !result.success) {
                expect(result.failure.filename).toBe('image.heic');
                expect(result.failure.error).toContain('Invalid HEIC data');
            }
        });

        test('aborts a stalled fetch exactly at FETCH_TIMEOUT_MS', async () => {
            jest.useFakeTimers();

            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/slow.jpg',
                filename:    'slow.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };

            // A request that only ever settles if the signal handed to fetch aborts
            const captured: { signal?: AbortSignal } = {};
            mockFetch.mockImplementationOnce(async (_url: string, options?: RequestInit): Promise<Response> => new Promise<Response>((_resolve, reject) => {
                captured.signal = options?.signal ?? undefined;
                options?.signal?.addEventListener('abort', () => {
                    reject(new Error('The operation was aborted'));
                });
            }));

            const pending = fetchImage(metadata);

            // One millisecond short of the deadline the request is still live
            jest.advanceTimersByTime(FETCH_TIMEOUT_MS - 1);
            expect(captured.signal?.aborted).toBe(false);

            // ...and at the deadline the fetch is aborted, surfacing as a failure
            jest.advanceTimersByTime(1);
            expect(captured.signal?.aborted).toBe(true);

            const result = await pending;
            expect(result?.success).toBe(false);
            if(result && !result.success) {
                expect(result.failure.filename).toBe('slow.jpg');
                expect(result.failure.error).toContain('aborted');
            }
        });

        describe('deadline cleanup', () => {
            const metadata: MediaFetchMetadata = {
                url:         'https://example.com/image.jpg',
                filename:    'image.jpg',
                contentType: 'image/jpeg',
                size:        1024,
            };

            test('leaves no deadline timer armed after a successful fetch', async () => {
                jest.useFakeTimers();
                mockFetch.mockResolvedValueOnce({ ok: true, arrayBuffer: async () => Buffer.from('x').buffer } as Response);

                await fetchImage(metadata);

                expect(jest.getTimerCount()).toBe(0);
            });

            test('leaves no deadline timer armed after an HTTP error response', async () => {
                jest.useFakeTimers();
                mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found' } as Response);

                await fetchImage(metadata);

                expect(jest.getTimerCount()).toBe(0);
            });

            test('leaves no deadline timer armed after the fetch rejects', async () => {
                jest.useFakeTimers();
                mockFetch.mockRejectedValueOnce(new Error('network down'));

                await fetchImage(metadata);

                expect(jest.getTimerCount()).toBe(0);
            });
        });
    });

    describe('fetchImages', () => {
        test('processes multiple attachments in parallel', async () => {
            const attachments: MediaFetchMetadata[] = [
                {
                    url:         'https://example.com/image1.jpg',
                    filename:    'image1.jpg',
                    contentType: 'image/jpeg',
                    size:        1024,
                },
                {
                    url:         'https://example.com/image2.png',
                    filename:    'image2.png',
                    contentType: 'image/png',
                    size:        2048,
                },
                {
                    url:         'https://example.com/image3.gif',
                    filename:    'image3.gif',
                    contentType: 'image/gif',
                    size:        512,
                },
            ];

            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('jpeg-data').buffer,
            } as Response);
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('png-data').buffer,
            } as Response);
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('gif-data').buffer,
            } as Response);

            const result = await fetchImages(attachments);

            expect(result.images).toHaveLength(3);
            expect(result.failures).toHaveLength(0);
            expect(result.images[0]?.filename).toBe('image1.jpg');
            expect(result.images[1]?.filename).toBe('image2.png');
            expect(result.images[2]?.filename).toBe('image3.gif');
        });

        test('separates successful fetches from skipped attachments', async () => {
            const attachments: MediaFetchMetadata[] = [
                {
                    url:         'https://example.com/image1.jpg',
                    filename:    'image1.jpg',
                    contentType: 'image/jpeg',
                    size:        1024,
                },
                {
                    url:         'https://example.com/image2.jpg',
                    filename:    'image2.jpg',
                    contentType: 'image/jpeg',
                    size:        MAX_IMAGE_SIZE_BYTES + 1, // Too large - skipped
                },
                {
                    url:         'https://example.com/image3.jpg',
                    filename:    'image3.jpg',
                    contentType: 'image/jpeg',
                    size:        2048,
                },
            ];

            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('jpeg-data-1').buffer,
            } as Response);
            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('jpeg-data-3').buffer,
            } as Response);

            const result = await fetchImages(attachments);

            expect(result.images).toHaveLength(2);
            expect(result.failures).toHaveLength(0); // Skipped items don't appear in failures
            expect(result.images[0]?.filename).toBe('image1.jpg');
            expect(result.images[1]?.filename).toBe('image3.jpg');
        });

        test('separates successful fetches from failures', async () => {
            const attachments: MediaFetchMetadata[] = [
                {
                    url:         'https://example.com/image1.jpg',
                    filename:    'image1.jpg',
                    contentType: 'image/jpeg',
                    size:        1024,
                },
                {
                    url:         'https://example.com/image2.jpg',
                    filename:    'image2.jpg',
                    contentType: 'image/jpeg',
                    size:        2048,
                },
            ];

            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('jpeg-data-1').buffer,
            } as Response);
            mockFetch.mockRejectedValueOnce(withReaderText(new Error('own words'), 'Network error'));

            const result = await fetchImages(attachments);

            expect(result.images).toHaveLength(1);
            expect(result.failures).toHaveLength(1);
            expect(result.images[0]?.filename).toBe('image1.jpg');
            expect(result.failures[0]?.filename).toBe('image2.jpg');
            expect(result.failures[0]?.error).toContain('Network error');
        });

        test('returns empty arrays when all fetches are skipped', async () => {
            const attachments: MediaFetchMetadata[] = [
                {
                    url:         'https://example.com/image1.jpg',
                    filename:    'image1.jpg',
                    contentType: 'image/jpeg',
                    size:        MAX_IMAGE_SIZE_BYTES + 1, // Too large
                },
                {
                    url:         'https://example.com/document.pdf',
                    filename:    'document.pdf',
                    contentType: 'application/pdf',
                    size:        1024, // Not an image
                },
            ];

            const result = await fetchImages(attachments);

            expect(result.images).toHaveLength(0);
            expect(result.failures).toHaveLength(0);
        });

        test('reports multiple failures in attachment order', async () => {
            const attachments: MediaFetchMetadata[] = [
                {
                    url:         'https://example.com/image1.jpg',
                    filename:    'image1.jpg',
                    contentType: 'image/jpeg',
                    size:        1024,
                },
                {
                    url:         'https://example.com/image2.jpg',
                    filename:    'image2.jpg',
                    contentType: 'image/jpeg',
                    size:        2048,
                },
                {
                    url:         'https://example.com/image3.jpg',
                    filename:    'image3.jpg',
                    contentType: 'image/jpeg',
                    size:        4096,
                },
            ];

            mockFetch.mockResolvedValueOnce({
                ok:          true,
                arrayBuffer: async () => Buffer.from('jpeg-data-1').buffer,
            } as Response);
            mockFetch.mockRejectedValueOnce(new Error('boom-2'));
            mockFetch.mockRejectedValueOnce(new Error('boom-3'));

            const result = await fetchImages(attachments);

            expect(result.images.map(image => image.filename)).toEqual(['image1.jpg']);
            expect(result.failures.map(failure => failure.filename)).toEqual(['image2.jpg', 'image3.jpg']);
            expect(result.failures.map(failure => failure.error)).toEqual(['boom-2', 'boom-3']);
        });

        test('returns empty arrays for empty input', async () => {
            const result = await fetchImages([]);

            expect(result.images).toHaveLength(0);
            expect(result.failures).toHaveLength(0);
        });
    });
});

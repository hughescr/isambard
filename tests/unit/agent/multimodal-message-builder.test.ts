import { describe, test, expect } from 'bun:test';
import { buildMultimodalContent } from '@/agent/multimodal-message-builder';
import type { PlatformImage } from '@/agent/types';

function image(overrides: Partial<PlatformImage> = {}): PlatformImage {
    return {
        filename:     'photo.jpg',
        mediaType:    'image/jpeg',
        base64Data:   'photo-data',
        originalSize: 1024,
        ...overrides,
    };
}

describe('buildMultimodalContent', () => {
    test.each<{ name: string, images: PlatformImage[] | undefined }>([
        { name: 'absent', images: undefined },
        { name: 'empty', images: [] },
    ])('returns just the text block when images are $name', ({ images }) => {
        expect(buildMultimodalContent('Hello, world!', images)).toEqual([{ type: 'text', text: 'Hello, world!' }]);
    });

    test.each([
        { name: 'with dimensions', photo: image({ width: 800, height: 600 }) },
        { name: 'without dimensions', photo: image() },
    ])('puts a single image $name before the text block', ({ photo }) => {
        expect(buildMultimodalContent('Inspect this photo', [photo])).toEqual([
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'photo-data' } },
            { type: 'text', text: 'Inspect this photo' },
        ]);
    });

    test('preserves the order, media types and data of multiple images before the text block', () => {
        const images = [
            image({ filename: 'first.png', mediaType: 'image/png', base64Data: 'first-image-data' }),
            image({ filename: 'second.gif', mediaType: 'image/gif', base64Data: 'second-image-data' }),
            image({ filename: 'third.webp', mediaType: 'image/webp', base64Data: 'third-image-data' }),
        ];

        expect(buildMultimodalContent('Multiple images', images)).toEqual([
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'first-image-data' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'second-image-data' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'third-image-data' } },
            { type: 'text', text: 'Multiple images' },
        ]);
    });
});

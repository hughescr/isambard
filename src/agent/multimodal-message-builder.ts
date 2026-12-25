/**
 * Multimodal message builder for constructing Anthropic API content blocks.
 *
 * Handles building message content that combines text and images for Claude's multimodal capabilities.
 */

import type { PlatformImage } from './types';

/**
 * Anthropic text content block.
 */
interface TextContentBlock {
    type: 'text'
    text: string
}

/**
 * Anthropic image content block with base64-encoded image data.
 */
interface ImageContentBlock {
    type:   'image'
    source: {
        type:       'base64'
        media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
        data:       string
    }
}

/**
 * Union type for all content block types.
 */
type ContentBlock = TextContentBlock | ImageContentBlock;

/**
 * Build the content blocks of a message with images. The images come before the text, as Anthropic
 * recommends for multimodal input.
 */
export function buildMultimodalContent(
    text: string,
    images?: PlatformImage[]
): ContentBlock[] {
    const blocks: ContentBlock[] = [];

    // Add image blocks first (better for Claude's processing)
    // Stryker disable next-line llm: used only as an if condition; both forms are falsy for undefined and [], and truthy for every non-empty array.
    if(images?.length) {
        for(const image of images) {
            blocks.push({
                type:   'image',
                source: {
                    type:       'base64',
                    media_type: image.mediaType,
                    data:       image.base64Data,
                },
            });
        }
    }

    // Add text block
    blocks.push({
        type: 'text',
        text,
    });

    return blocks;
}

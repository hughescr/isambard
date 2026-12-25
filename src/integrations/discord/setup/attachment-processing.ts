/**
 * Discord attachment processing shared by the conductor processor: fetches image attachments,
 * saves non-image attachments to the scratch directory, and maps fetched images onto the
 * agent's platform-neutral {@link PlatformImage} shape. It lives in its own module, below both
 * `conductor-processor.ts` and `coordinator-setup.ts`, so neither imports the other.
 *
 * @module integrations/discord/setup/attachment-processing
 */
import { logger } from '@hughescr/logger';
import {
    fetchImages,
    saveNonImageAttachment,
    formatBytes
} from '../attachments';
import type { AttachmentMetadata } from '../attachments/types';
import type { DiscordMessageContext } from '../types';
import type { PlatformImage } from '@/agent';
import { isSupportedImageType, type FetchedImage } from '@/utils';

/**
 * Result of processing Discord message attachments
 */
export interface ProcessedAttachments {
    /** Fetched image attachments ready for Claude */
    images:           FetchedImage[]
    /** Text descriptions of saved non-image attachments */
    contentAdditions: string[]
}

async function saveNonImageAttachments(
    attachments: AttachmentMetadata[],
    scratchDir: string,
    messageId: string
): Promise<string[]> {
    const additions: string[] = [];
    const saveNext = async (index: number): Promise<void> => {
        const attachment = attachments[index];
        if(!attachment) {
            return;
        }
        const stored = await saveNonImageAttachment(attachment, scratchDir, messageId);
        if(stored) {
            const detail = `${stored.localPath} (${stored.contentType}, ${formatBytes(stored.size)})`;
            additions.push(stored.contentType.startsWith('video/')
                ? `[Video file saved: ${detail}. Use analyzeLocalVideo to analyze this video for scene frames, metadata, and transcription.]`
                : `[Attached file: ${detail}]`);
            logger.info({
                filename:    stored.originalFilename, localPath:   stored.localPath,
                contentType: stored.contentType, size:        stored.size,
                msg:         `Saved non-image attachment: ${stored.originalFilename}`,
            });
        } else {
            logger.warn({
                filename:    attachment.filename, contentType: attachment.contentType,
                msg:         `Failed to save non-image attachment: ${attachment.filename}`,
            });
        }
        await saveNext(index + 1);
    };
    await saveNext(0);
    return additions;
}

/**
 * Processes all attachments from Discord contexts.
 * Images are fetched and prepared for Claude's vision API.
 * Non-image files are saved to the scratch directory and referenced in text.
 *
 * @param contexts - Discord message contexts containing attachments
 * @returns Processed images and content additions for message text
 */
export async function processAttachments(contexts: DiscordMessageContext[]): Promise<ProcessedAttachments> {
    if(contexts.length === 0) {
        return { images: [], contentAdditions: [] };
    }

    const allAttachments = contexts.flatMap(ctx => ctx.attachments ?? []);
    let images: FetchedImage[] = [];
    const contentAdditions: string[] = [];

    const imageAttachments = allAttachments.filter(att => isSupportedImageType(att.contentType));
    if(imageAttachments.length > 0) {
        const result = await fetchImages(imageAttachments);
        images = result.images;
        logger.info({
            totalAttachments: imageAttachments.length,
            fetchedImages:    images.length,
            failedImages:     result.failures.length,
            msg:              `Fetched ${images.length} images from ${imageAttachments.length} image attachments (${result.failures.length} failed)`,
        });

        for(const failure of result.failures) {
            logger.warn({
                filename:    failure.filename,
                contentType: failure.contentType,
                size:        failure.size,
                error:       failure.error,
                msg:         `Failed to fetch image: ${failure.filename}`,
            });
            contentAdditions.push(
                `[Image fetch failed: ${failure.filename} - ${failure.error}]`
            );
        }
    }

    const nonImageAttachments = allAttachments.filter(att => !isSupportedImageType(att.contentType));
    contentAdditions.push(...await saveNonImageAttachments(
        nonImageAttachments, process.cwd(), contexts[0]!.messageId
    ));

    return { images, contentAdditions };
}

/**
 * Maps Discord fetched images to platform-agnostic image format for the agent.
 */
export function toPlatformImages(images: FetchedImage[]): PlatformImage[] {
    return images.map(img => ({
        filename:     img.filename,
        mediaType:    img.mediaType,
        base64Data:   img.base64Data,
        originalSize: img.originalSize,
        width:        img.width,
        height:       img.height,
    }));
}

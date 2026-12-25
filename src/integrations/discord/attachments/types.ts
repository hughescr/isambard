import { z } from 'zod';
import type { MediaFetchMetadata } from '@/utils';

// Schema for Discord attachment metadata
export const AttachmentMetadataSchema = z.object({
    url:         z.url(),
    filename:    z.string(),
    contentType: z.string(),
    size:        z.number().int().positive(),
    width:       z.number().int().positive().optional(),
    height:      z.number().int().positive().optional(),
}) satisfies z.ZodType<MediaFetchMetadata>;
export type AttachmentMetadata = z.infer<typeof AttachmentMetadataSchema>;

// `satisfies` alone is one-way: check surplus keys and optional/required drift too.
type AssertNever<T extends never> = T;
/** @public Only the compiler uses it; the tag keeps it out of `bun dead-code`. */
export type AttachmentMetadataShapeContract = [
    AssertNever<Exclude<keyof AttachmentMetadata, keyof MediaFetchMetadata>>,
    AssertNever<Exclude<keyof MediaFetchMetadata, keyof AttachmentMetadata>>,
    AssertNever<Exclude<MediaFetchMetadata, AttachmentMetadata>>
];

// Schema for non-image attachments stored to disk
export const StoredAttachmentSchema = z.object({
    localPath:        z.string(),
    originalFilename: z.string(),
    contentType:      z.string(),
    size:             z.number().int().positive(),
});
export type StoredAttachment = z.infer<typeof StoredAttachmentSchema>;

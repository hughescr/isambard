import { z } from 'zod';
import { mergeDraftMeta, newPreviewToken, previewTokenMatches } from './draft-approval-meta';

/**
 * The preview token of an inbound message (#158), kept in the message's WildDuck `metaData` under
 * {@link INBOUND_PREVIEW_KEY}. The token is bound to the folder and uid it was issued for, because
 * WildDuck carries a message's metaData along when the message is moved: the same token at another
 * uid or in another folder must not open anything. WildDuck replaces metaData wholesale on update,
 * so a write must start from the message's current metaData ({@link withInboundPreviewMeta}).
 */
export interface InboundPreviewMeta {
    token:  string
    folder: string
    uid:    number
}

/** The metaData key the inbound preview token lives under. */
const INBOUND_PREVIEW_KEY = 'inboundPreview';

const inboundPreviewSchema = z.object({
    token:  z.string(),
    folder: z.string(),
    uid:    z.number().int(),
});

const metaDataSchema = z.object({ [INBOUND_PREVIEW_KEY]: inboundPreviewSchema });

/** A fresh preview token for the message at `folder` and `uid`. */
export function newInboundPreviewMeta(folder: string, uid: number): InboundPreviewMeta {
    return { token: newPreviewToken(), folder, uid };
}

/**
 * The message's metaData with `meta` stored under `inboundPreview` and everything else kept; a
 * missing or non-object `existingMetaData` counts as empty.
 */
export function withInboundPreviewMeta(existingMetaData: unknown, meta: InboundPreviewMeta): Record<string, unknown> {
    return mergeDraftMeta(existingMetaData, { [INBOUND_PREVIEW_KEY]: meta });
}

/**
 * Whether `candidateToken` opens the message now at `folder` and `uid`: true only when the stored
 * `inboundPreview` value parses, was issued for that folder and that uid, and holds that token
 * (compared in constant time). Anything malformed is no match; never throws.
 */
export function inboundPreviewMatches(metaData: unknown, folder: string, uid: number, candidateToken: string): boolean {
    const stored = metaDataSchema.safeParse(metaData);
    if(!stored.success) {
        return false;
    }
    const meta = stored.data[INBOUND_PREVIEW_KEY];
    return meta.folder === folder && meta.uid === uid && previewTokenMatches(meta.token, candidateToken);
}

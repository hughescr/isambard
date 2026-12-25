/**
 * Zotero integration (#157): a Web API v3 client pinned to the shared group library, plus the
 * Crossref, arXiv and page-metadata lookups used to add papers.
 */

export {
    normalizeDoi,
    normalizeArxivId,
    classifyUrl,
    doiIdentityKey,
    urlIdentityKey,
    requestedUrlLine,
    withoutCredentials,
    identityKeys,
    type ArxivId,
    type IdentitySource
} from './identifiers';
export { textToNoteHtml } from './note-html';
export { zoteroTimestamp } from './timestamp';
export { DATE_FIELDS, STRUCTURAL_FIELDS, TITLE_FIELDS, fitToTemplate, itemFieldName, type MappedCreator, type MappedItem, type NewItemData } from './item-fields';
export { parseCitationMeta, type CitationMeta } from './html-meta';
export {
    ZoteroClient,
    ZOTERO_KEY_PATTERN,
    newZoteroKey,
    type ZoteroWriteResult,
    type ModifyOutcome,
    type PlaceholderCheck
} from './client';
export { createZoteroDeps, type ZoteroDeps, type ZoteroMetadataLookup } from './deps';
export type {
    ZoteroItem,
    ZoteroItemData,
    ZoteroCollection,
    ZoteroCollectionData
} from './types';

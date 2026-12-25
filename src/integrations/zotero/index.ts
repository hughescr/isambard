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
    type ClassifiedUrl,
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
    type ZoteroClientDeps,
    type SearchItemsParams,
    type ZoteroWriteResult,
    type ModifyOutcome,
    type ModifyUpdated,
    type ModifyUnchanged,
    type ModifyConflict,
    type ModifyNotFound,
    type ModifyFailed,
    type ModifyEdit,
    type UploadFile,
    type PlaceholderCheck,
    type PlaceholderOutcome
} from './client';
export { ZoteroRequester, type ZoteroRequestDeps, type ZoteroMethod, type ZoteroTarget } from './request';
export { CrossrefResolver, CROSSREF_SELECT, type CrossrefDeps } from './crossref';
export { ArxivResolver, type ArxivDeps } from './arxiv';
export { createZoteroDeps, type ZoteroDeps, type ZoteroDepsOverrides, type ZoteroMetadataLookup } from './deps';
export type {
    FetchLike,
    ZoteroItem,
    ZoteroItemData,
    ZoteroCollection,
    ZoteroCollectionData
} from './types';

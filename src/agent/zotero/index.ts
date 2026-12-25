/**
 * Agent-side Zotero helpers (#157): URL fetching under the browser host policy, the addPapers,
 * addItems and file flows, and output shaping. The MCP server in `../zotero-mcp-server.ts` is the only consumer.
 */

export { ZOTERO_MAX_PAGE_BYTES, fetchUnderHostPolicy, type UrlFetchOptions, type UrlFetchResult } from './url-fetch';
export { addItems, isNamed } from './add-items';
export { addPapers } from './add-papers';
export { attachPdfs, downloadAttachments, type ZoteroFileDeps } from './files';
export {
    UNTRUSTED_NOTICE,
    collectionRows,
    formatAnnotation,
    formatAttachment,
    formatNote,
    htmlToText,
    clip,
    itemFields,
    summarizeItem
} from './format';

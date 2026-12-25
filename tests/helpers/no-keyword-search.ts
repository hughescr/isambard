import type { ContentSearchDeps } from '../../src/agent/memory-content-search';

/**
 * A keyword port with no memories, for tests of `createMemoryMCPServer` that never run the content search:
 * the port is a required option because the `search_content` tool is always registered.
 */
export const noKeywordSearch: ContentSearchDeps['keywordSearch'] = () => [];

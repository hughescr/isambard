import type { MemoryRevisionPorts } from '../../src/agent/memory-revision-tools';

/** The revision-history ports over an empty history, for tests that build the memory MCP server but never read revisions. */
export const noRevisions: MemoryRevisionPorts = {
    listRevisions: () => [],
    getRevision:   () => undefined,
};

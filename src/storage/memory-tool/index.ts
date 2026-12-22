// Types and Schemas
export {
    createMemoryPath,
    isMemoryPath,
    memoryPathControlError,
    createLayerName,
    createContentType,
    createIndexLayer,
    createSearchableNamespace,
    classifyMemoryPath,
    layerNameSchema,
    LAYER_NAME_VALUES,
    LAYER_NAMES,
    SELF_LAYER_NAME_VALUES,
    SEARCHABLE_NAMESPACE_VALUES,
    CONTENT_PREVIEW_MAX_LENGTH,
    type IndexLayer,
    type PathNamespace,
    type SearchableNamespace,
    type MemoryPathClass,
    type MemoryPath,
    type MemoryToolItemData,
    type LayerName,
    type DirectoryListing,
    type DirectoryListOptions,
    type DirectoryMemory,
    type SubdirectorySummary
} from './types';

// Backend
export {
    MemoryToolBackend,
    type MemoryToolBackendDeps,
    type RestoredRevision,
    type RestoreRevisionOutcome,
    type DeleteMemoryVector,
    type WakeEmbeddingWorker,
    type UpdateTagsInput,
    type UpdateTagsResult
} from './backend';
export type { TagSearchItem } from './queries';

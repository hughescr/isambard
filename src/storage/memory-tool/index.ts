// Types and Schemas
export {
    createMemoryPath,
    isMemoryPath,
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
    type LayerName
} from './types';

// Content preview and tag normalization (the migration tool derives both the way the store does)
export { generateContentPreview, normalizeTags } from './tags';

// Backend
export {
    MemoryToolBackend,
    type MemoryToolBackendDeps,
    type DeleteMemoryVector,
    type WakeEmbeddingWorker,
    type UpdateTagsInput,
    type UpdateTagsResult
} from './backend';
export type { TagSearchItem } from './queries';

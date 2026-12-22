import { z } from 'zod';
import type { EpochSeconds } from '../expiry';

export const CONTENT_PREVIEW_MAX_LENGTH = 100;

/**
 * MemoryPath is a branded type representing a valid filesystem-like path.
 * Paths must:
 * - Start with `/`
 * - Not contain `//` or NUL (U+0000)
 * - Not be root `/` or end with `/`
 */
export const memoryPathSchema = z
    .string()
    .min(1, 'Path cannot be empty')
    .refine(path => path.startsWith('/'), {
        error: 'Path must start with /',
    })
    .refine(path => !path.includes('//'), {
        error: 'Path cannot contain double slashes (//)',
    })
    .refine(path => path !== '/', {
        error: 'Root path / is not a memory item',
    })
    .refine(path => !path.endsWith('/'), {
        error: 'Path cannot end with /',
    })
    .refine(path => !path.includes('\u0000'), {
        error: 'Path cannot contain a NUL character (U+0000)',
    })
    .brand<'MemoryPath'>();

export type MemoryPath = z.infer<typeof memoryPathSchema>;

/** A write-only rule: paths already stored with these characters must still decode. */
export function memoryPathControlError(path: string): string | undefined {
    return /[\p{Cc}\u2028\u2029]/u.test(path)
        ? 'Path cannot contain control characters or Unicode line or paragraph separators'
        : undefined;
}

/** Host-owned access stats; persisted as metadata.accessCount and metadata.lastAccessed. */
export const memoryAccessStatsSchema = z.object({
    accessCount:    z.number().int().nonnegative(),
    lastAccessedAt: z.iso.datetime(),
});
export type MemoryAccessStats = z.infer<typeof memoryAccessStatsSchema>;

/**
 * The access stats of a row's `access_count` and `last_accessed_at` values: an invalid count
 * decodes as zero and an absent or invalid timestamp as `fallbackLastAccessedAt`. No production
 * writer emits fractional counts.
 */
export function decodeMemoryAccessStats(accessCount: unknown, lastAccessed: unknown, fallbackLastAccessedAt: string): MemoryAccessStats {
    const count = memoryAccessStatsSchema.shape.accessCount.safeParse(accessCount);
    const timestamp = memoryAccessStatsSchema.shape.lastAccessedAt.safeParse(lastAccessed);
    return {
        accessCount:    count.success ? count.data : 0,
        lastAccessedAt: timestamp.success ? timestamp.data : fallbackLastAccessedAt,
    };
}

/**
 * Supported content types for memory tool items.
 */
export const contentTypeSchema = z.enum(['text/plain', 'text/markdown', 'application/json']);

export type ContentType = z.infer<typeof contentTypeSchema>;

/**
 * Creates a validated ContentType from a string.
 * @throws {z.ZodError} If the type is not a valid content type
 */
export function createContentType(type: string): ContentType {
    return contentTypeSchema.parse(type);
}

/**
 * Type guard to check if a value is a valid ContentType.
 */
export function isContentType(value: unknown): value is ContentType {
    const result = contentTypeSchema.safeParse(value);
    return result.success;
}

/** Managed metadata keys remain tolerant so legacy rows are decoded, not rejected. */
const memoryMetadataSchema = z.record(z.string(), z.unknown());

/**
 * Memory tool item schema with Zod validation.
 * Represents a stored piece of content in the agent's memory system.
 */
export const memoryToolItemSchema = z.object({
    path:           memoryPathSchema,
    content:        z.string().min(1).max(300_000), // the 300,000-character limit on a memory
    contentType:    contentTypeSchema,
    metadata:       memoryMetadataSchema.default({}),
    createdAt:      z.iso.datetime(),
    // Last write: stamped by `create` and by `update` (a same-content, metadata-only or tag-only update included, unless `preserveUpdatedAt`); `updateTags` and reads leave it alone, and `recordMemoryAccess` stamps `metadata.lastAccessed` instead
    updatedAt:      z.iso.datetime(),
    tags:           z.custom<Set<string>>(val => val instanceof Set).optional(),
    contentPreview: z.string().max(CONTENT_PREVIEW_MAX_LENGTH).optional(), // First 100 chars of content, derived on read
});

export type MemoryToolItemData = z.infer<typeof memoryToolItemSchema>;

/**
 * Creates a validated MemoryPath from a string.
 * @throws {z.ZodError} If the path is invalid
 */
export function createMemoryPath(path: string): MemoryPath {
    return memoryPathSchema.parse(path);
}

/**
 * Type guard to check if a value is a valid MemoryPath.
 */
export function isMemoryPath(value: unknown): value is MemoryPath {
    const result = memoryPathSchema.safeParse(value);
    return result.success;
}

/** The three cognitive memory layers: the one list every "all layers" iteration derives from. */
export const LAYER_NAME_VALUES = ['identity', 'state', 'events'] as const;
/** The layers `storeSelf` may write: events are not self-knowledge. */
export const SELF_LAYER_NAME_VALUES = ['identity', 'state'] as const;
/** Namespaces the model may filter semantic and tag search by: the cognitive layers plus per-person `/users/`. */
export const SEARCHABLE_NAMESPACE_VALUES = [...LAYER_NAME_VALUES, 'users'] as const;

/**
 * The first segment of a memory path — what the `memories.namespace` column and the vector table
 * store. It is not necessarily a cognitive layer (`/users/…` is not).
 */
export const pathNamespaceSchema = z
    .string()
    .min(1, 'Namespace cannot be empty')
    .refine(name => !name.includes('/'), 'Namespace cannot contain /')
    .brand<'PathNamespace'>();
export type PathNamespace = z.infer<typeof pathNamespaceSchema>;
/** The namespace-valued `layer` field written to the tag and vector indexes. */
export type IndexLayer = PathNamespace;

/**
 * Creates a validated IndexLayer (any single path segment) from a string.
 * @throws {z.ZodError} If the name is empty or contains `/`
 */
export function createIndexLayer(name: string): IndexLayer {
    return pathNamespaceSchema.parse(name);
}

/**
 * Layer names for organizing memory in a structured hierarchy.
 * - identity: Core beliefs, values, and self-model
 * - state: Current context and working memory
 * - events: Historical timeline and experiences
 *
 * Doubly branded so every cognitive layer is also assignable where an {@link IndexLayer} is expected.
 */
export const layerNameSchema = z.enum(LAYER_NAME_VALUES).brand<'LayerName'>().brand<'PathNamespace'>();
export type LayerName = z.infer<typeof layerNameSchema>;
export const LAYER_NAMES: readonly LayerName[] = LAYER_NAME_VALUES.map(name => layerNameSchema.parse(name));

export const searchableNamespaceSchema = z.enum(SEARCHABLE_NAMESPACE_VALUES).brand<'PathNamespace'>();
export type SearchableNamespace = z.infer<typeof searchableNamespaceSchema>;

/**
 * Creates a validated SearchableNamespace from a string.
 * @throws {z.ZodError} If the name is not a cognitive layer or `users`
 */
export function createSearchableNamespace(name: string): SearchableNamespace {
    return searchableNamespaceSchema.parse(name);
}

/** What a memory path's root says about it. */
export interface MemoryPathClass {
    namespace:       PathNamespace
    /** Set only when the namespace is one of {@link LAYER_NAME_VALUES}. */
    cognitiveLayer?: LayerName
    /** Set only for `/users/<userId>/…` paths. */
    userId?:         string
}

/** Classifies a memory path by its first segment only (so `/stateoftheart.md` is not the state layer). */
export function classifyMemoryPath(path: MemoryPath): MemoryPathClass {
    const [, first, second] = path.split('/');
    const classified: MemoryPathClass = { namespace: pathNamespaceSchema.parse(first) };
    const cognitive = layerNameSchema.safeParse(first);
    if(cognitive.success) {
        classified.cognitiveLayer = cognitive.data;
    }
    const userId = first === 'users' ? second : undefined;
    // Stryker disable next-line LlmLogical: a MemoryPath never holds an empty segment (createMemoryPath rejects `//` and a trailing `/`), so `userId !== ''` always holds after `userId !== undefined`.
    if(userId !== undefined) {
        classified.userId = userId;
    }
    return classified;
}

/**
 * Creates a validated LayerName from a string.
 * @throws {z.ZodError} If the name is not a valid layer
 */
export function createLayerName(name: string): LayerName {
    return layerNameSchema.parse(name);
}

/**
 * Type guard to check if a value is a valid LayerName.
 */
export function isLayerName(value: unknown): value is LayerName {
    const result = layerNameSchema.safeParse(value);
    return result.success;
}

export interface CreateMemoryToolItemInput {
    path:        MemoryPath
    content:     string
    contentType: ContentType
    metadata?:   Record<string, unknown>
    tags?:       Set<string>
    ttl?:        EpochSeconds   // Expiry (epoch seconds). When set, the memory disappears at that time and the expiry job deletes it.
}

export interface UpdateMemoryToolItemInput {
    content?:           string
    metadata?:          Record<string, unknown>
    tags?:              Set<string>
    preserveUpdatedAt?: boolean
    ttl?:               EpochSeconds   // Expiry (epoch seconds). When set, overrides the existing expiry (or adds one if absent). When omitted, the existing expiry is preserved.
}

export interface ListOptions {
    limit?:     number
    cursor?:    string
    startDate?: string  // ISO8601 datetime, inclusive
    endDate?:   string  // ISO8601 datetime, inclusive
}

export interface ListResult<T> {
    items:       T[]
    nextCursor?: string
}

/** Options for browsing a directory: `recursive` takes every memory below it, not only those directly in it. */
export interface DirectoryListOptions extends ListOptions {
    recursive?: boolean
}

/** One memory seen while browsing: its path and last update, without its body or tags. */
export interface DirectoryMemory {
    path:      string
    updatedAt: string
}

/** A page of {@link DirectoryMemory}; `total` is the number of live memories directly in the directory within the date window, and absent for a recursive listing. */
export interface DirectoryListing extends ListResult<DirectoryMemory> {
    total?: number
}

/** An immediate child directory: its path (no trailing slash), how many live memories lie below it at any depth, and the latest `updatedAt` among them. */
export interface SubdirectorySummary {
    path:            string
    count:           number
    latestUpdatedAt: string
}

export interface ScoredMemoryItem {
    item:  MemoryToolItemData
    score: number
}

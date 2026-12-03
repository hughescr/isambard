/**
 * Legacy readers for the memory rows of the DynamoDB table (#155 migration): the memory items
 * themselves and the two derived row types that belong to them, the tag rows and the tag counters.
 * Each reader recognises its key shape, checks that the key and the body agree, and decodes the
 * body with the schema the production code validated it with. They never write and never touch
 * AWS; the raw expiry attribute (`TTL`, epoch seconds, on memory and tag rows only) is left to the
 * caller. A row that cannot be represented faithfully stops the migration (`invalidRow`, or the
 * schema's own `ZodError`), it is never skipped. Failure reasons are fixed text: they never carry
 * a path, a tag or any stored value.
 *
 * The derived readers (tag rows, tag counters) return `undefined`: they validate what the old code
 * wrote, so a damaged row is noticed, and carry nothing forward, because the new schema derives
 * both from the memories.
 *
 * @module tools/migrate/legacy/memory
 */
import { z } from 'zod';
import { MemoryToolKeyGenerator } from './production-shapes/memory-key-generator';
import { invalidRow, type LegacyKeys } from './shared';
import {
    memoryAccessStatsSchema,
    memoryPathSchema,
    memoryToolItemSchema,
    type ContentType,
    type MemoryPath
} from '@/storage/memory-tool/types';

const DIR_PREFIX       = 'DIR#';
const FILE_PREFIX      = 'FILE#';
const TAG_PREFIX       = 'TAG#';
const PATH_PREFIX      = 'PATH#';
const META_COUNT_KEY   = 'META_COUNT';
const TAG_COUNTS_INDEX = 'TAG_COUNTS';

/** How a memory's stored access metadata maps onto the `access_count` and `last_accessed_at` columns. */
export interface LegacyMemoryAccess {
    /** The stored count when it is a non-negative safe integer, else 0. */
    readonly count:          number
    /** The stored `lastAccessed` when it is a valid UTC ISO timestamp, else `undefined`. */
    readonly lastAccessedAt: string | undefined
    /** True when either key was present with a value that had to be replaced (the report lists these). */
    readonly coerced:        boolean
    /**
     * Why a row whose stored values were carried unchanged will still read back with different
     * metadata keys after the migration (the new backend adds `accessCount` when either column is
     * set, and adds neither key for a count of 0 with no timestamp): a valid timestamp stored with no
     * count, or a count stored as 0 with no timestamp. A valid positive count with no timestamp reads
     * back exactly as stored, so it is not listed. Distinct from {@link coerced}, which already
     * covers every replaced value.
     */
    readonly partial:        LegacyAccessPartial | undefined
}

/** The named reasons a row's access stats read back with different keys; see {@link LegacyMemoryAccess.partial}. */
export type LegacyAccessPartial = 'only-last-accessed' | 'zero-count-without-last-accessed';

/** One memory item as the production reader decoded it. */
export interface LegacyMemory {
    readonly path:           MemoryPath
    readonly content:        string
    readonly contentType:    ContentType
    /** The stored metadata with `accessCount` and `lastAccessed` removed; they live in {@link access}. */
    readonly metadata:       Record<string, unknown>
    /** The stored tags in their stored case and order; empty when the row has none. */
    readonly tags:           readonly string[]
    readonly createdAt:      string
    readonly updatedAt:      string
    /** The stored preview, `undefined` when the row has none. Never migrated: the new store derives it from `content`. */
    readonly contentPreview: string | undefined
    readonly access:         LegacyMemoryAccess
    /**
     * True when the stored `GSI1PK`/`GSI1SK` (strings, but possibly the earlier `PATH#`/`CREATED#` format or stale
     * `LAYER#`/`UPDATED#` values) differ from what production writes today for the path and `updatedAt`. Reported, never refused.
     */
    readonly staleIndexKeys: boolean
}

const memoryRowSchema = memoryToolItemSchema.extend({
    // The production schema's custom check accepts any Set; the stored attribute is a string set.
    tags:   z.set(z.string()).optional(),
    GSI1PK: z.string(),
    GSI1SK: z.string(),
});

const tagRowSchema = z.object({
    memoryPath:     z.string(),
    layer:          z.string(),
    updatedAt:      z.iso.datetime(),
    tags:           z.set(z.string()),
    contentPreview: z.string().optional(),
});

const tagCounterSchema = z.object({
    count:  z.number().int(),
    GSI2PK: z.string().optional(),
    GSI2SK: z.string().optional(),
});

const countSchema     = memoryAccessStatsSchema.shape.accessCount;
const timestampSchema = memoryAccessStatsSchema.shape.lastAccessedAt;

/** The path the item's keys spell, or a row error when they cannot spell one. */
function pathFromKeys(keys: LegacyKeys): string {
    const parent = keys.PK.slice(DIR_PREFIX.length);
    const file = keys.SK.slice(FILE_PREFIX.length);
    if(!parent.startsWith('/')) {
        return invalidRow('memory directory key is not an absolute path');
    }
    if(file === '' || file.includes('/')) {
        return invalidRow('memory file key is not a single path segment');
    }
    return parent === '/' ? `/${file}` : `${parent}/${file}`;
}

/** A valid timestamp stored with no count, or a stored count of 0 with no timestamp. */
function decodePartial(metadata: Record<string, unknown>, validTimestamp: boolean): LegacyAccessPartial | undefined {
    const hasCount = 'accessCount' in metadata;
    const hasTimestamp = 'lastAccessed' in metadata;
    if(validTimestamp && !hasCount) {
        return 'only-last-accessed';
    }
    if(hasCount && !hasTimestamp && metadata.accessCount === 0) {
        return 'zero-count-without-last-accessed';
    }
    return undefined;
}

function decodeAccess(metadata: Record<string, unknown>): LegacyMemoryAccess {
    const count = countSchema.safeParse(metadata.accessCount);
    const timestamp = timestampSchema.safeParse(metadata.lastAccessed);
    return {
        count:          count.success ? count.data : 0,
        lastAccessedAt: timestamp.success ? timestamp.data : undefined,
        coerced:        ('accessCount' in metadata && !count.success) || ('lastAccessed' in metadata && !timestamp.success),
        partial:        decodePartial(metadata, timestamp.success),
    };
}

function readMemory(keys: LegacyKeys, value: Record<string, unknown>): LegacyMemory {
    const expectedPath = pathFromKeys(keys);
    // A legacy row may carry no metadata attribute, or a null one; the production reader reads both as {}.
    const row = memoryRowSchema.parse({ ...value, metadata: value.metadata ?? {} });
    if(row.path !== expectedPath) {
        return invalidRow('memory path differs from its keys');
    }
    // GSI1PK and GSI1SK are a derived DynamoDB index, not data, and the production reader ignores them: a row may hold
    // the earlier format or stale values. They must be strings (the schema checked that, and that they are present,
    // because the production reader skips a row without them); a difference from today's values is only reported.
    const { GSI1PK, GSI1SK } = MemoryToolKeyGenerator.createKeys(row.path, row.updatedAt);
    const { accessCount: _count, lastAccessed: _stamp, ...metadata } = row.metadata;
    return {
        path:           row.path,
        content:        row.content,
        contentType:    row.contentType,
        metadata,
        tags:           [...row.tags ?? []],
        createdAt:      row.createdAt,
        updatedAt:      row.updatedAt,
        contentPreview: row.contentPreview,
        access:         decodeAccess(row.metadata),
        staleIndexKeys: row.GSI1PK !== GSI1PK || row.GSI1SK !== GSI1SK,
    };
}

function tagFromKey(keys: LegacyKeys): string {
    const tag = keys.PK.slice(TAG_PREFIX.length);
    return tag === '' ? invalidRow('tag key has no tag') : tag;
}

function readTag(keys: LegacyKeys, value: Record<string, unknown>): undefined {
    tagFromKey(keys);
    const path = memoryPathSchema.safeParse(keys.SK.slice(PATH_PREFIX.length));
    if(!path.success) {
        return invalidRow('tag row path key is not a memory path');
    }
    const row = tagRowSchema.parse(value);
    if(row.memoryPath !== path.data) {
        return invalidRow('tag row path differs from its key');
    }
    return undefined;
}

function readTagCounter(keys: LegacyKeys, value: Record<string, unknown>): undefined {
    const tag = tagFromKey(keys);
    const row = tagCounterSchema.parse(value);
    if(row.GSI2PK !== undefined && row.GSI2PK !== TAG_COUNTS_INDEX) {
        return invalidRow('tag counter index partition is not the tag-count partition');
    }
    if(row.GSI2SK !== undefined && row.GSI2SK !== `${TAG_PREFIX}${tag}`) {
        return invalidRow('tag counter index key differs from its tag');
    }
    return undefined;
}

/**
 * Readers for the memory item and its two derived row types. TTL (epoch seconds, number): memory
 * and tag rows carry it only when the memory expires, and a tag row copies its memory's; tag
 * counters never carry one.
 */
export const memoryReaders = [
    {
        kind:    'memory',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(DIR_PREFIX) && keys.SK.startsWith(FILE_PREFIX),
        read:    readMemory,
    },
    {
        kind:    'tag',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(TAG_PREFIX) && keys.SK.startsWith(PATH_PREFIX),
        read:    readTag,
    },
    {
        kind:    'tagCounter',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(TAG_PREFIX) && keys.SK === META_COUNT_KEY,
        read:    readTagCounter,
    },
] as const;

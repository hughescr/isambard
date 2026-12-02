import { createHash } from 'node:crypto';
import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { InvariantViolationError } from '@/errors';
import { CONTENT_PREVIEW_MAX_LENGTH, epochSecondsSchema, isMemoryPath } from '@/storage';

// The decoder builds maps with Object.fromEntries, so a map's prototype is always Object.prototype. Neither
// null nor undefined reaches here (`nullish()` and `isJsonValue` filter them), and any other primitive's
// prototype is never Object.prototype.
function isMap(value: unknown): value is Record<string, unknown> {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype;
}

function isJsonValue(value: unknown): boolean {
    if(value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if(typeof value === 'number') {
        return Number.isFinite(value);
    }
    if(Array.isArray(value)) {
        return value.every(element => isJsonValue(element));
    }
    return isMap(value) && Object.values(value).every(element => isJsonValue(element));
}

// No coercion or generic DynamoDB unmarshalling: metadata's remaining values must be
// representable in SQL JSON, and memory tags must have come from a DynamoDB string set.
const memoryFields = z.strictObject({
    path:           z.string().refine(isMemoryPath, 'Invalid memory path'),
    content:        z.string().min(1).max(300_000),
    contentType:    z.enum(['text/plain', 'text/markdown', 'application/json']),
    metadata:       z.custom<Record<string, unknown>>(isMap).nullish(),
    createdAt:      z.iso.datetime(),
    updatedAt:      z.iso.datetime(),
    tags:           z.set(z.string()).optional(),
    contentPreview: z.string().optional(),
    GSI1PK:         z.string(),
    GSI1SK:         z.string(),
    TTL:            epochSecondsSchema.optional(),
});
const accessCountSchema = z.number().int().nonnegative();
const lastAccessedSchema = z.iso.datetime();

function normalizeMetadata(raw: Record<string, unknown>) {
    const { accessCount, lastAccessed, ...metadata } = raw;
    if(!isJsonValue(metadata)) {
        throw new InvariantViolationError('verify.memory', 'metadata contains a non-JSON value');
    }
    const count = accessCountSchema.safeParse(accessCount);
    const last = lastAccessedSchema.safeParse(lastAccessed);
    const changes = [
        accessCount !== undefined && !count.success ? 'accessCount -> 0' : '',
        lastAccessed !== undefined && !last.success ? 'lastAccessed -> NULL' : '',
        // The backend reads accessCount back when the count is positive or a timestamp is set: a positive
        // count alone reads back as stored, a zero count alone loses its key.
        count.data === 0 && lastAccessed === undefined ? 'zero-count-without-last-accessed' : '',
        last.success && accessCount === undefined ? 'only-last-accessed' : '',
    ];

    return {
        metadata,
        access_count:     count.success ? count.data : 0,
        last_accessed_at: last.success ? last.data : null,
        accessChange:     changes.filter(change => change !== '').join('; '),
    };
}

function readMemoryFields(source: Source): z.infer<typeof memoryFields> {
    const { PK: _pk, SK: _sk, version, GSI2PK, GSI2SK, ...fields } = source.fields;
    // Removed storage metadata is still present on older items. Validate it without projecting it.
    if((version !== undefined && typeof version !== 'number')
      || (GSI2PK !== undefined && typeof GSI2PK !== 'string')
      || (GSI2SK !== undefined && typeof GSI2SK !== 'string')) {
        throw new InvalidSource();
    }
    return memoryFields.parse(fields);
}

/** Compare a source memory and its recomputed children without the builder's mapping code. */
export function memory(source: Source): Expectation {
    const item = readMemoryFields(source);
    const previewChanged = item.contentPreview !== undefined && item.contentPreview !== item.content.slice(0, CONTENT_PREVIEW_MAX_LENGTH);
    const path = item.path;
    const lastSlash = path.lastIndexOf('/');
    const dir = path.slice(0, lastSlash) || '/';
    // A memory path starts with '/', so the split always yields the first segment second.
    const namespace = path.split('/')[1];
    if(source.PK !== `DIR#${dir}`) {
        throw new InvariantViolationError('verify.memory', 'partition key disagrees with path');
    }
    if(source.SK !== `FILE#${path.slice(lastSlash + 1)}`) {
        throw new InvariantViolationError('verify.memory', 'sort key disagrees with path');
    }
    // The two index attributes are a derived DynamoDB index, not data (the schema above required both to be strings):
    // an older or stale value is reported, never refused.
    const staleIndexKeys = item.GSI1PK !== `LAYER#${namespace}` || item.GSI1SK !== `UPDATED#${item.updatedAt}`;

    const { accessChange, ...metadataColumns } = normalizeMetadata(item.metadata ?? {});
    const rawTags = [...(item.tags ?? [])];
    const tags = new Set(rawTags.map(tag => tag.toLowerCase()));
    const tagsChanged = rawTags.some(tag => !tags.has(tag));
    return {
        rows: [
            {
                table:  'memories',
                values: {
                    path,
                    dir,
                    namespace,
                    content:      item.content,
                    content_type: item.contentType,
                    content_hash: createHash('sha256').update(`${path}\n${item.content}`).digest('hex'),
                    ...metadataColumns,
                    created_at:   item.createdAt,
                    updated_at:   item.updatedAt,
                    expires_at:   item.TTL ?? null,
                },
            },
            ...Array.from(tags, tag => ({ table: 'memory_tags', values: { tag, memory_id: path } })),
        ],
        ...(item.TTL === undefined ? {} : { expiresAt: item.TTL }),
        ...(tagsChanged ? { tagsChanged } : {}),
        ...(previewChanged ? { previewChanged } : {}),
        ...(staleIndexKeys ? { staleIndexKeys } : {}),
        ...(accessChange.length === 0 ? {} : { accessChange }),
    };
}

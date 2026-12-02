import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { z, ZodError } from 'zod';
import { epochSecondsSchema, type EpochSeconds } from '../../src/storage/expiry';
import { typedJsonItem } from './export';
import { memoryReaders } from './legacy/memory';
import { peopleReaders } from './legacy/people';
import { registryReaders } from './legacy/registries';
import { rejectionReaders } from './legacy/rejections';
import { decodeAttributes, invalidRow, LegacyRowError, type AttributeMap, type LegacyKeys } from './legacy/shared';
import { stateReaders } from './legacy/state';
import { workReaders } from './legacy/work';

const READERS = [...memoryReaders, ...peopleReaders, ...registryReaders, ...stateReaders, ...workReaders, ...rejectionReaders];
type Reader = typeof READERS[number];

export const MIGRATED_KINDS = [
    'memory', 'contact', 'allowlistPerson', 'calendar', 'discordChannel', 'sessionJournal', 'sessionResume',
    'operationalState', 'outbox', 'allowlistSaga', 'approvedAction', 'adminPing', 'bskyRejection',
] as const satisfies readonly Reader['kind'][];
export type MigratedKind = typeof MIGRATED_KINDS[number];
type DerivedKind = Exclude<Reader['kind'], MigratedKind>;
const REQUIRED_TTL = new Set<Reader['kind']>(['sessionJournal', 'outbox', 'allowlistSaga', 'approvedAction', 'adminPing', 'bskyRejection']);

export interface LegacyRowOf<Kind extends MigratedKind> {
    kind:      Kind
    keys:      LegacyKeys
    value:     ReturnType<Extract<Reader, { kind: Kind }>['read']>
    raw:       AttributeMap
    rawExpiry: AttributeValue | undefined
    expiresAt: EpochSeconds | undefined
}
export type RowsByKind = { [Kind in MigratedKind]: LegacyRowOf<Kind>[] };
export type LegacyRow = { [Kind in MigratedKind]: LegacyRowOf<Kind> }[MigratedKind];
export type StoreCounts = Record<MigratedKind, number>;
export type DerivedCounts = Record<DerivedKind, number>;

export interface RejectedRow {
    keys:   AttributeMap
    item:   AttributeMap
    reason: string
}

/** The `PERSON#ALLOWLIST` / `INDEX` row: the running program's source of truth for allowlist membership. */
export interface AllowlistIndexRow {
    keys:      LegacyKeys
    /** The stored member ids, sorted; empty when the row has no `personIds` attribute. */
    personIds: string[]
}

export interface ClassificationResult {
    rows:           RowsByKind
    counts:         StoreCounts
    derived:        DerivedCounts
    /** The decoded index row, or `undefined` when the table has none. It is also counted in `derived.allowlistIndex`. */
    allowlistIndex: AllowlistIndexRow | undefined
    rejects:        RejectedRow[]
    segmentCount:   number
}

/** A reader threw something that is neither a row problem nor a validation problem, so the tool itself has a bug. */
export class UnexpectedDecodeError extends Error {
    override readonly name = 'UnexpectedDecodeError';

    constructor(keys: AttributeMap, cause: unknown) {
        super(`Unexpected error while decoding ${JSON.stringify(typedJsonItem(keys))}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
}

type RawKeys = Partial<Pick<AttributeMap, 'PK' | 'SK'>>;

function readKeys(item: RawKeys): LegacyKeys | undefined {
    const PK = item.PK?.S;
    const SK = item.SK?.S;
    return PK && SK ? { PK, SK } : undefined;
}

export function isSegment(item: RawKeys): boolean {
    const keys = readKeys(item);
    return keys !== undefined && /^CHANNEL#\d+$/.test(keys.PK) && /^SEGMENT#\d+#\d+$/.test(keys.SK);
}

export function countStores(): StoreCounts {
    // Object.fromEntries uses all keys from MIGRATED_KINDS exactly once.
    return Object.fromEntries(MIGRATED_KINDS.map(kind => [kind, 0])) as StoreCounts;
}

function rawKeys(item: AttributeMap): AttributeMap {
    return Object.fromEntries(Object.entries(item).filter(([key]) => key === 'PK' || key === 'SK'));
}

function rejectReason(error: unknown, kind: Reader['kind'], keys: AttributeMap): string {
    if(error instanceof LegacyRowError) {
        return error.message;
    }
    if(error instanceof ZodError) {
        // No field values: the original row belongs only in files opened with mode 0600.
        const fields = error.issues.map(issue => `${issue.path.join('.')} (${issue.code})`);
        return `Invalid ${kind} fields: ${fields.join(', ')}`;
    }
    throw new UnexpectedDecodeError(keys, error);
}

/** No defaulting of a malformed/missing physical TTL; DynamoDB epoch seconds are integral. */
function readExpiry(value: Record<string, unknown>, kind: Reader['kind']): EpochSeconds | undefined {
    const requiresTtl = REQUIRED_TTL.has(kind);
    if(value.TTL === undefined) {
        return requiresTtl ? invalidRow('Missing required TTL') : undefined;
    }
    if(!requiresTtl && kind !== 'memory' && kind !== 'tag') {
        return invalidRow(`Unexpected TTL for ${kind}`);
    }
    const parsed = epochSecondsSchema.safeParse(value.TTL);
    return parsed.success ? parsed.data : invalidRow('Invalid TTL: expected nonnegative epoch seconds');
}

const jsonValue = z.json();

function requirePortableJson(row: LegacyRow): void {
    if(row.kind === 'memory' && !jsonValue.safeParse(row.value.metadata).success) {
        invalidRow('Memory metadata contains a value not representable in JSON');
    }
    if(row.kind === 'approvedAction' && !jsonValue.safeParse(row.value.params).success) {
        invalidRow('Approved action params contain a value not representable in JSON');
    }
}

function decodeRow(reader: Reader, keys: LegacyKeys, item: AttributeMap): LegacyRow | DerivedKind | AllowlistIndexRow {
    const value = decodeAttributes(item);
    const expiresAt = readExpiry(value, reader.kind);
    const decoded = reader.read(keys, value);
    if(decoded === undefined) {
        // Only derived readers return undefined. Their validated data is deliberately discarded.
        return reader.kind as DerivedKind;
    }
    if(Array.isArray(decoded)) {
        // Only the allowlist index reader returns an array: its member ids.
        return { keys, personIds: decoded };
    }
    // Each reader's read result corresponds to its own literal kind in the discriminated union.
    return { kind: reader.kind, keys, value: decoded, raw: item, rawExpiry: item.TTL, expiresAt } as LegacyRow;
}

/** The scan export includes rejects, while this typed seam never hands them to the builder. */
export function classify(items: readonly AttributeMap[]): ClassificationResult {
    const rows: LegacyRow[] = [];
    const result: Omit<ClassificationResult, 'rows'> = {
        counts:         countStores(),
        derived:        { tag: 0, tagCounter: 0, contactLookup: 0, allowlistIndex: 0 },
        allowlistIndex: undefined,
        rejects:        [],
        segmentCount:   0,
    };
    for(const item of items) {
        if(isSegment(item)) {
            result.segmentCount++;
            continue;
        }
        const keys = readKeys(item);
        if(keys === undefined) {
            result.rejects.push({ keys: rawKeys(item), item, reason: 'Expected nonempty string PK and SK' });
            continue;
        }
        const reader = READERS.find(candidate => candidate.matches(keys));
        if(reader === undefined) {
            result.rejects.push({ keys: rawKeys(item), item, reason: 'Unknown item type' });
            continue;
        }
        try {
            const row = decodeRow(reader, keys, item);
            if(typeof row === 'string') {
                result.derived[row]++;
            } else if('kind' in row) {
                requirePortableJson(row);
                rows.push(row);
                result.counts[row.kind]++;
            } else {
                result.derived.allowlistIndex++;
                result.allowlistIndex = row;
            }
        } catch (error) {
            result.rejects.push({ keys: rawKeys(item), item, reason: rejectReason(error, reader.kind, rawKeys(item)) });
        }
    }
    const groups = Map.groupBy(rows, row => row.kind);
    // Each key gets only the matching union members; empty stores also get a list.
    const byKind = Object.fromEntries(MIGRATED_KINDS.map(kind => [kind, groups.get(kind) ?? []])) as RowsByKind;
    return { ...result, rows: byKind };
}

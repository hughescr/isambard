import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { MemoryNormalizations } from '../builder/memory';
import type { LiveRows } from '../cutoff';
import { compareText, decodeAttributes, invalidRow, type AttributeMap, type LegacyKeys } from '../legacy/shared';
import { printable } from '../verify/report';
import { bskyDmCheckpointSchema, bskyFeedCheckpointSchema, bskyNotificationCheckpointSchema } from '@/integrations/bsky/checkpoint/types';
import { discordChannelCheckpointSchema } from '@/integrations/discord/inbox/types';
import {
    contactIdentifierKey, CONTENT_PREVIEW_MAX_LENGTH, type Contact, type MemoryToolItemData,
    type OperationalStateKey, type OperationalStateSchema
} from '@/storage';
import { SqliteContactBackend } from '@/storage/contacts/sqlite-backend';
import { SqliteMemoryToolBackend } from '@/storage/memory-tool/sqlite-backend';
import { decodeOperationalState } from '@/storage/operational-state/decode';
import { SqliteOperationalStateBackend } from '@/storage/operational-state/sqlite-backend';

type Store = 'memory' | 'contact' | 'operationalState';
type ReadKind = Store | 'contactIdentifier';
type MemoryRow = LiveRows['memory'][number];

interface ReadCounts {
    read:    number
    matched: number
}

export interface ReadBackDifference {
    readonly store:    Store
    readonly keys:     LegacyKeys
    readonly field:    string
    readonly expected: unknown
    readonly found:    unknown
}

export interface ReadBackResult {
    readonly counts:          Readonly<Record<ReadKind, ReadCounts>>
    readonly differences:     readonly ReadBackDifference[]
    readonly differenceCount: number
    readonly passed:          boolean
}

/** Unbounded total, but only the first 100 differences are retained, with values already redacted. */
class ReadBackReport {
    readonly counts: Record<ReadKind, ReadCounts> = {
        memory:            { read: 0, matched: 0 },
        contact:           { read: 0, matched: 0 },
        contactIdentifier: { read: 0, matched: 0 },
        operationalState:  { read: 0, matched: 0 },
    };

    readonly differences: ReadBackDifference[] = [];

    differenceCount = 0;

    check(kind: ReadKind, keys: LegacyKeys, compare: (compareField: CompareField) => void): void {
        const before = this.differenceCount;
        const store = kind === 'contactIdentifier' ? 'contact' : kind;
        this.counts[kind].read++;
        compare((field, expected, found) => {
            if(!isDeepStrictEqual(expected, found)) {
                this.differenceCount++;
                if(this.differences.length < 100) {
                    this.differences.push({ store, keys, field, expected: printable(expected), found: printable(found) });
                }
            }
        });
        if(this.differenceCount === before) {
            this.counts[kind].matched++;
        }
    }
}

type CompareField = (field: string, expected: unknown, found: unknown) => void;

const memoryFields = ['path', 'content', 'contentType', 'createdAt', 'updatedAt', 'contentPreview', 'metadata'] as const;
const contactFields = ['personId', 'displayName', 'createdAt', 'updatedAt', 'identifiers', 'notes', '_internal'] as const;

function keyString({ PK, SK }: LegacyKeys): string {
    return JSON.stringify([PK, SK]);
}

function normalisationKeys({ tagCaseChanges, accessStats, previewChanges }: MemoryNormalizations) {
    return {
        tags:    new Set(tagCaseChanges.map(keys => keyString(keys))),
        access:  new Set(accessStats.map(({ keys }) => keyString(keys))),
        preview: new Set(previewChanges.map(keys => keyString(keys))),
    };
}

/** The stored metadata as it was, `accessCount` and `lastAccessed` included; every other key already equals the migrated metadata's. */
function originalMetadata({ metadata }: Partial<AttributeMap>): Record<string, unknown> {
    return decodeAttributes(metadata?.M ?? {});
}

function normalisedAccess({ count, lastAccessedAt }: MemoryRow['value']['access']): Record<string, unknown> {
    if(lastAccessedAt !== undefined) {
        return { accessCount: count, lastAccessed: lastAccessedAt };
    }
    return count > 0 ? { accessCount: count } : {};
}

function compareMemory(row: MemoryRow, found: MemoryToolItemData | undefined, allowed: ReturnType<typeof normalisationKeys>, compare: CompareField): void {
    const { value } = row;
    if(found === undefined) {
        compare('item', true, undefined);
        return;
    }
    const key = keyString(row.keys);
    const access = allowed.access.has(key) ? normalisedAccess(value.access) : originalMetadata(row.raw);
    const expected = {
        ...value,
        contentPreview: allowed.preview.has(key) ? value.content.slice(0, CONTENT_PREVIEW_MAX_LENGTH) : value.contentPreview,
        metadata:       { ...value.metadata, ...access },
    };
    for(const field of memoryFields) {
        compare(field, expected[field], found[field]);
    }
    const tags = allowed.tags.has(key) ? [...new Set(value.tags.map(tag => tag.toLowerCase()))] : value.tags;
    compare('tags', tags.length === 0 ? undefined : tags.toSorted(compareText), found.tags === undefined ? undefined : [...found.tags].toSorted(compareText));
    // `get` checks expiry at T0 but doesn't expose the column. The independent SQL verifier
    // checked its exact value (including absence), as well as the generated index columns.
}

function compareContact(expected: Contact, found: Contact | undefined, compare: CompareField, prefix: string): void {
    if(found === undefined) {
        compare(`${prefix}item`, true, undefined);
        return;
    }
    for(const field of contactFields) {
        compare(`${prefix}${field}`, expected[field], found[field]);
    }
}

/** Build the expected complete result sets from the migrated profiles, not the legacy lookup rows. */
function expectedLookups(rows: LiveRows['contact']): ReadonlyMap<string, Contact[]> {
    const groups = new Map<string, Contact[]>();
    for(const { value } of rows.toSorted((a, b) => compareText(a.value.personId, b.value.personId))) {
        const keys = new Set(value.identifiers.map(id => contactIdentifierKey(id.platform, id.value)));
        for(const key of keys) {
            const group = groups.get(key);
            if(group === undefined) {
                groups.set(key, [value]);
            } else {
                group.push(value);
            }
        }
    }
    return groups;
}

async function readContacts(db: Database, rows: LiveRows['contact'], report: ReadBackReport): Promise<void> {
    const backend = new SqliteContactBackend(db);
    const lookups = expectedLookups(rows);
    await Promise.all(rows.map(async ({ keys, value }) => {
        const found = await backend.getContact(value.personId);
        report.check('contact', keys, compare => compareContact(value, found, compare, ''));
        await Promise.all(value.identifiers.map(async ({ platform, value: identifier }, position) => {
            const resolved = await backend.resolveIdentifier(platform, identifier);
            // The groups above contain every identifier on every row, including this one.
            const expected = lookups.get(contactIdentifierKey(platform, identifier))!;
            report.check('contactIdentifier', keys, (compare) => {
                const prefix = `resolveIdentifier[${position}]`;
                compare(`${prefix}.personIds`, expected.map(contact => contact.personId), resolved.map(contact => contact.personId));
                for(const [index, contact] of expected.entries()) {
                    compareContact(contact, resolved[index], compare, `${prefix}[${index}].`);
                }
            });
        }));
    }));
}

/** Known integration keys use the caller's schema; legacy-only keys can still be checked as JSON. */
function stateSchema({ owner, name }: OperationalStateKey): OperationalStateSchema<unknown> {
    if(owner === 'discord' && /^channels\/[^/]+\/checkpoint$/.test(name)) {
        return discordChannelCheckpointSchema;
    }
    if(owner === 'bsky') {
        if(name === 'notifications/checkpoint') {
            return bskyNotificationCheckpointSchema;
        }
        if(name === 'dm/checkpoint') {
            return bskyDmCheckpointSchema;
        }
        if(/^feeds\/[^/]+\/checkpoint$/.test(name)) {
            return bskyFeedCheckpointSchema;
        }
    }
    return z.unknown();
}

async function readOperationalState(db: Database, rows: LiveRows['operationalState'], now: () => Date, report: ReadBackReport): Promise<void> {
    const backend = new SqliteOperationalStateBackend(db, now);
    await Promise.all(rows.map(async ({ keys, value: { owner, name, content } }) => {
        if(owner !== 'discord' && owner !== 'bsky') {
            return invalidRow('unknown operational-state owner in backend read-back');
        }
        const key = { owner, name } satisfies OperationalStateKey;
        const schema = stateSchema(key);
        const expected = decodeOperationalState(content, schema);
        const found = await backend.read(key, schema);
        report.check('operationalState', keys, (compare) => {
            compare('status', expected.status, found.status);
            compare('value', expected.value, found.value);
            compare('reason', expected.status === 'invalid' ? expected.reason : undefined, found.status === 'invalid' ? found.reason : undefined);
        });
        // Neither store's read returns the original JSON text (including invalid JSON). The
        // independent SQL verifier checked that verbatim even for rows the reader reports invalid.
    }));
}

/** Read every live key on the same read-only connection, after independent verification passed. */
export async function readBack(db: Database, live: LiveRows, cutoffMs: number, normalisations: MemoryNormalizations): Promise<ReadBackResult> {
    const cutoff = new Date(cutoffMs);
    const now = () => cutoff;
    const backend = new SqliteMemoryToolBackend(db, { now });
    const report = new ReadBackReport();
    const allowed = normalisationKeys(normalisations);
    const batchSize = 128;
    // Stryker disable next-line EqualityOperator: one extra iteration slices past the end and awaits Promise.all([]), which changes nothing observable.
    for(let start = 0; start < live.memory.length; start += batchSize) {
        // eslint-disable-next-line no-await-in-loop -- bound the number of result objects in flight; local SQLite lookups have no I/O waits
        await Promise.all(live.memory.slice(start, start + batchSize).map(async (row) => {
            const found = await backend.get(row.value.path);
            report.check('memory', row.keys, compare => compareMemory(row, found, allowed, compare));
        }));
    }
    await readContacts(db, live.contact, report);
    await readOperationalState(db, live.operationalState, now, report);
    const { counts, differences, differenceCount } = report;
    return { counts, differences, differenceCount, passed: differenceCount === 0 };
}

export function formatReadBackResult(result: ReadBackResult): string[] {
    return [
        'Backend read-back at T0 (reads, matched):',
        ...Object.entries(result.counts).map(([store, { read, matched }]) => `  ${store}: read ${read}, matched ${matched}`),
        `Read-back differences: ${result.differenceCount} (${result.differences.length} listed; text values appear only as byte length and SHA-256 prefix)`,
        ...result.differences.map(difference => `  ${JSON.stringify(difference)}`),
    ];
}

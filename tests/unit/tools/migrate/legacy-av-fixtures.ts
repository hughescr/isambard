/**
 * Fake typed DynamoDB attribute-value fixtures for the legacy readers' tests. A fixture is built
 * from plain JS, marshalled to the wire's typed form here, then decoded by the shared strict
 * decoder and split into keys and value, so a reader test sees exactly what the migration tool
 * hands a reader.
 */
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { decodeAttributes, type LegacyKeys } from '../../../../tools/migrate/legacy/shared';

/** Marshals plain JS into one typed attribute value. */
export function toAttributeValue(value: unknown): AttributeValue {
    if(typeof value === 'string') {
        return { S: value };
    }
    if(typeof value === 'number') {
        return { N: String(value) };
    }
    if(typeof value === 'boolean') {
        return { BOOL: value };
    }
    if(value === null) {
        return { NULL: true };
    }
    if(Array.isArray(value)) {
        return { L: value.map(member => toAttributeValue(member)) };
    }
    if(typeof value === 'object') {
        return { M: toAttributeMap(value as Record<string, unknown>) };
    }
    throw new TypeError(`cannot marshal ${typeof value}`);
}

/** Marshals a record; `undefined` members are omitted, as the DynamoDB client omits them. */
function toAttributeMap(record: Record<string, unknown>): Record<string, AttributeValue> {
    return Object.fromEntries(Object.entries(record).filter(([, member]) => member !== undefined).map(([name, member]) => [name, toAttributeValue(member)]));
}

/** One legacy table row as a reader receives it: `keys` is `{ PK, SK }`, `value` every other decoded attribute. */
export interface LegacyRowFixture {
    readonly keys:  LegacyKeys
    readonly value: Record<string, unknown>
}

/** Builds a row through the typed-AV round trip. `attributes` must not include PK or SK. */
export function legacyRow(keys: LegacyKeys, attributes: Record<string, unknown>): LegacyRowFixture {
    return { keys: { PK: keys.PK, SK: keys.SK }, value: decodeAttributes({ PK: { S: keys.PK }, SK: { S: keys.SK }, ...toAttributeMap(attributes) }) };
}

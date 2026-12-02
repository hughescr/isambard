import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export type AttributeMap = Record<string, AttributeValue>;

export interface LegacyKeys {
    PK: string
    SK: string
}

export class LegacyRowError extends Error {
    override readonly name = 'LegacyRowError';
}

export function invalidRow(reason: string): never {
    throw new LegacyRowError(reason);
}

/** Code-unit order, so a sorted id list never depends on the machine's locale. */
export function compareText(left: string, right: string): number {
    return Number(left > right) - Number(left < right);
}

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

function decimalParts(text: string): { coefficient: bigint, exponent: number } {
    const parts = DECIMAL.exec(text);
    if(parts === null) {
        return invalidRow('Invalid DynamoDB number');
    }
    const fraction = parts.at(3) ?? '';
    const digits = `${parts[2]}${fraction}`;
    let end = digits.length;
    while(digits.at(end - 1) === '0' && end > 1) {
        end--;
    }
    const coefficient = BigInt(`${parts[1]}${digits.slice(0, end)}`);
    const exponent = Number(parts.at(4) ?? 0) - fraction.length + digits.length - end;
    return { coefficient, exponent };
}

function decodeNumber(text: string): number | bigint {
    const original = decimalParts(text);
    const value = Number(text);
    if(!Number.isFinite(value)) {
        return invalidRow('DynamoDB number is outside the JavaScript finite range');
    }
    if(original.coefficient === 0n) {
        return 0;
    }
    if(original.exponent >= 0 && !Number.isSafeInteger(value)) {
        return original.coefficient * 10n ** BigInt(original.exponent);
    }
    const roundTrip = decimalParts(String(value));
    // Both are normalized (no trailing zeros) and the double is within an ulp of the text, so equal digits imply an equal scale.
    if(roundTrip.coefficient !== original.coefficient) {
        return invalidRow('DynamoDB decimal cannot round-trip as a JavaScript number');
    }
    return value;
}

function decodeMap(item: AttributeMap): Record<string, unknown> {
    return Object.fromEntries(Object.entries(item).map(([name, value]) => [name, decodeAttribute(value)]));
}

function decodeAttribute(value: AttributeValue): unknown {
    if(value.S !== undefined) {
        return value.S;
    }
    if(value.N !== undefined) {
        return decodeNumber(value.N);
    }
    if(value.BOOL !== undefined) {
        return value.BOOL;
    }
    if(value.NULL === true) {
        return null;
    }
    if(value.M !== undefined) {
        return decodeMap(value.M);
    }
    if(value.L !== undefined) {
        return value.L.map(decodeAttribute);
    }
    if(value.SS !== undefined) {
        return new Set(value.SS);
    }
    if(value.NS !== undefined) {
        return new Set(value.NS.map(decodeNumber));
    }
    if(value.BS !== undefined) {
        return new Set(value.BS);
    }
    if(value.B !== undefined) {
        return value.B;
    }
    return invalidRow('Unsupported DynamoDB attribute');
}

/** Decode data for domain schemas; keep the raw item separately for the export and verifier. */
export function decodeAttributes({ PK: _pk, SK: _sk, ...attributes }: AttributeMap): Record<string, unknown> {
    return decodeMap(attributes);
}

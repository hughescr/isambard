import { Buffer } from 'node:buffer';
import { InvalidSource, type Keys, type Source } from './model';

function record(value: unknown): Record<string, unknown> {
    if(typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new InvalidSource();
    }
    return value as Record<string, unknown>;
}

function text(value: unknown): string {
    if(typeof value !== 'string') {
        throw new InvalidSource();
    }
    return value;
}

// Compare decimal spellings, not floating-point equality: a rounded input must not pass C5.
function decimalParts(raw: string): string {
    const match = /^(?<sign>-?)(?<whole>\d+)(?:\.(?<fraction>\d+))?(?:e(?<exponent>[+-]?\d+))?$/iu.exec(raw);
    if(!match?.groups) {
        throw new InvalidSource();
    }
    const { sign, whole, fraction = '', exponent } = match.groups;
    const digits = `${whole}${fraction}`.replace(/^0+/u, '');
    if(!digits) {
        // Every spelling of zero compares equal, whatever its sign or exponent.
        return digits;
    }
    // The significant digits plus the position of the decimal point identify the value, however it is spelled.
    return `${sign}${digits.replace(/(?<=[1-9])0+$/u, '')}e${Number(exponent || 0) - fraction.length + digits.length}`;
}

function decimal(value: unknown): number {
    const raw = text(value);
    const n = Number(raw);
    if(!Number.isFinite(n) || decimalParts(raw) !== decimalParts(String(n))) {
        throw new InvalidSource();
    }
    // The stored SQLite values and serialized JSON metadata represent negative zero as zero.
    return n === 0 ? 0 : n;
}

function bytes(value: unknown): Uint8Array {
    const raw = text(value);
    const decoded = Buffer.from(raw, 'base64');
    if(decoded.toString('base64') !== raw) {
        throw new InvalidSource();
    }
    return new Uint8Array(decoded);
}

function list(value: unknown): unknown[] {
    if(!Array.isArray(value)) {
        throw new InvalidSource();
    }
    return value;
}

function set<T>(value: unknown, decode: (entry: unknown) => T): Set<T> {
    const entries = list(value).map(entry => decode(entry));
    const distinct = new Set(entries.map(entry => JSON.stringify(entry)));
    if(distinct.size === 0 || distinct.size !== entries.length) {
        throw new InvalidSource();
    }
    return new Set(entries);
}

function map(value: unknown): Record<string, unknown> {
    return Object.fromEntries(Object.entries(record(value)).map(([name, attribute]) => [name, decodeAttribute(attribute)]));
}

function decodeAttribute(attribute: unknown): unknown {
    const entries = Object.entries(record(attribute));
    if(entries.length !== 1) {
        throw new InvalidSource();
    }
    const [tag, value] = entries[0];
    switch(tag) {
        case 'S': { return text(value); }
        case 'N': { return decimal(value); }
        case 'M': { return map(value); }
        case 'L': { return list(value).map(entry => decodeAttribute(entry)); }
        case 'SS': { return set(value, text); }
        case 'NS': { return set(value, decimal); }
        case 'BS': { return set(value, bytes); }
        case 'B': { return bytes(value); }
        case 'BOOL': {
            if(typeof value === 'boolean') {
                return value;
            }
            break;
        }
        case 'NULL': {
            if(value === true) {
                return null;
            }
            break;
        }
    }
    throw new InvalidSource();
}

/** Read the keys first so an outbox row can be reported without decoding its payload. */
export function readExportLine(line: string): { keys: Keys, decode: () => Source } {
    let parsed: unknown;
    try {
        parsed = JSON.parse(line);
    } catch{
        // Unparseable text leaves `parsed` undefined, which `record` rejects as an invalid source.
    }
    const attributes = record(parsed);
    const PK = text(decodeAttribute(attributes.PK));
    const SK = text(decodeAttribute(attributes.SK));
    if(!PK || !SK) {
        throw new InvalidSource();
    }
    return { keys: { PK, SK }, decode: () => ({ PK, SK, fields: map(attributes) }) };
}

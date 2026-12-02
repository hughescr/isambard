import { Buffer } from 'node:buffer';
import nodePath from 'node:path';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { rejectedPath } from './args';
import type { AttributeMap } from './legacy/shared';

export interface ExportFile {
    write: (text: string) => Promise<void>
    close: () => Promise<void>
}

export interface ExportFileSystem {
    open:            (path: string, flags: 'wx', mode: number) => Promise<ExportFile>
    /** Creates the directory and any missing parents with mode 0700; an existing directory is not an error. */
    ensureDirectory: (directory: string) => void
}

interface ExportFiles {
    exported: ExportFile
    rejected: ExportFile
}

/**
 * The only file abstraction supported is an exclusive create. Neither failure nor success unlinks.
 * The export and rejects files share one directory, created first when missing, as the output
 * database's directory is.
 */
export async function withExportFiles<Result>(
    path: string,
    files: ExportFileSystem,
    action: (handles: ExportFiles) => Promise<Result>
): Promise<Result> {
    files.ensureDirectory(nodePath.dirname(path));
    const exported = await files.open(path, 'wx', 0o600);
    try {
        const rejected = await files.open(rejectedPath(path), 'wx', 0o600);
        try {
            return await action({ exported, rejected });
        } finally {
            await rejected.close();
        }
    } finally {
        await exported.close();
    }
}

function base64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function typedJsonAttribute(value: AttributeValue): unknown {
    if(value.B !== undefined) {
        return { B: base64(value.B) };
    }
    if(value.BS !== undefined) {
        return { BS: value.BS.map(base64) };
    }
    if(value.M !== undefined) {
        return { M: typedJsonItem(value.M) };
    }
    if(value.L !== undefined) {
        return { L: value.L.map(typedJsonAttribute) };
    }
    return value;
}

/** DynamoDB wire JSON: number strings are unchanged and B/BS are base64, including inside M/L. */
export function typedJsonItem(item: AttributeMap): Record<string, unknown> {
    return Object.fromEntries(Object.entries(item).map(([name, value]) => [name, typedJsonAttribute(value)]));
}

export function encodeTypedItem(item: AttributeMap): string {
    return JSON.stringify(typedJsonItem(item));
}

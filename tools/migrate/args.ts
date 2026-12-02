import path from 'node:path';

const REQUIRED = ['--table', '--region', '--out', '--export', '--read-units-per-second'] as const;
type RequiredFlag = typeof REQUIRED[number];

export class ArgumentError extends Error {
    override readonly name = 'ArgumentError';
}

export interface MigrationArgs {
    table:              string
    region:             string
    outPath:            string
    exportPath:         string
    readUnitsPerSecond: number
    consistent:         boolean
}

export function rejectedPath(exportPath: string): string {
    return `${exportPath}.rejects.jsonl`;
}

export function parseArgs(argv: readonly string[], exists: (path: string) => boolean): MigrationArgs {
    const values = new Map<string, string>();
    let consistent = false;
    const tokens = argv.values();
    for(const flag of tokens) {
        if(flag === '--consistent') {
            if(consistent) {
                throw new ArgumentError(`Duplicate option ${flag}`);
            }
            consistent = true;
            continue;
        }
        if(!REQUIRED.some(option => option === flag)) {
            throw new ArgumentError(`Unknown option ${flag}`);
        }
        const { value } = tokens.next();
        if(value === undefined || value.startsWith('--') || value.trim() === '') {
            throw new ArgumentError(`Missing value for ${flag}`);
        }
        if(values.has(flag)) {
            throw new ArgumentError(`Duplicate option ${flag}`);
        }
        values.set(flag, value);
    }
    const required = (flag: RequiredFlag): string => {
        const value = values.get(flag);
        if(value === undefined) {
            throw new ArgumentError(`Missing required option ${flag}`);
        }
        return value;
    };
    const table = required('--table');
    const region = required('--region');
    const outPath = required('--out');
    const exportPath = required('--export');
    const readUnitsPerSecond = Number(required('--read-units-per-second'));
    const delayMsPerUnit = 1000 / readUnitsPerSecond;
    if(!Number.isFinite(delayMsPerUnit) || delayMsPerUnit <= 0) {
        throw new ArgumentError('--read-units-per-second must be a finite positive rate with a representable delay');
    }
    const paths = [outPath, exportPath, rejectedPath(exportPath)];
    if(new Set(paths.map(destination => path.resolve(destination))).size !== paths.length) {
        throw new ArgumentError('The output, export, and rejects paths must be distinct');
    }
    for(const destination of paths) {
        if(exists(destination)) {
            throw new ArgumentError(`Path already exists: ${destination}`);
        }
    }
    return { table, region, outPath, exportPath, readUnitsPerSecond, consistent };
}

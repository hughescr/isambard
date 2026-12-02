import path from 'node:path';

const REQUIRED = ['--table', '--region', '--out', '--export', '--read-units-per-second'] as const;
type RequiredFlag = typeof REQUIRED[number];
/** The files SQLite keeps beside a database in its rollback and WAL modes. */
const SIDE_FILE_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const MIN_READ_UNITS_PER_SECOND = 0.1;
const MAX_READ_UNITS_PER_SECOND = 10_000;

export class ArgumentError extends Error {
    override readonly name = 'ArgumentError';
}

export interface MigrationArgs {
    table:              string
    region:             string
    /** Absolute. */
    outPath:            string
    /** Absolute; the rejects file is {@link rejectedPath} of it. */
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
    const rawOut = required('--out');
    // SQLite opens ':memory:' in memory and treats a 'file:' name as a URI, so neither would create the file the report names.
    if(rawOut === ':memory:' || rawOut.toLowerCase().startsWith('file:')) {
        throw new ArgumentError("--out must be a plain filesystem path, not ':memory:' or a file: URI");
    }
    // From here on every path is absolute: the checks and the opens see the same file whatever the working directory does.
    const outPath = path.resolve(rawOut);
    const exportPath = path.resolve(required('--export'));
    const readUnitsPerSecond = Number(required('--read-units-per-second'));
    // A page is at most 1 MB, about 256 read units, so at 0.1 units per second its delay is under 3 million ms, far inside what a timer holds; NaN fails both comparisons.
    if(!(readUnitsPerSecond >= MIN_READ_UNITS_PER_SECOND && readUnitsPerSecond <= MAX_READ_UNITS_PER_SECOND)) {
        throw new ArgumentError('--read-units-per-second must be a number from 0.1 to 10000 read units per second');
    }
    checkDestinations(outPath, exportPath, exists);
    return { table, region, outPath, exportPath, readUnitsPerSecond, consistent };
}

/** The three destinations are distinct, none is a side file of the database, and none exists, nor does a side file of the database. */
function checkDestinations(outPath: string, exportPath: string, exists: (path: string) => boolean): void {
    const paths = [outPath, exportPath, rejectedPath(exportPath)];
    if(new Set(paths).size !== paths.length) {
        throw new ArgumentError('The output, export, and rejects paths must be distinct');
    }
    // The rejects path always ends in '.rejects.jsonl', so only the export path can collide with a side file.
    const sideFiles = SIDE_FILE_SUFFIXES.map(suffix => `${outPath}${suffix}`);
    if(sideFiles.includes(exportPath)) {
        throw new ArgumentError(`The export and rejects paths must not be SQLite side files of --out: ${exportPath}`);
    }
    for(const destination of [...paths, ...sideFiles]) {
        if(exists(destination)) {
            throw new ArgumentError(`Path already exists: ${destination}`);
        }
    }
}

/** Explicitly initializes new SQLite storage; the application itself never creates a missing database. */
import type { Database } from 'bun:sqlite';
import path from 'node:path';
import { readerString } from '@/errors';
import { MEMORY_DATABASE_PATH } from '@/storage';

class UsageError extends Error {
    override readonly name = 'UsageError';
}

export interface StorageInitDeps {
    readonly loadStorageDbPath:   () => string
    readonly exists:              (file: string) => boolean
    readonly selectSqliteLibrary: () => void
    readonly openDatabase:        (file: string, options: { exclusive: true, onFileReserved: () => void }) => Pick<Database, 'close'>
    readonly removeFile:          (file: string) => void
    readonly log:                 (line: string) => void
}

const USAGE = 'Usage: bun tools/storage-init.ts [<database-file>]';
const EXIT_INITIALIZED = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

/** The explicit file, made absolute once so every check, the open and the report name the same file. */
function parseFile(argv: readonly string[]): string | undefined {
    if(argv.length === 0) {
        return undefined;
    }
    const [file] = argv;
    if(argv.length > 1 || file === '' || file.startsWith('-')) {
        throw new UsageError(USAGE);
    }
    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither would create the file the success line names.
    if(file === MEMORY_DATABASE_PATH || file.toLowerCase().startsWith('file:')) {
        throw new UsageError(`The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`);
    }
    return path.resolve(file);
}

function occupiedMessage(file: string): string {
    return `Refusing to initialize SQLite storage: ${file} already exists. For a reset, move the old file and any side files away first.`;
}

/** Exit 0 only after an exclusively created database has been closed; exit 2 on bad usage. */
export function run(argv: readonly string[], deps: StorageInitDeps): number {
    let file: string | undefined;
    try {
        file = parseFile(argv);
    } catch (error) {
        deps.log(String(error));
        return EXIT_USAGE;
    }

    let reservedFile: string | undefined;
    try {
        // Stryker disable next-line llm: parseFile returns undefined or path.resolve of a non-empty argument, which is never the empty string, so `||=` and `??=` assign for exactly the same values.
        file ??= deps.loadStorageDbPath();
        const target = file;
        for(const candidate of [target, `${target}-wal`, `${target}-shm`, `${target}-journal`]) {
            if(deps.exists(candidate)) {
                deps.log(occupiedMessage(candidate));
                return EXIT_FAILED;
            }
        }
        deps.selectSqliteLibrary();
        deps.openDatabase(target, {
            exclusive:      true,
            onFileReserved: () => { reservedFile = target; },
        }).close();
    } catch (error) {
        if(reservedFile !== undefined) {
            for(const candidate of [`${reservedFile}-wal`, `${reservedFile}-shm`, `${reservedFile}-journal`, reservedFile]) {
                try {
                    deps.removeFile(candidate);
                } catch (cleanupError) {
                    deps.log(`Storage initialization cleanup failed for ${candidate}: ${String(cleanupError)}`);
                }
            }
        } else if(file !== undefined && (error as NodeJS.ErrnoException).code === 'EEXIST') {
            deps.log(occupiedMessage(file));
            return EXIT_FAILED;
        }
        deps.log(`Storage initialization failed: ${readerString(error)}`);
        return EXIT_FAILED;
    }
    deps.log(`Initialized SQLite storage at ${file}`);
    return EXIT_INITIALIZED;
}

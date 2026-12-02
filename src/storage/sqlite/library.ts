/**
 * The one SQLite library selection for the process (#155, design §6).
 *
 * `Database.setCustomSQLite` is process-wide and only works before the first `Database` is
 * constructed, so this runs once, first: at startup in the program, and in `tests/setup.ts` (the
 * test preload) for the test process. Rules:
 * - Homebrew's libsqlite3 (which allows loading extensions such as sqlite-vec) is selected when its
 *   file exists.
 * - When no Homebrew library file exists the selector is not called at all, and Bun's bundled
 *   SQLite stays in use.
 * - A failed selection leaves Bun unable to open any database, so after one the macOS system
 *   library is selected explicitly.
 *
 * Every SQLite build involved reads and writes the same file format, so the outcome only decides
 * whether the vector extension can be loaded.
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

/** Homebrew's libsqlite3, Apple Silicon first, then Intel. */
export const HOMEBREW_SQLITE_PATHS: readonly string[] = [
    '/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib',
    '/usr/local/opt/sqlite3/lib/libsqlite3.dylib',
];

/** The macOS system library, selected after a failed Homebrew selection. */
export const MACOS_SYSTEM_SQLITE_PATH = '/usr/lib/libsqlite3.dylib';

/** Homebrew's library was selected. */
export interface HomebrewSqliteSelection {
    readonly outcome: 'homebrew'
    readonly path:    string
}

/** No Homebrew library exists, so the selector was not called: Bun's bundled SQLite. */
export interface DefaultSqliteSelection {
    readonly outcome: 'default'
}

/** Selecting Homebrew's library failed, so the macOS system library was selected. */
export interface SystemFallbackSqliteSelection {
    readonly outcome:       'system-fallback'
    readonly attemptedPath: string
    readonly error:         unknown
}

/** Which library the process uses, and why. */
export type SqliteLibrarySelection = HomebrewSqliteSelection | DefaultSqliteSelection | SystemFallbackSqliteSelection;

export type SqliteLibraryOutcome = SqliteLibrarySelection['outcome'];

/** Injected so every outcome is testable without touching the real process-wide selection. */
export interface SqliteLibraryDeps {
    /** Holds the first selection, which every later call reports. */
    readonly state:           { selection: SqliteLibrarySelection | undefined }
    readonly candidates:      readonly string[]
    readonly exists:          (path: string) => boolean
    readonly setCustomSQLite: (path: string) => boolean
}

const processSelectionState: SqliteLibraryDeps['state'] = { selection: undefined };

/** The real dependencies: the process-wide state, the Homebrew paths, the file system and Bun. */
export function defaultSqliteLibraryDeps(): SqliteLibraryDeps {
    return {
        state:           processSelectionState,
        candidates:      HOMEBREW_SQLITE_PATHS,
        exists:          existsSync,
        setCustomSQLite: path => Database.setCustomSQLite(path),
    };
}

function select(deps: SqliteLibraryDeps): SqliteLibrarySelection {
    const path = deps.candidates.find(candidate => deps.exists(candidate));
    if(path === undefined) {
        return { outcome: 'default' };
    }
    try {
        deps.setCustomSQLite(path);
        return { outcome: 'homebrew', path };
    } catch (error) {
        deps.setCustomSQLite(MACOS_SYSTEM_SQLITE_PATH);
        return { outcome: 'system-fallback', attemptedPath: path, error };
    }
}

/**
 * Selects the SQLite library for the process, once. Idempotent: later calls return the first
 * selection without selecting again. A failure of the system-library fallback propagates, since no
 * database could be opened after it.
 */
export function selectSqliteLibrary(deps: SqliteLibraryDeps = defaultSqliteLibraryDeps()): SqliteLibrarySelection {
    deps.state.selection ??= select(deps);
    return deps.state.selection;
}

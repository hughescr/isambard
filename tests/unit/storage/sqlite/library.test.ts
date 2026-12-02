import { Database } from 'bun:sqlite';
import { describe, expect, mock, spyOn, test, afterEach, jest } from 'bun:test';
import { existsSync } from 'node:fs';
import {
    HOMEBREW_SQLITE_PATHS,
    MACOS_SYSTEM_SQLITE_PATH,
    defaultSqliteLibraryDeps,
    selectSqliteLibrary,
    type SqliteLibraryDeps
} from '@/storage/sqlite/library';

const ARM = '/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib';
const INTEL = '/usr/local/opt/sqlite3/lib/libsqlite3.dylib';

function makeDeps(overrides: Partial<SqliteLibraryDeps> = {}): SqliteLibraryDeps {
    return {
        state:           { selection: undefined },
        candidates:      [ARM, INTEL],
        exists:          () => false,
        setCustomSQLite: mock((_path: string) => true),
        ...overrides,
    };
}

describe('selectSqliteLibrary', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('the Homebrew candidates are the Apple Silicon path, then the Intel path', () => {
        expect(HOMEBREW_SQLITE_PATHS).toEqual([ARM, INTEL]);
        expect(MACOS_SYSTEM_SQLITE_PATH).toBe('/usr/lib/libsqlite3.dylib');
    });

    test('selects the first Homebrew library that exists', () => {
        const setCustomSQLite = mock((_path: string) => true);
        const deps = makeDeps({ exists: path => path === ARM, setCustomSQLite });
        expect(selectSqliteLibrary(deps)).toEqual({ outcome: 'homebrew', path: ARM });
        expect(setCustomSQLite.mock.calls).toEqual([[ARM]]);
    });

    test('falls through to the Intel path when the Apple Silicon one is missing', () => {
        const setCustomSQLite = mock((_path: string) => true);
        const deps = makeDeps({ exists: path => path === INTEL, setCustomSQLite });
        expect(selectSqliteLibrary(deps)).toEqual({ outcome: 'homebrew', path: INTEL });
        expect(setCustomSQLite.mock.calls).toEqual([[INTEL]]);
    });

    test('never calls the selector when no Homebrew library exists', () => {
        const setCustomSQLite = mock((_path: string) => true);
        const deps = makeDeps({ setCustomSQLite });
        expect(selectSqliteLibrary(deps)).toEqual({ outcome: 'default' });
        expect(setCustomSQLite).not.toHaveBeenCalled();
    });

    test('selects the macOS system library explicitly when the Homebrew selection fails', () => {
        const failure = new TypeError('dlopen failed');
        const setCustomSQLite = mock((path: string) => {
            if(path === ARM) {
                throw failure;
            }
            return true;
        });
        const deps = makeDeps({ exists: () => true, setCustomSQLite });
        expect(selectSqliteLibrary(deps)).toEqual({ outcome: 'system-fallback', attemptedPath: ARM, error: failure });
        expect(setCustomSQLite.mock.calls).toEqual([[ARM], [MACOS_SYSTEM_SQLITE_PATH]]);
    });

    test('a failure of the system fallback itself propagates', () => {
        const fallbackFailure = new TypeError('SQLite already loaded');
        const setCustomSQLite = mock((path: string): boolean => {
            throw path === ARM ? new TypeError('dlopen failed') : fallbackFailure;
        });
        const deps = makeDeps({ exists: () => true, setCustomSQLite });
        expect(() => selectSqliteLibrary(deps)).toThrow(fallbackFailure);
        expect(deps.state.selection).toBeUndefined();
    });

    test('is idempotent: a second call reports the first outcome without selecting again', () => {
        const setCustomSQLite = mock((_path: string) => true);
        const deps = makeDeps({ exists: path => path === ARM, setCustomSQLite });
        const first = selectSqliteLibrary(deps);
        const second = selectSqliteLibrary({ ...deps, exists: () => false });
        expect(second).toBe(first);
        expect(setCustomSQLite).toHaveBeenCalledTimes(1);
    });

    test('records the default outcome too, so a later call does not select', () => {
        const deps = makeDeps();
        selectSqliteLibrary(deps);
        const setCustomSQLite = mock((_path: string) => true);
        expect(selectSqliteLibrary({ ...deps, exists: () => true, setCustomSQLite })).toEqual({ outcome: 'default' });
        expect(setCustomSQLite).not.toHaveBeenCalled();
    });

    test('the default dependencies use the process-wide state, the Homebrew paths, existsSync and Database.setCustomSQLite', () => {
        const deps = defaultSqliteLibraryDeps();
        expect(deps.candidates).toBe(HOMEBREW_SQLITE_PATHS);
        expect(deps.exists).toBe(existsSync);
        // tests/setup.ts made the one preload-time selection through these same dependencies.
        expect(deps.state.selection).toBeDefined();
        expect(defaultSqliteLibraryDeps().state).toBe(deps.state);
        const selection = selectSqliteLibrary();
        expect(deps.state.selection).toBe(selection);
        const setter = spyOn(Database, 'setCustomSQLite').mockImplementation(() => true);
        expect(deps.setCustomSQLite('/x/libsqlite3.dylib')).toBe(true);
        expect(setter.mock.calls).toEqual([['/x/libsqlite3.dylib']]);
    });
});

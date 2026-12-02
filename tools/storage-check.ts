/**
 * Read-only check of Izzy's SQLite database (#155): `bun tools/storage-check.ts <database-file>`.
 * Exits 0 only when the file is clean; see tools/storage-check/check.ts.
 */
import { launchNative } from './storage-check/native-runtime';
import { launchIfSelected } from './storage-check/runtime';

// Stryker disable next-line all: native entry wiring is observable only in an operator process; launchIfSelected itself is tested with a fake launch callback.
await launchIfSelected(import.meta.main, import.meta.path, process.argv, launchNative);

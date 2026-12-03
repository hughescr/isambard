/** Explicit creation of a new SQLite database: `bun tools/storage-init.ts [<database-file>]`. */
import { launchNative } from './storage-init/native-runtime';
import { launchIfSelected } from './storage-init/runtime';

// Stryker disable next-line all: native entry wiring is observable only in an operator process; launchIfSelected itself is tested with a fake launch callback.
await launchIfSelected(import.meta.main, import.meta.path, process.argv, launchNative);

import { launchNative } from './migrate/native-runtime';
import { launchIfSelected } from './migrate/runtime';

// Stryker disable next-line all: native entry wiring is observable only in an operator process; launchIfSelected itself is tested with a fake launch callback.
await launchIfSelected(import.meta.main, import.meta.path, process.argv, launchNative);

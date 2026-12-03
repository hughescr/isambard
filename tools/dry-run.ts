/** Rehearse the new build's storage lifecycle on a private copy of a rehearsal database (#155). */
import { launchNative } from './dry-run/native-runtime';
import { launchIfSelected } from './dry-run/runtime';

// Stryker disable next-line all: native entry wiring is observable only in an operator process; launchIfSelected itself is tested with a fake launch callback.
await launchIfSelected(import.meta.main, import.meta.path, process.argv, launchNative);

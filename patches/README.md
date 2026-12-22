# Dependency patches

`package.json` and `bun.lock` declare the patches in this directory. Bun applies
them during a locked install. A patch is keyed to one exact package version: the
`@stryker-mutator/*` dependencies use caret ranges, so when a newer release is
installed, Bun prints `warn: ... no longer applies` and installs it unpatched
(exit code 0). Retire or recreate the patch, and update its key, when that
warning appears.

## TypeScript checker grouping (no patch)

Grouping in the classic (non-native) TypeScript checker is very slow on this
project: about 4 h 21 min for 53,298 mutants on Stryker 10.1.1 (the checker is unchanged in 10.2.0). We do not hit
it because `experimentalNativePreview` in `stryker.conf.mjs` makes the checker
skip grouping. If the native preview is ever turned off before upstream PR
#6321 (https://github.com/stryker-mutator/stryker-js/pull/6321) is released,
restore the patch from git history at
`patches/@stryker-mutator%2Ftypescript-checker@10.1.1.patch`; it was removed
after commit c1bd58bb.

## Core checker IPC batching

`@stryker-mutator/core@10.2.0.patch` caps each checker `group` call at 4,096
mutants while retaining Core's existing ten-second partial-buffer flush. A
synchronous 68,698-plan stream previously became one serialized IPC call. The
cap preserves the generic checker contract and exact mutant membership, though
grouping independently across chunks can change grouping performance.

This is a bounded-risk mitigation rather than a proven root-cause fix. A
representative 30.5 MB call succeeds in an otherwise clean Bun process, so the
observed native `worker.send` out-of-memory failure also depends on the mutation
run's surrounding memory or runtime state. The patch limits representative
calls to roughly 1.8 MB; because the cap counts mutants, it is not a strict byte
limit and does not bound the executor's total queued-plan memory.

Core 10.2.0 still buffers checker `group` input with an unbounded
`bufferTime(CHECK_BUFFER_MS)`. Both Core's TypeScript source and published
JavaScript under `dist/` are patched. When upgrading Core, remove this patch
only after confirming upstream bounds checker grouping calls equivalently, then
rerun the checker-batch fixture and a forced
`bun install --force --frozen-lockfile --ignore-scripts`. If upstream lacks the
mitigation, recreate and review both source and `dist` changes against that
exact Core version.

# Isambard Development Instructions

Isambard is a self-improving agentic thought partner using Claude Agent SDK, TypeScript, and Bun. Its agent is Izzy. Izzy's own changes to this code arrive as PRs, which need green CI and human approval; Izzy never commits directly to main.

## Hands-Off Directories
- **`running/`** — live deployment directory. Only Craig merges and deploys here. Never edit.
- **`scratch/`** and **`scratch/izzy-codebase/`** — live runtime working directory for Izzy, with its own separate git repo. Only Craig and Izzy manage files there. Never edit from this repo. Izzy's `process.cwd()` is `scratch/` at runtime, so relative-path config defaults resolve inside it.

## Quality Gates
Work test-first: never write production code without a failing test.

Before any PR or commit:
- [ ] All tests pass (`bun run test`)
- [ ] Zero TypeScript errors (`bun run typecheck`)
- [ ] Zero lint findings (`bun run lint`; `bun run lint:overview` groups the output for triage)
- [ ] Mutation score = 100% (`bun mutate`, not `bun run mutate` or `npx stryker`). It is incremental: only mutants that your change affects run again. It writes `reports/stryker-incremental.json`, which is sandbox-protected, so use `dangerouslyDisableSandbox: true`. Never add a `// Stryker disable all` region to get past the gate. See [mutation-testing.md](../docs/mutation-testing.md).

## Where Things Go
- **A new test case** goes into the test file of the source file that it tests, under a name that says what the code does. Do not add a second test file for the same source file, and do not name a test after the mutant that it kills.
- **A fake** that two test files need lives in `tests/helpers/`.
- **Behaviour, and the reason for it**, is explained once: in a comment in the file that owns it. Do not repeat it in `docs/`, in a caller or in a test.
- **`docs/architecture.md`** changes only when a module, an import direction, a store or a contract between modules changes.
- **A comment** gives the reason or names the GitHub issue. It never uses a label of a plan ("P7", "WP4a").

ast-grep checks the names of tests and the plan labels in `src/` and `tests/`. The `ignores` lists in those rules are files that still break them: remove a line when you clean a file, and never add one.

## Tests
Stryker runs each test up to hundreds of times, so every test should take under 1 ms. Lint catches most slow patterns and says what to use instead. It does not catch these:
- Assertions on elapsed `Date.now()` time, and delays in mock implementations other than `setTimeout`. Use `jest.useFakeTimers()` with `jest.advanceTimersByTime()`, and let mocks resolve immediately.
- `.rejects`/`.resolves` assertions without `await`. The test can end before the assertion fails; Bun then reports an anonymous `1 tests failed:`, and mutation coverage can leak into the next test.

`mock.module()` belongs only in `tests/setup.ts`. That is why `jest/require-hook` is off; do not enable it.

## Lint
The rules live in `oxlint.config.ts`, `boundaries.config.mjs` (which module may import which), `.ast-grep/` and the shared `@hughescr/oxlint-config-default` package. A finding names its rule. If you run Oxlint directly, use `bun node_modules/oxlint/bin/oxlint`, as the lint script does: plain `bunx oxlint` starts Node, which sorts `bun:sqlite` type imports differently.

Fix the code rather than suppress the rule. When an exception is justified:
- Oxlint: `// eslint-disable-next-line <rule> -- <specific reason>`, with the rule id exactly as reported (some have an alias prefix such as `jest-js/`).
- ast-grep: `// ast-grep-ignore: <rule-id> -- <specific reason>` directly above the line, with the id exactly as reported (it can end in `-javascript` or `-tsx`).
- No enable comments, no inline config comments, and no whole-file disables under `src/`. Full policy: [Linting](../docs/architecture.md#linting).

## Session Open Paths
Verify any new way of opening a session (a new conductor role, a new way of calling `Conductor.open()` or `submit()`) against the real Claude Agent SDK CLI before it ships, not only against the test fakes. With a streaming-input prompt the SDK emits nothing, not even the `system/init` frame with the session id, until it has read a first user message. A silent open therefore never resolves, although a fake returns. The `[BOOT]` handshake in `src/agent/session/conductor.ts` exists for this reason.

## Architecture
See [architecture.md](../docs/architecture.md) for the subsystem map and key patterns. Read it when you need orientation, and verify file paths against the source.

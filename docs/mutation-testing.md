# Mutation Testing: Gate vs Discovery

Two `stryker.conf.mjs` runs share one config and one incremental cache but differ in whether the LLM mutator is allowed to propose new mutants.

## The two commands

| Command | LLM mutator | Use |
|---|---|---|
| `bun mutate` (`bun run mutate`) / `bun run mutate:wait` | **Frozen** — cache-only, no new proposals | The commit/CI gate. Deterministic: the same source tree always yields the same mutant set, so the gate converges instead of chasing a moving target. |
| `bun run mutate:discover` / `bun run mutate:discover:wait` | **Unfrozen** — proposes new mutants within a per-run budget (plugin defaults, overridable: see [Discovery limits](#discovery-limits)) | Grows the cached mutant set. Run manually, and automatically after Craig promotes `develop` onto `running` (a consequence of promotion, not a gate on it — promotion itself never waits on discovery). |

Both go through `tools/run-stryker.sh`, which holds the file lock on `reports/.stryker.lock` so a discovery run and a gate run never corrupt the incremental cache by racing each other; `--wait` blocks for the lock instead of failing fast. `mutate:discover` sets `MUTATE_DISCOVER=1`, which `stryker.conf.mjs` reads as `frozen: !process.env.MUTATE_DISCOVER` — the frozen flag is the only difference between the two paths.

## Credentials

The gate needs none. A frozen run never calls a model and builds no provider, so `bun mutate` does not read `CLAUDE_CODE_OAUTH_TOKEN` and never calls `op`: no 1Password approval prompt appears. Only `mutate:discover` needs the token. `tools/run-stryker.sh` uses `CLAUDE_CODE_OAUTH_TOKEN` from the environment when it is set and non-empty, and otherwise reads it with `op read "op://Private/Anthropic/Isambard API Key"` (the prompt appears there). CI runs neither: the LLM mutator is switched off in CI.

Cached functions cost nothing in either mode: a function whose fingerprint is already in `.stryker-llm-cache` is replayed for free regardless of which command is running. The budget in `mutate:discover` is spent only on functions that are new or have changed since their last proposal — that's what "discovery" grows. The pre-pass considers exactly the files Stryker mutates, read from the config's own `mutate`, `ignorePatterns`, `tempDirName`, `incrementalFile` and reporter file names, so `tools/**/*.ts` is in scope and `src/index.ts` is not.

## Discovery limits

A discovery run is bounded by three settings of `@hughescr/stryker-llm-mutator` (`llmMutator.dynamicLLM` in `stryker.conf.mjs`). `stryker.conf.mjs` does not set them, so the plugin's defaults apply unless an environment variable overrides one:

| Setting | Plugin default | Override | Meaning |
|---|---|---|---|
| `budget.maxLlmCallsPerRun` | 500 | `MUTATE_DISCOVER_MAX_CALLS` | New functions proposed for per run; the run stops at this many model calls. |
| `budget.maxCostUsd` | 5 | `MUTATE_DISCOVER_MAX_USD` | Hard dollar stop for the run. |
| `targeting.topSpansPerFile` | 10 | `MUTATE_DISCOVER_SPANS_PER_FILE` | New functions considered per file per run (highest risk first); raise it to reach the rest of a large file. |

Example, to cover a large backlog of new functions in one run: `MUTATE_DISCOVER_MAX_CALLS=1000 MUTATE_DISCOVER_SPANS_PER_FILE=200 bun run mutate:discover`.

An unset or empty variable leaves the plugin default in force (`stryker.conf.mjs` omits the key; no default is repeated in this repo). Any other value must be a positive number (a positive integer for the two counts), or loading the config fails with a message naming the variable; a mistyped value never falls back to the default. The parsing is `tools/discover-limits.ts`. The variables are read only when `MUTATE_DISCOVER` is set, so the frozen gate (`bun mutate`), which makes no model calls, ignores them. The cost limit still stops a run: if the dollar stop is reached before the call limit, the run ends there and the remaining functions wait for the next run.

## Why generation is frozen at the gate

The mutator used to key its cache on the verbatim function text sent in the prompt, and select which functions to propose for by a top-N-per-run risk window. Both were unstable across runs: adding a `// Stryker disable` comment or reformatting a function invalidated its cache entry even though its behavior hadn't changed, and the top-500 window slid on every invocation as other files' risk scores shifted — so a clean gate run could still spend budget re-proposing mutants for code nobody touched, and could still turn up a "new" survivor with no corresponding diff to blame. Freezing the gate removes both sources of drift: it never proposes, so it can never re-key or re-window anything, and a red gate always traces to an actual change in the diff.

## Cache keying and migration

`.stryker-llm-cache` is keyed by a structural AST fingerprint (comments, whitespace, and literal spelling ignored; identifiers, literal values, operators, and tree shape kept) computed by `@hughescr/stryker-llm-mutator`. A cache written by 1.2.1 or earlier, which keys entries by verbatim prompt text, needs a one-time cache migration with the plugin's own `scripts/migrate-cache-fingerprint.ts`, run once against `.stryker-llm-cache` after the `bun.lock` bump. Skipping it leaves every cached entry keyed the old way, so `mutate:discover` treats every function as new and re-spends its whole budget re-discovering mutants it already had.

A comment or formatting change keeps a function's cached mutants, but any structural edit to the function, such as hoisting a sub-expression into a `const`, gives it a new key. The frozen gate then has no model-proposed mutants for that function until the next `bun run mutate:discover`, so after a change that edits function bodies, run discovery before treating a 100% gate as covering those functions. The digest is computed on a Babel 8 syntax tree, where some node shapes differ from Babel 7 (explicit type arguments on a call, as in `f<number>(1)`, are a `typeArguments` key rather than `typeParameters`); functions that use those shapes have keys that differ from their Babel 7 keys, so the next discovery run proposes them again, and entries under the old keys stay on disk unused.

## CI baseline

CI's `mutate` job runs the full mutate glob incrementally against a baseline in `actions/cache`: `reports/stryker-incremental.json` plus `reports/stryker-baseline-meta.json`, a provenance file written by `tools/mutation-baseline.ts`. The mutate files are split into 14 slices by path hash, and the meta file records, for each slice, the toolchain fingerprint (runner OS, Bun version, `bun.lock` hash) and the time of its last forced refresh.

- **Inherit.** A run prefers the newest baseline saved under its own fingerprint and otherwise inherits the newest one saved under any fingerprint. CI installs the latest Bun, so a new Bun release changes the fingerprint by itself and the slices show as inherited until the nightly refresh re-earns them; a Bun release or a dependency change therefore costs no re-seed; the inherited verdicts are trusted until their slices are refreshed.
- **Nightly refresh.** `.github/workflows/mutation-baseline.yml` refreshes 2 slices a night, so every slice is re-run under the current toolchain about once a week. The picker's order: never-refreshed slices first, then slices inherited from another toolchain, then slices on the current toolchain; oldest refresh first within each group. A refresh re-runs every mutant in its slice with `--force`, deletes any Survived/NoCoverage entries before saving (saved baselines never contain survivors), and stamps the slice. A slot is red, and saves nothing, unless Stryker completed (exit 0, or non-zero with its final "under breaking threshold" line in the log) and the log shows no inspector-stream truncation; a save that does not land in the cache also turns the slot red.
- **Only the default branch saves.** Pull requests and non-default branches (including a `mutation-baseline.yml` dispatch on a feature ref, which runs as a warned dry run) restore but never save, so they always read the default branch's baseline. GitHub searches a ref's own caches before the default branch's, so a save from any other ref would shadow the refreshed baseline for that ref.
- **Known residual.** The gate's "newer baseline?" recheck and its save are not atomic, so a refresh that saves in the few seconds between them can be overwritten. The overwritten slice keeps its older stamp, so the rotation picks it again and re-exposes any survivor within the week.
- **Provenance summary.** Every gate run writes the matched cache key, the current fingerprint and a per-slice table (state: `current`, `inherited from <fingerprint>` or `never refreshed`; refresh date; age in whole days) to the job summary and, as plain markdown, to the job log, so provenance can be checked from the log alone. The gate and the slice picker only read the meta file; only a slice refresh writes it.
- **A second toolchain change during a catch-up.** Nothing restarts. The rotation is a round-robin in the order above, so slices not yet on the current toolchain go before any that are, oldest refresh first, straight to the newest toolchain; seven nights after the latest change every slice is on it. Each slice's own refresh date is its overdue clock, so a later change cannot reset it.

Red states:

| State | Meaning | Action |
|---|---|---|
| Refresh survivor | A refresh slot found Survived/NoCoverage mutants under the current toolchain. They were removed from the saved baseline, so every gate run re-executes them and stays red. | Kill them with tests; the slot summary lists each one. |
| Baseline incomplete | A non-empty slice has never been refreshed: a seed is running or needed. | Wait for the seed, or start one. |
| Baseline overdue | A slice is stamped with another fingerprint and was last refreshed more than 10 days ago (the message names each such slice, its fingerprint and its refresh date): the nightly refresh is failing or not running. A slice on the current fingerprint is never overdue, however old. A pull request that changes `bun.lock`, or runs after a new Bun release, sees every slice as inherited, so it is overdue only if some slice is also more than 10 days old, i.e. only when develop's rotation has stalled. | Fix the refresh, then dispatch extra slots (`-f slots=<n>`). |

Seed (first time, or after a cache nuke; ≈13 h, an estimate, as 14 serialized slots):

```bash
gh workflow run mutation-baseline.yml --ref develop -f slots=14
```

The full runbook (nuke, rollout, triage) is the comment above the `mutate` job in `.github/workflows/ci.yml`.

## Related gates

- **Directive placement**: `bun run lint` (after Oxlint and the `package.json` ESLint pass) runs `tools/stryker-directive-check.ts`, which enforces where a `// Stryker disable` comment may legally sit; a misplaced directive is a lint failure, not a silent no-op. It also fails on a mutator name it does not know (see [Directive names for model-proposed mutants](#directive-names-for-model-proposed-mutants)).
- **Static survivor pruning**: `tools/prune-static-survivors.ts` drops module-level (static-coverage-only) mutant verdicts from the incremental cache before each local run, so a static survivor from an unrelated file can't hold a local gate red after the actual fix landed.

## Directive names for model-proposed mutants

Each model-proposed mutant is named `Llm<Category>`, chosen deterministically from the parsed original and replacement, never from the model's own tag. The 16 categories are `LlmComparison`, `LlmArithmetic`, `LlmLogical`, `LlmNullish`, `LlmNegate`, `LlmAwait`, `LlmTernary`, `LlmMethod`, `LlmArgument`, `LlmProperty`, `LlmIdentifier`, `LlmNumber`, `LlmString`, `LlmConstant`, `LlmStatement` and `LlmOther`. A directive names the category of the equivalent mutant, several comma-separated if needed: `// Stryker disable next-line LlmComparison: <reason>`. The bare name `llm` is a wildcard for every category on the line, so it also hides any observable mutant that shares the line; use it only when every model-proposed mutant on the line is equivalent.

A category name covers every mutant of that category on the line. When the line also holds an observable mutant of the same category, the reason names the test that pins it. The reason states the invariant that makes the mutant equivalent, and says "for type-valid inputs" when only a type-violating value could tell the difference. `tools/stryker-directive-check.ts` accepts these 16 names and `llm`, and rejects any other name. For persistent (region) directives it pairs `restore` comments with `disable` comments name by name, as Stryker does: `all` is a wildcard for every name, `llm` covers all 16 model-proposed categories, and a persistent `restore` that matches no disabled name is reported. `next-line` directives are checked for placement and names only.

## Reviewing equivalence claims

An equivalence claim says that no input distinguishes a mutant from the original, and such claims are easy to get wrong. Each new `// Stryker disable` comment gets an independent review, and that reviewer must produce a concrete distinguishing input to reject it. Do not write a test that separates a mutant from the original only through microtask ordering or another timing accident. The suite runs in random order (`randomize = true` in `bunfig.toml`), so such a test is order-dependent and can make Stryker's dry run fail.

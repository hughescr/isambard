# Mutation testing

Stryker changes the code in small ways ("mutants"). A test must fail for each change. Besides Stryker's own mutants there are mutants that a language model proposed. They are kept in `.stryker-llm-cache`.

## The two commands

| Command | Model | Use |
|---|---|---|
| `bun mutate` | Uses only the kept mutants. No model call, no 1Password prompt. | The gate, before each commit and in CI. It must reach 100%. |
| `bun run mutate:discover` | Proposes new mutants, for new and changed functions only. It costs money. | By hand, for example after a deploy. It never holds up a deploy. |

Only one run at a time can work in a checkout. If another one is running, the command stops with exit code 75. `bun run mutate:wait` and `bun run mutate:discover:wait` wait for it instead.

**A green gate does not cover everything in changed code.** A change in the structure of a function, for example a new `const`, drops the model's mutants for that function. Comments and formatting do not. After a change to function bodies, run `bun run mutate:discover` before you trust the 100% for those functions.

**A function that contains a `Stryker disable` comment gets no mutants from the model.** The report still says 100% (#324).

In CI the model's mutants are switched off.

## Discovery

`mutate:discover` takes the token from `CLAUDE_CODE_OAUTH_TOKEN`. If that is empty, it reads `op://Private/Anthropic/Isambard API Key`, and 1Password asks you to approve.

A run stops at the first limit that it reaches, and the next run goes on from there:

| Limit | Default | Variable |
|---|---|---|
| Model calls in a run | 500 | `MUTATE_DISCOVER_MAX_CALLS` |
| Dollars in a run | 5 | `MUTATE_DISCOVER_MAX_USD` |
| New functions for each file in a run, highest risk first | 10 | `MUTATE_DISCOVER_SPANS_PER_FILE` |

The defaults are those of the plugin `@hughescr/stryker-llm-mutator`. A value that is not a positive number stops the run with a message. For a large backlog:

```sh
MUTATE_DISCOVER_MAX_CALLS=1000 MUTATE_DISCOVER_SPANS_PER_FILE=200 bun run mutate:discover
```

## Disabling an equivalent mutant

A mutant is equivalent when no input can tell it from the original. Such claims are often wrong, so first try to kill it with a test.

- Write `// Stryker disable next-line LlmComparison: <reason>`. Several names are separated by commas. The reason says why no input can show a difference, and "for type-valid inputs" if only a value of the wrong type could.
- The names for the model's mutants are `LlmComparison`, `LlmArithmetic`, `LlmLogical`, `LlmNullish`, `LlmNegate`, `LlmAwait`, `LlmTernary`, `LlmMethod`, `LlmArgument`, `LlmProperty`, `LlmIdentifier`, `LlmNumber`, `LlmString`, `LlmConstant`, `LlmStatement` and `LlmOther`.
- `llm` covers all of them on the line. Use it only when every one of them is equivalent.
- A name hides every mutant of that kind on the line. If one of them is not equivalent, name in the reason the test that covers it.
- For a region, each `restore` must match the names of its `disable`. `bun run lint` checks the names and the place of these comments.
- **Somebody else must review each new one.** The reviewer rejects it with a concrete input that shows a difference.
- Never write a test that sees the mutant only through the order of microtasks or other timing. The tests run in random order, and such a test can break the whole run.

## The CI baseline

A full run is too long for one CI job (about 13 hours, an estimate). So the `mutate` job in CI starts from saved results, the baseline, and runs again only what a change affects. The mutated files are in 14 slices. Each night `.github/workflows/mutation-baseline.yml` runs 2 slices again in full, so each slice is renewed about once a week. A new Bun release or dependency needs no action. Only runs on `develop` save the baseline.

The summary of each `mutate` job shows the age and the state of each slice. When it is red:

| State | Meaning | What to do |
|---|---|---|
| Survivors in the `mutate` job | A real gap: the job never shows old survivors. | Write a test that kills them. |
| Survivors in a nightly slot | The same, found by the renewal. Every `mutate` job stays red until it is repaired. | Write a test. The slot's summary lists them. |
| `BASELINE INCOMPLETE` | A slice was never run. | See whether a seed is running: `gh run list --workflow mutation-baseline.yml`. If so, wait, then run the job again. If not, start the seed. |
| `BASELINE OVERDUE` | A slice was saved with another Bun or `bun.lock` more than 10 days ago: the nightly run fails or does not run. | Repair the nightly run. Then `gh workflow run mutation-baseline.yml --ref develop -f slots=<number of overdue slices>`. |

The seed runs all slices, one after the other. It is needed the first time and after the baseline was deleted:

```sh
gh workflow run mutation-baseline.yml --ref develop -f slots=14
```

The comment above the `mutate` job in `.github/workflows/ci.yml` has the full instructions: how to delete the baseline, how to repeat a CI failure on your Mac, and what to do when a local run stays red after a real repair (step 7 there).
